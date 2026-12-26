import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { boundWaitDecision } from "../shared/wait-reason";
import { hostAccepts } from "./host-wait-contract";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerLifecycle } from "../lifecycle";
import { endPauses, recordExpiredManualPause, setPauseMode, startManualPause } from "../pause/store";
import { drainPauseExpiryNotices, noticeText } from "../pause/expiry";
import { deliverReport, deliverWithReceipt, notifyThread } from "../steer";
import { setup, startTurn } from "./fixtures";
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

/** A stopped-lead notice nothing vouches for any more (its stop is gone), queued in a session's queue. */
function staleBatch(f: Fixture, cards: { id: string; key: string }[], threadId = "thr_manager") {
  const batch = randomUUID(), attempt = randomUUID(), at = new Date().toISOString();
  const row = f.threads.addRow(threadId, `[bb message from plugin:work-board]\n\n${cards.map((card) => `- [${card.key}](/plugins/work-board/work-board/task/${card.key}): the lead stopped`).join("\n")}\n\n<!-- work-board-attention:${batch} -->`, "work-board");
  f.db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, transport_started_at, outcome, queued_message_id, accepted_at, rev) VALUES (?, ?, 'lead-idle', 1, ?, ?, 'manager', ?, ?, 'queued', ?, ?, 1)").run(attempt, f.tracker.id, batch, threadId, at, at, row.id, at);
  for (const card of cards) {
    const occurrence = randomUUID();
    f.db.prepare("INSERT INTO manager_attention(id, tracker_id, task_id, task_key, kind, signal, first_seen_at, eligible_at, created_rev, rev) VALUES (?, ?, ?, ?, 'lead-idle', 'lead_idle', ?, ?, 1, 1)").run(occurrence, f.tracker.id, card.id, card.key, at, at);
    f.db.prepare("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES (?, ?)").run(attempt, occurrence);
  }
  return row;
}
function managerBatch(f: Fixture, count = 1) {
  const cards = Array.from({ length: count }, (_, n) => f.card(`Card ${n}`));
  return { cards, row: staleBatch(f, cards) };
}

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

it("a turn that starts without admitted input, and a thread.active event, end no pause", async () => {
  const f = setup();
  const task = f.card("Example");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: THREAD, title: "Worker", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  await registerLifecycle(f.bb, f.store);
  startManualPause(f.db, task.id, "Waiting", 60_000, "thr_example");
  await f.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: THREAD, status: "active" }) });
  f.store.tasks.updateTaskThreadStatus(f.store.tasks.listTaskThreads(task.id)[0]!.id, "working");
  expect(await pauses(f)).toBe(1);
  await f.dispose();
});

