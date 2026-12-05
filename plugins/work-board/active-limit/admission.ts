import { PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { executorHolderRoles } from "../config/executor-holder-roles";
import { computeOccupancy, readWorkFacts, type Occupancy, type WorkFacts } from "./occupancy";
import { openGateAttemptOf } from "./gate-store";
import { getLimit, insertReservation, openReservationOf, recordAudit, settleAttempt, type Reservation } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const LIMIT_CODE = "project_active_card_limit";

/** Where a start came from, as the audit names it. */
export type AdmissionPath = "manual start" | "scheduled start" | "queue start" | "delegate" | "existing thread" | "attach" | "role change";

export class ProjectLimitRefusal extends PluginCliError {
  constructor(readonly key: string, readonly occupied: number, readonly limit: number, readonly what: "start" | "resume" = "start") {
    super(what === "resume"
      ? `${LIMIT_CODE}: ${key} stays paused: resuming it needs a new active-card slot and ${occupied} of ${limit} are in use in this project. Resume it again when a slot frees; nothing was changed`
      : `${LIMIT_CODE}: ${key} cannot take a new active-card slot: ${occupied} of ${limit} are in use in this project. Put it in the start queue and it starts or reminds when a slot frees: bb work-board queue add ${key} --start`, { code: LIMIT_CODE });
  }
}

/** A fresh launch while the card has a launch whose outcome is not settled: nothing was started, and the earlier launch keeps its reservation. */
export class LaunchUnresolvedRefusal extends PluginCliError {
  constructor(readonly key: string, readonly state: "reserved" | "unknown" | "attachment_pending") {
    super(`project_active_card_launch_unresolved: ${key} has a launch that is ${state === "reserved" ? "still in flight" : state === "unknown" ? "of unknown outcome" : "waiting for its session to be attached"}, so a new launch was not started. ${state === "reserved" ? "Wait for it to finish" : "Check the session it may have started; the owner resolves it from the project settings once its outcome is known"}`, { code: "project_active_card_launch_unresolved" });
  }
}

/** A Spawn Gate start of a project with a limit waits while Spawn Gate does not advertise the slot-reservation protocol: held, never started unmediated. */
export const SPAWN_GATE_HOLD = `${LIMIT_CODE}: this project has an active-card limit, and Spawn Gate does not currently advertise slot reservation, so starts through it are held. Update Spawn Gate, turn the limit off in the project settings, or use a start Work Board can admit`;

/** The text a held start or queue head shows; the machine's thread capacity is a different limit and has its own line. */
export const holdText = (occupied: number, limit: number) => `project active-card limit: ${occupied} of ${limit} slots in use`;

interface CardRow { project_id: string; key: string; type: string; archived: number }
const cardOf = (db: Database, taskId: string) => db.prepare<[string], CardRow>("SELECT t.project_id, p.prefix || '-' || t.number AS key, t.type, t.archived_at IS NOT NULL AS archived FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId);

export type Admission =
  | { kind: "off" }
  | { kind: "exempt" }
  | { kind: "holds"; occupancy: Occupancy }
  | { kind: "admitted"; occupancy: Occupancy; reservation: Reservation | null }
  | { kind: "full"; occupancy: Occupancy; limit: number };

/**
 * Whether `taskId` may take a slot now, read from Work Board's records and the host facts read before. It never writes, so display and sweeps can ask.
 * A card that already holds a slot (a lead, work, a start in flight) keeps it and continues; a closed or archived card, an epic and a process card are not admitted work.
 */
export function inspectAdmission(db: Database, taskId: string, facts?: WorkFacts, verified = true, options: { paused?: ReadonlySet<string>; ignoreLaunchId?: string } = {}): Admission {
  const card = cardOf(db, taskId);
  if (!card) return { kind: "off" };
  const { limit } = getLimit(db, card.project_id);
  if (limit === null) return { kind: "off" };
  if (card.type === "epic" || db.prepare<[string], { one: number }>("SELECT 1 AS one FROM task_process_cards WHERE task_id=?").get(taskId)) return { kind: "exempt" };
  const occupancy = computeOccupancy(db, card.project_id, facts, verified, Date.now(), options);
  if (occupancy.holders.some((holder) => holder.taskId === taskId)) return { kind: "holds", occupancy };
  if (occupancy.count >= limit) return { kind: "full", occupancy, limit };
  return { kind: "admitted", occupancy, reservation: null };
}

/**
 * Takes a slot for `taskId`, inside the caller's transaction, or throws `ProjectLimitRefusal`. With `reserve` a new slot is held by a reservation (one per card and
 * path, so a retry of the same launch finds its own); without it the caller's own write (a link, a start row) is the hold. The refusal is audited after the
 * enclosing transaction has unwound, so a rollback never erases it. `tolerate` is for a session that already exists (Spawn Gate's attach): it is admitted
 * and the overage is left to the sweep to record.
 */
export function admit(db: Database, input: { taskId: string; path: AdmissionPath; actor: string; threadId?: string; facts?: WorkFacts | undefined; verified?: boolean | undefined; reserve?: boolean; tolerate?: boolean }): Admission {
  const card = cardOf(db, input.taskId)!;
  // A fresh launch never reuses or settles another launch's reservation: no call carries a durable attempt id, so the same card, path or session proves nothing.
  // Both hold stores are checked: a Work Board start never begins beside an unresolved Spawn Gate attempt of the card, and the reverse holds in the gate's own admission.
  const launching = input.reserve || input.path === "manual start" || input.path === "scheduled start" || input.path === "queue start";
  const local = input.reserve ? openReservationOf(db, input.taskId) : undefined;
  const gate = launching ? openGateAttemptOf(db, input.taskId) : undefined;
  const unresolved = local ? { id: local.id, state: local.state as "reserved" | "unknown" } : gate ? { id: gate.reservationId, state: gate.state as "reserved" | "unknown" | "attachment_pending" } : undefined;
  if (unresolved) {
    queueMicrotask(() => { try { recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "refused", occupancy: null, limit: getLimit(db, card.project_id).limit, cause: `a launch of this card is ${unresolved.state} (${unresolved.id}); the new launch was refused`, dedupe: `unresolved:${unresolved.id}:${unresolved.state}` }); } catch { /* the database may be closed */ } });
    throw new LaunchUnresolvedRefusal(card.key, unresolved.state);
  }
  const result = inspectAdmission(db, input.taskId, input.facts, input.verified);
  if (result.kind === "full") {
    if (input.tolerate) return { kind: "admitted", occupancy: result.occupancy, reservation: null };
    const { occupancy, limit } = result;
    queueMicrotask(() => { try { recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "refused", occupancy: occupancy.count, limit, cause: holdText(occupancy.count, limit) }); } catch { /* the database may be closed */ } });
    throw new ProjectLimitRefusal(card.key, occupancy.count, limit);
  }
  if (result.kind !== "admitted") return result;
  const reservation = input.reserve ? insertReservation(db, { projectId: card.project_id, taskId: input.taskId, path: input.path, actor: input.actor, threadId: input.threadId }) : null;
  recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "admitted", occupancy: result.occupancy.count + 1, limit: getLimit(db, card.project_id).limit, cause: reservation ? `slot reserved (${reservation.id})` : "slot taken by the start" });
  return { ...result, reservation };
}

