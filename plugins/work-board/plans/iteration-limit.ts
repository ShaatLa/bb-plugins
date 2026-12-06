import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { iterationDecisionCopy, iterationQuestionCopy } from "./iteration-question-copy";
import { createUlid } from "../db/store";
import { createOnceNotices, type NoticeRow } from "../notices/once";
import { questionSchema, type TaskQuestion } from "../shared/contract";
import { isClosedStatus } from "../shared/workflow-policy";
import { managerOf } from "../queue/store";
import { taskPlanMarkdownLink } from "../shared/task-link";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Task = NonNullable<ReturnType<TasksStore["getTask"]>>;
type Plan = { version: number; first_approved_version: number | null };
type Hold = {
  id: string; project_id: string; task_id: string; first_approved_version: number; blocked_version: number;
  plan_limit: number; question_id: string; cut_option_id: string; split_option_id: string;
  choice: "cut" | "split" | "grant" | "withdrawn" | null; allowance: number | null;
};

export const PLAN_MECHANICAL_HINT = "Record rebases and migration renumbering in a card or PR comment. They do not need a new plan version.";

export function iterationQuestion(db: Database, questionId: string): Hold | undefined {
  return db.prepare<[string], Hold>("SELECT * FROM plan_iteration_holds WHERE question_id=?").get(questionId);
}

function latestHold(db: Database, task: Task, plan: Plan) {
  return db.prepare<[string, string, number | null, number], Hold>(
    "SELECT * FROM plan_iteration_holds WHERE task_id=? AND project_id=? AND first_approved_version=? AND blocked_version<=? ORDER BY rowid DESC LIMIT 1",
  ).get(task.id, task.projectId, plan.first_approved_version, plan.version);
}

function budget(db: Database, tasks: TasksStore, task: Task, plan: Plan) {
  const project = tasks.getProject(task.projectId);
  const ceiling = project?.maxPlanIterations;
  if (!project || project.planning === "off" || project.planFreeze !== "on" || ceiling == null ||
      plan.first_approved_version == null || task.archivedAt || isClosedStatus(project, task.status)) return null;
  const hold = latestHold(db, task, plan);
  const allowance = db.prepare<[string, string, number, number], { value: number | null }>(
    "SELECT MAX(allowance) AS value FROM plan_iteration_holds WHERE task_id=? AND project_id=? AND first_approved_version=? AND blocked_version<=?",
  ).get(task.id, task.projectId, plan.first_approved_version, plan.version)?.value ?? 0;
  return { language: project.ownerLanguage ?? ("en" as const), ceiling, hold, used: plan.version - plan.first_approved_version, limit: Math.max(ceiling, allowance) };
}

const readPlan = (db: Database, taskId: string) =>
  db.prepare<[string], Plan>("SELECT version,first_approved_version FROM task_plans WHERE task_id=?").get(taskId);

function active(db: Database, tasks: TasksStore, taskId: string) {
  const task = tasks.getTask(taskId), plan = readPlan(db, taskId);
  if (!task || !plan) return null;
  const current = budget(db, tasks, task, plan);
  return current && current.hold && current.used >= current.limit ? { task, plan, ...current, hold: current.hold } : null;
}

function readQuestion(db: Database, id: string) {
  const row = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE id=?").get(id);
  if (!row) throw new Error("The plan iteration decision is no longer available");
  return questionSchema.parse(JSON.parse(row.payload));
}

function writeQuestion(db: Database, question: TaskQuestion) {
  db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify(question), question.id);
}

