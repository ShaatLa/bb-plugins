import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { MANAGER } from "../attention/fixtures";
import { fixture, fixtures } from "../schedule/fixture";
import { receiptPolling } from "../steer";
import { bbCli, resetCapacityCache } from "./capacity";
import { MAX_OBSERVATION_GAP_MS, idleReport, inspectQueuedDigest, observeProject, sweepIdleReminders } from "./idle-reminder";
import { endEpisode } from "./reminder-settings";
import { resetUnknownWindows, sweepStartQueues } from "./start-queue";

const realRun = bbCli.run;
const cli = { project: "ok" as "ok" | "fail", limit: 8, total: 5 };
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-01T10:00:00.000Z");
beforeEach(() => {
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
const digests = (f: F) => f.db.prepare<[], { state: string; cause: string; detail: string; digest_id: string }>("SELECT state, cause, detail, digest_id FROM queue_digests ORDER BY created_at, rowid").all();
const keysOf = (row: { detail: string }) => (JSON.parse(row.detail) as { heads: { key: string }[] }).heads.map((head) => head.key).sort();
const reject = (f: F) => { f.threads.sendMode = "throw"; f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 }); };
const toManager = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("work-board-queue-digest"));
const legacyRows = (f: F) => f.db.prepare<[], { task_key: string; state: string }>("SELECT task_key, state FROM task_start_reminders").all();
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
    expect(legacyRows(f)).toEqual([{ task_key: a.key, state: "sent" }]);
    expect(digests(f)).toEqual([]);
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
    expect(digests(f)).toHaveLength(0);
    f.store.tasks.updateTask(holder.id, { status: "done" });
    await tick(f);
    expect(digests(f).map(keysOf)).toEqual([[a.key, e.key].sort()]);
  });

  it("offers a head that already holds its slot and keeps the episode on an unreadable admission", async () => {
    const f = fixture();
    const [a, e] = [f.card("A", "todo"), f.card("E", "todo")];
    await startAdd(f, a); await execAdd(f, e);
    slotHolder(f, e);
    await capAtOne(f);
    await optIn(f);
    await tick(f);
    expect(digests(f).map(keysOf)).toEqual([[e.key]]);
    const text = toManager(f)[0]!.text;
    f.harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    advance(5_000);
    expect(await inspectQueuedDigest(f.bb, text, MANAGER)).toMatchObject({ state: "unknown" });
    await tick(f);
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_idle_episodes").get()).toEqual({ n: 1 });
    expect(digests(f)).toHaveLength(1);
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
    expect(legacyRows(f)).toEqual([]);
    await tick(f);
    expect(digests(f).map((row) => [row.state, row.cause, keysOf(row)])).toEqual([["sent", "initial_idle_ready", [a.key, e.key].sort()]]);
    expect(toManager(f)).toHaveLength(1);
    expect(toManager(f)[0]!.text).toContain(`[${a.key}](/plugins/work-board/work-board/task/${a.key})`);
    await tick(f, 59 * MINUTE - 1000);
    expect(digests(f)).toHaveLength(1);
    // A card joining during the episode is in the next digest and does not bypass the cooldown.
    const late = f.card("Late", "todo");
    await f.call("queueAdd", { taskId: late.id, threadId: "thr_other", actor: "owner" });
    await tick(f, 2 * MINUTE);
    expect(digests(f).map((row) => [row.state, row.cause, keysOf(row)])).toEqual([["sent", "initial_idle_ready", [a.key, e.key].sort()], ["sent", "interval_elapsed", [a.key, late.key, e.key].sort()]]);
    expect(toManager(f)).toHaveLength(2);
    expect(comments(f)).toEqual([]);
  });

  it("leaves out cards held on purpose: blocked, scheduled, paused and waiting on the owner; a held first card holds its executor queue", async () => {
    const f = fixture();
    const [blocker, blocked, scheduled, paused, asked, free] = ["Blocker", "Blocked", "Scheduled", "Paused", "Asked", "Free"].map((title) => f.card(title, "todo"));
    for (const card of [blocked, scheduled, paused, asked, free]) await startAdd(f, card!);
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(blocked!.id, blocker!.id);
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,parent_thread_id,created_at,updated_at) VALUES ('s1',?,?,?,'spawn_gate','[]','owner','scheduled','thr_p',?,?)").run(scheduled!.id, f.tracker.id, new Date(Date.now() + 3 * HOUR).toISOString(), new Date().toISOString(), new Date().toISOString());
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p1',?,'manual','manual','thr_p','later',?,NULL,1)").run(paused!.id, new Date().toISOString());
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q1',?,?)").run(asked!.id, JSON.stringify({ kind: "decision", selectedOptionIds: [] }));
    await optIn(f);
    await tick(f);
    expect(digests(f).map(keysOf)).toEqual([[free!.key]]);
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
    expect(digests(f).map(keysOf)).toEqual([[a.key]]); // In Progress with an idle session: no work going on
    state.working = true;
    await tick(f, 3 * HOUR);
    expect(digests(f)).toHaveLength(1);
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_idle_episodes").get()).toEqual({ n: 0 });
    state.working = false;
    await tick(f);
    // A new idle episode reminds on the next sweep.
    expect(digests(f).map((row) => row.cause)).toEqual(["initial_idle_ready", "initial_idle_ready"]);
  });

  it("treats an unreadable observation as unknown: no send, no end, no fresh immediate reminder after it", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 30);
    await tick(f);
    expect(digests(f)).toHaveLength(1);
    cli.project = "fail"; resetCapacityCache();
    await tick(f, 40 * MINUTE);
    expect(digests(f)).toHaveLength(1);
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_idle_episodes").get()).toEqual({ n: 1 });
    cli.project = "ok"; resetCapacityCache();
    await tick(f, MINUTE); // the 30 minutes since the confirmed reminder have passed: due, once, as the same episode
    expect(digests(f).map((row) => row.cause)).toEqual(["initial_idle_ready", "interval_elapsed"]);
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
    expect(digests(f).map((row) => row.state)).toEqual(["pending"]); // a definite failure waits for its backoff
    await tick(f, 2 * HOUR);
    expect(digests(f)).toHaveLength(1);
    f.threads.sendMode = "inline";
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await tick(f);
    expect(digests(f).map((row) => row.state)).toEqual(["sent"]);
    // An ambiguous write blocks a replacement until it is reconciled.
    f.db.prepare("UPDATE queue_digests SET state='unknown', attempted_at=?, recipient=?").run(new Date().toISOString(), MANAGER);
    f.db.prepare("UPDATE queue_idle_episodes SET anchor_at=?").run(new Date(Date.now() - 5 * HOUR).toISOString());
    f.threads.accepted.length = 0; f.threads.requests.length = 0;
    await tick(f, MINUTE);
    expect(digests(f).filter((row) => row.state === "pending")).toEqual([]);
    expect(digests(f)).toHaveLength(1);
    advance(2 * HOUR);
    await sweepIdleReminders(f.bb, f.store);
    expect(digests(f).map((row) => row.state)).toEqual(["canceled"]); // unconfirmed after an hour: released, nothing written on a card
    await tick(f, MINUTE);
    expect(digests(f).map((row) => row.state)).toEqual(["canceled", "sent"]);
    expect(comments(f)).toEqual([]);
  });

  it("waits without writing on a card when the manager is not live", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f);
    f.threads.threads.set(MANAGER, { archived: true });
    await tick(f); await tick(f, 10 * MINUTE);
    expect(digests(f).map((row) => row.state)).toEqual(["pending"]);
    expect(comments(f)).toEqual([]);
    f.threads.threads.set(MANAGER, {});
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await tick(f);
    expect(digests(f).map((row) => row.state)).toEqual(["sent"]);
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
    await set(f, "queueReminderRepeat", true);
    expect(legacyRows(f)).toEqual([{ task_key: a.key, state: "canceled" }]);
    await tick(f);
    expect(digests(f).map((row) => row.state)).toEqual(["pending"]);
    await set(f, "queueReminderRepeat", false);
    expect(digests(f).map((row) => row.state)).toEqual(["canceled"]);
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_idle_episodes").get()).toEqual({ n: 0 });
    expect(endEpisode(f.db, f.tracker.id)).toEqual([]);
  });

  it("seeds a new episode's first deadline from the last per-stay reminder the manager got", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await sweepStartQueues(f.bb);
    expect(legacyRows(f)).toEqual([{ task_key: a.key, state: "sent" }]);
    await optIn(f, 120);
    await tick(f, 30 * MINUTE);
    expect(digests(f)).toEqual([]);
    await tick(f, 90 * MINUTE);
    expect(digests(f).map((row) => row.cause)).toEqual(["interval_elapsed"]);
  });
});

