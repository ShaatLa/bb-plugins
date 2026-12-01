import { afterEach, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { delegateToExistingThread } from "../delegate";
import { startManualPause } from "../pause/store";
import { deliverWithReceipt, notifyThread, QUEUED_NOTICE_SEPARATOR, withPluginHeader } from "../steer";
import { registerDispatchGate } from "./dispatch-gate";
import { setup } from "./fixtures";

const CHILD = "thr_example_child";
const PARENT = "thr_example_parent";
const ORIGIN = "work-board";
const BOOKED = "Work Board is waiting for the thread's booked retry";
const VERIFY = "Work Board is verifying whether the thread has a booked retry";
const fallbackReason = (minutes: number) => `${BOOKED} (recheck interval: ${minutes} min)`;
type Row = ReturnType<typeof makeQueueEntry>;
type Overrides = Parameters<typeof makeMessageDispatchHookContext>[0];

const notice = (overrides: Partial<Row> = {}) => makeQueueEntry({
  id: "queued_example_notice", threadId: CHILD, originPluginId: ORIGIN,
  content: [{ type: "text", text: "A card was updated", mentions: [] }], ...overrides,
});
const retry = (overrides: Partial<Row> = {}) => makeQueueEntry({
  id: "queued_example_retry", threadId: CHILD, originPluginId: null, state: "scheduled",
  payload: { kind: "retry", attempt: 1, reason: "provider limit", retryOfTurnRequestId: "turn_example" }, ...overrides,
});
const heldNotice = (reason = BOOKED, overrides: Partial<Row> = {}) => notice({
  state: "waiting", waitingOn: { kind: "plugin", pluginId: ORIGIN, reason }, ...overrides,
});
const failed = (overrides: Overrides = {}) => makeMessageDispatchHookContext({
  thread: { id: CHILD, status: "error" }, attempt: "start-turn",
  input: { text: "A card was updated" }, originPluginId: ORIGIN, ...overrides,
});

function fixture(initial: Row[] = [], database?: ReturnType<typeof setup>["db"]) {
  const f = setup();
  if (database) vi.spyOn(f.bb.storage, "database").mockReturnValue(database);
  let queue = initial;
  const read = vi.fn(async () => queue);
  f.harness.sdk.stub("threads.queuedMessages.list", async ({ threadId }: { threadId: string }) =>
    threadId === CHILD ? read() : f.threads.rows.filter(row => row.threadId === threadId));
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse(threadId === CHILD
    ? { id: CHILD, status: "error", parentThreadId: PARENT, parentNotifications: "stuck" }
    : { id: threadId, status: "idle" }));
  const register = () => {
    registerDispatchGate(f.bb);
    return f.harness.registrations.hooks["message.dispatch"]!;
  };
  const recover = () => f.harness.behavior.runService("recover-retry-waits").done;
  return { ...f, read, register, recover, setQueue: (rows: Row[]) => { queue = rows; } };
}

afterEach(() => vi.useRealTimers());

it.each([
  ["inline scheduled", [], retry({ sendAt: Date.now() + 180_000 })],
  ["queued failed-retrying", [notice(), notice({ id: "queued_example_second" })], retry({ state: "failed_retrying", sendAt: Date.now() + 180_000 })],
  ["queued due", [notice()], retry({ sendAt: 1 })],
  ["inline with no timestamp", [], retry({ sendAt: null })],
] as const)("holds %s without ending a card pause", async (_label, group, booking) => {
  const f = fixture([booking]);
  try {
    const task = f.card("Example");
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: CHILD, title: "Worker", presetName: "Agent", liveStatus: "failed" });
    startManualPause(f.db, task.id, "Waiting", 60_000, CHILD);
    const hook = f.register();
    const result = await hook(failed({ queuedMessages: [...group] }));
    const timed = booking.sendAt && booking.sendAt > Date.now();
    expect(result).toEqual({ action: "wait", reason: timed ? BOOKED : fallbackReason(1), sendAt: expect.any(Number) });
    if (result?.action !== "wait") throw new Error("expected a wait");
    if (timed) expect(result.sendAt).toBe(booking.sendAt);
    else expect(result.sendAt! - Date.now()).toBeGreaterThan(59_000);
    expect(f.db.prepare("SELECT count(*) AS n FROM task_pauses").get()).toEqual({ n: 1 });
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.threads.sends).toBe(0);
    f.setQueue([]);
    expect(await hook(failed({ queuedMessages: [...group] }))).toEqual({ action: "proceed" });
    expect(f.db.prepare("SELECT count(*) AS n FROM task_pauses").get()).toEqual({ n: 0 });
  } finally { await f.dispose(); }
});

