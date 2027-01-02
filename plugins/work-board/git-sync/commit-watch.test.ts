import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { setup as attentionSetup, startTurn } from "../attention/fixtures";
import { registerTasksCli } from "../cli";
import { startManualPause } from "../pause/store";
import { commitMarker, notifyThread, receiptPolling, serialPerThread } from "../steer";
import { COMMIT_WATCH, createCommitWatchService, judgeCommit } from "./commit-watch";
import { createGithubClient, GithubError, type CommitCheck, type CommitRun, type CommitState } from "./github";
import { createGitSyncService } from "./service";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const SHA = "a".repeat(40), OTHER = "b".repeat(40);
const LEAD = "thr_lead";
const START = new Date("2026-01-01T10:00:00Z").getTime();
const fixtures: { dispose: () => unknown }[] = [];
beforeEach(() => {
  receiptPolling.tries = 1;
  receiptPolling.delayMs = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

const check = (name: string, state: CommitCheck["state"] = "passed", id = 1): CommitCheck => ({ name, appId: 1, id, state, url: null });
const run = (id: number, state: CommitRun["state"] = "passed", extra: Partial<CommitRun> = {}): CommitRun => ({ id, workflowId: id, name: `flow-${id}`, attempt: 1, state, ...extra });
const required = (checks: CommitCheck[], names = ["build"]): CommitState => ({ required: names, checks, runs: [] });
const unprotected = (runs: CommitRun[]): CommitState => ({ required: [], checks: [], runs });

function setup(config: Record<string, unknown> = {}) {
  const f = attentionSetup();
  registerTasksCli(f.bb, f.store, { name: "Work Board", version: "test" });
  let next: CommitState | Error = required([check("build")]);
  const client = {
    discover: vi.fn(async () => []),
    referenceText: vi.fn(async () => ""),
    snapshot: vi.fn(async () => { throw new Error("no PRs here"); }),
    commitState: vi.fn(async (_repository: string, _sha: string, _configured: readonly string[]) => {
      if (next instanceof Error) throw next;
      return structuredClone(next);
    }),
  };
  const service = createGitSyncService(f.bb, f.store, client);
  const commits = createCommitWatchService(f.bb, f.store.tasks);
  const configure = (value: Record<string, unknown> = {}) => service.handlers.setGitSyncConfig({
    projectId: f.tracker.id,
    config: { enabled: true, repositories: ["owner/repo"], ...config, ...value } as never,
  });
  configure();
  const lead = (taskId: string, threadId = LEAD, status = "idle") => {
    f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=? AND role='lead'").run(taskId);
    f.store.tasks.upsertTaskThread({ taskId, threadId, title: "Lead", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE task_id=? AND thread_id=?").run(taskId, threadId);
    f.threads.threads.set(threadId, { status });
  };
  const card = (withLead = true) => {
    const task = f.card("Work", "in_progress");
    if (withLead) lead(task.id);
    return f.store.tasks.getTask(task.id)!;
  };
  const read = (value: CommitState | Error) => { next = value; };
  /** One scheduled pass, `after` later than the last one. */
  const pass = async (after = 2 * MINUTE) => {
    vi.setSystemTime(Date.now() + after);
    await service.watchCommits();
  };
  /** Two passes far enough apart to confirm a complete result. */
  const settle = async (after = 2 * MINUTE) => { await pass(after); await pass(); };
  const sent = (threadId = LEAD) => f.threads.rows.filter((row) => row.threadId === threadId).map((row) => row.content[0]!.text);
  const bodies = (threadId = LEAD) => sent(threadId).map((text) => text.split("\n\n")[1]!);
  const watchRow = () => f.db.prepare<[], { id: string; stopped: string | null; registered_at: string }>("SELECT * FROM commit_watches").get();
  const comments = (taskId: string) => f.store.tasks.listComments(taskId).filter((comment) => comment.body.includes("No live lead"));
  const result = { ...f, client, service, commits, configure, lead, card, read, pass, settle, sent, bodies, watchRow, comments };
  fixtures.push(result);
  return result;
}

describe("registration", () => {
  it("explains the build scope in the watch response and JSON", async () => {
    const f = setup();
    const task = f.card();
    const args = ["commit", "watch", task.key, "--sha", SHA];
    const result = await f.harness.runCli(args);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Only main branch builds are read. For a PR, use bb work-board pr wait --url <PR>.");
    const json = await f.harness.runCli([...args, "--json"]);
    expect(JSON.parse(json.stdout).buildScope).toContain("bb work-board pr wait --url <PR>");
  });

  it("needs a full SHA, an enabled project and one known repository", () => {
    const f = setup();
    const task = f.card();
    expect(() => f.commits.watch(task.id, "abc1234")).toThrow("full 40-character");
    expect(() => f.commits.watch(task.id, SHA, "owner/other")).toThrow("not configured");
    f.configure({ repositories: ["owner/repo", "owner/second"] });
    expect(() => f.commits.watch(task.id, SHA)).toThrow("--repo");
    expect(f.commits.watch(task.id, SHA.toUpperCase(), "OWNER/second")).toMatchObject({ repository: "owner/second", sha: SHA, state: "unchecked" });
    f.configure({ enabled: false });
    expect(() => f.commits.watch(task.id, OTHER, "owner/repo")).toThrow("disabled");
    f.configure();
    const done = f.card();
    f.store.tasks.updateTask(done.id, { status: "done" });
    expect(() => f.commits.watch(done.id, SHA)).toThrow("closed");
  });

  it("keeps clock and delivery for the same pair and drops both for another", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.settle();
    const before = f.watchRow()!;
    vi.setSystemTime(Date.now() + HOUR);
    f.commits.watch(task.id, SHA);
    expect(f.watchRow()).toEqual(before);
    await f.settle();
    expect(f.bodies()).toHaveLength(1);
    f.commits.watch(task.id, OTHER);
    expect(f.watchRow()!.registered_at).not.toBe(before.registered_at);
    expect(f.commits.get(task.id)!.notices).toEqual([]);
    expect(f.commits.clear(task.id)).toBe(true);
    expect(f.commits.clear(task.id)).toBe(false);
    expect(f.commits.get(task.id)).toBeNull();
  });
});

describe("judgement", () => {
  it("counts skipped and neutral as passed and cancelled as failed", () => {
    expect(judgeCommit(unprotected([run(1), run(2, "skipped"), run(3, "neutral")]))).toMatchObject({ state: "passed", detail: { total: 3, failed: [] } });
    expect(judgeCommit(unprotected([run(1, "failed"), run(2, "cancelled"), run(3)]))).toMatchObject({ state: "failed", detail: { failed: ["flow-1", "flow-2"] } });
  });
  it("never concludes from nothing, a missing check or an unknown conclusion", () => {
    expect(judgeCommit(unprotected([])).state).toBe("no_runs");
    expect(judgeCommit(required([])).state).toBe("no_runs");
    expect(judgeCommit({ ...required([]), runs: [run(1, "pending")] })).toMatchObject({ state: "pending", detail: { waiting: ["build"] } });
    expect(judgeCommit(required([check("lint", "failed")], ["build"]))).toMatchObject({ state: "pending" });
    expect(judgeCommit(required([check("build", "failed"), check("e2e", "pending")], ["build", "e2e"]))).toMatchObject({ state: "pending" });
    expect(judgeCommit(required([check("build", "unknown")])).state).toBe("indeterminate");
  });
  it("judges the latest attempt of each workflow", () => {
    expect(judgeCommit(unprotected([run(1, "failed", { workflowId: 9 }), run(2, "passed", { workflowId: 9 })]))).toMatchObject({ state: "passed", detail: { total: 1 } });
  });
});

describe("results", () => {
  it("reports a build finished before registration once", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.pass(0);
    expect(f.bodies()).toEqual([]);
    await f.pass();
    expect(f.bodies()).toEqual([`${task.key} · commit aaaaaaa (owner/repo) build passed (1 required check). https://github.com/owner/repo/commit/${SHA}`]);
    for (let index = 0; index < 4; index++) await f.pass(10 * MINUTE);
    expect(f.bodies()).toHaveLength(1);
    expect(f.commits.get(task.id)).toMatchObject({ state: "passed", stopped: null, notices: [{ state: "sent", threadId: LEAD }] });
  });

  it("reads every 2 minutes until reported, then every 10, and reports a rerun again", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.read(required([check("build", "failed", 1)]));
    await f.settle();
    expect(f.bodies().at(-1)).toContain("build failed: build (1 required check).");
    const reads = () => f.client.commitState.mock.calls.length;
    const before = reads();
    await f.pass(9 * MINUTE);
    expect(reads()).toBe(before);
    f.read(required([check("build", "pending", 2)]));
    await f.pass(MINUTE);
    f.read(required([check("build", "passed", 2)]));
    await f.settle();
    expect(f.sent()).toHaveLength(2);
    expect(f.bodies().at(-1)).toContain("build passed");
  });

  it("waits for a late run when nothing is required", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.read(unprotected([run(1)]));
    await f.pass(0);
    f.read(unprotected([run(1), run(2, "pending")]));
    await f.pass();
    expect(f.bodies()).toEqual([]);
    f.read(unprotected([run(1), run(2, "failed")]));
    await f.pass();
    expect(f.bodies()).toEqual([]);
    await f.pass();
    expect(f.bodies()).toEqual([`${task.key} · commit aaaaaaa (owner/repo) build failed: flow-2 (no required checks are configured, so all 2 push runs of the default branch were judged). https://github.com/owner/repo/commit/${SHA}`]);
    // A run that appears after the result changes it.
    f.read(unprotected([run(1), run(2, "failed"), run(3)]));
    await f.settle(10 * MINUTE);
    expect(f.sent()).toHaveLength(2);
  });

  it("does not confirm a result from reads less than 2 minutes apart", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.pass(0);
    f.db.prepare("UPDATE commit_watches SET next_poll_at=NULL").run();
    await f.pass(MINUTE);
    expect(f.bodies()).toEqual([]);
  });

  it("runs on the scheduled sync pass", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.service.runDue();
    expect(f.client.commitState).toHaveBeenCalledWith("owner/repo", SHA, []);
  });
});