describe("a digest the manager has not read yet", () => {
  const queuedTexts = (f: F, thread = MANAGER) => f.threads.rows.filter((row) => row.threadId === thread).map((row) => f.threads.text(row));
  const waitingFlags = (f: F) => f.db.prepare<[], { state: string; waiting: number; queued_message_id: string | null }>("SELECT state, waiting, queued_message_id FROM queue_digests ORDER BY created_at, rowid").all();

  it("holds the next digest while its row stays in the manager's queue, and an unreadable queue does not release it", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await optIn(f, 30);
    f.threads.sendMode = "queue";
    await tick(f);
    expect(waitingFlags(f)).toEqual([{ state: "sent", waiting: 1, queued_message_id: expect.any(String) }]);
    await tick(f, 40 * MINUTE);
    expect(digests(f)).toHaveLength(1);
    f.threads.queueFail = true;
    await tick(f, 40 * MINUTE);
    expect(digests(f)).toHaveLength(1);
    expect(waitingFlags(f)[0]!.waiting).toBe(1);
    f.threads.queueFail = false;
    f.threads.rows.length = 0; // the manager's turn consumed it
    await tick(f, MINUTE);
    expect(digests(f).map((row) => [row.state, row.cause])).toEqual([["sent", "initial_idle_ready"], ["sent", "interval_elapsed"]]);
    expect(waitingFlags(f).map((row) => row.waiting)).toEqual([0, 1]);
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
    expect(digests(f).map((row) => row.state)).toEqual(["sent", "sent"]);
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
    expect(digests(f).map((row) => row.state)).toEqual(["sent"]);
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
    expect(digests(f).map((row) => row.state)).toEqual(["sent"]);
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
    const failing = vi.spyOn(f.db, "transaction").mockImplementationOnce((() => { throw new Error("pause bookkeeping failed"); }) as never);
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
    expect(digests(f)).toHaveLength(1);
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
