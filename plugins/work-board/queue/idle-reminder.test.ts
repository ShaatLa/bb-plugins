import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { MANAGER } from "../attention/fixtures";
import { fixture, fixtures } from "../schedule/fixture";
import { receiptPolling } from "../steer";
import { bbCli, resetCapacityCache } from "./capacity";
import { MAX_OBSERVATION_GAP_MS, idleReport, inspectQueuedDigest, observeProject, sweepIdleReminders as sweep } from "./idle-reminder";
import { endEpisode } from "./reminder-settings";
import { resetUnknownWindows, sweepStartQueues } from "./start-queue";
import { currentStay } from "./store";

/**
 * The deadline tests below are about when a reminder may be written, with a verified change always waiting: before every sweep each head gains a capacity
 * transition, as if the host kept blocking and freeing it. The `suppression` suites turn this off and change the queues for real.
 */
let changing = true;
const sweepIdleReminders: typeof sweep = (bb, store, nowMs) => {
  if (changing) bb.storage.database().prepare("UPDATE queue_head_states SET generation=generation+1").run();
  return sweep(bb, store, nowMs);
};
const realRun = bbCli.run;
const cli = { project: "ok" as "ok" | "fail", limit: 8, total: 5 };
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-01T10:00:00.000Z");
beforeEach(() => {
  changing = true;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  receiptPolling.tries = 1; receiptPolling.delayMs = 0;
  Object.assign(cli, { project: "ok", limit: 8, total: 5 });
  resetCapacityCache(); resetUnknownWindows();
  bbCli.run = async (args) => {
    if (args[0] === "project") { if (cli.project === "fail") throw new Error("bb project show exited 1"); return JSON.stringify({ sources: [{ isDefault: true, hostId: "host_a" }] }); }
    if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Example Mac", effectiveLimit: cli.limit }] });
    if (args[0] === "thread") return JSON.stringify({ total: cli.total });
    throw new Error(`unexpected bb ${args.join(" ")}`);
  };
});
afterEach(async () => { vi.useRealTimers(); bbCli.run = realRun; await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
const EXEC = "thr_exec";
const set = (f: F, key: string, value: unknown) => f.call("config.set", { projectId: f.tracker.id, key, value });
const optIn = (f: F, minutes = 120) => set(f, "queueReminderRepeat", true).then(() => set(f, "queueReminderIntervalMinutes", minutes));
const startAdd = (f: F, task: { id: string }) => f.call("queueAdd", { taskId: task.id, start: true, actor: MANAGER });
const execAdd = (f: F, task: { id: string }) => f.call("queueAdd", { taskId: task.id, threadId: EXEC, actor: "owner" });
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
const tick = async (f: F, ms = MINUTE) => { advance(ms); await sweepIdleReminders(f.bb, f.store); };
/** The reminders the owner reads in the idle report (oldest first): their state, cause and the cards they listed. */
const digests = async (f: F) => ((await f.call("queueIdleReport", { projectId: f.tracker.id, days: 30 })).digests as { createdAt: string; state: string; cause: string; ready: string[] }[]).slice().reverse();
const keysOf = (row: { ready: string[] }) => [...row.ready].sort();
const reject = (f: F) => { f.threads.sendMode = "throw"; f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 }); };
const toManager = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("work-board-queue-digest"));
/** The per-stay "next in the start queue" reminders the manager actually received (a digest is a different message), as the card keys they named. */
/** The per-stay reminder ledger rows. No RPC or CLI lists them, and a retired (canceled) row and an undelivered one both end in the same single message later, so only the row shows the retirement or that a digest admitted inline stands for the stay. */
const legacyRows = (f: F) => f.db.prepare<[], { task_key: string; state: string }>("SELECT task_key, state FROM task_start_reminders").all();
const reminded = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && !request.text.includes("work-board-queue-digest") && /next in the start queue/.test(request.text)).map((request) => /\[([A-Z]+-\d+)\]/.exec(request.text)?.[1]);
const comments = (f: F) => f.store.tasks.listTasks({ projectId: f.tracker.id }).flatMap((task) => f.store.tasks.listComments(task.id)).filter((comment) => comment.kind === "system").map((comment) => comment.body);
/** A worker session attached to the card; `working` decides whether its thread is executing. */
function worker(f: F, task: { id: string }, state: { working: boolean }, threadId = "thr_worker") {
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "delegate_existing" });
  f.harness.sdk.stub("threads.list", async () => [state.working ? makeThreadResponse({ id: threadId, status: "active", runtime: { displayStatus: "active" } }) : makeThreadResponse({ id: threadId, status: "idle" })] as never);
  f.harness.sdk.stub("threads.interactions.list", async () => []);
}

