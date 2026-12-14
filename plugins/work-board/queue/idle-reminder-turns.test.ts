import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGER } from "../attention/fixtures";
import { fixture, fixtures } from "../schedule/fixture";
import { receiptPolling } from "../steer";
import { bbCli, resetCapacityCache } from "./capacity";
import { sweepIdleReminders } from "./idle-reminder";
import { resetUnknownWindows } from "./start-queue";

// The same deterministic timeline of a fake host runs on the released code and on the current one. A project that repeats its reminders has a start
// head and, later, executor heads; the host answers every digest with a started and accepted turn. What is counted is what the host did: the
// standalone turns it started and accepted for the producer, with the producer's own outcomes beside it. A synthetic count says nothing of production.
// With `REMINDER_TIMELINE_OUT` set the result is written to that file (to compare runs of two builds); without it the expected counts are asserted.

const realRun = bbCli.run;
const cli = { limit: 8, total: 5 };
const MINUTE = 60_000;
const START = Date.parse("2026-12-01T10:00:00.000Z");
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  receiptPolling.tries = 1; receiptPolling.delayMs = 0;
  Object.assign(cli, { limit: 8, total: 5 });
  resetCapacityCache(); resetUnknownWindows();
  bbCli.run = async (args) => {
    if (args[0] === "project") return JSON.stringify({ sources: [{ isDefault: true, hostId: "host_a" }] });
    if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Example Mac", effectiveLimit: cli.limit }] });
    if (args[0] === "thread") return JSON.stringify({ total: cli.total });
    throw new Error(`unexpected bb ${args.join(" ")}`);
  };
});
afterEach(async () => { vi.useRealTimers(); bbCli.run = realRun; await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
const set = (f: F, key: string, value: unknown) => f.call("config.set", { projectId: f.tracker.id, key, value });
const digestRequests = (f: F) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("work-board-queue-digest"));

/** What the host did for the producer: turns it started and accepted, and the producer's rows and decisions by outcome. */
async function timeline() {
  const f = fixture();
  const logs: string[] = [];
  vi.spyOn(f.bb.log, "info").mockImplementation((message: string) => { logs.push(message); });
  const [a, e, g] = [f.card("A", "todo"), f.card("E", "todo"), f.card("G", "todo")];
  await f.call("queueAdd", { taskId: a.id, start: true, actor: MANAGER });
  await set(f, "queueReminderRepeat", true);
  await set(f, "queueReminderIntervalMinutes", 60);
  const events: Record<number, () => Promise<unknown> | void> = {
    // A real head change: a card becomes the first of an executor queue.
    181: () => f.call("queueAdd", { taskId: e.id, threadId: "thr_exec", actor: "owner" }),
    // The executor's head is replaced by the next card of that queue.
    361: async () => { await f.call("queueAdd", { taskId: g.id, threadId: "thr_exec", actor: "owner" }); await f.call("queueRemove", { taskId: e.id, actor: "owner" }); },
    // The host fills up (the start head waits for room) and frees again.
    421: () => { cli.total = 8; resetCapacityCache(); },
    431: () => { cli.total = 5; resetCapacityCache(); },
  };
  for (let minute = 1; minute <= 12 * 60; minute++) {
    vi.setSystemTime(START + minute * MINUTE);
    await events[minute]?.();
    await sweepIdleReminders(f.bb, f.store);
  }
  const rows = f.db.prepare<[], { state: string; created_at: string }>("SELECT state, created_at FROM queue_digests ORDER BY created_at").all();
  const accepted = digestRequests(f).filter((request) => f.threads.accepted.some((entry) => entry.clientRequestId === request.requestId));
  const result = {
    standaloneTurnsStartedAndAccepted: accepted.length,
    enqueued: rows.filter((row) => row.state === "sent").length,
    suppressedDecisions: logs.filter((line) => line.includes("outcome=suppressed")).length,
    unresolved: rows.filter((row) => !["sent", "canceled"].includes(row.state)).length,
    turnAtMinute: accepted.map((request) => Math.round((request.at - START) / MINUTE)),
  };
  return result;
}

/** A second fixed timeline, with a 30 minute interval: unchanged intervals, a new executor head, the start head waiting for room and having it again. */
async function shortTimeline() {
  const f = fixture();
  const logs: string[] = [];
  vi.spyOn(f.bb.log, "info").mockImplementation((message: string) => { logs.push(message); });
  const a = f.card("A", "todo");
  await f.call("queueAdd", { taskId: a.id, start: true, actor: MANAGER });
  await set(f, "queueReminderRepeat", true);
  await set(f, "queueReminderIntervalMinutes", 30);
  const step = async (minutes: number) => { vi.setSystemTime(Date.now() + minutes * MINUTE); await sweepIdleReminders(f.bb, f.store); };
  await step(1);
  for (let i = 0; i < 3; i++) await step(31);
  const b = f.card("B", "todo");
  await f.call("queueAdd", { taskId: b.id, threadId: "thr_other", actor: "owner" });
  await step(31);
  cli.total = 8; resetCapacityCache(); await step(31);
  cli.total = 0; resetCapacityCache(); await step(31);
  const rows = f.db.prepare<[], { state: string }>("SELECT state FROM queue_digests").all();
  const accepted = digestRequests(f).filter((request) => f.threads.accepted.some((entry) => entry.clientRequestId === request.requestId));
  return {
    standaloneTurnsStartedAndAccepted: accepted.length,
    enqueued: rows.filter((row) => row.state === "sent").length,
    suppressedDecisions: logs.filter((line) => line.includes("outcome=suppressed")).length,
    unresolved: rows.filter((row) => !["sent", "canceled"].includes(row.state)).length,
  };
}

describe("standalone turns of the repeating queue reminder", () => {
  it("counts what the host started on the short fixed timeline", async () => {
    const result = await shortTimeline();
    if (process.env.REMINDER_TIMELINE_OUT) { writeFileSync(`${process.env.REMINDER_TIMELINE_OUT}.short.json`, `${JSON.stringify(result, null, 2)}\n`); return; }
    expect(result).toEqual({ standaloneTurnsStartedAndAccepted: 3, enqueued: 3, suppressedDecisions: expect.any(Number), unresolved: 0 });
  });

  it("counts what the host started on one fixed timeline", async () => {
    const result = await timeline();
    if (process.env.REMINDER_TIMELINE_OUT) { writeFileSync(process.env.REMINDER_TIMELINE_OUT, `${JSON.stringify(result, null, 2)}\n`); return; }
    // Initial reminder, the executor head that appeared, the replaced executor head and the cleared capacity block: four changes, four turns.
    expect(result).toEqual({ standaloneTurnsStartedAndAccepted: 4, enqueued: 4, suppressedDecisions: expect.any(Number), unresolved: 0, turnAtMinute: [1, 181, 361, 431] });
    expect(result.suppressedDecisions).toBeGreaterThan(0);
  });
});
