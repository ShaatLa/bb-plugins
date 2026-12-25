import { makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeThread, idleThread } from "../active-limit/focus-fixture";
import { computeOccupancy } from "../active-limit/occupancy";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { startTurn } from "../attention/fixtures";
import { staleRows } from "../attention/observe";
import { createGitSyncService } from "../git-sync/service";
import { createGitSyncStore } from "../git-sync/store";
import { LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto, type AutoFixture } from "../queue/auto-fixture";
import { resetReminderMemory } from "../queue/idle-reminder";
import { fixtures } from "../schedule/fixture";
import { gitSyncConfigSchema, prLinkSchema, prSnapshotSchema, type PrSnapshot } from "../shared/git-sync";
import { sweepPauseSignals } from "./signals";
import { startManualPause, type PauseWait } from "./store";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const HOLDER = "thr_holder", OTHER = "thr_other";
const REPOSITORY = "example/service";
const URL_7 = `https://github.com/${REPOSITORY}/pull/7`;
const shaA = "a".repeat(40), shaB = "b".repeat(40);

beforeEach(() => { resetAuto(); resetReminderMemory(); });
afterEach(async () => {
  vi.useRealTimers();
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

type F = AutoFixture;
const snapshot = (over: Partial<PrSnapshot> = {}) => prSnapshotSchema.parse({
  repository: REPOSITORY, number: 7, remoteId: "PR_7", url: URL_7, title: "Work", state: "open", headSha: shaA, mergeSha: null, mergedAt: null, baseBranch: "trunk",
  updatedAt: "2026-10-25T12:00:00.000Z", observedAt: new Date().toISOString(), checks: [], requirementsKnown: false, ci: "no_checks", mergeState: "CLEAN", mergeable: true,
  review: null, unresolvedThreads: null, coverage: [], ...over,
});
const ci = (state: "pending" | "passed" | "failed", over: Partial<PrSnapshot> = {}) => snapshot({
  requirementsKnown: true, ci: state === "passed" ? "passing" : state === "failed" ? "failing" : "pending",
  checks: [{ name: "build", app: "ci", appId: 1, sha: shaA, url: null, state, required: true }], ...over,
});
const merged = () => snapshot({ state: "merged", mergedAt: new Date().toISOString(), mergeSha: shaB });

/** Git sync on for the tracker, with a GitHub that answers `answer.pr`. */
function gitSync(f: F) {
  createGitSyncStore(f.db).setConfig(f.tracker.id, gitSyncConfigSchema.parse({ enabled: true, repositories: [REPOSITORY], titleDiscovery: false }));
  const answer = { pr: snapshot() };
  const client = { discover: vi.fn(async () => []), referenceText: vi.fn(async () => ""), snapshot: vi.fn(async () => answer.pr) };
  const service = createGitSyncService(f.bb, f.store, client as never);
  return { answer, sync: () => service.syncProject(f.tracker.id, true) };
}
function link(f: F, taskId: string, extra: { excluded?: boolean } = {}) {
  const at = new Date().toISOString();
  createGitSyncStore(f.db).saveLink(prLinkSchema.parse({ repository: REPOSITORY, number: 7, url: URL_7, taskId, source: "manual", role: "delivers", part: null, confirmed: true, excluded: false, remoteId: null, createdAt: at, updatedAt: at, ...extra }));
}
const active = (f: F, title: string, thread: string) => { f.hosts.set(thread, { parent: null }); return f.active(title, thread); };
const pause = (f: F, taskId: string, wait: PauseWait = {}, durationMs = 2 * HOUR) => startManualPause(f.db, taskId, "waits for a release", durationMs, LEAD_A, undefined, wait);
const row = (f: F, taskId: string) => f.db.prepare<[string], { id: string; cleared_at: string | null; wait_pr: string | null; wait_task_id: string | null; until: string; reason: string }>("SELECT * FROM task_pauses WHERE task_id=? AND signal='manual'").get(taskId);
const holders = (f: F) => computeOccupancy(f.db, f.tracker.id).holders.map((holder) => holder.taskId).sort();
const done = (f: F, taskId: string) => { f.store.tasks.updateTask(taskId, { status: "done" }); };
const later = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + ms); };
const comments = (f: F, taskId: string) => f.store.tasks.listComments(taskId).map((comment) => comment.body);
const resumed = (f: F, taskId: string) => comments(f, taskId).filter((body) => body.startsWith("Resumed:"));
/** The messages about an ended manual pause that reached the thread. */
const told = (f: F, thread = LEAD_A) => f.sendBodies(thread).filter((body) => body.includes("The manual pause on ["));
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
async function queued(f: F, title = "Queued", thread = LEAD_B) {
  const task = f.card(title, "todo");
  await f.addLead(task, thread);
  return task;
}