describe("deadlines", () => {
  it("tells of a build that did not start, then of one that did not finish, each once", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.read(unprotected([]));
    await f.pass(28 * MINUTE);
    expect(f.bodies()).toEqual([]);
    await f.pass();
    await f.pass();
    expect(f.bodies()).toEqual([expect.stringContaining("no build has started 30 minutes after registration")]);
    expect(f.bodies()[0]).toContain("Only main branch builds are read. For a PR, use bb work-board pr wait --url <PR>.");
    f.read(unprotected([run(1, "pending")]));
    await f.pass(2 * HOUR);
    await f.pass();
    expect(f.bodies()).toEqual([expect.anything(), expect.stringContaining("has not finished 2 hours after registration; waiting for flow-1")]);
    f.read(unprotected([run(1)]));
    await f.settle();
    expect(f.bodies().at(-1)).toContain("build passed");
    expect(f.sent()).toHaveLength(3);
  });

  it("says it could not determine the result when reads keep failing, never that nothing started", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.read(new GithubError(403, "GitHub request failed (HTTP 403)"));
    await f.pass(31 * MINUTE);
    expect(f.bodies()).toEqual([]);
    expect(f.commits.get(task.id)).toMatchObject({ state: "indeterminate", reason: "GitHub request failed (HTTP 403)" });
    await f.pass(2 * HOUR);
    await f.pass();
    expect(f.bodies()).toEqual([expect.stringContaining("could not determine the build result 2 hours after registration (last state: indeterminate; GitHub request failed (HTTP 403))")]);
    f.read(required([check("build")]));
    await f.settle();
    expect(f.bodies().at(-1)).toContain("build passed");
  });

  it("reports an unknown conclusion at the deadline", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.read(required([check("build", "unknown")]));
    await f.pass(2 * HOUR);
    expect(f.bodies()).toEqual([expect.stringContaining("(last state: indeterminate; unknown conclusion of build)")]);
  });

  it.each(["inline", "dispatched", "queued", "removed", "undelivered"])("lets only an accepted no-start stand for the two-hour notice (%s)", async (fate) => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.read(unprotected([]));
    if (fate === "inline") f.threads.sendMode = "inline";
    if (fate === "undelivered") {
      f.threads.sendMode = "throw";
      f.threads.sendError = Object.assign(new Error("refused"), { status: 400 });
    }
    await f.pass(31 * MINUTE);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: fate === "undelivered" ? "pending" : "sent" }]);
    // The lead takes the queued message, or it leaves the queue unread.
    if (fate === "dispatched") f.threads.dispatchRow(f.threads.rows[0]!);
    if (fate === "removed") f.threads.rows.splice(0);
    f.read(new GithubError(500, "GitHub request failed (HTTP 500)"));
    f.threads.sendMode = "queue";
    await f.pass(2 * HOUR);
    await f.pass(HOUR);
    const noStart = { text: expect.stringContaining("no build has started") };
    const unknown = { text: expect.stringContaining("could not determine the build result"), state: "sent" };
    const notices = f.commits.get(task.id)!.notices;
    if (fate === "inline" || fate === "dispatched") expect(notices).toMatchObject([noStart]);
    // An unsent "not started" says too little by now and is dropped.
    else expect(notices).toMatchObject([fate === "undelivered" ? { ...noStart, state: "canceled" } : noStart, unknown]);
    expect(notices).toHaveLength(fate === "inline" || fate === "dispatched" ? 1 : 2);
  });
});