it.each([
  ["missing or cancelled", []],
  ["separate claimed retry omitted by SDK", []],
  ["exhausted", [retry({ state: "failed_exhausted" })]],
  ["superseded", [retry({ waitingOn: { kind: "superseded" } })]],
] as const)("proceeds on a successful observation of %s", async (_label, rows) => {
  const f = fixture([...rows]);
  try {
    expect(await f.register()(failed())).toEqual({ action: "proceed" });
    expect(f.read).toHaveBeenCalledTimes(1);
  } finally { await f.dispose(); }
});

it.each([
  ["user", { originPluginId: null }],
  ["agent", { originPluginId: null, senderThreadId: "thr_example_agent" }],
  ["core inline retry", { originPluginId: null, initiator: "system" }],
  ["other plugin", { originPluginId: "example-plugin" }],
  ["join-turn", { attempt: "join-turn" }],
  ["idle", { thread: { id: CHILD, status: "idle" } }],
  ["active", { thread: { id: CHILD, status: "active" } }],
  ["unknown queued origin", { queuedMessages: [notice({ originPluginId: null })] }],
  ["mixed origins", { queuedMessages: [notice(), notice({ originPluginId: "example-plugin" })] }],
  ["retry in the attempted group", { queuedMessages: [notice(), retry({ originPluginId: ORIGIN, state: "claimed" })] }],
] satisfies [string, Overrides][])("does not inspect the queue for %s", async (_label, ctx) => {
  const f = fixture([retry()]);
  try {
    expect(await f.register()(failed(ctx))).toEqual({ action: "proceed" });
    expect(f.read).not.toHaveBeenCalled();
  } finally { await f.dispose(); }
});

it("withdraws a stale reminder before consulting recovery", async () => {
  const f = fixture([retry()]);
  try {
    const body = "Old reminder\n\n<!-- work-board-executor:occ_example -->";
    const hook = f.register();
    expect(await hook(failed({ input: { text: body } }))).toMatchObject({ action: "reject" });
    expect(f.read).not.toHaveBeenCalled();
  } finally { await f.dispose(); }
});

it.each([false, true])("keeps verification past fifteen minutes and restart, then resolves it (retry=%s)", async (booked) => {
  const f = fixture();
  try {
    vi.useFakeTimers();
    const hook = f.register();
    f.read.mockRejectedValue(new Error("unavailable"));
    for (let pass = 0; pass <= 16; pass++) {
      expect(await hook(failed({ queuedMessages: [heldNotice(VERIFY)] }))).toEqual({
        action: "wait", reason: VERIFY, sendAt: Date.now() + 60_000,
      });
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(f.read).toHaveBeenCalledTimes(17);
    const restarted = fixture(booked ? [retry()] : []);
    try {
      restarted.harness.sdk.stub("threads.queue.list", async () => [heldNotice(VERIFY)]);
      const retryHook = restarted.register();
      await restarted.recover();
      const attempt = failed({ queuedMessages: [heldNotice(VERIFY)] });
      restarted.read.mockRejectedValueOnce(new Error("still unavailable"));
      expect(await retryHook(attempt)).toEqual({ action: "wait", reason: VERIFY, sendAt: Date.now() + 60_000 });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await retryHook(attempt)).toEqual(booked
        ? { action: "wait", reason: fallbackReason(1), sendAt: Date.now() + 60_000 }
        : { action: "proceed" });
      expect(restarted.threads.sends).toBe(0);
    } finally { await restarted.dispose(); }
  } finally { await f.dispose(); }
});

it("cuts off a stalled lookup at one second and never treats it as an empty queue", async () => {
  const f = fixture();
  try {
    vi.useFakeTimers();
    f.read.mockImplementation(() => new Promise(() => {}));
    const hook = f.register();
    const pending = hook(failed());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toEqual({ action: "wait", reason: VERIFY, sendAt: Date.now() + 60_000 });
  } finally { await f.dispose(); }
});

it("rechecks one second after recovery invalidates an in-flight observation", async () => {
  const f = fixture();
  try {
    vi.useFakeTimers();
    const hook = f.register();
    let finishRead!: (rows: Row[]) => void;
    f.read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const beforeRecovery = hook(failed());

    await f.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: CHILD, status: "active" }),
    });
    finishRead([]);
    expect(await beforeRecovery).toEqual({ action: "wait", reason: VERIFY, sendAt: Date.now() + 1_000 });

    await vi.advanceTimersByTimeAsync(1_000);
    const bookedFor = Date.now() + 180_000;
    f.read.mockResolvedValueOnce([retry({ sendAt: bookedFor })]);
    expect(await hook(failed({ queuedMessages: [heldNotice(VERIFY)] }))).toEqual({
      action: "wait", reason: BOOKED, sendAt: bookedFor,
    });
  } finally { await f.dispose(); }
});