describe("a pause that waits for an event", () => {
  it.each(["a merged PR", "a Done card"])("holds no slot with an open PR, and after %s comes back before a new start", async (event) => {
    const f = autoFixture();
    const git = gitSync(f);
    const a = active(f, "A", LEAD_A);
    link(f, a.id);
    await git.sync();
    const awaited = f.card("Awaited", "todo");
    pause(f, a.id, event === "a merged PR" ? { untilMerged: URL_7 } : { untilDone: awaited.id });
    f.limit(1);
    f.auto(true);
    expect(holders(f)).toEqual([]);
    const h = active(f, "H", HOLDER);
    const c = await queued(f);
    if (event === "a merged PR") { git.answer.pr = merged(); await git.sync(); } else done(f, awaited.id);
    await f.dispatch();
    expect(row(f, a.id)).toBeDefined();
    expect(holders(f)).toEqual([h.id]);
    expect((await f.call("listTaskCardMeta", { taskIds: [a.id] })).metadata[0].pauses).toEqual([expect.objectContaining({ signal: "manual", eventHappened: true, until: null })]);
    expect((await f.call("listPauses", { taskId: a.id })).pauses).toEqual([expect.objectContaining({ eventHappened: true, until: null })]);
    done(f, h.id);
    await f.dispatch();
    expect(row(f, a.id)).toBeUndefined();
    expect(f.starts().filter((start) => start.task_id === c.id)).toEqual([]);
    expect(resumed(f, a.id)).toEqual([expect.stringMatching(/^Resumed: the awaited event happened \(pause: waits for a release; waits for \[/)]);
    await vi.waitFor(() => expect(told(f)).toHaveLength(1));
    await sweepPauseSignals(f.bb, f.store);
    await settle();
    expect(told(f)).toEqual([expect.stringContaining("ended: the awaited event happened at ")]);
  });

  it("gets the slot the awaited card frees, not the queued card", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
    pause(f, a.id, { untilDone: h.id });
    f.limit(1);
    f.auto(true);
    await queued(f);
    done(f, h.id);
    await f.dispatch();
    expect(row(f, a.id)).toBeUndefined();
    expect(f.starts()).toEqual([]);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });

  it.each(["queued lead card", "leadless card"])("stops the claim of a %s when the event lands while the start is prepared", async (kind) => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), awaited = f.card("Awaited", "todo");
    pause(f, a.id, { untilDone: awaited.id });
    f.limit(1);
    if (kind === "queued lead card") {
      await queued(f);
      f.auto(true);
      const read = f.holdNextRead(LEAD_B, 1);
      const run = f.dispatch();
      await vi.waitFor(() => expect(read.reached()).toBe(true));
      done(f, awaited.id);
      read.release();
      await run;
      expect(f.starts()).toEqual([]);
      expect(f.sentTo(LEAD_B)).toBe(0);
    } else {
      f.world.capability = "present";
      let reads = 0;
      f.harness.sdk.stub("hosts.list", async () => {
        if (++reads === 2) done(f, awaited.id);
        return [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }];
      });
      await f.addLeadless(f.card("Leadless", "todo"));
      f.auto(true);
      await f.dispatch();
      await settle();
      expect(f.launches()).toEqual([]);
    }
    expect(row(f, a.id)).toBeUndefined();
  });

  it("keeps the event as its cause when the deadline passes before a slot frees", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER), awaited = f.card("Awaited", "todo");
    pause(f, a.id, { untilDone: awaited.id });
    f.limit(1);
    done(f, awaited.id);
    const signals = f.harness.realtimeSignals.length;
    await f.dispatch();
    expect(f.harness.realtimeSignals.slice(signals)).toContainEqual(expect.objectContaining({ channel: "tasks:changed", payload: { taskId: a.id, projectId: f.tracker.id } }));
    later(3 * HOUR);
    await sweepPauseSignals(f.bb, f.store);
    expect(row(f, a.id)).toBeDefined();
    expect(holders(f)).toEqual([h.id]);
    // Attention reads it as paused too: no flag and no reminder for a card that waits to come back.
    expect(staleRows(f.db, [a.id])[0]).toMatchObject({ paused: 1 });
    expect((await f.call("listTaskCardMeta", { taskIds: [a.id] })).metadata[0].pauses).toEqual([expect.objectContaining({ eventHappened: true, until: null })]);
    expect((await f.call("listPauses", { taskId: a.id })).pauses).toEqual([expect.objectContaining({ until: null })]);
    done(f, h.id);
    await sweepPauseSignals(f.bb, f.store);
    expect(row(f, a.id)).toBeUndefined();
    expect(resumed(f, a.id)).toEqual([expect.stringContaining("the awaited event happened")]);
    await vi.waitFor(() => expect(told(f)).toHaveLength(1));
    expect(told(f)[0]).toContain("the awaited event happened");
    expect(told(f)[0]).not.toContain("expired");
  });

  it("expires as ever when the event is first seen after the deadline", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), awaited = f.card("Awaited", "todo");
    pause(f, a.id, { untilDone: awaited.id }, HOUR);
    later(2 * HOUR);
    done(f, awaited.id);
    await sweepPauseSignals(f.bb, f.store);
    expect(row(f, a.id)).toBeUndefined();
    expect(resumed(f, a.id)).toEqual([expect.stringContaining("Resumed: expired by system")]);
    await vi.waitFor(() => expect(told(f)).toHaveLength(1));
    expect(told(f)[0]).toContain(" expired at ");
  });

  it.each(["no link", "only an excluded link"])("reads an awaited PR with %s, sends nothing on its CI and returns the card on the merge", async (kind) => {
    const f = autoFixture();
    const git = gitSync(f);
    const a = active(f, "A", LEAD_A);
    if (kind !== "no link") link(f, a.id, { excluded: true });
    pause(f, a.id, { untilMerged: URL_7 });
    git.answer.pr = ci("pending");
    await git.sync();
    git.answer.pr = ci("passed");
    await git.sync();
    expect(createGitSyncStore(f.db).snapshot(f.tracker.id, { repository: REPOSITORY, number: 7 }).snapshot?.ci).toBe("passing");
    expect(f.db.prepare("SELECT count(*) AS n FROM pr_event_deliveries").get()).toEqual({ n: 0 });
    expect(row(f, a.id)).toMatchObject({ cleared_at: null });
    git.answer.pr = merged();
    await git.sync();
    await sweepPauseSignals(f.bb, f.store);
    expect(row(f, a.id)).toBeUndefined();
    expect(resumed(f, a.id)).toEqual([expect.stringContaining("the awaited event happened")]);
  });
});

