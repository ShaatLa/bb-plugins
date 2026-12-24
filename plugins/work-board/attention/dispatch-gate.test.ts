import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { boundWaitDecision } from "../shared/wait-reason";
import { hostAccepts } from "./host-wait-contract";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerLifecycle } from "../lifecycle";
import { endPauses, recordExpiredManualPause, setPauseMode, startManualPause } from "../pause/store";
import { drainPauseExpiryNotices, noticeText } from "../pause/expiry";
import { deliverReport, deliverWithReceipt, notifyThread } from "../steer";
import { goLive, setup, startTurn } from "./fixtures";
import { registerDispatchGate } from "./dispatch-gate";
import { syncCapacityWaits } from "./capacity-wait";
import { createStructuredStore } from "../structured/store";

// Every decision of the real hook must leave through the one boundary; the spy runs the real function.
vi.mock("../shared/wait-reason", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/wait-reason")>();
  return { ...actual, boundWaitDecision: vi.fn(actual.boundWaitDecision) };
});

type Fixture = ReturnType<typeof setup>;
const THREAD = "thr_example";
const text = (body: string) => [{ type: "text" as const, text: body, mentions: [] as [] }];

/** A live card in progress with a linked executor thread and its reminder queued as a Work Board row. */
async function reminded(f: Fixture, title = "Example") {
  await goLive(f);
  const task = f.card(title);
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: THREAD, status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } }]);
  setPauseMode(f.db, f.tracker.id, "on");
  f.makeEligible();
  await f.service.drain();
  const row = f.threads.rows.find((candidate) => candidate.threadId === THREAD && candidate.content[0]!.text.includes("work-board-executor:"))!;
  expect(row).toBeDefined();
  return { task, row };
}

function gate(f: Fixture) {
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const rowOf = (row: { id: string; content: { text: string }[]; originPluginId: string | null }, senderThreadId: string | null = null) => ({ id: row.id, content: text(row.content[0]!.text), originPluginId: row.originPluginId, senderThreadId });
  let last: ReturnType<typeof makeMessageDispatchHookContext>;
  const queued = (rows: ReturnType<typeof rowOf>[], attempt: "start-turn" | "join-turn" = "start-turn") => hook(last = makeMessageDispatchHookContext({ thread: { id: THREAD }, attempt, queuedMessages: rows }));
  const inline = (body: string, originPluginId: string | null, attempt: "start-turn" | "join-turn" = "start-turn", senderThreadId: string | null = null) => hook(last = makeMessageDispatchHookContext({ thread: { id: THREAD }, attempt, input: { text: body }, originPluginId, senderThreadId }));
  /** The host starts the turn of the last dispatch. */
  const start = () => startTurn(f, last);
  const user = (body = "please continue") => f.threads.addRow(THREAD, body, "user-origin");
  return { hook, rowOf, queued, inline, start, user };
}
const pauses = async (f: Fixture) => (await Promise.all(f.store.tasks.listTasks({ projectId: f.tracker.id }).map((task) => f.call("listPauses", { taskId: task.id }) as Promise<{ pauses: unknown[] }>))).reduce((sum, result) => sum + result.pauses.length, 0);
const lastEnd = async (f: Fixture) => {
  const entry = ((await f.call("listPauseLog", { projectId: f.tracker.id, limit: 20 })) as { entries: Array<Record<string, unknown>> }).entries.find((row) => row.event === "end");
  return entry ? { end_reason: entry.end_reason } : undefined;
};
const wait = (reason = "removing a stale Work Board reminder") => ({ action: "wait", reason, sendAt: expect.any(Number) });
const delay = (decision: unknown) => (decision as { sendAt: number }).sendAt - Date.now();
const expiryText = (f: Fixture, id: string) => `${noticeText(f.db, f.db.prepare("SELECT * FROM pause_expiry_notices WHERE pause_id=?").get(id) as Parameters<typeof noticeText>[1], "")}\n\n<!-- work-board-pause-expiry:${id} -->`;

it("keeps a replacement pause when the old expiry is drained and dispatched after its deadline", async () => {
  const f = setup();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T10:00:00Z"));
    const task = f.card("Example");
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
    const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
    vi.advanceTimersByTime(70_000);
    const fresh = startManualPause(f.db, task.id, "second", 2 * 60 * 60_000, THREAD);
    const g = gate(f);
    const body = expiryText(f, old.id);
    expect(await g.inline(body, "work-board")).toMatchObject({ action: "reject" });
    await drainPauseExpiryNotices(f.bb);
    await drainPauseExpiryNotices(f.bb);
    expect(f.threads.sends).toBe(0);
    expect(f.db.prepare("SELECT id, until FROM task_pauses WHERE task_id=? AND signal='manual'").get(task.id)).toEqual({ id: fresh.id, until: fresh.until });
    expect(f.db.prepare("SELECT count(*) AS n FROM pause_expiry_notices").get()).toEqual({ n: 0 });
  } finally { vi.useRealTimers(); await f.dispose(); }
});

it("withdraws a superseded expiry and preserves real queued input", async () => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const fresh = startManualPause(f.db, task.id, "second", 120_000, THREAD);
  const g = gate(f);
  const notice = f.threads.addRow(THREAD, expiryText(f, old.id), "work-board");
  const user = g.user();
  expect(await g.queued([g.rowOf(notice), g.rowOf(user)])).toMatchObject(wait());
  await vi.waitFor(() => expect(f.threads.rows.map(row => row.id)).not.toContain(notice.id));
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(task.id)).toEqual({ id: fresh.id });
  expect(await g.queued([g.rowOf(user)])).toEqual({ action: "proceed" });
  await g.start();
  expect(await pauses(f)).toBe(0);
  await f.dispose();
});

it.each(["replacement", "different-expiry", "other-origin"] as const)("does not purge an expiry row changed to %s on reread", async change => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const second = startManualPause(f.db, task.id, "second", 60_000, THREAD);
  second.started_at = "2001-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, second, new Date().toISOString()); })();
  startManualPause(f.db, task.id, "third", 120_000, THREAD);
  const row = f.threads.addRow(THREAD, expiryText(f, old.id), "work-board");
  let observed!: () => void;
  const reread = new Promise<void>(resolve => { observed = resolve; });
  const list = f.threads.sdk.threads.queuedMessages.list;
  f.harness.sdk.stub("threads.queuedMessages.list", async (args: Parameters<typeof list>[0]) => {
    if (change === "replacement") row.content[0]!.text = "Owner answered: continue";
    if (change === "different-expiry") row.content[0]!.text = expiryText(f, second.id);
    if (change === "other-origin") row.originPluginId = "other-plugin";
    const result = await list(args);
    observed();
    return result;
  });
  const g = gate(f);
  expect(await g.queued([g.rowOf(row)])).toMatchObject(wait());
  await reread;
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(f.threads.rows).toContain(row);
  expect(f.threads.deletes).toBe(0);
  await f.dispose();
});

