import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { OVER_LIMIT_ACTOR, type AutoCheck } from "../shared/active-limit";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// Everything here is local to this machine: the limit, its revision, the reservations of launches in flight, the audit and the process designation are not exported.

export interface LimitState { limit: number | null; revision: number; overageSince: string | null; overageCause: string | null }

/** A project without a row has no limit (Off) at revision 0. */
export function getLimit(db: Database, projectId: string): LimitState {
  const row = db.prepare<[string], { card_limit: number | null; revision: number; overage_since: string | null; overage_cause: string | null }>("SELECT card_limit, revision, overage_since, overage_cause FROM project_active_card_limits WHERE project_id=?").get(projectId);
  return row ? { limit: row.card_limit, revision: row.revision, overageSince: row.overage_since, overageCause: row.overage_cause } : { limit: null, revision: 0, overageSince: null, overageCause: null };
}

export type LimitWrite = { status: "saved"; limit: number | null; revision: number; changed: boolean; before: number | null } | { status: "conflict"; limit: number | null; revision: number };

/**
 * Writes the limit when `expectedRevision` is still the stored revision, and advances the revision in the same statement sequence; call it inside a transaction.
 * A stale revision writes nothing. The same value is not a change: the revision stays.
 */
export function writeLimit(db: Database, projectId: string, limit: number | null, expectedRevision: number): LimitWrite {
  const current = getLimit(db, projectId);
  if (current.revision !== expectedRevision) return { status: "conflict", limit: current.limit, revision: current.revision };
  if (current.limit === limit) return { status: "saved", limit, revision: current.revision, changed: false, before: current.limit };
  const at = new Date().toISOString();
  db.prepare<[string, number | null, number, string]>(
    "INSERT INTO project_active_card_limits(project_id, card_limit, revision, updated_at) VALUES (?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET card_limit=excluded.card_limit, revision=excluded.revision, updated_at=excluded.updated_at",
  ).run(projectId, limit, current.revision + 1, at);
  return { status: "saved", limit, revision: current.revision + 1, changed: true, before: current.limit };
}

export function setOverage(db: Database, projectId: string, overage: { since: string; cause: string } | null): void {
  db.prepare<[string | null, string | null, string]>("UPDATE project_active_card_limits SET overage_since=?, overage_cause=? WHERE project_id=?").run(overage?.since ?? null, overage?.cause ?? null, projectId);
}

// --- The automatic limit ---

export interface AutoChange { at: string; from: number; to: number; forecast: number; share: number; usual: number }
export interface AutoLimit {
  auto: boolean; min: number | null; max: number | null; change: AutoChange | null;
  /** The cards the Slots queue takes off now: the limit in force plus this is what the subscriptions allow. */
  slotsCut: number; slotsDownAt: string | null; slotsUpAt: string | null;
  /** What the last check of the sweep said; read it only while its revision is the limit's. */
  check: AutoCheck | null;
}

/** A project without a row is Manual, with no bounds and no automatic change. */
export function getAutoLimit(db: Database, projectId: string): AutoLimit {
  const row = db.prepare<[string], { auto: number; min: number | null; max: number | null; changed_at: string | null; changed_from: number; changed_to: number; forecast: number; share: number; usual: number; slots_cut: number; slots_down_at: string | null; slots_up_at: string | null; last_check: string | null }>(
    "SELECT auto, min, max, changed_at, changed_from, changed_to, forecast, share, usual, slots_cut, slots_down_at, slots_up_at, last_check FROM project_auto_limits WHERE project_id=?").get(projectId);
  if (!row) return { auto: false, min: null, max: null, change: null, slotsCut: 0, slotsDownAt: null, slotsUpAt: null, check: null };
  const change = row.changed_at === null ? null : { at: row.changed_at, from: row.changed_from, to: row.changed_to, forecast: row.forecast, share: row.share, usual: row.usual };
  return { auto: row.auto === 1, min: row.min, max: row.max, change, slotsCut: row.slots_cut, slotsDownAt: row.slots_down_at, slotsUpAt: row.slots_up_at, check: row.last_check === null ? null : JSON.parse(row.last_check) as AutoCheck };
}

