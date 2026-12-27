import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { VISIBLE_ITERATION_QUESTION } from "../db/iteration-questions";
import { questionSchema } from "../shared/contract";

/** Historical answers without an unambiguous revision audit are left in question history. */
export function decisionContext(bb: BbPluginApi, store: Pick<TasksApiStore, "tasks">, taskId: string) {
  const task = store.tasks.getTask(taskId);
  if (!task) throw new Error("Task not found");
  const db = bb.storage.database();
  const decisions = store.tasks.listDecisions(taskId).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const latest = decisions.at(-1);
  const answers: { questionId: string; text: string; author: string; time: string; revision: number; auditId: string }[] = [];
  const rows = db.prepare<[string], { payload: string }>(`SELECT q.payload FROM task_questions q WHERE q.task_id=? AND ${VISIBLE_ITERATION_QUESTION}`).all(taskId);
  const answered = rows.flatMap((row) => {
    const q = questionSchema.parse(JSON.parse(row.payload));
    if (!q.answeredBy || q.withdrawnAt || q.supersededBy) return [];
    const owner = ["You", "Owner", "Owner app"].includes(q.answeredBy);
    const delegated = /^agent \(thr_[\w-]+\) for the owner$/.test(q.answeredBy);
    return owner || delegated ? [{ q, delegated, answeredBy: q.answeredBy, marker: `Question ID: ${q.id}; revision: ${q.revision}` }] : [];
  });
  const comments = answered.length ? store.tasks.listSystemCommentsEndingWith(taskId, answered.map(entry => entry.marker)) : [];
  for (const { q, delegated, answeredBy, marker } of answered) {
    const text = [...q.options.filter(o => q.selectedOptionIds.includes(o.id)).map(o => o.label), ...(q.answerText ? [q.answerText] : [])].join("; ");
    const prefix = `Question: ${q.prompt}\nAnswer: ${text}`;
    const audits = comments.filter(c => c.authorName === answeredBy && c.body.split("\n").at(-1) === marker);
    if (audits.length !== 1) continue;
    const audit = audits[0]!;
    const isIteration = Boolean(db.prepare<[string, number]>("SELECT 1 FROM plan_iteration_holds h JOIN plan_iteration_notices n ON n.hold_id=h.id WHERE h.question_id=? AND n.question_revision=? AND n.decider='owner'").get(q.id, q.revision)) || audit.body === `Plan iteration limit: the owner replaced the Oracle answer with the same choice; nothing is applied again.\n${marker}`;
    const tail = audit.body.startsWith(prefix + "\n") ? audit.body.slice(prefix.length + 1).split("\n") : [];
    if (delegated) {
      const expected = `Answered by @thread:${answeredBy.slice(7, -15)} for the owner`;
      if (tail[0] !== expected || tail[1] !== "Owner request:" || tail.slice(2, -1).some(line => !line.startsWith("> "))) continue;
    } else if (!isIteration && ![marker, `Owner replaced the Oracle answer with the same choice\n${marker}`, `Owner replaced the Oracle answer with the same choice\nOwner notice: none\n${marker}`].includes(tail.join("\n"))) continue;
    if (!text || Number.isNaN(Date.parse(audit.createdAt))) continue;
    answers.push({ questionId: q.id, text, author: answeredBy, time: audit.createdAt, revision: q.revision, auditId: audit.id });
  }
  answers.sort((a, b) => a.time.localeCompare(b.time) || a.auditId.localeCompare(b.auditId));
  const answer = answers.at(-1);
  return {
    latestDecision: latest ? { id: latest.id, text: latest.body, author: latest.authorName, time: latest.createdAt } : null,
    latestOwnerAnswer: answer ? { questionId: answer.questionId, text: answer.text, author: answer.author, time: answer.time, revision: answer.revision } : null,
    earlierDecisionCount: Math.max(0, decisions.length - 1), earlierOwnerAnswerCount: Math.max(0, answers.length - 1),
    decisionHistoryCommand: `bb work-board decision list ${task.key} --json`, ownerAnswerHistoryCommand: `bb work-board question list ${task.key} --json`,
  };
}
