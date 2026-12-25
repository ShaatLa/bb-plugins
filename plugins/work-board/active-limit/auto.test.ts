import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtures } from "../schedule/fixture";
import { startManualPause } from "../pause/store";
import { autoStartCandidate } from "../queue/auto-dispatch";
import { BB_PROJECT, LEAD_A, LEAD_B, MANAGER, autoFixture, cli, resetAuto, restoreAuto, type AutoFixture } from "../queue/auto-fixture";
import { resetCapacityCache } from "../queue/capacity";
import { startQueueWaiting, sweepStartQueues, executorQueueWaiting } from "../queue/start-queue";
import { sweepAutoLimits } from "./auto";
import { getAutoLimit, getLimit, listAudit } from "./store";

const HOUR = 60 * 60_000;

beforeEach(() => resetAuto());
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

function setup() {
  const f = autoFixture();
  f.world.capability = "present";
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  return f;
}

/** A Tokenomos answer: the weekly forecast and this project's shares of the last 7 days and before them (null: not listed). */
function forecast(f: AutoFixture, forecastPercent: number, share: number | null, usual: number | null = 22) {
  const shares = (percent: number | null) => ({ state: "known", period: { from: 0, to: 1 }, projects: percent === null ? [] : [{ projectId: BB_PROJECT, percent }], outsidePercent: 0, partial: false });
  f.world.forecast = { version: 1, hostId: "host_a", now: 0, state: "known", forecastPercent, measuredAt: 0, subscriptions: [], shares: shares(share), usualShares: shares(usual) };
}

/** The mode on with its bounds, written as the settings writes leave it, and the current limit. */
function automatic(f: AutoFixture, limit: number, min: number | null = 1, max: number | null = 5) {
  f.limit(limit);
  f.db.prepare("INSERT INTO project_auto_limits(project_id,auto,min,max) VALUES (?,1,?,?) ON CONFLICT(project_id) DO UPDATE SET auto=1, min=excluded.min, max=excluded.max").run(f.tracker.id, min, max);
}

const limitOf = (f: AutoFixture) => getLimit(f.db, f.tracker.id).limit;
const log = (f: AutoFixture) => listAudit(f.db, f.tracker.id, 50).filter((entry) => entry.path === "automatic limit");
const sweep = (f: AutoFixture, at = Date.now()) => sweepAutoLimits(f.bb, f.store, () => at);

/** Limit 1 with its one slot taken and a card queued for a free lead: one more slot would be used. */
async function full(f: AutoFixture, { dispatch = true } = {}) {
  automatic(f, 1);
  f.active("Busy", LEAD_B);
  const card = f.card("Next", "todo");
  await f.addLead(card, LEAD_A);
  if (dispatch) f.auto(true);
  return card;
}

