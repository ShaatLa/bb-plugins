import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANAGER } from "../attention/fixtures";
import { createPlanStore } from "../plans/store";
import { executorHead, queueWaitingFor, startQueueCards, startQueueHead } from "../queue/start-queue";
import { receiptPolling } from "../steer";
import { fixture, fixtures, rpcError } from "./fixture";

const EXEC = "thr_exec";
const executorGate = { kind: "gate" as const, args: ["--card", "{key}", "--role", "executor"] };
const agent = { kind: "agent", threadId: "thr_author", name: "agent (thr_author)" } as const;
const owner = { kind: "person", threadId: null, name: "Owner" } as const;
beforeEach(() => { receiptPolling.tries = 1; receiptPolling.delayMs = 0; });
afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof fixture>;
/** A strict project that requires the owner's Approve; the card has an approved plan and a Recap, and no Approve yet. */
function gated(f: F, card = f.task) {
  f.store.tasks.updateProject(f.tracker.id, { planning: "required", strictPlanning: "on", requireRecapApproval: "on" });
  const plans = createPlanStore(f.db, f.store.tasks);
  const prepare = () => {
    plans.save({ taskId: card.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nDo it.\n", summary: "Plan", author: agent });
    f.store.tasks.updateTask(card.id, { status: "todo" });
    plans.setState(card.id, "approved", owner);
    plans.setRecap(card.id, "You get one table.", agent);
  };
  return { plans, prepare, approve: () => plans.acknowledgeRecap(card.id, 1, owner) };
}
const launches = (f: F) => f.world.starts.filter((call) => !call.dryRun);

describe("scheduled and immediate starts under the Overview gate", () => {
  it("keeps a due scheduled start waiting, without an attempt or a launch, and launches it once the owner approves", async () => {
    const f = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Date.now();
    await f.schedule("+10m", executorGate);
    const g = gated(f);
    g.prepare();
    vi.setSystemTime(base + 11 * 60_000);
    await f.sweep();
    await f.sweep();
    expect(launches(f)).toHaveLength(0);
    expect(f.start()).toMatchObject({ state: "scheduled", attemptedAt: null });
    expect((await f.info())!.policyError).toMatch(/presses Approve on Overview r1/);
    expect(f.events()).toEqual(["scheduled"]);
    g.approve();
    await f.sweep();
    expect(launches(f)).toHaveLength(1);
    expect(await f.info()).toMatchObject({ state: "launched", threadId: "thr_launched" });
  });

  it.each(["planner", "critic", "scout", "plan-review", "impl"])("holds a preset start and leaves a %s builder start alone", async (role) => {
    const f = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Date.now();
    f.world.method = "instruction";
    await f.schedule("+10m", f.viaPreset);
    gated(f).prepare();
    vi.setSystemTime(base + 11 * 60_000);
    await f.sweep();
    expect(f.world.spawned).toHaveLength(0);
    expect(await f.info()).toMatchObject({ state: "scheduled" });
    const other = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    await other.schedule("+10m", { kind: "gate", args: ["--card", "{key}", "--role", role] });
    gated(other);
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await other.sweep();
    expect(launches(other)).toHaveLength(1);
  });

  it("treats Spawn Gate's own recap refusal as waiting, not as a refused start", async () => {
    const f = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Date.now();
    await f.schedule("+10m");
    f.world.start = async (input) => {
      if (input.dryRun) return { dryRun: true };
      throw rpcError("handler_error", 'Builder refused: {"reasonCode":"recap_approval_required"} Overview r1 must be approved');
    };
    vi.setSystemTime(base + 11 * 60_000);
    await f.sweep();
    expect((await f.info())!.state).toBe("scheduled");
    expect(f.to("thr_setter")).toEqual([]); // the held start tells nobody
  });

  it("refuses an immediate start before anything is claimed, and starts after the Approve", async () => {
    const f = fixture();
    const g = gated(f);
    g.prepare();
    await expect(f.call("startNow", { taskId: f.task.id, launch: executorGate, actor: "thr_setter" })).rejects.toThrow(/presses Approve on Overview r1/);
    expect(f.start()).toBeUndefined();
    expect(launches(f)).toHaveLength(0);
    g.approve();
    await f.call("startNow", { taskId: f.task.id, launch: executorGate, actor: "thr_setter" });
    expect(launches(f)).toHaveLength(1);
  });
});

describe("queues under the Overview gate", () => {
  it("does not start the first card of an executor queue while held, writes no row and makes it no head", async () => {
    const f = fixture();
    const card = f.card("Held", "todo");
    const g = gated(f, card);
    g.prepare();
    await f.call("queueAdd", { taskId: card.id, threadId: EXEC, actor: "owner" });
    expect(executorHead(f.db, f.tracker.id, EXEC)).toBeUndefined();
    expect((await queueWaitingFor(f.bb, [card.id])).get(card.id)).toMatchObject({ reason: "recap_approval" });
    await expect(f.call("startNow", { taskId: card.id, launch: { kind: "thread" }, actor: MANAGER })).rejects.toThrow(/presses Approve on Overview r1/);
    expect(f.threads.requests.filter((request) => request.threadId === EXEC)).toHaveLength(0);
    g.approve();
    expect(executorHead(f.db, f.tracker.id, EXEC)?.taskId).toBe(card.id);
    expect(await f.call("startNow", { taskId: card.id, launch: { kind: "thread" }, actor: MANAGER })).toMatchObject({ queueStart: { state: "sent", threadId: EXEC } });
    // Delivered once the Overview is approved: the request reached the executor session.
    expect(f.threads.requests.filter((request) => request.threadId === EXEC)).toHaveLength(1);
  });

  it("skips a held card as the head of the start queue and says why it waits", async () => {
    const f = fixture();
    const held = f.card("Held", "todo");
    const free = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Free", status: "todo" });
    const g = gated(f, held);
    g.prepare();
    // The second card has an approved plan and an approved Recap: it is the head.
    const plans = createPlanStore(f.db, f.store.tasks);
    plans.save({ taskId: free.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nDo it.\n", summary: "Plan", author: agent });
    f.store.tasks.updateTask(free.id, { status: "todo" });
    plans.setState(free.id, "approved", owner);
    plans.setRecap(free.id, "A Overview.", agent);
    plans.acknowledgeRecap(free.id, 1, owner);
    for (const card of [held, free]) await f.call("queueAdd", { taskId: card.id, start: true, actor: MANAGER });
    const cards = startQueueCards(f.db, f.tracker.id);
    expect(cards.find((card) => card.taskId === held.id)?.recapHold).toMatch(/Overview/);
    expect(startQueueHead(cards)?.taskId).toBe(free.id);
  });
});
