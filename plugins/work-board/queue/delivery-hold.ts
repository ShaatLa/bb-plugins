import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { errorMessage } from "../shared/errors";
import type { QueueStartRow } from "./queue-starts";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type EventRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>[number];
type EventType = NonNullable<Parameters<BbPluginApi["sdk"]["threads"]["events"]["list"]>[0]["types"]>[number];

/**
 * The proof that ends the delivery hold of a send to a lead. The hold stays until an affirmative terminal fact about this exact input is read from the host:
 * the request carrying the send's marker was rejected, or it was accepted into a turn and that turn completed, or the exact recipient is archived or deleted.
 * A missing message, an unrelated event, an idle status, an unreadable history or a timeout proves nothing and keeps the hold.
 */
export type DeliveryProof =
  /** `revision`: the recipient's lifecycle generation the evidence was read under; the release writes only while it is still current. */
  | { kind: "terminal"; how: "completed" | "rejected" | "unavailable"; requestId: string | null; turnId: string | null; revision: number }
  | { kind: "pending"; reason: string; requestId: string | null; turnId: string | null; queuedMessageId: string | null };

/** One page of the history, and how many pages one check reads at most (a thread with more events than that keeps its hold, and says so, instead of guessing). */
const PAGE = 100;
const MAX_PAGES = 100;
const pending = (reason: string, bound: { requestId?: string | null; turnId?: string | null; queuedMessageId?: string | null } = {}): DeliveryProof =>
  ({ kind: "pending", reason, requestId: bound.requestId ?? null, turnId: bound.turnId ?? null, queuedMessageId: bound.queuedMessageId ?? null });

const textsOf = (data: unknown): string[] => {
  const input = (data as { input?: unknown })?.input;
  const groups = (data as { inputGroups?: unknown })?.inputGroups;
  const parts = [...(Array.isArray(input) ? input : []), ...(Array.isArray(groups) ? groups.flat() : [])] as { type?: string; text?: string }[];
  return parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text!);
};

