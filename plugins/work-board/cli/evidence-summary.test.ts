import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "./index";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { for (const host of hosts.splice(0)) await host.harness.dispose(); });

const [first, second, third] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;

async function fixture() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const { bb, harness } = host;
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Example card", status: "in_progress" });
  const run = async (args: string[], threadId = "thr_lead") => {
    const result = await harness.runCli(args, { threadId });
    expect(result.exitCode, result.stderr).toBe(0);
    return result.stdout!;
  };
  const review = async (head: string, verdict: "approve" | "changes", body: string, extra: string[] = [], caller = "thr_reviewer") =>
    JSON.parse(await run(["comment", task.key, "--kind", "review", "--head", head, "--verdict", verdict, "--body", body, "--json", ...extra], caller)).comment.id as string;
  const summary = async (...args: string[]) => run(["evidence", task.key, "--kind", "review", "--summary", "--json", ...args]);
  const full = async (...args: string[]) => JSON.parse(await run(["evidence", task.key, "--kind", "review", "--json", ...args]));
  return { bb, harness, store, task, run, review, summary, full };
}

/** Three reviews of `size` bytes each, on three heads: changes, changes, approve. */
async function control(size: number) {
  const f = await fixture();
  const bodies = ["x", "y", "z"].map((letter) => letter.repeat(size));
  const ids = [
    await f.review(first, "changes", bodies[0]!),
    await f.review(second, "changes", bodies[1]!),
    await f.review(third, "approve", bodies[2]!),
  ];
  return { ...f, bodies, ids };
}

it("answers the returns of a card in one read that stays under 1 KiB and loads no comment text", async () => {
  const f = await control(2048);
  const bodies = vi.spyOn(f.store.tasks, "listComments");
  const one = vi.spyOn(f.store.tasks, "getComment");
  const output = await f.summary();
  expect(bodies).not.toHaveBeenCalled();
  expect(one).not.toHaveBeenCalled();
  expect(Buffer.byteLength(output, "utf8")).toBeLessThan(1024);
  const read = JSON.parse(output);
  expect(read).toMatchObject({ key: f.task.key, card: { changes: 2, verdicts: 3 } });
  expect(read).not.toHaveProperty("filter");
  expect(read.verdicts).toHaveLength(3);
  for (const [index, head] of [first, second, third].entries()) {
    expect(read.verdicts.find((entry: { head: string }) => entry.head === head)).toEqual({
      commentId: f.ids[index], createdAt: expect.any(String), head, verdict: index === 2 ? "approve" : "changes",
      thread: "thr_reviewer", recordedByThread: "thr_reviewer",
    });
    const shown = JSON.parse(await f.run(["comment", "show", f.ids[index]!, "--json"]));
    expect(shown.comment.body).toBe(f.bodies[index]);
  }
  const longer = await control(20_000);
  expect((await longer.summary()).length).toBe(output.length);
});

it("narrows the list by head without narrowing the card count", async () => {
  const f = await control(10);
  const read = JSON.parse(await f.summary("--head", third.toUpperCase()));
  expect(read).toMatchObject({ card: { changes: 2, verdicts: 3 }, filter: { head: third }, verdicts: [{ verdict: "approve", head: third }] });
  const text = await f.run(["evidence", f.task.key, "--summary", "--head", third]);
  expect(text).toContain(`${f.task.key} · card: 2 changes in 3 review verdicts`);
  expect(text).toContain(`Filtered by head ${third}: 1 of 3`);
  expect(text).toContain(`approve · ${third} · comment ${f.ids[2]} · reviewer @thread:thr_reviewer · recorded by @thread:thr_reviewer`);
  expect(text).toContain("bb work-board comment show <comment-id>");
  expect(text).not.toContain(f.bodies[2]);
});

