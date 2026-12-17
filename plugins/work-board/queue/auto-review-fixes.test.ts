import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectAdmission } from "../active-limit/admission";
import { computeOccupancy } from "../active-limit/occupancy";
import { fixtures } from "../schedule/fixture";
import { LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto } from "./auto-fixture";
import { unsettledQueueDelivery } from "./queue-starts";

beforeEach(() => resetAuto());
afterEach(async () => { vi.restoreAllMocks(); restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const startThread = (f: ReturnType<typeof autoFixture>, task: { id: string }) => f.call("startNow", { taskId: task.id, launch: { kind: "thread" }, actor: MANAGER });

describe("an acknowledged dispatch keeps its receipt when the local write fails", () => {
  it("retains the acknowledgment and the hold after a post-ack failure, refuses --resolve not-sent and any new send, and recovers by confirming it", async () => {
    const f = autoFixture();
    f.limit(null);
    f.threads.sendMode = "queue";
    f.store.tasks.updateProject(f.tracker.id, { planning: "off" });
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    const real = f.store.tasks.upsertTaskThread;
    const failing = vi.spyOn(f.store.tasks, "upsertTaskThread").mockImplementation(() => { throw new Error("disk full"); });
    await expect(startThread(f, a)).rejects.toThrow(/unknown outcome/);
    failing.mockRestore();
    expect(f.store.tasks.upsertTaskThread).toBe(real);
    const row = f.db.prepare<[], { state: string; hold: string; acked_at: string | null; queued_message_id: string | null }>("SELECT state, hold, acked_at, queued_message_id FROM queue_starts").get()!;
    expect(row).toMatchObject({ state: "unknown", hold: "open" });
    expect(row.acked_at).not.toBeNull();
    expect(row.queued_message_id).toBe(f.threads.rows[0]!.id);
    // The operator cannot call an acknowledged dispatch not sent, and no second send is possible.
    await expect(f.call("resolveQueueStart", { taskId: a.id, outcome: "not-sent", actor: "owner" })).rejects.toThrow(/acknowledged by the host/);
    await expect(startThread(f, a)).rejects.toThrow(/unknown outcome/);
    expect(f.threads.rows).toHaveLength(1);
    expect(f.db.prepare<[], { hold: string }>("SELECT hold FROM queue_starts").get()).toEqual({ hold: "open" });
    // Confirming it as sent finishes the same dispatch without resending.
    expect((await f.call("resolveQueueStart", { taskId: a.id, outcome: "sent", actor: "owner" })).queueStart.state).toBe("sent");
    expect(f.threads.rows).toHaveLength(1);
  });
});

describe("the delivery sweep visits every hold in turn", () => {
  it("reaches a terminal 51st hold behind fifty older deliveries that are unreadable or still in progress", async () => {
    const f = autoFixture();
    f.limit(null);
    const cards = Array.from({ length: 51 }, (_, index) => f.card(`C${index}`, "todo"));
    const at = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
    cards.forEach((card, index) => {
      const thread = `thr_hold_${index}`;
      f.hosts.set(thread, { parent: null, ...(index < 25 ? { fail: true } : {}) });
      f.db.prepare("INSERT INTO queue_starts(id,task_id,project_id,stay,thread_id,state,marker,actor,attempted_at,created_at,updated_at,origin,hold) VALUES (?,?,?,?,?,'sent',?,'owner',?,?,?,NULL,'open')")
        .run(`qs${index}`, card.id, f.tracker.id, `stay${index}`, thread, `<!-- work-board-queue-start:qs${index} -->`, at(index), at(index), at(index));
    });
    // The newest hold's exact turn is complete: its request carries the marker, was accepted into a turn, and that turn completed.
    const last = "thr_hold_50";
    f.threads.requests.push({ threadId: last, seq: 1, requestId: "req_last", text: "work <!-- work-board-queue-start:qs50 -->", at: Date.now() });
    f.threads.accepted.push({ threadId: last, seq: 2, clientRequestId: "req_last", at: Date.now(), turnId: "turn_last" });
    f.threads.hostEvents.push({ threadId: last, seq: 3, type: "turn/completed", data: {}, turnId: "turn_last" });
    const open = () => f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM queue_starts WHERE hold='open'").get()!.n;
    const { sweepQueueStarts } = await import("./executor-start");
    await sweepQueueStarts(f.bb, f.store);
    // The first pass looked at the oldest fifty; the 51st was not among them.
    expect(open()).toBe(51);
    await sweepQueueStarts(f.bb, f.store);
    // The second pass visits the one not yet checked, and its terminal hold is closed.
    expect(f.db.prepare<[], { hold: string }>("SELECT hold FROM queue_starts WHERE id='qs50'").get()).toEqual({ hold: "closed" });
    expect(open()).toBe(50);
  });
});

describe("skip evidence is revalidated at the claim boundary", () => {
  it("rescans when a higher-ranked card became eligible without any queue change, so the last slot goes in rank order", async () => {
    const f = autoFixture();
    f.limit(1);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, applied) VALUES ('p1', ?, 'manual', 'manual', 'owner', 'owner pause', ?, 1)").run(a.id, new Date().toISOString());
    f.auto(true);
    // B's own readiness read is held; the owner clears A's pause meanwhile, with the queue rows untouched.
    const held = f.holdNextRead(LEAD_B);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    f.db.prepare("DELETE FROM task_pauses WHERE id='p1'").run();
    held.release();
    await running;
    // A is first in rank and now eligible: it takes the one slot, B never does.
    expect(f.starts().map((row) => row.task_id)).toEqual([a.id]);
    expect(f.sentTo(LEAD_A)).toBe(1);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });

  it("stops the pass while an earlier candidate's eligibility cannot be read, and starts it first once it can", async () => {
    const f = autoFixture();
    f.limit(null);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.auto(true);
    // The first candidate's session cannot be read (a transient failure, not a definite absence).
    f.hosts.set(LEAD_A, { parent: null, fail: true });
    await f.dispatch();
    expect(f.starts()).toEqual([]);
    expect(f.sentTo(LEAD_B)).toBe(0);
    // A definite absence is a block of that candidate only: the next card starts.
    f.hosts.set(LEAD_A, { parent: null, missing: true });
    await f.dispatch();
    expect(f.sentTo(LEAD_B)).toBe(1);
  });
});

describe("ordinary delegation of a card whose queue delivery is unsettled", () => {
  it.each([["Off", null], ["on", 3]] as const)("is refused for an existing session and a preset with the limit %s, and only the exact queue attempt may send", async (_name, limit) => {
    const f = autoFixture();
    f.limit(limit);
    f.threads.sendMode = "queue";
    f.store.tasks.updateProject(f.tracker.id, { planning: "off" });
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    expect((await startThread(f, a)).queueStart.state).toBe("sent");
    expect(f.threads.rows).toHaveLength(1);
    // The queue attempt sent through the same delegation entry: it was not refused by its own hold. Everything else is.
    await expect(f.call("delegateToThread", { taskId: a.id, threadId: LEAD_B })).rejects.toThrow(/was sent; its exact input is not yet confirmed finished/);
    await expect(f.call("delegate", { taskId: a.id, presetId: f.preset.id })).rejects.toThrow(/was sent; its exact input is not yet confirmed finished/);
    expect(f.threads.rows).toHaveLength(1);
    expect(f.world.spawned).toHaveLength(0);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });
});

describe("a delayed archived snapshot never releases a restored recipient's hold", () => {
  it("keeps the hold open when the archived read is overtaken by a restore, and releases it once a read under the current revision is terminal", async () => {
    const { advanceLifecycleRevision } = await import("../activity/lifecycle-revision");
    const f = autoFixture();
    f.limit(null);
    f.store.tasks.updateProject(f.tracker.id, { planning: "off" });
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    expect(f.starts().map((row) => row.hold)).toEqual(["open"]);
    // The host answers "archived", but that read is slow: the recipient is restored (and the lifecycle event arrives) before it returns.
    f.hosts.set(LEAD_A, { parent: null, archived: true });
    const held = f.holdNextRead(LEAD_A);
    const resolving = f.call("resolveQueueStart", { taskId: a.id, outcome: "sent", actor: "owner" });
    resolving.catch(() => undefined);
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    f.hosts.set(LEAD_A, { parent: null });
    advanceLifecycleRevision(f.bb, LEAD_A);
    held.release();
    await expect(resolving).rejects.toThrow(/not confirmed finished/);
    expect(f.starts().map((row) => row.hold)).toEqual(["open"]);
    expect(unsettledQueueDelivery(f.db, a.id)).toBeDefined();
    // A fresh read under the current revision: the recipient is live and its turn is not finished, so the hold stays; archived again, it is released.
    await expect(f.call("resolveQueueStart", { taskId: a.id, outcome: "sent", actor: "owner" })).rejects.toThrow(/not confirmed finished/);
    f.hosts.set(LEAD_A, { parent: null, archived: true });
    await f.call("resolveQueueStart", { taskId: a.id, outcome: "sent", actor: "owner" });
    expect(f.starts().map((row) => row.hold)).toEqual(["closed"]);
  });
});

describe("the claim uses current host evidence, in rank order", () => {
  it("does not start a card whose own start eligibility changed after its lead was read", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.auto(true);
    // Between the eligibility read and the claim the card gained a live session of its own.
    const held = f.holdNextRead(LEAD_A);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    f.hosts.set("thr_worker", { parent: null });
    f.store.tasks.upsertTaskThread({ taskId: a.id, threadId: "thr_worker", presetName: "Existing thread", title: "w", liveStatus: "working", linkOrigin: "manual" });
    held.release();
    await running;
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.starts()).toEqual([]);
  });
});