describe("lifetime", () => {
  it.each([
    ["closed", (f: ReturnType<typeof setup>, id: string) => f.store.tasks.updateTask(id, { status: "done" })],
    ["archived", (f: ReturnType<typeof setup>, id: string) => f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), id)],
    ["moved", (f: ReturnType<typeof setup>) => f.db.prepare("UPDATE commit_watches SET project_id='proj_other'").run()],
    ["closed", (f: ReturnType<typeof setup>, id: string) => {
      f.store.tasks.updateTask(id, { status: "done" });
      f.store.tasks.updateTask(id, { status: "in_progress" });
    }],
    ["moved", (f: ReturnType<typeof setup>, id: string) => {
      const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
      f.store.tasks.moveTaskToProject(id, other.id);
      f.store.tasks.moveTaskToProject(id, f.tracker.id);
    }],
  ] as const)("stops and drops undelivered notices when the card is %s (case %#)", async (reason, change) => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("refused"), { status: 400 });
    await f.settle();
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "pending" }]);
    f.threads.sendMode = "queue";
    change(f, task.id);
    const reads = f.client.commitState.mock.calls.length;
    await f.pass(10 * MINUTE);
    expect(f.client.commitState.mock.calls.length).toBe(reads);
    expect(f.commits.get(task.id)).toMatchObject({ stopped: reason, state: "passed", notices: [{ state: "canceled" }] });
    expect(f.sent()).toEqual([]);
  });

  it("records an archive at once, also for a watch that already expired", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.store.tasks.updateTask(task.id, { status: "done" });
    f.db.prepare("UPDATE commit_watches SET stopped='expired'").run();
    f.store.tasks.setTaskArchived(task.id, true);
    expect(f.commits.get(task.id)!.stopped).toBe("archived");
  });

  it("keeps a stopped watch when its commit is registered again; clear starts over", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.store.tasks.updateTask(task.id, { status: "done" });
    f.store.tasks.updateTask(task.id, { status: "in_progress" });
    const before = f.watchRow();
    expect(f.commits.watch(task.id, SHA)).toMatchObject({ stopped: "closed" });
    expect(f.watchRow()).toEqual(before);
    f.commits.clear(task.id);
    expect(f.commits.watch(task.id, SHA)).toMatchObject({ stopped: null, state: "unchecked" });
  });

  it("evaluates the deadline of watches a cut-off pass could not read, and reads the waiting one first next", async () => {
    const f = setup();
    const slow = f.card();
    const behind = f.card(false);
    f.lead(behind.id, "thr_behind");
    f.commits.watch(slow.id, SHA);
    vi.setSystemTime(Date.now() + MINUTE);
    f.commits.watch(behind.id, OTHER);
    const read: string[] = [];
    let budget = new AbortController();
    f.client.commitState.mockImplementation(async (_repository, sha) => {
      read.push(sha);
      if (sha === OTHER) return required([check("build")]);
      budget.abort();
      throw new Error("aborted");
    });
    vi.setSystemTime(Date.now() + 2 * HOUR);
    await f.commits.run(f.client, budget.signal);
    expect(read).toEqual([SHA]);
    expect(f.bodies()).toEqual([expect.stringContaining("could not determine the build result 2 hours after registration (last state: indeterminate; GitHub could not be read in time)")]);
    expect(f.bodies("thr_behind")).toEqual([expect.stringContaining("(last state: unchecked; GitHub could not be read in time)")]);
    budget = new AbortController();
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await f.commits.run(f.client, budget.signal);
    expect(read).toEqual([SHA, OTHER, SHA]);
  });

  it("records nothing for a read a shutdown cut off", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    const shutdown = new AbortController();
    f.client.commitState.mockImplementation(async () => { shutdown.abort(); throw new Error("aborted"); });
    await f.commits.run(f.client, shutdown.signal, shutdown.signal);
    expect(f.commits.get(task.id)).toMatchObject({ state: "unchecked", reason: null, observedAt: null });
  });

  it("stops reading after 7 days", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.settle();
    const reads = f.client.commitState.mock.calls.length;
    await f.pass(7 * DAY);
    expect(f.client.commitState.mock.calls.length).toBe(reads);
    expect(f.commits.get(task.id)!.stopped).toBe("expired");
  });
});