it("lets a current expiry through without clearing another pause", async () => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const other = f.card("Other");
  f.store.tasks.upsertTaskThread({ taskId: other.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const fresh = startManualPause(f.db, other.id, "waiting", 120_000, THREAD);
  const g = gate(f);
  expect(await g.inline(expiryText(f, old.id), "work-board")).toEqual({ action: "proceed" });
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(other.id)).toEqual({ id: fresh.id });
  await f.dispose();
});

it("lets the message of an awaited event through like a current expiry", async () => {
  const f = setup();
  const task = f.card("Example"), awaited = f.card("Awaited");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 3_600_000, THREAD, undefined, { untilDone: awaited.id });
  f.db.transaction(() => { endPauses(f.db, task.id, "signal_cleared", "system", { signal: "manual", alone: true }); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const body = expiryText(f, old.id);
  expect(body).toContain("ended: the awaited event happened at ");
  const g = gate(f);
  expect(await g.inline(body, "work-board")).toEqual({ action: "proceed" });
  expect(await g.queued([g.rowOf(f.threads.addRow(THREAD, body, "work-board"))])).toEqual({ action: "proceed" });
  await f.dispose();
});

it("rechecks an expiry after the asynchronous recovery queue read", async () => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const row = f.threads.addRow(THREAD, expiryText(f, old.id), "work-board");
  const g = gate(f);
  let release!: () => void;
  f.threads.listGateOnce = new Promise<void>(resolve => { release = resolve; });
  const ctx = makeMessageDispatchHookContext({ thread: { id: THREAD, status: "error" }, queuedMessages: [g.rowOf(row)] });
  const decision = g.hook(ctx);
  await vi.waitFor(() => expect(f.threads.listGateOnce).toBeUndefined());
  const fresh = startManualPause(f.db, task.id, "second", 120_000, THREAD);
  release();
  expect(await decision).toMatchObject({ action: "wait" });
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(task.id)).toEqual({ id: fresh.id });
  expect(await g.queued([g.rowOf(row)])).toMatchObject(wait());
  await vi.waitFor(() => expect(f.threads.rows.map(item => item.id)).not.toContain(row.id));
  await f.dispose();
});

it("keeps appended input in a legacy expiry row and clears the pause", async () => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  startManualPause(f.db, task.id, "second", 120_000, THREAD);
  const g = gate(f);
  const row = f.threads.addRow(THREAD, `Expired\n\n<!-- work-board-pause-expiry:${old.id} -->\n\n---\n\nOwner answered: continue`, "work-board");
  expect(await g.queued([g.rowOf(row)])).toEqual({ action: "proceed" });
  expect(f.threads.rows.map(item => item.id)).toContain(row.id);
  await g.start();
  expect(await pauses(f)).toBe(0);
  await f.dispose();
});

it.each(["prepended", "other-origin"] as const)("treats a %s expiry lookalike as real input", async kind => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  startManualPause(f.db, task.id, "second", 120_000, THREAD);
  const body = expiryText(f, old.id);
  const g = gate(f);
  const row = f.threads.addRow(THREAD, kind === "prepended" ? `Owner answered: continue\n${body}` : body, kind === "prepended" ? "work-board" : "another-plugin");
  expect(await g.queued([g.rowOf(row)])).toEqual({ action: "proceed" });
  expect(f.threads.rows).toContain(row);
  await g.start();
  expect(await pauses(f)).toBe(0);
  await f.dispose();
});

it("keeps expiry rows isolated from both notice append transports", async () => {
  const f = setup();
  const row = f.threads.addRow(THREAD, "Expiry\n\n<!-- work-board-pause-expiry:pause_example -->", "work-board");
  await notifyThread(f.bb, THREAD, "An owner answer");
  expect(f.threads.rows).toHaveLength(2);
  expect(row.content[0]!.text).not.toContain("owner answer");
  f.threads.rows.pop();
  await deliverWithReceipt(f.bb, THREAD, "Another answer", "<!-- example-marker -->");
  expect(f.threads.rows).toHaveLength(2);
  expect(row.content[0]!.text).not.toContain("Another answer");
  await f.dispose();
});

it("delivers a real owner decision in a legacy expiry append envelope", async () => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const questions = createStructuredStore(f.bb, f.store).handlers;
  const question = (await questions.createQuestion({ taskId: task.id, kind: "decision", askedByThread: THREAD, prompt: "Continue?", steps: [], options: ["Continue", "Stop"], mode: "single" })).question;
  const old = startManualPause(f.db, task.id, "first", 60_000, THREAD);
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  startManualPause(f.db, task.id, "second", 120_000, THREAD);
  // Produce the answer through the actual append transport, then substitute the legacy first notice.
  const row = f.threads.addRow(THREAD, "Legacy placeholder", "work-board");
  await questions.answerQuestion({ questionId: question.id, revision: question.revision, selectedOptionIds: [question.options[0]!.id], authorName: "Owner" });
  expect(f.threads.rows).toHaveLength(1);
  expect(row.content[0]!.text).toContain("Continue");
  expect(row.content[0]!.text).toContain("\n\n---\n\n");
  row.content[0]!.text = row.content[0]!.text.replace("Legacy placeholder", expiryText(f, old.id));
  const g = gate(f);
  expect(await g.queued([g.rowOf(row)])).toEqual({ action: "proceed" });
  expect(f.threads.rows).toContain(row);
  await g.start();
  expect(await pauses(f)).toBe(0);
  await f.dispose();
});

it("withdraws a legacy reminder addressed to a reader while preserving their real input", async () => {
  const f = setup();
  const { task, row } = await reminded(f);
  const reader = "thr_reader";
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: reader, title: `${task.key} reader: Check the result`, presetName: "Agent", liveStatus: "idle", linkOrigin: "discovery" });
  f.threads.threads.set(reader, { parent: THREAD });
  const legacy = f.threads.addRow(reader, row.content[0]!.text, "work-board");
  const user = f.threads.addRow(reader, "Review these changes", "user-origin");
  const g = gate(f);
  const decide = (rows: Parameters<typeof g.rowOf>[0][]) =>
    g.hook(makeMessageDispatchHookContext({ thread: { id: reader }, queuedMessages: rows.map(candidate => g.rowOf(candidate)) }));
  expect(await decide([legacy, user])).toMatchObject(wait());
  await vi.waitFor(() => expect(f.threads.rows.map(candidate => candidate.id)).not.toContain(legacy.id));
  expect(f.threads.rows.map(candidate => candidate.id)).toContain(user.id);
  expect(await decide([user])).toEqual({ action: "proceed" });
  await f.dispose();
});

