import { afterEach, describe, expect, it } from "vitest";
import { activityService } from "../activity";
import { BB_PROJECT } from "../attention/fixtures";
import { registerDelegation } from "../delegate";
import { createStructuredStore } from "../structured/store";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { sweepPauseSignals } from "../pause/signals";
import { registerActiveCardGate } from "./gate-rpc";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { activeThread, idleThread, stubTurns, type FixtureTurn } from "./focus-fixture";
import { getLimit } from "./store";

afterEach(async () => { await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const GATE = { kind: "plugin" as const, pluginId: "spawn-gate" };
const LEAD = "thr_lead", EXECUTOR = "thr_executor", HOLDER = "thr_holder";

/** Limit 1: another card holds the only slot; the asking card has a lead, an idle executor and an open question. `inTurn` names the sessions in a turn, before the first host read: the reads are cached. */
async function setup(inTurn: (holderId: string) => Record<string, FixtureTurn>) {
  const turns: Record<string, FixtureTurn> = {};
  const f = baseFixture();
  registerDelegation(f.bb, f.store);
  registerActiveCardGate(f.bb, f.store);
  const structured = createStructuredStore(f.bb, f.store);
  const extra = { projectId: BB_PROJECT, activity: { activeBackgroundCommandCount: 0, activeBackgroundAgentCount: 0, activeWorkflowCount: 0 } };
  const thread = (id: string) => turns[id] ? activeThread(id, extra) : idleThread(id, extra);
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(thread));
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => thread(threadId));
  stubTurns(f.harness, turns);
  const card = (title: string, lead: string) => {
    const task = f.card(title, "in_progress");
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: lead, presetName: "Attached", title: "lead", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, lead);
    return task;
  };
  const holder = card("Holder", HOLDER);
  Object.assign(turns, inTurn(holder.id));
  const asking = card("Asking", LEAD);
  f.store.tasks.upsertTaskThread({ taskId: asking.id, threadId: EXECUTOR, presetName: "Attached", title: "executor", liveStatus: "idle", linkOrigin: "manual" });
  const { revision } = getLimit(f.db, f.tracker.id);
  f.world.installed = false;
  await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 1, expectedRevision: revision });
  f.world.installed = true;
  const { question } = await structured.handlers.createQuestion({ taskId: asking.id, kind: "decision", askedByThread: null, prompt: "Which part comes third?", mode: "single", options: ["First", "Second"] } as never);
  await sweepPauseSignals(f.bb, f.store);
  const holds = async () => {
    const { facts, verified } = await readWorkFacts(f.bb, f.store, f.tracker.id);
    return computeOccupancy(f.db, f.tracker.id, facts, verified).holders.find((item) => item.taskId === asking.id)?.reasons;
  };
  const reserve = () => f.call("activeCards.reserve.v1", { attemptId: "att_review", taskId: asking.id, bbProjectId: BB_PROJECT, parentThreadId: LEAD, role: "critic" }, GATE);
  const paused = () => f.db.prepare("SELECT 1 FROM task_pauses WHERE task_id=? AND signal='owner_question' AND applied=1").get(asking.id) !== undefined;
  return { ...f, holder, asking, question, holds, reserve, paused };
}

describe("an open question and the lead's turn", () => {
  it("keeps the slot through a turn with no card identity, such as one a report starts, and admits the reviewer at a full limit", async () => {
    const s = await setup(() => ({ [HOLDER]: { card: null }, [LEAD]: { card: null } }));
    expect(s.paused()).toBe(true);
    expect(await s.holds()).toEqual(["work"]);
    expect(await s.reserve()).toMatchObject({ status: "reserved", slot: "existing" });
  });

  it("releases the slot when the lead and every other session are idle", async () => {
    const s = await setup(() => ({}));
    expect(s.paused()).toBe(true);
    expect(await s.holds()).toBeUndefined();
    expect(await s.reserve()).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });

  it("releases the slot when the lead's turn is clearly another card's", async () => {
    const s = await setup((holderId) => ({ [LEAD]: { card: holderId } }));
    const sessions = (await activityService(s.bb, s.store).metadata([s.asking.id])).get(s.asking.id)!.sessions;
    expect(sessions.find((session) => session.threadId === LEAD)?.diagnostics).toMatchObject({ threadStatus: "active", focusedTaskId: s.holder.id });
    expect(await s.holds()).toBeUndefined();
  });

  it("names the question and how the pause ends when resume is asked", async () => {
    const s = await setup(() => ({}));
    const result = await s.call("resumeTask", { taskId: s.asking.id, actor: "owner" });
    expect(result).toMatchObject({ ended: 0, pending: false, waiting: { questions: [{ questionId: s.question.id, label: "decision «Which part comes third?»" }], message: expect.stringContaining("answered or withdrawn") } });
    const key = s.store.tasks.getTask(s.asking.id)!.key;
    expect((await s.harness.runCli(["resume", key])).stdout).toContain(`question ${s.question.id}); that pause ends when the question is answered or withdrawn`);
    expect(JSON.parse((await s.harness.runCli(["resume", key, "--json"])).stdout!)).toEqual(result);
  });
});