describe("the sweep", () => {
  it("keeps one decimal when whole shares coincide", async () => {
    const f = setup();
    automatic(f, 3);
    forecast(f, 112, 22.4, 22.1);
    await sweep(f);
    expect(log(f)[0]!.cause).toContain("share of the last 7 days 22.4%, usual 22.1%");
  });

  it("lowers by one above 100% for a project over its usual share, at most once in six hours and not below the lower bound", async () => {
    const f = setup();
    automatic(f, 3, 1, 5);
    forecast(f, 112, 45);
    const start = Date.now();
    await sweep(f, start);
    expect(limitOf(f)).toBe(2);
    expect(log(f)[0]).toMatchObject({ outcome: "limit_changed", actor: "Work Board", limit: 2, cause: "limit 3 → 2; forecast 112%, share of the last 7 days 45%, usual 22%" });
    expect(getAutoLimit(f.db, f.tracker.id).change).toMatchObject({ from: 3, to: 2, forecast: 112, share: 45, usual: 22 });
    await sweep(f, start + 6 * HOUR - 1);
    expect(limitOf(f)).toBe(2);
    await sweep(f, start + 6 * HOUR);
    expect(limitOf(f)).toBe(1);
    await sweep(f, start + 12 * HOUR);
    expect(limitOf(f)).toBe(1);
  });

  it.each([[100, 45, "at 100%"], [101, 22, "within the usual share"], [90, 14, "at 90%"], [82, 23, "over the usual share with room"]])("leaves the limit at forecast %i, share %i (%s)", async (percent, share) => {
    const f = setup();
    await full(f);
    forecast(f, percent, share);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
  });

  it.each([true, false])("raises by one below 90% when every slot is taken and a queued card could start (automatic dispatch %s)", async (dispatch) => {
    const f = setup();
    await full(f, { dispatch });
    forecast(f, 89, 22);
    await sweep(f);
    expect(limitOf(f)).toBe(2);
    expect(log(f)[0]).toMatchObject({ outcome: "limit_changed", limit: 2 });
    // The raise wakes the dispatcher: no minute tick is needed.
    if (dispatch) await vi.waitFor(() => expect(f.sentTo(LEAD_A)).toBe(1));
    await f.dispatch();
  });

  it("counts a project absent from the last 7 days as 0%", async () => {
    const f = setup();
    await full(f);
    forecast(f, 50, null);
    await sweep(f);
    expect(limitOf(f)).toBe(2);
    await f.dispatch();
  });

  it("does not raise past the upper bound, with a slot free, above the limit or with nothing queued", async () => {
    const f = setup();
    await full(f);
    forecast(f, 50, 10);
    automatic(f, 1, 1, 1);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    automatic(f, 2, 1, 5);
    await sweep(f);
    expect(limitOf(f)).toBe(2);
    f.active("Busy too", "thr_setter"); f.active("Busy three", MANAGER);
    await sweep(f);
    expect(limitOf(f)).toBe(2);
    const empty = setup();
    automatic(empty, 1);
    empty.active("Busy", LEAD_B);
    empty.auto(true);
    forecast(empty, 50, 10);
    await sweep(empty);
    expect(limitOf(empty)).toBe(1);
  });

  it("does not raise for a card the dispatcher cannot judge, or one behind a held head", async () => {
    const f = setup();
    await full(f);
    forecast(f, 50, 10);
    f.hosts.set(LEAD_A, { fail: true });
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    f.hosts.set(LEAD_A, { parent: null });
    await sweep(f);
    expect(limitOf(f)).toBe(2);
    await f.dispatch();

    const held = setup();
    automatic(held, 2);
    held.active("Busy", LEAD_B);
    const [head, later] = [held.card("Head", "todo"), held.card("Later", "todo")];
    await held.addLeadless(head); await held.addLeadless(later);
    held.auto(true);
    const at = new Date().toISOString();
    held.db.prepare("INSERT INTO active_card_reservations(id,project_id,task_id,path,actor,state,created_at,updated_at,expires_at) VALUES ('r1',?,?,'manual start','owner','unknown',?,?,?)").run(held.tracker.id, head.id, at, at, at);
    forecast(held, 50, 10);
    await sweep(held);
    expect(limitOf(held)).toBe(2);
    // The same queue with the head free to start takes the slot.
    held.db.prepare("DELETE FROM active_card_reservations").run();
    held.active("Busy too", "thr_setter");
    await sweep(held);
    expect(limitOf(held)).toBe(3);
    await held.dispatch();
  });

  it("raises for an unassigned head only while the project has a usable manager", async () => {
    const f = setup();
    automatic(f, 1);
    f.active("Busy", LEAD_B);
    await f.addLeadless(f.card("Head", "todo"));
    f.auto(true);
    forecast(f, 50, 10);
    f.hosts.set(MANAGER, { archived: true });
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    f.hosts.set(MANAGER, { parent: null });
    // The look claims nothing.
    expect(await autoStartCandidate(f.bb, f.store, f.tracker.id, 2)).toBe(true);
    expect(f.launches()).toEqual([]);
    await sweep(f);
    expect(limitOf(f)).toBe(2);
    await f.dispatch();
  });

  it("does not raise for a reminded head while the host has no room, and keeps showing the reminder", async () => {
    const f = setup();
    f.limit(2);
    f.active("Busy", LEAD_B);
    const head = f.card("Head", "todo");
    await f.addLeadless(head);
    await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    cli.total = 8;
    resetCapacityCache();
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(head.id)?.reason).toBe("reminded");
    automatic(f, 1);
    forecast(f, 82, 14);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    cli.total = 1;
    resetCapacityCache();
    await sweep(f);
    expect(limitOf(f)).toBe(2);
  });

  it("does not raise for a card with no lead that nobody could start by hand, whatever its reminder says", async () => {
    const f = setup();
    automatic(f, 1);
    f.active("Busy", LEAD_B);
    const head = f.card("Head", "todo");
    await f.addLeadless(head);
    f.hosts.set(MANAGER, { archived: true, parent: null });
    // The reminder is written while a slot is free.
    f.limit(2);
    await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(head.id)?.reason).toBe("reminder_on_card");
    f.limit(1);
    forecast(f, 82, 14);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    // A live ancestor of the archived manager can own the new session, as a manual start accepts it.
    f.hosts.set(MANAGER, { archived: true, parent: "thr_setter" });
    await sweep(f);
    expect(limitOf(f)).toBe(2);
  });

  it("raises for a reminded card of a lead only while that lead is live, with or without a live manager", async () => {
    const f = setup();
    f.limit(2);
    f.active("Busy", LEAD_B);
    const head = f.card("Next", "todo");
    await f.addLead(head, LEAD_A);
    await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(head.id)?.reason).toBe("reminded");
    automatic(f, 1);
    forecast(f, 82, 14);
    f.hosts.set(LEAD_A, { archived: true, parent: null });
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    f.hosts.set(LEAD_A, { fail: true });
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    f.hosts.set(LEAD_A, { parent: null });
    f.hosts.set(MANAGER, { archived: true, parent: null });
    await sweep(f);
    expect(limitOf(f)).toBe(2);
  });

  it.each([true, false])("does not raise for a card its attached lead can already start at the current limit (automatic dispatch %s)", async (dispatch) => {
    const f = setup();
    automatic(f, 1);
    const head = f.active("Next", LEAD_A, "todo");
    await f.addLead(head, LEAD_A);
    if (dispatch) f.auto(true);
    forecast(f, 82, 14);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    expect(log(f).filter((entry) => entry.outcome === "limit_changed")).toEqual([]);
    await f.dispatch();
  });

  it.each([true, false])("does not raise for a queued epic, which needs no slot (automatic dispatch %s)", async (dispatch) => {
    const f = setup();
    const epic = await full(f, { dispatch });
    f.db.prepare("UPDATE tasks SET type='epic' WHERE id=?").run(epic.id);
    forecast(f, 82, 14);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    await f.dispatch();
  });

  it.each([true, false])("does not raise when a paused card coming back takes the only extra slot (automatic dispatch %s)", async (dispatch) => {
    const f = setup();
    const paused = f.active("Paused", LEAD_B);
    startManualPause(f.db, paused.id, "waits for a release", 2 * HOUR, MANAGER);
    f.active("Busy", "thr_setter");
    automatic(f, 1);
    await f.addLead(f.card("Next", "todo"), LEAD_A);
    if (dispatch) f.auto(true);
    expect(await f.call("resumeTask", { taskId: paused.id, actor: "owner" })).toMatchObject({ pending: true });
    forecast(f, 82, 14);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    // Without the pending resume the same queued card takes the extra slot.
    f.db.prepare("DELETE FROM task_pause_resume_requests").run();
    await sweep(f);
    expect(limitOf(f)).toBe(2);
    await f.dispatch();
  });

  it("leaves a Manual project and one with a missing bound alone", async () => {
    const f = setup();
    forecast(f, 150, 90);
    f.limit(3);
    await sweep(f);
    automatic(f, 3, 1, null);
    await sweep(f);
    expect(limitOf(f)).toBe(3);
    expect(log(f)).toEqual([]);
  });

  it("drops a step when the owner switches to Manual while it is in flight", async () => {
    const f = setup();
    automatic(f, 3);
    f.active("Busy", LEAD_B);
    forecast(f, 112, 45);
    f.harness.sdk.stub("threads.list", async () => { f.db.prepare("UPDATE project_auto_limits SET auto=0").run(); return []; });
    await sweep(f);
    expect(limitOf(f)).toBe(3);
    expect(getAutoLimit(f.db, f.tracker.id).change).toBeNull();
  });

  it.each([
    ["Tokenomos is not installed", (f: AutoFixture) => { f.world.forecast = undefined; }, "not installed or did not answer"],
    ["the call fails", (f: AutoFixture) => { f.world.forecast = new Error("socket closed"); }, "socket closed"],
    ["the forecast is stale", (f: AutoFixture) => { f.world.forecast = { version: 1, hostId: "host_a", now: 0, state: "unknown", reasonCode: "not_fresh", accounts: [] }; }, "no forecast (not_fresh)"],
    ["the project has no history", (f: AutoFixture) => forecast(f, 112, 45, null), "no spend history yet"],
  ])("keeps the limit and says why once when %s, and a start still passes", async (_name, answer, why) => {
    const f = setup();
    automatic(f, 3);
    answer(f);
    await sweep(f);
    await sweep(f);
    expect(limitOf(f)).toBe(3);
    expect(log(f)).toHaveLength(1);
    expect(log(f)[0]).toMatchObject({ outcome: "held", cause: expect.stringContaining(why) });
    await f.addLead(f.card("Example", "todo"), LEAD_A);
    f.auto(true);
    await f.dispatch();
    expect(f.sentTo(LEAD_A)).toBe(1);
  });
});