it("keeps an unverifiable reminder alone and withdraws it when real input needs to proceed", async () => {
  const f = setup();
  const { row } = await reminded(f);
  const g = gate(f);
  f.threads.getError = new Error("Temporary lookup failure");
  expect(await g.queued([g.rowOf(row)])).toMatchObject(wait("Work Board cannot check the reminder recipient"));
  expect(f.threads.deletes).toBe(0);

  const user = g.user();
  expect(await g.queued([g.rowOf(row), g.rowOf(user)])).toMatchObject(wait("removing an unverifiable Work Board reminder"));
  await vi.waitFor(() => expect(f.threads.rows.map(candidate => candidate.id)).toEqual([user.id]));
  expect(await g.queued([g.rowOf(user)])).toEqual({ action: "proceed" });
  await f.dispose();
});

it("deletes a queued reminder whose card was paused, never delivers it, and keeps the pause", async () => {
  const f = setup();
  const { task, row } = await reminded(f);
  const g = gate(f);
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  const rechecks = f.harness.recheckCount;
  expect(await g.queued([g.rowOf(row)])).toMatchObject(wait());
  await vi.waitFor(() => expect(f.threads.rows).toHaveLength(0));
  await vi.waitFor(() => expect(f.harness.recheckCount).toBe(rechecks + 1));
  // The re-attempt finds nothing to deliver; the pause and the card state are untouched, and no occurrence opens again.
  expect(await pauses(f)).toBe(1);
  await f.service.drain();
  expect(f.occurrences()).toHaveLength(0);
  expect(f.threads.rows).toHaveLength(0);
  await f.dispose();
});

it("holds a reminder-only group while its deletion fails, with growing waits, then deletes it", async () => {
  const f = setup();
  const { task, row } = await reminded(f);
  const g = gate(f);
  const warn = vi.spyOn(f.bb.log, "warn");
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  f.threads.deleteFail = true;
  const waits: number[] = [];
  for (let attempt = 1; attempt <= 5; attempt++) {
    const decision = await g.queued([g.rowOf(row)]);
    expect(decision).toMatchObject(wait());
    waits.push(Math.round(delay(decision) / 1000));
    await vi.waitFor(() => expect(f.threads.deletes).toBe(attempt));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(attempt));
  }
  expect(waits.map((seconds) => Math.round(seconds / 5) * 5)).toEqual([5, 30, 300, 1800, 1800]);
  expect(warn.mock.calls[0]![0]).toMatch(/^stale_reminder_delete_failed card=\S+ thread=thr_example/);
  expect(f.threads.rows).toHaveLength(1);
  f.threads.deleteFail = false;
  await g.queued([g.rowOf(row)]);
  await vi.waitFor(() => expect(f.threads.rows).toHaveLength(0));
  await f.dispose();
});

it.each(["start-turn", "join-turn"] as const)("drops only the stale reminder from a group with a user row (%s) and delivers the user row", async (attempt) => {
  const f = setup();
  const { task, row } = await reminded(f);
  const g = gate(f);
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  const user = g.user();
  const rechecks = f.harness.recheckCount;
  const decision = await g.queued([g.rowOf(row), g.rowOf(user)], attempt);
  expect(decision).toMatchObject(wait());
  expect(Math.round(delay(decision) / 1000)).toBe(5);
  await vi.waitFor(() => expect(f.harness.recheckCount).toBe(rechecks + 1));
  expect(f.threads.rows.map((candidate) => candidate.id)).toEqual([user.id]);
  expect(await pauses(f)).toBe(1);
  // The re-attempt carries the user row alone.
  expect(await g.queued([g.rowOf(user)], attempt)).toEqual({ action: "proceed" });
  await g.start();
  expect(await pauses(f)).toBe(attempt === "start-turn" ? 0 : 1);
  if (attempt === "start-turn") expect(await lastEnd(f)).toEqual({ end_reason: "turn_started" });
  await f.dispose();
});

it.each(["start-turn", "join-turn"] as const)("never proceeds while a stale reminder cannot be deleted from a group with real input (%s)", async (attempt) => {
  const f = setup();
  const { task, row } = await reminded(f);
  const g = gate(f);
  const warn = vi.spyOn(f.bb.log, "warn");
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  const user = g.user();
  f.threads.deleteFail = true;
  const waits: number[] = [];
  for (let n = 1; n <= 3; n++) {
    const decision = await g.queued([g.rowOf(row), g.rowOf(user)], attempt);
    expect(decision).toMatchObject(wait());
    waits.push(Math.round(delay(decision) / 5000) * 5);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(n));
  }
  expect(waits).toEqual([5, 30, 30]);
  expect(await pauses(f)).toBe(1);
  f.threads.deleteFail = false;
  await g.queued([g.rowOf(row), g.rowOf(user)], attempt);
  await vi.waitFor(() => expect(f.threads.rows.map((candidate) => candidate.id)).toEqual([user.id]));
  expect(await g.queued([g.rowOf(user)], attempt)).toEqual({ action: "proceed" });
  await f.dispose();
});

