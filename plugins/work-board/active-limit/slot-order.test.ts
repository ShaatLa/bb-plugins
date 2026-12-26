import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { startTurn } from "../attention/fixtures";
import { returnQueue } from "../pause/returners";
import { startManualPause } from "../pause/store";
import { BB_PROJECT, LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto, type AutoFixture } from "../queue/auto-fixture";
import { resetReminderMemory } from "../queue/idle-reminder";
import { executorQueueWaiting, startQueueCards, startQueueWaiting, sweepStartQueues } from "../queue/start-queue";
import { fixtures } from "../schedule/fixture";
import { makeMessageDispatchHookContext } from "@get-bb/plugin-sdk/testing";
import { startCap } from "./started";
import { computeOccupancy } from "./occupancy";
import { listAudit } from "./store";

const MINUTE = 60_000, HOLDER = "thr_holder", LEAD_C = "thr_lead_c", LEAD_D = "thr_lead_d";

beforeEach(() => { resetAuto(); resetReminderMemory(); });
afterEach(async () => {
  vi.useRealTimers();
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

type F = AutoFixture;
type Card = ReturnType<F["card"]>;
const active = (f: F, title: string, thread: string, status = "in_progress") => { f.hosts.set(thread, { parent: null }); return f.active(title, thread, status); };
const urgent = (f: F, task: { id: string }) => { f.store.tasks.updateTask(task.id, { priority: "urgent" }); };
const pause = (f: F, taskId: string) => startManualPause(f.db, taskId, "waits for a release", 120 * MINUTE, MANAGER);
const isPaused = (f: F, taskId: string) => f.db.prepare("SELECT 1 FROM task_pauses WHERE task_id=?").get(taskId) !== undefined;
/** The records of a card on its last step: an approving review and a deployment after it. */
function release(f: F, task: { id: string }) {
  const record = (evidence: Parameters<F["store"]["tasks"]["createComment"]>[0]["evidence"]) => f.store.tasks.createComment({ taskId: task.id, kind: "agent", authorName: "Agent", body: "Record", evidence });
  record({ kind: "review", head: "a".repeat(40), verdict: "approve", thread: "thr_reviewer" });
  record({ kind: "deploy", merge: "b".repeat(40), run: "release 1", env: "production" });
}
const done = (f: F, taskId: string) => { f.store.tasks.updateTask(taskId, { status: "done" }); };
/** Asks to resume, a minute after the last request: the order of requests is the order the cards became ready. */
async function ready(f: F, task: { id: string }) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + MINUTE);
  await f.call("resumeTask", { taskId: task.id, actor: "owner" });
}
const line = (f: F) => returnQueue(f.db, f.tracker.id).waiting.map((card) => card.key);
const keys = (cards: Card[], f: F) => cards.map((card) => f.store.tasks.getTask(card.id)!.key);
const audit = (f: F) => listAudit(f.db, f.tracker.id, 100).reverse();
const acquired = (f: F, key: string) => audit(f).filter((row) => row.taskKey === key && (row.outcome === "admitted" || row.outcome === "resumed"));

/** Limit 1, one holder, and three paused cards that asked to come back in this order: started, last step, urgent. An urgent and a new card are queued. */
async function mixed() {
  const f = autoFixture();
  const holder = active(f, "Holder", HOLDER);
  const started = active(f, "Started", LEAD_A), lastStep = active(f, "Released", LEAD_C), rush = active(f, "Rush", LEAD_D);
  release(f, lastStep);
  urgent(f, rush);
  for (const card of [started, lastStep, rush]) pause(f, card.id);
  f.limit(1);
  for (const card of [started, lastStep, rush]) await ready(f, card);
  const queuedRush = f.card("Queued rush", "todo"), fresh = f.card("Fresh", "todo");
  urgent(f, queuedRush);
  await f.addLead(fresh, LEAD_B);
  f.hosts.set("thr_lead_e", { parent: null });
  await f.addLead(queuedRush, "thr_lead_e");
  f.auto(true);
  return { f, holder, started, lastStep, rush, queuedRush, fresh };
}

