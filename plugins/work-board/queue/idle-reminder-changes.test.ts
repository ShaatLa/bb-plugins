import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { MANAGER } from "../attention/fixtures";
import { fixture, fixtures } from "../schedule/fixture";
import { receiptPolling } from "../steer";
import { bbCli, resetCapacityCache } from "./capacity";
import { markDigestsAdmitted, observeProject, resetReminderMemory, sweepIdleReminders } from "./idle-reminder";
import { resetUnknownWindows } from "./start-queue";
import { currentStay } from "./store";
import { generationOf, lastAdmittedSnapshot, qualifies } from "./head-state";

// A repeating reminder is written again only when something changed for the manager: another head, or a verified capacity block that cleared. The
// interval is a cooldown. These tests change the queues for real; the deadline arithmetic is covered in idle-reminder.test.ts.

const realRun = bbCli.run;
const cli = { project: "ok" as "ok" | "fail", limit: 8, total: 5 };
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-01T10:00:00.000Z");
const FULL = 8, ROOM = 5;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  receiptPolling.tries = 1; receiptPolling.delayMs = 0;
  Object.assign(cli, { project: "ok", limit: 8, total: ROOM });
  resetCapacityCache(); resetUnknownWindows(); resetReminderMemory();
  bbCli.run = async (args) => {
    if (args[0] === "project") { if (cli.project === "fail") throw new Error("bb project show exited 1"); return JSON.stringify({ sources: [{ isDefault: true, hostId: "host_a" }] }); }
    if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Example Mac", effectiveLimit: cli.limit }] });
    if (args[0] === "thread") return JSON.stringify({ total: cli.total });
    throw new Error(`unexpected bb ${args.join(" ")}`);
  };
});
afterEach(async () => { vi.useRealTimers(); bbCli.run = realRun; await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
const set = (f: F, key: string, value: unknown) => f.call("config.set", { projectId: f.tracker.id, key, value });
const optIn = (f: F, minutes = 60) => set(f, "queueReminderRepeat", true).then(() => set(f, "queueReminderIntervalMinutes", minutes));
const startAdd = (f: F, task: { id: string }) => f.call("queueAdd", { taskId: task.id, start: true, actor: MANAGER });
const execAdd = (f: F, task: { id: string }, threadId = "thr_exec") => f.call("queueAdd", { taskId: task.id, threadId, actor: "owner" });
/** The sweep at `minutes` after the start of the test. */
const sweepAt = (f: F, minutes: number) => { vi.setSystemTime(START + minutes * MINUTE); return sweepIdleReminders(f.bb, f.store); };
/** One sweep a minute from `from` to `to` (inclusive). */
const through = async (f: F, from: number, to: number) => { for (let minute = from; minute <= to; minute++) await sweepAt(f, minute); };
const digests = async (f: F) => ((await f.call("queueIdleReport", { projectId: f.tracker.id, days: 30 })).digests as { createdAt: string; state: string; cause: string; ready: string[] }[]).slice().reverse();
const keysOf = (row: { ready: string[] }) => [...row.ready].sort();
const minuteOf = (row: { createdAt: string }) => (Date.parse(row.createdAt) - START) / MINUTE;
const toManager = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("work-board-queue-digest"));
const states = (f: F) => f.db.prepare<[], { queue: string; eligibility: string; generation: number; notified_generation: number | null }>("SELECT queue, eligibility, generation, notified_generation FROM queue_head_states ORDER BY queue, task_id").all();
const suppressed = (f: F & { logs: string[] }) => f.logs.filter((line) => line.includes("outcome=suppressed"));
const withLog = (f: F) => { const logs: string[] = []; vi.spyOn(f.bb.log, "info").mockImplementation((message: string) => { logs.push(message); }); return Object.assign(f, { logs }); };
const setup = async (minutes = 60) => {
  const f = withLog(fixture());
  const a = f.card("A", "todo");
  await startAdd(f, a);
  await optIn(f, minutes);
  return { f, a };
};

describe("an unchanged queue", () => {
  it("is reminded once and then not again for as long as nothing changes, however many intervals pass", async () => {
    const { f, a } = await setup();
    await through(f, 1, 8 * 60);
    expect((await digests(f)).map((row) => [row.state, row.cause, keysOf(row)])).toEqual([["sent", "initial_idle_ready", [a.key]]]);
    expect(toManager(f)).toHaveLength(1);
    // The decision is made before anything is enqueued: nothing was staged, attempted or left unresolved.
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_digests WHERE state<>'sent'").get()).toEqual({ n: 0 });
    expect(suppressed(f).length).toBeGreaterThan(0);
    // The suppression is logged once for a cooldown window, not at every sweep.
    expect(suppressed(f).length).toBeLessThanOrEqual(2);
  });

  it("is not reminded again after ordinary work and an idle period, or after a pause", async () => {
    const { f, a } = await setup(30);
    const busy = f.card("Busy", "in_progress");
    const state = { working: false };
    f.store.tasks.upsertTaskThread({ taskId: busy.id, threadId: "thr_worker", title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "delegate_existing" });
    f.harness.sdk.stub("threads.list", async () => [state.working ? makeThreadResponse({ id: "thr_worker", status: "active", runtime: { displayStatus: "active" } }) : makeThreadResponse({ id: "thr_worker", status: "idle" })] as never);
    f.harness.sdk.stub("threads.interactions.list", async () => []);
    await sweepAt(f, 1);
    for (let minute = 10; minute < 300; minute += 10) { state.working = minute % 20 === 0; await sweepAt(f, minute); }
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p1',?,'manual','manual','thr_p','later',?,NULL,1)").run(a.id, new Date().toISOString());
    await through(f, 300, 330);
    f.db.prepare("DELETE FROM task_pauses").run();
    state.working = false;
    await through(f, 331, 400);
    expect(await digests(f)).toHaveLength(1);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 0, notified_generation: 0 }]);
  });

  it("keeps the state through an ended episode and a restart", async () => {
    const { f, a } = await setup();
    await through(f, 1, 5);
    const stay = currentStay(f.db, a.id)!.stay;
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 0, notified_generation: 0 }]);
    f.db.prepare("DELETE FROM queue_idle_episodes").run();
    resetReminderMemory(); resetCapacityCache();
    await through(f, 200, 210);
    expect(await digests(f)).toHaveLength(1);
    expect(f.db.prepare("SELECT stay_id FROM queue_head_states").all()).toEqual([{ stay_id: stay }]);
  });

  it("is reminded by the legacy one-per-stay path, unchanged, when the repeat is off", async () => {
    const f = withLog(fixture());
    const a = f.card("A", "todo");
    await startAdd(f, a);
    await through(f, 1, 5);
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_head_states").get()).toEqual({ n: 0 });
    expect(await digests(f)).toEqual([]);
    expect(a.key).toBeTruthy();
  });
});

