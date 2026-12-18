import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { OPEN_QUESTION_SQL } from "../shared/questions";
import { NOT_ITERATION_QUESTION } from "../db/iteration-questions";
import { oracleHeldIds } from "../db/oracle-routes";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** The open owner decisions of a card: open questions whose kind is decision, or missing (read as decision). Oldest first. */
export function openDecisionIds(db: Database, taskId: string): string[] {
  return db
    .prepare<[string], { id: string }>(`SELECT q.id FROM task_questions q WHERE q.task_id = ? AND ${NOT_ITERATION_QUESTION} AND ${OPEN_QUESTION_SQL} AND COALESCE(json_extract(q.payload, '$.kind'), 'decision') = 'decision' ORDER BY q.id`)
    .all(taskId)
    .map((row) => row.id);
}

/**
 * The review a pause is bound to: the plan is in review and has a pending attempt that agrees with the head, that is the
 * same version and the same reviewer. Null when no review is waiting, or when the history and the head disagree.
 */
export interface ReviewBinding {
  /** The pending attempt's row id; a different one later means the review moved on. */
  attemptId: number;
  version: number;
  /** The reviewer thread; null when the owner reviews, which has nothing to wake. */
  reviewerThread: string | null;
}

export function reviewBinding(db: Database, taskId: string): ReviewBinding | null {
  const row = db
    .prepare<[string], { id: number; version: number; reviewer_thread: string | null }>(
      `SELECT r.id, r.version, r.reviewer_thread FROM task_plan_reviews r JOIN task_plans p ON p.task_id = r.task_id
       WHERE r.task_id = ? AND r.outcome = 'pending' AND p.state = 'in_review'
         AND r.version = p.version AND r.version = COALESCE(p.review_version, p.version)
         AND r.reviewer_kind = COALESCE(p.reviewer_kind, 'owner') AND r.reviewer_thread IS p.reviewer_thread
       ORDER BY r.id DESC LIMIT 1`,
    )
    .get(taskId);
  return row ? { attemptId: row.id, version: row.version, reviewerThread: row.reviewer_thread } : null;
}

/** A plan is paused when it is in review and its card has an open owner decision; derived, never stored. */
export const isPaused = (db: Database, taskId: string): boolean => reviewBinding(db, taskId) !== null && openDecisionIds(db, taskId).length > 0;

/** A paused review waits on Oracle only when every open decision is held by it; any owner-held one keeps the owner wording. */
export function pausedOnOracle(db: Database, taskId: string): boolean {
  const open = openDecisionIds(db, taskId);
  if (!open.length) return false;
  const oracle = oracleHeldIds(db, taskId);
  return open.every((id) => oracle.has(id));
}

/** Why a plan cannot go to review while the card has an open owner decision, or null. */
export function submitRefusal(db: Database, key: string, taskId: string): string | null {
  const [open] = openDecisionIds(db, taskId);
  if (!open) return null;
  // An Oracle assignment pauses the plan exactly as an owner wait does, but nobody is promised an owner reply.
  return oracleHeldIds(db, taskId).has(open) ? `${key} has an open decision waiting for Oracle (${open}); submit after it is answered.` : `${key} has an open owner decision (${open}); submit after it is answered.`;
}

/** Why a reviewer cannot approve or send feedback while the card has an open owner decision, or null. */
export function reviewerRefusal(db: Database, key: string, version: number, taskId: string): string | null {
  const [open] = openDecisionIds(db, taskId);
  if (!open) return null;
  const who = oracleHeldIds(db, taskId).has(open) ? "an open decision is waiting for Oracle" : "the owner has an open decision";
  return `${key} plan v${version}: review paused, ${who} (${open}). Wait for the message that it is settled, read the decisions on the card, then approve or send feedback.`;
}