describe("the settings", () => {
  it("default to the single reminder, validate the bounds, and change one key at a time", async () => {
    const f = fixture();
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ queueReminderRepeat: false, queueReminderIntervalMinutes: 120 });
    for (const bad of [29, 1441, 60.5, "soon", true]) await expect(set(f, "queueReminderIntervalMinutes", bad)).rejects.toThrow(/30 to 1440/);
    await expect(set(f, "queueReminderRepeat", "maybe")).rejects.toThrow(/true or false/);
    await expect(set(f, "queueReminderIntervalMinutes", 30)).resolves.toMatchObject({ value: 30 });
    await expect(set(f, "queueReminderIntervalMinutes", "1440")).resolves.toMatchObject({ value: 1440 });
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueReminderRepeat" })).toMatchObject({ values: { queueReminderRepeat: false } });
    await set(f, "queueReminderRepeat", true);
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ queueReminderRepeat: true, queueReminderIntervalMinutes: 1440, scheduledStartArgs: expect.any(String) });
    await set(f, "queueReminderIntervalMinutes", null);
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "queueReminderIntervalMinutes" })).toMatchObject({ values: { queueReminderIntervalMinutes: 120 } });
    expect((await f.call("config.get", { projectId: other.id })).values).toMatchObject({ queueReminderRepeat: false, queueReminderIntervalMinutes: 120 });
  });

  it("keep today's single reminder per stay when the repeat is off, and write no digest", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await sweepStartQueues(f.bb);
    await sweepIdleReminders(f.bb, f.store);
    await tick(f, 3 * HOUR);
    await sweepStartQueues(f.bb);
    expect(reminded(f)).toEqual([a.key]);
    expect(await digests(f)).toEqual([]);
    expect(idleReport(f.db, f.tracker.id, 7).days).toEqual([]);
  });
});