/**
 * The async entry of a launch: the host is read first (never inside a transaction), then the slot is reserved in one local transaction. Returns the reservation
 * to settle, or null when there is no limit or the card already holds its slot. Throws `ProjectLimitRefusal` at the limit.
 */
export async function reserveSlot(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; path: AdmissionPath; actor: string; threadId?: string }): Promise<Reservation | null> {
  const db = bb.storage.database();
  const card = cardOf(db, input.taskId);
  if (!card || getLimit(db, card.project_id).limit === null) return null;
  const { facts, verified } = await readWorkFacts(bb, store, card.project_id);
  const result = store.transaction(() => admit(db, { ...input, facts, verified, reserve: true }));
  // Only the reservation this call created is the attempt's to settle; a card that already holds its slot takes none.
  return result.kind === "admitted" ? result.reservation : null;
}

/** The outcome of the launch the reservation was for: `attached` (a session exists and the card is linked) or `released` (confirmed that nothing started); `unknown` keeps the slot until recovery decides. */
export function settle(db: Database, reservation: Reservation | null, outcome: "attached" | "released" | "unknown", threadId?: string): void {
  if (!reservation || !settleAttempt(db, reservation.id, outcome, threadId)) return;
  if (outcome === "attached") return;
  const card = cardOf(db, reservation.taskId);
  recordAudit(db, { projectId: reservation.projectId, taskId: reservation.taskId, taskKey: card?.key ?? null, path: reservation.path, actor: reservation.actor, outcome: outcome === "unknown" ? "reservation_unknown" : "reservation_released", occupancy: null, limit: getLimit(db, reservation.projectId).limit, cause: outcome === "unknown" ? "the launch outcome is not known; the slot stays held until it is resolved" : "the launch is confirmed not to have started" });
}

