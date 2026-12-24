import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isClosedIn, isDoneIn } from "../db/status-sql";
import { workerAttachmentSql } from "../activity/qualification";
import { computeOccupancy, type Occupancy, type WorkFacts } from "../active-limit/occupancy";
import { getLimit } from "../active-limit/store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** What the last return pass saw of each cleared signal: the clear it read, whether that confirmed it, and whether anything has happened on its session since. */
const assessed = new WeakMap<Database, Map<string, { at: string; confirmed: boolean; current: () => boolean }>>();

export function assessCleared(db: Database, pauseId: string, at: string, confirmed: boolean, current: () => boolean): void {
  const seen = assessed.get(db) ?? new Map<string, { at: string; confirmed: boolean; current: () => boolean }>();
  assessed.set(db, seen.set(pauseId, { at, confirmed, current }));
}
/** A stored clear time alone may be stale: new background work can have started on the same session since. Returns ask this; a new start presumes the clear instead. */
export const clearConfirmed = (db: Database, pauseId: string): boolean => {
  const seen = assessed.get(db)?.get(pauseId);
  return seen?.confirmed === true && seen.current();
};
/**
 * Records the awaited events that have happened, as the `cleared_at` of their manual pauses: from there the pause is in the return line like any cleared signal. Only while the deadline is
 * still ahead, so a manual row with `cleared_at` always means the event came first; one first seen later is left to expire. With nothing to record it writes nothing.
 */
export function markPauseEvents(db: Database, projectId: string, nowMs = Date.now()): void {
  const now = new Date(nowMs).toISOString();
  const happened = db.prepare<[string, string, string], { id: string }>(
    `SELECT x.id FROM task_pauses x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND x.signal='manual' AND x.cleared_at IS NULL AND x.until>?
     AND (EXISTS (SELECT 1 FROM tasks w WHERE w.id=x.wait_task_id AND ${isDoneIn("w")})
       OR EXISTS (SELECT 1 FROM git_pr_snapshots s WHERE s.project_id=? AND s.identity=x.wait_pr AND json_extract(s.payload,'$.state')='merged'))`).all(projectId, now, projectId);
  for (const { id } of happened) db.prepare<[string, string]>("UPDATE task_pauses SET cleared_at=? WHERE id=?").run(now, id);
}

/**
 * Whether a cleared signal of the project was marked, or its session did something, since a return pass last read it. Such a clear may put its card ahead of a new start, so no automatic
 * claim is made before the pass reads it. One that could not be read is not asked for again here: `returnQueue` with `presumeCleared` keeps its slot from new starts.
 */
export function unreadClears(db: Database, projectId: string): boolean {
  markPauseEvents(db, projectId);
  return db.prepare<[string], { id: string; cleared_at: string }>(
    `SELECT x.id, x.cleared_at FROM task_pauses x JOIN tasks t ON t.id=x.task_id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")} AND x.applied=1 AND x.cleared_at IS NOT NULL AND x.signal NOT IN ('held','owner_question')`)
    .all(projectId).some(row => {
      const seen = assessed.get(db)?.get(row.id);
      return !seen || seen.at !== row.cleared_at || !seen.current();
    });
}

export type ReturnKind = "pending resume" | "expired pause" | "cleared signal";
export interface Returner { taskId: string; key: string; kind: ReturnKind; readyAt: string }
export interface ReturnQueue {
  /** Every return that needs a new slot, first come first. */
  waiting: Returner[];
  /** The waiting cards that fit the free slots, first come first: those slots are theirs before any new automatic start. */
  claimed: Returner[];
  /** Cards with a manual or background pause past its deadline that has not ended: they wait for a slot and do not count against each other. */
  expired: ReadonlySet<string>;
  /** The slots held once every claim has come back: what a waiting card without a claim is told is in use. */
  occupied: number;
  /** The count behind the line; absent when nothing waits. */
  occupancy?: Occupancy;
}

interface ReasonRow { id: string; signal: string; until: string | null; cleared_at: string | null }
const ordinary = (row: ReasonRow) => row.signal === "manual" || row.signal === "background";