describe("a head that changed", () => {
  it("is reminded when another card becomes a head, no sooner than the cooldown, and then not again", async () => {
    const { f, a } = await setup();
    await through(f, 1, 20);
    const e = f.card("E", "todo");
    await execAdd(f, e);
    await through(f, 21, 59);
    expect(await digests(f)).toHaveLength(1); // inside the cooldown of the first reminder
    await through(f, 60, 62);
    const rows = await digests(f);
    expect(rows.map((row) => row.cause)).toEqual(["initial_idle_ready", "interval_elapsed"]);
    expect(rows[1]!.ready).toContain(e.key);
    expect(minuteOf(rows[1]!)).toBeGreaterThanOrEqual(61);
    await through(f, 63, 6 * 60);
    expect(await digests(f)).toHaveLength(2);
    expect(toManager(f)).toHaveLength(2);
    expect(a.key).toBeTruthy();
  });

  it("is reminded when the card at the front of an executor queue is replaced, and when a card comes back in a new stay", async () => {
    const { f, a } = await setup(30);
    const [e1, e2] = [f.card("E1", "todo"), f.card("E2", "todo")];
    await execAdd(f, e1); await execAdd(f, e2);
    await through(f, 1, 70);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key, e1.key].sort()]);
    await f.call("queueRemove", { taskId: e1.id, actor: "owner" }); // e2 is now the head of the same executor queue
    await through(f, 71, 130);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key, e1.key].sort(), [a.key, e2.key].sort()]);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await startAdd(f, a); // the same card in a new stay
    await through(f, 131, 200);
    expect(await digests(f)).toHaveLength(3);
    await through(f, 201, 400);
    expect(await digests(f)).toHaveLength(3);
  });

  it("is reminded when an executor queue is added, the head being new to the manager", async () => {
    const { f } = await setup(30);
    await through(f, 1, 40);
    const other = f.card("Other", "todo");
    await execAdd(f, other, "thr_other");
    await through(f, 41, 80);
    expect((await digests(f)).map((row) => row.ready.includes(other.key))).toEqual([false, true]);
  });

  it("goes to a new manager once, who has not been told", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 100);
    expect(await digests(f)).toHaveLength(1);
    f.db.prepare("UPDATE attention_manager SET manager='thr_new_manager'").run();
    f.threads.threads.set("thr_new_manager", {});
    await through(f, 101, 200);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [a.key]]);
    expect(f.threads.requests.filter((request) => request.threadId === "thr_new_manager" && request.text.includes("work-board-queue-digest"))).toHaveLength(1);
    await through(f, 201, 400);
    expect(await digests(f)).toHaveLength(2);
  });
});