describe("delivery", () => {
  it.each(["none", "archived"])("records a notice on the card once and forwards it to nobody (lead: %s)", async (lead) => {
    const f = setup();
    const task = f.card(lead !== "none");
    if (lead === "archived") f.threads.threads.set(LEAD, { archived: true });
    f.commits.watch(task.id, SHA);
    await f.settle();
    await f.pass(HOUR);
    expect(f.comments(task.id)).toHaveLength(1);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "canceled" }]);
    f.lead(task.id, "thr_new");
    await f.pass(HOUR);
    expect(f.sent("thr_new")).toEqual([]);
    expect(f.comments(task.id)).toHaveLength(1);
    // A later result is that lead's.
    f.read(required([check("build", "failed", 2)]));
    await f.settle(10 * MINUTE);
    expect(f.sent("thr_new")).toHaveLength(1);
  });

  it("cancels an unsent notice when the lead changes", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("refused"), { status: 400 });
    await f.settle();
    f.threads.sendMode = "queue";
    f.lead(task.id, "thr_next");
    await f.pass(HOUR);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "canceled", threadId: LEAD }]);
    expect([...f.sent(), ...f.sent("thr_next")]).toEqual([]);
    expect(f.comments(task.id)).toEqual([]);
  });

  it.each(["unreachable", "stopping"])("waits for a lead that is %s for now", async (trouble) => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    if (trouble === "stopping") f.threads.threads.set(LEAD, { status: "stopping" });
    else f.threads.getError = new Error("host unavailable");
    await f.settle();
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "pending" }]);
    f.threads.getError = undefined;
    f.threads.threads.set(LEAD, { status: "idle" });
    await f.pass(HOUR);
    expect(f.sent()).toHaveLength(1);
    expect(f.comments(task.id)).toEqual([]);
  });

  it("retries a rejected send and never resends one that may have gone out", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("refused"), { status: 400 });
    await f.settle();
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "pending", error: "refused" }]);
    f.threads.sendMode = "queue";
    f.threads.sendLandsThenThrows = true;
    f.threads.queueFail = true;
    await f.pass(HOUR);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "unknown" }]);
    const sends = f.threads.sends;
    f.threads.sendLandsThenThrows = false;
    f.threads.queueFail = false;
    // A second service stands for the one a restart starts.
    await createCommitWatchService(f.bb, f.store.tasks).run(f.client, new AbortController().signal);
    expect(f.threads.sends).toBe(sends);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "sent" }]);
    expect(f.sent()).toHaveLength(1);
  });

  /** A notice whose send was claimed and then lost before the host had it. */
  async function lost() {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    f.threads.sendMode = "throw";
    await f.settle();
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "unknown" }]);
    f.threads.sendMode = "queue";
    const notice = () => f.commits.get(task.id)!.notices[0]!;
    const delivery = () => f.db.prepare<[], { id: string; attempts: number }>("SELECT id, attempts FROM commit_deliveries").get()!;
    return { ...f, task, notice, delivery };
  }

  it.each(["unknown", "sending"])("sends again a notice the host never had, left %s", async (state) => {
    const f = await lost();
    // `sending` is what a restart between the claim and the transport call leaves behind.
    f.db.prepare("UPDATE commit_deliveries SET state=?").run(state);
    const sends = f.threads.sends;
    await f.pass(MINUTE);
    expect(f.notice().state).toBe("unknown");
    await f.pass(COMMIT_WATCH.resendMs);
    expect(f.notice().state).toBe("pending");
    await f.pass(HOUR);
    await f.pass(HOUR);
    expect(f.threads.sends).toBe(sends + 1);
    expect(f.sent()).toHaveLength(1);
    expect(f.notice().state).toBe("sent");
    // The lost attempt surfacing late is refused.
    registerDispatchGate(f.bb);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const late = f.sent()[0]!.replace(commitMarker(f.delivery().id, 2), commitMarker(f.delivery().id, 1));
    expect(late).not.toBe(f.sent()[0]);
    expect(await hook(makeMessageDispatchHookContext({ thread: { id: LEAD }, attempt: "start-turn", input: { text: late }, originPluginId: "work-board", senderThreadId: null })))
      .toMatchObject({ action: "reject" });
  });

  it("drops a lost notice instead of sending it again once the lead changed", async () => {
    const f = await lost();
    const sends = f.threads.sends;
    f.lead(f.task.id, "thr_next");
    await f.pass(HOUR);
    await f.pass(HOUR);
    expect(f.notice()).toMatchObject({ state: "canceled", threadId: LEAD });
    expect(f.threads.sends).toBe(sends);
  });

  it("does not send again a notice whose request the history shows", async () => {
    const f = await lost();
    const marker = commitMarker(f.delivery().id, f.delivery().attempts);
    f.threads.requests.push({ threadId: LEAD, seq: 10_000, requestId: "req_taken", text: `notice\n\n${marker}`, at: Date.now() });
    const sends = f.threads.sends;
    await f.pass(HOUR);
    await f.pass(HOUR);
    expect(f.threads.sends).toBe(sends);
    expect(f.notice().state).toBe("unknown");
  });

  it("sends again after a bounded time when the history stays unreadable", async () => {
    const f = await lost();
    f.threads.eventsFail = true;
    // One failure is not a streak, however old the send is.
    await f.pass(HOUR);
    expect(f.notice().state).toBe("unknown");
    await f.pass(COMMIT_WATCH.unreadableMs);
    expect(f.notice().state).toBe("pending");
    await f.pass(HOUR);
    expect(f.sent()).toHaveLength(1);
  });

  it("never recalls or readdresses a queued notice", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.settle();
    f.lead(task.id, "thr_next");
    await f.pass(HOUR);
    await f.pass(7 * DAY);
    expect(f.sent()).toHaveLength(1);
    expect(f.sent("thr_next")).toEqual([]);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "sent", threadId: LEAD }]);
  });

  it("keeps an expired watch and what it reported when the same commit is registered again", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.settle();
    await f.pass(7 * DAY);
    const before = f.watchRow();
    expect(f.commits.watch(task.id, SHA)).toMatchObject({ stopped: "expired", notices: [{ state: "sent" }] });
    expect(f.watchRow()).toEqual(before);
    await f.settle();
    expect(f.sent()).toHaveLength(1);
    f.commits.clear(task.id);
    expect(f.commits.watch(task.id, SHA)).toMatchObject({ stopped: null, state: "unchecked", notices: [] });
  });

  it("keeps a notice pending until the transport write, so a restart before it delivers", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.pass(0);
    let release!: () => void;
    const held = serialPerThread(LEAD, () => new Promise<void>((resolve) => { release = resolve; }));
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    const interrupted = f.service.watchCommits();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.threads.sends).toBe(0);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "pending" }]);
    const restarted = createCommitWatchService(f.bb, f.store.tasks).run(f.client, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([held, interrupted, restarted]);
    expect(f.threads.sends).toBe(1);
    expect(f.commits.get(task.id)!.notices).toMatchObject([{ state: "sent" }]);
  });

  it("sends once when two passes overlap", async () => {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    await f.pass(0);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await Promise.all([f.service.watchCommits(), f.service.watchCommits()]);
    expect(f.sent()).toHaveLength(1);
  });
});

