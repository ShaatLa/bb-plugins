import { PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { clampWaitReason, WAIT_REASON_MAX_LENGTH } from "../shared/wait-reason";
import type { TasksApiStore } from "../api";
import { executorHolderRoles } from "../config/executor-holder-roles";
import { workerAttachmentSql } from "../activity/qualification";
import { computeOccupancy, factsCover, linkSignature, readWorkFacts, type Occupancy, type OccupancyOptions, type WorkFacts, type UnresolvedDiagnostic } from "./occupancy";
import { openGateAttemptOf } from "./gate-store";
import { unsettledQueueDelivery, unsettledText } from "../queue/queue-starts";
import { dropEpisode, openHandoffs } from "./background-episodes";
import { asResumed, claimedAhead, forgetReturn, returnedHolders, returnQueue, type Returner, type ReturnQueue, type ReturnKind } from "../pause/returners";
import { isClosedIn } from "../db/status-sql";
import { ACTIVE_CARD_LIMIT_CODE, OVER_LIMIT_ACTOR } from "../shared/active-limit";
import { getLimit, insertReservation, openReservationOf, OVER_LIMIT_OVERAGE_CAUSE, OVER_LIMIT_PATH_HOLDER, OVER_LIMIT_PATH_NO_SLOT, OVER_LIMIT_PATH_UNVERIFIED, OVER_LIMIT_START_OVERAGE_CAUSE, OVER_LIMIT_START_PATH, OVER_LIMIT_RESUME_PATH, recordAudit, setOverage, settleAttempt, type Reservation } from "./store";
import { livePauseSql } from "../pause/live";
import { slotRuling, startCap } from "./started";
import { cardComment } from "../notices/once";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const LIMIT_CODE = ACTIVE_CARD_LIMIT_CODE;

/** Where a start came from, as the audit names it. */
export type AdmissionPath = "manual start" | "queue start" | "delegate" | "existing thread" | "attach" | "role change";

export class ProjectLimitRefusal extends PluginCliError {
  constructor(readonly key: string, readonly occupied: number, readonly limit: number, readonly what: "start" | "resume" = "start", readonly unproven = false, blocker?: UnresolvedDiagnostic) {
    super(what === "resume"
      ? `${LIMIT_CODE}: ${key} stays paused: resuming it needs a new active-card slot and ${occupied} of ${limit} are in use in this project${unproven ? `, and a free slot is not proven. ${diagnosticText(blocker)}` : ". Resume it again when a slot frees"}; nothing was changed`
      : `${LIMIT_CODE}: ${key} cannot take a new active-card slot: ${occupied} of ${limit} are in use in this project. Put it in the start queue and it starts or reminds when a slot frees: bb work-board queue add ${key} --start`, { code: LIMIT_CODE });
  }
}

/** A new slot while the host cannot yet show which cards a running session works on: nothing was reserved or started, and the same request can be sent again. */
export class OccupancyProofRefusal extends PluginCliError {
  constructor(readonly key: string, readonly occupied: number, readonly limit: number, blocker?: UnresolvedDiagnostic) {
    super(`${LIMIT_CODE}: ${key} was not given a new active-card slot: the host could not yet show which cards a running session works on (${occupied} of ${limit} slots in use are verified). ${diagnosticText(blocker)}`, { code: LIMIT_CODE });
  }
}
export const diagnosticText = (blocker?: UnresolvedDiagnostic) => blocker ? `${blocker.key} / ${blocker.threadId} [${blocker.reasonCode}]: ${blocker.reason}. ${blocker.recovery}` : "Wait for the host and retry.";

/** A fresh launch while the card has a launch whose outcome is not settled: nothing was started, and the earlier launch keeps its reservation. */
export class LaunchUnresolvedRefusal extends PluginCliError {
  constructor(readonly key: string, readonly state: "reserved" | "unknown" | "attachment_pending") {
    super(`project_active_card_launch_unresolved: ${key} has a launch that is ${state === "reserved" ? "still in flight" : state === "unknown" ? "of unknown outcome" : "waiting for its session to be attached"}, so a new launch was not started. ${state === "reserved" ? "Wait for it to finish" : "Check the session it may have started; the owner resolves it from the cards window on the board once its outcome is known"}`, { code: "project_active_card_launch_unresolved" });
  }
}

/** A launch or send of a card whose earlier send to a session is not settled (in flight, unconfirmed, or accepted with the hold still open): nothing was sent, and the earlier input keeps the card. */
export class QueueDeliveryRefusal extends PluginCliError {
  constructor(readonly key: string, readonly detail: string) {
    super(`project_active_card_launch_unresolved: ${detail}, so a new launch of ${key} was not started`, { code: "project_active_card_launch_unresolved" });
  }
}

/** The one same-card fence every ordinary launch asks, before any limit is read (a limit that is Off or a slot the card already holds change nothing). Only the exact queue attempt making its own send is exempt. */
export function assertNoUnsettledDelivery(db: Database, taskId: string, exceptQueueStart?: string): void {
  const row = unsettledQueueDelivery(db, taskId);
  if (!row || row.id === exceptQueueStart) return;
  const card = cardOf(db, taskId);
  throw new QueueDeliveryRefusal(card?.key ?? taskId, unsettledText(row, card?.key ?? taskId));
}

/** A Spawn Gate start of a project with a limit waits while Spawn Gate does not advertise the slot-reservation protocol: held, never started unmediated. */
export const SPAWN_GATE_HOLD = `${LIMIT_CODE}: this project has an active-card limit, and Spawn Gate does not currently advertise slot reservation, so starts through it are held. Update Spawn Gate, turn the limit off in the cards window on the board, or use a start Work Board can admit`;

/** The text a held start or queue head shows; the machine's thread capacity is a different limit and has its own line. */
export const holdText = (occupied: number, limit: number, unproven = false) => `project active-card limit: ${occupied} of ${limit} slots in use${unproven ? " (not all sessions could be attributed yet)" : ""}`;

interface CardRow { project_id: string; key: string; type: string; archived: number }
const cardOf = (db: Database, taskId: string) => db.prepare<[string], CardRow>("SELECT t.project_id, p.prefix || '-' || t.number AS key, t.type, t.archived_at IS NOT NULL AS archived FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId);

export type Admission =
  | { kind: "off" }
  | { kind: "exempt" }
  | { kind: "holds"; occupancy: Occupancy }
  | { kind: "admitted"; occupancy: Occupancy; reservation: Reservation | null }
  | { kind: "full"; occupancy: Occupancy; limit: number }
  /** A new slot cannot be proven free: the verified count leaves room, but sessions whose work could not be attributed might fill it. Retryable; nothing is reserved. */
  | { kind: "unproven"; occupancy: Occupancy; limit: number };

/**
 * Whether `taskId` may take a slot now, read from Work Board's records and the host facts read before. It never writes, so display and sweeps can ask.
 * A card that already holds a slot (a lead, work, a start in flight) keeps it and continues; a closed or archived card and an epic are not admitted work.
 */
export function inspectAdmission(db: Database, taskId: string, facts?: WorkFacts, verified = true, options: OccupancyOptions & { atLimit?: number } = {}, nowMs = Date.now()): Admission {
  const card = cardOf(db, taskId);
  if (!card) return { kind: "off" };
  const limit = options.atLimit ?? getLimit(db, card.project_id).limit;
  if (limit === null) return { kind: "off" };
  if (card.type === "epic") return { kind: "exempt" };
  const occupancy = computeOccupancy(db, card.project_id, facts, verified, nowMs, options);
  if (occupancy.holders.some((holder) => holder.taskId === taskId)) return { kind: "holds", occupancy };
  if (occupancy.count >= limit) return { kind: "full", occupancy, limit };
  // A new slot needs complete attribution for every relevant session: any card whose possibly running session could not be attributed leaves the count unproven, whatever room seems left.
  if (occupancy.proofUnverified || occupancy.unresolvedTaskIds.length) return { kind: "unproven", occupancy, limit };
  return { kind: "admitted", occupancy, reservation: null };
}

/**
 * Takes a slot for `taskId`, inside the caller's transaction, or throws `ProjectLimitRefusal`. With `reserve` a new slot is held by a reservation (one per card and
 * path, so a retry of the same launch finds its own); without it the caller's own write (a link, a start row) is the hold. The refusal is audited after the
 * enclosing transaction has unwound, so a rollback never erases it. `tolerate` is for a session that already exists (Spawn Gate's attach): it is admitted
 * and the overage is left to the sweep to record. `overLimit` is the owner app's confirmed Start now: a full limit admits the card and records the exception.
 */
export function admit(db: Database, input: { queue?: OccupancyOptions | undefined; taskId: string; path: AdmissionPath; actor: string; threadId?: string; facts?: WorkFacts | undefined; verified?: boolean | undefined; reserve?: boolean; tolerate?: boolean; overLimit?: boolean | undefined; exceptQueueStart?: string | undefined }): Admission {
  const card = cardOf(db, input.taskId)!;
  // A fresh launch never reuses or settles another launch's reservation: no call carries a durable attempt id, so the same card, path or session proves nothing.
  // Both hold stores are checked: a Work Board start never begins beside an unresolved Spawn Gate attempt of the card, and the reverse holds in the gate's own admission.
  const launching = input.reserve || input.path === "manual start" || input.path === "queue start";
  // An ordinary launch of a card whose queue delivery is unsettled is refused even when the card already holds a slot; the exact queue attempt making its own send is the one exemption.
  if (input.reserve) assertNoUnsettledDelivery(db, input.taskId, input.exceptQueueStart);
  const local = input.reserve ? openReservationOf(db, input.taskId) : undefined;
  const gate = launching ? openGateAttemptOf(db, input.taskId) : undefined;
  const unresolved = local ? { id: local.id, state: local.state as "reserved" | "unknown" } : gate ? { id: gate.reservationId, state: gate.state as "reserved" | "unknown" | "attachment_pending" } : undefined;
  if (unresolved) {
    queueMicrotask(() => { try { recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "refused", occupancy: null, limit: getLimit(db, card.project_id).limit, cause: `a launch of this card is ${unresolved.state} (${unresolved.id}); the new launch was refused`, dedupe: `unresolved:${unresolved.id}:${unresolved.state}` }); } catch { /* the database may be closed */ } });
    throw new LaunchUnresolvedRefusal(card.key, unresolved.state);
  }
  const result = inspectAdmission(db, input.taskId, input.facts, input.verified, input.queue);
  if (result.kind === "full") {
    // A session that already exists cannot be refused, so a card it newly puts over the limit is recorded: the slot's origin is then this attach.
    if (input.tolerate) {
      recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: "attach", actor: input.actor, outcome: "admitted", occupancy: result.occupancy.count + 1, limit: result.limit, cause: slotRuling(db, card.project_id, input.taskId)(`a session that already exists was attached over the limit (${holdText(result.occupancy.count, result.limit)}); it cannot be refused`) });
      return { kind: "admitted", occupancy: result.occupancy, reservation: null };
    }
    const { occupancy, limit } = result;
    if (input.overLimit) {
      recordStartException(db, input.taskId, occupancy.count, limit);
      return { kind: "admitted", occupancy, reservation: null };
    }
    queueMicrotask(() => { try { recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "refused", occupancy: occupancy.count, limit, cause: holdText(occupancy.count, limit) }); } catch { /* the database may be closed */ } });
    throw new ProjectLimitRefusal(card.key, occupancy.count, limit);
  }
  if (result.kind === "unproven") {
    // A session that already exists cannot be refused; the sweep records any overage.
    if (input.tolerate) return { kind: "admitted", occupancy: result.occupancy, reservation: null };
    const { occupancy, limit } = result;
    const blocker = occupancy.unresolved[0];
    queueMicrotask(() => { try { recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "held", occupancy: occupancy.count, limit, cause: `${holdText(occupancy.count, limit, true)}; ${diagnosticText(blocker)}`, dedupe: `proof:${limit}:${occupancy.count}:${blocker?.taskId}:${blocker?.threadId}:${blocker?.reasonCode}` }); } catch { /* the database may be closed */ } });
    throw new OccupancyProofRefusal(card.key, occupancy.count, limit, blocker);
  }
  if (result.kind !== "admitted") return result;
  // The card takes a new slot by this start, whatever an earlier return left.
  forgetReturn(db, input.taskId);
  // The rule is read before the reservation is written.
  const ruled = slotRuling(db, card.project_id, input.taskId, { holders: result.occupancy.holders });
  const reservation = input.reserve ? insertReservation(db, { projectId: card.project_id, taskId: input.taskId, path: input.path, actor: input.actor, threadId: input.threadId }) : null;
  recordAudit(db, { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, path: input.path, actor: input.actor, outcome: "admitted", occupancy: result.occupancy.count + 1, limit: getLimit(db, card.project_id).limit, cause: ruled(reservation ? `slot reserved (${reservation.id})` : "slot taken by the start") });
  return { ...result, reservation };
}

