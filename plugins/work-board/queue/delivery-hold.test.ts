import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectAdmission } from "../active-limit/admission";
import { computeOccupancy } from "../active-limit/occupancy";
import { fixtures } from "../schedule/fixture";
import { LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto, type AutoFixture } from "./auto-fixture";
import { unsettledQueueDelivery } from "./queue-starts";

beforeEach(() => resetAuto());
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const startThread = (f: AutoFixture, task: { id: string }, actor = MANAGER) => f.call("startNow", { taskId: task.id, launch: { kind: "thread" }, actor });
const resolve = (f: AutoFixture, task: { id: string }, outcome: "sent" | "not-sent" = "sent", actor = "owner") => f.call("resolveQueueStart", { taskId: task.id, outcome, actor });
const hold = (f: AutoFixture) => f.starts().map((row) => row.hold);
/** The host shows the exact input's turn completed: its request carries the send's marker, it was accepted into a turn, and that turn completed. */
const complete = (f: AutoFixture, thread: string) => {
  const request = f.threads.requests.filter((entry) => entry.threadId === thread && entry.text.includes("work-board-queue-start")).at(-1)!;
  const accepted = f.threads.accepted.find((entry) => entry.clientRequestId === request.requestId)!;
  f.threads.hostEvents.push({ threadId: thread, seq: accepted.seq + 1, type: "turn/completed", data: {}, turnId: accepted.turnId ?? `turn_${accepted.seq}` });
  return { request, accepted };
};

