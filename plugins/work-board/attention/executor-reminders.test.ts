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
  for (const id of ["thr_one", "thr_two"]) f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: id, title: "Worker", presetName: "Agent", liveStatus: "idle" });
  f.harness.sdk.stub("threads.list", async () => ["thr_one", "thr_two"].map(id => makeThreadResponse({ id, status: "idle" })) as never);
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
  expect(f.threads.sends).toBe(2);
  clear(f, task.id); f.store.tasks.updateTask(task.id, { status: "in_progress" }); age(f);
  await f.service.reconcileAll();
  expect(f.threads.sends).toBe(2);
  expect(f.service.nextEligibleDelay()).toBeGreaterThan(590_000);
  f.db.prepare("UPDATE manager_attention SET executor_at=? WHERE executor_state='sent'").run(new Date(Date.now() - 601_000).toISOString());
  await f.service.drain();
  expect(f.threads.sends).toBe(4);
});

it("drops a claim cleared during the SDK lookup", async () => {
  const { f, task } = await ready(); age(f);
  f.harness.sdk.stub("threads.list", async () => { clear(f, task.id); return [makeThreadResponse({ id: "thr_one", status: "idle" })] as never; });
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

it("stops the fan-out when the first delivery clears the occurrence", async () => {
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
  expect(f.threads.sends).toBe(2);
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
  expect(f.threads.sends).toBe(3);
  expect(f.threads.rows.at(-1)!.content[0]!.text).toContain("closed without merging");
});

it("preserves accepted signals when a later gate race invalidates one", async () => {
  const { f, task } = await ready(); f.linkPr(task.id, 12, "closed"); age(f);
  const send = f.threads.sdk.threads.send;
  let calls = 0;
  f.harness.sdk.stub("threads.send", async args => {
    calls++;
    if (calls === 1) return await send(args as never) as never;
    f.db.prepare("UPDATE manager_attention SET cleared_at=? WHERE signal='no_active_thread'").run(new Date().toISOString());
    throw Object.assign(new Error("HTTP 409: Work Board withdrew a stale reminder for ATT-1"), { status: 409 });
  });
  await f.service.drain();
  expect(calls).toBe(2);
  expect(f.occurrences(true).filter(o => ["no_active_thread", "closed_unmerged_pr"].includes(o.signal)).map(o => o.executor_state)).toEqual(["sent", "sent"]);
  await f.service.drain();
  expect(calls).toBe(2);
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
  expect(f.threads.sends).toBe(3);
});

it("retains the cooldown across service startup", async () => {
  const f = setup(undefined, { start: false }); fixtures.push(f); await goLive(f);
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_one", title: "Worker", presetName: "Agent", liveStatus: "idle" });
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
  f.store.tasks.upsertTaskThread({ taskId: second.id, threadId: "thr_second", title: "Worker", presetName: "Agent", liveStatus: "idle" });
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