it("lets a valid reminder through without ending any pause on the thread's cards", async () => {
  const f = setup();
  const { row } = await reminded(f);
  const g = gate(f);
  const other = f.card("Other");
  f.store.tasks.upsertTaskThread({ taskId: other.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle" });
  startManualPause(f.db, other.id, "Waiting", 60_000, "thr_example");
  expect(await g.queued([g.rowOf(row)])).toEqual({ action: "proceed" });
  expect(await g.inline(row.content[0]!.text, "work-board")).toEqual({ action: "proceed" });
  expect(await pauses(f)).toBe(1);
  await f.dispose();
});

it("removes only the stale reminder of two cards and lets the valid one through", async () => {
  const f = setup();
  const first = await reminded(f, "First");
  const second = f.card("Second");
  f.store.tasks.upsertTaskThread({ taskId: second.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.makeEligible();
  await f.service.drain();
  const rows = f.threads.rows.filter((candidate) => candidate.content[0]!.text.includes("work-board-executor:"));
  expect(rows).toHaveLength(2);
  const g = gate(f);
  startManualPause(f.db, first.task.id, "Waiting", 60_000, "thr_example");
  const stale = rows.find((candidate) => candidate.id === first.row.id)!;
  const valid = rows.find((candidate) => candidate.id !== first.row.id)!;
  const rechecks = f.harness.recheckCount;
  expect(await g.queued([g.rowOf(stale), g.rowOf(valid)])).toMatchObject(wait());
  await vi.waitFor(() => expect(f.harness.recheckCount).toBe(rechecks + 1));
  expect(f.threads.rows.filter((candidate) => candidate.threadId === THREAD).map((candidate) => candidate.id)).toEqual([valid.id]);
  expect(await g.queued([g.rowOf(valid)])).toEqual({ action: "proceed" });
  expect(await pauses(f)).toBe(1);
  await f.dispose();
});

it("rejects an inline reminder whose card was paused in between", async () => {
  const f = setup();
  const { task, row } = await reminded(f);
  const g = gate(f);
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  expect(await g.inline(row.content[0]!.text, "work-board")).toEqual({ action: "reject", message: expect.stringContaining("stale reminder") });
  expect(await pauses(f)).toBe(1);
  await f.dispose();
});

it("treats a reminder as stale when its card is paused with the occurrence still open, closed or archived", async () => {
  const f = setup();
  const { task, row } = await reminded(f);
  const g = gate(f);
  const body = row.content[0]!.text;
  const reject = expect.objectContaining({ action: "reject" });
  f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('p1',?,'manual','manual','thr_example','x',?,?,1)").run(task.id, new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
  expect(await g.inline(body, "work-board")).toEqual(reject);
  f.db.prepare("DELETE FROM task_pauses").run();
  expect(await g.inline(body, "work-board")).toEqual({ action: "proceed" });
  f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), task.id);
  expect(await g.inline(body, "work-board")).toEqual(reject);
  f.db.prepare("UPDATE tasks SET archived_at=NULL, status='done' WHERE id=?").run(task.id);
  expect(await g.inline(body, "work-board")).toEqual(reject);
  await f.dispose();
});

it.each([
  ["a user message", { origin: null as string | null, sender: null as string | null }],
  ["a manager's thread tell", { origin: null, sender: "thr_manager" }],
  ["an Agent Hub answer", { origin: "agent-hub", sender: null }],
])("ends the pauses of the thread's cards when %s starts a turn, inline or queued, but not when it joins one", async (_name, { origin, sender }) => {
  const f = setup();
  const { task } = await reminded(f);
  const g = gate(f);
  const start = () => startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  start();
  expect(await g.inline("hello", origin, "join-turn", sender)).toEqual({ action: "proceed" });
  expect(await pauses(f)).toBe(1);
  expect(await g.inline("hello", origin, "start-turn", sender)).toEqual({ action: "proceed" });
  await g.start();
  expect(await pauses(f)).toBe(0);
  expect(await lastEnd(f)).toEqual({ end_reason: "turn_started" });
  start();
  const row = f.threads.addRow(THREAD, "hello", origin ?? "user-origin");
  expect(await g.queued([g.rowOf(row, sender)])).toEqual({ action: "proceed" });
  await g.start();
  expect(await pauses(f)).toBe(0);
  await f.dispose();
});

it("a turn that starts without admitted input, and a thread.active event, end no pause", async () => {
  const f = setup();
  const { task } = await reminded(f);
  await registerLifecycle(f.bb, f.store);
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  await f.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: THREAD, status: "active" }) });
  f.store.tasks.updateTaskThreadStatus(f.store.tasks.listTaskThreads(task.id)[0]!.id, "working");
  expect(await pauses(f)).toBe(1);
  await f.dispose();
});

it("the busy-executor sequence ends with the pause kept and no new occurrence", async () => {
  const f = setup();
  const { task, row } = await reminded(f);
  const g = gate(f);
  // The agent pauses the card in the turn the reminder waits behind; the thread then goes idle and bb drains the row.
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  await g.queued([g.rowOf(row)]);
  await vi.waitFor(() => expect(f.threads.rows).toHaveLength(0));
  await f.service.drain();
  f.makeEligible();
  await f.service.drain();
  expect(await pauses(f)).toBe(1);
  expect(f.occurrences(true).filter((occurrence) => !occurrence.cleared_at)).toHaveLength(0);
  expect(f.threads.rows).toHaveLength(0);
  await f.dispose();
});

it("keeps a reminder as its own queue row and merges nothing into it", async () => {
  const f = setup();
  await goLive(f);
  const other = f.threads.addRow(THREAD, "[bb message from plugin:work-board]\n\nearlier notice");
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  f.harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: THREAD, status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } }]);
  setPauseMode(f.db, f.tracker.id, "on");
  f.makeEligible();
  await f.service.drain();
  expect(f.threads.rows).toHaveLength(2);
  expect(f.threads.updates).toBe(0);
  expect(f.threads.rows[0]!.id).toBe(other.id);
  expect(f.threads.rows[1]!.content[0]!.text).toContain("If the card is already paused, nothing is needed.");
  await notifyThread(f.bb, THREAD, "later notice");
  expect(f.threads.updates).toBe(0);
  expect(f.threads.rows).toHaveLength(3);
  await f.dispose();
});

it("generates no reminder while the card is paused", async () => {
  const f = setup();
  await goLive(f);
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle" });
  setPauseMode(f.db, f.tracker.id, "on");
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  f.makeEligible();
  await f.service.drain();
  expect(f.occurrences()).toHaveLength(0);
  expect(f.threads.rows).toHaveLength(0);
  await f.dispose();
});

it("holds an attempt carrying a reminder when the gate cannot read its database, and lets others through", async () => {
  const f = setup();
  const { row } = await reminded(f);
  const g = gate(f);
  const user = g.user();
  const prepare = vi.spyOn(f.db, "prepare").mockImplementation(() => { throw new Error("database is locked"); });
  try {
    expect(await g.queued([g.rowOf(row), g.rowOf(user)])).toMatchObject(wait("Work Board cannot check a reminder"));
    expect(await g.queued([g.rowOf(user)])).toEqual({ action: "proceed" });
    expect(await g.inline("hello", null)).toEqual({ action: "proceed" });
  } finally { prepare.mockRestore(); }
  await f.dispose();
});

it("answers the reminder fallback of a failing gate through the same boundary, and the host accepts it", async () => {
  const f = setup();
  const { row } = await reminded(f);
  const g = gate(f);
  const user = g.user();
  const bound = vi.mocked(boundWaitDecision);
  const prepare = vi.spyOn(f.db, "prepare").mockImplementation(() => { throw new Error("database is locked"); });
  try {
    bound.mockClear();
    const inlineAnswer = await g.inline(row.content[0]!.text, row.originPluginId);
    const queuedAnswer = await g.queued([g.rowOf(row), g.rowOf(user)]);
    for (const answer of [inlineAnswer, queuedAnswer]) {
      expect(answer).toMatchObject(wait("Work Board cannot check a reminder"));
      expect(hostAccepts(answer).success).toBe(true);
      expect(bound).toHaveBeenCalledWith(expect.objectContaining({ action: "wait", reason: "Work Board cannot check a reminder" }));
    }
    expect(bound).toHaveBeenCalledTimes(2);
    // An answer that is not a wait passes the same boundary and stays valid.
    bound.mockClear();
    const through = await g.queued([g.rowOf(user)]);
    expect(through).toEqual({ action: "proceed" });
    expect(hostAccepts(through).success).toBe(true);
    expect(bound).toHaveBeenCalledTimes(1);
  } finally { prepare.mockRestore(); }
  await f.dispose();
});