describe("the order of a freed slot", () => {
  it("gives it to urgent, then last step, then started, then new, whoever was ready first", async () => {
    const { f, holder, started, lastStep, rush, queuedRush, fresh } = await mixed();
    expect(line(f)).toEqual(keys([rush, queuedRush, lastStep, started], f));
    done(f, holder.id);
    await f.dispatch();
    expect(isPaused(f, rush.id)).toBe(false);
    expect([isPaused(f, started.id), isPaused(f, lastStep.id)]).toEqual([true, true]);
    expect(f.queued().map((row) => row.task_id)).toContain(fresh.id);
    expect(acquired(f, keys([rush], f)[0]!).map((row) => row.cause)).toEqual([expect.stringMatching(/^Urgent: /)]);
  });

  it("starts each grant's audit cause with the rule that gave the slot", async () => {
    const { f, holder, started, lastStep, rush, queuedRush, fresh } = await mixed();
    done(f, holder.id);
    for (const card of [rush, queuedRush, lastStep, started]) {
      await f.dispatch();
      done(f, card.id);
    }
    // The finished cards' sends still hold their slot: make room for the new card.
    f.limit(5);
    await f.dispatch();
    const rule = (card: Card) => acquired(f, keys([card], f)[0]!).map((row) => row.cause.split(":")[0]);
    expect([rush, queuedRush, lastStep, started, fresh].map(rule)).toEqual([["Urgent"], ["Urgent"], ["Last step"], ["Started"], ["New"]]);
  });

  it("starts an urgent queued card ahead of a card that was ready to return earlier", async () => {
    const f = autoFixture();
    const holder = active(f, "Holder", HOLDER), back = active(f, "Back", LEAD_A);
    pause(f, back.id);
    f.limit(1);
    await ready(f, back);
    const rush = f.card("Rush", "todo");
    urgent(f, rush);
    await f.addLead(rush, LEAD_B);
    f.auto(true);
    done(f, holder.id);
    await f.dispatch();
    expect(f.sentTo(LEAD_B)).toBe(1);
    expect(isPaused(f, back.id)).toBe(true);
    expect(acquired(f, keys([rush], f)[0]!).map((row) => row.cause)).toEqual([expect.stringMatching(/^Urgent: /)]);
  });

  it("gives the only slot to an urgent card when another card's date pause has run out", async () => {
    const f = autoFixture();
    const holder = active(f, "Holder", HOLDER), dated = active(f, "Dated", LEAD_A);
    pause(f, dated.id);
    f.limit(1);
    const rush = f.card("Rush", "todo");
    urgent(f, rush);
    await f.addLead(rush, LEAD_B);
    f.auto(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 180 * MINUTE);
    done(f, holder.id);
    await f.dispatch();
    expect(f.sentTo(LEAD_B)).toBe(1);
    expect(isPaused(f, dated.id)).toBe(true);
  });

  it("claims and admits an urgent card with no lead beside an expired date pause", async () => {
    const f = autoFixture();
    f.world.capability = "present";
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    const holder = active(f, "Holder", HOLDER), dated = active(f, "Dated", LEAD_A);
    pause(f, dated.id);
    f.limit(1);
    const rush = f.card("Rush", "todo");
    urgent(f, rush);
    let answer: unknown;
    f.world.startV2 = async (input) => {
      answer = await f.reserve(rush.id, { role: "lead", parentThreadId: input.parentThreadId, workBoardLaunchId: input.workBoardLaunchId });
      return { outcome: "refused", reasonCode: "scope_mismatch", retryable: true, message: "stop here" };
    };
    await f.addLeadless(rush);
    f.auto(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 180 * MINUTE);
    done(f, holder.id);
    await f.dispatch();
    expect(answer).toMatchObject({ status: "reserved" });
    expect(isPaused(f, dated.id)).toBe(true);
  });

  it("resumes the waiting card in the same dispatch when an urgent launch is refused before it reserves", async () => {
    const f = autoFixture();
    f.world.capability = "present";
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    const holder = active(f, "Holder", HOLDER), back = active(f, "Back", LEAD_A);
    pause(f, back.id);
    f.limit(1);
    await ready(f, back);
    const rush = f.card("Rush", "todo");
    urgent(f, rush);
    await f.addLeadless(rush);
    f.world.startV2 = async () => ({ outcome: "refused", reasonCode: "scope_mismatch", retryable: true, message: "stop here" });
    f.auto(true);
    done(f, holder.id);
    await f.dispatch();
    expect(isPaused(f, back.id)).toBe(false);
  });

  it("puts an urgent card with no lead in line", async () => {
    const f = autoFixture();
    f.world.capability = "present";
    const back = active(f, "Back", LEAD_A);
    active(f, "Holder", HOLDER);
    pause(f, back.id);
    f.limit(1);
    await ready(f, back);
    const plain = f.card("Plain", "todo"), rush = f.card("Rush", "todo");
    urgent(f, rush);
    await f.addLeadless(plain);
    await f.addLeadless(rush);
    f.auto(true);
    expect(line(f)).toEqual(keys([rush, back], f));
    expect(startQueueCards(f.db, f.tracker.id).map((card) => card.key)).toEqual(keys([rush, plain], f));
  });

  it("gives no second slot to an urgent queued card that holds one", async () => {
    const f = autoFixture();
    const planning = active(f, "Planning", LEAD_B, "todo");
    urgent(f, planning);
    await f.addLead(planning, LEAD_B);
    f.auto(true);
    f.limit(2);
    expect(computeOccupancy(f.db, f.tracker.id).holders.map((holder) => holder.taskId)).toContain(planning.id);
    expect(line(f)).toEqual([]);
  });

  it("does not keep returns waiting for an urgent card that cannot start", async () => {
    const f = autoFixture();
    const holder = active(f, "Holder", HOLDER), back = active(f, "Back", LEAD_A);
    pause(f, back.id);
    f.limit(1);
    await ready(f, back);
    const rush = f.card("Rush", "todo");
    urgent(f, rush);
    await f.addLead(rush, LEAD_B);
    f.hosts.set(LEAD_B, { missing: true });
    f.auto(true);
    done(f, holder.id);
    await f.dispatch();
    await vi.waitFor(() => expect(isPaused(f, back.id)).toBe(false));
    // It keeps its stored rank.
    expect(f.queued().map((row) => row.task_id)).toEqual([rush.id]);
  });

  it("holds a lead's message behind an urgent card, and lets an urgent lead's message pass", async () => {
    const f = autoFixture();
    registerDispatchGate(f.bb, f.store);
    const holder = active(f, "Holder", HOLDER), plain = active(f, "Plain", LEAD_A), rush = active(f, "Rush", LEAD_C);
    pause(f, plain.id);
    pause(f, rush.id);
    f.limit(1);
    const queuedRush = f.card("Queued rush", "todo");
    urgent(f, queuedRush);
    await f.addLead(queuedRush, LEAD_B);
    f.auto(true);
    done(f, holder.id);
    const hook = f.harness.registrations.hooks["message.dispatch"]!;
    const context = (thread: string, rowId: string) => makeMessageDispatchHookContext({ thread: { id: thread }, attempt: "start-turn", queuedMessages: [{ id: rowId, content: [{ type: "text", text: "continue", mentions: [] }], originPluginId: null, senderThreadId: MANAGER, initiator: "agent" }] as never });
    const send = (thread: string, rowId: string) => hook(context(thread, rowId) as never) as Promise<{ action: string }>;
    const plainRow = f.threads.addRow(LEAD_A, "continue", "other-plugin"), rushRow = f.threads.addRow(LEAD_C, "continue", "other-plugin");
    expect(await send(LEAD_A, plainRow.id)).toMatchObject({ action: "wait" });
    expect(isPaused(f, plain.id)).toBe(true);
    // Without the urgent queued card, an urgent lead's message passes the earlier non-urgent claim.
    await f.call("queueRemove", { taskId: queuedRush.id, actor: "owner" });
    urgent(f, rush);
    expect(await send(LEAD_C, rushRow.id)).toEqual({ action: "proceed" });
    await startTurn(f, context(LEAD_C, rushRow.id));
    expect(isPaused(f, rush.id)).toBe(false);
    expect(isPaused(f, plain.id)).toBe(true);
  });
});