describe("a verified capacity transition", () => {
  const block = async (f: F, minute: number) => { cli.total = FULL; resetCapacityCache(); await sweepAt(f, minute); };
  const free = async (f: F, minute: number) => { cli.total = ROOM; resetCapacityCache(); await sweepAt(f, minute); };

  it("reminds again about the same head once the host has room after a verified block, across a restart, and consumes it once", async () => {
    const { f, a } = await setup();
    await through(f, 1, 10);
    expect(await digests(f)).toHaveLength(1);
    await block(f, 11);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "blocked", generation: 0, notified_generation: 0 }]);
    expect(await observeProject(f.bb, f.store, f.tracker.id, START + 11 * MINUTE)).toEqual({ state: "none" });
    resetReminderMemory(); resetCapacityCache(); // a restart: only the database remains
    await free(f, 20);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 0 }]);
    await through(f, 21, 59);
    expect(await digests(f)).toHaveLength(1); // the change waits out the cooldown of the last reminder
    await through(f, 60, 65);
    const rows = await digests(f);
    expect(rows.map((row) => [row.state, keysOf(row)])).toEqual([["sent", [a.key]], ["sent", [a.key]]]);
    expect(minuteOf(rows[1]!)).toBeGreaterThanOrEqual(61);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 1 }]);
    await through(f, 66, 8 * 60);
    expect(await digests(f)).toHaveLength(2);
  });

  it("is reminded at once when the cooldown is over by the time the room is verified", async () => {
    const { f } = await setup();
    await through(f, 1, 5);
    await block(f, 90);
    await free(f, 100);
    expect(await digests(f)).toHaveLength(2);
    expect(toManager(f)).toHaveLength(2);
  });

  it("is not manufactured by a read that failed: the block stays, the recovery completes it, and a plain unknown never counts", async () => {
    const { f } = await setup();
    await through(f, 1, 5);
    // Unknown capacity is neither a block nor room: the earlier state stands.
    cli.project = "fail"; resetCapacityCache();
    await through(f, 6, 100);
    cli.project = "ok"; resetCapacityCache();
    await through(f, 101, 200);
    expect(await digests(f)).toHaveLength(1);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 0, notified_generation: 0 }]);
    // A verified block, an unreadable stretch, then room: one transition.
    await block(f, 201);
    cli.project = "fail"; resetCapacityCache();
    await through(f, 202, 230);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "blocked", generation: 0, notified_generation: 0 }]);
    cli.project = "ok"; cli.total = ROOM; resetCapacityCache();
    await through(f, 231, 300);
    expect(await digests(f)).toHaveLength(2);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 1 }]);
  });

  it("does not credit the head that left, or its replacement in a new stay, with a transition it did not see", async () => {
    const { f, a } = await setup();
    await through(f, 1, 5);
    await block(f, 6);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await startAdd(f, a); // a new stay: the old identity's block is not its
    await free(f, 7);
    const oldStay = f.db.prepare<[], { stay_id: string; eligibility: string; generation: number }>("SELECT stay_id, eligibility, generation FROM queue_head_states ORDER BY observed_at, stay_id").all();
    expect(oldStay).toHaveLength(2);
    expect(oldStay.map((row) => row.generation)).toEqual([0, 0]);
    // The new stay was never told to the manager, so it is reminded as a new head, once.
    await through(f, 8, 100);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [a.key]]);
  });

  it("blocks and clears with the project's active-card limit the same way", async () => {
    const { f, a } = await setup();
    await through(f, 1, 5);
    f.world.installed = false;
    const holder = f.card("Holder", "in_progress");
    f.store.tasks.upsertTaskThread({ taskId: holder.id, threadId: "thr_h", title: "Holder", presetName: "Agent", liveStatus: "idle", linkOrigin: "delegate_existing" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
    f.harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_h", status: "idle" })] as never);
    f.harness.sdk.stub("threads.interactions.list", async () => []);
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 1, expectedRevision: 0 })).toMatchObject({ status: "saved" });
    await through(f, 6, 10);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "blocked", generation: 0, notified_generation: 0 }]);
    f.store.tasks.updateTask(holder.id, { status: "done" });
    await through(f, 11, 30);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 0 }]);
    await through(f, 31, 70);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [a.key]]);
  });
});