/** The admission log's path of the automatic limit: its changes, and why it left a limit as it was. */
export const AUTO_LIMIT_PATH = "automatic limit";

/** A settings write drops the last check: its text was written for other settings. */
export function saveAutoSettings(db: Database, projectId: string, { auto, min, max, slotsCut }: Pick<AutoLimit, "auto" | "min" | "max" | "slotsCut">): void {
  db.prepare<[string, number, number | null, number | null, number]>(
    "INSERT INTO project_auto_limits(project_id, auto, min, max, slots_cut) VALUES (?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET auto=excluded.auto, min=excluded.min, max=excluded.max, slots_cut=excluded.slots_cut, last_check=NULL",
  ).run(projectId, auto ? 1 : 0, min, max, slotsCut);
}

/** Only a step of the subscriptions records a change, in their own numbers; the six-hour pause is read from it. */
export function saveAutoChange(db: Database, projectId: string, change: AutoChange): void {
  db.prepare<[string, number, number, number, number, number, string]>("UPDATE project_auto_limits SET changed_at=?, changed_from=?, changed_to=?, forecast=?, share=?, usual=? WHERE project_id=?")
    .run(change.at, change.from, change.to, change.forecast, change.share, change.usual, projectId);
}

/** The Slots reduction; `down` or `up` is the time of a step of the queue's own, which the hourly wait is read from. */
export function saveSlotsCut(db: Database, projectId: string, slotsCut: number, step: { down?: string; up?: string } = {}): void {
  db.prepare<[number, string | null, string | null, string]>("UPDATE project_auto_limits SET slots_cut=?, slots_down_at=COALESCE(?, slots_down_at), slots_up_at=COALESCE(?, slots_up_at) WHERE project_id=?")
    .run(slotsCut, step.down ?? null, step.up ?? null, projectId);
}

export function saveAutoCheck(db: Database, projectId: string, check: AutoCheck): void {
  db.prepare<[string, string]>("UPDATE project_auto_limits SET last_check=? WHERE project_id=?").run(JSON.stringify(check), projectId);
}

// --- The audit ---

export type AuditOutcome = "admitted" | "refused" | "held" | "resumed" | "limit_changed" | "overage" | "overage_cleared" | "reservation_unknown" | "reservation_released";
export interface AuditEntry { projectId: string; taskId?: string | null; taskKey?: string | null; path: string; actor: string; outcome: AuditOutcome; occupancy: number | null; limit: number | null; cause: string; dedupe?: string }

/**
 * Writes one entry; with `dedupe`, an entry is not written again while the latest decision for the same card and path is still the same one (an automated hold
 * repeats every sweep). A hold, then its resume, then a hold at the same limit gives both hold rows: the resume in between ends the first.
 */