/** Limit 1 (cap 2): a card waiting for another card and one paused until a date, neither holding a slot. `full`: both count. */
function atCap(full = true) {
  const f = autoFixture();
  const waiting = active(f, "Waits for a card", LEAD_C), dated = active(f, "Waits for a date", LEAD_D);
  const release = f.card("Release", "todo");
  f.db.prepare("UPDATE tasks SET status='backlog' WHERE id=?").run(release.id);
  for (const card of full ? [waiting, dated] : [waiting]) f.db.prepare("UPDATE task_pauses SET wait_task_id=? WHERE task_id=?").run((pause(f, card.id), release.id), card.id);
  if (!full) pause(f, dated.id);
  f.limit(1);
  return { f, waiting, dated };
}
const capOf = (f: F) => startCap(f.db, f.tracker.id, computeOccupancy(f.db, f.tracker.id).holders);

describe("the rule a holder shows", () => {
  it("survives a child attached to the slot before the next look", async () => {
    const f = autoFixture();
    f.limit(2);
    const fresh = f.card("Fresh", "todo");
    const look = async () => (await f.call("getActiveCardLimit", { projectId: f.tracker.id })).holders.find((holder: { taskId: string }) => holder.taskId === fresh.id);
    await look();
    const launch = async (role: string, attemptId: string, thread: string) => {
      const receipt = await f.reserve(fresh.id, { attemptId, role });
      f.hosts.set(thread, { project: BB_PROJECT, parent: MANAGER });
      expect(await f.gateCall("activeCards.settle.v1", { attemptId, reservationId: receipt.reservationId, outcome: "child_confirmed", threadId: thread })).toMatchObject({ status: "attached" });
      return receipt;
    };
    expect(await launch("lead", "att_lead", "thr_new_lead")).toMatchObject({ slot: "new" });
    expect(await launch("executor", "att_child", "thr_child")).toMatchObject({ slot: "existing" });
    expect((await look()).origin.cause).toMatch(/^New: /);
  });

  it("is the grant's own after a cap hold and the reminder that followed it", async () => {
    const { f, waiting } = atCap();
    const fresh = f.card("Fresh", "todo");
    await f.addLeadless(fresh);
    const look = async () => (await f.call("getActiveCardLimit", { projectId: f.tracker.id })).holders.find((holder: { taskId: string }) => holder.taskId === fresh.id);
    await look();
    await sweepStartQueues(f.bb);
    done(f, waiting.id);
    await sweepStartQueues(f.bb);
    expect(audit(f).filter((row) => row.path === "start queue").map((row) => row.outcome)).toEqual(["held", "resumed"]);
    expect(await f.reserve(fresh.id, { bbProjectId: BB_PROJECT })).toMatchObject({ status: "reserved", slot: "new" });
    expect((await look()).origin.cause).toMatch(/^New: /);
  });
});

