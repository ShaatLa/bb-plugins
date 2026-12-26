import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { iterationDecisionCopy, iterationQuestionCopy } from "./iteration-question-copy";
import { createUlid } from "../db/store";
import { createOnceNotices, type NoticeRow } from "../notices/once";
import { drainIterationNotices, expectCloseNotice } from "./iteration-routing";
import { questionSchema, type TaskQuestion } from "../shared/contract";
import { questionSnapshot } from "../shared/questions";
import { resolveRoles } from "../shared/status-roles";
import { isClosedStatus, planningStatusOf } from "../shared/workflow-policy";
import { iterationHoldInstruction } from "../shared/plan-notes";
import { taskPlanMarkdownLink } from "../shared/task-link";
import { captureOracle, type OracleSnapshot } from "../structured/oracle";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Task = NonNullable<ReturnType<TasksStore["getTask"]>>;
type Plan = { version: number; first_approved_version: number | null };
export type Hold = {
  id: string; project_id: string; task_id: string; first_approved_version: number; blocked_version: number;
  plan_limit: number; question_id: string; cut_option_id: string; split_option_id: string;
  retired: number; origin_version: number; reduce_option_id: string | null; cancel_option_id: string | null; terminal_outcome: string | null; reset_version: number | null;
  choice: "cut" | "split" | "grant" | "withdrawn" | null; allowance: number | null;
  /** The latest identified session whose plan save this hold refused. It is told when its retry is allowed; it grants no access. */
  blocked_saver: string | null;
};

export { drainIterationNotices };

export const PLAN_MECHANICAL_HINT = "Record rebases and migration renumbering in a card or PR comment. They do not need a new plan version.";

export function iterationQuestion(db: Database, questionId: string): Hold | undefined {
  return db.prepare<[string], Hold>("SELECT * FROM plan_iteration_holds WHERE question_id=?").get(questionId);
}

/** The limit's arithmetic for one plan version: the versions spent since the last reduction and the hold they reached. */
function spent(db: Database, taskId: string, projectId: string, ceiling: number, version: number) {
  const reset = db.prepare<[string], { version: number | null }>("SELECT MAX(reset_version) AS version FROM plan_iteration_holds WHERE task_id=? AND terminal_outcome='reduce'").get(taskId)?.version;
  const origin = reset ?? 0;
  const hold = db.prepare<[string, string, number, number], Hold>(
    "SELECT * FROM plan_iteration_holds WHERE task_id=? AND project_id=? AND retired=0 AND origin_version=? AND blocked_version<=? ORDER BY rowid DESC LIMIT 1",
  ).get(taskId, projectId, origin, version);
  const allowance = db.prepare<[string, string, number, number], { value: number | null }>(
    "SELECT MAX(allowance) AS value FROM plan_iteration_holds WHERE task_id=? AND project_id=? AND retired=0 AND origin_version=? AND blocked_version<=?",
  ).get(taskId, projectId, origin, version)?.value ?? 0;
  return { hold, used: version - origin, limit: Math.max(ceiling, allowance), origin, reduced: reset != null };
}

function budget(db: Database, tasks: TasksStore, task: Task, plan: Plan) {
  const project = tasks.getProject(task.projectId);
  const ceiling = project?.maxPlanIterations;
  if (!project || project.planning === "off" || project.planFreeze !== "on" || ceiling == null ||
      task.archivedAt || isClosedStatus(project, task.status)) return null;
  return { language: project.ownerLanguage ?? ("en" as const), ceiling, ...spent(db, task.id, task.projectId, ceiling, plan.version), canCancel: resolveRoles(project).canceled !== null };
}

/** Whether the owner's Split still holds the card: the current decision is Split and `held`. For callers without the tasks store, which exclude closed and archived cards themselves. */
export function splitHeld(db: Database, taskId: string): boolean {
  const card = db.prepare<[string], { project_id: string; ceiling: number; version: number }>(
    `SELECT t.project_id, p.max_plan_iterations AS ceiling, v.version FROM tasks t JOIN projects p ON p.id=t.project_id JOIN task_plans v ON v.task_id=t.id
     WHERE t.id=? AND p.planning<>'off' AND p.strict_planning='on' AND p.max_plan_iterations IS NOT NULL`,
  ).get(taskId);
  if (!card) return false;
  const { hold, used, limit } = spent(db, taskId, card.project_id, card.ceiling, card.version);
  return hold?.choice === "split" && !hold.terminal_outcome && used >= limit;
}

const readPlan = (db: Database, taskId: string) =>
  db.prepare<[string], Plan>("SELECT version,first_approved_version FROM task_plans WHERE task_id=?").get(taskId);