describe("a limit below the cards in work", () => {
  it("tells the open queue views to read again, so a reminded card turns into one waiting for the project", async () => {
    const f = setup();
    f.limit(3);
    f.active("A", LEAD_A); f.active("B", LEAD_B);
    const head = f.card("Head", "todo");
    await f.addLeadless(head);
    await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    const line = async () => (await f.call("projectQueueList", { projectId: f.tracker.id }) as { entries: { taskId: string; waiting?: { reason: string } }[] }).entries.find((entry) => entry.taskId === head.id)?.waiting?.reason;
    expect(await line()).toBe("reminded");
    automatic(f, 2, 1, 5);
    forecast(f, 112, 45);
    const seen = f.harness.realtimeSignals.length;
    await sweep(f);
    // The queue menu and the card's queue section read the list again on `tasks:changed` only.
    expect(f.harness.realtimeSignals.slice(seen)).toContainEqual(expect.objectContaining({ channel: "tasks:changed", payload: { taskId: head.id, projectId: f.tracker.id } }));
    expect(await line()).toBe("project_limit");
  });

  it.each([true, false])("stops nothing, keeps the head's place and says it waits for the project (reminded before: %s)", async (reminded) => {
    const f = setup();
    f.limit(3);
    const busy = [f.active("A", LEAD_A), f.active("B", LEAD_B)];
    const head = f.card("Head", "todo");
    await f.addLeadless(head);
    if (reminded) await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    const reminders = () => f.db.prepare("SELECT state FROM task_start_reminders").all();
    const before = reminders();
    expect(before).toHaveLength(reminded ? 1 : 0);
    automatic(f, 2, 1, 5);
    forecast(f, 112, 45);
    await sweep(f);
    expect(limitOf(f)).toBe(1);
    await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(head.id)).toMatchObject({ reason: "project_limit" });
    expect(reminders()).toEqual(before);
    expect(f.queued().map((row) => row.task_id)).toEqual([head.id]);
    expect(busy.map((task) => f.status(task))).toEqual(["in_progress", "in_progress"]);
    expect(f.db.prepare("SELECT 1 FROM task_threads WHERE live_status<>'idle'").all()).toEqual([]);
  });

  it("says the same on a reminded card queued for a lead", async () => {
    const f = setup();
    f.limit(2);
    const card = f.card("Next", "todo");
    await f.addLead(card, LEAD_A);
    await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("reminded");
    f.active("Busy", LEAD_B);
    f.limit(1);
    expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("project_limit");
  });
});

