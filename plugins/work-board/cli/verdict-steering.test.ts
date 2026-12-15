import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

type Sent = { threadId: string; mode: string; input: Array<{ text: string }> };
const OWNER = { kind: "person", threadId: null, name: "Owner" };

describe("steering reviewer verdicts to the lead", () => {
  async function reports() {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    disposers.push(() => harness.dispose());
    await plugin(bb);
    await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Card"]);
    await harness.runCli(["create", "--project", "EXA", "--title", "Other card"]);
    const parents: Record<string, string | null> = { thr_lead: "thr_root", thr_stray: "thr_elsewhere", thr_elsewhere: null, thr_root: null };
    const briefs: Record<string, string | null | "unreadable"> = {};
    // Every reviewer under test is a child of the lead, except the one that reports to a parent that does not hold the card.
    const child = (id: string, brief: string | null | "unreadable", parent = "thr_lead") => { parents[id] = parent; briefs[id] = brief; return id; };
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active", parentThreadId: parents[threadId] ?? null }));
    harness.sdk.stub("threads.events.list", async ({ threadId }: { threadId: string }) => {
      const brief = briefs[threadId];
      if (brief === "unreadable") throw new Error("events unavailable");
      return (brief ? [{ type: "client/turn/requested", seq: 1, data: { input: [{ type: "text", text: brief }] } }] : []) as never;
    });
    const queued: unknown[] = [];
    harness.sdk.stub("threads.queuedMessages.list", async () => queued as never);
    harness.sdk.stub("threads.queuedMessages.update", async () => ({}) as never);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    vi.stubEnv("BB_THREAD_ID", "");
    const run = (thread: string, ...args: string[]) => harness.runCli(["report", "EXA-1", ...args], { threadId: thread });
    // The lead holds the card once it has reported on it itself (an info report attaches nothing).
    expect((await run("thr_lead", "--kind", "ready", "--body", "Working")).exitCode).toBe(0);
    harness.sdk.stub("threads.send", async () => ({}) as never);
    const modes = () => (harness.sdk.callsTo("threads.send") as Array<[Sent]>).filter(([sent]) => sent.threadId === "thr_lead").map(([sent]) => sent.mode);
    const setting = (value: string) => harness.runCli(["config", "set", "steerReviewerVerdicts", value, "--project", "EXA"]);
    return { harness, child, run, modes, setting, queued };
  }

  it("is off by default and queues every verdict, and only an explicit on steers", async () => {
    const { harness, child, run, modes, setting } = await reports();
    const reader = child("thr_reader", "card=EXA-1 role=reader");
    expect(JSON.parse((await harness.runCli(["config", "get", "steerReviewerVerdicts", "--project", "EXA", "--json"])).stdout).values.steerReviewerVerdicts).toBe("off");
    await run(reader, "--kind", "ready", "--body", "Approved");
    expect(modes()).toEqual(["queue-if-active"]);
    expect((await setting("on")).exitCode).toBe(0);
    await run(reader, "--kind", "ready", "--body", "Approved again");
    expect(modes()).toEqual(["queue-if-active", "steer-if-active"]);
    expect((await setting("off")).exitCode).toBe(0);
    await run(reader, "--kind", "blocker", "--need", "Fix it.", "--body", "Changes");
    expect(modes().at(-1)).toBe("queue-if-active");
  });

  it("steers ready and blocker from a reader and a critic of this card, and queues everything else", async () => {
    const { child, run, modes, setting } = await reports();
    await setting("on");
    const steered = [
      [child("thr_reader", "card=EXA-1 role=reader"), ["--kind", "ready", "--body", "Approved"]],
      [child("thr_reader2", "x card=EXA-1 role=READER y"), ["--kind", "blocker", "--need", "Fix it.", "--body", "Changes"]],
      [child("thr_critic", "card=EXA-1 role=critic"), ["--kind", "ready", "--body", "Approved"]],
      [child("thr_critic2", "card=EXA-1 role=critic"), ["--kind", "blocker", "--need", "Fix it.", "--body", "Changes"]],
    ] as const;
    for (const [thread, args] of steered) {
      const before = modes().length;
      expect((await run(thread, ...args)).exitCode).toBe(0);
      expect(modes().slice(before), thread).toEqual(["steer-if-active"]);
    }
    const queuedCases: Array<[string, string[]]> = [
      ...["qa", "check", "review", "reviewer", "code-review", "plan-review", "builder"].map((role): [string, string[]] => [child(`thr_${role}`, `card=EXA-1 role=${role}`), ["--kind", "ready", "--body", "Done"]]),
      [child("thr_reader_q", "card=EXA-1 role=reader"), ["--kind", "question", "--need", "Pick A or B.", "--body", "Details"]],
      [child("thr_critic_q", "card=EXA-1 role=critic"), ["--kind", "question", "--need", "Pick A or B.", "--body", "Details"]],
      // A brief that names no role, no brief at all, one that cannot be read, one about another card, or a blank role.
      [child("thr_norole", "card=EXA-1"), ["--kind", "ready", "--body", "Done"]],
      [child("thr_nobrief", null), ["--kind", "ready", "--body", "Done"]],
      [child("thr_unreadable", "unreadable"), ["--kind", "blocker", "--need", "Fix it.", "--body", "x"]],
      [child("thr_mismatch", "card=EXA-2 role=reader"), ["--kind", "ready", "--body", "Done"]],
      [child("thr_nocard", "role=reader"), ["--kind", "ready", "--body", "Done"]],
    ];
    for (const [thread, args] of queuedCases) {
      const before = modes().length;
      expect((await run(thread, ...args)).exitCode, thread).toBe(0);
      expect(modes().slice(before), `${thread} ${args.join(" ")}`).toEqual(["queue-if-active"]);
    }
  });

  it("queues a reader whose parent does not hold the card", async () => {
    const { harness, child, run, setting } = await reports();
    await setting("on");
    const stray = child("thr_stray_reader", "card=EXA-1 role=reader", "thr_stray");
    expect((await run(stray, "--kind", "ready", "--body", "Approved")).exitCode).toBe(0);
    const sent = (harness.sdk.callsTo("threads.send") as Array<[Sent]>).filter(([entry]) => entry.threadId === "thr_stray");
    expect(sent.map(([entry]) => entry.mode)).toEqual(["queue-if-active"]);
  });

  it("lets a verdict overtake an earlier queued report and leaves that queued notice unchanged, while other reports still merge", async () => {
    const { harness, child, run, modes, setting, queued } = await reports();
    await setting("on");
    const reader = child("thr_reader", "card=EXA-1 role=reader");
    const row = { id: "queued_example", state: "waiting", editable: true, originPluginId: "work-board", updatedAt: 7, content: [{ type: "text", text: "Earlier queued report", mentions: [] }] };
    queued.push(row);
    const before = modes().length;
    expect((await run(reader, "--kind", "ready", "--body", "Approved")).exitCode).toBe(0);
    expect(modes().slice(before)).toEqual(["steer-if-active"]);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toEqual([]);
    expect(queued).toEqual([row]);
    // INFO leaves the queued notice untouched; an action report still extends it.
    expect((await run(reader, "--kind", "info", "--body", "Note")).exitCode).toBe(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(0);
    expect((await run(reader, "--kind", "question", "--need", "Decide.", "--body", "Note")).exitCode).toBe(0);
    expect(harness.sdk.callsTo("threads.queuedMessages.update")).toHaveLength(1);
    expect(modes().slice(before)).toEqual(["steer-if-active"]);
  });

  it("keeps the delivery error of a steered verdict and the stale guard of the transport", async () => {
    const { harness, child, run, setting } = await reports();
    await setting("on");
    const reader = child("thr_reader", "card=EXA-1 role=reader");
    harness.sdk.stub("threads.send", async () => { throw Object.assign(new Error("offline"), { status: 400 }); });
    const failed = await run(reader, "--kind", "ready", "--body", "Approved");
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("could not wake parent thr_lead");
    expect(harness.sdk.callsTo("threads.send").at(-1)).toEqual([expect.objectContaining({ threadId: "thr_lead", mode: "steer-if-active" })]);
  });

  describe("plan verdicts", () => {
    const PLAN = "# Plan\n\n## Steps\nAdd the table.\n";
    const AUTHOR = "thr_author";
    const SUBMITTER = "thr_submitter";
    const REVIEWER = "thr_reviewer";

    async function plans(on: boolean | null) {
      const { bb, harness } = createFakePluginHost({
        pluginId: "work-board",
        sdk: { threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, status: "active" }), send: async () => ({}) } },
      });
      disposers.push(() => harness.dispose());
      await plugin(bb);
      await harness.runCli(["project", "create", "--name", "Example", "--prefix", "EXA"]);
      bb.storage.database().prepare("UPDATE projects SET planning = 'optional'").run();
      if (on !== null) await harness.runCli(["config", "set", "steerReviewerVerdicts", on ? "on" : "off", "--project", "EXA"]);
      await harness.runCli(["create", "--project", "EXA", "--title", "Planned work"]);
      const run = (args: string[], threadId: string) => harness.runCli(args, { threadId });
      const ok = async (args: string[], threadId: string) => {
        const result = await run(args, threadId);
        expect(result, `${args.join(" ")}: ${result.stderr}`).toMatchObject({ exitCode: 0, stderr: "" });
      };
      const modesTo = (threadId: string) => (harness.sdk.callsTo("threads.send") as Array<[Sent]>).filter(([sent]) => sent.threadId === threadId).map(([sent]) => sent.mode);
      await ok(["plan", "set", "EXA-1", "--body", PLAN, "--base-version", "0", "--summary", "Initial"], AUTHOR);
      // The submitter is the actor, the author's copy is informational.
      await ok(["plan", "submit", "EXA-1", "--reviewer", REVIEWER], SUBMITTER);
      const taskId = JSON.parse((await harness.runCli(["show", "EXA-1", "--json"])).stdout).task.id as string;
      return { harness, ok, modesTo, taskId };
    }

    it.each([[true, "steer-if-active"], [false, "queue-if-active"], [null, "queue-if-active"]] as const)("with the project switch %s, an agent reviewer's changes request and approval reach the submitter %s and the copy stays queued", async (on, mode) => {
      const { ok, modesTo } = await plans(on);
      await ok(["plan", "note", "EXA-1", "--version", "1", "--body", "Fix it."], REVIEWER);
      await ok(["plan", "feedback", "EXA-1", "--version", "1"], REVIEWER);
      expect(modesTo(SUBMITTER)).toEqual([mode]);
      expect(modesTo(AUTHOR)).toEqual(["queue-if-active"]);
      await ok(["plan", "edit", "EXA-1", "--section", "Steps", "--body", "## Steps\nAdd the users table.\n", "--base-version", "1", "--summary", "Specific"], AUTHOR);
      await ok(["plan", "reply", "EXA-1", "N1", "--body", "Done.", "--addressed"], AUTHOR);
      await ok(["plan", "submit", "EXA-1"], SUBMITTER);
      await ok(["plan", "resolve", "EXA-1", "N1", "--version", "2"], REVIEWER);
      await ok(["plan", "approve", "EXA-1", "--version", "2"], REVIEWER);
      expect(modesTo(SUBMITTER).at(-1)).toBe(mode);
      expect(modesTo(AUTHOR).at(-1)).toBe("queue-if-active");
      // The reviewer's wake on submit and a resubmission stay queued.
      expect(modesTo(REVIEWER).every((entry) => entry === "queue-if-active")).toBe(true);
    });

    it("keeps the owner's decisions and state changes queued even when the project steers", async () => {
      const { harness, modesTo, taskId } = await plans(true);
      expect(await harness.callRpc("approvePlan", { taskId, author: OWNER })).toMatchObject({ ok: true });
      expect(await harness.callRpc("setTaskPlanState", { taskId, state: "changes_requested", author: OWNER })).toMatchObject({ ok: true });
      for (const thread of [SUBMITTER, AUTHOR]) expect(modesTo(thread).length).toBeGreaterThan(0);
      for (const thread of [SUBMITTER, AUTHOR, REVIEWER]) expect(modesTo(thread).every((entry) => entry === "queue-if-active"), thread).toBe(true);
    });
  });
});
