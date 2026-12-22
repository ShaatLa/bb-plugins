import { afterEach, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { deliverWithReceipt } from "../steer";
import { setPauseMode } from "../pause/store";
import { goLive, setup } from "./fixtures";

const fixtures: ReturnType<typeof setup>[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map(f => f.dispose())); });
async function ready() {
  const f = setup(); fixtures.push(f); await goLive(f);
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_two", title: `${task.key} reviewer: Example`, presetName: "Agent", liveStatus: "idle", linkOrigin: "discovery" });
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_one", title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.threads.threads.set("thr_two", { parent: "thr_one" });
  setPauseMode(f.db, f.tracker.id, "on");
  return { f, task };
}
const age = (f: ReturnType<typeof setup>) => f.db.prepare("UPDATE manager_attention SET first_seen_at=? WHERE cleared_at IS NULL").run(new Date(Date.now() - 31_000).toISOString());
const clear = (f: ReturnType<typeof setup>, id: string) => f.store.tasks.updateTask(id, { status: "todo" });

it("does not send flapping occurrences, and schedules a sustained one and a durable cooldown", async () => {
  const { f, task } = await ready();
  for (let n = 0; n < 3; n++) { await f.service.drain(); clear(f, task.id); f.store.tasks.updateTask(task.id, { status: "in_progress" }); }
  expect(f.threads.sends).toBe(0);
  expect(f.service.nextEligibleDelay()).toBeGreaterThan(25_000);
  age(f); await f.service.drain();
  expect(f.threads.sends).toBe(1);
  expect(f.threads.rows.map(row => row.threadId)).toEqual(["thr_one"]);
  clear(f, task.id); f.store.tasks.updateTask(task.id, { status: "in_progress" }); age(f);
  await f.service.reconcileAll();
  expect(f.threads.sends).toBe(1);
  expect(f.service.nextEligibleDelay()).toBeGreaterThan(590_000);
  f.db.prepare("UPDATE manager_attention SET executor_at=? WHERE executor_state='sent'").run(new Date(Date.now() - 601_000).toISOString());
  await f.service.drain();
  expect(f.threads.sends).toBe(2);
});

it("drops a claim cleared during the SDK lookup", async () => {
  const { f, task } = await ready(); age(f);
  f.harness.sdk.stub("threads.get", async ({ threadId }) => { clear(f, task.id); return makeThreadResponse({ id: threadId, status: "idle" }); });
  await f.service.drain();
  expect(f.threads.sends).toBe(0);
  expect(f.occurrences(true)[0].executor_state).toBe("none");
});

it("checks again after waiting for per-thread serialization", async () => {
  const { f, task } = await ready(); age(f);
  let release!: () => void;
  f.threads.sendGate = new Promise<void>(resolve => { release = resolve; });
  const held = deliverWithReceipt(f.bb, "thr_one", "hold", "marker", { fresh: true });
  await vi.waitFor(() => expect(f.threads.sends).toBe(1));
  const drain = f.service.drain();
  await vi.waitFor(() => expect(f.occurrences()[0].executor_state).toBe("sending"));
  clear(f, task.id); release(); await held; await drain;
  expect(f.threads.sends).toBe(1);
});

it("re-resolves an executor assignment changed during per-thread serialization", async () => {
  const { f, task } = await ready(); age(f);
  let release!: () => void;
  f.threads.sendGate = new Promise<void>(resolve => { release = resolve; });
  const held = deliverWithReceipt(f.bb, "thr_one", "hold", "marker", { fresh: true });
  await vi.waitFor(() => expect(f.threads.sends).toBe(1));
  const drain = f.service.drain();
  await vi.waitFor(() => expect(f.occurrences()[0].executor_state).toBe("sending"));
  f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id='thr_one'").run(task.id);
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_replacement", title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  release(); await held; await drain;
  expect(f.threads.sends).toBe(1);
  await f.service.drain();
  expect(f.threads.rows.map(row => row.threadId)).toEqual(["thr_one", "thr_replacement"]);
});

it("keeps the executor receipt if the occurrence clears during delivery", async () => {
  const { f, task } = await ready(); age(f);
  const send = f.threads.sdk.threads.send;
  f.harness.sdk.stub("threads.send", async args => { const result = await send(args as never); clear(f, task.id); return result as never; });
  await f.service.drain();
  expect(f.threads.sends).toBe(1);
  expect(f.occurrences(true)[0].executor_state).toBe("sent");
});