/** Card A waits (or just pauses) with its own open delivering PR, and the PR message of the next sync is queued for its lead. */
async function withPrMessage(state: "passed" | "failed", wait: (f: F) => PauseWait) {
  const f = autoFixture();
  f.threads.sendMode = "queue";
  const git = gitSync(f);
  const a = active(f, "A", LEAD_A);
  f.db.prepare("UPDATE tasks SET status='in_review' WHERE id=?").run(a.id);
  link(f, a.id);
  git.answer.pr = ci("pending");
  await git.sync();
  f.limit(2);
  pause(f, a.id, wait(f));
  git.answer.pr = ci(state);
  await git.sync();
  const message = await vi.waitFor(() => {
    const found = f.threads.rows.find((candidate) => candidate.threadId === LEAD_A && candidate.content[0]!.text.includes("work-board-pr-event:"));
    expect(found).toBeDefined();
    return found!;
  });
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const queuedRow = { id: message.id, content: message.content, originPluginId: message.originPluginId, senderThreadId: null };
  const turn = async (extra: typeof queuedRow[] = []) => {
    const context = makeMessageDispatchHookContext({ thread: { id: LEAD_A }, attempt: "start-turn", queuedMessages: [queuedRow, ...extra] });
    expect(await hook(context)).toMatchObject({ action: "proceed" });
    f.threads.rows.splice(f.threads.rows.indexOf(message), 1);
    await startTurn(f, context);
  };
  return { f, git, a, turn, queuedRow };
}