/** What puts a card in the return line through `pauses`, and since when: the earliest of its reasons, or none. `cleared` tells whether a row's cleared signal counts. */
export function returnReason(requestedAt: string | undefined, pauses: readonly ReasonRow[], now: string, cleared: (row: ReasonRow) => boolean): { kind: ReturnKind; at: string } | undefined {
  const reasons: { kind: ReturnKind; at: string }[] = [];
  if (requestedAt !== undefined && pauses.some(ordinary)) reasons.push({ kind: "pending resume", at: requestedAt });
  for (const row of pauses) {
    if (ordinary(row) && row.until !== null && row.until <= now) reasons.push({ kind: "expired pause", at: row.until });
    if (row.cleared_at !== null && row.signal !== "owner_question" && cleared(row)) reasons.push({ kind: "cleared signal", at: row.cleared_at });
  }
  return reasons.sort((a, b) => a.at.localeCompare(b.at))[0];
}

interface PauseSeen extends ReasonRow { task_id: string; key: string }

const expiredPauses = (db: Database, projectId: string, now: string) => new Set(db.prepare<[string, string], { task_id: string }>(
  "SELECT DISTINCT x.task_id FROM task_pauses x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND x.applied=1 AND x.signal IN ('manual','background') AND x.until<=?").all(projectId, now).map(row => row.task_id));

/**
 * The paused cards that are ready to come back and would take a new active-card slot, ordered by the time they became ready. Read from Work Board's records and the host facts the caller
 * read before; it writes nothing, so the queue's display, its admission and the return itself share one answer.
 */
export function returnQueue(db: Database, projectId: string, facts?: WorkFacts, verified = true, options: { ignoreLaunchId?: string; presumeCleared?: boolean; atLimit?: number; hintsUnresolved?: boolean } = {}, nowMs = Date.now()): ReturnQueue {
  const now = new Date(nowMs).toISOString();
  const expired = expiredPauses(db, projectId, now);
  const limit = options.atLimit ?? getLimit(db, projectId).limit;
  const nothing: ReturnQueue = { waiting: [], claimed: [], expired, occupied: 0 };
  if (limit === null) return nothing;
  const rows = db.prepare<[string], PauseSeen>(
    `SELECT x.id, x.task_id, p.prefix || '-' || t.number AS key, x.signal, x.until, x.cleared_at FROM task_pauses x JOIN tasks t ON t.id=x.task_id JOIN projects p ON p.id=t.project_id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")} AND x.applied=1 AND x.signal<>'held'`).all(projectId);
  if (!rows.length) return nothing;
  const requests = new Map(db.prepare<[string], { task_id: string; requested_at: string }>("SELECT task_id, requested_at FROM task_pause_resume_requests WHERE project_id=?").all(projectId).map(row => [row.task_id, row.requested_at]));
  const byTask = new Map<string, PauseSeen[]>();
  for (const row of rows) byTask.set(row.task_id, [...(byTask.get(row.task_id) ?? []), row]);

  // Work seen running again takes the mark away, so a mark still here is confirmed or not settled yet; a new start must wait for either.
  const cleared = (row: ReasonRow) => options.presumeCleared === true || clearConfirmed(db, row.id);
  const candidates: Returner[] = [];
  for (const [taskId, pauses] of byTask) {
    const request = requests.get(taskId);
    const ending = (row: PauseSeen) => (ordinary(row) && (request !== undefined || (row.until !== null && row.until <= now))) || (row.cleared_at !== null && row.signal !== "owner_question" && cleared(row));
    // Another pause that still applies keeps the card paused whatever ends.
    if (pauses.some(row => !ending(row) && (row.until === null || row.until > now))) continue;
    const reason = returnReason(request, pauses, now, cleared);
    if (reason) candidates.push({ taskId, key: pauses[0]!.key, kind: reason.kind, readyAt: reason.at });
  }
  candidates.sort((a, b) => a.readyAt.localeCompare(b.readyAt) || a.taskId.localeCompare(b.taskId));
  if (!candidates.length) return nothing;

  const paused = new Set([...expired, ...candidates.map(card => card.taskId)]);
  // Each card's pause affects only its own reasons. Evaluate all returners against the
  // same database snapshot, then add one slot for each claim in queue order.
  const resumeHolders = new Map(candidates.map(card => [card.taskId, false]));
  const occupancy = computeOccupancy(db, projectId, facts, verified, nowMs, { ...options, paused, resumeHolders });
  const before = new Set(occupancy.holders.map(holder => holder.taskId));
  const waiting: Returner[] = [], claimed: Returner[] = [];
  for (const card of candidates) {
    if (before.has(card.taskId) || !resumeHolders.get(card.taskId)) continue;
    waiting.push(card);
    if (occupancy.count + claimed.length + 1 <= limit) claimed.push(card);
  }
  return { waiting, claimed, expired, occupied: occupancy.count + claimed.length, occupancy };
}