describe("the digest", () => {
  const capAtOne = async (f: F) => {
    f.world.installed = false;
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 1, expectedRevision: 0 })).toMatchObject({ status: "saved" });
  };
  const slotHolder = (f: F, card: { id: string }) => {
    worker(f, card, { working: false });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(card.id);
  };

  it("omits both queue heads at the limit and offers them when a slot frees", async () => {
    const f = fixture();
    const [a, e, holder] = [f.card("A", "todo"), f.card("E", "todo"), f.card("Holder", "in_progress")];
    await startAdd(f, a); await execAdd(f, e);
    slotHolder(f, holder);
    await capAtOne(f);
    await optIn(f);
    await tick(f);
    expect(await observeProject(f.bb, f.store, f.tracker.id)).toEqual({ state: "none" });
    expect(await digests(f)).toHaveLength(0);
    f.store.tasks.updateTask(holder.id, { status: "done" });
    await tick(f);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key, e.key].sort()]);
  });

  it("offers a head that already holds its slot and keeps the episode on an unreadable admission", async () => {
    const f = fixture();
    const [a, e] = [f.card("A", "todo"), f.card("E", "todo")];
    await startAdd(f, a); await execAdd(f, e);
    slotHolder(f, e);
    await capAtOne(f);
    await optIn(f);
    await tick(f);
    expect((await digests(f)).map(keysOf)).toEqual([[e.key]]);
    const text = toManager(f)[0]!.text;
    f.harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    advance(5_000);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "unknown" });
    await tick(f);
    // The episode went on: once the admission can be read again, no fresh immediate reminder follows.
    slotHolder(f, e);
    await tick(f);
    expect(await digests(f)).toHaveLength(1);
  });

  it("withdraws a queued digest when the project becomes capped with no free slot", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    slotHolder(f, f.card("Holder", "in_progress"));
    await optIn(f);
    await tick(f);
    const text = toManager(f)[0]!.text;
    const verdict = await inspectQueuedDigest(f.bb, text, MANAGER);
    expect(verdict).toMatchObject({ state: "valid" });
    await capAtOne(f);
    expect((verdict as { current: () => boolean }).current()).toBe(false);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "stale" });
  });

  it("lists every ready card once through the queue, then again at the interval, and sends no per-stay reminder", async () => {
    const f = fixture();
    const [a, e] = [f.card("A", "todo"), f.card("E", "todo")];
    await startAdd(f, a); await execAdd(f, e);
    await optIn(f, 60);
    await sweepStartQueues(f.bb);
    expect(reminded(f)).toEqual([]);
    await tick(f);
    expect((await digests(f)).map((row) => [row.state, row.cause, keysOf(row)])).toEqual([["sent", "initial_idle_ready", [a.key, e.key].sort()]]);
    expect(toManager(f)).toHaveLength(1);
    expect(toManager(f)[0]!.text).toContain(`[${a.key}](/plugins/work-board/work-board/task/${a.key})`);
    await tick(f, 59 * MINUTE - 1000);
    expect(await digests(f)).toHaveLength(1);
    // A card joining during the episode is in the next digest and does not bypass the cooldown.
    const late = f.card("Late", "todo");
    await f.call("queueAdd", { taskId: late.id, threadId: "thr_other", actor: "owner" });
    await tick(f, 2 * MINUTE);
    expect((await digests(f)).map((row) => [row.state, row.cause, keysOf(row)])).toEqual([["sent", "initial_idle_ready", [a.key, e.key].sort()], ["sent", "interval_elapsed", [a.key, late.key, e.key].sort()]]);
    expect(toManager(f)).toHaveLength(2);
    expect(comments(f)).toEqual([]);
  });

  it("leaves out cards held on purpose: blocked, unresolved, paused and waiting on the owner; a held first card holds its executor queue", async () => {
    const f = fixture();
    const [blocker, blocked, unresolved, paused, asked, free] = ["Blocker", "Blocked", "Unresolved", "Paused", "Asked", "Free"].map((title) => f.card(title, "todo"));
    for (const card of [blocked, unresolved, paused, asked, free]) await startAdd(f, card!);
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(blocked!.id, blocker!.id);
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,parent_thread_id,created_at,updated_at) VALUES ('s1',?,?,?,'spawn_gate','[]','owner','unknown','thr_p',?,?)").run(unresolved!.id, f.tracker.id, new Date(Date.now() + 3 * HOUR).toISOString(), new Date().toISOString(), new Date().toISOString());
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p1',?,'manual','manual','thr_p','later',?,NULL,1)").run(paused!.id, new Date().toISOString());
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q1',?,?)").run(asked!.id, JSON.stringify({ kind: "decision", selectedOptionIds: [] }));
    await optIn(f);
    await tick(f);
    expect((await digests(f)).map(keysOf)).toEqual([[free!.key]]);
    // A held card at the front of an executor queue keeps the whole queue quiet.
    const [held, behind] = [f.card("Held first", "todo"), f.card("Behind", "todo")];
    await execAdd(f, held); await execAdd(f, behind);
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p2',?,'manual','manual','thr_p','later',?,NULL,1)").run(held.id, new Date().toISOString());
    const seen = await observeProject(f.bb, f.store, f.tracker.id);
    expect(seen).toMatchObject({ state: "idle", heads: [{ key: free!.key }] });
  });

  it("is withheld while a session works, though In Progress alone is not work", async () => {
    const f = fixture();
    const [a, busy] = [f.card("A", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f);
    await tick(f);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key]]); // In Progress with an idle session: no work going on
    state.working = true;
    await tick(f, 3 * HOUR);
    expect(await digests(f)).toHaveLength(1);
    state.working = false;
    await tick(f);
    // A new idle episode reminds on the next sweep.
    expect((await digests(f)).map((row) => row.cause)).toEqual(["initial_idle_ready", "initial_idle_ready"]);
  });

  it("treats an unreadable observation as unknown: no send, no end, no fresh immediate reminder after it", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 30);
    await tick(f);
    expect(await digests(f)).toHaveLength(1);
    cli.project = "fail"; resetCapacityCache();
    await tick(f, 40 * MINUTE);
    expect(await digests(f)).toHaveLength(1);
    cli.project = "ok"; resetCapacityCache();
    await tick(f, MINUTE); // the 30 minutes since the confirmed reminder have passed: due, once, as the same episode
    expect((await digests(f)).map((row) => row.cause)).toEqual(["initial_idle_ready", "interval_elapsed"]);
    // Activity that cannot be read completely is unknown too, never idle.
    const busy = f.card("Busy", "in_progress");
    worker(f, busy, { working: false });
    f.harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    expect(await observeProject(f.bb, f.store, f.tracker.id)).toMatchObject({ state: "unknown" });
  });

  it("does not replace a digest that is pending or unconfirmed, and retries only a confirmed failure", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 30);
    reject(f);
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["pending"]); // a definite failure waits for its backoff
    await tick(f, 2 * HOUR);
    expect(await digests(f)).toHaveLength(1);
    f.threads.sendMode = "inline";
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent"]);
    // An ambiguous write blocks a replacement until it is reconciled.
    f.db.prepare("UPDATE queue_digests SET state='unknown', attempted_at=?, recipient=?").run(new Date().toISOString(), MANAGER);
    f.db.prepare("UPDATE queue_idle_episodes SET anchor_at=?").run(new Date(Date.now() - 5 * HOUR).toISOString());
    f.threads.accepted.length = 0; f.threads.requests.length = 0;
    await tick(f, MINUTE);
    expect((await digests(f)).filter((row) => row.state === "pending")).toEqual([]);
    expect(await digests(f)).toHaveLength(1);
    advance(2 * HOUR);
    await sweepIdleReminders(f.bb, f.store);
    expect((await digests(f)).map((row) => row.state)).toEqual(["canceled"]); // unconfirmed after an hour: released, nothing written on a card
    await tick(f, MINUTE);
    expect((await digests(f)).map((row) => row.state)).toEqual(["canceled", "sent"]);
    expect(comments(f)).toEqual([]);
  });

  it("waits without writing on a card when the manager is not live", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    f.threads.threads.set(MANAGER, { archived: true });
    await tick(f); await tick(f, 10 * MINUTE);
    expect((await digests(f)).map((row) => row.state)).toEqual(["pending"]);
    expect(comments(f)).toEqual([]);
    f.threads.threads.set(MANAGER, {});
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent"]);
  });

  it("is withdrawn by the pre-turn check once work starts or the repeat is turned off", async () => {
    const f = fixture();
    const [a, busy] = [f.card("A", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f);
    await tick(f);
    const text = toManager(f)[0]!.text;
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "valid" });
    state.working = true;
    advance(5_000);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "stale" });
    expect(await inspectQueuedDigest(f.bb, "not a digest", MANAGER)).toBeNull();
    expect(await inspectQueuedDigest(f.bb, "<!-- work-board-queue-digest:missing -->", MANAGER)).toMatchObject({ state: "stale" });
  });

  it("is reconciled when the repeat is toggled: per-stay reminders not yet written are retired, an unsent digest is canceled", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    reject(f);
    await sweepStartQueues(f.bb);
    expect(legacyRows(f)).toEqual([{ task_key: a.key, state: "pending" }]);
    expect(reminded(f)).toEqual([]);
    await set(f, "queueReminderRepeat", true);
    expect(legacyRows(f)).toEqual([{ task_key: a.key, state: "canceled" }]);
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["pending"]);
    await set(f, "queueReminderRepeat", false);
    expect((await digests(f)).map((row) => row.state)).toEqual(["canceled"]);
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_idle_episodes").get()).toEqual({ n: 0 });
    expect(endEpisode(f.db, f.tracker.id)).toEqual([]);
  });

  it("seeds a new episode's first deadline from the last per-stay reminder the manager got", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await sweepStartQueues(f.bb);
    expect(reminded(f)).toEqual([a.key]);
    await optIn(f, 120);
    await tick(f, 30 * MINUTE);
    expect(await digests(f)).toEqual([]);
    await tick(f, 90 * MINUTE);
    expect((await digests(f)).map((row) => row.cause)).toEqual(["interval_elapsed"]);
  });
});