it("backs off a due booking, rechecks new bookings and cancellation, and wakes on idle after recovery", async () => {
  const f = fixture([retry({ sendAt: 1 })]);
  try {
    vi.useFakeTimers();
    const hook = f.register();
    const wait = (ms: number, reason = BOOKED) => ({ action: "wait", reason, sendAt: Date.now() + ms });
    const first = await hook(failed());
    expect(first).toEqual(wait(60_000, fallbackReason(1)));
    const row = heldNotice(fallbackReason(1), { sendAt: null });
    await vi.advanceTimersByTimeAsync(60_000);
    const attempt = failed({ queuedMessages: [{ ...row, state: "claimed", updatedAt: Date.now() }] });
    expect(await hook(attempt)).toEqual(wait(120_000, fallbackReason(2)));
    await f.harness.emitThreadEvent("message.queued", { entry: row });
    const nextRetry = retry({ sendAt: Date.now() + 300_000 });
    f.setQueue([nextRetry]);
    await f.harness.emitThreadEvent("message.queued", { entry: nextRetry });
    await f.harness.emitThreadEvent("message.queued", { entry: nextRetry });
    expect(f.harness.recheckCount).toBe(1);
    expect(await hook(attempt)).toEqual(wait(300_000));
    f.setQueue([]);
    await f.harness.emitThreadEvent("message.cancelled", { entry: nextRetry });
    expect(f.harness.recheckCount).toBe(2);
    expect(await hook(attempt)).toEqual({ action: "proceed" });
    const idle = makeThreadResponse({ id: CHILD, status: "idle" });
    await f.harness.emitThreadEvent("thread.idle", { thread: idle, lastAssistantText: null });
    expect(f.harness.recheckCount).toBe(3);
    const reads = f.read.mock.calls.length;
    expect(await hook(failed({ thread: idle, queuedMessages: [row] }))).toEqual({ action: "proceed" });
    expect(f.read).toHaveBeenCalledTimes(reads);
    await f.harness.emitThreadEvent("message.dispatched", { entry: row });
    await f.harness.emitThreadEvent("thread.idle", { thread: idle, lastAssistantText: null });
    expect(f.harness.recheckCount).toBe(3);
  } finally { await f.dispose(); }
});

it("sends the parent one line after restart recovers a confirmed persisted hold, even if its response is lost", async () => {
  const row = heldNotice();
  const f = fixture([row, retry({ sendAt: null })]);
  try {
    f.threads.sendLandsThenThrows = true;
    f.harness.sdk.stub("threads.queue.list", async () => [row, heldNotice("checking linked sessions", { id: "queued_example_unrelated" })]);
    f.register();
    await f.recover();
    await vi.waitFor(() => expect(f.threads.rows).toHaveLength(1));
    const line = f.threads.rows[0]!;
    expect(line.threadId).toBe(PARENT);
    expect(line.content[0]?.text).toContain(`holding a notice for failed child ${CHILD}`);
    const restarted = fixture([row, retry({ id: "queued_example_renewed", state: "failed_retrying" })], f.db);
    try {
      restarted.register();
      await restarted.harness.emitThreadEvent("message.queued", { entry: row });
      await vi.waitFor(() => expect(restarted.read).toHaveBeenCalledTimes(1));
      expect(f.threads.sends).toBe(1);
      expect(restarted.threads.sends).toBe(0);
      expect(f.db.prepare("SELECT thread_id, retry_of_turn_request_id FROM recovery_parent_notices").all())
        .toEqual([{ thread_id: CHILD, retry_of_turn_request_id: "turn_example" }]);
    } finally { await restarted.dispose(); }
  } finally { await f.dispose(); }
});

it("queues the held line for a failed parent without cascading to its parent", async () => {
  const childRow = heldNotice();
  const parentBooking = retry({ threadId: PARENT, id: "queued_example_parent_retry" });
  const f = fixture([childRow, retry()]);
  try {
    const stored: Row[] = [parentBooking];
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({
      id: threadId, status: "error", parentNotifications: "stuck",
      parentThreadId: threadId === CHILD ? PARENT : "thr_example_grandparent",
    }));
    f.harness.sdk.stub("threads.queuedMessages.list", async ({ threadId }: { threadId: string }) => threadId === CHILD ? f.read() : stored);
    const hook = f.register();
    const sent = vi.fn(async ({ threadId, input, originPluginId }: { threadId: string; input: Row["content"]; originPluginId: string }) => {
      expect(threadId).toBe(PARENT);
      const decision = await hook(failed({
        thread: { id: PARENT, status: "error" }, originPluginId,
        input: { text: input[0]?.type === "text" ? input[0].text : "" },
      }));
      expect(decision).toMatchObject({ action: "wait", reason: fallbackReason(1) });
      const entry = heldNotice(BOOKED, { threadId, originPluginId, content: input });
      stored.push(entry);
      await f.harness.emitThreadEvent("message.queued", { entry });
      return { ok: true, delivery: "queued", queuedMessage: entry };
    });
    f.harness.sdk.stub("threads.send", sent);
    await f.harness.emitThreadEvent("message.queued", { entry: childRow });
    await vi.waitFor(() => expect(stored).toHaveLength(2));
    expect(sent).toHaveBeenCalledTimes(1);
    expect(f.db.prepare("SELECT thread_id FROM recovery_parent_notices").all()).toEqual([{ thread_id: CHILD }]);
  } finally { await f.dispose(); }
});