/** The host facts for a project that has a limit; nothing is read for a project without one. */
export async function readFactsIfLimited(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<{ facts?: WorkFacts; verified?: boolean }> {
  if (getLimit(bb.storage.database(), projectId).limit === null) return {};
  return readWorkFacts(bb, store, projectId);
}

/** Display only (the queue's waiting line, the reminder gate): the card needs a new slot and none is free, read from Work Board's own records. It reserves nothing; the start's own admission checks again. */
export function projectHold(db: Database, taskId: string, facts?: WorkFacts, verified?: boolean): { occupied: number; limit: number } | null {
  const result = inspectAdmission(db, taskId, facts, verified);
  return result.kind === "full" ? { occupied: result.occupancy.count, limit: result.limit } : null;
}

/**
 * An automated start (a due scheduled start, a queue head's reminder) asks whether it may go now. At the limit it is held, with no attempt spent, and the hold is written once
 * while its cause stays the same; when it is let through after a hold that is an automatic resume. Returns the hold text, or null.
 */
export function automatedHold(db: Database, input: { taskId: string; path: AdmissionPath; actor: string; facts?: WorkFacts | undefined; verified?: boolean | undefined }): string | null {
  const result = inspectAdmission(db, input.taskId, input.facts, input.verified);
  const gate = openGateAttemptOf(db, input.taskId);
  if (gate) {
    const card = cardOf(db, input.taskId);
    if (card) recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "held", occupancy: null, limit: getLimit(db, card.project_id).limit, cause: `a Spawn Gate launch of this card is ${gate.state} (${gate.reservationId}); the start waits`, dedupe: `gate:${gate.reservationId}:${gate.state}` });
    return `project_active_card_launch_unresolved: a Spawn Gate launch of this card is ${gate.state}, so this start waits`;
  }
  if (result.kind === "off" || result.kind === "exempt" || result.kind === "holds") return null;
  const card = cardOf(db, input.taskId)!;
  const base = { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor };
  if (result.kind === "full") {
    const text = holdText(result.occupancy.count, result.limit);
    recordAudit(db, { ...base, outcome: "held", occupancy: result.occupancy.count, limit: result.limit, cause: `${text}; waits without spending an attempt`, dedupe: `${result.limit}` });
    return `${LIMIT_CODE}: ${text}`;
  }
  const last = db.prepare<[string], { outcome: string }>("SELECT outcome FROM active_card_audit WHERE task_id=? ORDER BY id DESC LIMIT 1").get(input.taskId);
  recordAudit(db, { ...base, outcome: last?.outcome === "held" ? "resumed" : "admitted", occupancy: result.occupancy.count + 1, limit: getLimit(db, card.project_id).limit, cause: last?.outcome === "held" ? "a slot freed: the held start goes ahead" : "slot taken by the start" });
  return null;
}

/** The roles that start work on a card: the lead, the roles whose start the Overview gate holds, and the roles the project names as executor holders. */
const SLOT_ROLES = new Set(["lead", "executor", "designer", "qa"]);