function currentDecision(db: Database, tasks: TasksStore, taskId: string) {
  const task = tasks.getTask(taskId), plan = readPlan(db, taskId);
  if (!task || !plan) return null;
  const current = budget(db, tasks, task, plan);
  return current?.hold ? { taskKey: task.key, ...current, hold: current.hold } : null;
}

function active(db: Database, tasks: TasksStore, taskId: string) {
  const current = currentDecision(db, tasks, taskId);
  return current && !current.hold.terminal_outcome && current.used >= current.limit ? current : null;
}

export function planIterationDecision(db: Database, tasks: TasksStore, taskId: string) {
  const questionIds = db.prepare<[string], { question_id: string }>(
    "SELECT question_id FROM plan_iteration_holds WHERE task_id=?",
  ).all(taskId).map(row => row.question_id);
  const current = questionIds.length ? currentDecision(db, tasks, taskId) : null;
  if (!current || current.hold.terminal_outcome || current.hold.choice === "withdrawn" || (current.hold.choice === null && current.used < current.limit)) {
    return { questionIds, decision: null };
  }
  return { questionIds, decision: {
    questionId: current.hold.question_id, cutOptionId: current.hold.cut_option_id,
    choice: current.hold.choice, additionalVersions: current.ceiling, allowance: current.hold.allowance,
    used: current.used, limit: current.limit, held: current.used >= current.limit,
  } };
}

function readQuestion(db: Database, id: string) {
  const row = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE id=?").get(id);
  if (!row) throw new Error("The plan iteration decision is no longer available");
  return questionSchema.parse(JSON.parse(row.payload));
}

function writeQuestion(db: Database, question: TaskQuestion) {
  db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify(question), question.id);
}

/**
 * Called inside the plan write. Returning the refusal lets the question and notice commit. `saverThread` is the agent thread whose save is
 * refused; the hold keeps the latest one while it is unanswered or answered Split, so an Allow can tell that session to retry.
 */