describe("the started-card cap", () => {
  it("counts cards in work and leaves out those that only wait for a date", () => {
    const { f, waiting, dated } = atCap(false);
    expect(capOf(f)).toMatchObject({ cap: 2, datePaused: 1 });
    expect([...capOf(f).started]).toEqual([waiting.id]);
    f.db.prepare("INSERT INTO task_pause_resume_requests(task_id,project_id,actor,requested_at) VALUES (?,?,'owner',?)").run(dated.id, f.tracker.id, new Date().toISOString());
    expect(capOf(f)).toMatchObject({ datePaused: 0 });
    expect(capOf(f).started.size).toBe(2);
  });

  it("starts no new card at the cap, names it on every capped row and in the audit, and exempts urgent", async () => {
    const { f } = atCap();
    const first = f.card("First", "todo"), second = f.card("Second", "todo");
    await f.addLead(first, LEAD_A);
    await f.addLead(second, LEAD_B);
    f.auto(true);
    await f.dispatch();
    expect(f.sentTo(LEAD_A) + f.sentTo(LEAD_B)).toBe(0);
    const waiting = await executorQueueWaiting(f.bb, f.tracker.id, f.store);
    for (const card of [first, second]) expect(waiting.get(card.id)).toMatchObject({ cap: true, detail: "project started-card cap: 2 of 2 started (2× limit; 0 on date pause not counted)" });
    expect(audit(f).filter((row) => row.outcome === "held" && row.path === "start queue").map((row) => row.cause)).toEqual([expect.stringContaining("started cap reached: 2 of 2 started")]);
    urgent(f, second);
    await f.dispatch();
    expect(f.sentTo(LEAD_B)).toBe(1);
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(acquired(f, keys([second], f)[0]!).map((row) => row.cause)).toEqual([expect.stringMatching(/^Urgent: .*exempt from started cap\)$/)]);
  });

  it("keeps the cap line on the board when the capped card's lead is busy", async () => {
    const f = autoFixture();
    const holder = active(f, "Holder", LEAD_A), waiting = active(f, "Waits for a card", LEAD_C);
    const release = f.card("Release", "todo");
    f.db.prepare("UPDATE tasks SET status='backlog' WHERE id=?").run(release.id);
    pause(f, waiting.id);
    f.db.prepare("UPDATE task_pauses SET wait_task_id=? WHERE task_id=?").run(release.id, waiting.id);
    f.limit(1);
    const fresh = f.card("Fresh", "todo");
    await f.addLead(fresh, LEAD_A);
    f.auto(true);
    expect(computeOccupancy(f.db, f.tracker.id).holders.map((entry) => entry.taskId)).toEqual([holder.id]);
    const { entries } = await f.call("projectQueueList", { projectId: f.tracker.id });
    expect(entries[0].waiting).toMatchObject({ cap: true, detail: expect.stringContaining("started-card cap: 2 of 2") });
  });

  it("names the cap on every start-queue card, and does not remind about a capped head", async () => {
    const { f } = atCap();
    const first = f.card("First", "todo"), second = f.card("Second", "todo");
    await f.addLeadless(first);
    await f.addLeadless(second);
    const waiting = await startQueueWaiting(f.bb, f.tracker.id, f.store);
    for (const card of [first, second]) expect(waiting.get(card.id)).toMatchObject({ reason: "project_limit", cap: true });
    await sweepStartQueues(f.bb);
    expect(f.db.prepare("SELECT 1 FROM task_start_reminders").all()).toEqual([]);
  });

  it("names the urgent card as the head in the queue and in the reminder", async () => {
    const f = autoFixture();
    const holder = active(f, "Holder", HOLDER);
    f.limit(1);
    const plain = f.card("Plain", "todo"), rush = f.card("Rush", "todo");
    await f.addLeadless(plain);
    await f.addLeadless(rush);
    urgent(f, rush);
    expect(startQueueCards(f.db, f.tracker.id)[0]!.taskId).toBe(rush.id);
    const next = async () => (await f.call("projectQueueList", { projectId: f.tracker.id })).entries.filter((entry: { next?: boolean }) => entry.next).map((entry: { key: string }) => entry.key);
    expect(await next()).toEqual(keys([rush], f));
    done(f, holder.id);
    await sweepStartQueues(f.bb);
    expect(f.db.prepare<[], { task_key: string }>("SELECT task_key FROM task_start_reminders").all().map((row) => row.task_key)).toEqual(keys([rush], f));
    const waiting = await startQueueWaiting(f.bb, f.tracker.id, f.store);
    expect(waiting.get(plain.id)?.reason).toBe("behind_head");
    expect(await next()).toEqual(keys([rush], f));
    f.auto(true);
    expect(await next()).toEqual(keys([rush], f));
  });

  it.each([[true, "auto_retry_wait"], [false, "auto_refused"]])("names the eligible head below a refused urgent card as next (retryable: %s)", async (retryable, reason) => {
    const f = autoFixture();
    f.world.capability = "present";
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    f.limit(5);
    const rush = f.card("Rush", "todo"), fresh = f.card("Fresh", "todo");
    urgent(f, rush);
    await f.addLeadless(rush);
    f.world.startV2 = async () => ({ outcome: "refused", reasonCode: "scope_mismatch", retryable, message: "stop here" });
    f.auto(true);
    await f.dispatch();
    active(f, "Holder", HOLDER);
    f.limit(1);
    await f.addLead(fresh, LEAD_A);
    const { entries } = await f.call("projectQueueList", { projectId: f.tracker.id });
    expect(entries.map((entry: { key: string; next?: boolean; waiting?: { reason: string } }) => [entry.key, entry.waiting?.reason, Boolean(entry.next)]))
      .toEqual([[keys([rush], f)[0], reason, false], [keys([fresh], f)[0], "project_limit", true]]);
  });

  it("holds the Spawn Gate admission of an automatic start that reached the cap, without an attempt", async () => {
    const f = autoFixture();
    f.world.capability = "present";
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    const waiting = active(f, "Waits for a card", LEAD_C), other = active(f, "Also waits", LEAD_D);
    const release = f.card("Release", "todo");
    f.db.prepare("UPDATE tasks SET status='backlog' WHERE id=?").run(release.id);
    for (const card of [waiting, other]) { pause(f, card.id); f.db.prepare("UPDATE task_pauses SET wait_task_id=? WHERE task_id=?").run(release.id, card.id); }
    f.limit(2);
    const fresh = f.card("Fresh", "todo");
    let answer: unknown;
    f.world.startV2 = async (input) => {
      f.limit(1);
      answer = await f.reserve(fresh.id, { bbProjectId: BB_PROJECT, role: "lead", parentThreadId: input.parentThreadId, workBoardLaunchId: input.workBoardLaunchId });
      return { outcome: "refused", reasonCode: "project_active_card_limit", retryable: true, message: "held" };
    };
    await f.addLeadless(fresh);
    f.auto(true);
    await f.dispatch();
    expect(answer).toMatchObject({ status: "held", reasonCode: "project_active_card_limit", retryable: true, message: expect.stringContaining("started-card cap") });
    expect(f.db.prepare("SELECT 1 FROM active_card_gate_attempts WHERE task_id=?").all(fresh.id)).toEqual([]);
    // A manual start is not capped.
    expect(await f.reserve(f.card("By hand", "todo").id, { bbProjectId: BB_PROJECT })).toMatchObject({ status: "reserved" });
  });
});
