
// What the owner is waited on for: open, minus the checks held back by an earlier failed check.
import { WAITING_ON_OWNER_SQL } from "../shared/questions";
import { VISIBLE_ITERATION_QUESTION } from "./iteration-questions";
/** Pending: every open question somebody waits on, whoever holds it (the owner or an Oracle session). */
export const UNANSWERED_QUESTION = `${WAITING_ON_OWNER_SQL} AND ${VISIBLE_ITERATION_QUESTION}`;
/** The exact current revision is routed to Oracle (delivery pending or assigned) under the card's current tracker. */
export const ORACLE_HELD = `EXISTS (SELECT 1 FROM oracle_routes orr WHERE orr.question_id = q.id AND orr.state IN ('pending', 'assigned')
  AND orr.revision = json_extract(q.payload, '$.revision') AND orr.tracker_id = (SELECT ot.project_id FROM tasks ot WHERE ot.id = q.task_id))`;
/** Owner action: a pending question the owner is the one to answer now. */
export const OWNER_QUESTION = `${UNANSWERED_QUESTION} AND NOT ${ORACLE_HELD}`;
import { isClosedIn } from "./status-sql";
import { CRITICAL_WAITING } from "../triage/store";
export const NEWEST_UNANSWERED = `(SELECT MAX(at) FROM (
  SELECT json_extract(q.payload, '$.createdAt') AS at FROM task_questions q WHERE q.task_id = t.id AND ${OWNER_QUESTION}
  UNION ALL SELECT rp.updated_at AS at FROM task_plans rp WHERE rp.task_id = t.id AND ${CRITICAL_WAITING}))`;
export const WAITING_ON_OWNER = `t.archived_at IS NULL
  AND NOT ${isClosedIn("t")} AND (EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id = t.id AND ${OWNER_QUESTION}) OR ${CRITICAL_WAITING})`;
