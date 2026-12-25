import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskQuestion } from "../shared/contract";
import { closedSql } from "./status-sql";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
/** The author label of a verified Oracle answer; reserved, so a generic answer call can never write it. */
export const ORACLE_AUTHOR = "Oracle";
/** The line the answer's stored system comment carries; written by the server only, never accepted from a caller. */
export const ORACLE_ANSWER_SOURCE_LINE = "Answer source: oracle";
export const isReservedOracleName = (name: string | undefined | null) => typeof name === "string" && name.trim().toLowerCase() === "oracle";

/**
 * The one binding of each card, which every authority check reads: the settings' thread for the permanent type, the card's own session for
 * the per-card type. A per-card binding without a session yet has an empty thread: a route waiting for its start holds the same, and no
 * caller can match it.
 */
export const ORACLE_BINDINGS = `(SELECT t.id AS task_id, s.tracker_id,
    CASE WHEN s.session_type='card' THEN s.card_project_id ELSE s.bb_project_id END AS bb_project_id,
    CASE WHEN s.session_type='card' THEN COALESCE(os.thread_id, '') ELSE s.thread_id END AS thread_id,
    s.mode, s.generation, s.session_type, s.card_tier, s.card_reasoning
  FROM oracle_settings s JOIN tasks t ON t.project_id=s.tracker_id
  LEFT JOIN oracle_sessions os ON s.session_type='card' AND os.task_id=t.id AND os.tracker_id=s.tracker_id AND os.bb_project_id=s.card_project_id)`;

/** The card's own Oracle where the settings point now, for the card view. */
export function cardOracleThread(db: Database, taskId: string): string | undefined {
  return db.prepare<[string], { thread_id: string }>(`SELECT thread_id FROM ${ORACLE_BINDINGS} WHERE task_id=? AND session_type='card' AND thread_id<>''`).get(taskId)?.thread_id;
}

/** When the host says a session began and ended, in epoch milliseconds. */
export type OracleHostTimes = { createdAt?: number | null; archivedAt?: number | null; deletedAt?: number | null };

/** The card's own Oracle sessions, oldest first: history that outlives the binding and never makes the session a worker of the card. */
export function cardOracleHistory(db: Database, taskId: string): { threadId: string; startedAt: string; endedAt: string | null }[] {
  return db.prepare<[string], { threadId: string; startedAt: string; endedAt: string | null }>(
    "SELECT thread_id AS threadId, started_at AS startedAt, ended_at AS endedAt FROM card_oracle_history WHERE task_id=? ORDER BY started_at, thread_id").all(taskId);
}

export function openOracleHistoryThreads(db: Database): string[] {
  return db.prepare<[], { thread_id: string }>("SELECT thread_id FROM card_oracle_history WHERE ended_at IS NULL").all().map(row => row.thread_id);
}

export const isOracleSession = (db: Database, threadId: string): boolean => Boolean(db.prepare<[string], { one: number }>("SELECT 1 AS one FROM card_oracle_history WHERE thread_id=?").get(threadId));

/** A card's own Oracle is never a worker, of its own card or another. */
export function assertNotOracleSession(db: Database, threadId: string): void {
  if (isOracleSession(db, threadId)) throw new Error(`${threadId} is a card's own Oracle: it cannot be attached, assigned or sent to a card`);
}

/** A card deleted meanwhile adds nothing. */
export function insertOracleHistory(db: Database, threadId: string, taskId: string, startedAt: string): void {
  db.prepare("INSERT INTO card_oracle_history (thread_id, task_id, started_at) SELECT ?, id, ? FROM tasks WHERE id=? ON CONFLICT(thread_id) DO NOTHING").run(threadId, startedAt, taskId);
}

/**
 * The only change of a record after its insert. The host's start replaces the local one; a session that is `gone` with no host time ends
 * `now`. An end is never before the real one, so the earliest stands: archiving a restored chat again adds no time. Returns the card when
 * the record changed.
 */
export function settleOracleHistory(db: Database, threadId: string, host: OracleHostTimes, gone: boolean, now: string): string | undefined {
  const row = db.prepare<[string], { task_id: string; started_at: string; ended_at: string | null }>("SELECT task_id, started_at, ended_at FROM card_oracle_history WHERE thread_id=?").get(threadId);
  if (!row) return undefined;
  const hostEnd = host.archivedAt ?? host.deletedAt;
  const startedAt = host.createdAt != null ? new Date(host.createdAt).toISOString() : row.started_at;
  const seen = hostEnd != null ? new Date(hostEnd).toISOString() : gone ? now : null;
  const endedAt = row.ended_at !== null && (seen === null || row.ended_at < seen) ? row.ended_at : seen;
  if (startedAt === row.started_at && endedAt === row.ended_at) return undefined;
  db.prepare("UPDATE card_oracle_history SET started_at=?, ended_at=? WHERE thread_id=?").run(startedAt, endedAt, threadId);
  return row.task_id;
}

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
 * True when this session is the bound Oracle of a card and is still authorized for the question's current revision: it holds the open
 * question, or it saved the answer at this revision and the binding, mode, generation and card still stand. The CLI points such a session to the tool.
 */
export function oracleHoldsFor(db: Database, threadId: string, questionId: string): boolean {
  return Boolean(db.prepare<[string, string], { one: number }>(`SELECT 1 AS one FROM oracle_routes r JOIN task_questions q ON q.id=r.question_id
    JOIN ${ORACLE_BINDINGS} s ON s.task_id=r.task_id AND s.tracker_id=r.tracker_id AND s.thread_id=r.thread_id AND s.bb_project_id=r.bb_project_id AND s.mode='autonomous' AND s.generation=r.generation
    JOIN tasks t ON t.id=q.task_id AND t.project_id=r.tracker_id AND t.archived_at IS NULL
    JOIN projects pr ON pr.id=t.project_id AND NOT ${closedSql("t", "pr")}
    WHERE r.question_id=? AND r.thread_id=? AND r.revision=json_extract(q.payload,'$.revision')
      AND (r.state IN ('pending','assigned') OR (r.state='answered' AND r.answered_revision=r.revision))`).get(questionId, threadId));
}
