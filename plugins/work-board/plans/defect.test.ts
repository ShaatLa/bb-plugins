import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerHandlers } from "../api";
import { BB_PROJECT, MANAGER, autoFixture, resetAuto, restoreAuto } from "../queue/auto-fixture";
import { resetReminderMemory } from "../queue/idle-reminder";
import { START_QUEUE } from "../queue/store";
import { fixtures } from "../schedule/fixture";
import { DEFAULT_SESSION_ROLES, sessionRoleCatalog, writeCatalog } from "../session-roles/catalog";
import { setTriageEnabled, writeTriage } from "../triage/store";
import type { PlanAuthor, TaskQuestion } from "../shared/contract";
import { registerPlanDefectTool } from "./defect";

const owner: PlanAuthor = { kind: "person", name: "You", threadId: null };
const agent = (threadId: string): PlanAuthor => ({ kind: "agent", name: "Agent", threadId });

beforeEach(() => { resetAuto(); resetReminderMemory(); });
afterEach(async () => {
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

/** A tracker with triage and planning on and none of the roles `scout`, `planner` and `critic`; its card's lead was started by the queue and its plan is approved. */
async function setup(versions = 1) {
  const f = autoFixture();
  f.world.capability = "present";
  f.limit(null);
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  const stopped: string[] = [];
  const end = (threadId: string) => f.hosts.set(threadId, { ...f.hosts.get(threadId), status: "idle" });
  f.harness.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => { stopped.push(threadId); end(threadId); return { ok: true }; });
  const started: { role: string; threadId: string }[] = [];
  f.world.startV2 = async (input) => {
    const key = input.args[input.args.indexOf("--card") + 1]!;
    const role = input.args[input.args.indexOf("--role") + 1]!;
    const taskId = f.db.prepare<[string], { id: string }>("SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE p.prefix || '-' || t.number = ?").get(key)!.id;
    const reserved = await f.gateCall("activeCards.reserve.v1", {
      attemptId: `att_${input.workBoardLaunchId}`, taskId, bbProjectId: BB_PROJECT, parentThreadId: input.parentThreadId, role, workBoardLaunchId: input.workBoardLaunchId,
    }) as { status: string; attemptId: string; reservationId: string; message?: string };
    if (reserved.status !== "reserved") return { outcome: "refused", reasonCode: "scope_mismatch", retryable: true, message: reserved.message ?? "held" };
    const threadId = `thr_${role}_${started.length + 1}`;
    f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "active" });
    await f.gateCall("activeCards.settle.v1", { attemptId: reserved.attemptId, reservationId: reserved.reservationId, outcome: "child_confirmed", threadId });
    started.push({ role, threadId });
    return { outcome: "success", result: { dryRun: false, threadId } };
  };
  f.store.tasks.updateProject(f.tracker.id, { planning: "optional", planFreeze: "on", maxPlanIterations: 3 });
  writeCatalog(f.db, f.tracker.id, DEFAULT_SESSION_ROLES.filter((role) => !["scout", "planner", "critic"].includes(role.key)), 0);
  expect(sessionRoleCatalog(f.db, f.tracker.id).roles.map((role) => role.key)).not.toContain("planner");
  setTriageEnabled(f.db, f.tracker.id, true);
  registerHandlers(f.bb, f.store);
  registerPlanDefectTool(f.bb, f.store);

  const card = f.card("Big change", "todo");
  writeTriage(f.db, card.id, { route: "planning", critical: false, reason: "large change", byThreadId: MANAGER, at: new Date(Date.now() - 1000).toISOString() });
  await f.addLeadless(card);
  f.auto(true);
  await f.sweep();
  expect(started.map((row) => row.role)).toEqual(["lead"]);
  const lead = started[0]!.threadId;
  const save = async (baseVersion: number) => expect(await f.call("saveTaskPlan", { taskId: card.id, op: "replace", baseVersion, author: agent(lead), summary: "Plan", body: `Plan ${baseVersion + 1}`, ...(baseVersion ? { editKind: "defect" } : {}) })).toMatchObject({ ok: true });
  for (let version = 1; version <= versions; version++) await save(version - 1);
  expect(await f.call("approvePlan", { taskId: card.id, author: owner })).toMatchObject({ ok: true });
  f.store.tasks.updateTask(card.id, { status: "in_progress" });
  const report = (caller: string, version = versions) => f.harness.callAgentTool("work_board_report_plan_defect", { key: card.key, version, missed: "Missing contract", failure: "The transition fails" }, { threadId: caller } as never) as Promise<{ isError?: boolean }>;
  const planVersion = () => f.db.prepare<[string], { version: number; state: string }>("SELECT version, state FROM task_plans WHERE task_id=?").get(card.id);
  const open = async () => ((await f.call("listQuestions", { taskId: card.id })) as { questions: TaskQuestion[] }).questions.filter((question) => !question.answeredBy);
  return { ...f, task: card, lead, started, stopped, end, report, planVersion, open };
}