it("withdraws only the gate's stale rejection without delaying eligibility; logs other failures", async () => {
  const { f } = await ready(); age(f); f.makeEligible();
  const warn = vi.spyOn(f.bb.log, "warn");
  f.threads.sendMode = "throw";
  f.threads.sendError = Object.assign(new Error("HTTP 409: Work Board withdrew a stale reminder for ATT-1"), { status: 409 });
  f.harness.sdk.stub("threads.send", async () => { f.db.prepare("UPDATE manager_attention SET cleared_at=?").run(new Date().toISOString()); throw f.threads.sendError; });
  await f.service.drain();
  expect(warn).not.toHaveBeenCalled();
  expect(f.occurrences(true)[0]).toMatchObject({ executor_state: "none", eligible_at: "2000-01-01T00:00:00.000Z" });
});

it("wakes a sustained pending occurrence without another event", async () => {
  vi.useFakeTimers();
  const { f } = await ready();
  await f.service.drain();
  expect(f.threads.sends).toBe(0);
  await vi.advanceTimersByTimeAsync(32_000);
  expect(f.threads.sends).toBe(1);
});

it("retries untouched surviving signals when a guarded group changes", async () => {
  const { f, task } = await ready();
  f.linkPr(task.id, 12, "closed"); age(f);
  let release!: () => void;
  f.threads.sendGate = new Promise<void>(resolve => { release = resolve; });
  const held = deliverWithReceipt(f.bb, "thr_one", "hold", "marker", { fresh: true });
  await vi.waitFor(() => expect(f.threads.sends).toBe(1));
  const drain = f.service.drain();
  await vi.waitFor(() => expect(f.occurrences().filter(o => o.executor_state === "sending")).toHaveLength(2));
  f.db.prepare("UPDATE manager_attention SET cleared_at=? WHERE signal='no_active_thread'").run(new Date().toISOString());
  release(); await held; await drain;
  expect(f.threads.sends).toBe(1);
  expect(f.occurrences().find(o => o.signal === "closed_unmerged_pr").executor_state).toBe("pending");
  await f.service.drain();
  expect(f.threads.sends).toBe(2);
  expect(f.threads.rows.at(-1)!.content[0]!.text).toContain("closed without merging");
});

it("keeps a possible delivery from being retried or sent to the reviewer", async () => {
  const { f, task } = await ready(); f.linkPr(task.id, 12, "closed"); age(f);
  f.threads.sendLandsThenThrows = true;
  f.threads.queueFail = true;
  f.threads.eventsFail = true;
  await f.service.drain();
  expect(f.threads.sends).toBe(1);
  expect(f.occurrences(true).filter(o => ["no_active_thread", "closed_unmerged_pr"].includes(o.signal)).map(o => o.executor_state)).toEqual(["unknown", "unknown"]);
  await f.service.drain();
  expect(f.threads.sends).toBe(1);
  expect(f.threads.rows.map(row => row.threadId)).toEqual(["thr_one"]);
});

it("logs ordinary transport rejections", async () => {
  const { f } = await ready(); age(f);
  const warn = vi.spyOn(f.bb.log, "warn");
  f.threads.sendMode = "throw";
  f.threads.sendError = Object.assign(new Error("HTTP 403: forbidden"), { status: 403 });
  await f.service.drain();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 403"));
  expect(f.occurrences()[0].executor_state).toBe("failed");
});

it("does not create a cooldown when pause mode changes before the guard", async () => {
  const { f } = await ready(); age(f); f.makeEligible();
  let release!: () => void;
  f.threads.sendGate = new Promise<void>(resolve => { release = resolve; });
  const held = deliverWithReceipt(f.bb, "thr_one", "hold", "marker", { fresh: true });
  await vi.waitFor(() => expect(f.threads.sends).toBe(1));
  const drain = f.service.drain();
  await vi.waitFor(() => expect(f.occurrences()[0].executor_state).toBe("sending"));
  setPauseMode(f.db, f.tracker.id, "off");
  release(); await held; await drain;
  expect(f.threads.sends).toBe(1);
  expect(f.occurrences()[0]).toMatchObject({ executor_state: null, executor_at: null, eligible_at: "2000-01-01T00:00:00.000Z" });
});