describe("paused lead", () => {
  const rowOf = (row: { id: string; content: { text: string }[]; originPluginId: string }) =>
    ({ id: row.id, content: [{ type: "text" as const, text: row.content[0]!.text, mentions: [] as [] }], originPluginId: row.originPluginId, senderThreadId: null });
  async function notified() {
    const f = setup();
    const task = f.card();
    f.commits.watch(task.id, SHA);
    startManualPause(f.db, task.id, "waiting for the build", HOUR, LEAD);
    await f.settle();
    registerDispatchGate(f.bb);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const queued = (rows: typeof f.threads.rows) => hook(makeMessageDispatchHookContext({ thread: { id: LEAD }, attempt: "start-turn", queuedMessages: rows.map(rowOf) }));
    const inline = (body: string) => hook(makeMessageDispatchHookContext({ thread: { id: LEAD }, attempt: "start-turn", input: { text: body }, originPluginId: "work-board", senderThreadId: null }));
    /** The host starts the turn of those rows. */
    const begin = (rows: typeof f.threads.rows) => startTurn(f, makeMessageDispatchHookContext({ thread: { id: LEAD }, queuedMessages: rows.map(rowOf) }));
    const paused = () => f.db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM task_pauses WHERE task_id=?").get(task.id)!.n;
    return { ...f, task, queued, inline, begin, paused, row: f.threads.rows[0]! };
  }

  it("gets the notice queued or inline and stays paused", async () => {
    const f = await notified();
    expect(await f.queued([f.row])).toEqual({ action: "proceed" });
    expect(await f.inline(f.row.content[0]!.text)).toEqual({ action: "proceed" });
    expect(f.paused()).toBe(1);
  });

  it("ends the pause for real input queued with it, and keeps the two apart", async () => {
    const f = await notified();
    await notifyThread(f.bb, LEAD, "another Work Board notice");
    expect(f.sent()).toHaveLength(2);
    const user = f.threads.addRow(LEAD, "please continue", "user-origin");
    expect(await f.queued([f.row, user])).toEqual({ action: "proceed" });
    await f.begin([f.row, user]);
    expect(f.paused()).toBe(0);
  });

  it.each(["queued", "inline"] as const)("delivers a %s notice to the lead it was written to, also after the lead changed", async (mode) => {
    const f = await notified();
    f.lead(f.task.id, "thr_next");
    expect(mode === "queued" ? await f.queued([f.row]) : await f.inline(f.row.content[0]!.text)).toEqual({ action: "proceed" });
    await f.pass();
    expect(f.sent("thr_next")).toEqual([]);
  });

  it.each([false, true])("refuses the queued notice of a card closed and reopened (pass in between: %s)", async (passed) => {
    const f = await notified();
    f.db.prepare("DELETE FROM task_pauses").run();
    f.store.tasks.updateTask(f.task.id, { status: "done" });
    if (passed) await f.pass();
    f.store.tasks.updateTask(f.task.id, { status: "in_progress" });
    expect(await f.inline(f.row.content[0]!.text)).toMatchObject({ action: "reject" });
    expect(await f.queued([f.row])).toMatchObject({ action: "wait" });
    await vi.waitFor(() => expect(f.sent()).toEqual([]));
    await f.pass(10 * MINUTE);
    expect(f.sent()).toEqual([]);
    expect(f.commits.get(f.task.id)).toMatchObject({ stopped: "closed", notices: [{ state: "canceled" }] });
  });

  it("withdraws a queued or inline notice whose watch or card moved on", async () => {
    const f = await notified();
    f.commits.watch(f.task.id, OTHER);
    expect(await f.inline(f.row.content[0]!.text)).toMatchObject({ action: "reject" });
    expect(await f.queued([f.row])).toMatchObject({ action: "wait" });
    await vi.waitFor(() => expect(f.threads.rows).toEqual([]));
    expect(f.paused()).toBe(1);
  });
});