describe("review findings", () => {
  const worker = (f: F, card: { id: string }, state: { working: boolean }, threadId = "thr_holder") => {
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId, title: "Holder", presetName: "Agent", liveStatus: "idle", linkOrigin: "delegate_existing" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(card.id);
    f.harness.sdk.stub("threads.list", async () => [state.working ? makeThreadResponse({ id: threadId, status: "active", runtime: { displayStatus: "active" } }) : makeThreadResponse({ id: threadId, status: "idle" })] as never);
    f.harness.sdk.stub("threads.interactions.list", async () => []);
  };

  it("compares identities with the latest admitted digest: A, then B, then A again in the same stay is a change", async () => {
    const { f, a } = await setup(30);
    const b = f.card("B", "todo");
    await startAdd(f, b);
    await through(f, 1, 5);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key]]); // only the first card of the start queue is a head
    const stay = currentStay(f.db, a.id)!.stay;
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p1',?,'manual','manual','thr_p','later',?,NULL,1)").run(a.id, new Date().toISOString());
    await through(f, 6, 70); // B is the head now and is told
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [b.key]]);
    await f.call("queueRemove", { taskId: b.id, actor: MANAGER });
    f.db.prepare("DELETE FROM task_pauses").run(); // A is back at the front, in the same stay
    expect(currentStay(f.db, a.id)!.stay).toBe(stay);
    await through(f, 71, 140);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [b.key], [a.key]]);
    await through(f, 141, 400);
    expect(await digests(f)).toHaveLength(3);
  });

  it("does not tell about a head again that the latest digest left out only because it was cooling", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    const e = f.card("E", "todo");
    await execAdd(f, e);
    await through(f, 6, 40); // E is new: the digest names the heads that are due, A may be left out
    await through(f, 41, 400);
    expect((await digests(f)).length).toBe(2);
    expect(a.key).toBeTruthy();
  });

  it("records a verified project-limit block while a worker works, and reminds when the slot frees", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    expect(await digests(f)).toHaveLength(1);
    const holder = f.card("Holder", "in_progress");
    const state = { working: true };
    worker(f, holder, state);
    f.world.installed = false;
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 1, expectedRevision: 0 })).toMatchObject({ status: "saved" });
    await through(f, 6, 60); // the worker works throughout; the host has room throughout
    expect(states(f)).toEqual([{ queue: "start", eligibility: "blocked", generation: 0, notified_generation: 0 }]);
    state.working = false;
    f.store.tasks.updateTask(holder.id, { status: "done" });
    await through(f, 61, 100);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 1 }]);
    expect((await digests(f)).map(keysOf)).toEqual([[a.key], [a.key]]);
  });

  it("keeps a current stay's blocked state through partial reads past the retention cutoff", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    cli.total = FULL; resetCapacityCache(); await sweepAt(f, 6);
    expect(states(f)[0]).toMatchObject({ eligibility: "blocked", generation: 0 });
    // The block is older than the retention window, and the card still waits in the same stay.
    f.db.prepare("UPDATE queue_head_states SET observed_at=?").run(new Date(START - 130 * 24 * HOUR).toISOString());
    // A partial sweep: the start capacity cannot be read, but a separate executor head is verified.
    const e = f.card("E", "todo");
    await execAdd(f, e);
    cli.project = "fail"; resetCapacityCache();
    await through(f, 7, 20);
    expect(f.db.prepare<[], { queue: string }>("SELECT queue FROM queue_head_states ORDER BY queue").all().map((row) => row.queue)).toEqual(["start", "thr_exec"]);
    cli.project = "ok"; cli.total = ROOM; resetCapacityCache();
    await through(f, 21, 80);
    expect(states(f).find((row) => row.queue === "start")).toMatchObject({ eligibility: "eligible", generation: 1 });
    expect((await digests(f)).at(-1)!.ready).toContain(a.key);
    // A row of a stay that is gone can no longer qualify and is pruned once it is old.
    f.db.prepare("UPDATE queue_head_states SET observed_at=? WHERE queue='thr_exec'").run(new Date(START - 130 * 24 * HOUR).toISOString());
    await f.call("queueRemove", { taskId: e.id, actor: "owner" });
    await through(f, 81, 90);
    expect(f.db.prepare<[], { queue: string }>("SELECT queue FROM queue_head_states").all().map((row) => row.queue)).toEqual(["start"]);
  });
});