export function refusePlanIteration(db: Database, tasks: TasksStore, task: Task, plan: Plan, saverThread: string | null = null, snapshots?: OracleSnapshot[]): string | null {
  const current = budget(db, tasks, task, plan);
  if (!current || current.used < current.limit) return null;
  const earlier = current.hold;
  const newBudgetUsed = earlier && plan.version > earlier.blocked_version &&
    (earlier.allowance !== null || current.limit > earlier.plan_limit);
  if (!earlier || earlier.terminal_outcome === "cancel" || newBudgetUsed) {
    const id = createUlid(), questionId = createUlid(), cut = createUlid(), split = createUlid();
    const reduce = current.reduced ? null : createUlid(), cancel = current.canCancel ? createUlid() : null;
    const now = new Date().toISOString();
    if (earlier?.choice === null && !earlier.terminal_outcome) {
      const previous = readQuestion(db, earlier.question_id);
      writeQuestion(db, questionSchema.parse({
        ...previous, withdrawnAt: now, withdrawnBy: "Work Board", withdrawReason: current.language === "ru" ? "Достигнут новый предел правок." : "A later plan iteration limit was reached.",
        revision: previous.revision + 1, updatedAt: now,
      }));
      db.prepare("UPDATE plan_iteration_holds SET choice='withdrawn' WHERE id=?").run(earlier.id);
      db.prepare("UPDATE plan_iteration_notices SET state='canceled', next_at=NULL WHERE notice_id=?").run(earlier.id);
    }
    const question = questionSchema.parse({
      id: questionId, taskId: task.id, kind: "decision", mode: "single",
      ...iterationQuestionCopy({ ...current, key: task.key, cutId: cut, splitId: split, reduceId: reduce, cancelId: cancel }),
      selectedOptionIds: [], answeredBy: null, revision: 1, createdAt: now, updatedAt: now,
    });
    db.prepare("INSERT INTO task_questions (id,task_id,payload) VALUES (?,?,?)").run(questionId, task.id, JSON.stringify(question));
    if (snapshots) { const snapshot = captureOracle(db, question); if (snapshot) snapshots.push(snapshot); }
    db.prepare(`INSERT INTO plan_iteration_holds
      (id,task_id,project_id,first_approved_version,blocked_version,plan_limit,question_id,cut_option_id,split_option_id,created_at,origin_version,reduce_option_id,cancel_option_id,blocked_saver)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, task.id, task.projectId, plan.first_approved_version ?? 0, plan.version, current.limit, questionId, cut, split, now, current.origin, reduce, cancel, saverThread || null);
    db.prepare(`INSERT INTO plan_iteration_notices (notice_id,hold_id,project_id,task_id,task_key,next_at,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, id, task.projectId, task.id, task.key, "9999-12-31T00:00:00.000Z", now);
  } else if (saverThread && !earlier.terminal_outcome && (earlier.choice === null || earlier.choice === "split") && earlier.blocked_saver !== saverThread) {
    db.prepare("UPDATE plan_iteration_holds SET blocked_saver=? WHERE id=?").run(saverThread, earlier.id);
  }
  return `${task.key}: plan iteration limit reached (${current.used}/${current.limit} versions since ${current.origin === 0 ? "the first version" : `v${current.origin}`}). ${iterationHoldInstruction(planIterationDecision(db, tasks, task.id).decision) ?? "The owner decides how to proceed."} ${PLAN_MECHANICAL_HINT}`;
}

/** Materialize the same hold on a successful changes-requested transition. */
export function ensurePlanIterationHold(db: Database, tasks: TasksStore, taskId: string, snapshots?: OracleSnapshot[]): void {
  const task = tasks.getTask(taskId), plan = readPlan(db, taskId);
  if (task && plan) refusePlanIteration(db, tasks, task, plan, null, snapshots);
}

export function projectIterationHolds(db: Database, tasks: TasksStore, projectId: string) {
  const project = tasks.getProject(projectId);
  if (!project) throw new Error("Project not found");
  const rows = db.prepare<[string], { task_id: string }>("SELECT DISTINCT task_id FROM plan_iteration_holds WHERE project_id=?").all(projectId);
  return rows.flatMap(({ task_id }) => {
    const current = active(db, tasks, task_id);
    return current?.hold.project_id === projectId ? [{ taskId: task_id, used: current.used, limit: current.limit }] : [];
  });
}

/** Who decides: the owner app, or the verified Oracle path (the attribution is carried by the question, the status history and the comment). */
export type IterationActor = { name: string; oracle: boolean };
const OWNER_APP: IterationActor = { name: "Owner app", oracle: false };
/** The lines that make the saved answer record: the Oracle marker only for the verified path. */
const answerRecord = (actor: IterationActor, questionId: string, revision: number) =>
  actor.oracle ? `\nAnswer source: oracle\nQuestion ID: ${questionId}; revision: ${revision}`
    : `\nQuestion ID: ${questionId}; revision: ${revision}`;

/**
 * `recorded` runs right after the answer is saved and before any status move it causes, so the verified Oracle answer and its provenance are
 * recorded while the route is still live: a Close answer moves the card to a closed status, and that move retires the route.
 */
export function answerIterationQuestion(db: Database, tasks: TasksStore, hold: Hold, revision: number, option: string, actor: IterationActor = OWNER_APP, recorded?: (saved: TaskQuestion) => void) {
  const current = currentDecision(db, tasks, hold.task_id), question = readQuestion(db, hold.question_id);
  if (hold.retired) throw new Error("This plan iteration decision was retired; it cannot be answered");
  if (![hold.cut_option_id, hold.split_option_id, hold.reduce_option_id, hold.cancel_option_id].includes(option)) throw new Error("Choose an available plan iteration decision");
  // The owner repeating Oracle's own choice is a deliberate takeover: it is recorded under the owner's name and applies nothing again.
  if (!actor.oracle && question.answeredBy === "Oracle" && question.selectedOptionIds[0] === option && question.revision === revision) {
    const now = new Date(Math.max(Date.now(), Date.parse(question.updatedAt) + 1)).toISOString();
    const next = questionSchema.parse({ ...question, answeredBy: actor.name, revision: revision + 1, updatedAt: now, history: [...question.history, questionSnapshot(question)] });
    writeQuestion(db, next);
    const comment = tasks.createComment({ taskId: hold.task_id, kind: "system", authorName: actor.name, body: `Plan iteration limit: the owner replaced the Oracle answer with the same choice; nothing is applied again.\nQuestion ID: ${next.id}; revision: ${next.revision}` });
    return { question: next, commentId: comment.id };
  }
  if (question.selectedOptionIds[0] === option && (question.revision === revision || question.revision === revision + 1)) return { question, commentId: null };
  if (hold.terminal_outcome) throw new Error("This decision has already been applied and cannot be changed");
  if (!current || current.hold.id !== hold.id || current.hold.choice === "grant" || current.hold.choice === "withdrawn" ||
      question.withdrawnAt || question.supersededBy || question.revision !== revision ||
      (current.hold.choice === null && current.used < current.limit)) {
    throw new Error("The plan iteration decision changed; reload the card");
  }
  // An immediate change can share the previous answer's clock tick.
  const now = new Date(Math.max(Date.now(), Date.parse(question.updatedAt) + 1)).toISOString();
  const next = questionSchema.parse({
    ...question, selectedOptionIds: [option], answeredBy: actor.name, revision: revision + 1, updatedAt: now,
    history: [...question.history, questionSnapshot(question)],
  });
  const decider = actor.oracle ? "oracle" : "owner";
  const terminal = option === hold.reduce_option_id ? "reduce" : option === hold.cancel_option_id ? "cancel" : null;
  if (terminal) {
    const task = tasks.getTask(hold.task_id)!;
    const project = tasks.getProject(task.projectId)!;
    const status = terminal === "reduce" ? planningStatusOf(project) : resolveRoles(project).canceled;
    if (terminal === "cancel" && !status) throw new Error("The canceled status is no longer configured; reload the card");
    const plan = readPlan(db, hold.task_id)!;
    db.prepare("UPDATE plan_iteration_holds SET terminal_outcome=?, reset_version=? WHERE id=?").run(terminal, terminal === "reduce" ? plan.version : null, hold.id);
    writeQuestion(db, next);
    recorded?.(next);
    if (status && status !== task.status) tasks.updateTask(task.id, { status, authorName: actor.name, statusLog: { by: actor.name, cause: terminal === "reduce" ? "reduce the plan" : "do not do the card" } });
    if (terminal === "cancel") expectCloseNotice(task.id);
    // The decision event is routed to the sessions that act on it when the notices are drained; Reduce has no separate notice.
    if (hold.choice === null) {
      db.prepare("UPDATE plan_iteration_notices SET state='routed', next_at=NULL, decision=?, question_revision=?, decider=? WHERE notice_id=?").run(terminal, next.revision, decider, hold.id);
    } else {
      db.prepare(`INSERT INTO plan_iteration_notices (notice_id,hold_id,project_id,task_id,task_key,state,decision,question_revision,changed_answer,created_at,decider)
        VALUES (?,?,?,?,?,'routed',?,?,1,?,?)`).run(`${question.id}:${next.revision}`, hold.id, hold.project_id, hold.task_id, task.key, terminal, next.revision, now, decider);
    }
    const comment = tasks.createComment({ taskId: task.id, kind: "system", authorName: actor.name, body: (terminal === "reduce" ? "Plan iteration limit: cut the plan to the minimum and revise it." : "Plan iteration limit: do not do the card; canceled.") + answerRecord(actor, question.id, next.revision) });
    return { question: next, commentId: comment.id, terminal };
  }
  const choice = option === hold.cut_option_id ? "cut" : "split";
  const allowance = choice === "cut" ? current.used + current.ceiling : null;
  db.prepare("UPDATE plan_iteration_holds SET choice=?, allowance=? WHERE id=?").run(choice, allowance, hold.id);
  // An Allow keeps the session whose save the hold refused last, so a later refusal cannot change who this decision tells to retry.
  const saver = choice === "cut" ? current.hold.blocked_saver : null;
  if (current.hold.choice === null) {
    // Reuse the initial row: a pending pre-upgrade question keeps its delivery identity, and the answer uses the routed delivery.
    db.prepare("UPDATE plan_iteration_notices SET state='routed', next_at=NULL, decision=?, question_revision=?, additional_versions=?, saver_thread=?, decider=? WHERE notice_id=?")
      .run(choice, next.revision, choice === "cut" ? current.ceiling : null, saver, decider, hold.id);
  } else {
    db.prepare(`INSERT INTO plan_iteration_notices
      (notice_id,hold_id,project_id,task_id,task_key,state,decision,question_revision,changed_answer,additional_versions,saver_thread,created_at,decider)
      VALUES (?,?,?,?,?,'routed',?,?,1,?,?,?,?)`).run(`${question.id}:${next.revision}`, hold.id, hold.project_id, hold.task_id,
        current.taskKey, choice, next.revision, choice === "cut" ? current.ceiling : null, saver, now, decider);
  }
  writeQuestion(db, next);
  recorded?.(next);
  const comment = tasks.createComment({
    taskId: hold.task_id, kind: "system", authorName: actor.name,
    body: iterationDecisionCopy(current.language, choice, current.ceiling, allowance, current.origin) + answerRecord(actor, question.id, next.revision),
  });
  return { question: next, commentId: comment.id };
}

/** The reduced-plan handoff of an answer given before Reduce was routed with the decision; settled as before. New answers add none. */
export const drainPlanReductionNotices = createOnceNotices<NoticeRow & { notice_id: string }>({
  table: "plan_reduction_notices", key: "notice_id", order: "created_at", label: "Plan reduction", direct: true,
  marker: row => `<!-- work-board-plan-reduction:${row.notice_id} -->`,
  stale: (db, row) => !db.prepare<[string]>("SELECT 1 FROM tasks WHERE id=? AND archived_at IS NULL").get(row.task_id),
  text: (_db, row) => `${row.task_key}: the owner requested a reduced plan. Revise it to the minimum and submit it for review.\n\nPlan: ${taskPlanMarkdownLink(row.task_key)}`,
});