describe("CLI", () => {
  it("registers, shows, clears and appears on the card", async () => {
    const f = setup();
    const task = f.card();
    const cli = async (...argv: string[]) => {
      const result = await f.harness.runCli(argv);
      if (result.exitCode !== 0) throw new Error(result.stderr);
      return result.stdout ?? "";
    };
    expect(await cli("commit", "watch", task.key, "--sha", SHA)).toContain("End your turn");
    expect(await cli("commit", "show", task.key)).toContain(`${SHA} (owner/repo) · build unchecked`);
    expect(await cli("show", task.key)).toContain(`${SHA} (owner/repo)`);
    expect(JSON.parse(await cli("show", task.key, "--json")).commitWatch).toMatchObject({ sha: SHA });
    await f.settle();
    expect(await cli("commit", "show", task.key)).toMatch(/build passed[\s\S]*· sent · @thread:thr_lead/);
    expect(await cli("commit", "clear", task.key)).toContain("Stopped waiting");
    expect(await cli("commit", "show", task.key)).toContain("No watched commit.");
    await expect(cli("commit", "watch", task.key, "--sha", "abc")).rejects.toThrow("40-character");
  });
});

describe("GitHub reads", () => {
  function github(answers: (path: string) => unknown) {
    const paths: string[] = [];
    const client = createGithubClient({
      signal: new AbortController().signal,
      token: async () => "token",
      fetcher: (async (input: string) => {
        const url = new URL(input);
        paths.push(url.pathname + url.search);
        const body = answers(url.pathname + url.search);
        return typeof body === "number" ? new Response("{}", { status: body }) : new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch,
    });
    return { client, paths };
  }
  const workflow = (id: number, branch = "main") => ({ id, workflow_id: id, name: `flow-${id}`, head_sha: SHA, head_branch: branch, event: "push", status: "completed", conclusion: "success", html_url: `https://github.com/owner/repo/actions/runs/${id}`, created_at: "2026-01-01T00:00:00Z", head_repository: { id: 1 } });
  const checkRun = (id: number, name: string) => ({ id, name, head_sha: SHA, status: "completed", conclusion: "success", html_url: null, started_at: null, completed_at: null, app: { id: 1 } });
  const repository = (path: string) => path === "/repos/owner/repo" ? { default_branch: "main" } : undefined;

  it("reads all pages of default-branch push runs when nothing is configured, without tags or branch rules", async () => {
    const all = Array.from({ length: 101 }, (_, index) => workflow(index + 1, index === 100 ? "v1.0.0" : "main"));
    const g = github((path) => repository(path) ?? { workflow_runs: path.endsWith("page=1") ? all.slice(0, 100) : all.slice(100) });
    const value = await g.client.commitState("owner/repo", SHA, []);
    expect(value).toMatchObject({ required: [], checks: [] });
    expect(value.runs).toHaveLength(100);
    expect(g.paths.filter((path) => path.includes("/actions/runs"))).toHaveLength(2);
    expect(g.paths.some((path) => path.includes("/protection/") || path.includes("/rules/"))).toBe(false);
  });

  it("reads checks and statuses of the configured set, and nothing else", async () => {
    const g = github((path) => path.includes("check-runs") ? { check_runs: [checkRun(1, "build")] } : [{ id: 7, context: "lint", state: "success", target_url: null }]);
    const value = await g.client.commitState("owner/repo", SHA, ["build", "gate"]);
    expect(value.required).toEqual(["build", "gate"]);
    expect(value.checks).toMatchObject([{ name: "build", state: "passed", id: 1 }, { name: "lint", state: "passed", id: 7 }]);
    expect(g.paths.map((path) => path.split("?")[0])).toEqual([`/repos/owner/repo/commits/${SHA}/check-runs`, `/repos/owner/repo/commits/${SHA}/statuses`]);
  });

  const job = (id: number, suite: number, conclusion: string | null = "success", slug = "github-actions") =>
    ({ ...checkRun(id, "build"), status: conclusion ? "completed" : "in_progress", conclusion, app: { id: 1, slug }, check_suite: { id: suite } });
  const suite = (id: number, head_branch: string, slug = "github-actions") => ({ id, head_branch, app: { slug } });
  const read = (runs: unknown[], suites: unknown[]) => github((path) => path === "/repos/owner/repo" ? { default_branch: "main" }
    : path.includes("check-suites") ? { check_suites: suites } : path.includes("check-runs") ? { check_runs: runs }
    : path.includes("/statuses") ? [] : { workflow_runs: [] }).client.commitState("owner/repo", SHA, ["build"]);

  it.each([["failure", "failed"], [null, "pending"]] as const)("keeps same-named checks of separate suites apart (the older one: %s)", async (conclusion, state) => {
    expect(judgeCommit(await read([job(1, 10, conclusion), job(2, 11)], [suite(10, "main"), suite(11, "main")])).state).toBe(state);
  });

  // Matrix jobs can share a display name inside one suite and attempt.
  it.each([["failure", "failed"], [null, "pending"]] as const)("keeps same-named jobs of one attempt apart (the older one: %s)", async (conclusion, state) => {
    expect(judgeCommit(await read([job(1, 10, conclusion), job(2, 10)], [suite(10, "main")]))).toMatchObject({ state, detail: { total: 2 } });
  });

  it("judges a rerun by the jobs GitHub returns for the latest attempt", async () => {
    // `filter=latest` leaves the earlier attempt out, so the rerun's answer holds only its own jobs.
    const first = judgeCommit(await read([job(1, 10, "failure"), job(2, 10)], [suite(10, "main")]));
    const rerun = judgeCommit(await read([job(3, 10), job(4, 10)], [suite(10, "main")]));
    expect(first).toMatchObject({ state: "failed", detail: { total: 2 } });
    expect(rerun).toMatchObject({ state: "passed", detail: { total: 2, failed: [] } });
  });

  it("neither waits on nor judges Actions runs of another branch or a tag", async () => {
    const runs = [job(1, 10, null), job(2, 11), job(3, 12, "failure")];
    const suites = [suite(10, "release"), suite(11, "main"), suite(12, "v1.0.0")];
    expect(judgeCommit(await read(runs, suites))).toMatchObject({ state: "passed", detail: { total: 1 } });
    // Another app has one suite per commit, on whichever branch came first, so it still counts.
    expect(judgeCommit(await read([...runs, job(4, 13, "failure", "other-ci")], [...suites, suite(13, "release", "other-ci")])).state).toBe("failed");
    // Only another branch ran it: for this push nothing has started.
    expect(judgeCommit(await read([job(1, 10)], [suite(10, "release")])).state).toBe("no_runs");
  });

  it("fails on an API error", async () => {
    const broken = github((path) => path.includes("check-runs") ? 422 : 500);
    await expect(broken.client.commitState("owner/repo", SHA, ["build"])).rejects.toThrow("HTTP 422");
  });

  it("fails on a failed required commit status, even as the only one", async () => {
    const f = setup({ requiredChecks: ["gate"] });
    const task = f.card();
    f.commits.watch(task.id, SHA);
    const g = github((path) => path.includes("check-runs") ? { check_runs: [] } : [{ id: 7, context: "gate", state: "failure", target_url: null }]);
    for (let index = 0; index < 2; index++) {
      await f.commits.run(g.client, new AbortController().signal);
      vi.setSystemTime(Date.now() + 2 * MINUTE);
    }
    expect(f.bodies()).toEqual([expect.stringContaining("build failed: gate (1 required check)")]);
  });
});