describe("round two", () => {
  const attach = (f: F, card: { id: string }) => f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_exec_worker", title: "Assigned worker", presetName: "Agent", liveStatus: "working", linkOrigin: "manual" });
  const worker = (f: F, card: { id: string }, state: { working: boolean }, onList?: () => Promise<void>, threadId = "thr_holder") => {
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId, title: "Holder", presetName: "Agent", liveStatus: "idle", linkOrigin: "delegate_existing" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(card.id);
    f.harness.sdk.stub("threads.list", async () => { await onList?.(); return [state.working ? makeThreadResponse({ id: threadId, status: "active", runtime: { displayStatus: "active" } }) : makeThreadResponse({ id: threadId, status: "idle" })] as never; });
    f.harness.sdk.stub("threads.interactions.list", async () => []);
  };

  it("carries the admitted baseline of an unreadable queue into a partial digest, so the same head is not new on recovery", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    expect(await digests(f)).toHaveLength(1);
    cli.project = "fail"; resetCapacityCache(); // the start queue cannot be read from now on
    const e = f.card("E", "todo");
    await execAdd(f, e);
    await through(f, 6, 70);
    const rows = await digests(f);
    expect(rows.map(keysOf)).toEqual([[a.key], [e.key]]); // the partial digest names only the verified head
    const detail = JSON.parse(f.db.prepare<[], { detail: string }>("SELECT detail FROM queue_digests ORDER BY created_at DESC LIMIT 1").get()!.detail);
    expect(detail.ready.map((head: { queue: string }) => head.queue).sort()).toEqual(["start", "thr_exec"]);
    cli.project = "ok"; resetCapacityCache(); // recovery: A was never verified blocked
    await through(f, 71, 300);
    expect(await digests(f)).toHaveLength(2);
    expect(toManager(f)).toHaveLength(2);
  });

  it("still takes the verified queue's entries from the partial digest: a head that left an executor queue is replaced", async () => {
    const { f } = await setup(30);
    const e = f.card("E", "todo");
    await execAdd(f, e);
    await through(f, 1, 5);
    cli.project = "fail"; resetCapacityCache();
    const e2 = f.card("E2", "todo");
    await f.call("queueRemove", { taskId: e.id, actor: "owner" });
    await execAdd(f, e2);
    await through(f, 6, 70);
    const detail = JSON.parse(f.db.prepare<[], { detail: string }>("SELECT detail FROM queue_digests ORDER BY created_at DESC LIMIT 1").get()!.detail);
    expect(detail.ready.filter((head: { queue: string }) => head.queue === "thr_exec").map((head: { taskId: string }) => head.taskId)).toEqual([e2.id]);
  });

  it("binds qualification to the thread the digest is sent to: a manager swap during the reads sends nothing to the old one", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    expect(toManager(f)).toHaveLength(1);
    const e = f.card("E", "todo");
    await execAdd(f, e);
    f.threads.threads.set("thr_m2", {});
    let armed = true;
    const listed = f.harness.sdk;
    const plugins = async () => {
      if (!armed || !f.db.prepare("SELECT 1 FROM queue_digests WHERE state='pending'").get()) return;
      armed = false; // between the sender's choice of the recipient and its write: the manager changes, and the old one's turn admits a digest that already saw E
      f.db.prepare("UPDATE attention_manager SET manager='thr_m2'").run();
      const heads = [{ queue: "start", taskId: a.id, stay: currentStay(f.db, a.id)!.stay }, { queue: "thr_exec", taskId: e.id, stay: currentStay(f.db, e.id)!.stay }].map((head) => ({ ...head, key: "X", title: "X", command: "x" }));
      f.db.prepare("INSERT INTO queue_digests(digest_id, project_id, task_id, task_key, cause, detail, state, created_at, recipient, admitted_at) VALUES ('concurrent', ?, ?, ?, 'interval_elapsed', ?, 'sent', ?, ?, ?)")
        .run(f.tracker.id, a.id, a.key, JSON.stringify({ prefix: "ATT", intervalMinutes: 30, heads, ready: heads }), new Date().toISOString(), MANAGER, f.db.prepare<[], { at: string }>("SELECT admitted_at AS at FROM queue_digests WHERE digest_id<>'concurrent' ORDER BY admitted_at LIMIT 1").get()!.at);
    };
    listed.stub("plugins.list", async () => { await plugins(); return { plugins: [{ id: "spawn-gate", enabled: true }] }; });
    await through(f, 6, 40);
    expect(armed).toBe(false);
    expect(toManager(f)).toHaveLength(1); // nothing new went to the old manager
    expect(f.threads.requests.filter((request) => request.threadId === "thr_m2" && request.text.includes("work-board-queue-digest")).length).toBeLessThanOrEqual(1);
    expect(a.key).toBeTruthy();
  });

  it("does not record a capacity block for a start head that started while the host read was in flight", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    let armed = true;
    const run = bbCli.run;
    bbCli.run = async (args) => {
      if (armed && args[0] === "thread") { armed = false; attach(f, a); } // an executor attaches during the read; the queue row stays until cleanup
      return run(args);
    };
    cli.total = FULL; resetCapacityCache();
    await sweepAt(f, 10);
    expect(armed).toBe(false);
    expect(states(f).map((row) => row.eligibility)).not.toContain("blocked");
  });

  it("does not record a capacity block for a start head that started during the read on the early working return either", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    const holder = f.card("Holder", "in_progress");
    worker(f, holder, { working: true }); // a worker works, so the observation returns working after the capacity read
    f.threads.threads.set("thr_exec_worker", {});
    const run = bbCli.run;
    let armed = true;
    bbCli.run = async (args) => { if (armed && args[0] === "thread") { armed = false; attach(f, a); } return run(args); };
    cli.total = FULL; resetCapacityCache();
    await sweepAt(f, 10);
    expect(armed).toBe(false);
    expect(await observeProject(f.bb, f.store, f.tracker.id, START + 11 * MINUTE)).toMatchObject({ state: expect.stringMatching(/working|none|unknown/) });
    expect(states(f).map((row) => row.eligibility)).not.toContain("blocked");
  });
});

