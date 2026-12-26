/**
 * A parked card: under automatic dispatch, a Backlog card queued for its own current lead. That lead sitting attached is not an executor of the card, so the queue
 * sends it once the lead rests and nothing else works on it.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { WorkFacts } from "../active-limit/occupancy";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { workerAttachmentSql } from "../activity/qualification";
import { busy } from "../attention/lead-idle-host";
import { BACKLOG_STATUS } from "../shared/status-roles";
import { autoDispatchEnabled } from "./auto-settings";
import { unsettledQueueDelivery } from "./queue-starts";
import { currentStay, statusRevision } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** The lead a parked card is queued for; null when the card is not parked. */
export function parkedLead(db: Database, taskId: string): string | null {
  const row = db.prepare<[string], { project_id: string; status: string; thread_id: string }>(
    `SELECT t.project_id, t.status, q.thread_id FROM tasks t JOIN task_queue q ON q.task_id=t.id
     JOIN task_threads x ON x.task_id=t.id AND x.thread_id=q.thread_id AND x.role='lead' AND x.historical_lead=0 WHERE t.id=?`).get(taskId);
  return row && row.status === BACKLOG_STATUS && autoDispatchEnabled(db, row.project_id) ? row.thread_id : null;
}

/**
 * A parked card the queue already sent in this stay, whose status changed since (it came back to Backlog): it waits again, in a new stay the dispatcher gives it.
 * A send still unsettled holds it as it is, and one that left the card where it was is not repeated.
 */
export function returnedParked(db: Database, taskId: string): boolean {
  if (!parkedLead(db, taskId) || unsettledQueueDelivery(db, taskId)) return false;
  const stay = currentStay(db, taskId)?.stay;
  const sent = stay ? db.prepare<[string, string], { status_revision: number }>("SELECT status_revision FROM queue_starts WHERE task_id=? AND stay=? AND state='sent'").get(taskId, stay) : undefined;
  return sent !== undefined && sent.status_revision !== statusRevision(db, taskId);
}

/** Why a parked card is not sent yet. */
export type ParkedWait = "lead-busy" | "child-busy" | "on-card" | "unverified";
export const PARKED_WAIT_TEXT: Record<ParkedWait, string> = {
  "lead-busy": "the lead is busy",
  "child-busy": "a child session of the lead on this card is running",
  "on-card": "a session is working on this card",
  unverified: "whether a session is working on this card could not be verified",
};

const READ_TIMEOUT_MS = 10_000;

export interface LeadRest { wait: ParkedWait | null; valid: () => boolean }

/**
 * Whether the lead, and each of its children attached to the card as a worker, rests: any running turn of these counts, on this card or not. Read directly from the
 * host, never from the activity cache. Another attached session is left to `cardWait`. `valid` holds while the attached sessions and the generations of those judged do.
 */
export async function readLeadRest(bb: BbPluginApi, taskId: string, leadThread: string): Promise<LeadRest> {
  const db = bb.storage.database();
  const attached = () => db.prepare<[string], { thread_id: string }>(`SELECT DISTINCT thread_id FROM task_threads WHERE task_id=? AND ${workerAttachmentSql("task_threads")} ORDER BY thread_id`).all(taskId).map((row) => row.thread_id);
  const before = attached();
  const reads = await Promise.all([...new Set([leadThread, ...before])].map(async (id) => {
    const revision = lifecycleRevision(bb, id);
    try {
      return { id, revision, thread: await bb.sdk.threads.get({ threadId: id, signal: AbortSignal.timeout(READ_TIMEOUT_MS) }) };
    } catch (error) {
      const gone = typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found";
      return { id, revision, thread: gone ? null : undefined };
    }
  }));
  const kin = reads.filter(({ id, thread }) => id === leadThread || thread?.parentThreadId === leadThread);
  const running = kin.find(({ thread }) => thread && busy(thread));
  const unsaid = reads.some(({ thread }) => thread === undefined) || kin.some(({ thread }) => thread && busy(thread) === undefined);
  return {
    wait: running ? (running.id === leadThread ? "lead-busy" : "child-busy") : unsaid ? "unverified" : null,
    valid: () => JSON.stringify(attached()) === JSON.stringify(before) && kin.every(({ id, revision }) => lifecycleRevision(bb, id) === revision),
  };
}

/** Whether anybody else works on the card, by the host facts read for the project. */
export function cardWait(facts: WorkFacts, taskId: string): ParkedWait | null {
  const seen = facts.get(taskId);
  if (seen?.working || seen?.pendingDelivery) return "on-card";
  return !seen || seen.valid?.() === false || seen.unresolved || seen.evidenceUnverified ? "unverified" : null;
}
