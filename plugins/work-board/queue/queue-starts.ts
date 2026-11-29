import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { currentStay } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type QueueStartState = "sending" | "sent" | "failed" | "unknown";
export interface QueueStartRow {
  id: string; task_id: string; project_id: string; stay: string; thread_id: string; state: QueueStartState; marker: string; actor: string; error: string | null;
  surfaced: number; attempted_at: string; created_at: string; updated_at: string;
}

export const queueStartMarker = (id: string) => `<!-- work-board-queue-start:${id} -->`;

/** A start still `sending` at startup lost its outcome: it is `unknown`, never sent again by itself, and found by its marker (executor-start.ts). */
export function recoverQueueStarts(db: Database): number {
  return db.prepare<[string]>("UPDATE queue_starts SET state='unknown', error='the send was interrupted by a restart, so it is not known whether the session got it', updated_at=? WHERE state='sending'").run(new Date().toISOString()).changes;
}

/** The start of the card that is in flight (`sending` or `unknown`), in any stay. */
export const inFlightQueueStart = (db: Database, taskId: string) =>
  db.prepare<[string], QueueStartRow>("SELECT * FROM queue_starts WHERE task_id=? AND state IN ('sending','unknown')").get(taskId);

/**
 * Why a scheduled start cannot be set or changed now: the card has a start to a session in flight or unconfirmed, or already sent in the
 * stay it is queued in. The two paths launch a card once, one way.
 */
export function queueStartBlocksSchedule(db: Database, taskId: string, key: string): string | undefined {
  const live = inFlightQueueStart(db, taskId);
  if (live) return `${key} has a start to ${live.thread_id} that is ${live.state === "sending" ? "in progress" : "unconfirmed"}: ${live.state === "unknown" ? `check that session, then run bb work-board start ${key} --resolve sent|not-sent` : "wait for it"}; a scheduled start cannot be set meanwhile`;
  const stay = currentStay(db, taskId)?.stay;
  const sent = stay ? db.prepare<[string, string], QueueStartRow>("SELECT * FROM queue_starts WHERE task_id=? AND stay=? AND state='sent'").get(taskId, stay) : undefined;
  return sent ? `${key} was already started in ${sent.thread_id}; a scheduled start cannot be set for it` : undefined;
}