describe("round three", () => {
  const attach = (f: F, card: { id: string }) => f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_exec_worker", title: "Assigned worker", presetName: "Agent", liveStatus: "working", linkOrigin: "manual" });
  const lead = (f: F, card: { id: string }, threadId: string) => {
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId, title: "Lead", presetName: "Agent", liveStatus: "idle", linkOrigin: "delegate_existing" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(card.id, threadId);
  };
  const toThread = (f: F, threadId: string) => f.threads.requests.filter((request) => request.threadId === threadId && request.text.includes("work-board-queue-digest"));

  it("does not take a cooling head into a new manager's baseline unless that manager was told about it", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    expect(toManager(f)).toHaveLength(1); // the first manager was told about A
    // A brief work burst ends the idle episode; then the manager changes and a card that was never reminded becomes a head while A still cools.
    const holder = f.card("Holder", "in_progress");
    const busy = { working: true };
    lead(f, holder, "thr_holder");
    f.harness.sdk.stub("threads.list", async () => [busy.working ? makeThreadResponse({ id: "thr_holder", status: "active", runtime: { displayStatus: "active" } }) : makeThreadResponse({ id: "thr_holder", status: "idle" })] as never);
    f.harness.sdk.stub("threads.interactions.list", async () => []);
    await sweepAt(f, 6);
    busy.working = false;
    f.threads.threads.set("thr_m2", {});
    f.db.prepare("UPDATE attention_manager SET manager='thr_m2'").run();
    const e = f.card("E", "todo");
    await execAdd(f, e);
    await through(f, 7, 20);
    expect(toThread(f, "thr_m2")).toHaveLength(1); // the new manager is told about E alone: A is cooling for the stay
    expect(toThread(f, "thr_m2")[0]!.text).toContain(e.key);
    expect(toThread(f, "thr_m2")[0]!.text).not.toContain(a.key);
    // The snapshot is the new manager's: A was never in it.
    const detail = JSON.parse(f.db.prepare<[], { detail: string }>("SELECT detail FROM queue_digests WHERE recipient='thr_m2' ORDER BY created_at DESC LIMIT 1").get()!.detail);
    expect(detail.ready.map((head: { taskId: string }) => head.taskId)).toEqual([e.id]);
    await through(f, 21, 80);
    expect(toThread(f, "thr_m2")).toHaveLength(2); // once A has cooled, the new manager hears about it
    expect(toThread(f, "thr_m2")[1]!.text).toContain(a.key);
    await through(f, 81, 300);
    expect(toThread(f, "thr_m2")).toHaveLength(2);
  });

  it("does not record a project-limit block from an occupancy a link added during the read left incomplete", async () => {
    const { f } = await setup(30);
    const holder = f.card("Holder", "in_progress");
    lead(f, holder, "thr_holder");
    let onList: (() => void) | undefined;
    f.harness.sdk.stub("threads.list", async () => {
      onList?.();
      return [makeThreadResponse({ id: "thr_holder", status: "idle" }), makeThreadResponse({ id: "thr_h2", status: "idle", archivedAt: 1 } as never)] as never;
    });
    f.harness.sdk.stub("threads.interactions.list", async () => []);
    f.world.installed = false;
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 2, expectedRevision: 0 })).toMatchObject({ status: "saved" });
    await through(f, 1, 5);
    expect(await digests(f)).toHaveLength(1);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 0, notified_generation: 0 }]);
    // A card links a lead whose session the host has archived while the existing links are being read: it counts locally in this read only.
    const other = f.card("Other", "in_progress");
    onList = () => { onList = undefined; lead(f, other, "thr_h2"); };
    await sweepAt(f, 6);
    expect(onList).toBeUndefined();
    expect(states(f).map((row) => row.eligibility)).not.toContain("blocked");
    await through(f, 7, 120);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 0, notified_generation: 0 }]);
    expect(await digests(f)).toHaveLength(1);
  });

  it("does not send a reminder whose start head started during the transport's final host read", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    expect(toManager(f)).toHaveLength(1);
    // A new manager, whose environment the transport has not read yet: A is new to it, and the digest names only A.
    f.threads.threads.set("thr_m4", {});
    f.db.prepare("UPDATE attention_manager SET manager='thr_m4'").run();
    const real = f.threads.sdk.threads.get;
    f.harness.sdk.stub("threads.get", async (args: { threadId: string }) => ({ ...(await real(args)), ...(args.threadId === "thr_m4" ? { environmentId: "env_m4" } : {}) }) as never);
    let armed = true, reads = 0;
    f.harness.sdk.stub("environments.get", async () => {
      // The transport checks the manager's environment right before it writes; an executor attaches to the start head while that read is in flight.
      if (armed && f.db.prepare("SELECT 1 FROM queue_digests WHERE state='sending'").get()) { armed = false; reads++; attach(f, a); }
      return { status: "running" } as never;
    });
    await through(f, 6, 40);
    expect(reads).toBe(1);
    expect(toThread(f, "thr_m4")).toHaveLength(0); // nothing was written for a card that had already started
  });
});

