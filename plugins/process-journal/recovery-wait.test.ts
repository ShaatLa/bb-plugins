import { createFakePluginHost, makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { registerRecoveryWait } from "./recovery-wait";

const THREAD = "thr_example";
const ORIGIN = "process-journal";
const BOOKED = "Process Journal is waiting for the thread's booked retry";
const VERIFY = "Process Journal is verifying whether the thread has a booked retry";
const fallbackReason = (minutes: number) => `${BOOKED} (recheck interval: ${minutes} min)`;
type Row = ReturnType<typeof makeQueueEntry>;
type Overrides = Parameters<typeof makeMessageDispatchHookContext>[0];

const notice = (overrides: Partial<Row> = {}) => makeQueueEntry({
  id: "queued_example_notice", threadId: THREAD, originPluginId: ORIGIN,
  content: [{ type: "text", text: "A proposal check is due", mentions: [] }], ...overrides,
});
const retry = (overrides: Partial<Row> = {}) => makeQueueEntry({
  id: "queued_example_retry", threadId: THREAD, originPluginId: null, state: "scheduled",
  payload: { kind: "retry", attempt: 1, reason: "provider limit", retryOfTurnRequestId: "turn_example" }, ...overrides,
});
const heldNotice = (reason = BOOKED, overrides: Partial<Row> = {}) => notice({
  state: "waiting", waitingOn: { kind: "plugin", pluginId: ORIGIN, reason }, ...overrides,
});
const failed = (overrides: Overrides = {}) => makeMessageDispatchHookContext({
  thread: { id: THREAD, status: "error" }, attempt: "start-turn",
  input: { text: "A proposal check is due" }, originPluginId: ORIGIN, ...overrides,
});

const disposals: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
  vi.useRealTimers();
});

function fixture(initial: Row[] = []) {
  const { bb, harness } = createFakePluginHost({ pluginId: ORIGIN });
  const read = vi.fn(async (_input: { threadId: string; signal?: AbortSignal }) => initial);
  harness.sdk.stub("threads.queuedMessages.list", read);
  registerRecoveryWait(bb);
  disposals.push(() => harness.lifecycle.dispose());
  return { harness, read, hook: harness.registrations.hooks["message.dispatch"]!,
    recover: () => harness.behavior.runService("recover-retry-waits").done };
}

it.each([
  ["inline scheduled", [], "scheduled"],
  ["queued failed-retrying", [notice(), notice({ id: "queued_example_second" })], "failed_retrying"],
] as const)("holds %s until the earliest future booking", async (_label, group, state) => {
  const sendAt = Date.now() + 180_000;
  const f = fixture([retry({ state, sendAt: sendAt + 500 }), retry({ state, sendAt })]);
  expect(await f.hook(failed({ queuedMessages: [...group] }))).toEqual({ action: "wait", reason: BOOKED, sendAt });
  expect(f.read).toHaveBeenCalledTimes(1);
  expect(f.harness.sdk.callsTo("threads.send")).toEqual([]);
});

it.each([
  ["missing or cancelled", []],
  ["exhausted", [retry({ state: "failed_exhausted" })]],
  ["superseded", [retry({ waitingOn: { kind: "superseded" } })]],
] as const)("proceeds after confirming the booking is %s", async (_label, rows) => {
  const f = fixture([...rows]);
  expect(await f.hook(failed())).toEqual({ action: "proceed" });
  expect(f.read).toHaveBeenCalledTimes(1);
});

it.each([
  ["user", { originPluginId: null }],
  ["agent", { originPluginId: null, senderThreadId: "thr_example_agent" }],
  ["core inline retry", { originPluginId: null, initiator: "system" }],
  ["other plugin", { originPluginId: "example-plugin" }],
  ["join-turn", { attempt: "join-turn" }],
  ["idle", { thread: { id: THREAD, status: "idle" } }],
  ["active", { thread: { id: THREAD, status: "active" } }],
  ["unknown queued origin", { queuedMessages: [notice({ originPluginId: null })] }],
  ["mixed origins", { queuedMessages: [notice(), notice({ originPluginId: "example-plugin" })] }],
  ["retry in attempted group", { queuedMessages: [notice(), retry({ originPluginId: ORIGIN, state: "claimed" })] }],
] satisfies [string, Overrides][])("leaves %s to ordinary admission", async (_label, ctx) => {
  const f = fixture([retry()]);
  expect(await f.hook(failed(ctx))).toEqual({ action: "proceed" });
  expect(f.read).not.toHaveBeenCalled();
});