it("never lets a wait out that the host would drop, from any path of the real hook", async () => {
  const f = setup();
  const { row } = await reminded(f);
  const g = gate(f);
  const bound = vi.mocked(boundWaitDecision);
  // A bounded decision is what the host takes; an unbounded one (the shape of the old failure) is what the boundary exists to stop.
  expect(hostAccepts({ action: "wait", reason: "x".repeat(201), sendAt: Date.now() }).success).toBe(false);
  expect(hostAccepts(boundWaitDecision({ action: "wait", reason: "x".repeat(5_000), sendAt: Date.now() })).success).toBe(true);
  bound.mockClear();
  const answers = [await g.queued([g.rowOf(row)]), await g.inline("hello", null), await g.queued([g.rowOf(g.user())])];
  expect(bound).toHaveBeenCalledTimes(3);
  for (const answer of answers) expect(hostAccepts(answer).success).toBe(true);
  await f.dispose();
});

/**
 * A manager notice as an older version queued it: every card is in progress with no active thread. The manager is told only about a PR closed
 * without merging now, so the batch is stored directly; the dispatch gate still has to withdraw such a notice when a card clears.
 */
function legacyBatch(f: Fixture, cards: { id: string; key: string }[]) {
  const batch = randomUUID(), attempt = randomUUID();
  const lines = cards.map((card) => `- [${card.key}](/plugins/work-board/work-board/task/${card.key}): in progress with no active thread`);
  const row = f.threads.addRow("thr_manager", `[bb message from plugin:work-board]\n\n${lines.join("\n")}\n\n<!-- work-board-attention:${batch} -->`, "work-board");
  const rev = (f.db.prepare("UPDATE attention_rev SET rev = rev + 1 WHERE tracker_id=? RETURNING rev").get(f.tracker.id) as { rev: number }).rev;
  const at = new Date().toISOString();
  f.db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, transport_started_at, outcome, queued_message_id, accepted_at, rev) VALUES (?, ?, 'stale-status', 1, ?, 'thr_manager', 'manager', ?, ?, 'queued', ?, ?, ?)").run(attempt, f.tracker.id, batch, at, at, row.id, at, rev);
  for (const occurrence of f.occurrences().filter((o) => cards.some((card) => card.id === o.task_id) && o.signal === "no_active_thread")) f.db.prepare("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES (?, ?)").run(attempt, occurrence.id);
  return row;
}
async function managerBatch(f: Fixture, count = 1) {
  await goLive(f);
  const cards = Array.from({ length: count }, (_, n) => f.card(`Card ${n}`));
  return { cards, row: legacyBatch(f, cards) };
}

it("does not rebuild candidate spans for a long row without expiry footers", async () => {
  const f = setup();
  const g = gate(f);
  const separator = "\n\n---\n\n";
  const body = Array.from({ length: 128 }, () => "Ordinary section ".repeat(7)).join(separator);
  const row = f.threads.addRow(THREAD, body, "work-board");
  const originalJoin = Array.prototype.join;
  let separatorJoins = 0;
  const spy = vi.spyOn(Array.prototype, "join").mockImplementation(function (this: unknown[], glue?: string) {
    if (glue === separator) separatorJoins++;
    return originalJoin.call(this, glue);
  });
  try {
    expect(await g.queued([g.rowOf(row)])).toEqual({ action: "proceed" });
    expect(separatorJoins).toBeLessThan(10);
    expect(row.content[0]!.text).toBe(body);
  } finally { spy.mockRestore(); await f.dispose(); }
});

it("bounds work for expiry-shaped excerpts with unknown footer IDs", async () => {
  const f = setup();
  const g = gate(f);
  const separator = "\n\n---\n\n";
  const body = Array.from({ length: 64 }, (_, n) => `The manual pause on [EXA-1] expired.\n\n<!-- work-board-pause-expiry:missing-${n} -->`).join(separator);
  const row = f.threads.addRow(THREAD, body, "work-board");
  const originalJoin = Array.prototype.join;
  let separatorJoins = 0;
  const spy = vi.spyOn(Array.prototype, "join").mockImplementation(function (this: unknown[], glue?: string) {
    if (glue === separator) separatorJoins++;
    return originalJoin.call(this, glue);
  });
  try {
    expect(await g.queued([g.rowOf(row)])).toEqual({ action: "proceed" });
    expect(separatorJoins).toBeLessThan(10);
    expect(row.content[0]!.text).toBe(body);
  } finally { spy.mockRestore(); await f.dispose(); }
});

it.each(["all-stale", "divider-stale", "inline-stale", "current-batch", "current-expiry", "separate-answer", "same-row-answer", "separate-current"] as const)("preserves a superseded expiry with a pending batch: %s", async mode => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  const task = f.card("Other");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_manager", title: "Manager", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, mode === "divider-stale" || mode === "same-row-answer" ? "first\n\n<!-- work-board-pause-expiry:fake -->\n\n---\n\ncontinued" : "first", 60_000, "thr_manager");
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const pause = startManualPause(f.db, task.id, "second", 120_000, "thr_manager");
  const attempt = f.db.prepare<[string], { attempt_id: string }>("SELECT attempt_id FROM attention_attempts WHERE queued_message_id=?").get(row.id)!;
  if (mode !== "current-batch") for (const item of f.db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id)) f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'pending',?,'stale batch')").run(attempt.attempt_id, item.occurrence_id, new Date().toISOString());
  let firstExpiry = old;
  if (mode === "current-expiry") {
    const another = f.card("Current expiry");
    firstExpiry = startManualPause(f.db, another.id, "waiting", 60_000, "thr_manager");
    f.db.transaction(() => { endPauses(f.db, another.id, "expired", "system"); recordExpiredManualPause(f.db, firstExpiry, new Date().toISOString()); })();
  }
  row.content[0]!.text = `${expiryText(f, firstExpiry.id)}\n\n---\n\n${row.content[0]!.text}${mode === "same-row-answer" ? "\n\n---\n\nOwner answered: continue" : ""}`;
  const originalText = row.content[0]!.text;
  const additional = mode === "separate-answer" ? f.threads.addRow("thr_manager", "Continue", "user-origin") : mode === "separate-current" ? legacyBatch(f, cards) : undefined;
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const rows = [row, ...(additional ? [additional] : [])].map(item => ({ id: item.id, content: text(item.content[0]!.text), originPluginId: item.originPluginId, senderThreadId: null }));
  const ctx = mode === "inline-stale" ? makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, input: { text: row.content[0]!.text }, originPluginId: "work-board" }) : makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: rows });
  const first = await hook(ctx);
  if (first.action === "wait" && first.reason === "checking linked sessions") await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  const result = first.action === "wait" && first.reason === "checking linked sessions" ? await hook(ctx) : first;
  expect(result.action).toBe(mode === "all-stale" || mode === "divider-stale" || mode === "inline-stale" ? "wait" : "proceed");
  expect(f.threads.rows).toContain(row);
  expect(row.content[0]!.text).toBe(originalText);
  expect(f.threads.deletes).toBe(0);
  if (result.action === "proceed") await startTurn(f, ctx);
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(task.id)).toEqual(mode.includes("answer") ? undefined : { id: pause.id });
  await f.dispose();
});