describe("short work bursts and the interval", () => {
  const createdAt = async (f: F) => (await digests(f)).map((row) => (Date.parse(row.createdAt) - START) / MINUTE);
  /** One sweep a minute for `minutes`; the worker is busy in the minutes `busy` accepts. */
  const run = async (f: F, state: { working: boolean }, minutes: number, busy: (minute: number) => boolean) => {
    for (let minute = 0; minute < minutes; minute++) { state.working = busy(minute); await tick(f); }
  };

  it("reminds one unchanged card once per interval while a worker alternates working and idle", async () => {
    const f = fixture();
    const [a, busy] = [f.card("A", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    await run(f, state, 120, (minute) => minute % 6 >= 3);
    expect((await digests(f)).map((row) => [row.cause, keysOf(row)])).toEqual([["initial_idle_ready", [a.key]], ["initial_idle_ready", [a.key]]]);
    const sent = await createdAt(f);
    expect(sent.map((minute) => Math.floor(minute / 60))).toEqual([0, 1]);
    expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(60);
  });

  it("counts the exact interval as due, and again from the second reminder", async () => {
    const f = fixture();
    const [a, busy] = [f.card("A", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    const sweepAt = (minutes: number, working: boolean, extraMs = 0) => { state.working = working; vi.setSystemTime(START + minutes * MINUTE + extraMs); return sweepIdleReminders(f.bb, f.store); };
    await sweepAt(1, false); // the first reminder
    await sweepAt(30, true); await sweepAt(31, false);
    await sweepAt(61, false, -1000);
    expect(await digests(f)).toHaveLength(1);
    await sweepAt(61, false);
    expect((await digests(f)).map((row) => row.cause)).toEqual(["initial_idle_ready", "interval_elapsed"]);
    // The second reminder is the new base.
    await sweepAt(90, true); await sweepAt(91, false);
    await sweepAt(121, false, -1000);
    expect(await digests(f)).toHaveLength(2);
    await sweepAt(121, false);
    expect(await digests(f)).toHaveLength(3);
  });

  it("reminds a new head, or a new stay, at once after a burst, without the card reminded a moment ago", async () => {
    const f = fixture();
    const [a, e, busy] = [f.card("A", "todo"), f.card("E", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    await tick(f);
    state.working = true; await tick(f, 5 * MINUTE); state.working = false;
    await execAdd(f, e);
    await tick(f, MINUTE);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key]]);
    state.working = true; await tick(f, 5 * MINUTE); state.working = false;
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await startAdd(f, a); // a new stay of the same card
    await tick(f, MINUTE);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key], [a.key]]);
    expect(toManager(f)).toHaveLength(3);
  });

  it("joins two heads reminded in different minutes into one digest at the later deadline, and keeps them together", async () => {
    const f = fixture();
    const [a, e, busy] = [f.card("A", "todo"), f.card("E", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    await run(f, state, 12, (minute) => minute % 5 >= 3);
    await execAdd(f, e);
    await run(f, state, 150, (minute) => minute % 5 >= 3);
    const at = await createdAt(f);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key], [a.key, e.key].sort(), [a.key, e.key].sort()]);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(60);
    expect(at[2]! - at[0]!).toBeGreaterThanOrEqual(60 + (at[1]! - at[0]!) - 5);
    expect(at[3]! - at[2]!).toBeGreaterThanOrEqual(60);
  });

  it("waits the usual interval after a digest was removed unread, in the same period", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 60);
    f.threads.sendMode = "queue";
    await tick(f);
    f.threads.rows.length = 0; // the row is gone and the gate never admitted it
    await tick(f, 40 * MINUTE);
    expect(await digests(f)).toHaveLength(1);
    await tick(f, 20 * MINUTE);
    expect(await digests(f)).toHaveLength(2);
  });

  it("does not deliver a digest whose every head was reminded meanwhile", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 60);
    reject(f);
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["pending"]);
    f.threads.sendMode = "inline"; f.threads.sendError = undefined;
    f.db.prepare("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state, attempts) VALUES ('r1',?,?,?,?,'ready','{}','owner',?,'sent',1)").run(f.tracker.id, a.id, a.key, currentStay(f.db, a.id)!.stay, new Date().toISOString());
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await tick(f, MINUTE);
    expect(toManager(f)).toEqual([]);
    expect((await digests(f)).map((row) => row.state)).toEqual(["pending"]);
  });
});