export function recordAudit(db: Database, entry: AuditEntry): boolean {
  if (entry.dedupe !== undefined) {
    const last = db.prepare<[string, string | null, string], { outcome: string; dedupe: string | null }>("SELECT outcome, dedupe FROM active_card_audit WHERE project_id=? AND task_id IS ? AND path=? ORDER BY id DESC LIMIT 1").get(entry.projectId, entry.taskId ?? null, entry.path);
    if (last?.outcome === entry.outcome && last.dedupe === entry.dedupe) return false;
  }
  db.prepare<(string | number | null)[]>("INSERT INTO active_card_audit(project_id, task_id, task_key, at, path, actor, outcome, occupancy, card_limit, cause, dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(entry.projectId, entry.taskId ?? null, entry.taskKey ?? null, new Date().toISOString(), entry.path, entry.actor, entry.outcome, entry.occupancy, entry.limit, entry.cause, entry.dedupe ?? null);
  return true;
}

/**
 * The audit paths of a role assigned above the limit. Each names the route and says its caller is unverified, because the origin line shows the path as it is. The card took a slot with the
 * write, holds none, or the host read could not tell: only the first may be read as where a slot came from.
 */
const OVER_LIMIT_PATH = `${OVER_LIMIT_ACTOR}: role assigned above the limit`;
/** The audit path of a Start now above the limit: the start took the card's slot. */
export const OVER_LIMIT_START_PATH = `${OVER_LIMIT_ACTOR}: card started above the limit`;
export const OVER_LIMIT_RESUME_PATH = `${OVER_LIMIT_ACTOR}: card resumed above the limit`;
/** The cause of an overage episode that such a start opened. */
export const OVER_LIMIT_START_OVERAGE_CAUSE = "owner_app_start_exception";
/** How the launch audit words an attempt of a card that already held its slot: it gave the card none, so it is not the slot's origin. */
export const EXISTING_SLOT_CAUSE = "the card already holds a slot";
/** The audit path of the start queue's holds and reminders: none of them gives a card a slot. */
export const START_QUEUE_PATH = "start queue";
export const OVER_LIMIT_PATH_HOLDER = `${OVER_LIMIT_PATH}, slot taken`;
export const OVER_LIMIT_PATH_NO_SLOT = `${OVER_LIMIT_PATH}, no slot taken`;
export const OVER_LIMIT_PATH_UNVERIFIED = `${OVER_LIMIT_PATH}, slot not verified`;
/** The cause of an overage episode that this kind of assignment opened. */
export const OVER_LIMIT_OVERAGE_CAUSE = "owner_app_role_exception";

/** The latest over-limit assignment or start of each card in this tracker, read by id from the audit (not from its newest rows). */
export function lastOverLimitAssignments(db: Database, projectId: string, taskIds: readonly string[]): Map<string, string> {
  if (!taskIds.length) return new Map();
  return new Map(db.prepare<[string, string, string], { task_id: string; at: string }>(
    "SELECT task_id, MAX(at) AS at FROM active_card_audit WHERE project_id=? AND actor=? AND outcome='admitted' AND task_id IN (SELECT value FROM json_each(?)) GROUP BY task_id")
    .all(projectId, OVER_LIMIT_ACTOR, JSON.stringify(taskIds)).map((row) => [row.task_id, row.at] as const));
}

export interface AuditRow { id: number; at: string; path: string; actor: string; outcome: AuditOutcome; taskKey: string | null; occupancy: number | null; limit: number | null; cause: string }
export function listAudit(db: Database, projectId: string, limit = 50): AuditRow[] {
  return db.prepare<[string, number], { id: number; at: string; path: string; actor: string; outcome: AuditOutcome; task_key: string | null; occupancy: number | null; card_limit: number | null; cause: string }>("SELECT id, at, path, actor, outcome, task_key, occupancy, card_limit, cause FROM active_card_audit WHERE project_id=? ORDER BY id DESC LIMIT ?")
    .all(projectId, limit).map((row) => ({ id: row.id, at: row.at, path: row.path, actor: row.actor, outcome: row.outcome, taskKey: row.task_key, occupancy: row.occupancy, limit: row.card_limit, cause: row.cause }));
}

// --- Reservations ---

/** A launch that takes longer than this wakes reconciliation: it becomes `unknown`, which still holds the slot and is never read as a confirmed no-start. */
export const RESERVATION_TTL_MS = 30 * 60_000;
export type ReservationState = "reserved" | "unknown" | "attached" | "released";
export interface Reservation { id: string; projectId: string; taskId: string; path: string; actor: string; state: ReservationState; threadId: string | null; createdAt: string; updatedAt: string; expiresAt: string }
interface ReservationRow { id: string; project_id: string; task_id: string; path: string; actor: string; state: ReservationState; thread_id: string | null; created_at: string; updated_at: string; expires_at: string }
const toReservation = (row: ReservationRow): Reservation => ({ id: row.id, projectId: row.project_id, taskId: row.task_id, path: row.path, actor: row.actor, state: row.state, threadId: row.thread_id, createdAt: row.created_at, updatedAt: row.updated_at, expiresAt: row.expires_at });

/** Any unresolved launch reservation of the card (in flight or unknown), on whatever path: a fresh launch never starts beside one. */
export const openReservationOf = (db: Database, taskId: string): Reservation | undefined => {
  const row = db.prepare<[string], ReservationRow>("SELECT * FROM active_card_reservations WHERE task_id=? AND state IN ('reserved','unknown') ORDER BY created_at LIMIT 1").get(taskId);
  return row && toReservation(row);
};
export const getReservation = (db: Database, id: string): Reservation | undefined => {
  const row = db.prepare<[string], ReservationRow>("SELECT * FROM active_card_reservations WHERE id=?").get(id);
  return row && toReservation(row);
};
/** The mark a spawned session carries in its first prompt, so recovery can find the one session of exactly this launch. */
export const slotMarker = (reservationId: string) => `<!-- work-board-slot:${reservationId} -->`;
export function insertReservation(db: Database, input: { projectId: string; taskId: string; path: string; actor: string; threadId?: string | undefined }, nowMs = Date.now()): Reservation {
  const id = randomUUID(), at = new Date(nowMs).toISOString();
  db.prepare<(string | null)[]>("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, thread_id, created_at, updated_at, expires_at) VALUES (?,?,?,?,?,'reserved',?,?,?,?)")
    .run(id, input.projectId, input.taskId, input.path, input.actor, input.threadId ?? null, at, at, new Date(nowMs + RESERVATION_TTL_MS).toISOString());
  return getReservation(db, id)!;
}
/**
 * The attempt that holds a reservation (it keeps the id; no other launch is ever given it) ends it: `attached` when its session is linked, `released` when it is confirmed
 * that nothing started, `unknown` when the outcome is lost. It also settles one the sweep already marked unknown while the launch was still in flight. A session id the
 * reservation is already bound to must match. False when the reservation was resolved by someone else meanwhile.
 */
export function settleAttempt(db: Database, id: string, to: "attached" | "released" | "unknown", threadId?: string): boolean {
  return db.prepare<[string, string | null, string, string, string | null, string | null]>("UPDATE active_card_reservations SET state=?, thread_id=COALESCE(?, thread_id), updated_at=? WHERE id=? AND state IN ('reserved','unknown') AND (? IS NULL OR thread_id IS NULL OR thread_id=?)")
    .run(to, threadId ?? null, new Date().toISOString(), id, threadId ?? null, threadId ?? null).changes > 0;
}
/** The sweep: an in-flight launch past its time becomes unknown (it keeps the slot). */
export const expireReservation = (db: Database, id: string, nowIso: string) =>
  db.prepare<[string, string, string]>("UPDATE active_card_reservations SET state='unknown', updated_at=? WHERE id=? AND state='reserved' AND expires_at<=?").run(nowIso, id, nowIso).changes > 0;
/** Recovery or the owner resolves exactly an unknown reservation, never one still in flight. */
export const resolveUnknown = (db: Database, id: string, to: "attached" | "released") =>
  db.prepare<[string, string, string]>("UPDATE active_card_reservations SET state=?, updated_at=? WHERE id=? AND state='unknown'").run(to, new Date().toISOString(), id).changes > 0;

/** Binds an unknown launch to the session that carries its mark. */
export const bindReservation = (db: Database, id: string, threadId: string) => db.prepare<[string, string, string]>("UPDATE active_card_reservations SET thread_id=?, updated_at=? WHERE id=? AND state='unknown' AND thread_id IS NULL").run(threadId, new Date().toISOString(), id).changes > 0;