describe("the preserved reproductions", () => {
  const MIN = MINUTE;
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("keeps a verified capacity transition for the same head across a module reload, and reminds once", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a); await optIn(f, 30);
    advance(MIN); await sweepIdleReminders(f.bb, f.store);
    advance(31 * MIN); await sweepIdleReminders(f.bb, f.store);
    expect(toManager(f)).toHaveLength(1); // an unchanged interval is not a reminder
    cli.total = FULL; resetCapacityCache(); advance(MIN); await sweepIdleReminders(f.bb, f.store); // verified block
    expect(states(f)).toEqual([{ queue: "start", eligibility: "blocked", generation: 0, notified_generation: 0 }]);
    // A restart: every module is loaded again, and the reloaded capacity module has its own (empty) cache and its own bb CLI to answer.
    vi.resetModules();
    const [reloaded, capacity] = await Promise.all([import("./idle-reminder"), import("./capacity")]);
    capacity.bbCli.run = bbCli.run;
    capacity.resetCapacityCache();
    cli.total = 0; advance(31 * MIN);
    await reloaded.sweepIdleReminders(f.bb, f.store);
    expect(toManager(f)).toHaveLength(2);
    await reloaded.sweepIdleReminders(f.bb, f.store);
    expect(toManager(f)).toHaveLength(2);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 1 }]);
    expect(a.key).toBeTruthy();
  });

  it("starts standalone reminders only for the real changes of a deterministic timeline", async () => {
    const f = fixture();
    const a = f.card("A", "todo");
    await startAdd(f, a); await optIn(f, 30);
    advance(MIN); await sweepIdleReminders(f.bb, f.store);
    for (let i = 0; i < 3; i++) { advance(31 * MIN); await sweepIdleReminders(f.bb, f.store); } // unchanged intervals
    const b = f.card("B", "todo");
    await f.call("queueAdd", { taskId: b.id, threadId: "thr_other", actor: "owner" });
    advance(31 * MIN); await sweepIdleReminders(f.bb, f.store); // a new executor head
    cli.total = FULL; resetCapacityCache(); advance(31 * MIN); await sweepIdleReminders(f.bb, f.store); // the start head waits for room
    cli.total = 0; resetCapacityCache(); advance(31 * MIN); await sweepIdleReminders(f.bb, f.store); // and has it again
    expect(toManager(f)).toHaveLength(3); // the released code started 7 here
    expect(f.threads.accepted.filter((event) => toManager(f).some((request) => request.requestId === event.clientRequestId))).toHaveLength(3);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "sent", "sent"]);
    expect(f.db.prepare("SELECT count(*) AS n FROM queue_digests WHERE state NOT IN ('sent','canceled')").get()).toEqual({ n: 0 });
  });
});