it("requeues a guard-skipped row when pause mode is switched back on", async () => {
  const { f } = await ready(); age(f);
  let release!: () => void;
  f.threads.sendGate = new Promise<void>(resolve => { release = resolve; });
  const held = deliverWithReceipt(f.bb, "thr_one", "hold", "marker", { fresh: true });
  await vi.waitFor(() => expect(f.threads.sends).toBe(1));
  const drain = f.service.drain();
  await vi.waitFor(() => expect(f.occurrences()[0].executor_state).toBe("sending"));
  setPauseMode(f.db, f.tracker.id, "off"); setPauseMode(f.db, f.tracker.id, "on");
  release(); await held; await drain;
  expect(f.occurrences()[0]).toMatchObject({ executor_state: "pending", executor_at: null });
  await f.service.drain();
  expect(f.threads.sends).toBe(2);
});

it("retains the cooldown across service startup", async () => {
  const f = setup(undefined, { start: false }); fixtures.push(f); await goLive(f);
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_one", title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_one", status: "idle" })] as never);
  setPauseMode(f.db, f.tracker.id, "on");
  f.db.prepare("UPDATE manager_attention SET executor_state='sent', executor_at=?").run(new Date().toISOString());
  clear(f, task.id); f.store.tasks.updateTask(task.id, { status: "in_progress" }); age(f);
  f.start(); await f.service.drain();
  expect(f.threads.sends).toBe(0);
  f.db.prepare("UPDATE manager_attention SET executor_at=? WHERE executor_state='sent'").run(new Date(Date.now() - 601_000).toISOString());
  await f.service.drain();
  expect(f.threads.sends).toBe(1);
});

it("wakes a second card whose deadline passes during another card's send", async () => {
  vi.useFakeTimers();
  const { f, task } = await ready();
  const second = f.card("Second");
  f.store.tasks.upsertTaskThread({ taskId: second.id, threadId: "thr_second", title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds: string[] }) => threadIds.map(id => makeThreadResponse({ id, status: "idle" })) as never);
  f.db.prepare("UPDATE manager_attention SET first_seen_at=? WHERE task_id=?").run(new Date(Date.now() - 31_000).toISOString(), task.id);
  let release!: () => void;
  f.threads.sendGate = new Promise<void>(resolve => { release = resolve; });
  const drain = f.service.drain();
  await vi.waitFor(() => expect(f.threads.sends).toBe(1));
  await vi.advanceTimersByTimeAsync(31_000);
  release(); await drain;
  expect(f.threads.rows.some(row => row.threadId === "thr_second")).toBe(false);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(f.threads.rows.some(row => row.threadId === "thr_second")).toBe(true);
});

it("backs off repeated stale rejections and ignores invalid pending rows", async () => {
  vi.useFakeTimers();
  const { f, task } = await ready(); age(f);
  let calls = 0;
  f.harness.sdk.stub("threads.send", async () => {
    calls++;
    throw Object.assign(new Error("HTTP 409: Work Board withdrew a stale reminder for ATT-1"), { status: 409 });
  });
  await f.service.drain();
  expect(calls).toBe(1);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(calls).toBe(2);
  await f.service.drain();
  expect(calls).toBe(2);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(calls).toBe(2);
  f.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(task.id);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(calls).toBe(2);
  expect(f.service.nextEligibleDelay()).toBeNull();
});

it.each([["live", 0], ["gone", 1]] as const)("with a %s lead sends the executor %i no-session reminders", async (state, sends) => {
  const { f, task } = await ready(); age(f);
  // A parent link is never an executor destination, so the reminder keeps one recipient.
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_lead", title: "Lead", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead', link_origin='parent' WHERE task_id=? AND thread_id='thr_lead'").run(task.id);
  f.harness.sdk.stub("threads.get", async ({ threadId }) => {
    if (threadId === "thr_lead" && state === "gone") throw Object.assign(new Error("gone"), { code: "thread_not_found" });
    return makeThreadResponse({ id: threadId, status: "idle" });
  });
  f.harness.sdk.stub("threads.list", async () => (state === "live" ? [makeThreadResponse({ id: "thr_lead", status: "idle" })] : []) as never);
  await f.service.drain();
  expect(f.threads.sends).toBe(sends);
  // The stale flag stays on the board either way; a covered card owes the executor nothing more.
  expect(f.occurrences()[0]).toMatchObject({ signal: "no_active_thread", cleared_at: null, executor_state: state === "live" ? "none" : "sent" });
});
