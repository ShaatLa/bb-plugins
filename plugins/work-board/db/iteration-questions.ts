import { isClosedIn } from "./status-sql";

export const NOT_ITERATION_QUESTION = `NOT EXISTS (SELECT 1 FROM plan_iteration_holds h WHERE h.question_id=q.id)`;

/** A local limit question is visible while its hold belongs to the current plan and still applies.
 * Answered questions are history. The caller aliases task_questions as q.
 */
export const VISIBLE_ITERATION_QUESTION = `NOT EXISTS (
  SELECT 1 FROM plan_iteration_holds h WHERE h.question_id=q.id AND json_extract(q.payload, '$.withdrawnAt') IS NULL AND h.choice IS NULL AND h.terminal_outcome IS NULL AND h.retired=0
  AND NOT EXISTS (
    SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id JOIN task_plans plan ON plan.task_id=t.id
    WHERE t.id=h.task_id AND t.project_id=h.project_id AND t.archived_at IS NULL AND NOT ${isClosedIn("t")}
      AND p.planning<>'off' AND p.strict_planning='on' AND p.max_plan_iterations IS NOT NULL
      AND h.origin_version=COALESCE((SELECT MAX(r.reset_version) FROM plan_iteration_holds r WHERE r.task_id=h.task_id AND r.terminal_outcome='reduce'),0) AND plan.version>=h.blocked_version
      AND plan.version-h.origin_version >= MAX(p.max_plan_iterations, COALESCE((
        SELECT MAX(a.allowance) FROM plan_iteration_holds a
        WHERE a.task_id=h.task_id AND a.project_id=h.project_id AND a.retired=0 AND a.origin_version=h.origin_version
          AND a.blocked_version<=plan.version
      ),0))
  )
)`;