describe("a higher-ranked card that becomes eligible during the send's own preparation", () => {
  /** A's lead is archived (a definite "no") when the pass judges it; B's lead is live and B is first in its own lane. */
  const setup = async () => {
    const f = autoFixture();
    f.limit(1);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.hosts.set(LEAD_A, { parent: null, archived: true });
    f.auto(true);
    return { f, a, b };
  };

  it("does not let the lower card take the last slot when the higher card's lead comes back during the lower card's second session read", async () => {
    const { f, a, b } = await setup();
    // B's lead is read once to judge B and once more by the send itself, which prepares the claim: the second read is held.
    const held = f.holdNextRead(LEAD_B, 1);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    f.hosts.set(LEAD_A, { parent: null });
    held.release();
    await running;
    expect(f.starts().map((row) => row.task_id)).toEqual([a.id]);
    expect(f.sentTo(LEAD_A)).toBe(1);
    expect(f.sentTo(LEAD_B)).toBe(0);
    expect(f.status(b)).toBe("todo");
  });

  it("carries the lifecycle validity of the higher card's host read into the claim: a restore that overtakes a late archived answer discards the selection", async () => {
    const { advanceLifecycleRevision } = await import("../activity/lifecycle-revision");
    const { f, a, b } = await setup();
    // The send's own re-read of A's lead is slow and still answers "archived"; the lead is restored (its lifecycle event arrives) before that answer is used.
    const held = f.holdNextRead(LEAD_A, 1);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    f.hosts.set(LEAD_A, { parent: null });
    advanceLifecycleRevision(f.bb, LEAD_A);
    held.release();
    await running;
    expect(f.starts().map((row) => row.task_id)).toEqual([a.id]);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });

  it("stops the pass, instead of sending the lower card, when the higher card cannot be read during the send's preparation", async () => {
    const { f, a, b } = await setup();
    const held = f.holdNextRead(LEAD_B, 1);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    f.hosts.set(LEAD_A, { parent: null, fail: true });
    held.release();
    await running;
    expect(f.starts()).toEqual([]);
    expect(f.sentTo(LEAD_B)).toBe(0);
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.status(a)).toBe("todo");
    expect(f.status(b)).toBe("todo");
  });
});