describe("the shared deadline at the pre-turn gate and at delivery", () => {
  const clock = (f: F, state: { working: boolean }) => (minutes: number, working = false) => { state.working = working; vi.setSystemTime(START + minutes * MINUTE); return sweepIdleReminders(f.bb, f.store); };

  it("withdraws a queued digest that became premature when the interval grew, without counting the digest itself", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 60);
    const sweepAt = clock(f, { working: false });
    await sweepAt(1); // reminded and admitted at minute 1
    f.threads.sendMode = "queue";
    await sweepAt(61);
    const text = toManager(f).length === 1 ? f.threads.rows.filter((row) => row.threadId === MANAGER).map((row) => f.threads.text(row))[0]! : "";
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "sent"]);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "valid" });
    await set(f, "queueReminderIntervalMinutes", 120);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "stale" });
    await set(f, "queueReminderIntervalMinutes", 60);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "valid" });
  });

  it("does not let staggered heads alone bypass the deadline once the new stay that justified an immediate digest has left", async () => {
    const f = fixture();
    const [a, e, c, busy] = [f.card("A", "todo"), f.card("E", "todo"), f.card("C", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    const sweepAt = clock(f, state);
    await sweepAt(1); // A reminded at minute 1
    await sweepAt(10, true); await execAdd(f, e); await sweepAt(11); // E is new: reminded at minute 11, A left out
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key]]);
    await sweepAt(62, true);
    await f.call("queueAdd", { taskId: c.id, threadId: "thr_other", actor: "owner" });
    reject(f);
    await sweepAt(63); // A is due, C is new, E is not due yet: the digest [A, C] is written but not delivered
    expect((await digests(f)).map((row) => [row.state, keysOf(row)]).at(-1)).toEqual(["pending", [a.key, c.key].sort()]);
    await f.call("queueRemove", { taskId: c.id, actor: MANAGER }); // the new stay leaves
    f.threads.sendMode = "inline"; f.threads.sendError = undefined;
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await sweepAt(64);
    expect(toManager(f)).toHaveLength(2);
    expect((await digests(f)).map((row) => row.state).at(-1)).toBe("pending");
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await sweepAt(71); // E's own interval is over: the remaining heads go together
    expect((await digests(f)).map((row) => [row.state, keysOf(row)]).at(-1)).toEqual(["sent", [a.key, e.key].sort()]);
    expect(toManager(f)).toHaveLength(3);
  });
});

describe("an interval changed while a digest waits to be sent", () => {
  it("gates delivery on the live interval and states it in the text", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 60);
    const sweepAt = (minutes: number) => { vi.setSystemTime(START + minutes * MINUTE); return sweepIdleReminders(f.bb, f.store); };
    await sweepAt(1);
    reject(f);
    await sweepAt(61); // due at 60 minutes: written, not delivered
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "pending"]);
    f.threads.sendMode = "inline"; f.threads.sendError = undefined;
    await set(f, "queueReminderIntervalMinutes", 120);
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await sweepAt(62);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "pending"]);
    await set(f, "queueReminderIntervalMinutes", 30);
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await sweepAt(63);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "sent"]);
    expect(toManager(f).at(-1)!.text).toContain("no more often than every 30 minutes");
  });
});

describe("what counts as a confirmation across episodes", () => {
  const clock = (f: F, state: { working: boolean }) => (minutes: number, working = false) => { state.working = working; vi.setSystemTime(START + minutes * MINUTE); return sweepIdleReminders(f.bb, f.store); };

  it("keeps two heads together when the ledger could not record one confirmation and it aged out of the recent scan", async () => {
    const f = fixture();
    const [a, e, busy] = [f.card("A", "todo"), f.card("E", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    // An earlier unsent row owns the stay's unique ledger slot, so the digest's own ledger row is ignored.
    f.db.prepare("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state, attempts) VALUES ('r0',?,?,?,?,'ready','{}','owner',?,'pending',0)").run(f.tracker.id, a.id, a.key, currentStay(f.db, a.id)!.stay, new Date().toISOString());
    const sweepAt = clock(f, state);
    await sweepAt(1); // A reminded at minute 1
    await sweepAt(10, true); await execAdd(f, e); await sweepAt(11); // E reminded at minute 11
    await sweepAt(62, true); await sweepAt(63); // A's confirmation is older than an interval, E's still cools
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key]]);
    await sweepAt(70, true); await sweepAt(70);
    expect(await digests(f)).toHaveLength(2);
    await sweepAt(71);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key], [a.key, e.key].sort()]);
  });

  it("does not carry a cooldown from a digest removed unread, however short the work burst", async () => {
    const f = fixture();
    const [a, busy] = [f.card("A", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    const sweepAt = clock(f, state);
    f.threads.sendMode = "queue";
    await sweepAt(1);
    f.threads.rows.length = 0; // gone, never admitted
    await sweepAt(10, true); await sweepAt(11);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "sent"]);
  });

  it("clamps a confirmation stamped in the future to the time of the observation", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    f.db.prepare("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state, attempts) VALUES ('rf',?,?,?,?,'ready','{}','owner',?,'sent',1)").run(f.tracker.id, a.id, a.key, currentStay(f.db, a.id)!.stay, new Date(START + 24 * HOUR).toISOString());
    await optIn(f, 60);
    const sweepAt = clock(f, { working: false });
    await sweepAt(1);
    await sweepAt(60);
    expect(await digests(f)).toEqual([]);
    await sweepAt(61);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key]]);
  });
});