/** Reads the host about one send, by the marker in its text and the identity it was bound to before; never writes. */
export async function verifyDelivery(bb: BbPluginApi, row: Pick<QueueStartRow, "thread_id" | "marker" | "request_id" | "turn_id" | "queued_message_id">): Promise<DeliveryProof> {
  const bound = { requestId: row.request_id, turnId: row.turn_id, queuedMessageId: row.queued_message_id };
  // Read before any host call: an archive, restore or delete event that arrives while the evidence is read makes it obsolete.
  const revision = lifecycleRevision(bb, row.thread_id);
  try {
    let thread: Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>> | null = null;
    try { thread = await bb.sdk.threads.get({ threadId: row.thread_id, signal: AbortSignal.timeout(10_000) }); } catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found")) throw error;
    }
    // Only the host's affirmative answer that the exact recipient is archived or deleted ends the hold; a thread it does not show proves nothing.
    if (thread && (thread.deletedAt != null || thread.archivedAt != null)) return { kind: "terminal", how: "unavailable", requestId: bound.requestId, turnId: bound.turnId, revision };
    if (!thread) return pending("the host does not show the recipient", bound);
    const queued = await bb.sdk.threads.queuedMessages.list({ threadId: row.thread_id, signal: AbortSignal.timeout(10_000) });
    const inQueue = queued.find((entry) => entry.originPluginId === bb.pluginId && JSON.stringify(entry.content ?? entry).includes(row.marker));
    if (inQueue) return pending("the input is still in the recipient's queue", { ...bound, queuedMessageId: inQueue.id });
    /** Pages the type's history from the newest event back (or down to `floor`, the sequence the exact input's request was recorded at) until one matches: a long-lived thread's older events are still read. */
    const find = async (type: EventType, hit: (event: EventRow) => boolean, floor?: number): Promise<{ event?: EventRow; complete: boolean }> => {
      let before: number | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const rows = await bb.sdk.threads.events.list({ threadId: row.thread_id, types: [type], order: "desc", limit: String(PAGE), ...(before !== undefined ? { beforeSeq: String(before) } : {}), ...(floor !== undefined ? { afterSeq: String(floor) } : {}), signal: AbortSignal.timeout(10_000) });
        const event = rows.find(hit);
        if (event) return { event, complete: true };
        if (rows.length < PAGE) return { complete: true };
        before = Math.min(...rows.map((entry) => entry.seq));
      }
      return { complete: false };
    };
    const TOO_LONG = "the thread's history is longer than one check reads";
    let requestSeq: number | undefined;
    let requestId = bound.requestId;
    if (!requestId) {
      const found = await find("client/turn/requested", (event) => typeof (event.data as { requestId?: unknown })?.requestId === "string" && textsOf(event.data).some((text) => text.includes(row.marker)));
      if (found.event) { requestId = (found.event.data as { requestId: string }).requestId; requestSeq = found.event.seq; }
      else return pending(found.complete ? "the host does not show the request that carries the input" : `the request was not found: ${TOO_LONG}`, bound);
    }
    const rejected = await find("client/turn/rejected", (event) => (event.data as { requestId?: unknown })?.requestId === requestId, requestSeq);
    if (rejected.event) return { kind: "terminal", how: "rejected", requestId, turnId: bound.turnId, revision };
    if (!rejected.complete) return pending(`the input's outcome was not found: ${TOO_LONG}`, { ...bound, requestId });
    let turnId = bound.turnId;
    if (!turnId) {
      const accepted = await find("turn/input/accepted", (event) => (event.data as { clientRequestId?: unknown })?.clientRequestId === requestId && event.scope?.kind === "turn", requestSeq);
      turnId = accepted.event && accepted.event.scope.kind === "turn" ? accepted.event.scope.turnId : null;
      if (!turnId) return pending(accepted.complete ? "the input has not been accepted into a turn yet" : `the input's turn was not found: ${TOO_LONG}`, { ...bound, requestId });
    }
    const completed = await find("turn/completed", (event) => event.scope?.kind === "turn" && event.scope.turnId === turnId, requestSeq);
    if (completed.event) return { kind: "terminal", how: "completed", requestId, turnId, revision };
    return pending(completed.complete ? "the turn that took the input has not completed" : `the turn's completion was not found: ${TOO_LONG}`, { ...bound, requestId, turnId });
  } catch (error) {
    return pending(`the host could not be read (${errorMessage(error)})`, bound);
  }
}

/** Keeps the identity the host showed, so a restart still reads the same request and turn. A change since the sample (the row's revision moved) writes nothing. */
export function bindHold(db: Database, row: QueueStartRow, proof: DeliveryProof): boolean {
  if (proof.kind !== "pending" || (proof.requestId === row.request_id && proof.turnId === row.turn_id && proof.queuedMessageId === row.queued_message_id)) return false;
  return db.prepare<(string | null)[]>("UPDATE queue_starts SET request_id=COALESCE(?, request_id), turn_id=COALESCE(?, turn_id), queued_message_id=COALESCE(?, queued_message_id), updated_at=? WHERE id=? AND state='sent' AND hold='open' AND updated_at=?")
    .run(proof.requestId, proof.turnId, proof.queuedMessageId, new Date().toISOString(), row.id, row.updated_at).changes > 0;
}

/** Ends the hold once, inside one transaction, only if the row is still the attempt that was sampled (same state, same revision). The caller records nothing else: no resend, no link, no move. */
export function closeHold(db: Database, row: QueueStartRow, proof: Extract<DeliveryProof, { kind: "terminal" }>, current: () => number = () => proof.revision): boolean {
  // The recipient's lifecycle generation is compared again here: evidence read before a restore or another lifecycle event (an archived snapshot overtaken by a restore) never releases the hold.
  return db.transaction(() => current() === proof.revision && db.prepare<(string | null)[]>("UPDATE queue_starts SET hold='closed', request_id=COALESCE(?, request_id), turn_id=COALESCE(?, turn_id), updated_at=? WHERE id=? AND state='sent' AND hold='open' AND updated_at=?")
    .run(proof.requestId, proof.turnId, new Date().toISOString(), row.id, row.updated_at).changes > 0)();
}