describe("development plan defects", () => {
  it.each(["lead", "review"])("returns from %s to planning, first in the queue, and starts one new lead", async (reporter) => {
    const f = await setup();
    const reviewer = "thr_code_review", impl = "thr_implementation";
    for (const [threadId, role] of [[reviewer, "review"], [impl, "impl"]] as const) {
      f.hosts.set(threadId, { parent: f.lead, status: "active" });
      f.store.tasks.upsertTaskThread({ taskId: f.task.id, threadId, title: `${f.task.key} ${role}: work`, presetName: "Agent", liveStatus: "working", linkOrigin: "manual" });
      f.db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(role, f.task.id, threadId);
    }
    // The limit on, started cards at the cap of 2 × the limit and one slot free: the returned card still counts as started.
    f.limit(1);
    for (const title of ["Started one", "Started two"]) f.card(title, "in_progress");
    const waiting = f.card("Waiting", "todo");
    await f.addLeadless(waiting);

    expect(await f.report("thr_other")).toMatchObject({ isError: true });
    expect(await f.report(f.lead, 2)).toMatchObject({ isError: true });
    const caller = reporter === "lead" ? f.lead : reviewer;
    const response = await f.report(caller);
    expect(response.isError, JSON.stringify(response)).toBeFalsy();
    expect(f.stopped.sort()).toEqual([f.lead, impl].sort());
    f.end(reviewer);
    expect(f.status(f.task)).toBe("planning");
    expect(f.planVersion()).toEqual({ version: 1, state: "changes_requested" });
    expect(f.queued()).toEqual([{ task_id: f.task.id, thread_id: START_QUEUE }, { task_id: waiting.id, thread_id: START_QUEUE }]);
    expect(await f.report(caller)).toMatchObject({ isError: true });
    const told = f.sendBodies(MANAGER).filter((body) => body.includes("The transition fails"));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(f.task.key);
    expect(told[0]).toContain("Missing contract");
    expect(f.store.tasks.listTaskThreads(f.task.id).find((link) => link.threadId === f.lead)).toMatchObject({ historicalLead: true });
    const show = await f.harness.runCli(["show", f.task.key, "--with-plan", "--json"]);
    expect(show.exitCode, show.stderr).toBe(0);
    expect(JSON.parse(show.stdout).defectReport.text).toContain("Missing contract");

    await f.sweep();
    await f.sweep();
    expect(f.started.map((row) => row.role)).toEqual(["lead", "lead"]);
    expect(f.queued()).toEqual([{ task_id: waiting.id, thread_id: START_QUEUE }]);
  });

  it("keeps the plan defect when the reported version is approved again", async () => {
    const f = await setup();
    expect((await f.report(f.lead)).isError).toBeFalsy();
    expect(await f.call("approvePlan", { taskId: f.task.id, author: owner })).toMatchObject({ ok: true });
    expect(f.db.prepare("SELECT defect_comment_id FROM task_triage WHERE task_id=?").get(f.task.id)).toEqual({ defect_comment_id: expect.any(String) });
  });

  it("starts no lead after the owner chose a split at the version limit, and starts the cards behind it", async () => {
    const f = await setup(3);
    expect((await f.report(f.lead)).isError).toBeFalsy();
    const [question] = await f.open();
    await f.call("answerQuestion", { questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[1]!.id] });
    const next = f.card("Next", "todo");
    await f.addLeadless(next);
    await f.sweep();
    await f.sweep();
    expect(f.started).toHaveLength(2);
    expect(f.queued()).toEqual([{ task_id: f.task.id, thread_id: START_QUEUE }]);

    // A raised limit ends the hold, though the Split row stays.
    f.store.tasks.updateProject(f.tracker.id, { maxPlanIterations: 4 });
    await f.sweep();
    await f.sweep();
    expect(f.started).toHaveLength(3);
    expect(f.queued()).toEqual([]);
  });
});