describe("a confirmation stamped in the future (a clock set back)", () => {
  const clock = (f: F, state: { working: boolean }) => (minutes: number, working = false) => { state.working = working; vi.setSystemTime(START + minutes * MINUTE); return sweepIdleReminders(f.bb, f.store); };
  /** A sent per-stay reminder of the card's stay, stamped `minutes` after the start of the test. */
  const stamp = (f: F, card: { id: string; key: string }, minutes: number) => f.db.prepare("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state, attempts) VALUES (?,?,?,?,?,'ready','{}','owner',?,'sent',1)")
    .run(`future-${card.key}`, f.tracker.id, card.id, card.key, currentStay(f.db, card.id)!.stay, new Date(START + minutes * MINUTE).toISOString());
  const setup = async (futureMinutes = 24 * 60) => {
    const f = fixture();
    const [a, e, busy] = [f.card("A", "todo"), f.card("E", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    stamp(f, a, futureMinutes);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 60);
    return { f, a, e, sweepAt: clock(f, state) };
  };

  it("does not make a future-only head eligible beside a new stay: it waits an interval from the episode's start", async () => {
    const { f, a, e, sweepAt } = await setup();
    await execAdd(f, e);
    await sweepAt(1);
    expect((await digests(f)).map(keysOf)).toEqual([[e.key]]);
    await sweepAt(60);
    expect(await digests(f)).toHaveLength(1);
    await sweepAt(61);
    expect((await digests(f)).map(keysOf)).toEqual([[e.key], [a.key, e.key].sort()]);
  });

  it("is not shadowed by a later real confirmation: the real time decides, with a new head after a short burst", async () => {
    const { f, a, e, sweepAt } = await setup();
    await sweepAt(1); await sweepAt(61); // A waits an interval from the episode's start, then is reminded for real at minute 61
    expect((await digests(f)).map(keysOf)).toEqual([[a.key]]);
    await sweepAt(70, true); await execAdd(f, e); await sweepAt(71);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key]]); // A's real confirmation, 10 minutes old, is not hidden by the stamp
    await sweepAt(120, true); await sweepAt(121); // E's confirmation at minute 71 still cools: nothing, though A's interval is over
    expect(await digests(f)).toHaveLength(2);
    await sweepAt(131, true); await sweepAt(132);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [e.key], [a.key, e.key].sort()]);
  });

  it("withdraws a queued digest at pickup when the interval grew, though a stamped row exists for the stay", async () => {
    const { f, a, sweepAt } = await setup();
    await sweepAt(1); await sweepAt(61); // reminded for real at minute 61
    f.threads.sendMode = "queue";
    await sweepAt(121);
    const text = f.threads.rows.filter((row) => row.threadId === MANAGER).map((row) => f.threads.text(row))[0]!;
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [a.key]]);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "valid" });
    await set(f, "queueReminderIntervalMinutes", 120);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "stale" });
  });

  it("still makes progress across short work bursts: the stamp stops mattering once the clock passes it", async () => {
    const { f, a, sweepAt } = await setup(30);
    for (let minute = 1; minute <= 160; minute++) await sweepAt(minute, minute % 5 >= 3);
    const at = (await digests(f)).map((row) => (Date.parse(row.createdAt) - START) / MINUTE);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [a.key]]);
    expect(at[0]!).toBeGreaterThanOrEqual(90); // an hour after the stamp, never earlier
    expect(at[0]!).toBeLessThan(95);
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(60);
  });
});

describe("a digest the manager has not read yet", () => {
  const queuedTexts = (f: F, thread = MANAGER) => f.threads.rows.filter((row) => row.threadId === thread).map((row) => f.threads.text(row));

  it("holds the next digest while its row stays in the manager's queue, and an unreadable queue does not release it", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 30);
    f.threads.sendMode = "queue";
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent"]);
    expect(queuedTexts(f)).toHaveLength(1);
    await tick(f, 40 * MINUTE);
    expect(await digests(f)).toHaveLength(1);
    f.threads.queueFail = true;
    await tick(f, 40 * MINUTE);
    expect(await digests(f)).toHaveLength(1);
    expect(queuedTexts(f)).toHaveLength(1);
    f.threads.queueFail = false;
    f.threads.rows.length = 0; // the manager's turn consumed it
    await tick(f, MINUTE);
    expect((await digests(f)).map((row) => [row.state, row.cause])).toEqual([["sent", "initial_idle_ready"], ["sent", "interval_elapsed"]]);
    expect(queuedTexts(f)).toHaveLength(1); // only the new digest waits; the consumed one holds nothing
  });

  it("is withdrawn from a thread that is no longer the manager, and no longer holds the next digest", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 30);
    f.threads.sendMode = "queue";
    await tick(f);
    const text = queuedTexts(f)[0]!;
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "valid" });
    f.db.prepare("UPDATE attention_manager SET manager='thr_new_manager'").run();
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "stale" });
    expect(await inspectQueuedDigest(f.bb, text, "thr_new_manager")).toMatchObject({ state: "stale" }); // addressed to the old one
    await tick(f, 40 * MINUTE);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "sent"]);
    expect(queuedTexts(f, "thr_new_manager")).toHaveLength(1);
  });

  it("is stale as soon as a card it names is held, though another card it names is still ready", async () => {
    const f = fixture();
    const [a, e] = [f.card("A", "todo"), f.card("E", "todo")];
    await startAdd(f, a); await execAdd(f, e);
    await optIn(f);
    await tick(f);
    const text = toManager(f)[0]!.text;
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "valid" });
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p9',?,'manual','manual','thr_p','later',?,NULL,1)").run(e.id, new Date().toISOString());
    advance(5_000);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "stale" });
    expect(await observeProject(f.bb, f.store, f.tracker.id)).toMatchObject({ state: "idle", heads: [{ key: a.key }] });
  });

  it("guards at consumption: the named stay must still be the head right then", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    await tick(f);
    const verdict = await inspectQueuedDigest(f.bb, toManager(f)[0]!.text, MANAGER);
    expect(verdict).toMatchObject({ state: "valid" });
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await startAdd(f, a); // a new stay of the same card
    expect((verdict as { current: () => boolean }).current()).toBe(false);
  });
});

