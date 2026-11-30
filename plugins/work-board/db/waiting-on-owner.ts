
// What the owner is waited on for: open, minus the checks held back by an earlier failed check.
export { WAITING_ON_OWNER_SQL as UNANSWERED_QUESTION } from "../shared/questions";
import { WAITING_ON_OWNER_SQL as UNANSWERED_QUESTION } from "../shared/questions";
import { isClosedIn } from "./status-sql";
/** The plan is approved, has a Recap, and its current revision is not acknowledged, in a project with strict planning: the owner is waited on to read it. */
export const RECAP_WAITING = `EXISTS (SELECT 1 FROM task_plans rp WHERE rp.task_id = t.id AND rp.approved_version IS NOT NULL AND TRIM(COALESCE(rp.recap_body, '')) <> '' AND rp.recap_ack_revision IS NOT rp.recap_revision AND (SELECT strict_planning FROM projects rpr WHERE rpr.id = t.project_id) = 'on')`;
export const NEWEST_UNANSWERED = `(SELECT MAX(at) FROM (
  SELECT json_extract(q.payload, '$.createdAt') AS at FROM task_questions q WHERE q.task_id = t.id AND ${UNANSWERED_QUESTION}
  UNION ALL SELECT COALESCE(rp.recap_updated_at, rp.updated_at) AS at FROM task_plans rp WHERE rp.task_id = t.id AND ${RECAP_WAITING}))`;
export const WAITING_ON_OWNER = `t.archived_at IS NULL
  AND NOT ${isClosedIn("t")} AND (EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id = t.id AND ${UNANSWERED_QUESTION}) OR ${RECAP_WAITING})`;