it("rechecks the remaining current advisory after recovery for a mixed row", async () => {
  const f = setup();
  const { row } = await managerBatch(f);
  const task = f.card("Other");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_manager", title: "Manager", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, "thr_manager");
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const pause = startManualPause(f.db, task.id, "second", 120_000, "thr_manager");
  row.content[0]!.text = `${expiryText(f, old.id)}\n\n---\n\n${row.content[0]!.text}`;
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const ctx = makeMessageDispatchHookContext({ thread: { id: "thr_manager", status: "error" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  expect(await hook(ctx)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  let release!: () => void;
  f.threads.listGateOnce = new Promise<void>(resolve => { release = resolve; });
  const decision = hook(ctx);
  await vi.waitFor(() => expect(f.threads.listGateOnce).toBeUndefined());
  const attempt = f.db.prepare<[string], { attempt_id: string }>("SELECT attempt_id FROM attention_attempts WHERE queued_message_id=?").get(row.id)!;
  for (const item of f.db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id)) f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'pending',?,'stale batch')").run(attempt.attempt_id, item.occurrence_id, new Date().toISOString());
  release();
  expect(await decision).toMatchObject({ action: "wait" });
  expect(f.threads.rows).toContain(row);
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(task.id)).toEqual({ id: pause.id });
  await f.dispose();
});

it.each(["dispatch", "recovery"] as const)("serializes %s batch withdrawal with both answer transports", async path => {
  for (const transport of ["ordinary", "marked"] as const) {
    const f = setup();
    const { cards, row } = await managerBatch(f);
    const attempt = f.db.prepare<[string], { attempt_id: string }>("SELECT attempt_id FROM attention_attempts WHERE queued_message_id=?").get(row.id)!;
    const items = f.db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id);
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const remove = f.threads.sdk.threads.queuedMessages.delete;
    f.harness.sdk.stub("threads.queuedMessages.delete", async (args: { threadId: string; queuedMessageId: string }) => { entered(); await gate; return remove(args); });
    let recovery: Promise<unknown> | undefined;
    if (path === "recovery") {
      for (const item of items) f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'pending',?,'stale batch')").run(attempt.attempt_id, item.occurrence_id, new Date().toISOString());
      recovery = f.service.recover(f.tracker.id);
    } else {
      startManualPause(f.db, cards[0]!.id, "waiting", 60_000, "thr_example");
      registerDispatchGate(f.bb);
      const hook = f.harness.registrations.hooks["message.dispatch"]!;
      const ctx = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
      expect(await hook(ctx)).toMatchObject({ action: "wait" });
      await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
      expect(await hook(ctx)).toMatchObject({ action: "wait" });
    }
    await started;
    const answer = transport === "ordinary" ? notifyThread(f.bb, "thr_manager", "Owner answered: continue") : deliverWithReceipt(f.bb, "thr_manager", "Owner answered: continue", "<!-- answer-example -->");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const updatesBeforeRelease = f.threads.updates;
    release();
    await Promise.all([answer, recovery]);
    expect(updatesBeforeRelease).toBe(0);
    expect(f.threads.rows.some(item => item.content[0]!.text.includes("Owner answered: continue"))).toBe(true);
    expect(f.threads.rows.some(item => item.id === row.id)).toBe(false);
    await f.dispose();
  }
});

it.each(["dispatch", "recovery"] as const)("preserves an answer already appending before %s withdrawal", async path => {
  for (const transport of ["ordinary", "marked"] as const) {
    const f = setup();
    const { cards, row } = await managerBatch(f);
    const attempt = f.db.prepare<[string], { attempt_id: string }>("SELECT attempt_id FROM attention_attempts WHERE queued_message_id=?").get(row.id)!;
    const items = f.db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id);
    let release!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const update = f.threads.sdk.threads.queuedMessages.update;
    f.harness.sdk.stub("threads.queuedMessages.update", async (args: Parameters<typeof update>[0]) => { entered(); await gate; return update(args); });
    const answer = transport === "ordinary" ? notifyThread(f.bb, "thr_manager", "Owner answered: continue") : deliverWithReceipt(f.bb, "thr_manager", "Owner answered: continue", "<!-- answer-example -->");
    await started;
    let recovery: Promise<unknown> | undefined;
    if (path === "recovery") {
      for (const item of items) f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'pending',?,'stale batch')").run(attempt.attempt_id, item.occurrence_id, new Date().toISOString());
      const before = f.threads.queueCalls;
      recovery = f.service.recover(f.tracker.id);
      await vi.waitFor(() => expect(f.threads.queueCalls).toBeGreaterThan(before));
    } else {
      startManualPause(f.db, cards[0]!.id, "waiting", 60_000, "thr_example");
      registerDispatchGate(f.bb);
      const hook = f.harness.registrations.hooks["message.dispatch"]!;
      const ctx = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
      expect(await hook(ctx)).toMatchObject({ action: "wait" });
      await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
      expect(await hook(ctx)).toMatchObject({ action: "wait" });
    }
    expect(f.threads.deletes).toBe(0);
    release();
    await Promise.all([answer, recovery]);
    await vi.waitFor(() => expect(f.db.prepare("SELECT count(*) AS n FROM attention_withdrawals WHERE attempt_id=? AND state='pending'").get(attempt.attempt_id)).toEqual({ n: 0 }));
    expect(f.threads.rows).toContain(row);
    expect(row.content[0]!.text).toContain("Owner answered: continue");
    expect(f.threads.deletes).toBe(0);
    await f.dispose();
  }
});

it("keeps a legacy expiry, attention batch and answer through withdrawal recovery", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  const attempt = f.db.prepare<[string], { attempt_id: string }>("SELECT attempt_id FROM attention_attempts WHERE queued_message_id=?").get(row.id)!;
  const items = f.db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id);
  for (const item of items) f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'pending',?,'stale batch')").run(attempt.attempt_id, item.occurrence_id, new Date().toISOString());
  const task = cards[0]!;
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_manager", title: "Manager", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, "first", 60_000, "thr_manager");
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  startManualPause(f.db, task.id, "second", 120_000, "thr_manager");
  row.content[0]!.text = `${expiryText(f, old.id)}\n\n---\n\n${row.content[0]!.text}\n\n---\n\nOwner answered: continue`;
  await f.service.recover(f.tracker.id);
  expect(f.threads.rows).toContain(row);
  expect(f.db.prepare("SELECT count(*) AS n FROM attention_withdrawals WHERE attempt_id=? AND state='pending'").get(attempt.attempt_id)).toEqual({ n: 0 });
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const ctx = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  expect(await hook(ctx)).toEqual({ action: "proceed" });
  await startTurn(f, ctx);
  expect(await pauses(f)).toBe(0);
  await f.dispose();
});