describe("the per-stay ledger around opting in", () => {
  const ledger = (f: F) => f.db.prepare<[], { task_key: string; state: string; last_error: string | null }>("SELECT task_key, state, last_error FROM task_start_reminders ORDER BY created_at, rowid").all();

  it("retires only a row never written, remembers a delivered one, and reminds an unsent stay again after opting out", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    reject(f);
    await sweepStartQueues(f.bb);
    await set(f, "queueReminderRepeat", true);
    expect(ledger(f)).toEqual([{ task_key: a.key, state: "canceled", last_error: expect.stringContaining("retired") }]);
    await set(f, "queueReminderRepeat", false);
    f.threads.sendMode = "inline"; f.threads.sendError = undefined;
    await sweepStartQueues(f.bb);
    expect(ledger(f).map((row) => row.state)).toEqual(["canceled", "sent"]); // never delivered: it is reminded now
    await set(f, "queueReminderRepeat", true);
    expect(ledger(f).map((row) => row.state)).toEqual(["canceled", "sent"]); // delivered: it stays reminded
  });

  it("does not remind a stay again after opting out when a digest already did", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent"]);
    expect(ledger(f)).toEqual([{ task_key: a.key, state: "sent", last_error: null }]);
    await set(f, "queueReminderRepeat", false);
    const before = f.threads.requests.length;
    await sweepStartQueues(f.bb);
    expect(ledger(f)).toHaveLength(1);
    expect(f.threads.requests).toHaveLength(before);
  });
});

describe("a queued digest and the per-stay ledger", () => {
  const ledger = (f: F) => f.db.prepare<[], { task_key: string; state: string; detail: string }>("SELECT task_key, state, detail FROM task_start_reminders WHERE state<>'canceled' ORDER BY created_at, rowid").all();
  const gate = (f: F) => {
    registerDispatchGate(f.bb);
    const decide = f.harness.registrations.hooks["message.dispatch"]!;
    return () => decide(makeMessageDispatchHookContext({ thread: { id: MANAGER }, queuedMessages: f.threads.rows.filter((row) => row.threadId === MANAGER).map((row) => ({ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null })) }));
  };

  it("does not suppress the default reminder when the repeat is turned off before the manager read the digest", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    f.threads.sendMode = "queue";
    await tick(f);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent"]);
    expect(ledger(f)).toEqual([]); // enqueued, not admitted: the stay is not reminded yet
    await set(f, "queueReminderRepeat", false);
    f.threads.sendMode = "inline";
    await sweepStartQueues(f.bb);
    expect(ledger(f).map((row) => [row.task_key, row.state, JSON.parse(row.detail).digest])).toEqual([[a.key, "sent", undefined]]);
  });

  it("counts a digest in the ledger once the gate admits it, so the default reminder is not sent on top", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    f.threads.sendMode = "queue";
    await tick(f);
    const decide = gate(f);
    expect(await decide()).toEqual({ action: "proceed" });
    expect(ledger(f).map((row) => [row.task_key, JSON.parse(row.detail).digest !== undefined])).toEqual([[a.key, true]]);
    expect(f.db.prepare("SELECT waiting FROM queue_digests").get()).toEqual({ waiting: 0 });
    f.threads.rows.length = 0;
    await set(f, "queueReminderRepeat", false);
    f.threads.sendMode = "inline";
    await sweepStartQueues(f.bb);
    expect(ledger(f)).toHaveLength(1);
    expect(f.threads.requests.filter((request) => request.text.includes("start queue"))).toEqual([]);
  });

  it("does not mark a digest admitted when the turn-start work throws, only once the turn is let through", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    f.threads.sendMode = "queue";
    await tick(f);
    gate(f);
    f.threads.addRow(MANAGER, "A real follow-up", "user");
    const decide = f.harness.registrations.hooks["message.dispatch"]!;
    const context = () => makeMessageDispatchHookContext({ thread: { id: MANAGER }, attempt: "start-turn", queuedMessages: f.threads.rows.filter((row) => row.threadId === MANAGER).map((row) => ({ id: row.id, content: row.content, originPluginId: row.originPluginId, senderThreadId: null })) });
    // The real input starts a turn, which ends pauses in a transaction; it fails, and the gate answers wait.
    // The failure is injected into the pause bookkeeping's own read, so it hits however the transactions around it are ordered.
    const prepare = f.db.prepare.bind(f.db) as (sql: string) => unknown;
    const failing = vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => { if (sql.includes("SELECT DISTINCT x.task_id FROM task_threads x")) throw new Error("pause bookkeeping failed"); return prepare(sql); }) as never);
    expect(await decide(context())).toMatchObject({ action: "wait" });
    failing.mockRestore();
    expect(f.db.prepare("SELECT admitted_at, waiting FROM queue_digests").get()).toEqual({ admitted_at: null, waiting: 1 });
    expect(ledger(f)).toEqual([]);
    expect(await decide(context())).toEqual({ action: "proceed" });
    expect(f.db.prepare("SELECT waiting FROM queue_digests").get()).toEqual({ waiting: 0 });
    expect(ledger(f)).toHaveLength(1);
  });

  it("leaves surviving stays unreminded when a stale digest is withdrawn", async () => {
    const f = fixture();
    const [a, e] = [f.card("A", "todo"), f.card("E", "todo")];
    await startAdd(f, a); await execAdd(f, e);
    await optIn(f);
    f.threads.sendMode = "queue";
    await tick(f);
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p7',?,'manual','manual','thr_p','later',?,NULL,1)").run(e.id, new Date().toISOString());
    advance(5_000);
    const decide = gate(f);
    expect(await decide()).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
    await vi.waitFor(() => expect(f.threads.rows.filter((row) => row.threadId === MANAGER)).toEqual([]));
    expect(ledger(f)).toEqual([]);
    await set(f, "queueReminderRepeat", false);
    f.threads.sendMode = "inline";
    await sweepStartQueues(f.bb);
    expect(ledger(f).map((row) => row.task_key)).toContain(a.key);
  });

  it("never revives a queued digest of an ended idle episode when the next episode opens with the same heads", async () => {
    const f = fixture();
    const [a, busy] = [f.card("A", "todo"), f.card("Busy", "in_progress")];
    await startAdd(f, a);
    const state = { working: false };
    worker(f, busy, state);
    await optIn(f, 30);
    f.threads.sendMode = "queue";
    await tick(f);
    const old = f.threads.rows.filter((row) => row.threadId === MANAGER).map((row) => f.threads.text(row))[0]!;
    expect(await inspectQueuedDigest(f.bb, old, MANAGER)).toMatchObject({ state: "valid" });
    state.working = true;
    await tick(f, MINUTE);
    state.working = false;
    await tick(f, MINUTE); // the next idle episode, the same head
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_idle_episodes").get()).toEqual({ n: 1 });
    expect(await inspectQueuedDigest(f.bb, old, MANAGER)).toMatchObject({ state: "stale" });
  });

  it("warns, bounded, when the manager's queue stays unreadable, and keeps holding", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 30);
    f.threads.sendMode = "queue";
    await tick(f);
    const warn = vi.spyOn(f.bb.log, "warn");
    const unreadable = () => warn.mock.calls.filter(([message]) => /unreadable/.test(String(message))).length;
    f.threads.queueFail = true;
    await tick(f, MINUTE);
    await tick(f, 10 * MINUTE);
    expect(unreadable()).toBe(0);
    await tick(f, 25 * MINUTE);
    expect(unreadable()).toBe(1);
    await tick(f, 20 * MINUTE);
    expect(unreadable()).toBe(1);
    await tick(f, 45 * MINUTE);
    expect(unreadable()).toBe(2);
    expect((await digests(f))).toHaveLength(1);
  });
});