describe("one holder per task across queue delivery and a Gate reservation", () => {
  it("counts a closed or archived card once with a real reservation beside its held delivery, so a cap of two keeps one slot free", async () => {
    const f = autoFixture();
    f.limit(2);
    f.world.capability = "present";
    f.store.tasks.updateProject(f.tracker.id, { planning: "off" });
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    expect(await f.reserve(a.id)).toMatchObject({ status: "reserved" });
    const now = new Date().toISOString();
    f.db.prepare("INSERT INTO queue_starts(id,task_id,project_id,stay,thread_id,state,marker,actor,attempted_at,created_at,updated_at,hold) VALUES ('q1',?,?,'s',?,'sent','m','owner',?,?,?,'open')").run(a.id, f.tracker.id, LEAD_A, now, now, now);
    const holders = () => computeOccupancy(f.db, f.tracker.id).holders.filter((holder) => holder.taskId === a.id);
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Owner" } });
    expect(holders()).toHaveLength(1);
    f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(now, a.id);
    expect(holders()).toHaveLength(1);
    expect(holders()[0]!.reasons.sort()).toEqual(["delivery", "reservation"]);
    expect(computeOccupancy(f.db, f.tracker.id).count).toBe(1);
    expect(inspectAdmission(f.db, b.id).kind).toBe("admitted");
  });
});