/** What-if occupancy of cards coming back. */
export const asResumed = (cards: readonly Returner[]) => ({ resumed: new Set(cards.map(card => card.taskId)) });

/** The claimed cards that come before every one of `taskIds`; all of them when none of `taskIds` is ready yet. */
export function claimedAhead(queue: ReturnQueue, taskIds: readonly string[]): Returner[] {
  const own = new Set(taskIds);
  const at = queue.waiting.findIndex(card => own.has(card.taskId));
  const ahead = new Set((at < 0 ? queue.waiting : queue.waiting.slice(0, at)).map(card => card.taskId));
  return queue.claimed.filter(card => ahead.has(card.taskId) && !own.has(card.taskId));
}

/** A card that came back from the return line and took a slot: the queue keeps naming it while it holds that slot. */
export function recordReturn(db: Database, projectId: string, taskId: string, kind: ReturnKind, at: string): void {
  db.prepare<[string, string, string, string]>("INSERT INTO task_pause_returns(task_id, project_id, kind, returned_at) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET project_id=excluded.project_id, kind=excluded.kind, returned_at=excluded.returned_at")
    .run(taskId, projectId, kind, at);
}
export const forgetReturn = (db: Database, taskId: string): void => { db.prepare<[string]>("DELETE FROM task_pause_returns WHERE task_id=?").run(taskId); };
/** Drops the records of the cards that no longer hold a slot. */
export function pruneReturns(db: Database, projectId: string, holders: ReadonlySet<string>): void {
  for (const { task_id } of db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_pause_returns WHERE project_id=?").all(projectId)) if (!holders.has(task_id)) forgetReturn(db, task_id);
}
/** The cards among `holders` whose slot came from a return, the latest return first. */
export function returnedHolders(db: Database, projectId: string, holders: ReadonlySet<string>): Returner[] {
  return db.prepare<[string], { task_id: string; key: string; kind: ReturnKind; returned_at: string }>(
    `SELECT r.task_id, p.prefix || '-' || t.number AS key, r.kind, r.returned_at FROM task_pause_returns r JOIN tasks t ON t.id=r.task_id JOIN projects p ON p.id=t.project_id
     WHERE r.project_id=? ORDER BY r.returned_at DESC, r.task_id`).all(projectId)
    .filter(row => holders.has(row.task_id)).map(row => ({ taskId: row.task_id, key: row.key, kind: row.kind, readyAt: row.returned_at }));
}

/** Whether a project has anything a return pass could act on; cheap, so a pass with nothing to do reads no host. */
export function hasReturns(db: Database, projectId: string, nowMs = Date.now()): boolean {
  markPauseEvents(db, projectId, nowMs);
  return Boolean(db.prepare<[string, string, string], { one: number }>(
    `SELECT 1 AS one FROM task_pause_resume_requests WHERE project_id=?
     UNION ALL SELECT 1 FROM task_pauses x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND x.applied=1 AND (x.cleared_at IS NOT NULL OR (x.signal IN ('manual','background') AND x.until<=?))
     LIMIT 1`).get(projectId, projectId, new Date(nowMs).toISOString()));
}

export const returnProjects = (db: Database): string[] => db.prepare<[], { id: string }>("SELECT id FROM projects").all().map(row => row.id).filter(id => hasReturns(db, id));
