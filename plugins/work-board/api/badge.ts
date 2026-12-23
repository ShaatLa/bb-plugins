import { UNANSWERED_QUESTION, WAITING_ON_OWNER } from "../db/waiting-on-owner";
import { inProject, isClosedIn, reviewSql } from "../db/status-sql";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BadgeCriterion } from "../shared/badge";

const LIVE = `t.archived_at IS NULL`;
const ACTIVE = `${LIVE} AND NOT ${isClosedIn("t")}`;
const UNANSWERED = `EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id = t.id AND ${UNANSWERED_QUESTION})`;

const QUERIES: Record<BadgeCriterion, string> = {
  open: ACTIVE,
  waiting_on_owner: WAITING_ON_OWNER,
  // The project's review status; an explicit null policy value counts nothing.
  in_review: `${LIVE} AND ${inProject("t", (proj) => `COALESCE(t.status = ${reviewSql(proj)}, 0)`)}`,
  needs_answer: `${ACTIVE} AND ${UNANSWERED}`,
  failed_thread: `${ACTIVE} AND EXISTS (SELECT 1 FROM task_threads l WHERE l.task_id = t.id AND l.live_status = 'failed')`,
};

/** Distinct task ids per selected criterion, plus their union size. */
export function navigationBadgeCounts(
  bb: BbPluginApi,
  criteria: readonly BadgeCriterion[],
): { count: number; counts: Partial<Record<BadgeCriterion, number>> } {
  const db = bb.storage.database();
  const union = new Set<string>();
  const counts: Partial<Record<BadgeCriterion, number>> = {};
  for (const criterion of criteria) {
    const matched = db.prepare<[], { id: string }>(`SELECT t.id FROM tasks t WHERE ${QUERIES[criterion]}`).all().map((row) => row.id);
    counts[criterion] = matched.length;
    for (const id of matched) union.add(id);
  }
  return { count: union.size, counts };
}
