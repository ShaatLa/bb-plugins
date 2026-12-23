import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { questionSchema } from "../shared/contract";
import { assertNotPlanApproval, isQuestionOpen } from "../shared/questions";
import type { OwnerLanguage } from "../shared/project-settings";
import { captureOracle, type OracleSnapshot } from "../structured/oracle";
import { pipelineRun } from "../pipeline/state";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
const russianCount = new Intl.PluralRules("ru");

function moreRevisions(language: OwnerLanguage, count: number): string {
  if (language === "en") return `${count} more plan ${count === 1 ? "revision" : "revisions"}`;
  const form = russianCount.select(count);
  return `ещё ${count} ${form === "one" ? "правку" : form === "few" ? "правки" : "правок"}`;
}


export function iterationQuestionCopy(input: {
  language: OwnerLanguage; key: string; used: number; ceiling: number; limit: number; cutId: string; splitId: string; reduceId?: string | null; cancelId?: string | null; origin?: number;
  /** A planning-pipeline card: its planner splits it, and no hold is put on it. */
  pipeline?: boolean;
}) {
  const { language, key, used, ceiling, limit, cutId, splitId } = input;
  const effective = limit === ceiling ? "" : language === "ru" ? ` Текущий предел карточки — ${limit}.` : ` This card's current limit is ${limit}.`;
  const prompt = language === "ru"
    ? `Достигнут предел правок: использовано ${used} из ${ceiling} ${input.origin === 0 ? "с первой версии" : input.origin == null ? "после первого одобрения" : `с версии ${input.origin}`}.${effective} Разрешить дополнительные правки плана или разбить карточку?`
    : `The revision limit was reached: ${used} of ${ceiling} ${ceiling === 1 ? "revision" : "revisions"} used since ${input.origin === 0 ? "the first version" : input.origin == null ? "first approval" : `version ${input.origin}`}.${effective} Allow additional plan revisions or split the card?`;
  const options = language === "ru" ? [
    { id: cutId, label: `Разрешить ${moreRevisions("ru", ceiling)} плана: пауза снимется` },
    { id: splitId, label: input.pipeline ? "Разбить карточку: планировщик разделит её на 2–4 меньших" : "Разбить карточку: при исчерпанном пределе она будет на паузе, менеджер разобьёт её на меньшие вручную" },
  ] : [
    { id: cutId, label: `Allow ${moreRevisions("en", ceiling)}: lift the hold` },
    { id: splitId, label: input.pipeline ? "Split the card: the planner splits it into 2–4 smaller cards" : "Split the card: hold it if the revision limit has been reached. The manager splits it into smaller cards manually" },
  ];
  if (input.reduceId) options.push({ id: input.reduceId, label: language === "ru" ? "Режем: оставить минимум" : "Cut: keep the minimum" });
  if (input.cancelId) options.push({ id: input.cancelId, label: language === "ru" ? "Не делаем: закрыть карточку" : "Do not do: close the card" });
  assertNotPlanApproval(prompt, options.map(({ label }) => label), key, true);
  return { prompt, options };
}

/** Refresh only pending system questions still linked to their original tracker and plan lineage. */
export function refreshIterationQuestionCopy(db: Database, scope?: { projectId: string } | { taskId: string }, snapshots?: OracleSnapshot[]): string[] {
  if (!db.prepare<[], {name: string}>("PRAGMA table_info(plan_iteration_holds)").all().some(column => column.name === "origin_version")) return [];
  const hasRetired = db.prepare<[], {name: string}>("PRAGMA table_info(plan_iteration_holds)").all().some(column => column.name === "retired");
  const rows = db.prepare<unknown[], {
    id: string; payload: string; taskId: string; key: string; language: OwnerLanguage; used: number;
    ceiling: number; limit: number; cutId: string; splitId: string; reduceId: string | null; cancelId: string | null; origin: number;
  }>(`SELECT q.id, q.payload, t.id AS taskId, p.prefix || '-' || t.number AS key, p.owner_language AS language,
      plan.version-h.origin_version AS used, COALESCE(p.max_plan_iterations,h.plan_limit) AS ceiling,
      MAX(COALESCE(p.max_plan_iterations,h.plan_limit), COALESCE((
        SELECT MAX(a.allowance) FROM plan_iteration_holds a
        WHERE a.task_id=h.task_id AND a.project_id=h.project_id AND ${hasRetired ? "a.retired=0 AND " : ""}a.origin_version=h.origin_version
          AND a.blocked_version<=plan.version
      ),0)) AS "limit", h.cut_option_id AS cutId, h.split_option_id AS splitId, h.reduce_option_id AS reduceId, h.cancel_option_id AS cancelId, h.origin_version AS origin
    FROM plan_iteration_holds h JOIN task_questions q ON q.id=h.question_id
    JOIN tasks t ON t.id=h.task_id AND t.project_id=h.project_id
    JOIN projects p ON p.id=t.project_id
    JOIN task_plans plan ON plan.task_id=t.id
    WHERE h.choice IS NULL AND h.terminal_outcome IS NULL ${hasRetired ? "AND h.retired=0" : ""} AND h.origin_version=COALESCE((SELECT MAX(r.reset_version) FROM plan_iteration_holds r WHERE r.task_id=h.task_id AND r.terminal_outcome='reduce'),0) AND plan.version>=h.blocked_version ${!scope ? "" : "projectId" in scope ? "AND h.project_id=?" : "AND h.task_id=?"}`)
    .all(...(!scope ? [] : ["projectId" in scope ? scope.projectId : scope.taskId]));
  const changed: string[] = [];
  const save = db.prepare("UPDATE task_questions SET payload=? WHERE id=?");
  for (const row of rows) {
    const question = questionSchema.parse(JSON.parse(row.payload));
    if (!isQuestionOpen(question) || question.answeredBy) continue;
    const copy = iterationQuestionCopy({ ...row, pipeline: pipelineRun(db, row.taskId) !== null });
    if (question.prompt === copy.prompt && JSON.stringify(question.options) === JSON.stringify(copy.options)) continue;
    const next = questionSchema.parse({ ...question, ...copy, revision: question.revision + 1, updatedAt: new Date().toISOString() });
    save.run(JSON.stringify(next), row.id);
    if (snapshots) { const snapshot = captureOracle(db, next); if (snapshot) snapshots.push(snapshot); }
    changed.push(row.taskId);
  }
  return changed;
}

export function iterationDecisionCopy(language: OwnerLanguage, choice: "cut" | "split" | "grant", additional: number, allowance: number | null, origin = 0): string {
  if (language === "ru") {
    if (choice === "split") return "Предел правок: разбить карточку.";
    return `Предел правок: разрешено внести ${moreRevisions("ru", additional)} (до ${allowance} с ${origin === 0 ? "первой версии" : `версии ${origin}`}).`;
  }
  if (choice === "split") return "Plan iteration limit: split the card.";
  return `Plan iteration limit: allowed ${additional} more plan ${additional === 1 ? "version" : "versions"} (up to ${allowance} since ${origin === 0 ? "the first version" : `version ${origin}`}).`;
}
