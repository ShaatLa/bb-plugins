import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { RECAP_WAITING, UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { recapGateHold } from "../plans/recap-gate";
import { activeStart, cardFacts, unfinishedPredecessors } from "../schedule/store";
import { effectiveInProgressStatus } from "../shared/workflow-policy";
import { unsettledQueueDelivery } from "./queue-starts";
import { currentStay, queuePhase, zoneOf } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** How long an automatic send of one stay that definitely failed waits before the same stay is tried again. */
export const AUTO_RETRY_MS = 5 * 60_000;

/**
 * Why a card may not be started automatically right now, from Work Board's own records; null when nothing holds it back. Every check here is one the manual Start makes (queue phase, closure,
 * blockers, the owner's Recap approval, a scheduled start, an unresolved or already sent start) plus the two an automatic start adds: an applied pause and an open owner question.
 */
export function autoCardBlock(db: Database, tasks: TasksApiStore["tasks"], taskId: string, options: { nowMs?: number } = {}): string | null {
  const nowMs = options.nowMs ?? Date.now();
  const card = cardFacts(db, taskId);
  if (!card) return "the card does not exist";
  if (card.archived || card.closed) return "the card is closed or archived";
  const status = db.prepare<[string], { status: string }>("SELECT status FROM tasks WHERE id=?").get(taskId)!.status;
  if (queuePhase(zoneOf(db, card.projectId), status) !== "pre") return "the card is already in work";
  if (unfinishedPredecessors(db, taskId).length) return "the card is blocked by an unfinished predecessor";
  if (recapGateHold(db, tasks, taskId)) return "the owner's Recap approval holds the card back";
  const scheduled = activeStart(db, taskId);
  if (scheduled) return "the card has a scheduled or unresolved start";
  if (unsettledQueueDelivery(db, taskId)) return "a start of the card to a session is not settled";
  const stay = currentStay(db, taskId)?.stay;
  // A send of this very stay that definitely failed before anything was delivered is not tried again at once: it is tried again after a pause or in a new stay.
  const failed = stay ? db.prepare<[string, string], { updated_at: string }>("SELECT updated_at FROM queue_starts WHERE task_id=? AND stay=? AND origin='auto' AND state='failed' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(taskId, stay) : undefined;
  if (failed && Date.parse(failed.updated_at) > nowMs - AUTO_RETRY_MS) return "the last automatic send of this stay failed; it is tried again after a pause";
  if (stay && db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM queue_starts WHERE task_id=? AND stay=? AND state='sent'").get(taskId, stay)) return "the card was already started in this stay";
  if (db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM task_pauses WHERE task_id=? AND applied=1 AND signal<>'held' AND (until IS NULL OR until>?) LIMIT 1").get(taskId, new Date(nowMs).toISOString())) return "the card is paused";
  if (db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM tasks t WHERE t.id=? AND (EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id=t.id AND ${UNANSWERED_QUESTION}) OR ${RECAP_WAITING})`).get(taskId)) return "the card waits for an owner decision";
  const task = tasks.getTask(taskId), project = task && tasks.getProject(task.projectId), target = project && effectiveInProgressStatus(project);
  if (task && target && tasks.planGate(task, target)) return "the card's plan is not approved";
  return null;
}