describe("the settings", () => {
  const write = (f: AutoFixture, key: string, value: unknown) => f.call("updateActiveCardAuto", { projectId: f.tracker.id, key, value });
  const owner = (f: AutoFixture, limit: number | null) => f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit, expectedRevision: getLimit(f.db, f.tracker.id).revision });

  it("moves a limit inside the bounds on the write that completes them, and refuses a number while automatic", async () => {
    const f = setup();
    expect(await write(f, "activeCardLimitAuto", "on")).toEqual({ status: "saved" });
    await write(f, "activeCardLimitMin", 2);
    expect(limitOf(f)).toBeNull();
    await write(f, "activeCardLimitMax", 5);
    expect(limitOf(f)).toBe(5);
    await write(f, "activeCardLimitMax", 3);
    expect(limitOf(f)).toBe(3);
    // An owner's write is not an automatic step: nothing is recorded as the last change.
    expect(getAutoLimit(f.db, f.tracker.id).change).toBeNull();
    expect(await write(f, "activeCardLimitMin", 4)).toMatchObject({ status: "refused", message: "The lower bound 4 is above the upper bound 3." });
    expect(await owner(f, 7)).toMatchObject({ status: "refused", limit: 3, message: expect.stringContaining("is automatic") });
    await write(f, "activeCardLimitAuto", "off");
    expect(await owner(f, 7)).toMatchObject({ status: "saved", limit: 7 });
  });

  it("saves nothing when Spawn Gate cannot take the raise the bounds need", async () => {
    const f = setup();
    f.limit(1);
    await write(f, "activeCardLimitAuto", "on");
    await write(f, "activeCardLimitMax", 5);
    f.world.capability = "absent";
    expect(await write(f, "activeCardLimitMin", 3)).toMatchObject({ status: "refused" });
    expect(getAutoLimit(f.db, f.tracker.id)).toMatchObject({ min: null, max: 5 });
    expect(limitOf(f)).toBe(1);
  });

  it("reads back through config get", async () => {
    const f = setup();
    await write(f, "activeCardLimitAuto", "on");
    await write(f, "activeCardLimitMin", 2);
    const { values } = await f.call("config.get", { projectId: f.tracker.id });
    expect(values).toMatchObject({ activeCardLimitAuto: "on", activeCardLimitMin: 2, activeCardLimitMax: null });
  });
});