it("keeps an unrelated pause for a batch alone and ends it when real input joins", async () => {
  const f = setup();
  const { row } = await managerBatch(f);
  const other = f.card("Other");
  f.store.tasks.upsertTaskThread({ taskId: other.id, threadId: "thr_manager", title: "Manager", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const pause = startManualPause(f.db, other.id, "waiting", 120_000, "thr_manager");
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const one = { id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null };
  const context = (rows: typeof one[]) => makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: rows });
  let checks = f.harness.recheckCount;
  expect(await hook(context([one]))).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(checks));
  expect(await hook(context([one]))).toEqual({ action: "proceed" });
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(other.id)).toEqual({ id: pause.id });
  const real = f.threads.addRow("thr_manager", "Continue", "user-origin");
  checks = f.harness.recheckCount;
  const two = { id: real.id, content: text(real.content[0]!.text), originPluginId: real.originPluginId, senderThreadId: null };
  expect(await hook(context([one, two]))).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(checks));
  expect(await hook(context([one, two]))).toEqual({ action: "proceed" });
  await startTurn(f, context([one, two]));
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(other.id)).toBeUndefined();
  await f.dispose();
});

it("keeps prepended input when an attention batch is stale", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  f.store.tasks.upsertTaskThread({ taskId: cards[0]!.id, threadId: "thr_manager", title: "Manager", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  startManualPause(f.db, cards[0]!.id, "waiting", 120_000, "thr_manager");
  row.content[0]!.text = `Owner answered: continue\n${row.content[0]!.text}`;
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const ctx = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  expect(await hook(ctx)).toEqual({ action: "proceed" });
  expect(f.threads.rows).toContain(row);
  await startTurn(f, ctx);
  expect(await pauses(f)).toBe(0);
  await f.dispose();
});

it.each(["expiry-and-batch", "two-batches"] as const)("keeps pauses for merged advisory-only %s", async kind => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  const paused = f.card("Other");
  f.store.tasks.upsertTaskThread({ taskId: paused.id, threadId: "thr_manager", title: "Manager", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  if (kind === "expiry-and-batch") {
    const old = startManualPause(f.db, paused.id, "first", 60_000, "thr_manager");
    old.started_at = "2000-01-01T00:00:00.000Z";
    f.db.transaction(() => { endPauses(f.db, paused.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
    row.content[0]!.text = `${expiryText(f, old.id)}\n\n---\n\n${row.content[0]!.text}`;
  } else {
    const second = legacyBatch(f, cards);
    row.content[0]!.text += `\n\n---\n\n${second.content[0]!.text}`;
    f.threads.rows.splice(f.threads.rows.indexOf(second), 1);
  }
  const pause = startManualPause(f.db, paused.id, "waiting", 120_000, "thr_manager");
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const ctx = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  expect(await hook(ctx)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  expect(await hook(ctx)).toEqual({ action: "proceed" });
  expect(f.db.prepare("SELECT id FROM task_pauses WHERE task_id=?").get(paused.id)).toEqual({ id: pause.id });
  await f.dispose();
});

it("rechecks every dispatch and withdraws a mixed batch when a card clears", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f, 2);
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const context = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "checking linked sessions" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  expect(await hook(context)).toEqual({ action: "proceed" });
  f.store.tasks.updateTask(cards[0]!.id, { status: "done" });
  const before = f.harness.recheckCount;
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "checking linked sessions" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "removing a stale Work Board notice" });
  await vi.waitFor(() => expect(f.threads.rows).not.toContain(row));
  await f.service.drain();
  // The withdrawn card is still stale, but the manager is no longer told about it: nothing is sent again.
  expect(f.threads.rows.some(r => r.threadId === "thr_manager" && r.content[0]!.text.includes(cards[1]!.key))).toBe(false);
  await f.dispose();
});

it("rejects a stale inline batch after a freshness check", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const context = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, input: { text: row.content[0]!.text }, originPluginId: "work-board" });
  f.store.tasks.updateTask(cards[0]!.id, { status: "done" });
  const before = f.harness.recheckCount;
  expect(await hook(context)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
  expect(await hook(context)).toMatchObject({ action: "reject" });
  await f.dispose();
});

it("keeps a stale batch waiting when deletion fails, even if its pause ends", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const context = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  startManualPause(f.db, cards[0]!.id, "Waiting", 60_000, "thr_example");
  f.threads.deleteFail = true;
  expect(await hook(context)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "removing a stale Work Board notice" });
  await vi.waitFor(() => expect(f.threads.deletes).toBe(1));
  // The delete failed: the stale notice is still in the manager's queue.
  expect(f.threads.rows).toContain(row);
  f.db.prepare("UPDATE task_pauses SET applied=0").run();
  const before = f.harness.recheckCount;
  expect(await hook(context)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "removing a stale Work Board notice" });
  await vi.waitFor(() => expect(f.threads.deletes).toBe(2));
  f.threads.deleteFail = false;
  await f.service.recover(f.tracker.id);
  expect(f.threads.rows).not.toContain(row);
  await f.dispose();
});

it("fails toward notification when a freshness read fails", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  f.store.tasks.upsertTaskThread({ taskId: cards[0]!.id, threadId: "thr_worker", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  f.harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const context = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  const before = f.harness.recheckCount;
  expect(await hook(context)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
  expect(await hook(context)).toEqual({ action: "proceed" });
  await f.dispose();
});

it("withdraws when a linked session begins waiting just before delivery", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  f.store.tasks.upsertTaskThread({ taskId: cards[0]!.id, threadId: "thr_worker", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  let waiting = false;
  f.harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_worker", status: "idle", queuedWork: waiting ? "waiting" : "none" } as never)] as never);
  f.harness.sdk.stub("threads.queuedMessages.list", async ({ threadId }) => threadId === "thr_worker" ? [{ state: "waiting", waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "full" } }] as never : f.threads.rows.filter(r => r.threadId === threadId) as never);
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const context = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  const before = f.harness.recheckCount;
  expect(await hook(context)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
  expect(await hook(context)).toEqual({ action: "proceed" });
  waiting = true;
  const second = f.harness.recheckCount;
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "checking linked sessions" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(second));
  expect(f.occurrences()).toHaveLength(0);
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "removing a stale Work Board notice" });
  await vi.waitFor(() => expect(f.threads.rows).not.toContain(row));
  await f.dispose();
});

it.each(["missing", "delivered", "unreadable"] as const)("recovers a pending withdrawal whose message is %s", async mode => {
  const f = setup();
  const { row } = await managerBatch(f);
  const attempt = f.attempts().find(a => a.batch_id && row.content[0]!.text.includes(a.batch_id));
  const ids = f.db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id);
  for (const id of ids) f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'pending',?,'stale batch')").run(attempt.attempt_id, id.occurrence_id, new Date().toISOString());
  if (mode === "delivered") f.threads.dispatchRow(row);
  else f.threads.rows.splice(f.threads.rows.indexOf(row), 1);
  if (mode === "unreadable") f.threads.eventsFail = true;
  await f.service.recover(f.tracker.id);
  const rows = f.db.prepare("SELECT state FROM attention_withdrawals").all();
  expect(rows).toEqual(mode === "delivered" ? [] : [{ state: mode === "missing" ? "done" : "pending" }]);
  if (mode === "missing") {
    await f.service.drain();
    expect(f.threads.rows.some(r => r.threadId === "thr_manager")).toBe(false);
  }
  await f.dispose();
});