describe("a PR message and a pause that waits for an event", () => {
  it.each([["passed", "its merge"], ["failed", "its merge"], ["passed", "another card"]] as const)("leaves the pause after a turn on %s CI while waiting for %s", async (state, event) => {
    let awaitedId = "";
    const { f, git, a, turn } = await withPrMessage(state, (fx) => {
      if (event === "its merge") return { untilMerged: URL_7 };
      awaitedId = fx.card("Awaited", "todo").id;
      return { untilDone: awaitedId };
    });
    await turn();
    expect(row(f, a.id)).toBeDefined();
    expect(holders(f)).toEqual([]);
    if (event === "its merge") { git.answer.pr = merged(); await git.sync(); } else done(f, awaitedId);
    await sweepPauseSignals(f.bb, f.store);
    expect(row(f, a.id)).toBeUndefined();
    expect(resumed(f, a.id)).toEqual([expect.stringContaining("the awaited event happened")]);
  });

  it("reserves only its own card's slot when the lead has another card waiting for an event", async () => {
    const { f, a, queuedRow } = await withPrMessage("failed", () => ({ untilMerged: URL_7 }));
    const awaited = f.card("Awaited", "todo"), b = active(f, "B", LEAD_A);
    pause(f, b.id, { untilDone: awaited.id });
    f.limit(1);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const context = () => makeMessageDispatchHookContext({ thread: { id: LEAD_A }, attempt: "start-turn", queuedMessages: [queuedRow] });
    const holder = active(f, "Holder", HOLDER);
    expect(await hook(context())).toMatchObject({ action: "wait" });
    done(f, holder.id);
    // The held PR message asks for no return, so the pass before its delivery leaves both waits.
    await f.dispatch();
    expect(f.db.prepare("SELECT task_id FROM task_pause_resume_requests").all()).toEqual([]);
    expect([row(f, a.id), row(f, b.id)]).not.toContain(undefined);
    expect(await hook(context())).toMatchObject({ action: "proceed" });
    expect(f.db.prepare("SELECT task_id FROM active_card_turn_claims").all()).toEqual([{ task_id: a.id }]);
    expect(holders(f)).toEqual([a.id]);
    await startTurn(f, context());
    expect(row(f, a.id)).toBeDefined();
    expect(row(f, b.id)).toBeDefined();
  });

  it("holds the slot while the PR message turn runs and frees it on idle", async () => {
    const { f, a, turn } = await withPrMessage("passed", () => ({ untilMerged: URL_7 }));
    f.limit(1);
    let running = true;
    f.harness.sdk.stub("threads.interactions.list", async () => []);
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => running && id === LEAD_A ? activeThread(id) : idleThread(id)));
    await turn();
    f.threads.acceptRequest(f.threads.requests.at(-1)!.requestId);
    const c = await queued(f);
    f.auto(true);
    await f.dispatch();
    expect(row(f, a.id)).toBeDefined();
    expect(f.starts()).toEqual([]);
    running = false;
    // The host's thread answer is cached for a moment.
    later(MINUTE);
    await f.harness.emitThreadEvent("thread.idle", { thread: idleThread(LEAD_A), lastAssistantText: null });
    await f.dispatch();
    expect(f.starts()).toEqual([expect.objectContaining({ task_id: c.id })]);
    expect(row(f, a.id)).toBeDefined();
  });

  it("ends a plain pause", async () => {
    const { f, a, turn } = await withPrMessage("passed", () => ({}));
    await turn();
    expect(row(f, a.id)).toBeUndefined();
    expect(resumed(f, a.id)).toEqual([expect.stringContaining("Resumed: turn started")]);
  });

  it("ends the pause when another session's message starts the same turn", async () => {
    const { f, a, turn } = await withPrMessage("passed", () => ({ untilMerged: URL_7 }));
    const report = { id: "qm_report", content: [{ type: "text" as const, text: "The build is ready", mentions: [] as [] }], originPluginId: null as never, senderThreadId: OTHER as never };
    await turn([report]);
    expect(row(f, a.id)).toBeUndefined();
  });
});