/** Called inside the plan write. Returning the refusal lets the question and notice commit. */
export function refusePlanIteration(db: Database, tasks: TasksStore, task: Task, plan: Plan): string | null {
  const current = budget(db, tasks, task, plan);
  if (!current || current.used < current.limit) return null;
  const earlier = current.hold;
  const newBudgetUsed = earlier && plan.version > earlier.blocked_version &&
    (earlier.allowance !== null || current.limit > earlier.plan_limit);
  if (!earlier || newBudgetUsed) {
    const id = createUlid(), questionId = createUlid(), cut = createUlid(), split = createUlid();
    const now = new Date().toISOString();
    if (earlier?.choice === null) {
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
      ...iterationQuestionCopy({ ...current, key: task.key, cutId: cut, splitId: split }),
      selectedOptionIds: [], answeredBy: null, revision: 1, createdAt: now, updatedAt: now,
    });
    db.prepare("INSERT INTO task_questions (id,task_id,payload) VALUES (?,?,?)").run(questionId, task.id, JSON.stringify(question));
    db.prepare(`INSERT INTO plan_iteration_holds
      (id,task_id,project_id,first_approved_version,blocked_version,plan_limit,question_id,cut_option_id,split_option_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, task.id, task.projectId, plan.first_approved_version, plan.version, current.limit, questionId, cut, split, now);
    db.prepare(`INSERT INTO plan_iteration_notices (notice_id,project_id,task_id,task_key,next_at,created_at)
      VALUES (?,?,?,?,?,?)`).run(id, task.projectId, task.id, task.key, "9999-12-31T00:00:00.000Z", now);
  }
  return `${task.key}: plan iteration limit reached (${current.used}/${current.limit} versions after first approval). Split the task into smaller cards or cut its scope. ${PLAN_MECHANICAL_HINT}`;
}

export function projectIterationHolds(db: Database, tasks: TasksStore, projectId: string) {
  const project = tasks.getProject(projectId);
  if (!project) throw new Error("Project not found");
  const rows = db.prepare<[string], { task_id: string }>("SELECT DISTINCT task_id FROM plan_iteration_holds WHERE project_id=?").all(projectId);
  return rows.flatMap(({ task_id }) => {
    const current = active(db, tasks, task_id);
    return current?.task.projectId === projectId ? [{ taskId: task_id, used: current.used, limit: current.limit }] : [];
  });
}

function resolveHold(db: Database, tasks: TasksStore, current: NonNullable<ReturnType<typeof active>>, choice: "cut" | "split" | "grant", additional: number, question: TaskQuestion) {
  const allowance = choice === "split" ? null : current.used + additional;
  db.prepare("UPDATE plan_iteration_holds SET choice=?, allowance=? WHERE id=?").run(choice, allowance, current.hold.id);
  if (current.hold.choice === null) db.prepare("UPDATE plan_iteration_notices SET next_at=NULL, decision=? WHERE notice_id=?").run(choice, current.hold.id);
  writeQuestion(db, question);
  const comment = tasks.createComment({
    taskId: current.hold.task_id, kind: "system", authorName: "Owner app",
    body: iterationDecisionCopy(current.language, choice, additional, allowance),
  });
  return { commentId: comment.id, limit: allowance ?? current.limit };
}

export function answerIterationQuestion(db: Database, tasks: TasksStore, hold: Hold, revision: number, option: string) {
  const current = active(db, tasks, hold.task_id), question = readQuestion(db, hold.question_id);
  if (option !== hold.cut_option_id && option !== hold.split_option_id) throw new Error("Choose Cut scope or Split card");
  if (question.selectedOptionIds[0] === option && (question.revision === revision || question.revision === revision + 1)) return { question, commentId: null };
  if (!current || current.hold.id !== hold.id || current.hold.choice !== null || question.revision !== revision)
    throw new Error("The plan iteration decision changed; reload the card");
  const now = new Date().toISOString();
  const next = questionSchema.parse({ ...question, selectedOptionIds: [option], answeredBy: "Owner app", revision: revision + 1, updatedAt: now });
  const result = resolveHold(db, tasks, current, option === hold.cut_option_id ? "cut" : "split", current.ceiling, next);
  return { question: next, commentId: result.commentId };
}

export function allowPlanVersions(db: Database, tasks: TasksStore, taskId: string, version: number, additional: number) {
  const current = active(db, tasks, taskId);
  if (!current || current.plan.version !== version) throw new Error("The plan iteration hold changed; reload the card");
  const question = readQuestion(db, current.hold.question_id);
  const now = new Date().toISOString();
  const next = current.hold.choice === null ? questionSchema.parse({
    ...question, withdrawnAt: now, withdrawnBy: "Owner app", withdrawReason: current.language === "ru" ? "Владелец разрешил дополнительные правки из блока плана." : "The owner allowed more versions from the Plan card.",
    revision: question.revision + 1, updatedAt: now,
  }) : question;
  return { limit: resolveHold(db, tasks, current, "grant", additional, next).limit };
}

export const drainIterationNotices = createOnceNotices<NoticeRow & { notice_id: string; decision: "cut" | "split" | "grant" }>({
  table: "plan_iteration_notices", key: "notice_id", order: "created_at", label: "Plan iteration decision", managerOnly: true,
  marker: (row) => `<!-- work-board-plan-iteration:${row.notice_id} -->`,
  stale: (db, row) => db.prepare<[string], { project_id: string }>("SELECT project_id FROM tasks WHERE id=? AND archived_at IS NULL").get(row.task_id)?.project_id !== row.project_id,
  async ready(bb, row, recipient) {
    return recipient ? () => managerOf(bb.storage.database(), row.project_id) === recipient : null;
  },
  text(_db, row) {
    const decision = row.decision === "split" ? "Split the card and close the original after linking the smaller cards." :
      row.decision === "cut" ? "Cut the scope. The owner allowed more plan versions." : "The owner allowed more plan versions.";
    return `${row.task_key} · plan iteration decision\n\n${decision}\n\nPlan: ${taskPlanMarkdownLink(row.task_key)}`;
  },
});