const MINUTE = 60_000;
/** A Slots `status` answer: `waiting` heavy runs have waited two minutes, split between two machines. */
function slotsStatus(waiting: number) {
  const at = 10_000_000;
  const pool = (hostId: string, name: string, ages: number[]) => ({ hostId, pool: name, capacity: 2, leases: [], queue: ages.map((age) => ({ createdAt: at - age })) });
  const half = Math.ceil(waiting / 2);
  return { ok: true, data: { at, pools: [
    // Never counted: a run that has waited a minute or less, and the queue of another pool.
    pool("host_a", "heavy", [...Array<number>(half).fill(2 * MINUTE), MINUTE, 0]),
    pool("host_b", "heavy", Array<number>(waiting - half).fill(2 * MINUTE)),
    pool("host_a", "local-model", [HOUR, HOUR]),
  ] } };
}

/** Earlier readings, newest first, ten minutes apart before `at`. */
function readings(f: AutoFixture, at: number, earlier: number[]) {
  f.db.prepare("DELETE FROM slots_queue_samples").run();
  earlier.forEach((waiting, index) => f.db.prepare("INSERT INTO slots_queue_samples(at, waiting) VALUES (?,?)").run(new Date(at - (index + 1) * 10 * MINUTE).toISOString(), waiting));
}

/** A check at `at` with the same count in every reading of the hour, so that it is the mean. */
async function queueSweep(f: AutoFixture, at: number, waiting: number) {
  readings(f, at, Array<number>(5).fill(waiting));
  f.world.slots = slotsStatus(waiting);
  await sweep(f, at);
}

const autoOf = (f: AutoFixture) => getAutoLimit(f.db, f.tracker.id);
const parts = (f: AutoFixture) => ({ limit: limitOf(f), cut: autoOf(f).slotsCut });
const checkOf = (f: AutoFixture) => autoOf(f).check!;
const takeOff = (f: AutoFixture, cut: number) => f.db.prepare("UPDATE project_auto_limits SET slots_cut=? WHERE project_id=?").run(cut, f.tracker.id);
const QUEUE = (mean: string) => `On average ${mean} heavy runs waited longer than a minute in the last hour. `;
const ROOM = "The subscriptions have room (forecast 50%), and this project is within its usual share of the spend (10%, usually 22%).";
const OVER = "At this pace the subscriptions run out before their reset (forecast 112%), and this project used 45% of the spend in the last 7 days, above its usual 22%.";
const NO_READING = "No current reading of the Slots queue: the limit does not grow, and the reduction stays.";
const later = (at: number, wait: number) => new Date(at + wait).toISOString();