describe("a new head on the waiting card's own PR", () => {
  it.each(["event", "plain"])("moves the card to review; the %s pause", async (kind) => {
    const f = autoFixture();
    const git = gitSync(f);
    const a = active(f, "A", LEAD_A), awaited = f.card("Awaited", "todo");
    link(f, a.id);
    pause(f, a.id, kind === "event" ? { untilDone: awaited.id } : {});
    await git.sync();
    expect(f.status(a)).toBe("in_review");
    if (kind === "event") expect(row(f, a.id)).toBeDefined();
    else expect(row(f, a.id)).toBeUndefined();
  });
});

describe("naming the event", () => {
  it("refuses an event that has happened, two events and a PR nothing would read", async () => {
    const f = autoFixture();
    const git = gitSync(f);
    const a = active(f, "A", LEAD_A), finished = f.card("Finished", "todo");
    done(f, finished.id);
    expect(() => pause(f, a.id, { untilDone: finished.id })).toThrow("already Done");
    link(f, a.id);
    git.answer.pr = merged();
    await git.sync();
    expect(() => pause(f, a.id, { untilMerged: URL_7 })).toThrow("already merged");
    expect(() => pause(f, a.id, { untilMerged: "https://github.com/example/elsewhere/pull/1" })).toThrow("sync settings");
    expect(() => pause(f, a.id, { untilMerged: URL_7, untilDone: finished.id })).toThrow("one event");
    expect(row(f, a.id)).toBeUndefined();
    const key = f.store.tasks.getTask(a.id)!.key, other = f.store.tasks.getTask(finished.id)!.key;
    const both = await f.harness.runCli(["pause", key, "--reason", "waits", "--for", "1h", "--until-done", other, "--until-merged", URL_7]);
    expect(both.exitCode).not.toBe(0);
    expect(both.stderr).toContain("not both");
    const outside = await f.harness.runCli(["pause", key, "--reason", "waits", "--for", "1h", "--until-merged", "https://github.com/example/elsewhere/pull/1"]);
    expect(outside.exitCode).not.toBe(0);
    expect(row(f, a.id)).toBeUndefined();
  });

  it("is written on the card from the command line, and Extend keeps it", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), awaited = f.card("Awaited", "todo");
    const key = f.store.tasks.getTask(a.id)!.key, other = f.store.tasks.getTask(awaited.id)!.key;
    const set = await f.harness.runCli(["pause", key, "--reason", "waits for a release", "--for", "1h", "--until-done", other]);
    expect(set).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("returns by itself") });
    const first = row(f, a.id)!;
    expect(first).toMatchObject({ wait_task_id: awaited.id, reason: expect.stringContaining(`waits for [${other}](`) });
    await f.call("pauseTask", { taskId: a.id, reason: first.reason, durationMs: 4 * HOUR, actor: MANAGER, keepEvent: true });
    expect(row(f, a.id)).toMatchObject({ wait_task_id: awaited.id, reason: first.reason });
    done(f, awaited.id);
    await sweepPauseSignals(f.bb, f.store);
    expect(row(f, a.id)).toBeUndefined();
  });
});