it.each([1, null])("backs off a due or untimed booking across persisted rechecks (%s)", async sendAt => {
  const f = fixture([retry({ sendAt }), retry({ sendAt: Date.now() + 300_000 })]);
  vi.useFakeTimers();
  let queuedMessages: Row[] = [];
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    const reason = fallbackReason(minutes);
    expect(await f.hook(failed({ queuedMessages }))).toEqual({ action: "wait", reason, sendAt: Date.now() + minutes * 60_000 });
    queuedMessages = [heldNotice(reason)];
    await vi.advanceTimersByTimeAsync(minutes * 60_000);
  }
});

it.each([false, true])("keeps verification past fifteen minutes and restart, then resolves it (retry=%s)", async booked => {
  const f = fixture();
  vi.useFakeTimers();
  f.read.mockRejectedValue(new Error("unavailable"));
  const row = heldNotice(VERIFY);
  const attempt = failed({ queuedMessages: [row] });
  const verify = () => ({ action: "wait", reason: VERIFY, sendAt: Date.now() + 60_000 });
  for (let pass = 0; pass <= 16; pass++) {
    expect(await f.hook(attempt)).toEqual(verify());
    await vi.advanceTimersByTimeAsync(60_000);
  }

  const restarted = fixture(booked ? [retry()] : []);
  restarted.harness.sdk.stub("threads.queue.list", async () => [row]);
  await restarted.recover();
  expect(restarted.harness.recheckCount).toBe(1);
  expect(restarted.harness.sdk.callsTo("threads.queue.list")[0][0]).toMatchObject({ waitHolder: "plugin:process-journal" });
  restarted.read.mockRejectedValueOnce(new Error("still unavailable"));
  expect(await restarted.hook(attempt)).toEqual(verify());
  expect(await restarted.hook(attempt)).toEqual(booked
    ? { action: "wait", reason: fallbackReason(1), sendAt: Date.now() + 60_000 }
    : { action: "proceed" });
  expect(restarted.harness.sdk.callsTo("threads.send")).toEqual([]);
});

it("aborts a stalled read at one second and keeps the notice waiting", async () => {
  const f = fixture();
  vi.useFakeTimers();
  f.read.mockImplementation(() => new Promise(() => {}));
  const pending = f.hook(failed());
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await pending).toEqual({ action: "wait", reason: VERIFY, sendAt: Date.now() + 60_000 });
  expect(f.read.mock.calls[0][0].signal?.aborted).toBe(true);
});

it("discards observations invalidated by a thread lifecycle transition", async () => {
  const f = fixture();
  vi.useFakeTimers();
  let finishRead!: (rows: Row[]) => void;
  f.read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
  const beforeRecovery = f.hook(failed());
  await f.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: THREAD, status: "active" }) });
  finishRead([]);
  expect(await beforeRecovery).toEqual({ action: "wait", reason: VERIFY, sendAt: Date.now() + 1_000 });
  const sendAt = Date.now() + 180_000;
  f.read.mockResolvedValueOnce([retry({ sendAt })]);
  expect(await f.hook(failed({ queuedMessages: [heldNotice(VERIFY)] }))).toEqual({ action: "wait", reason: BOOKED, sendAt });
});

it("rechecks changed bookings and recovery without resending the held notice", async () => {
  const f = fixture();
  const row = heldNotice();
  await f.harness.emitThreadEvent("message.queued", { entry: row });
  const first = retry({ sendAt: Date.now() + 300_000 });
  const rescheduled = { ...first, sendAt: Date.now() + 600_000 };
  for (const entry of [first, first, rescheduled]) await f.harness.emitThreadEvent("message.queued", { entry });
  expect(f.harness.recheckCount).toBe(2);
  await f.harness.emitThreadEvent("message.cancelled", { entry: rescheduled });
  expect(f.harness.recheckCount).toBe(3);
  const idle = makeThreadResponse({ id: THREAD, status: "idle" });
  await f.harness.emitThreadEvent("thread.idle", { thread: idle, lastAssistantText: null });
  expect(f.harness.recheckCount).toBe(4);
  expect(await f.hook(failed({ thread: idle, queuedMessages: [row] }))).toEqual({ action: "proceed" });
  await f.harness.emitThreadEvent("message.dispatched", { entry: row });
  await f.harness.emitThreadEvent("thread.idle", { thread: idle, lastAssistantText: null });
  expect(f.harness.recheckCount).toBe(4);
  expect(f.harness.sdk.callsTo("threads.send")).toEqual([]);
});