it.each(["gone", "exhausted", "verification", "off", "missing parent", "cascade", "merged cascade"])("sends no parent line for %s", async (scenario) => {
  const lines = ["Work Board is holding a notice for failed child thr_example while its retry is booked."];
  if (scenario === "merged cascade") lines.push(lines[0]!.replace("thr_example", "thr_example_second"));
  const row = heldNotice(scenario === "verification" ? VERIFY : BOOKED, scenario.endsWith("cascade")
    ? { content: [{ type: "text", text: withPluginHeader(ORIGIN, lines.join(QUEUED_NOTICE_SEPARATOR)), mentions: [] }] }
    : {});
  const f = fixture([
    ...(scenario === "gone" ? [] : [row]),
    retry({ state: scenario === "exhausted" ? "failed_exhausted" : "scheduled" }),
  ]);
  try {
    if (scenario === "off" || scenario === "missing parent") f.harness.sdk.stub("threads.get", async () => makeThreadResponse({
      id: CHILD, status: "error", parentNotifications: scenario === "off" ? "off" : "auto",
      parentThreadId: scenario === "off" ? PARENT : null,
    }));
    f.register();
    await f.harness.emitThreadEvent("message.queued", { entry: row });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.threads.sends).toBe(0);
    expect(f.db.prepare("SELECT count(*) AS n FROM recovery_parent_notices").get()).toEqual({ n: 0 });
  } finally { await f.dispose(); }
});

it("holds an attributed delegation, records its link, and keeps fresh deliveries separate from editable notices", async () => {
  const f = fixture();
  try {
    const booking = retry({ sendAt: Date.now() + 180_000 });
    const rows: Row[] = [booking];
    f.setQueue(rows);
    const hook = f.register();
    const task = f.card("Example");
    f.harness.sdk.stub("threads.send", async ({ input }: { input: Row["content"] }) => {
      // The installed plugin SDK wrapper supplies its origin, including when a sender leaves the field unset.
      const decision = await hook(failed({ originPluginId: ORIGIN, input: { text: input[0]?.type === "text" ? input[0].text : "" } }));
      expect(decision).toEqual({ action: "wait", reason: BOOKED, sendAt: booking.sendAt });
      const queuedMessage = heldNotice(BOOKED, { id: `queued_example_${rows.length}`, editable: true, content: input });
      rows.push(queuedMessage);
      return { ok: true, delivery: "queued", queuedMessage };
    });
    f.harness.sdk.stub("threads.queuedMessages.update", async ({ queuedMessageId, input }: { queuedMessageId: string; input: Row["content"] }) => {
      const row = rows.find(candidate => candidate.id === queuedMessageId)!;
      row.content = input;
      return row;
    });
    await expect(delegateToExistingThread(f.bb, f.store, { taskId: task.id, threadId: CHILD })).resolves.toEqual({ threadId: CHILD });
    expect(f.store.tasks.listTaskThreads(task.id)[0]).toMatchObject({ threadId: CHILD, presetName: "Existing thread" });
    expect(f.db.prepare("SELECT link_origin FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, CHILD))
      .toEqual({ link_origin: "delegate_existing" });
    await expect(notifyThread(f.bb, CHILD, "A compatible update")).resolves.toBe(true);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.content[0]).toMatchObject({ text: expect.stringContaining("A compatible update") });
    const first = await deliverWithReceipt(f.bb, CHILD, "A fresh notice", "<!-- example:first -->", { fresh: true });
    const second = await deliverWithReceipt(f.bb, CHILD, "Another fresh notice", "<!-- example:second -->", { fresh: true });
    expect(first).toEqual({ outcome: "queued", queuedMessageId: "queued_example_2" });
    expect(second).toEqual({ outcome: "queued", queuedMessageId: "queued_example_3" });
  } finally { await f.dispose(); }
});
