import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { managerOf } from "../../queue/store";
import { errorMessage } from "../../shared/errors";
import { OPEN_ATTEMPT } from "../../staffing/store";
import { localLaunchBlocking, openGateAttemptOf, type GateAttempt } from "../gate-store";
import type { ClosePair } from "./grant";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type Standing = "manager";

// Every read the owner-approved close rests on, in one place. Each one returns what it found or a reason; none writes. A read that fails is a reason, never an empty answer.

/**
 * The only operator of the close: the host's own identity of the caller (the tool's `ctx.threadId`) against Work Board's records, the current configured manager of the card's project at
 * this moment. A card's lead has no authority here, and nothing the caller says is read.
 */
export function standingOf(db: Database, caller: string | null | undefined, task: { id: string; projectId: string }): Standing | null {
  if (!caller?.startsWith("thr_")) return null;
  return managerOf(db, task.projectId) === caller ? "manager" : null;
}

export type Activity = { ok: true; ids: [string, string, string]; times: { attachedAt: { at: string; source: string }; finalMessageAt: { at: string; source: string }; detachedMissingAt: { at: string; source: string } } } | { ok: false; reason: string };
/**
 * Work Board's journal for the exact child on the exact card: its attach (made strictly after the given time: the attempt's admission for the first read, the original dispatch marker once Spawn Gate has named it), its one completed turn and its missing detach, in that order,
 * and nothing else about that child on the card before or after. Anything more, less or out of order is an ambiguous binding and the reason says which.
 */
export function activityOf(db: Database, taskId: string, child: string, after: string): Activity {
  const rows = db.prepare<[string, string], { id: string; kind: string; body: string; created_at: string }>("SELECT id, kind, body, created_at FROM comments WHERE task_id=? AND thread_id=? ORDER BY rowid").all(taskId, child);
  if (rows.length !== 3) return { ok: false, reason: `Work Board's journal for ${child} on this card has ${rows.length} records, not exactly the attach, the completed turn and the missing detach` };
  const [attach, completed, missing] = rows as [typeof rows[number], typeof rows[number], typeof rows[number]];
  if (attach.kind !== "system" || !attach.body.startsWith("Thread attached") || attach.body.startsWith("Thread attached (parent fallback)") || !attach.body.includes(`@thread:${child}`)) return { ok: false, reason: `the first journal record of ${child} is not its attach` };
  if (!(attach.created_at > after)) return { ok: false, reason: `the attach of ${child} is not strictly after ${after}` };
  if (completed.kind !== "system" || !completed.body.startsWith("Thread \"") || !completed.body.endsWith(` completed — final message posted · ${child}`)) return { ok: false, reason: `the second journal record of ${child} is not its completed turn` };
  if (missing.kind !== "system" || !missing.body.startsWith(`Thread detached (missing): @thread:${child}`)) return { ok: false, reason: `the last journal record of ${child} is not its missing detach` };
  if (completed.created_at < attach.created_at || missing.created_at < completed.created_at) return { ok: false, reason: `the journal records of ${child} are out of order` };
  const link = db.prepare<[string, string], { role: string | null; historical_lead: number }>("SELECT role, historical_lead FROM task_threads WHERE task_id=? AND thread_id=?").get(taskId, child);
  if (link && !(link.role === "lead" && link.historical_lead === 1)) return { ok: false, reason: `${child} is still linked to the card` };
  return { ok: true, ids: [attach.id, completed.id, missing.id], times: { attachedAt: { at: attach.created_at, source: "wb-journal:title-attach" }, finalMessageAt: { at: completed.created_at, source: "wb-journal:final-message" }, detachedMissingAt: { at: missing.created_at, source: "wb-journal:detach-missing" } } };
}

/**
 * Whatever else of Work Board's own is in flight for the card, from its own stores: another gate attempt, a local reservation, a schedule or queue start, a staffing claim.
 * The staffing pair of the grant must show exactly its own historical `unknown` staffing record before the approval is spent; at settlement the same record may already have been projected to
 * `started` with the same child by the installed receipt pass (Spawn Gate may recover the receipt before it settles), and nothing else may be open.
 */