it("holds an attempt carrying a reminder when the gate cannot read its database, and lets others through", async () => {
  const f = setup();
  const row = staleBatch(f, [f.card("Example")], THREAD);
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
  const row = staleBatch(f, [f.card("Example")], THREAD);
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
  const row = staleBatch(f, [f.card("Example")], THREAD);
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

it.each(["all-stale", "divider-stale", "inline-stale", "current-expiry", "separate-answer", "same-row-answer"] as const)("preserves a superseded expiry with a stale batch: %s", async mode => {
  const f = setup();
  const { cards, row } = managerBatch(f);
  const task = f.card("Other");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_manager", title: "Manager", presetName: "Agent", liveStatus: "idle", linkOrigin: "manual" });
  const old = startManualPause(f.db, task.id, mode === "divider-stale" || mode === "same-row-answer" ? "first\n\n<!-- work-board-pause-expiry:fake -->\n\n---\n\ncontinued" : "first", 60_000, "thr_manager");
  old.started_at = "2000-01-01T00:00:00.000Z";
  f.db.transaction(() => { endPauses(f.db, task.id, "expired", "system"); recordExpiredManualPause(f.db, old, new Date().toISOString()); })();
  const pause = startManualPause(f.db, task.id, "second", 120_000, "thr_manager");
  let firstExpiry = old;
  if (mode === "current-expiry") {
    const another = f.card("Current expiry");
    firstExpiry = startManualPause(f.db, another.id, "waiting", 60_000, "thr_manager");
    f.db.transaction(() => { endPauses(f.db, another.id, "expired", "system"); recordExpiredManualPause(f.db, firstExpiry, new Date().toISOString()); })();
  }
  row.content[0]!.text = `${expiryText(f, firstExpiry.id)}\n\n---\n\n${row.content[0]!.text}${mode === "same-row-answer" ? "\n\n---\n\nOwner answered: continue" : ""}`;
  const originalText = row.content[0]!.text;
  const additional = mode === "separate-answer" ? f.threads.addRow("thr_manager", "Continue", "user-origin") : undefined;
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

it.each(["dispatch", "recovery"] as const)("serializes %s batch withdrawal with both answer transports", async path => {
  for (const transport of ["ordinary", "marked"] as const) {
    const f = setup();
    const { cards, row } = managerBatch(f);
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
    const { cards, row } = managerBatch(f);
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
  const { cards, row } = managerBatch(f);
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

it("keeps prepended input when an attention batch is stale", async () => {
  const f = setup();
  const { cards, row } = managerBatch(f);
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

it("rejects a stale inline batch after a freshness check", async () => {
  const f = setup();
  const { cards, row } = managerBatch(f);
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
  const { cards, row } = managerBatch(f);
  registerDispatchGate(f.bb);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const context = makeMessageDispatchHookContext({ thread: { id: "thr_manager" }, queuedMessages: [{ id: row.id, content: text(row.content[0]!.text), originPluginId: "work-board", senderThreadId: null }] });
  startManualPause(f.db, cards[0]!.id, "Waiting", 60_000, "thr_example");
  f.threads.deleteFail = true;
  expect(await hook(context)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(0));
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
  await vi.waitFor(() => expect(f.threads.deletes).toBe(1));
  // The delete failed: the stale notice is still in the manager's queue.
  expect(f.threads.rows).toContain(row);
  f.db.prepare("UPDATE task_pauses SET applied=0").run();
  const before = f.harness.recheckCount;
  expect(await hook(context)).toMatchObject({ action: "wait" });
  await vi.waitFor(() => expect(f.harness.recheckCount).toBeGreaterThan(before));
  expect(await hook(context)).toMatchObject({ action: "wait", reason: "removing a stale Work Board reminder" });
  await vi.waitFor(() => expect(f.threads.deletes).toBe(2));
  f.threads.deleteFail = false;
  await f.service.recover(f.tracker.id);
  expect(f.threads.rows).not.toContain(row);
  await f.dispose();
});

it.each(["missing", "delivered", "unreadable"] as const)("recovers a pending withdrawal whose message is %s", async mode => {
  const f = setup();
  const { row } = managerBatch(f);
  const attempt = f.attempts().find(a => row.content[0]!.text.includes(a.batch_id));
  const ids = f.db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id);
  for (const id of ids) f.db.prepare("INSERT INTO attention_withdrawals VALUES (?,?,'pending',?,'stale batch')").run(attempt.attempt_id, id.occurrence_id, new Date().toISOString());
  if (mode === "delivered") f.threads.dispatchRow(row);
  else f.threads.rows.splice(f.threads.rows.indexOf(row), 1);
  if (mode === "unreadable") f.threads.eventsFail = true;
  await f.service.recover(f.tracker.id);
  const rows = f.db.prepare("SELECT state FROM attention_withdrawals").all();
  expect(rows).toEqual(mode === "delivered" ? [] : [{ state: mode === "missing" ? "done" : "pending" }]);
  await f.dispose();
});

it.each(["failed", "archived"] as const)("a pending lifecycle thread counts as work until it is %s", async terminal => {
  const f = setup();
  await registerLifecycle(f.bb, f.store);
  const task = f.card("Pending");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Agent", liveStatus: "idle" });
  const pending = makeThreadResponse({ id: "thr_worker", status: "pending" });
  await f.harness.emitThreadEvent("thread.created", { thread: pending });
  expect(f.store.tasks.staleStatusFlags([task.id]).get(task.id) ?? []).not.toContain("no_active_thread");
  if (terminal === "failed") await f.harness.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: "thr_worker", status: "error" }), error: "failed" });
  else {
    f.threads.threads.set("thr_worker", { archived: true });
    await f.harness.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_worker", status: "pending", archivedAt: 1 } as never) });
  }
  expect(f.store.tasks.staleStatusFlags([task.id]).get(task.id)).toContain("no_active_thread");
  await f.dispose();
});

it("does not restore a link archived while the capacity read is in flight", async () => {
  const f = setup();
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
  expect(f.store.tasks.staleStatusFlags([task.id]).get(task.id)).toContain("no_active_thread");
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
    () => deliverReport(f.bb, THREAD, "a report", () => true),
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