/**
 * A role that starts work needs the card's slot, read where the role is written (inside the caller's transaction, from Work Board's own records). A session that already exists
 * (Spawn Gate's attach) is admitted and the overage is recorded by the sweep; a roleless attach is a reference and takes nothing.
 */
export function admitRole(db: Database, input: { taskId: string; role: string | null; path: string; actor: string; host?: { facts?: WorkFacts | undefined; verified?: boolean | undefined } | undefined }): void {
  if (!input.role) return;
  const card = cardOf(db, input.taskId);
  if (!card || !(SLOT_ROLES.has(input.role) || executorHolderRoles(db, card.project_id).includes(input.role))) return;
  admit(db, { taskId: input.taskId, path: "role change", actor: `${input.actor} (${input.path})`, tolerate: input.path === "Spawn Gate RPC", facts: input.host?.facts, verified: input.host?.verified });
}

/** The pause-ending reasons that give the card its slot back. A takeover or a turn that already began is work that exists, and is counted and recorded rather than held. */
const RESUME_REASONS = new Set(["resume", "expired", "signal_cleared", "mode_change"]);

/**
 * A paused card that would resume without a slot stays paused until ordinary admission, unless it still holds a confirmed delivery slot. `ending` are the pauses about
 * to end; another applied pause keeps the card paused, so nothing is taken. Read from Work Board's own records; the card is evaluated as paused even when its deadline has passed.
 */
export function resumeHold(db: Database, taskId: string, ending: readonly string[], reason: string): { occupied: number; limit: number } | null {
  if (!RESUME_REASONS.has(reason)) return null;
  const now = new Date().toISOString();
  const others = db.prepare<[string, string], { id: string }>("SELECT id FROM task_pauses WHERE task_id=? AND applied=1 AND (until IS NULL OR until>?) AND signal<>'held'").all(taskId, now).filter((row) => !ending.includes(row.id));
  if (others.length) return null;
  const result = inspectAdmission(db, taskId, undefined, true, { paused: new Set([taskId]) });
  return result.kind === "full" ? { occupied: result.occupancy.count, limit: result.limit } : null;
}

/** An automatic resume held for want of a slot is written once; the pass that finally lets it through is the automatic resume. */
export function noteResume(db: Database, taskId: string, hold: { occupied: number; limit: number } | null): void {
  const card = cardOf(db, taskId);
  if (!card) return;
  const base = { projectId: card.project_id, taskId, taskKey: card.key, path: "resume", actor: "Work Board" };
  if (hold) { recordAudit(db, { ...base, outcome: "held", occupancy: hold.occupied, limit: hold.limit, cause: `${holdText(hold.occupied, hold.limit)}; the card stays paused until a slot frees`, dedupe: `resume:${hold.limit}` }); return; }
  const last = db.prepare<[string], { outcome: string; path: string }>("SELECT outcome, path FROM active_card_audit WHERE task_id=? ORDER BY id DESC LIMIT 1").get(taskId);
  if (last?.outcome === "held" && last.path === "resume") recordAudit(db, { ...base, outcome: "resumed", occupancy: null, limit: getLimit(db, card.project_id).limit, cause: "a slot freed: the paused card resumed" });
}

/**
 * The read-only look before a Work Board start that Spawn Gate will admit (the slot is Spawn Gate's to reserve, never Work Board's): the card has no unresolved launch and a new
 * slot is free. Throws what `admit` would, but writes and audits nothing; the gate's own reserve arbitrates the race.
 */
export function precheckGateStart(db: Database, input: { taskId: string; facts?: WorkFacts | undefined; verified?: boolean | undefined }): void {
  const card = cardOf(db, input.taskId);
  if (!card) return;
  const unresolved = openGateAttemptOf(db, input.taskId) ?? openReservationOf(db, input.taskId);
  if (unresolved) throw new LaunchUnresolvedRefusal(card.key, unresolved.state as "reserved" | "unknown" | "attachment_pending");
  const result = inspectAdmission(db, input.taskId, input.facts, input.verified);
  if (result.kind === "full") throw new ProjectLimitRefusal(card.key, result.occupancy.count, result.limit);
}