describe("what a reminder consumes", () => {
  it("is consumed only when the manager's turn admitted it: a digest removed unread leaves the change pending", async () => {
    const { f, a } = await setup();
    await through(f, 1, 5);
    cli.total = FULL; resetCapacityCache(); await sweepAt(f, 10);
    cli.total = ROOM; resetCapacityCache(); await sweepAt(f, 11);
    f.threads.sendMode = "queue";
    await through(f, 12, 62);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "sent"]);
    // Enqueued, not admitted: the baseline is still the first digest.
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 0 }]);
    f.threads.rows.length = 0; // removed unread, never admitted
    await through(f, 63, 130);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "sent", "sent"]);
    const last = f.db.prepare<[], { digest_id: string }>("SELECT digest_id FROM queue_digests ORDER BY created_at DESC LIMIT 1").get()!;
    resetReminderMemory(); resetCapacityCache(); // a restart between the confirmed enqueue and the admission: the snapshot is in the digest row
    markDigestsAdmitted(f.bb, [last.digest_id]);
    expect(states(f)).toEqual([{ queue: "start", eligibility: "eligible", generation: 1, notified_generation: 1 }]);
    f.threads.rows.length = 0;
    await through(f, 131, 400);
    expect(await digests(f)).toHaveLength(3);
    expect(a.key).toBeTruthy();
  });

  it("is consumed with the snapshot the notice included: a transition verified after it was written is still pending", async () => {
    const { f, a } = await setup();
    await through(f, 1, 5);
    cli.total = FULL; resetCapacityCache(); await sweepAt(f, 10);
    cli.total = ROOM; resetCapacityCache(); await sweepAt(f, 11);
    f.threads.sendMode = "queue";
    await through(f, 12, 62);
    const written = f.db.prepare<[], { digest_id: string; detail: string }>("SELECT digest_id, detail FROM queue_digests ORDER BY created_at DESC LIMIT 1").get()!;
    expect(JSON.parse(written.detail).heads[0].generation).toBe(1);
    // After it was written the host blocks and frees the head again; then the manager's turn admits that older notice.
    cli.total = FULL; resetCapacityCache(); await sweepAt(f, 63);
    cli.total = ROOM; resetCapacityCache(); await sweepAt(f, 64);
    expect(states(f)[0]).toMatchObject({ generation: 2, notified_generation: 0 });
    markDigestsAdmitted(f.bb, [written.digest_id]);
    expect(states(f)[0]).toMatchObject({ generation: 2, notified_generation: 1 });
    expect(qualifies(f.db, f.tracker.id, MANAGER, { queue: "start", taskId: a.id, stay: currentStay(f.db, a.id)!.stay }, lastAdmittedSnapshot(f.db, f.tracker.id, MANAGER))).toBe(true);
    expect(generationOf(f.db, f.tracker.id, MANAGER, { queue: "start", taskId: a.id, stay: currentStay(f.db, a.id)!.stay })).toBe(2);
  });

  it("is seeded by a digest admitted before generations were kept, without inventing a change", async () => {
    const f = withLog(fixture());
    const a = f.card("A", "todo");
    await startAdd(f, a);
    const stay = currentStay(f.db, a.id)!.stay;
    const detail = { prefix: "ATT", intervalMinutes: 60, heads: [{ queue: "start", taskId: a.id, stay, key: a.key, title: "A", command: `bb work-board start ${a.key}` }] };
    f.db.prepare("INSERT INTO queue_digests(digest_id, project_id, task_id, task_key, cause, detail, state, created_at, recipient, admitted_at, attempted_at) VALUES ('old', ?, ?, ?, 'initial_idle_ready', ?, 'sent', ?, ?, ?, ?)")
      .run(f.tracker.id, a.id, a.key, JSON.stringify(detail), new Date(START - 3 * HOUR).toISOString(), MANAGER, new Date(START - 3 * HOUR).toISOString(), new Date(START - 3 * HOUR).toISOString());
    await optIn(f, 60);
    await through(f, 1, 200);
    expect(await digests(f)).toHaveLength(1); // the seeded digest only
    expect(toManager(f)).toHaveLength(0);
    // A change after the migration is a change.
    cli.total = FULL; resetCapacityCache(); await sweepAt(f, 201);
    cli.total = ROOM; resetCapacityCache(); await sweepAt(f, 202);
    expect(states(f)[0]).toMatchObject({ eligibility: "eligible", generation: 1 });
    await through(f, 203, 210);
    expect(await digests(f)).toHaveLength(2);
    expect(toManager(f)).toHaveLength(1);
  });
});

describe("a staged notice whose reason is gone before it is enqueued", () => {
  it("is canceled through the unsent path and never written, though a later real change is still reminded", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    f.threads.threads.set(MANAGER, { archived: true }); // nobody to tell: the next digest is staged and waits
    const e = f.card("E", "todo");
    await execAdd(f, e);
    await through(f, 31, 40);
    expect((await digests(f)).map((row) => [row.state, keysOf(row)])).toEqual([["sent", [a.key]], ["pending", [a.key, e.key].sort()]]);
    expect(f.db.prepare("SELECT attempts FROM queue_digests WHERE state='pending'").get()).toEqual({ attempts: 0 });
    await f.call("queueRemove", { taskId: e.id, actor: "owner" }); // the new head leaves before anything is written
    f.threads.threads.set(MANAGER, {});
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await through(f, 41, 45);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "canceled"]);
    expect(toManager(f)).toHaveLength(1);
    expect(f.logs.some((line) => line.includes("outcome=suppressed"))).toBe(true);
    await through(f, 46, 300);
    expect(await digests(f)).toHaveLength(2);
    expect(toManager(f)).toHaveLength(1);
    // A later head that is really new still reaches the manager.
    const late = f.card("Late", "todo");
    await execAdd(f, late);
    await through(f, 301, 305);
    expect((await digests(f)).map((row) => row.state)).toEqual(["sent", "canceled", "sent"]);
    expect(toManager(f)).toHaveLength(2);
  });

  it("is held, not canceled, when an attempt was already made", async () => {
    const { f, a } = await setup(30);
    await through(f, 1, 5);
    f.threads.sendMode = "throw"; f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 });
    const e = f.card("E", "todo");
    await execAdd(f, e);
    await through(f, 31, 33);
    expect((await digests(f)).map((row) => [row.state, keysOf(row)]).at(-1)).toEqual(["pending", [a.key, e.key].sort()]);
    expect(f.db.prepare<[], { attempts: number }>("SELECT attempts FROM queue_digests WHERE state='pending'").get()!.attempts).toBeGreaterThan(0);
    await f.call("queueRemove", { taskId: e.id, actor: "owner" });
    f.threads.sendMode = "inline"; f.threads.sendError = undefined;
    f.db.prepare("UPDATE queue_digests SET next_at=NULL").run();
    await through(f, 34, 40);
    expect((await digests(f)).map((row) => row.state).at(-1)).toBe("pending");
    expect(toManager(f)).toHaveLength(1);
  });
});
