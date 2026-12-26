import { afterEach, describe, expect, it, vi } from "vitest";
import { head, projectId, reviewer, reviewHost } from "./test-host";
import { REVIEW_TOOL } from "./tool";

const disposers: (() => unknown)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dispose of disposers.splice(0)) await dispose();
});

async function fixture() {
  const host = await reviewHost();
  disposers.push(() => host.harness.dispose());
  await host.attach(reviewer, "review");
  const tool = host.harness.registrations.agentTools.find((entry) => entry.name === REVIEW_TOOL)!;
  const run = (input: Record<string, unknown>, threadId: string | undefined = reviewer) =>
    tool.execute(input, { threadId, projectId, signal: new AbortController().signal } as never);
  const review = (extra: Record<string, unknown> = {}) => ({ key: "EXA-1", head, verdict: "approve", body: "Looks right.", ...extra });
  const argv = (extra: string[] = [], verdict = "approve") =>
    ["comment", "EXA-1", "--kind", "review", "--head", head, "--verdict", verdict, "--body", "Looks right.", ...extra];
  return { ...host, run, review, argv };
}

describe("own review verdict", () => {
  it.each(["approve", "changes"])("records one %s through the tool and one through the CLI without --thread", async (verdict) => {
    const f = await fixture();
    const result = await f.run(f.review({ verdict, pr: 7, lens: "security", head: head.toUpperCase() }));
    expect(f.recorded()).toHaveLength(1);
    const [first] = f.recorded();
    expect(first).toMatchObject({ kind: "agent", threadId: reviewer, authorName: `agent (${reviewer})`,
      evidence: { kind: "review", head, verdict, pr: 7, lens: "security", thread: reviewer, recordedByThread: reviewer } });
    expect(JSON.parse(result as string)).toEqual({ key: "EXA-1", commentId: first!.id, head, verdict, recordedByThread: reviewer });

    const out = await f.cli(f.argv([], verdict), reviewer);
    expect(out).not.toContain("Note:");
    expect(f.recorded()).toHaveLength(2);
    expect(f.recorded()[1]!.evidence).toMatchObject({ head, verdict, thread: reviewer, recordedByThread: reviewer });
  });

  it.each(["review", "reviewer", "auditor", "executor"])("records a verdict on the first call from an attached %s session", async (role) => {
    const f = await fixture();
    await f.setRole(reviewer, role);
    expect(await f.run(f.review())).toEqual(expect.any(String));
    expect(f.recorded()).toHaveLength(1);
    expect(f.recorded()[0]).toMatchObject({ threadId: reviewer, evidence: { thread: reviewer, recordedByThread: reviewer } });
  });

  it("creates nothing for invalid input, an extra caller field or a missing context", async () => {
    const f = await fixture();
    for (const input of [f.review({ head: "abc123" }), f.review({ verdict: "pass" }), f.review({ body: "  " }),
      f.review({ threadId: "thr_other0001" }), f.review({ thread: "thr_other0001" }), f.review({ key: "EXA-9" })])
      expect(await f.run(input)).toMatchObject({ isError: true });
    expect(await f.run(f.review(), "")).toMatchObject({ isError: true });
    for (const argv of [["comment", "EXA-1", "--kind", "review", "--head", "abc123", "--verdict", "approve", "--body", "x"], f.argv().map((a) => a === "Looks right." ? " " : a)])
      expect((await f.harness.runCli(argv, { threadId: reviewer })).exitCode).not.toBe(0);
    expect(f.recorded()).toEqual([]);
  });

  it("asks for --thread when the CLI has no session, whatever BB_THREAD_ID says", async () => {
    const f = await fixture();
    vi.stubEnv("BB_THREAD_ID", reviewer);
    const result = await f.harness.runCli(f.argv());
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("--thread thr_");
    expect(f.recorded()).toEqual([]);
  });

  it("refuses the lead, current or former, and an unattached session, listed tool or not", async () => {
    const f = await fixture();
    await f.attach("thr_former0001", "lead");
    await f.attach("thr_lead000001", "lead");
    const links = f.tasks.listTaskThreads(f.task.id);
    expect(links.find((link) => link.threadId === "thr_former0001")).toMatchObject({ role: "lead", historicalLead: true });
    expect(links.find((link) => link.threadId === "thr_lead000001")).toMatchObject({ role: "lead", historicalLead: false });
    for (const thread of ["thr_lead000001", "thr_former0001", "thr_unattached1"]) {
      const result = await f.run(f.review(), thread);
      expect(result).toMatchObject({ isError: true });
      expect(JSON.stringify(result)).toContain("attached to this card, other than its lead");
      expect(JSON.stringify(result)).toContain("bb work-board comment EXA-1 --kind review");
    }
    expect(f.recorded()).toEqual([]);
  });

  it("keeps the reviewer and the recording session apart for an explicit --thread, with the same JSON keys", async () => {
    const f = await fixture();
    const out = await f.cli(f.argv(["--thread", reviewer]), "thr_lead000001");
    expect(out).toContain(`Note: recorded by thr_lead000001 for ${reviewer}`);
    expect(f.recorded()[0]).toMatchObject({ threadId: "thr_lead000001", evidence: { thread: reviewer, recordedByThread: "thr_lead000001" } });
    const json = JSON.parse(await f.cli(f.argv(["--json"]), reviewer));
    expect(Object.keys(json)).toEqual(["comment"]);
    expect(json.comment).toMatchObject({ body: "Looks right.", evidence: { thread: reviewer, recordedByThread: reviewer } });
  });

  it("confirms a saved verdict even when publishing the change fails", async () => {
    const f = await fixture();
    const publish = vi.spyOn(f.bb.realtime, "publish").mockImplementation(() => { throw new Error("realtime is down"); });
    const result = await f.run(f.review());
    publish.mockRestore();
    expect(f.recorded()).toHaveLength(1);
    expect(JSON.parse(result as string)).toMatchObject({ commentId: f.recorded()[0]!.id });
  });

  it("answers a 2,048-byte verdict in under 256 bytes and keeps the full text in the card", async () => {
    const f = await fixture();
    const body = "x".repeat(2048);
    const result = (await f.run(f.review({ verdict: "changes", body }))) as string;
    expect(Buffer.byteLength(result)).toBeLessThan(256);
    const shown = await f.cli(["comment", "show", JSON.parse(result).commentId]);
    expect(shown).toContain(body);
  });
});
