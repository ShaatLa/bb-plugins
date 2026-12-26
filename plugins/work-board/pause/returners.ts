import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isClosedIn, isDoneIn } from "../db/status-sql";
import { workerAttachmentSql } from "../activity/qualification";
import { computeOccupancy, type Occupancy, type WorkFacts } from "../active-limit/occupancy";
import { getLimit } from "../active-limit/store";
import { cardStates, lastStepOf } from "../active-limit/started";
import { autoCardBlock, unassignedCandidateSkip, unassignedHeadHold } from "../queue/auto-eligibility";
import { autoDispatchEnabled, freedSlotMode } from "../queue/auto-settings";
import { currentStay, rowOf, START_QUEUE } from "../queue/store";
import { getStartByLaunchId } from "../schedule/store";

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
/** A card in line for a freed slot: a return, or (`urgent start`) a queued urgent card that automatic dispatch can start. */
export interface Returner<Kind extends string = ReturnKind | "urgent start"> { taskId: string; key: string; kind: Kind; readyAt: string }
export interface ReturnQueue {
  /** Every card that needs a new slot, in the order of the line: urgent, then by the project's mode, then first come first. */
  waiting: Returner[];
  /** The waiting cards that fit the free slots, in the same order: those slots are theirs before any new automatic start. */
  claimed: Returner[];
  /** Cards with a manual or background pause past its deadline that has not ended: they wait for a slot and do not count against each other. */
  expired: ReadonlySet<string>;
  /** The slots held once every claim has come back: what a waiting card without a claim is told is in use. */
  occupied: number;
  /** The count behind the line; absent when nothing waits. */
  occupancy?: Occupancy;
  /** Where a card stands among the classes of the line, lower first. A card with no pause and no urgent place is a new start, behind every return. */
  classOf(taskId: string): number;
}

/** The classes of the line. "Start more" has no last step of its own: every return is `STARTED`. */
const URGENT = 0, LAST_STEP = 1, STARTED = 2, NEW = 3;

// --- The urgent place ---

/** The urgent cards the running dispatch could not start for a reason of their own: they keep their queue rank and give up the urgent place until the next dispatch call. */
const unready = new WeakMap<Database, Map<string, Set<string>>>();
export function markUnready(db: Database, projectId: string, taskId: string): void {
  const projects = unready.get(db) ?? new Map<string, Set<string>>();
  unready.set(db, projects.set(projectId, (projects.get(projectId) ?? new Set<string>()).add(taskId)));
}
export const clearUnready = (db: Database, projectId: string): void => { unready.get(db)?.delete(projectId); };

const isUrgent = (db: Database, taskId: string) => db.prepare<[string], { priority: string }>("SELECT priority FROM tasks WHERE id=?").get(taskId)?.priority === "urgent";

/**
 * Whether the card has the urgent place, in the line and in the dispatch order: priority Urgent, not marked unready, and for a card with no lead no launch that holds it
 * (`ignoreLaunchId`: the launch being admitted is not one).
 */
export function boosted(db: Database, projectId: string, taskId: string, ignoreLaunchId?: string): boolean {
  if (!isUrgent(db, taskId) || unready.get(db)?.get(projectId)?.has(taskId)) return false;
  if (rowOf(db, taskId)?.thread_id !== START_QUEUE) return true;
  const hold = unassignedHeadHold(db, taskId, currentStay(db, taskId)?.stay ?? null);
  return !hold || (hold.kind === "launching" && ignoreLaunchId !== undefined && hold.launchId === ignoreLaunchId);
}

/** The order queued cards are dispatched and named in: urgent first, then in "Finish first" started before new, then the given (rank) order. Stored ranks do not change. */
export function dispatchOrder<T>(db: Database, projectId: string, cards: readonly T[], idOf: (card: T) => string): T[] {
  if (cards.length < 2) return [...cards];
  const states = freedSlotMode(db, projectId) === "finish_first" ? cardStates(db, projectId) : null;
  const weight = new Map(cards.map((card) => [card, boosted(db, projectId, idOf(card)) ? URGENT : states && !states.get(idOf(card))?.started ? STARTED : LAST_STEP]));
  return [...cards].sort((a, b) => weight.get(a)! - weight.get(b)!);
}

