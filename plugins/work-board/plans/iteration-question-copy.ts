import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { questionSchema } from "../shared/contract";
import { assertNotPlanApproval, isQuestionOpen } from "../shared/questions";
import type { OwnerLanguage } from "../shared/project-settings";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
const russianCount = new Intl.PluralRules("ru");

function moreRevisions(language: OwnerLanguage, count: number): string {
  if (language === "en") return `${count} more ${count === 1 ? "revision" : "revisions"}`;
  const form = russianCount.select(count);
  return `ещё ${count} ${form === "one" ? "правку" : form === "few" ? "правки" : "правок"}`;
}


export function iterationQuestionCopy(input: {
  language: OwnerLanguage; key: string; used: number; ceiling: number; limit: number; cutId: string; splitId: string;
}) {
  const { language, key, used, ceiling, limit, cutId, splitId } = input;
  const effective = limit === ceiling ? "" : language === "ru" ? ` Текущий предел карточки — ${limit}.` : ` This card's current limit is ${limit}.`;
  const prompt = language === "ru"
    ? `Достигнут предел правок: использовано ${used} из ${ceiling} после первого одобрения.${effective} Задача, похоже, поставлена слишком крупно. Сократить объём или разбить карточку?`
    : `The revision limit was reached: ${used} of ${ceiling} ${ceiling === 1 ? "revision" : "revisions"} used since first approval.${effective} This task may be too large. Cut the scope or split the card?`;
  const options = language === "ru" ? [
    { id: cutId, label: `Сократить объём: пауза снимется, агенту разрешат ${moreRevisions("ru", ceiling)}, чтобы сузить задачу` },
    { id: splitId, label: "Разбить карточку: при исчерпанном пределе она будет на паузе, менеджер разобьёт её на меньшие вручную" },
  ] : [
    { id: cutId, label: `Cut the scope: lift the hold and allow ${moreRevisions("en", ceiling)} to narrow the task` },
    { id: splitId, label: "Split the card: hold it if the revision limit has been reached. The manager splits it into smaller cards manually" },
  ];
  assertNotPlanApproval(prompt, options.map(({ label }) => label), key, true);
  return { prompt, options };
}

/** Refresh only pending system questions still linked to their original tracker and plan lineage. */
export function refreshIterationQuestionCopy(db: Database, scope?: { projectId: string } | { taskId: string }): string[] {
  const rows = db.prepare<unknown[], {
    id: string; payload: string; taskId: string; key: string; language: OwnerLanguage; used: number;
    ceiling: number; limit: number; cutId: string; splitId: string;
  }>(`SELECT q.id, q.payload, t.id AS taskId, p.prefix || '-' || t.number AS key, p.owner_language AS language,
      plan.version-plan.first_approved_version AS used, COALESCE(p.max_plan_iterations,h.plan_limit) AS ceiling,
      MAX(COALESCE(p.max_plan_iterations,h.plan_limit), COALESCE((
        SELECT MAX(a.allowance) FROM plan_iteration_holds a
        WHERE a.task_id=h.task_id AND a.project_id=h.project_id AND a.first_approved_version=h.first_approved_version
          AND a.blocked_version<=plan.version
      ),0)) AS "limit", h.cut_option_id AS cutId, h.split_option_id AS splitId
    FROM plan_iteration_holds h JOIN task_questions q ON q.id=h.question_id
    JOIN tasks t ON t.id=h.task_id AND t.project_id=h.project_id
    JOIN projects p ON p.id=t.project_id
    JOIN task_plans plan ON plan.task_id=t.id AND plan.first_approved_version=h.first_approved_version
    WHERE h.choice IS NULL AND plan.version>=h.blocked_version ${!scope ? "" : "projectId" in scope ? "AND h.project_id=?" : "AND h.task_id=?"}`)
    .all(...(!scope ? [] : ["projectId" in scope ? scope.projectId : scope.taskId]));
  const changed: string[] = [];
  const save = db.prepare("UPDATE task_questions SET payload=? WHERE id=?");
  for (const row of rows) {
    const question = questionSchema.parse(JSON.parse(row.payload));
    if (!isQuestionOpen(question) || question.answeredBy) continue;
    const copy = iterationQuestionCopy(row);
    if (question.prompt === copy.prompt && JSON.stringify(question.options) === JSON.stringify(copy.options)) continue;
    const next = questionSchema.parse({ ...question, ...copy, revision: question.revision + 1, updatedAt: new Date().toISOString() });
    save.run(JSON.stringify(next), row.id);
    changed.push(row.taskId);
  }
  return changed;
}

export function iterationDecisionCopy(language: OwnerLanguage, choice: "cut" | "split" | "grant", additional: number, allowance: number | null): string {
  if (language === "ru") {
    if (choice === "split") return "Предел правок: разбить карточку.";
    return `Предел правок: ${choice === "cut" ? "сократить объём; " : ""}разрешено внести ${moreRevisions("ru", additional)} (до ${allowance} после первого одобрения).`;
  }
  if (choice === "split") return "Plan iteration limit: split the card.";
  return `Plan iteration limit: ${choice === "cut" ? "cut the scope; " : ""}allowed ${additional} more plan ${additional === 1 ? "version" : "versions"} (up to ${allowance} after first approval).`;
}