/**
 * The card takes a slot above a full limit by the owner's confirmed Start now: one audit entry, the card comment and, when this start is what takes the project from at the limit
 * to above it, the overage episode. Inside the transaction that claims the start, so a claim that fails records nothing.
 */
function recordStartException(db: Database, taskId: string, occupied: number, limit: number): void {
  const { project_id: projectId, key } = cardOf(db, taskId)!;
  const base = { projectId, taskId, taskKey: key, actor: OVER_LIMIT_ACTOR, limit };
  const before = `${holdText(occupied, limit)} before this start`;
  forgetReturn(db, taskId);
  recordAudit(db, { ...base, path: OVER_LIMIT_START_PATH, outcome: "admitted", occupancy: occupied + 1, cause: `started above the limit by the owner-app route (caller unverified): ${before}; new starts wait while no slot is free` });
  if (occupied === limit && getLimit(db, projectId).overageSince === null) {
    setOverage(db, projectId, { since: new Date().toISOString(), cause: OVER_LIMIT_START_OVERAGE_CAUSE });
    recordAudit(db, { ...base, path: "manual start", outcome: "overage", occupancy: occupied + 1, cause: `${OVER_LIMIT_START_OVERAGE_CAUSE}: ${holdText(occupied + 1, limit)}; later starts are held, nothing is stopped` });
  }
  cardComment(db, taskId, `Active-card limit exception on ${key}: started above the limit (${before}) by ${OVER_LIMIT_ACTOR}, Start now. New starts wait while no slot is free`, new Date().toISOString());
}

