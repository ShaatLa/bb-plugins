import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskQuestion } from "../shared/contract";
import { closedSql } from "./status-sql";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
/** The author label of a verified Oracle answer; reserved, so a generic answer call can never write it. */
export const ORACLE_AUTHOR = "Oracle";
/** The line the answer's stored system comment carries; written by the server only, never accepted from a caller. */
export const ORACLE_ANSWER_SOURCE_LINE = "Answer source: oracle";
export const isReservedOracleName = (name: string | undefined | null) => typeof name === "string" && name.trim().toLowerCase() === "oracle";

/** Open questions of a card whose exact current revision Oracle holds (delivery pending or assigned). */
export function oracleHeldIds(db: Database, taskId: string): Set<string> {
  return new Set(db.prepare<[string], { id: string }>(`SELECT r.question_id AS id FROM oracle_routes r JOIN task_questions q ON q.id=r.question_id
    WHERE r.task_id=? AND r.state IN ('pending','assigned') AND r.revision=json_extract(q.payload,'$.revision')
      AND r.tracker_id=(SELECT t.project_id FROM tasks t WHERE t.id=r.task_id)`).all(taskId).map(row => row.id));
}

/** The route of a question for the card view: the live assignee while it holds the question, or the Oracle answer it gave. */
export function oracleView(db: Database, question: Pick<TaskQuestion, "id" | "revision" | "answeredBy">): { state: "pending" | "assigned" | "answered"; threadId: string } | undefined {
  const row = db.prepare<[string], { revision: number; state: string; thread_id: string }>("SELECT revision, state, thread_id FROM oracle_routes WHERE question_id=?").get(question.id);
  if (!row || row.revision !== question.revision) return undefined;
  if (row.state === "pending" || row.state === "assigned") return { state: row.state, threadId: row.thread_id };
  if (row.state === "answered" && question.answeredBy === ORACLE_AUTHOR) return { state: "answered", threadId: row.thread_id };
  return undefined;
}

/**
 * Whether this answer is a verified Oracle answer: written by the server at this exact revision (the route row stores it, outside the exported
 * records) under the reserved author. A comment or an imported archive that only claims it proves nothing.
 */
export function oracleAnswerProven(db: Database, question: Pick<TaskQuestion, "id" | "revision" | "answeredBy">): boolean {
  if (question.answeredBy !== ORACLE_AUTHOR) return false;
  const row = db.prepare<[string], { answered_revision: number | null }>("SELECT answered_revision FROM oracle_routes WHERE question_id=?").get(question.id);
  return row?.answered_revision === question.revision;
}

/**
 * True when this session is the configured Oracle of a card's tracker and is still authorized for the question's current revision: it holds the open
 * question, or it saved the answer at this revision and the binding, mode, generation and card still stand. The CLI points such a session to the tool.
 */
export function oracleHoldsFor(db: Database, threadId: string, questionId: string): boolean {
  return Boolean(db.prepare<[string, string], { one: number }>(`SELECT 1 AS one FROM oracle_routes r JOIN task_questions q ON q.id=r.question_id
    JOIN oracle_settings s ON s.tracker_id=r.tracker_id AND s.thread_id=r.thread_id AND s.bb_project_id=r.bb_project_id AND s.mode='autonomous' AND s.generation=r.generation
    JOIN tasks t ON t.id=q.task_id AND t.project_id=r.tracker_id AND t.archived_at IS NULL
    JOIN projects pr ON pr.id=t.project_id AND NOT ${closedSql("t", "pr")}
    WHERE r.question_id=? AND r.thread_id=? AND r.revision=json_extract(q.payload,'$.revision')
      AND (r.state IN ('pending','assigned') OR (r.state='answered' AND r.answered_revision=r.revision))`).get(questionId, threadId));
}