describe("the delivery hold of a send to a lead", () => {
  it("admits the recipient through Gate while preserving the delivery and attempt fences", async () => {
    const f = autoFixture();
    f.limit(1);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    const inspect = (parentThreadId?: string) => f.gateCall("activeCards.inspect.v1", { taskId: a.id, bbProjectId: "proj_example", ...(parentThreadId ? { parentThreadId } : {}) });
    expect(await inspect()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await inspect(LEAD_B)).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await f.reserve(a.id, { parentThreadId: LEAD_B, allowRecipientDelivery: true })).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await inspect(LEAD_A)).toMatchObject({ status: "ok", admission: "holds_slot" });
    expect(await f.reserve(a.id, { parentThreadId: LEAD_A })).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await f.reserve(a.id, { parentThreadId: LEAD_A, allowRecipientDelivery: true })).toMatchObject({ status: "reserved", slot: "existing" });
    expect(await f.reserve(a.id, { attemptId: "att_second", parentThreadId: LEAD_A, allowRecipientDelivery: true })).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(hold(f)).toEqual(["open"]);
  });

  it("keeps uncertain deliveries and changed recipients fenced", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    const inspect = () => f.gateCall("activeCards.inspect.v1", { taskId: a.id, bbProjectId: "proj_example", parentThreadId: LEAD_A });
    const reserve = () => f.reserve(a.id, { parentThreadId: LEAD_A, allowRecipientDelivery: true });
    for (const state of ["sending", "unknown"]) {
      f.db.prepare("UPDATE queue_starts SET state=? WHERE task_id=?").run(state, a.id);
      expect(await inspect()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
      expect(await reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    }
    f.db.prepare("UPDATE queue_starts SET state='sent', thread_id=? WHERE task_id=?").run(LEAD_B, a.id);
    expect(await inspect()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
  });

  it("rechecks the delivery after the parent host read", async () => {
    const f = autoFixture();
    f.limit(1);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    expect(await f.gateCall("activeCards.inspect.v1", { taskId: a.id, bbProjectId: "proj_example", parentThreadId: LEAD_A })).toMatchObject({ status: "ok" });
    const pause = f.holdNextRead(LEAD_A);
    const pending = f.reserve(a.id, { parentThreadId: LEAD_A, allowRecipientDelivery: true });
    await vi.waitFor(() => expect(pause.reached()).toBe(true));
    f.db.prepare("UPDATE queue_starts SET thread_id=? WHERE task_id=?").run(LEAD_B, a.id);
    pause.release();
    expect(await pending).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(hold(f)).toEqual(["open"]);
  });

  it("keeps another unresolved delivery ahead of the recipient exception", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    const at = new Date().toISOString();
    f.db.prepare(`INSERT INTO queue_starts(id,task_id,project_id,stay,thread_id,state,marker,actor,attempted_at,created_at,updated_at,hold)
      VALUES(?,?,?,?,?,'unknown',?,?,?,?,?,'open')`).run("other-delivery", a.id, f.tracker.id, "another-stay", LEAD_B, "marker", MANAGER, at, at, at);
    const inspect = () => f.gateCall("activeCards.inspect.v1", { taskId: a.id, bbProjectId: "proj_example", parentThreadId: LEAD_A });
    const reserve = () => f.reserve(a.id, { parentThreadId: LEAD_A, allowRecipientDelivery: true });
    expect(await inspect()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved", message: expect.stringContaining("unknown outcome") });
    expect(await reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved", message: expect.stringContaining("unknown") });
    f.db.prepare("UPDATE queue_starts SET state='sent' WHERE id=?").run("other-delivery");
    expect(await inspect()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
  });

  it("does not let a correlated Work Board launch borrow the recipient exception", async () => {
    for (const limit of [null, 1]) {
      const f = autoFixture();
      f.limit(limit);
      const a = f.card(`Correlated ${limit}`, "todo");
      await f.addLead(a, LEAD_A);
      await startThread(f, a);
      // Model a correlated start that was already claimed when the delivery appeared.
      // Its task, tracker and parent are valid; the launch id must not waive the delivery fence.
      const launchId = `launch_${limit}`;
      const at = new Date().toISOString();
      f.db.prepare(`INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,setter,state,launch_id,parent_thread_id,created_at,updated_at)
        VALUES(?,?,?,?,?,?,'launching',?,?,?,?)`).run(launchId, a.id, f.tracker.id, at, "spawn_gate", MANAGER, launchId, LEAD_A, at, at);
      expect(await f.reserve(a.id, { parentThreadId: LEAD_A, allowRecipientDelivery: true, workBoardLaunchId: launchId })).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved", message: expect.stringContaining("queue start") });
      expect(hold(f).at(-1)).toBe("open");
      f.db.prepare("UPDATE scheduled_starts SET state='refused' WHERE id=?").run(launchId);
      f.db.prepare("UPDATE queue_starts SET hold='closed' WHERE task_id=?").run(a.id);
    }
  });

  it("requires a live scoped parent and the delivery's original tracker", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    const inspect = () => f.gateCall("activeCards.inspect.v1", { taskId: a.id, bbProjectId: "proj_example", parentThreadId: LEAD_A });
    const reserve = () => f.reserve(a.id, { parentThreadId: LEAD_A, allowRecipientDelivery: true });
    for (const host of [{ archived: true }, { status: "stopping" }, { project: "proj_other" }, { missing: true }, { fail: true }]) {
      f.hosts.set(LEAD_A, host);
      expect(await inspect()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    }
    f.hosts.set(LEAD_A, { archived: true });
    expect(await reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    f.hosts.set(LEAD_A, { status: "stopping" });
    expect(await reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    f.hosts.set(LEAD_A, { parent: null });
    expect(await f.gateCall("activeCards.inspect.v1", { taskId: a.id, bbProjectId: "proj_other", parentThreadId: LEAD_A })).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    expect(await f.reserve(a.id, { parentThreadId: LEAD_A, allowRecipientDelivery: true, workBoardLaunchId: "other-launch" })).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });
    f.db.prepare("UPDATE queue_starts SET project_id=? WHERE task_id=?").run("01ARZ3NDEKTSV4RRFFQ69G5FAV", a.id);
    expect(await inspect()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
  });
  it("is open from the claim, and every launch, schedule and Spawn Gate read of the same card reports it, whatever became of the card's queue place", async () => {
    const f = autoFixture();
    f.limit(null);
    // A plan that is not approved leaves the card in Todo after the send, so the later refusals are the hold's own.
    f.store.tasks.updateProject(f.tracker.id, { planning: "required" });
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    expect((await startThread(f, a)).queueStart.state).toBe("sent");
    expect(hold(f)).toEqual(["open"]);
    expect(unsettledQueueDelivery(f.db, a.id)).toMatchObject({ state: "sent", hold: "open" });
    const refusal = /was sent; its exact input is not yet confirmed finished|was already started/;
    // Manual Start to a lead, in the same stay and in a new one for another lead, and a launch with no lead.
    await expect(startThread(f, a)).rejects.toThrow(refusal);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await f.addLead(a, LEAD_B);
    await expect(startThread(f, a)).rejects.toThrow(refusal);
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    // The lead's link is gone (a roleless reference or a detached session never releases the hold), and the card has no lead any more: the launch path is refused as well.
    f.db.prepare("DELETE FROM task_threads WHERE task_id=?").run(a.id);
    await f.addLeadless(a);
    await expect(f.call("startNow", { taskId: a.id, launch: f.gate, actor: "thr_setter" })).rejects.toThrow(refusal);
    expect(f.launches()).toHaveLength(0);
    // Scheduling is refused too, and a direct Spawn Gate inspect and reserve answer the same hold even when no limit is set.
    await expect(f.schedule("+10m", f.gate, MANAGER, a.id)).rejects.toThrow(refusal);
    expect(await f.gateCall("activeCards.inspect.v1", { taskId: a.id, bbProjectId: "proj_example" })).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    expect(await f.reserve(a.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_launch_unresolved" });
    // Moving the card out of the project's open cards (closing it) leaves the hold counted in the project it was started in.
    f.limit(3);
    f.store.tasks.updateProject(f.tracker.id, { planning: "off" });
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Owner" } });
    expect(computeOccupancy(f.db, f.tracker.id).holders.map((holder) => holder.taskId)).toContain(a.id);
  });

  it("is released only by the exact terminal evidence: not by another input, an unreadable history or the idle thread, and then once", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    // The send was accepted into a turn that has not completed.
    await expect(resolve(f, a)).rejects.toThrow(/not confirmed finished: the turn that took the input has not completed/);
    // Another input finishing proves nothing about this one.
    f.threads.dispatch("an unrelated message", LEAD_A);
    const other = f.threads.accepted.at(-1)!;
    f.threads.hostEvents.push({ threadId: LEAD_A, seq: other.seq + 1, type: "turn/completed", data: {}, turnId: `turn_${other.seq}` });
    await expect(resolve(f, a)).rejects.toThrow(/not confirmed finished/);
    // An incomplete read never releases it.
    f.threads.eventsFail = true;
    await expect(resolve(f, a)).rejects.toThrow(/could not be read/);
    f.threads.eventsFail = false;
    expect(hold(f)).toEqual(["open"]);
    // An accepted send cannot be called not sent.
    await expect(resolve(f, a, "not-sent")).rejects.toThrow(/was accepted|acknowledged by the host/);
    // A stranger cannot resolve it.
    await expect(resolve(f, a, "sent", "thr_stranger")).rejects.toThrow(/Only the one who started it/);
    complete(f, LEAD_A);
    expect((await resolve(f, a, "sent", MANAGER)).queueStart.state).toBe("sent");
    expect(hold(f)).toEqual(["closed"]);
    expect(f.sentTo(LEAD_A)).toBe(2); // the send and the unrelated message: nothing was resent
    expect(f.store.tasks.listTaskThreads(a.id)).toHaveLength(1);
    await expect(resolve(f, a)).rejects.toThrow(/no start to a session that is waiting/);
  });

  it("is released by the sweep with the same verifier, by a rejected request, and by an archived or deleted recipient", async () => {
    const f = autoFixture();
    f.limit(null);
    const [a, b, c] = [f.card("A", "todo"), f.card("B", "todo"), f.card("C", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.hosts.set("thr_lead_c", { parent: null });
    await f.addLead(c, "thr_lead_c");
    for (const card of [a, b, c]) await startThread(f, card);
    expect(hold(f)).toEqual(["open", "open", "open"]);
    await f.sweep();
    expect(hold(f)).toEqual(["open", "open", "open"]);
    complete(f, LEAD_A);
    const rejected = f.threads.requests.find((entry) => entry.threadId === LEAD_B)!;
    f.threads.hostEvents.push({ threadId: LEAD_B, seq: rejected.seq + 1, type: "client/turn/rejected", data: { requestId: rejected.requestId } });
    f.hosts.set("thr_lead_c", { archived: true, parent: null });
    await f.sweep();
    expect(hold(f)).toEqual(["closed", "closed", "closed"]);
  });

  it("keeps counting a held send in the project it was started in, so a freed slot is not given away early and the next card starts once it is released", async () => {
    const f = autoFixture();
    f.limit(1);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.auto(true);
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(1);
    // The card closes and leaves the lane, but its delivery still holds the one slot.
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Owner" } });
    await f.sweep(); await f.sweep();
    expect(f.sentTo(LEAD_B)).toBe(0);
    complete(f, LEAD_A);
    await f.sweep();
    expect(hold(f)).toEqual(["closed", "open"]);
    expect(f.sentTo(LEAD_B)).toBe(1);
    expect(f.starts().filter((row) => row.task_id === a.id)).toHaveLength(1);
  });

  it("keeps the last slot for an accepted queued input after its card closes, so a competing card is not admitted at a limit of one", async () => {
    const f = autoFixture();
    f.limit(1);
    f.threads.sendMode = "queue";
    f.store.tasks.updateProject(f.tracker.id, { planning: "off" });
    const [a, b] = [f.card("First", "todo"), f.card("Second", "todo")];
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    f.store.tasks.updateTask(a.id, { status: "done", statusLog: { by: "Owner" } });
    expect(inspectAdmission(f.db, b.id).kind).toBe("full");
  });

  it("closes the hold of a definitely unsent attempt at once, and a retry may send again", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 });
    await expect(startThread(f, a)).rejects.toThrow(/was not started/);
    expect(f.starts().map((row) => [row.state, row.hold])).toEqual([["failed", "closed"]]);
    f.threads.sendMode = "inline";
    expect((await startThread(f, a)).queueStart.state).toBe("sent");
  });
});

describe("the exact completion of a send in a busy thread", () => {
  const BUSY = 450;
  /** Other turns' events recorded after the send's: more than two pages of history newer than the exact input's. */
  const bury = (f: AutoFixture, thread: string, from: number) => {
    for (let index = 0; index < BUSY; index++) {
      const seq = from + index * 4;
      f.threads.requests.push({ threadId: thread, seq, requestId: `req_other_${index}`, text: `unrelated ${index}`, at: Date.now() });
      f.threads.accepted.push({ threadId: thread, seq: seq + 1, clientRequestId: `req_other_${index}`, at: Date.now(), turnId: `turn_other_${index}` });
      f.threads.hostEvents.push({ threadId: thread, seq: seq + 2, type: "turn/completed", data: {}, turnId: `turn_other_${index}` });
      f.threads.hostEvents.push({ threadId: thread, seq: seq + 3, type: "client/turn/rejected", data: { requestId: `req_rejected_${index}` } });
    }
  };

  it("clears the hold when the exact request, turn and completion are all older than the newest page, through the operator and the sweep", async () => {
    const f = autoFixture();
    f.limit(null);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    await startThread(f, a); await startThread(f, b);
    complete(f, LEAD_A); complete(f, LEAD_B);
    bury(f, LEAD_A, 1_000); bury(f, LEAD_B, 1_000);
    await expect(resolve(f, a)).resolves.toBeDefined();
    expect(f.starts().map((row) => row.hold)).toEqual(["closed", "open"]);
    await f.sweep();
    expect(f.starts().map((row) => row.hold)).toEqual(["closed", "closed"]);
    // Neither read was guessed from the newest page: more than one page of each type was read.
    expect(f.threads.listCalls).toBeGreaterThan(10);
  });

  it("clears it after a restart from the persisted request and turn, though the completion is far behind newer events and was not yet there when they were first bound", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    // The first look binds the request and the turn; nothing has completed.
    await f.sweep();
    expect(f.db.prepare<[], { request_id: string | null; turn_id: string | null }>("SELECT request_id, turn_id FROM queue_starts").get()).toMatchObject({ request_id: expect.any(String), turn_id: expect.any(String) });
    expect(hold(f)).toEqual(["open"]);
    // The turn completes, then the thread keeps producing events; a later check (after a restart) finds the persisted turn's completion behind them.
    complete(f, LEAD_A);
    bury(f, LEAD_A, 1_000);
    await f.sweep();
    expect(hold(f)).toEqual(["closed"]);
  });

  it("keeps the hold, and says why, when the history is longer than one check reads, and never calls an unread history finished", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await startThread(f, a);
    await f.sweep(); // binds the request and turn
    complete(f, LEAD_A);
    // 100 pages of 100 newer completions of other turns: the exact one is beyond what a single check reads.
    for (let index = 0; index < 100 * 100 + 5; index++) f.threads.hostEvents.push({ threadId: LEAD_A, seq: 100_000 + index, type: "turn/completed", data: {}, turnId: `turn_other_${index}` });
    await expect(resolve(f, a)).rejects.toThrow(/longer than one check reads/);
    expect(hold(f)).toEqual(["open"]);
  });
});