/** Records a deliberate owner-app resume when the slot is full or cannot be proven free. */
export function recordResumeException(db: Database, taskId: string, hold: { occupied: number; limit: number; unproven?: true }): void {
  const { project_id: projectId, key } = cardOf(db, taskId)!;
  const base = { projectId, taskId, taskKey: key, actor: OVER_LIMIT_ACTOR, limit: hold.limit };
  const before = holdText(hold.occupied, hold.limit, hold.unproven);
  const detail = hold.unproven ? `slot availability unverified (${before})` : `above the limit (${before} before this resume)`;
  recordAudit(db, { ...base, path: OVER_LIMIT_RESUME_PATH, outcome: "admitted", occupancy: hold.occupied + 1, cause: `resumed by the owner-app route (caller unverified): ${detail}` });
  if (!hold.unproven && hold.occupied === hold.limit && getLimit(db, projectId).overageSince === null) {
    setOverage(db, projectId, { since: new Date().toISOString(), cause: "owner_app_resume_exception" });
    recordAudit(db, { ...base, path: "resume", outcome: "overage", occupancy: hold.occupied + 1, cause: `owner_app_resume_exception: ${holdText(hold.occupied + 1, hold.limit)}; later starts are held, nothing is stopped` });
  }
  cardComment(db, taskId, `Active-card limit exception on ${key}: resumed ${detail} by ${OVER_LIMIT_ACTOR}, Resume now. New starts wait while no slot is free`, new Date().toISOString());
}

/**
 * The async entry of a launch: the host is read first (never inside a transaction), then the slot is reserved in one local transaction. Returns the reservation
 * to settle, or null when there is no limit or the card already holds its slot. Throws `ProjectLimitRefusal` at the limit.
 */
