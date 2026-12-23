import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { openGateAttemptOf } from "../active-limit/gate-store";
import { openReservationOf } from "../active-limit/store";
import { OWNER_QUESTION, RECAP_WAITING, UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { CRITICAL_WAITING } from "../triage/store";
import { recapGateHold } from "../plans/recap-gate";
import { activeStart, cardFacts, latestAutoUnassignedForStay, unfinishedPredecessors } from "../schedule/store";
import { unsettledQueueDelivery } from "./queue-starts";
import { currentStay, queuePhase, zoneOf } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** How long an automatic send of one stay that definitely failed waits before the same stay is tried again. */
export const AUTO_RETRY_MS = 5 * 60_000;
/** Minimum cooldown before retrying a retryable automatic unassigned launch refusal on the same stay. */
export const AUTO_UNASSIGNED_RETRY_MS = 60_000;

export const hasCurrentLead = (db: Database, taskId: string): boolean =>
  Boolean(db.prepare<[string], { one: number }>("SELECT 1 AS one FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0 LIMIT 1").get(taskId));

/**
 * Why an unassigned (`START_QUEUE`) card is skipped as a candidate for automatic lead launch, allowing later unassigned rows
 * to become the head instead. Exempts `recapGateHold` and `RECAP_WAITING`. Does not skip launching/reconcile/refusal holds
 * (those retain their place as the unassigned head).
 */
export function unassignedCandidateSkip(db: Database, taskId: string, options: { nowMs?: number } = {}): string | null {
  const nowMs = options.nowMs ?? Date.now();
  const card = cardFacts(db, taskId);
  if (!card) return "the card does not exist";
  if (card.archived || card.closed) return "the card is closed or archived";
  const status = db.prepare<[string], { status: string }>("SELECT status FROM tasks WHERE id=?").get(taskId)!.status;
  if (queuePhase(zoneOf(db, card.projectId), status) !== "pre") return "the card is already in work";
  if (hasCurrentLead(db, taskId)) return "the card already has a lead";
  if (unfinishedPredecessors(db, taskId).length) return "the card is blocked by an unfinished predecessor";
  if (db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM task_pauses WHERE task_id=? AND applied=1 AND signal<>'held' AND (until IS NULL OR until>?) LIMIT 1").get(taskId, new Date(nowMs).toISOString())) return "the card is paused";
  if (db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM task_questions q WHERE q.task_id=? AND ${UNANSWERED_QUESTION}`).get(taskId)) return "the card waits for a decision";
  if (db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM tasks t WHERE t.id=? AND ${CRITICAL_WAITING}`).get(taskId)) return "the card waits for an owner decision";
  if (db.prepare<[string], { one: number }>("SELECT 1 AS one FROM scheduled_starts WHERE task_id=? AND state='scheduled' LIMIT 1").get(taskId)) return "the card is scheduled for another start";
  return null;
}

export type UnassignedHeadHold =
  | { kind: "launching"; startId: string; launchId: string | null }
  | { kind: "reconcile"; detail: string; ref: string }
  | { kind: "retry_wait"; retryAfter: string; retryAfterMs: number; reason: string }
  | { kind: "refused"; reason: string };

/** Hold or cooldown state on an unassigned head (retains its place in the queue; later unassigned rows cannot pass it). */
export function unassignedHeadHold(db: Database, taskId: string, stay: string | null, nowMs = Date.now()): UnassignedHeadHold | null {
  const active = activeStart(db, taskId);
  if (active?.state === "launching") {
    return { kind: "launching", startId: active.id, launchId: active.launchId };
  }
  const gate = openGateAttemptOf(db, taskId);
  if (active?.state === "unknown" || gate) {
    const refParts = [
      gate ? `attempt ${gate.attemptId}` : undefined,
      active?.launchId ? `launch ${active.launchId}` : undefined,
      (active?.threadId ?? gate?.threadId) ? `child ${active?.threadId ?? gate?.threadId}` : undefined,
    ].filter(Boolean);
    const ref = refParts.join(", ") || active?.id || "unresolved launch";
    const reason = active?.autoAttachBlocked ?? gate?.pendingReason ?? active?.error ?? "launch outcome is pending reconciliation";
    return { kind: "reconcile", ref, detail: `${ref}: ${reason}` };
  }
  const reservation = openReservationOf(db, taskId);
  if (reservation) {
    return { kind: "reconcile", ref: `reservation ${reservation.id}`, detail: `reservation ${reservation.id}: ${reservation.state}` };
  }
  const delivery = unsettledQueueDelivery(db, taskId);
  if (delivery) {
    return { kind: "reconcile", ref: `delivery ${delivery.id}`, detail: `delivery ${delivery.id} to ${delivery.thread_id} is ${delivery.state}` };
  }
  if (stay !== null) {
    const last = latestAutoUnassignedForStay(db, taskId, stay);
    if (last?.state === "refused") {
      const reason = last.error ?? last.reasonCode ?? "refused";
      if (last.retryAfter === null) return { kind: "refused", reason };
      const retryAfterMs = Date.parse(last.retryAfter);
      if (Number.isFinite(retryAfterMs) && nowMs < retryAfterMs) {
        return { kind: "retry_wait", retryAfter: last.retryAfter, retryAfterMs, reason };
      }
    }
  }
  return null;
}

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
  if (db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM tasks t WHERE t.id=? AND (EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id=t.id AND ${OWNER_QUESTION}) OR ${RECAP_WAITING} OR ${CRITICAL_WAITING})`).get(taskId)) return "the card waits for an owner decision";
  // Pending but not the owner's: Oracle holds the open decision, and the start still waits for it.
  if (db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM task_questions q WHERE q.task_id=? AND ${UNANSWERED_QUESTION}`).get(taskId)) return "the card waits for an Oracle decision";
  return null;
}