export function inFlightBlock(db: Database, attempt: GateAttempt, pair: ClosePair, stage: "before" | "settling" = "before"): string | null {
  const open = openGateAttemptOf(db, attempt.taskId);
  if (!open || open.attemptId !== attempt.attemptId) return "the card's open Spawn Gate attempt is not the one named";
  // No launch is exempt here: the exception for the start row an attempt was admitted for belongs to the initial reservation only. A matching scheduled row that is still launching or
  // unknown is a start in flight, and the close refuses it like any other.
  const local = localLaunchBlocking(db, attempt.taskId, null);
  if (local) return local;
  const staffing = db.prepare<[string], { attempt_id: string; state: string; thread_id: string | null }>(`SELECT attempt_id, state, thread_id FROM staffing_attempts WHERE task_id=? AND state IN ${OPEN_ATTEMPT} ORDER BY created_at`).all(attempt.taskId);
  if (pair.staffing) {
    const own = staffing.length === 1 && staffing[0]!.attempt_id === pair.attemptId && staffing[0]!.state === "unknown" && (staffing[0]!.thread_id === null || staffing[0]!.thread_id === pair.childThreadId);
    if (own) return null;
    if (stage === "settling" && staffing.length === 0) {
      const projected = db.prepare<[string], { state: string; thread_id: string | null }>("SELECT state, thread_id FROM staffing_attempts WHERE attempt_id=?").get(pair.attemptId);
      if (projected?.state === "started" && projected.thread_id === pair.childThreadId) return null;
    }
    return "the card's staffing record is not exactly this attempt's own historical unknown one";
  }
  return staffing.length ? `a staffing attempt of this card is ${staffing[0]!.state}` : null;
}

const notFound = (error: unknown) => typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "thread_not_found";

/**
 * The host's answers about the exact child: `thread_not_found` for it, and its absence from the installed exact-ID list reads, archived and not, hidden ones included. The reads name
 * the one id and never page by offset, so a list that changes meanwhile cannot hide it. A child the host still shows, or a failed read, leaves the fence. This is a recorded
 * assumption of the owner's decision, not proof of deletion.
 */
export async function hostShowsNoChild(bb: BbPluginApi, _attempt: Pick<GateAttempt, "parentThreadId" | "bbProjectId">, child: string): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    await bb.sdk.threads.get({ threadId: child });
    return { ok: false, message: `The host still shows ${child}` };
  } catch (error) {
    if (!notFound(error)) return { ok: false, message: `The host could not be read for ${child} (${errorMessage(error).slice(0, 200)})` };
  }
  for (const archived of [true, false]) {
    try {
      const threads = await bb.sdk.threads.list({ threadIds: [child], archived, includeHidden: true, limit: 10 });
      // The read names one id and one side, so the only answer that shows the child is absent is an empty list. Anything else (the child itself, another thread, or a list that ignored the
      // filter) is not an exact answer and leaves the child unverified.
      if (threads.length > 0) return { ok: false, message: `the host's ${archived ? "archived" : "unarchived"} list for ${child} was not empty (${threads.length} returned), so the child is not verified absent` };
    } catch (error) {
      return { ok: false, message: `The host's ${archived ? "archived" : "unarchived"} list could not be read for ${child} (${errorMessage(error).slice(0, 200)})` };
    }
  }
  return { ok: true };
}

/** The attempt row against what the grant derived and stored at install: card, tracker, bb project, parent, role and whether a staffing record exists. Any difference fails closed. */
export function sameBinding(db: Database, attempt: GateAttempt, pair: ClosePair): boolean {
  return attempt.taskId === pair.taskId && attempt.taskKey === pair.key && attempt.reservationId === pair.reservationId && attempt.projectId === pair.workBoardProjectId
    && attempt.bbProjectId === pair.bbProjectId && attempt.parentThreadId === pair.parentThreadId && attempt.role === pair.role
    && (db.prepare<[string], { one: number }>("SELECT 1 AS one FROM staffing_attempts WHERE attempt_id=?").get(attempt.attemptId) !== undefined) === pair.staffing;
}
