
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
/**
 * The plan is approved, has a Recap, and the owner has not decided on its current revision, in a project with strict planning: the owner is waited on.
 * Without the Recap gate a decision is the acknowledgement; with it only an explicit Approve counts (an older acknowledgement does not), and the owner is
 * not waited on while the plan is back in review or the Recap is owed a refresh. A standing request for changes to the current revision is the lead's turn, not his.
 * The same rule as `recapOf` in plans/store.ts.
 */
export const RECAP_WAITING = `EXISTS (SELECT 1 FROM task_plans rp JOIN projects rpr ON rpr.id = t.project_id WHERE rp.task_id = t.id AND rp.approved_version IS NOT NULL AND TRIM(COALESCE(rp.recap_body, '')) <> '' AND rpr.overview = 'on' AND rp.recap_changes_revision IS NOT rp.recap_revision AND (CASE WHEN rpr.require_recap_approval = 'on' THEN rp.recap_gate_approved_revision IS NOT rp.recap_revision AND rp.state = 'approved' AND rp.recap_refresh_required = 0 ELSE rp.recap_ack_revision IS NOT rp.recap_revision END))`;
export const NEWEST_UNANSWERED = `(SELECT MAX(at) FROM (
  SELECT json_extract(q.payload, '$.createdAt') AS at FROM task_questions q WHERE q.task_id = t.id AND ${OWNER_QUESTION}
  UNION ALL SELECT COALESCE(rp.recap_updated_at, rp.updated_at) AS at FROM task_plans rp WHERE rp.task_id = t.id AND ${RECAP_WAITING}
  UNION ALL SELECT rp.updated_at AS at FROM task_plans rp WHERE rp.task_id = t.id AND ${CRITICAL_WAITING}))`;
export const WAITING_ON_OWNER = `t.archived_at IS NULL
  AND NOT ${isClosedIn("t")} AND (EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id = t.id AND ${OWNER_QUESTION}) OR ${RECAP_WAITING} OR ${CRITICAL_WAITING})`;