it("reports an empty history", async () => {
  const f = await fixture();
  await f.run(["comment", f.task.key, "--body", "Ordinary comment"]);
  expect(JSON.parse(await f.summary())).toEqual({ key: f.task.key, card: { changes: 0, verdicts: 0 }, verdicts: [] });
  expect(await f.run(["evidence", f.task.key, "--summary"])).toContain("card: 0 changes in 0 review verdicts\n(none)");
});

it("counts every verdict the full listing holds across reviewers, delegated and earlier records", async () => {
  const f = await fixture();
  await f.review(first, "changes", "Own verdict", [], "thr_one");
  const delegated = await f.review(second, "changes", "Recorded for another", ["--thread", "thr_two", "--pr", "7"], "thr_lead");
  await f.review(third, "approve", "Newer head", ["--pr", "7"], "thr_three");
  // A record written before the recording session was stored.
  const legacy = f.store.tasks.createComment({
    taskId: f.task.id, kind: "user", authorName: "Example", presetName: null, threadId: null, body: "Earlier record",
    evidence: { kind: "review", head: first, verdict: "changes", thread: "thr_old" },
  });
  // An earlier agent record: only its comment names the session that recorded it for another reviewer.
  const agent = (body: string, extra: { recordedByThread?: null } = {}) => f.store.tasks.createComment({
    taskId: f.task.id, kind: "agent", authorName: "Example", presetName: null, threadId: "thr_recorder", body,
    evidence: { kind: "review", head: first, verdict: "approve", thread: "thr_reviewed", ...extra },
  });
  const unstamped = agent("Recorded for another before the stamp");
  const unknown = agent("Stored as unknown", { recordedByThread: null });
  await f.run(["comment", f.task.key, "--kind", "qa", "--head", third, "--verdict", "fail", "--pr", "7", "--thread", "thr_qa", "--body", "QA is not a review"]);
  await f.run(["comment", f.task.key, "--kind", "merge", "--pr", "7", "--head", third, "--merge", "d".repeat(40), "--body", "Merged"]);

  const read = JSON.parse(await f.summary());
  expect(read.card).toEqual({ changes: 3, verdicts: 6 });
  const recorder = (id: string) => read.verdicts.find((entry: { commentId: string }) => entry.commentId === id);
  expect(recorder(unstamped.id)).toMatchObject({ thread: "thr_reviewed", recordedByThread: "thr_recorder" });
  expect(recorder(unknown.id)).toMatchObject({ thread: "thr_reviewed", recordedByThread: null });
  expect(read.verdicts.find((entry: { commentId: string }) => entry.commentId === delegated))
    .toMatchObject({ thread: "thr_two", recordedByThread: "thr_lead", pr: 7 });
  const old = read.verdicts.find((entry: { commentId: string }) => entry.commentId === legacy.id);
  expect(old).toMatchObject({ thread: "thr_old", recordedByThread: null });
  expect(old).not.toHaveProperty("pr");
  expect(await f.run(["evidence", f.task.key, "--summary"])).toContain(`comment ${legacy.id} · reviewer @thread:thr_old · recorded by unknown`);

  for (const filter of [[], ["--pr", "7"], ["--head", first], ["--pr", "7", "--head", third], ["--pr", "8"]]) {
    const listed = (await f.full(...filter)).records;
    const narrowed = JSON.parse(await f.summary(...filter));
    expect(narrowed.card).toEqual({ changes: 3, verdicts: 6 });
    expect(narrowed.verdicts.map((entry: { commentId: string }) => entry.commentId))
      .toEqual(listed.map((record: { commentId: string }) => record.commentId));
    if (listed.length) expect(listed[0].body).toBeTruthy();
  }
});

it("refuses a summary of other evidence kinds and a short head", async () => {
  const f = await fixture();
  for (const args of [["--kind", "qa"], ["--kind", "review", "--kind", "merge"], ["--head", "abc"]]) {
    const result = await f.harness.runCli(["evidence", f.task.key, "--summary", ...args], { threadId: "thr_lead" });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/review verdicts only|full 40-character/);
  }
});