export async function reserveSlot(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; path: AdmissionPath; actor: string; threadId?: string; exceptQueueStart?: string | undefined }): Promise<Reservation | null> {
  const db = bb.storage.database();
  // Before the Off return: the same-card fence does not depend on the limit.
  assertNoUnsettledDelivery(db, input.taskId, input.exceptQueueStart);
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

/** A new start the queue holds back because the project has its cap of started, unfinished cards; a manual start does not ask. */
export interface StartedCapHold { kind: "started_cap"; occupancy: Occupancy; started: number; cap: number; datePaused: number }

/**
 * `inspectAdmission` for a new start from the queue: the cards ahead of it in the line for a slot (paused cards that are ready, or may be ready by a clear not yet settled, and urgent
 * starts) hold the slots they would take, so the queue never overtakes them; a card not yet started also waits at the started cap. A manual start does not ask this.
 * `atLimit` asks as if that were the project's limit; only a look ahead passes it, and it does not raise the started cap. `queue` is the what-if count this answer was
 * judged by: the automatic start's own claim and reservation must count the same way.
 */
export function queueAdmission(db: Database, taskId: string, facts?: WorkFacts, verified?: boolean, options: { ignoreLaunchId?: string; atLimit?: number } = {}): (Admission | StartedCapHold) & { returning: Returner[]; queue: OccupancyOptions } {
  const card = cardOf(db, taskId);
  const queue = card ? returnQueue(db, card.project_id, facts, verified, { ...options, presumeCleared: true }) : undefined;
  const returning = queue ? claimedAhead(queue, [taskId]) : [];
  const what = asResumed(returning);
  const counted = queue ? { ...options, paused: queue.expired, ...what } : options;
  const result = inspectAdmission(db, taskId, facts, verified, counted);
  if (card && (result.kind === "admitted" || result.kind === "full" || result.kind === "unproven")) {
    const cap = startCap(db, card.project_id, result.occupancy.holders, { notHolding: what.working });
    if (cap.capped(taskId)) return { kind: "started_cap", occupancy: result.occupancy, started: cap.started.size, cap: cap.cap!, datePaused: cap.datePaused, returning, queue: counted };
  }
  return { ...result, returning, queue: counted };
}

export interface QueueHold {
  occupied: number; limit: number; unproven?: true;
  /** The cards a free slot is held for. */
  returning?: Returner[];
  /** The cards that came back and hold a slot now. */
  returned?: Returner[];
  /** The hold is the started cap, not the active limit: `occupied` of `limit` cards are started. */
  cap?: { datePaused: number };
  /** The held card is urgent; `exempt` is the started cap it is past. */
  urgent?: { exempt: number | null };
}

/** Display only (the queue's waiting line, the reminder gate): the card needs a new slot and none is free for the queue. It reserves nothing; the start's own admission checks again. */
export function projectHold(db: Database, taskId: string, facts?: WorkFacts, verified?: boolean, atLimit?: number): QueueHold | null {
  const result = queueAdmission(db, taskId, facts, verified, atLimit === undefined ? {} : { atLimit });
  if (result.kind === "started_cap") return { occupied: result.started, limit: result.cap, cap: { datePaused: result.datePaused } };
  if (result.kind !== "full" && result.kind !== "unproven") return null;
  const projectId = cardOf(db, taskId)!.project_id;
  // A return that already committed holds its slot as an ordinary card; the line keeps naming it.
  const returned = (result.kind === "full" ? returnedHolders(db, projectId, new Set(result.occupancy.holders.map((holder) => holder.taskId))) : [])
    .filter((entry) => entry.taskId !== taskId && !result.returning.some((card) => card.taskId === entry.taskId));
  let urgent: QueueHold["urgent"];
  if (db.prepare<[string], { priority: string }>("SELECT priority FROM tasks WHERE id=?").get(taskId)?.priority === "urgent") {
    const { cap, started } = startCap(db, projectId, result.occupancy.holders);
    urgent = { exempt: cap !== null && started.size >= cap && !started.has(taskId) ? cap : null };
  }
  return { occupied: result.occupancy.count, limit: result.limit, ...(result.kind === "unproven" ? { unproven: true as const } : {}), ...(result.returning.length ? { returning: result.returning } : {}), ...(returned.length ? { returned } : {}), ...(urgent ? { urgent } : {}) };
}

/**
 * A look ahead counts only a card the extra slot is for: the current limit holds it and `atLimit` admits it to a new slot. One that can start
 * already, because it holds a slot or is an epic, never counts.
 */
export const startsOnlyAt = (db: Database, taskId: string, facts: WorkFacts | undefined, verified: boolean | undefined, atLimit: number): boolean =>
  queueAdmission(db, taskId, facts, verified, { atLimit }).kind === "admitted" && projectHold(db, taskId, facts, verified) !== null;

/** A queue hold's text: the started cap, or the active limit with the card a slot is held for and the returned card that took one. */
export function queueHoldText(hold: QueueHold): string {
  if (hold.cap) return `project started-card cap: ${hold.occupied} of ${hold.limit} started (2× limit; ${hold.cap.datePaused} on date pause not counted)`;
  const urgent = hold.urgent ? ` (Urgent — ${hold.urgent.exempt === null ? "takes the next free place" : `exempt from ${hold.urgent.exempt}-started cap`})` : "";
  const base = `${holdText(hold.occupied, hold.limit, hold.unproven)}${urgent}`;
  const more = (cards: readonly Returner[]) => cards.length > 1 ? ` +${cards.length - 1}` : "";
  const waiting = hold.returning ?? [], back = hold.returned ?? [];
  const [first] = waiting, [taken] = back;
  const held = first ? `; held for ${first.kind === "urgent start" ? `urgent start ${first.key}` : `returning ${first.key} (${first.kind})`}${more(waiting)}` : "";
  return `${base}${held}${taken ? `; a slot is taken by returned ${taken.key} (${taken.kind})${more(back)}` : ""}`;
}

/** The roles that start work on a card: the lead, the builder roles, and the roles the project names as executor holders. */
const SLOT_ROLES = new Set(["lead", "executor", "designer", "qa"]);

/** An owner-app role write that the limit would refuse, admitted above it by the owner's confirmed exception: what was observed before the write, and the host read the comparison after it must reuse. */
export interface RoleException { projectId: string; taskId: string; taskKey: string; observed: number; limit: number; nowMs: number; facts: WorkFacts | undefined; hostVerified: boolean }

/**
 * The facts of the card the write touched are valid only for the link rows they were read for, and the write itself changes one of them: they are judged again for that card alone, after the
 * qualification of every touched link is shown unchanged. Nothing else can have changed them, since the write and this check run in one synchronous transaction.
 */
const afterOwnWrite = (facts: WorkFacts | undefined, taskId: string): WorkFacts | undefined => {
  const seen = facts?.get(taskId);
  if (!facts || !seen) return facts;
  const { valid: _own, ...rest } = seen;
  return new Map(facts).set(taskId, rest);
};

/**
 * A role that starts work needs the card's slot, read where the role is written (inside the caller's transaction, from Work Board's own records). A session that already exists
 * (Spawn Gate's attach) is admitted and the overage is recorded by the sweep; a roleless attach is a reference and takes nothing.
 * With `overLimit` (only the owner app's confirmed request) a refusal for a full limit is not thrown: the exception is returned for the caller to record once the role is written.
 * Capacity that is free, a card that already holds a slot, a roleless change and a role that needs no slot are admitted as ever and return null.
 */
export function admitRole(db: Database, input: { taskId: string; role: string | null; path: string; actor: string; host?: { facts?: WorkFacts | undefined; verified?: boolean | undefined } | undefined; overLimit?: boolean }): RoleException | null {
  if (!input.role) return null;
  const card = cardOf(db, input.taskId);
  if (!card || !(SLOT_ROLES.has(input.role) || executorHolderRoles(db, card.project_id).includes(input.role))) return null;
  if (input.overLimit) {
    const nowMs = Date.now();
    const result = inspectAdmission(db, input.taskId, input.host?.facts, input.host?.verified, {}, nowMs);
    if (result.kind === "full") return { projectId: card.project_id, taskId: input.taskId, taskKey: card.key, observed: result.occupancy.count, limit: result.limit, nowMs, facts: input.host?.facts, hostVerified: input.host?.facts !== undefined && input.host.verified === true && result.occupancy.verified && factsCover(db, card.project_id, input.host.facts) };
  }
  admit(db, { taskId: input.taskId, path: "role change", actor: `${input.actor} (${input.path})`, tolerate: input.path === "Spawn Gate RPC", facts: input.host?.facts, verified: input.host?.verified });
  return null;
}

/** Whether a link counts as card work in the host's prequalified facts (the same rule the occupancy count and the pause-ending loop use). */
export function linkQualifies(db: Database, linkId: string): boolean {
  return Boolean(db.prepare<[string], { q: number }>(`SELECT ${workerAttachmentSql("x")} AS q FROM task_threads x WHERE x.id=?`).get(linkId)?.q);
}

/**
 * Records, in the caller's transaction and after the role is written, an exception `admitRole` returned: one audit entry, and the overage episode when this assignment is what took the
 * project from at the limit to above it. The facts behind the count are a prequalified summary, so the count after the write is only claimed when the host read was complete and the write left
 * the qualification of every link it touched (the target and a demoted incumbent) as it was (`qualificationUnchanged`), judged at the same time and with the same facts; otherwise only the
 * count observed before the write is recorded and nothing is said about the card's slot or the overage.
 */
export function recordRoleException(db: Database, exception: RoleException, input: { role: string; threadId: string; qualificationUnchanged: boolean }): { postCount: number | null; holds: boolean | null; text: string } {
  const { projectId, taskId, taskKey, observed, limit, nowMs } = exception;
  const after = exception.hostVerified && input.qualificationUnchanged ? computeOccupancy(db, projectId, afterOwnWrite(exception.facts, taskId), true, nowMs) : null;
  const verified = after !== null && after.verified;
  const holds = verified ? after.holders.some((holder) => holder.taskId === taskId) : null;
  const before = `${holdText(observed, limit)} before this write`;
  // With no verified count after the write, nothing is said about the card's slot: the copy states only what was observed before it.
  const text = !verified ? `${before}; whether the card holds a slot is not verified`
    : holds ? `${before}; ${after.count} of ${limit} after it, and the card holds a slot`
      : `${before}; ${after.count} of ${limit} after it, and the card holds no slot`;
  const cause = `role ${input.role} on @thread:${input.threadId} was assigned over the limit by the owner-app route (caller unverified): ${text}${holds ? "; new starts wait while no slot is free" : ""}`;
  recordAudit(db, { projectId, taskId, taskKey, path: holds === null ? OVER_LIMIT_PATH_UNVERIFIED : holds ? OVER_LIMIT_PATH_HOLDER : OVER_LIMIT_PATH_NO_SLOT, actor: OVER_LIMIT_ACTOR, outcome: "admitted", occupancy: verified ? after.count : null, limit, cause });
  // A verified crossing this assignment caused (it added a holder at the limit) opens the episode; an episode already open, or any crossing that is not verified, is left to the sweep and keeps its own cause.
  if (verified && holds && observed === limit && after.count > limit && getLimit(db, projectId).overageSince === null) {
    setOverage(db, projectId, { since: new Date(nowMs).toISOString(), cause: OVER_LIMIT_OVERAGE_CAUSE });
    recordAudit(db, { projectId, taskId, taskKey, path: "role change", actor: OVER_LIMIT_ACTOR, outcome: "overage", occupancy: after.count, limit, cause: `${OVER_LIMIT_OVERAGE_CAUSE}: ${holdText(after.count, limit)}; later starts are held, nothing is stopped` });
  }
  return { postCount: verified ? after.count : null, holds, text };
}

/**
 * The pause-ending reasons that give the card its slot back under ordinary admission. A takeover is one of them: its pause end sits in the same transaction as the write of the thread that took
 * over, so declining to end the pause at a full limit never fails or interrupts that write; a card that thread already works on holds its slot and is not held. A turn that already began is held
 * earlier, by `turnStartCheck`, before it starts, and what gets through is recorded by `noteReturned`.
 */
const RESUME_REASONS = new Set(["resume", "expired", "signal_cleared", "takeover"]);

/** What a return pass decided for a card in line: `resumeHold`'s answer for it, and what brought it there. */
export interface ReturnVerdict { hold: ReturnType<typeof resumeHold>; back: ReturnKind }

/** Judges every card in line from one count of the project, in the order of the line; the host-proof rules are `resumeHold`'s. */
export function judgeReturns(db: Database, projectId: string, host: { facts?: WorkFacts; verified?: boolean }, nowMs: number): ReadonlyMap<string, ReturnVerdict> {
  const queue = returnQueue(db, projectId, host.facts, host.verified, { hintsUnresolved: true }, nowMs);
  const { limit } = getLimit(db, projectId);
  const { occupancy } = queue;
  if (limit === null || !occupancy) return new Map();
  const claimed = queue.claimed.map((card) => card.taskId);
  const blind = host.facts !== undefined && host.facts.size === 0 && host.verified === false;
  // An urgent start is in line but has no pause to end: dispatch starts it.
  const returns = queue.waiting.filter((card): card is Returner<ReturnKind> => card.kind !== "urgent start");
  return new Map(returns.map((card): [string, ReturnVerdict] => {
    const ahead = claimed.indexOf(card.taskId);
    if (ahead < 0) return [card.taskId, { back: card.kind, hold: { occupied: queue.occupied, limit } }];
    const doubted = [...occupancy.proofTaskIds, ...occupancy.unresolvedTaskIds].some((id) => id !== card.taskId);
    const hold = blind || doubted ? { occupied: occupancy.count + ahead, limit, unproven: true as const, blocker: occupancy.unresolved.find((item) => item.taskId !== card.taskId) ?? occupancy.unresolved[0] } : null;
    return [card.taskId, { back: card.kind, hold }];
  }));
}

/**
 * A paused card that would resume without a slot stays paused until ordinary admission, unless it still holds a confirmed delivery slot. `ending` are the pauses about
 * to end; another applied pause keeps the card paused, so nothing is taken. Read from Work Board's own records; the card is evaluated as paused even when its deadline has passed.
 */
export function resumeHold(db: Database, taskId: string, ending: readonly string[], reason: string, host?: { facts?: WorkFacts; verified?: boolean }): { occupied: number; limit: number; unproven?: true; blocker?: UnresolvedDiagnostic } | null {
  if (!RESUME_REASONS.has(reason)) return null;
  const card = cardOf(db, taskId);
  // An archived card takes no slot.
  if (card?.archived) return null;
  const now = new Date().toISOString();
  // A card that only waited for the owner's answer comes back at once, whatever the count says.
  if (reason === "signal_cleared" && ending.length && ending.every((id) => db.prepare<[string, string], { signal: string }>("SELECT signal FROM task_pauses WHERE id=? AND task_id=?").get(id, taskId)?.signal === "owner_question")) return null;
  const others = db.prepare<[string, string], { id: string; signal: string }>(`SELECT id, signal FROM task_pauses x WHERE x.task_id=? AND x.applied=1 AND ${livePauseSql("x")} AND x.signal<>'held'`).all(taskId, now).filter((row) => !ending.includes(row.id));
  if (others.some((row) => row.signal !== "background")) return null;
  if (others.length) {
    // Only background rows remain. Ending the others gives the card a slot only if those rows would keep one for it (the retention) and it does not hold one already: a new hold needs a free slot.
    if (!card || !computeOccupancy(db, card.project_id, host?.facts, host?.verified, Date.now(), { paused: new Set([taskId]), ignorePauses: new Set(ending) }).holders.some((holder) => holder.taskId === taskId)) return null;
  }
  // A card that would hold no slot once these pauses are gone needs none, however full the project is. A takeover is excluded: the thread taking over is not written yet.
  if (card && reason !== "takeover") {
    const resumed = computeOccupancy(db, card.project_id, host?.facts, host?.verified, Date.now(), { resumed: new Set([taskId]), ignorePauses: new Set(ending), hintsUnresolved: true });
    if (![...resumed.holders.map((holder) => holder.taskId), ...resumed.unresolvedTaskIds, ...resumed.proofTaskIds].includes(taskId)) return null;
  }
  // This entry point reads no host: a count alone is never proof that a slot is free. A worker the records say is starting or working on another card, with nothing to attribute it, keeps the
  // return unproven (the card stays paused and the same resume is judged again); the card's own session is not counted against it, since the return adds at most this card.
  // Returns go in order: cards that became ready earlier keep their claim, and cards waiting past a deadline do not count against each other. A takeover is a session's write, not a return in line.
  const queue = card && reason !== "takeover" ? returnQueue(db, card.project_id, host?.facts, host?.verified) : undefined;
  const result = inspectAdmission(db, taskId, host?.facts, host?.verified, { paused: new Set([taskId, ...(queue?.expired ?? [])]), ...(queue ? asResumed(claimedAhead(queue, [taskId])) : {}), hintsUnresolved: true });
  if (result.kind === "full") return { occupied: result.occupancy.count, limit: result.limit };
  return result.kind === "unproven" && ((host?.facts !== undefined && host.facts.size === 0 && host.verified === false) || result.occupancy.proofTaskIds.some((id) => id !== taskId) || result.occupancy.unresolvedTaskIds.some((id) => id !== taskId)) ? { occupied: result.occupancy.count, limit: result.limit, unproven: true, blocker: result.occupancy.unresolved.find(item => item.taskId !== taskId) ?? result.occupancy.unresolved[0] } : null;
}

/**
 * An automatic resume held for want of a slot is written once; the pass that finally lets it through is the automatic resume. A return that takes a new slot (`takes`) is
 * written whether or not it waited, with the rule that gave it the slot; call before the pause rows are deleted.
 */
export function noteResume(db: Database, taskId: string, hold: { occupied: number; limit: number; unproven?: true; blocker?: UnresolvedDiagnostic } | null, takes = false): void {
  const card = cardOf(db, taskId);
  if (!card) return;
  const base = { projectId: card.project_id, taskId, taskKey: card.key, path: "resume", actor: "Work Board" };
  if (hold) { recordAudit(db, { ...base, outcome: "held", occupancy: hold.occupied, limit: hold.limit, cause: `${holdText(hold.occupied, hold.limit, hold.unproven)}; ${hold.unproven ? diagnosticText(hold.blocker) : "the card stays paused until a slot frees"}`, dedupe: hold.unproven ? `resume-proof:${hold.limit}:${hold.occupied}:${hold.blocker?.taskId}:${hold.blocker?.threadId}:${hold.blocker?.reasonCode}` : `resume:${hold.limit}` }); return; }
  const last = db.prepare<[string], { outcome: string; path: string }>("SELECT outcome, path FROM active_card_audit WHERE task_id=? ORDER BY id DESC LIMIT 1").get(taskId);
  const waited = last?.outcome === "held" && last.path === "resume";
  if (waited || takes) recordAudit(db, { ...base, outcome: "resumed", occupancy: null, limit: getLimit(db, card.project_id).limit, cause: slotRuling(db, card.project_id, taskId)(waited ? "a slot freed: the paused card resumed" : "the paused card took a free slot") });
}

/**
 * The read-only look before a Work Board start that Spawn Gate will admit (the slot is Spawn Gate's to reserve, never Work Board's): the card has no unresolved launch and a new
 * slot is free. Throws what `admit` would; the gate's own reserve arbitrates the race. It writes nothing, except with `overLimit` (the owner app's confirmed Start now) at a full
 * limit: the exception is recorded and true says the launch must carry it to that reserve.
 */
export function precheckGateStart(db: Database, input: { queue?: OccupancyOptions | undefined; taskId: string; facts?: WorkFacts | undefined; verified?: boolean | undefined; overLimit?: boolean | undefined }): boolean {
  const card = cardOf(db, input.taskId);
  if (!card) return false;
  const unresolved = openGateAttemptOf(db, input.taskId) ?? openReservationOf(db, input.taskId);
  if (unresolved) throw new LaunchUnresolvedRefusal(card.key, unresolved.state as "reserved" | "unknown" | "attachment_pending");
  const result = inspectAdmission(db, input.taskId, input.facts, input.verified, input.queue);
  if (result.kind === "full") {
    if (!input.overLimit) throw new ProjectLimitRefusal(card.key, result.occupancy.count, result.limit);
    recordStartException(db, input.taskId, result.occupancy.count, result.limit);
    return true;
  }
  if (result.kind === "unproven") throw new OccupancyProofRefusal(card.key, result.occupancy.count, result.limit, result.occupancy.unresolved[0]);
  return false;
}

/**
 * The input of a dispatch is the owner's own only when the host says a user wrote it and no thread sent it. Text and actor names prove nothing, and neither does a plugin origin, except that a
 * message this plugin sent itself is never the owner's (the host records it as a user's with no sender).
 */
export const isOwnerInput = (row: { initiator?: string | undefined; senderThreadId?: string | null | undefined; originPluginId?: string | null | undefined }, ownPluginId: string): boolean =>
  row.initiator === "user" && row.senderThreadId === null && row.originPluginId !== ownPluginId;

/** The links that do card work: the current lead (even one promoted from an inherited parent link), or a worker. Never a manager, a bare parent reference or a retired lead. The check and the pause-ending loop share it. */
export const cardWorkLinkSql = (alias: string) => `((${alias}.role='lead' AND ${alias}.historical_lead=0) OR ${workerAttachmentSql(alias)})`;

interface TurnCard { taskId: string; projectId: string; key: string; worker: boolean }

/**
 * The cards of `threadId` that a new turn on it would take off a manual or background pause (the pauses `endPauses` ends for `turn_started`), in a project with a limit. Only links that do card work
 * qualify (`cardWorkLinkSql`: a current lead or a worker, never a manager, a bare inherited parent link or a retired lead); the dispatch gate's pause-ending loop uses the same qualification.
 * A card another applied pause keeps paused is not one; a card that only has an unapplied pause gives nothing back.
 */
function turnCards(db: Database, threadId: string, markedIn: readonly string[] = [], reporters: readonly string[] = []): TurnCard[] {
  const now = new Date().toISOString();
  // A card whose background handoff window is open is judged like a marked one even when the sweep already removed its pause: the report takes its normal durable claim.
  // Only an actual report from the session that ran the command, reaching the card's own current lead, takes the handoff over, and only while the origin link is still the one it was admitted under.
  const handoffs: string[] = [];
  for (const handoff of openHandoffs(db)) {
    if (linkSignature(db, handoff.taskId, handoff.threadId) !== handoff.link) { dropEpisode(db, handoff.pauseId); continue; }
    if (reporters.includes(handoff.threadId)) handoffs.push(handoff.taskId);
  }
  const leading = handoffs.length ? db.prepare<[string, string], { task_id: string }>("SELECT task_id FROM task_threads WHERE thread_id=? AND role='lead' AND historical_lead=0 AND task_id IN (SELECT value FROM json_each(?))").all(threadId, JSON.stringify(handoffs)).map((row) => row.task_id) : [];
  const marked = [...new Set([...markedIn, ...leading])];
  const paused = db.prepare<[string, string], { task_id: string; project_id: string; key: string; worker: number }>(
    `SELECT DISTINCT x.task_id, t.project_id, p.prefix || '-' || t.number AS key, ${workerAttachmentSql("x")} AS worker
     FROM task_threads x JOIN tasks t ON t.id=x.task_id JOIN projects p ON p.id=t.project_id JOIN project_active_card_limits l ON l.project_id=t.project_id AND l.card_limit IS NOT NULL
     WHERE x.thread_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND ${cardWorkLinkSql("x")}
       AND EXISTS (SELECT 1 FROM task_pauses a WHERE a.task_id=t.id AND a.signal IN ('manual','background') AND a.applied=1)
       AND NOT EXISTS (SELECT 1 FROM task_pauses o WHERE o.task_id=t.id AND o.applied=1 AND (o.until IS NULL OR o.until>?) AND o.signal<>'held' AND o.signal NOT IN ('manual','background'))`)
    .all(threadId, now).map((row) => ({ taskId: row.task_id, projectId: row.project_id, key: row.key, worker: Boolean(row.worker) }));
  if (!marked.length) return paused;
  // A marked card (its claim was settled, and the dispatch that carried it is seen again) is judged like a return from a pause: it needs a slot if the count no longer holds it.
  const again = db.prepare<[string, string], { task_id: string; project_id: string; key: string }>(
    `SELECT t.id AS task_id, t.project_id, p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id JOIN project_active_card_limits l ON l.project_id=t.project_id AND l.card_limit IS NOT NULL
     WHERE t.id IN (SELECT value FROM json_each(?)) AND t.archived_at IS NULL AND t.type<>'epic'
       AND EXISTS (SELECT 1 FROM task_threads x WHERE x.task_id=t.id AND x.thread_id=? AND ${cardWorkLinkSql("x")})`).all(JSON.stringify(marked), threadId)
    .map((row) => ({ taskId: row.task_id, projectId: row.project_id, key: row.key, worker: true }));
  const seen = new Set(paused.map((card) => card.taskId));
  return [...paused, ...again.filter((card) => !seen.has(card.taskId))];
}

/** How long after a claim settled a dispatch pass that was already running may still show its deferred row. */
const MARK_GRACE_MS = 60_000;

/**
 * The cards whose settled claim this dispatch carries. A settled claim leaves a local mark (card, thread, the queued row ids or the inline claim's window; it holds no slot) because the host hides
 * rows while a hook pass runs and restores the same ids on `wait`, so a sweep can misread a hidden row as a delivered one. When the same rows come back through the gate, the card is checked like a
 * return from a pause: not counted and no slot free means wait. A queued mark matches by row id (overlap, not the exact group); an inline mark matches a row created inside the claim's window.
 */
export function markedCards(db: Database, threadId: string, rows: readonly { id: string; createdAt: number }[]): string[] {
  if (!rows.length) return [];
  const ids = new Set(rows.map((row) => row.id));
  return db.prepare<[string], { task_id: string; dispatch_key: string; claimed_at: string; settled_at: string }>("SELECT task_id, dispatch_key, claimed_at, settled_at FROM active_card_turn_marks WHERE thread_id=?").all(threadId)
    .filter((mark) => mark.dispatch_key.startsWith("queued:")
      ? mark.dispatch_key.slice(7).split(",").some((id) => ids.has(id))
      : rows.some((row) => row.createdAt >= Date.parse(mark.claimed_at) - 5_000 && row.createdAt <= Date.parse(mark.settled_at) + MARK_GRACE_MS))
    .map((mark) => mark.task_id);
}

/** The projects a turn on `threadId` could return cards to: the host facts are read for them before the transaction. */
export const turnProjects = (db: Database, threadId: string, marked: readonly string[] = [], reporters: readonly string[] = []): string[] => [...new Set(turnCards(db, threadId, marked, reporters).map((card) => card.projectId))];

/** The thread events that mark a turn as started or accepted: the baseline of a claim and the evidence that settles it. */
export const TURN_EVENTS = ["turn/input/accepted", "turn/started"] as const;

export interface TurnHold { projectId: string; occupied: number; limit: number; keys: string[]; /** The hold is for unattributed sessions, not for a full count. */ proof?: true; blocker?: UnresolvedDiagnostic }

/** A project-wide what-if, shared only to refuse turns; a turn that can proceed always runs the ordinary transactional admission. */
export interface TurnHoldSnapshot { queue: ReturnQueue; holders: Set<string>; resumed: Map<string, boolean>; limit: number | null }
export function turnHoldSnapshot(db: Database, projectId: string, host: { facts?: WorkFacts; verified?: boolean }, nowMs: number): TurnHoldSnapshot {
  const queue = returnQueue(db, projectId, host.facts, host.verified, {}, nowMs);
  const resumed = new Map(db.prepare<[string], { id: string }>(`SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.project_id=? AND t.archived_at IS NULL AND t.type<>'epic' AND NOT ${isClosedIn("t")}`).all(projectId).map(row => [row.id, false]));
  const occupancy = computeOccupancy(db, projectId, host.facts, host.verified, nowMs, { paused: queue.expired, resumeHolders: resumed });
  return { queue, holders: new Set(occupancy.holders.map(holder => holder.taskId)), resumed, limit: occupancy.limit };
}

/** Derive only a full-limit refusal from the shared what-if. Uncertain and admissible turns go through the full check. */
export function cachedTurnHold(db: Database, threadId: string, snapshots: ReadonlyMap<string, TurnHoldSnapshot>, marked: readonly string[], reporters: readonly string[]): TurnHold | null {
  const projects = new Map<string, TurnCard[]>();
  for (const card of turnCards(db, threadId, marked, reporters)) projects.set(card.projectId, [...(projects.get(card.projectId) ?? []), card]);
  for (const [projectId, cards] of projects) {
    const snapshot = snapshots.get(projectId);
    if (!snapshot || snapshot.limit === null) continue;
    const before = new Set(snapshot.holders);
    const apply = (taskId: string, worker = false) => {
      const resumed = snapshot.resumed.get(taskId);
      if (resumed === undefined) return;
      if (resumed || worker) before.add(taskId); else before.delete(taskId);
    };
    for (const card of claimedAhead(snapshot.queue, cards.map(card => card.taskId))) apply(card.taskId, card.kind === "urgent start");
    const occupied = before.size;
    const gained: string[] = [];
    for (const card of cards) {
      const had = before.has(card.taskId);
      apply(card.taskId, card.worker);
      if (!had && before.has(card.taskId)) gained.push(card.key);
    }
    if (gained.length && before.size > snapshot.limit) return { projectId, occupied, limit: snapshot.limit, keys: gained };
  }
  return null;
}

/**
 * Whether a new turn on `threadId` may return its paused cards to the count now. Read inside the transaction that would end the pauses, so a second turn for the last slot sees
 * the first one's cards. The card that already holds a slot (a working session, a reservation) is not new; the turn is held when the cards it newly returns would put a project over
 * its limit. Nothing is written.
 */
export function turnStartCheck(db: Database, threadId: string, host: (projectId: string) => { facts?: WorkFacts | undefined; verified?: boolean | undefined } = () => ({}), marked: readonly string[] = [], reporters: readonly string[] = []): TurnHold | null {
  const byProject = new Map<string, TurnCard[]>();
  for (const card of turnCards(db, threadId, marked, reporters)) byProject.set(card.projectId, [...(byProject.get(card.projectId) ?? []), card]);
  for (const [projectId, cards] of byProject) {
    const { facts, verified } = host(projectId);
    const own = new Set(cards.map((card) => card.taskId));
    // Cards that became ready to return earlier keep their slots. A card waiting past a deadline does not count as holding one, this turn's own included: the turn is what would take it.
    const queue = returnQueue(db, projectId, facts, verified);
    const ahead = asResumed(claimedAhead(queue, [...own]));
    const before = computeOccupancy(db, projectId, facts, verified, Date.now(), { paused: queue.expired, ...ahead });
    const after = computeOccupancy(db, projectId, facts, verified, Date.now(), { paused: queue.expired, resumed: new Set([...ahead.resumed, ...own]), working: new Set([...ahead.working, ...cards.filter((card) => card.worker).map((card) => card.taskId)]) });
    const held = new Set(before.holders.map((holder) => holder.taskId));
    const gained = after.holders.filter((holder) => !held.has(holder.taskId) && own.has(holder.taskId));
    if (gained.length && after.limit !== null && after.count > after.limit) return { projectId, occupied: before.count, limit: after.limit, keys: gained.map((holder) => holder.key) };
    // A real gain of a new slot needs the same complete proof as a fresh start: with a session nobody could attribute, the room that seems left may be taken.
    if (gained.length && after.limit !== null && (after.proofUnverified || after.unresolvedTaskIds.length)) return { projectId, occupied: before.count, limit: after.limit, keys: gained.map((holder) => holder.key), proof: true, blocker: after.unresolved[0] };
  }
  return null;
}

/**
 * Call after `turnStartCheck` passed and before the pauses end, in the same transaction: the cards the turn returns are claimed, keyed to the dispatch (the queued rows' ids, so a retry or
 * replay of the same rows finds its own claim and takes nothing more; an inline dispatch has no id and is keyed by its thread) and to `baselineSeq`, the newest turn event of the thread read
 * before the dispatch. A second dispatch or a Spawn Gate reserve counts a claimed card even when the host snapshot does not show it (an inactive lead, a worker that is not the lead, a session
 * not started yet). Only `settleTurnClaims` removes it, on evidence.
 */
export function claimTurnCards(db: Database, threadId: string, dispatchKey: string, baselineSeq: number, marked: readonly string[] = [], nowMs = Date.now(), reporters: readonly string[] = []): string[] {
  const at = new Date(nowMs).toISOString();
  const claimed: string[] = [];
  for (const card of turnCards(db, threadId, marked, reporters)) {
    db.prepare<[string]>("DELETE FROM active_card_turn_marks WHERE task_id=?").run(card.taskId);
    db.prepare<[string, string, string, string, number, string]>("INSERT INTO active_card_turn_claims(task_id, project_id, thread_id, dispatch_key, baseline_seq, claimed_at) VALUES (?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET thread_id=excluded.thread_id, dispatch_key=excluded.dispatch_key, baseline_seq=excluded.baseline_seq, claimed_at=excluded.claimed_at, quiet_since=NULL WHERE active_card_turn_claims.dispatch_key<>excluded.dispatch_key OR active_card_turn_claims.thread_id<>excluded.thread_id")
      .run(card.taskId, card.projectId, threadId, dispatchKey, baselineSeq, at);
    claimed.push(card.taskId);
  }
  // The caller spends the handoff of these cards only once the transaction has committed.
  return claimed;
}

/**
 * A message the count holds asks, as a `resume` does, for each paused card its recipient leads to come back, so the return no longer depends on the message. Call inside the
 * transaction that judged the hold. A request that already waits keeps its place and is only marked. Returns the cards whose request this call made or marked.
 * Who is asked for is the lead link and the pause the message's turn would end, not who takes a slot: a card in a tracker with the limit off, an epic and a card another pause also
 * keeps paused are asked for too.
 */
export function requestHeldReturns(db: Database, threadId: string): { taskId: string; projectId: string }[] {
  const paused = db.prepare<[string], { taskId: string; projectId: string }>(
    `SELECT DISTINCT x.task_id AS taskId, t.project_id AS projectId FROM task_threads x JOIN tasks t ON t.id=x.task_id
     WHERE x.thread_id=? AND x.role='lead' AND x.historical_lead=0 AND t.archived_at IS NULL
       AND EXISTS (SELECT 1 FROM task_pauses a WHERE a.task_id=t.id AND a.signal IN ('manual','background') AND a.applied=1)`).all(threadId);
  const ask = db.prepare<[string, string, string]>("INSERT INTO task_pause_resume_requests(task_id,project_id,actor,requested_at,held_message) VALUES (?,?,'Work Board',?,1) ON CONFLICT(task_id) DO UPDATE SET held_message=1 WHERE held_message=0");
  const at = new Date().toISOString();
  return paused.filter(({ taskId, projectId }) => ask.run(taskId, projectId, at).changes > 0);
}

/**
 * The text a held turn shows as its wait reason. The host accepts at most `WAIT_REASON_MAX_LENGTH` UTF-16 code units and drops a longer reason (the message then fails instead of waiting), so the
 * text is a fixed short sentence plus as many leading card keys as fit with a " +N" for the rest. The list is read forward, once, only as far as the budget reaches, so its size does not matter,
 * and the reason is built once from the keys chosen. The audit row of the hold carries the whole explanation and every key. The message stays and the same attempt is judged again when it is retried;
 * a return the hold asked for does not wait for it.
 */
export const turnHoldText = (hold: TurnHold) => {
  if (hold.proof && hold.blocker) {
    const { key, threadId, reason, recovery } = hold.blocker;
    const prefix = `${LIMIT_CODE}: ${key} / ${threadId}: `;
    const full = `${prefix}${reason}. ${recovery}`;
    if (full.length <= WAIT_REASON_MAX_LENGTH) return full;
    const short = `${prefix}${recovery}`;
    return short.length <= WAIT_REASON_MAX_LENGTH ? short : `${prefix}Wait and retry.`.slice(0, WAIT_REASON_MAX_LENGTH);
  }
  const total = hold.keys.length;
  const countOf = (n: number) => `${n} card${n === 1 ? "" : "s"}`;
  const sentence = (cards: string) => `${LIMIT_CODE}: ${cards} would take a new slot; ${hold.occupied} of ${hold.limit} in use${hold.proof ? " and some running sessions could not be attributed yet" : ""}. The message stays queued; card returns do not wait for it`;
  const budget = WAIT_REASON_MAX_LENGTH - sentence("").length;
  // The most keys whose list, with the " +N" that counts the rest, fits the budget (the suffix grows or shrinks with N, so each prefix is judged with its own).
  let used = 0;
  let fit = 0;
  for (let index = 0; index < total; index++) {
    used += (index ? 2 : 0) + hold.keys[index]!.length;
    if (used > budget) break;
    const rest = total - index - 1;
    if (used + (rest ? ` +${rest}`.length : 0) <= budget) fit = index + 1;
  }
  const keys = fit === total ? hold.keys.join(", ") : fit ? `${hold.keys.slice(0, fit).join(", ")} +${total - fit}` : countOf(total);
  return clampWaitReason(sentence(keys));
};

/**
 * Records, once, that pauses ending (a turn that started, a takeover, a status change) gave `taskId` a slot with no admission: the one origin the card's slot has. Call inside the
 * transaction that ends them, before the rows are deleted. Nothing is held here; it is the trail of a return that bypasses `resumeHold`.
 */
export function noteReturned(db: Database, taskId: string, ending: readonly string[], reason: string, actor: string, note?: string): boolean {
  // A replaced pause is followed at once by its successor: the card never leaves the paused state.
  if ((RESUME_REASONS.has(reason) && reason !== "takeover") || reason === "replaced") return false;
  const card = cardOf(db, taskId);
  if (!card || card.type === "epic" || card.archived) return false;
  const { limit } = getLimit(db, card.project_id);
  if (limit === null) return false;
  const now = new Date().toISOString();
  const others = db.prepare<[string, string], { id: string }>(`SELECT id FROM task_pauses x WHERE x.task_id=? AND x.applied=1 AND ${livePauseSql("x")} AND x.signal<>'held'`).all(taskId, now).filter((row) => !ending.includes(row.id));
  if (others.length) return false;
  const before = computeOccupancy(db, card.project_id, undefined, true, Date.now(), { paused: new Set([taskId]) });
  const after = computeOccupancy(db, card.project_id, undefined, true, Date.now(), { resumed: new Set([taskId]) });
  if (before.holders.some((holder) => holder.taskId === taskId) || !after.holders.some((holder) => holder.taskId === taskId)) return false;
  return recordAudit(db, { projectId: card.project_id, taskId, taskKey: card.key, path: reason.replace(/_/g, " "), actor, outcome: "resumed", occupancy: after.count, limit,
    cause: slotRuling(db, card.project_id, taskId)(`a pause ended (${reason.replace(/_/g, " ")}${note ? `, ${note}` : ""}) and the card took its slot back without a new admission${after.count > limit ? `; ${holdText(after.count, limit)}` : ""}`) });
}