describe("the Slots queue", () => {
  it("holds a raise from a mean of 3 and lets it pass below", async () => {
    const f = setup();
    await full(f);
    forecast(f, 50, 10);
    const start = Date.now();
    await queueSweep(f, start, 3);
    expect(parts(f)).toEqual({ limit: 1, cut: 0 });
    expect(checkOf(f)).toEqual({ at: later(start, 0), revision: getLimit(f.db, f.tracker.id).revision,
      subscriptions: { text: `${ROOM} The Slots queue holds the growth.` }, slots: { text: `${QUEUE("3.0")}From 3 the limit does not grow.` } });
    // 17 runs over six readings: 2.8 on average.
    readings(f, start, [3, 3, 3, 3, 3]);
    f.world.slots = slotsStatus(2);
    await sweep(f, start);
    expect(limitOf(f)).toBe(2);
    expect(checkOf(f).slots).toEqual({ text: `${QUEUE("2.8")}Below 3 it changes nothing.` });
    await f.dispatch();
  });

  it("counts heavy runs of every machine that waited over a minute, over the newest six readings of the hour", async () => {
    const f = setup();
    automatic(f, 3);
    forecast(f, 95, 22);
    const at = Date.now();
    // Six readings count, the seventh and one of more than an hour ago do not: (5 + 5 × 2) / 6.
    readings(f, at, [2, 2, 2, 2, 2]);
    f.db.prepare("INSERT INTO slots_queue_samples(at, waiting) VALUES (?,90), (?,90)").run(later(at, -59 * MINUTE), later(at, -HOUR));
    f.world.slots = slotsStatus(5);
    await sweep(f, at);
    expect(checkOf(f).slots).toEqual({ text: `${QUEUE("2.5")}Below 3 it changes nothing.` });
    // The reading of an hour ago is deleted.
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM slots_queue_samples").get()).toEqual({ n: 7 });
  });

  it("takes one card off every hour from a mean of 7, down to the lower bound, and gives them back below 3 before the limit can grow", async () => {
    const f = setup();
    automatic(f, 4, 2, 6);
    // No forecast: the queue's steps do not depend on it.
    const start = Date.now();
    await queueSweep(f, start, 7);
    expect(parts(f)).toEqual({ limit: 3, cut: 1 });
    expect(log(f)[0]).toMatchObject({ outcome: "limit_changed", cause: "limit 4 → 3; Slots queue 7.0 on average over the last hour" });
    expect(log(f)).toContainEqual(expect.objectContaining({ outcome: "held", cause: "subscriptions' allowance unchanged: Tokenomos is not installed or did not answer (no such plugin)" }));
    expect(checkOf(f)).toMatchObject({ subscriptions: { text: "The subscriptions' allowance stays: Tokenomos is not installed or did not answer (no such plugin)." },
      slots: { text: `${QUEUE("7.0")}From 7 the limit goes down by 1 every hour.`, until: later(start, HOUR) } });
    await queueSweep(f, start + HOUR - 1, 7);
    expect(parts(f)).toEqual({ limit: 3, cut: 1 });
    await queueSweep(f, start + HOUR, 7);
    expect(parts(f)).toEqual({ limit: 2, cut: 2 });
    await queueSweep(f, start + 2 * HOUR, 8);
    expect(parts(f)).toEqual({ limit: 2, cut: 2 });
    expect(checkOf(f).slots).toEqual({ text: `${QUEUE("8.0")}The limit is at your lower bound, so the queue takes off no more.` });
    // From 3 to 7 nothing comes back.
    await queueSweep(f, start + 3 * HOUR, 3);
    expect(parts(f)).toEqual({ limit: 2, cut: 2 });
    forecast(f, 50, 10);
    const back = start + 4 * HOUR;
    await queueSweep(f, back, 2);
    expect(parts(f)).toEqual({ limit: 3, cut: 1 });
    expect(checkOf(f)).toMatchObject({ subscriptions: { text: `${ROOM} The Slots reduction comes off first.` },
      slots: { text: `${QUEUE("2.0")}Below 3 the reduction comes off by 1 every hour.`, until: later(back, HOUR) } });
    await queueSweep(f, back + HOUR - 1, 2);
    expect(parts(f)).toEqual({ limit: 3, cut: 1 });
    // A long queue right after a return cuts at once.
    await queueSweep(f, back + HOUR - 1, 7);
    expect(parts(f)).toEqual({ limit: 2, cut: 2 });
    await queueSweep(f, back + 3 * HOUR, 2);
    await queueSweep(f, back + 4 * HOUR, 2);
    expect(parts(f)).toEqual({ limit: 4, cut: 0 });
    expect(checkOf(f)).toMatchObject({ subscriptions: { text: `${ROOM} The Slots reduction came off at this check; the next check can consider growth.` },
      slots: { text: `${QUEUE("2.0")}Below 3 the reduction comes off: the last card came back at this check.` } });
    // Nothing is taken off any more: the subscriptions may grow it, for a card that waits.
    await queueSweep(f, back + 5 * HOUR, 2);
    expect(checkOf(f).subscriptions).toEqual({ text: `${ROOM} No card is waiting for one more slot.` });
    expect(autoOf(f).change).toBeNull();
  });

  it("cuts during the six-hour pause, which only the subscriptions' steps start", async () => {
    const f = setup();
    automatic(f, 5, 1, 6);
    forecast(f, 112, 45);
    const start = Date.now();
    await queueSweep(f, start, 7);
    // The subscriptions' step is first; the queue's waits for the next check.
    expect(parts(f)).toEqual({ limit: 4, cut: 0 });
    expect(checkOf(f)).toMatchObject({ subscriptions: { text: OVER, until: later(start, 6 * HOUR) }, slots: { text: `${QUEUE("7.0")}From 7 the limit goes down by 1 every hour.` } });
    await queueSweep(f, start + 10 * MINUTE, 7);
    expect(parts(f)).toEqual({ limit: 3, cut: 1 });
    expect(autoOf(f).change).toMatchObject({ at: later(start, 0), from: 5, to: 4 });
  });

  it("lowers what the subscriptions allow at the lower bound too, and recovery ends there", async () => {
    const f = setup();
    automatic(f, 2, 2, 6);
    takeOff(f, 2);
    forecast(f, 112, 45);
    const start = Date.now();
    await queueSweep(f, start, 8);
    expect(parts(f)).toEqual({ limit: 2, cut: 1 });
    expect(autoOf(f).change).toMatchObject({ from: 4, to: 3 });
    expect(log(f)).toEqual([expect.objectContaining({ outcome: "held", cause: "subscriptions 4 → 3; forecast 112%, share of the last 7 days 45%, usual 22%" })]);
    forecast(f, 95, 22);
    await queueSweep(f, start + HOUR, 1);
    await queueSweep(f, start + 2 * HOUR, 1);
    expect(parts(f)).toEqual({ limit: 3, cut: 0 });
  });

  it("neither raises nor gives back without a reading, while the subscriptions still go down", async () => {
    const f = setup();
    await full(f);
    takeOff(f, 1);
    forecast(f, 50, 10);
    const start = Date.now();
    f.world.slots = new Error("timed out");
    await sweep(f, start);
    expect(parts(f)).toEqual({ limit: 1, cut: 1 });
    expect(checkOf(f)).toMatchObject({ subscriptions: { text: `${ROOM} The Slots queue holds the growth.` }, slots: { text: NO_READING } });
    // Two readings are too few, whatever they say.
    takeOff(f, 0);
    f.world.slots = slotsStatus(0);
    readings(f, start, [0]);
    await sweep(f, start);
    expect(parts(f)).toEqual({ limit: 1, cut: 0 });
    expect(checkOf(f).slots).toEqual({ text: NO_READING });
    // A decrease that would take some of the reduction back waits for a reading.
    automatic(f, 2, 2, 6);
    takeOff(f, 2);
    forecast(f, 112, 45);
    f.world.slots = new Error("timed out");
    await sweep(f, start);
    expect(parts(f)).toEqual({ limit: 2, cut: 2 });
    expect(autoOf(f).change).toBeNull();
    expect(checkOf(f)).toMatchObject({ subscriptions: { text: `${OVER} The decrease waits for a reading of the Slots queue.` }, slots: { text: NO_READING } });
    takeOff(f, 0);
    automatic(f, 3);
    forecast(f, 112, 45);
    f.world.slots = new Error("timed out");
    await sweep(f, start);
    expect(parts(f)).toEqual({ limit: 2, cut: 0 });
    await f.dispatch();
  });

  it("returns the whole reduction in one write once Slots is turned off, and then lets the subscriptions step", async () => {
    const f = setup();
    automatic(f, 2, 1, 8);
    takeOff(f, 3);
    forecast(f, 112, 45);
    f.world.slots = slotsStatus(9);
    f.world.slotsEnabled = false;
    const start = Date.now();
    await sweep(f, start);
    expect(parts(f)).toEqual({ limit: 5, cut: 0 });
    expect(log(f)).toEqual([expect.objectContaining({ outcome: "limit_changed", cause: "limit 2 → 5; Slots is not installed or is turned off" })]);
    expect(checkOf(f)).toMatchObject({ subscriptions: { text: OVER }, slots: null });
    await sweep(f, start + 10 * MINUTE);
    expect(parts(f)).toEqual({ limit: 4, cut: 0 });
  });

  it("keeps the reduction when the return is refused, and says why", async () => {
    const f = setup();
    automatic(f, 2, 1, 8);
    takeOff(f, 1);
    forecast(f, 95, 22);
    f.world.capability = "absent";
    const start = Date.now();
    await queueSweep(f, start, 2);
    expect(parts(f)).toEqual({ limit: 2, cut: 1 });
    expect(checkOf(f).slots!.text).toMatch(new RegExp(`^${QUEUE("2.0")}The reduction could not come off: Spawn Gate .*here\\. The next check tries again\\.$`));
  });
});

