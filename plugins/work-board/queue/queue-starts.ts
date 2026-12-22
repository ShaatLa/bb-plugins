import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { currentStay } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type QueueStartState = "sending" | "sent" | "failed" | "unknown";
export interface QueueStartRow {
  id: string; task_id: string; project_id: string; stay: string; thread_id: string; state: QueueStartState; marker: string; actor: string; error: string | null;
  surfaced: number; attempted_at: string; created_at: string; updated_at: string;
  /** `auto` for a start the dispatcher claimed; null for a manual one or a row written before the dispatcher existed. */
  origin: string | null;
  /** The delivery hold: `open` from the claim until the exact input is proven terminal (or the send is definitely not sent), `closed` after; null on a row written before holds existed. */
  hold: "open" | "closed" | null;
  /** The identity of the exact input once the host shows it: the queued row the send created, the client request it became and the turn that accepted it. */
  queued_message_id: string | null; request_id: string | null; turn_id: string | null;
  /** When the host acknowledged the send, written the moment the answer arrived and independent of any later local write: an acknowledged dispatch is never declared not sent. */
  acked_at: string | null;
  /** When the sweep last looked at this hold, so every hold is visited in turn. */
  checked_at: string | null;
  /** The card's status revision when this start was claimed. */
  status_revision: number;
}

export const queueStartMarker = (id: string) => `<!-- work-board-queue-start:${id} -->`;

/** A start still `sending` at startup lost its outcome: it is `unknown`, never sent again by itself, and found by its marker (executor-start.ts). Its hold stays open. */
export function recoverQueueStarts(db: Database): number {
  return db.prepare<[string]>("UPDATE queue_starts SET state='unknown', error='the send was interrupted by a restart, so it is not known whether the session got it', updated_at=? WHERE state='sending'").run(new Date().toISOString()).changes;
}

/** The start of the card that is in flight (`sending` or `unknown`), in any stay. */
export const inFlightQueueStart = (db: Database, taskId: string) =>
  db.prepare<[string], QueueStartRow>("SELECT * FROM queue_starts WHERE task_id=? AND state IN ('sending','unknown')").get(taskId);

/** A sent start whose delivery hold is still open: the send was accepted, but the exact input is not yet proven terminal. */
export const heldQueueStart = (db: Database, taskId: string) =>
  db.prepare<[string], QueueStartRow>("SELECT * FROM queue_starts WHERE task_id=? AND state='sent' AND hold='open' ORDER BY created_at DESC LIMIT 1").get(taskId);

/**
 * The one lookup for a card's unsettled delivery to a session, keyed by the immutable task id and independent of the card's current tracker, destination and queue stay: a sending or
 * unknown attempt, or an accepted send whose hold is open. Every claim, launch admission, schedule write and Spawn Gate read asks it.
 */
export const unsettledQueueDelivery = (db: Database, taskId: string): QueueStartRow | undefined => inFlightQueueStart(db, taskId) ?? heldQueueStart(db, taskId);

/** Why a card's unsettled delivery stops a new start, in the words a refusal uses. */
export function unsettledText(row: QueueStartRow, key: string): string {
  if (row.state === "sending") return `a start for ${key} to ${row.thread_id} is in progress`;
  if (row.state === "unknown") return `a start for ${key} to ${row.thread_id} has an unknown outcome: check that session, then run bb work-board start ${key} --resolve sent|not-sent`;
  return `a start for ${key} to ${row.thread_id} was sent; its exact input is not yet confirmed finished: bb work-board start ${key} --resolve sent rechecks it`;
}

/** Whether a start to the lead `threadId` that is not for `exceptTaskId` still holds that lead's work, before its link exists: in flight, or sent with the hold open. */
export const leadDeliveryHeld = (db: Database, threadId: string, exceptTaskId: string, projectId?: string): QueueStartRow | undefined =>
  db.prepare<[string, string, string | null, string | null], QueueStartRow>(
    "SELECT * FROM queue_starts WHERE thread_id=? AND task_id<>? AND (? IS NULL OR project_id=?) AND (state IN ('sending','unknown') OR (state='sent' AND hold='open')) ORDER BY created_at LIMIT 1").get(threadId, exceptTaskId, projectId ?? null, projectId ?? null);

/**
 * Why a scheduled start cannot be set or changed now: the card has a start to a session in flight, unconfirmed or still held, or already sent in the
 * stay it is queued in. The two paths launch a card once, one way.
 */
export function queueStartBlocksSchedule(db: Database, taskId: string, key: string): string | undefined {
  const live = unsettledQueueDelivery(db, taskId);
  if (live) return `${unsettledText(live, key)}; a scheduled start cannot be set meanwhile`;
  const stay = currentStay(db, taskId)?.stay;
  const sent = stay ? db.prepare<[string, string], QueueStartRow>("SELECT * FROM queue_starts WHERE task_id=? AND stay=? AND state='sent'").get(taskId, stay) : undefined;
  return sent ? `${key} was already started in ${sent.thread_id}; a scheduled start cannot be set for it` : undefined;
}