it.each(["failed", "archived"] as const)("a pending lifecycle thread prevents a notice until it is %s", async terminal => {
  const f = setup();
  await goLive(f);
  await registerLifecycle(f.bb, f.store);
  const task = f.card("Pending");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const pending = makeThreadResponse({ id: "thr_worker", status: "pending" });
  await f.harness.emitThreadEvent("thread.created", { thread: pending });
  expect(f.occurrences()).toHaveLength(0);
  f.makeEligible();
  await f.service.drain();
  expect(f.threads.rows.filter(r => r.threadId === "thr_manager")).toHaveLength(0);
  if (terminal === "failed") await f.harness.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: "thr_worker", status: "error" }), error: "failed" });
  else {
    f.threads.threads.set("thr_worker", { archived: true });
    await f.harness.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_worker", status: "pending", archivedAt: 1 } as never) });
  }
  expect(f.occurrences().some(o => o.signal === "no_active_thread")).toBe(true);
  await f.dispose();
});

it("does not restore a link archived while the capacity read is in flight", async () => {
  const f = setup();
  await goLive(f);
  await registerLifecycle(f.bb, f.store);
  const task = f.card("Example");
  const link = f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.harness.sdk.stub("threads.list", async () => { await barrier; return [makeThreadResponse({ id: "thr_worker", status: "idle", queuedWork: "waiting" } as never)] as never; });
  f.harness.sdk.stub("threads.queuedMessages.list", async () => [{ state: "waiting", waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "full" } }] as never);
  const pass = syncCapacityWaits(f.bb, f.store.tasks);
  f.threads.threads.set("thr_worker", { archived: true });
  await f.harness.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_worker", status: "idle", archivedAt: 1 } as never) });
  release();
  await pass;
  expect(f.store.tasks.getTaskThread(link.id)).toBeUndefined();
  expect(f.occurrences().some(o => o.signal === "no_active_thread")).toBe(true);
  await f.dispose();
});

it("withdraws an entirely stale multi-card batch without reclaiming any card", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f, 2);
  for (const card of cards) f.store.tasks.updateTask(card.id, { status: "done" });
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const ctx = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  expect(await hook(ctx)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  expect(await hook(ctx)).toMatchObject({ action: "wait", reason: "removing a stale Work Board notice" });
  await vi.waitFor(() => expect(f.threads.rows).not.toContain(row));
  await f.service.drain();
  expect(f.threads.rows.filter(r => r.threadId === "thr_manager")).toHaveLength(0);
  await f.dispose();
});

it("does not reuse a single-batch proof for a dispatch with two batches", async () => {
  const f = setup();
  const { cards, row } = await managerBatch(f);
  f.store.tasks.upsertTaskThread({ taskId: cards[0]!.id, threadId: "thr_worker", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  f.threads.dispatchRow(row);
  const second = legacyBatch(f, [f.card("Second")]);
  expect(second.id).not.toBe(row.id);
  let waiting = false;
  let release!: () => void;
  let block = false;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.harness.sdk.stub("threads.list", async () => { if (block) await barrier; return [makeThreadResponse({ id: "thr_worker", status: "idle", queuedWork: waiting ? "waiting" : "none" } as never)] as never; });
  f.harness.sdk.stub("threads.queuedMessages.list", async () => [{ state: "waiting", waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "full" } }] as never);
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const item = (r: typeof row) => ({ id: r.id, content: text(r.content[0]!.text), originPluginId: "work-board", senderThreadId: null });
  const context = (rows: typeof row[]) => makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: rows.map(item) });
  expect(await hook(context([row]))).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  block = true;
  expect(await hook(context([row, second]))).toMatchObject({ action: "wait", reason: "checking linked sessions" });
  waiting = true;
  release();
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(1));
  expect(await hook(context([row, second]))).toMatchObject({ action: "wait", reason: "removing a stale Work Board notice" });
  await vi.waitFor(() => expect(f.threads.rows).not.toContain(row));
  await f.dispose();
});

/** A lead with two paused cards, one resumed by the manager: the message waits in its queue. */
async function resumed(f: Fixture) {
  f.harness.sdk.stub("threads.list", async () => [{ ...makeThreadResponse({ id: THREAD, status: "idle" }), runtime: { displayStatus: "idle" } }]);
  const [first, second] = ["First", "Second"].map((title) => {
    const task = f.card(title);
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Lead", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(task.id);
    startManualPause(f.db, task.id, "waits for a release", 3_600_000, "thr_manager");
    return task;
  });
  f.threads.sendMode = "queue";
  await f.call("resumeTask", { taskId: first!.id, actor: "thr_manager" });
  await vi.waitFor(() => expect(f.threads.rows).toHaveLength(1));
  return { first: first!, second: second!, row: f.threads.rows[0]! };
}

it("lets a resume notice start a turn without ending another card's pause", async () => {
  const f = setup();
  const { second, row } = await resumed(f);
  const g = gate(f);
  expect(await g.queued([g.rowOf(row)])).toEqual({ action: "proceed" });
  await g.start();
  expect(f.db.prepare("SELECT task_id FROM task_pauses").all()).toEqual([{ task_id: second.id }]);
  await f.dispose();
});

it("merges nothing into a queued resume notice", async () => {
  const f = setup();
  const { row } = await resumed(f);
  const text = row.content[0]!.text;
  for (const deliver of [
    () => notifyThread(f.bb, THREAD, "a card notice"),
    () => deliverReport(f.bb, THREAD, "a report", false, () => true),
    () => deliverWithReceipt(f.bb, THREAD, "a batch", "<!-- example-marker -->"),
  ]) {
    await deliver();
    expect(f.threads.rows).toHaveLength(2);
    f.threads.rows.pop();
  }
  expect(row.content[0]!.text).toBe(text);
  await f.dispose();
});

it.each(["is paused again", "was paused again and that pause ended"])("removes a resume notice when the card %s", async (change) => {
  const f = setup();
  const { first, row } = await resumed(f);
  startManualPause(f.db, first.id, "waits again", 3_600_000, "thr_manager");
  if (change !== "is paused again") endPauses(f.db, first.id, "resume", THREAD);
  const g = gate(f);
  expect(await g.queued([g.rowOf(row)])).toMatchObject(wait());
  await vi.waitFor(() => expect(f.threads.rows).toEqual([]));
  await f.dispose();
});