describe("what the check says", () => {
  it.each([
    ["at the upper bound", 5, 50, 10, `${ROOM} They are at your upper bound.`],
    ["at the lower bound", 1, 112, 45, `${OVER} They are at your lower bound.`],
    ["between the thresholds", 3, 95, 22, "The forecast is 95%, between 90% and 100%, so the subscriptions ask for no step. This project used 22.0% of the spend in the last 7 days, usually 22.0%."],
    ["over the pace within the usual share", 3, 112, 10, "At this pace the subscriptions run out before their reset (forecast 112%), but this project is within its usual share of the spend (10%, usually 22%)."],
    ["with room over the usual share", 3, 50, 45, "The subscriptions have room (forecast 50%), but this project is above its usual share of the spend (45%, usually 22%)."],
  ])("about the subscriptions %s", async (_name, limit, percent, share, text) => {
    const f = setup();
    automatic(f, limit, 1, 5);
    forecast(f, percent, share);
    await sweep(f);
    expect(checkOf(f)).toMatchObject({ subscriptions: { text }, slots: null });
    expect(checkOf(f).subscriptions.until).toBeUndefined();
    expect(limitOf(f)).toBe(limit);
  });

  it("names a refused raise", async () => {
    const f = setup();
    await full(f);
    forecast(f, 50, 10);
    f.world.capability = "absent";
    await sweep(f);
    expect(checkOf(f).subscriptions.text).toContain(`${ROOM} The raise was refused: Spawn Gate`);
    await f.dispatch();
  });

  const write = (f: AutoFixture, key: string, value: unknown) => f.call("updateActiveCardAuto", { projectId: f.tracker.id, key, value });
  const view = async (f: AutoFixture) => await f.call("getActiveCardLimit", { projectId: f.tracker.id }) as { limit: number; auto: { slotsCut: number; check: { slots: { text: string } | null } | null } };

  it("is dropped by every settings write, and Manual forgets the reduction", async () => {
    const f = setup();
    automatic(f, 4, 2, 6);
    await queueSweep(f, Date.now(), 7);
    expect((await view(f)).auto).toMatchObject({ slotsCut: 1, check: { slots: { text: expect.stringContaining("From 7") } } });
    // A bounds change keeps the limit at what the subscriptions allow minus the reduction.
    await write(f, "activeCardLimitMax", 8);
    expect(await view(f)).toMatchObject({ limit: 3, auto: { slotsCut: 1, check: null } });
    await write(f, "activeCardLimitMax", 3);
    expect(parts(f)).toEqual({ limit: 2, cut: 1 });
    await write(f, "activeCardLimitAuto", "off");
    expect(parts(f)).toEqual({ limit: 2, cut: 0 });
    await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 8, expectedRevision: getLimit(f.db, f.tracker.id).revision });
    await write(f, "activeCardLimitMax", 9);
    await write(f, "activeCardLimitAuto", "on");
    expect(await view(f)).toMatchObject({ limit: 8, auto: { slotsCut: 0, check: null } });
  });

  it("is not shown for a limit written after it, and is read together with the limit", async () => {
    const f = setup();
    automatic(f, 4, 2, 6);
    const start = Date.now();
    await queueSweep(f, start, 2);
    expect((await view(f)).auto.check).not.toBeNull();
    f.limit(5);
    expect((await view(f)).auto.check).toBeNull();
    // A check that lands while the view waits for Spawn Gate's answer: the limit, the reduction and the text are all its.
    f.world.method = "script";
    f.world.capability = "present";
    let swept = false;
    f.world.configFail = false;
    const lists = f.harness.sdk;
    lists.stub("plugins.list", async () => {
      if (!swept) { swept = true; await queueSweep(f, start + HOUR, 7); }
      return { plugins: [{ id: "spawn-gate", enabled: true }, { id: "slots", enabled: true }] };
    });
    const seen = await view(f);
    expect(swept).toBe(true);
    expect(seen).toMatchObject({ limit: 4, auto: { slotsCut: 1, check: { slots: { text: expect.stringContaining("From 7") } } } });
  });
});