describe("the daily evidence", () => {
  it("charges continuous idle-ready minutes to the project once and to each head, skipping gaps, and splits at UTC midnight", async () => {
    const f = fixture();
    const [a, e] = [f.card("A", "todo"), f.card("E", "todo")];
    await startAdd(f, a); await execAdd(f, e);
    await optIn(f);
    vi.setSystemTime(Date.parse("2026-12-01T23:58:00.000Z"));
    await sweepIdleReminders(f.bb, f.store);
    await tick(f, 3 * MINUTE); // 23:58 -> 00:01 is over the gap limit
    expect(idleReport(f.db, f.tracker.id, 7).days.every((day) => day.idleReadyHours === 0)).toBe(true);
    await tick(f, 2 * MINUTE); // 00:01 -> 00:03
    await tick(f, MAX_OBSERVATION_GAP_MS - 60_000);
    const report = idleReport(f.db, f.tracker.id, 3);
    expect(report.days.map((day) => [day.day, day.idleReadyHours])).toEqual([["2026-12-01", 0], ["2026-12-02", 0.06]]); // 120 s + 90 s: the 180 s gap before them is not charged
    expect(report.days[1]!.headHours).toEqual({ start: 0.06, [EXEC]: 0.06 });
    expect(report.days.map((day) => day.reminders)).toEqual([1, 0]); // the first digest went out on the first sweep, on 12-01
    expect(report.digests).toHaveLength(1);
  });

  it("splits one interval that crosses UTC midnight between the two days", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    vi.setSystemTime(Date.parse("2026-12-01T23:59:00.000Z"));
    await sweepIdleReminders(f.bb, f.store);
    await tick(f, 2 * MINUTE - 30_000); // 23:59:00 -> 00:00:30 is 90 s
    const days = idleReport(f.db, f.tracker.id, 3).days;
    expect(days.map((day) => [day.day, day.idleReadyHours, day.headHours.start])).toEqual([["2026-12-01", 0.02, 0.02], ["2026-12-02", 0.01, 0.01]]);
    expect(days[0]!.reminders).toBe(1);
  });

  it("charges nothing across an unknown read or while a session works", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    await sweepIdleReminders(f.bb, f.store);
    cli.project = "fail"; resetCapacityCache();
    await tick(f, MINUTE);
    cli.project = "ok"; resetCapacityCache();
    await tick(f, MINUTE);
    expect(idleReport(f.db, f.tracker.id, 7).days.every((day) => day.idleReadyHours === 0)).toBe(true);
    await tick(f, MINUTE);
    expect(idleReport(f.db, f.tracker.id, 1).days[0]!.idleReadyHours).toBe(0.02);
  });
});