/** The urgent queued cards that are in line beside the returns: each lead's front card that can start, and at most one card with no lead. */
function urgentStarts(db: Database, projectId: string, ignoreLaunchId: string | undefined, nowMs: number): Returner<"urgent start">[] {
  if (!autoDispatchEnabled(db, projectId)) return [];
  const rows = db.prepare<[string], { task_id: string; thread_id: string; key: string; priority: string }>(
    `SELECT q.task_id, q.thread_id, p.prefix || '-' || t.number AS key, t.priority FROM task_queue q JOIN tasks t ON t.id=q.task_id JOIN projects p ON p.id=t.project_id
     WHERE q.project_id=? ORDER BY q.position, q.added_at, q.task_id`).all(projectId);
  // The card whose launch is being admitted was checked when it was claimed; its own launch row must not take it out of the line.
  const own = ignoreLaunchId === undefined ? undefined : getStartByLaunchId(db, ignoreLaunchId)?.taskId;
  const lanes = new Set<string>(), line: Returner<"urgent start">[] = [];
  let unassigned = false;
  for (const row of rows) {
    const leadless = row.thread_id === START_QUEUE;
    const front = !lanes.has(row.thread_id);
    lanes.add(row.thread_id);
    if (row.priority !== "urgent" || (leadless ? unassigned : !front) || !boosted(db, projectId, row.task_id, ignoreLaunchId)) continue;
    if (row.task_id !== own && (leadless ? unassignedCandidateSkip(db, row.task_id, { nowMs }) : autoCardBlock(db, row.task_id, { nowMs, renewable: true }))) continue;
    unassigned ||= leadless;
    line.push({ taskId: row.task_id, key: row.key, kind: "urgent start", readyAt: "" });
  }
  return line;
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
 * The cards in line for a new active-card slot: the paused cards that are ready to come back and, with automatic dispatch, the urgent queued ones. Read from Work Board's records and the
 * host facts the caller read before; it writes nothing, so the queue's display, its admission and the return itself share one answer.
 */
export function returnQueue(db: Database, projectId: string, facts?: WorkFacts, verified = true, options: { ignoreLaunchId?: string; presumeCleared?: boolean; atLimit?: number; hintsUnresolved?: boolean } = {}, nowMs = Date.now()): ReturnQueue {
  const now = new Date(nowMs).toISOString();
  const expired = expiredPauses(db, projectId, now);
  const limit = options.atLimit ?? getLimit(db, projectId).limit;
  if (limit === null) return { waiting: [], claimed: [], expired, occupied: 0, classOf: () => NEW };
  const rows = db.prepare<[string], PauseSeen>(
    `SELECT x.id, x.task_id, p.prefix || '-' || t.number AS key, x.signal, x.until, x.cleared_at FROM task_pauses x JOIN tasks t ON t.id=x.task_id JOIN projects p ON p.id=t.project_id
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")} AND x.applied=1 AND x.signal<>'held'`).all(projectId);
  const byTask = new Map<string, PauseSeen[]>();
  for (const row of rows) byTask.set(row.task_id, [...(byTask.get(row.task_id) ?? []), row]);
  const finishFirst = freedSlotMode(db, projectId) === "finish_first";
  // Read once for the whole line: its cost does not grow with the number of cards in it.
  let cards: Map<string, { priority: string; status: string }> | undefined;
  let lastStep: ((status: string) => boolean) | undefined;
  const classOf = (taskId: string) => {
    cards ??= new Map(db.prepare<[string], { id: string; priority: string; status: string }>("SELECT id, priority, status FROM tasks WHERE project_id=?").all(projectId).map(row => [row.id, row]));
    const card = cards.get(taskId);
    if (card?.priority === "urgent" && boosted(db, projectId, taskId, options.ignoreLaunchId)) return URGENT;
    if (!card || !byTask.has(taskId)) return NEW;
    lastStep ??= finishFirst ? lastStepOf(db, projectId) : () => false;
    return lastStep(card.status) ? LAST_STEP : STARTED;
  };
  const starts = urgentStarts(db, projectId, options.ignoreLaunchId, nowMs);
  const nothing: ReturnQueue = { waiting: [], claimed: [], expired, occupied: 0, classOf };
  if (!rows.length && !starts.length) return nothing;
  const requests = new Map(db.prepare<[string], { task_id: string; requested_at: string }>("SELECT task_id, requested_at FROM task_pause_resume_requests WHERE project_id=?").all(projectId).map(row => [row.task_id, row.requested_at]));

  // Work seen running again takes the mark away, so a mark still here is confirmed or not settled yet; a new start must wait for either.
  const cleared = (row: ReasonRow) => options.presumeCleared === true || clearConfirmed(db, row.id);
  const candidates: Returner<ReturnKind>[] = [];
  for (const [taskId, pauses] of byTask) {
    const request = requests.get(taskId);
    const ending = (row: PauseSeen) => (ordinary(row) && (request !== undefined || (row.until !== null && row.until <= now))) || (row.cleared_at !== null && row.signal !== "owner_question" && cleared(row));
    // Another pause that still applies keeps the card paused whatever ends.
    if (pauses.some(row => !ending(row) && (row.until === null || row.until > now))) continue;
    const reason = returnReason(request, pauses, now, cleared);
    if (reason) candidates.push({ taskId, key: pauses[0]!.key, kind: reason.kind, readyAt: reason.at });
  }
  if (!candidates.length && !starts.length) return nothing;
  const classes = new Map(candidates.map(card => [card.taskId, classOf(card.taskId)]));
  candidates.sort((a, b) => classes.get(a.taskId)! - classes.get(b.taskId)! || a.readyAt.localeCompare(b.readyAt) || a.taskId.localeCompare(b.taskId));
  const urgent = candidates.filter(card => classes.get(card.taskId) === URGENT).length;
  const line: Returner[] = [...candidates.slice(0, urgent), ...starts, ...candidates.slice(urgent)];

  const paused = new Set([...expired, ...candidates.map(card => card.taskId)]);
  // Each card's pause affects only its own reasons. Evaluate all returners against the
  // same database snapshot, then add one slot for each claim in queue order.
  const resumeHolders = new Map(candidates.map(card => [card.taskId, false]));
  const occupancy = computeOccupancy(db, projectId, facts, verified, nowMs, { ...options, paused, resumeHolders });
  const before = new Set(occupancy.holders.map(holder => holder.taskId));
  const waiting: Returner[] = [], claimed: Returner[] = [];
  for (const card of line) {
    // A queued card that already holds its slot (a lead's card in Planning) claims no second one.
    if (before.has(card.taskId) || (card.kind !== "urgent start" && !resumeHolders.get(card.taskId))) continue;
    waiting.push(card);
    if (occupancy.count + claimed.length + 1 <= limit) claimed.push(card);
  }
  return { waiting, claimed, expired, occupied: occupancy.count + claimed.length, occupancy, classOf };
}

/** What-if occupancy of the cards in line taking their slots: a return resumes, an urgent start works. */
export const asResumed = (cards: readonly Returner[]) => ({
  resumed: new Set(cards.filter(card => card.kind !== "urgent start").map(card => card.taskId)),
  working: new Set(cards.filter(card => card.kind === "urgent start").map(card => card.taskId)),
});

/** The claimed cards that come before every one of `taskIds`; a card not in line yet counts as the latest of its own class. */
export function claimedAhead(queue: ReturnQueue, taskIds: readonly string[]): Returner[] {
  const own = new Set(taskIds);
  const best = Math.min(...taskIds.filter(taskId => !queue.waiting.some(card => card.taskId === taskId)).map(taskId => queue.classOf(taskId)));
  const at = queue.waiting.findIndex(card => own.has(card.taskId) || queue.classOf(card.taskId) > best);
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
export function returnedHolders(db: Database, projectId: string, holders: ReadonlySet<string>): Returner<ReturnKind>[] {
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
