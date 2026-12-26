import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishProjectsChanged, publishTasksChanged } from "../api";
import { refusePluginWrite } from "../config/manager-settings";
import { sweepStartQueues } from "../queue/start-queue";
import { autoDispatchEnabled } from "../queue/auto-settings";
import { dispatchProject, sweepReturns } from "../queue/auto-dispatch";
import { pruneReturns } from "../pause/returners";
import { PolicyReadError, resolveMode } from "../schedule/policy";
import { errorMessage } from "../shared/errors";
import { holdText } from "./admission";
import { readGateCapability } from "./gate";
import { listUnresolvedGateAttempts } from "./gate-store";
import { gateReconcileOutput, GATE_PLUGIN } from "../shared/active-gate";
import { OVER_LIMIT_ACTOR } from "../shared/active-limit";
import { computeOccupancy, readWorkFacts, type WorkFacts } from "./occupancy";
import { TURN_EVENTS } from "./admission";
import { isClosedIn } from "../db/status-sql";
import { observeHolds } from "./origin";
import { startCap } from "./started";
import { searchAttentionMarker } from "../steer";
import { AUTO_LIMIT_PATH, bindReservation, expireReservation, getAutoLimit, getLimit, lastOverLimitAssignments, recordAudit, resolveUnknown, setOverage, slotMarker, writeLimit } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Whether the owner may turn the limit on for this project. A project that launches through Spawn Gate needs Spawn Gate's fresh, authenticated capability read: without it the answer is no, and there is no unchecked fallback. */
export async function enablement(bb: BbPluginApi, store: TasksApiStore, projectId: string): Promise<{ allowed: boolean; reason?: string }> {
  const linked = store.tasks.getProject(projectId)?.linkedBbProjectId;
  if (!linked) return { allowed: true };
  try {
    if ((await resolveMode(bb, linked)) !== "spawn_gate") return { allowed: true };
    const capability = await readGateCapability(bb);
    return capability.ok ? { allowed: true } : { allowed: false, reason: `Spawn Gate starts this project's cards, and ${capability.reason}, so the limit cannot be turned on or raised here.` };
  } catch (error) {
    return { allowed: false, reason: error instanceof PolicyReadError ? error.message : `could not check how this project starts cards: ${errorMessage(error)}` };
  }
}

/** Wakes ordinary queue evaluation: a raised or removed limit frees slots, and the start queue looks again at once. */
export function wakeQueues(bb: BbPluginApi, store: TasksApiStore): void {
  // Paused cards that wait for a slot come first; their pass runs before the queue's own.
  void sweepReturns(bb, store);
  void sweepStartQueues(bb, (projectId, taskId) => publishTasksChanged(bb, taskId, projectId), Date.now, store);
}

/** A write the automatic limit itself makes: a step of the sweep, or the move into bounds that a settings change needs. */
export interface AutomaticWrite {
  /** The audit's words for a sweep's step; without it the write is the settings change of the owner or the manager. */
  step?: { cause: string };
  /** Read inside the write transaction: false drops the write. */
  current: () => boolean;
  /** Saved inside the same transaction as the limit. */
  save: () => void;
}

/**
 * The one writer of the project's active-card limit, for the owner, for the manager's authorized change and for the automatic limit: checked against
 * the revision it was read at, in one transaction with the revision advance and the audit entry. `authorize` runs first inside that transaction and
 * names the manager session; with it, anything but a saved result throws, so the whole transaction, the authorization included, is rolled back.
 * While the limit is automatic only an `automatic` write is taken.
 */
export async function writeActiveCardLimit(bb: BbPluginApi, store: TasksApiStore, { projectId, limit, expectedRevision }: { projectId: string; limit: number | null; expectedRevision: number }, authorize?: () => string, automatic?: AutomaticWrite) {
  const db = bb.storage.database();
  const refused = (message: string) => { if (authorize) throw new Error(message); const current = getLimit(db, projectId); return { status: "refused" as const, limit: current.limit, revision: current.revision, message }; };
  // While Spawn Gate starts the project's cards, only a step towards stricter is allowed: turning it off or lowering it. Turning it on or raising it is refused.
  const now = getLimit(db, projectId).limit;
  const stricter = limit === null || limit === now || (now !== null && limit < now);
  const { facts, verified } = await readWorkFacts(bb, store, projectId);
  // The launch policy is read last, after the host read, so the answer is the latest one before the write.
  const linkedAtCheck = store.tasks.getProject(projectId)?.linkedBbProjectId ?? null;
  const gate = !stricter ? await enablement(bb, store, projectId) : { allowed: true as boolean, reason: undefined as string | undefined };
  if (!gate.allowed) return refused(gate.reason!);
  const relinked = "The project's bb link changed while Spawn Gate was checked; try again.";
  const changedMeanwhile = "The limit changed since it was read; the current value is shown.";
  const isAutomatic = "The active-card limit is automatic; switch it to Manual to set a number.";
  const result = store.transaction(() => {
    const manager = authorize?.();
    // The capability was read for this link; if the project's link moved meanwhile, the read does not cover it.
    if (!stricter && (store.tasks.getProject(projectId)?.linkedBbProjectId ?? null) !== linkedAtCheck) {
      if (manager) throw new Error(relinked);
      return { status: "relinked" as const };
    }
    if (!automatic && getAutoLimit(db, projectId).auto) {
      if (manager) throw new Error(isAutomatic);
      return { status: "automatic" as const };
    }
    if (automatic && !automatic.current()) {
      if (manager) throw new Error(changedMeanwhile);
      return { status: "stale" as const };
    }
    const written = writeLimit(db, projectId, limit, expectedRevision);
    if (manager && written.status === "conflict") throw new Error(`The limit changed since it was read (revision ${written.revision}); read it again and prepare a new authorization`);
    if (written.status === "saved" && written.changed) {
      const count = computeOccupancy(db, projectId, facts, verified).count;
      const lowered = limit !== null && (written.before === null || limit < written.before) && count > limit;
      const who = automatic?.step ? { path: AUTO_LIMIT_PATH, actor: "Work Board" } : { path: manager ? "manager setting" : "owner app", actor: manager ?? "owner" };
      recordAudit(db, { projectId, ...who, outcome: "limit_changed", occupancy: count, limit,
        cause: `limit ${written.before ?? "off"} → ${limit ?? "off"}${automatic?.step ? `; ${automatic.step.cause}` : ""}${lowered ? `; ${count} are in use, nothing is stopped or archived` : ""}` });
    }
    if (written.status === "saved") automatic?.save();
    return written;
  });
  if (result.status === "relinked") return refused(relinked);
  if (result.status === "automatic") return refused(isAutomatic);
  if (result.status === "stale") { const current = getLimit(db, projectId); return { status: "conflict" as const, limit: current.limit, revision: current.revision, message: changedMeanwhile }; }
  if (result.status === "conflict") return { status: "conflict" as const, limit: result.limit, revision: result.revision, message: changedMeanwhile };
  if (result.changed) {
    publishProjectsChanged(bb, projectId);
    // A queued card's waiting line names the limit, and the queue's views read it again only on a card's change.
    for (const { task_id } of db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_queue WHERE project_id=?").all(projectId)) publishTasksChanged(bb, task_id, projectId);
    if (limit === null || (result.before !== null && limit > result.before) || result.before === null) {
      wakeQueues(bb, store);
      // The sweeps above cover reminders and returns; with automatic dispatch the free slot's queued card is started here.
      if (autoDispatchEnabled(db, projectId)) void dispatchProject(bb, store, projectId);
    }
  }
  return { status: "saved" as const, limit: result.limit, revision: result.revision };
}

function autoLimitView(db: Database, projectId: string) {
  const { auto, min, max, slotsCut, check } = getAutoLimit(db, projectId);
  // A check says nothing about a limit that was written after it.
  return { enabled: auto, min, max, slotsCut, check: check && check.revision === getLimit(db, projectId).revision ? check : null };
}

export function activeLimitHandlers(bb: BbPluginApi, store: TasksApiStore) {
  const db = bb.storage.database();
  const requireProject = (projectId: string) => {
    if (!store.tasks.getProject(projectId)) throw new Error(`Project not found: ${projectId}`);
  };
  return {
    async getActiveCardLimit({ projectId }: { projectId: string }) {
      requireProject(projectId);
      const { facts, verified } = await readWorkFacts(bb, store, projectId);
      // The last read that waits: the limit, the Slots reduction and the automatic limit's text below come from one moment.
      const allowed = await enablement(bb, store, projectId);
      const occupancy = computeOccupancy(db, projectId, facts, verified);
      const reservations = new Map(db.prepare<[string], { id: string; task_id: string; state: "reserved" | "unknown" }>("SELECT id, task_id, state FROM active_card_reservations WHERE project_id=? AND state IN ('reserved','unknown')").all(projectId).map((row) => [row.task_id, row] as const));
      const origins = observeHolds(db, projectId, occupancy.holders, occupancy.verified);
      const capped = startCap(db, projectId, occupancy.holders);
      // History only: when a role was last assigned to the card above the limit in this tracker. It never gives a card a slot.
      const assigned = lastOverLimitAssignments(db, projectId, occupancy.holders.map((holder) => holder.taskId));
      // A claim whose 5-minute quiet clock is already running settles on its own and is not offered for manual release.
      const turnClaims = new Map(db.prepare<[string], { task_id: string; dispatch_key: string; claimed_at: string }>("SELECT task_id, dispatch_key, claimed_at FROM active_card_turn_claims WHERE project_id=? AND quiet_since IS NULL").all(projectId).map((row) => [row.task_id, { dispatchKey: row.dispatch_key, claimedAt: row.claimed_at }] as const));
      const tasks = occupancy.holders.flatMap((holder) => store.tasks.getTask(holder.taskId) ?? []);
      const exemptions = store.tasks.planExemptions(tasks);
      return {
        limit: occupancy.limit, revision: occupancy.revision, count: occupancy.count, pending: occupancy.pending, overLimit: occupancy.overLimit, verified: occupancy.verified, readAt: occupancy.readAt, unresolved: occupancy.unresolved,
        holders: occupancy.holders.map((holder) => ({ ...holder, fastTrack: exemptions.get(holder.taskId)?.active === true, origin: origins.get(holder.taskId) ?? null, ...(assigned.has(holder.taskId) ? { overLimitAssignedAt: assigned.get(holder.taskId)! } : {}), ...(turnClaims.has(holder.taskId) ? { turnClaim: turnClaims.get(holder.taskId)! } : {}), ...(reservations.has(holder.taskId) ? { reservation: reservations.get(holder.taskId)!.state, reservationId: reservations.get(holder.taskId)!.id } : {}) })),
        enablement: allowed,
        gateAttempts: listUnresolvedGateAttempts(db, projectId).map((attempt) => ({ attemptId: attempt.attemptId, reservationId: attempt.reservationId, taskId: attempt.taskId, key: attempt.taskKey, state: attempt.state as "reserved" | "unknown" | "attachment_pending", slot: attempt.slot, threadId: attempt.threadId, pendingReason: attempt.pendingReason, createdAt: attempt.createdAt })),
        auto: autoLimitView(db, projectId),
        startCap: { started: capped.started.size, cap: capped.cap, datePaused: capped.datePaused },
      };
    },
    /** The owner's write from the board's cards window. */
    async updateActiveCardLimit(input: { projectId: string; limit: number | null; expectedRevision: number }, context?: ExperimentalPluginRpcHandlerContext) {
      requireProject(input.projectId);
      refusePluginWrite(context, { activeCardLimit: input.limit });
      return writeActiveCardLimit(bb, store, input);
    },
    /**
     * The owner's request to reconcile one Spawn Gate attempt, by its exact reservation. It records the reason and asks Spawn Gate (which holds the launch ledger and the host
     * evidence) to settle the attempt; nothing is freed here. Only Spawn Gate's own authenticated settlement of a verified outcome releases the slot.
     */
    async requestGateReconciliation({ projectId, taskId, reservationId, reason }: { projectId: string; taskId: string; reservationId: string; reason: string }) {
      requireProject(projectId);
      const attempt = listUnresolvedGateAttempts(db, projectId).find((row) => row.reservationId === reservationId);
      if (!attempt || attempt.taskId !== taskId) throw new Error("That Spawn Gate launch is not an unresolved one on this card");
      recordAudit(db, { projectId, taskId, taskKey: attempt.taskKey, path: "owner app", actor: "owner", outcome: "held", occupancy: null, limit: getLimit(db, projectId).limit, cause: `the owner asked Spawn Gate to reconcile ${reservationId}: ${reason.trim().slice(0, 300)}` });
      publishProjectsChanged(bb, projectId);
      try {
        const answer = await bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN, method: "activeCards.reconcile.v1", input: { attemptId: attempt.attemptId, reservationId }, outputSchema: gateReconcileOutput, signal: AbortSignal.timeout(30_000) });
        const parsed = gateReconcileOutput.parse(answer);
        return { requested: true, state: parsed.status === "held" ? "held" : parsed.status, message: parsed.status === "held" ? parsed.message : parsed.status === "released" ? "The launch was settled as released." : `Spawn Gate reports the launch as ${parsed.status}.` };
      } catch (error) {
        return { requested: false, state: null, message: `Spawn Gate could not reconcile it now (${errorMessage(error)}); the slot stays held.` };
      }
    },
    /** The owner's release of a turn claim that no evidence settled, by the claim's own identity (`dispatchKey` and `claimedAt`, as the menu read them): a stale click never frees a newer claim. Logged. */
    releaseTurnClaim({ projectId, taskId, dispatchKey, claimedAt }: { projectId: string; taskId: string; dispatchKey: string; claimedAt: string }) {
      requireProject(projectId);
      // The same mark a timed release leaves, in the same transaction as the identity-checked deletion: the rows of that dispatch are judged again when they come back through the gate.
      const released = db.transaction(() => {
        const claim = db.prepare<[string, string, string, string], { thread_id: string }>("SELECT thread_id FROM active_card_turn_claims WHERE project_id=? AND task_id=? AND dispatch_key=? AND claimed_at=?").get(projectId, taskId, dispatchKey, claimedAt);
        if (!claim) return 0;
        db.prepare<[string, string, string, string]>("DELETE FROM active_card_turn_claims WHERE project_id=? AND task_id=? AND dispatch_key=? AND claimed_at=?").run(projectId, taskId, dispatchKey, claimedAt);
        db.prepare<[string, string, string, string, string, string]>("INSERT OR REPLACE INTO active_card_turn_marks(task_id, project_id, thread_id, dispatch_key, claimed_at, settled_at) VALUES (?,?,?,?,?,?)").run(taskId, projectId, claim.thread_id, dispatchKey, claimedAt, new Date().toISOString());
        return 1;
      })();
      if (released) {
        recordAudit(db, { projectId, taskId, taskKey: store.tasks.getTask(taskId)?.key ?? null, path: "owner app", actor: "owner", outcome: "reservation_released", occupancy: null, limit: getLimit(db, projectId).limit, cause: "a turn claim was released by the owner" });
        publishProjectsChanged(bb, projectId);
        wakeQueues(bb, store);
      }
      return { released };
    },
    /**
     * The owner's release of one launch whose outcome stayed unknown, by its exact id. A launch still in flight (`reserved`), an already resolved one, or an id of
     * another card or project is refused, so a stale action never frees a live start. An unknown start of a queue or a schedule is resolved by its own command.
     */
    releaseActiveCardReservation({ projectId, taskId, reservationId }: { projectId: string; taskId: string; reservationId: string }) {
      requireProject(projectId);
      const row = db.prepare<[string], { project_id: string; task_id: string; state: string }>("SELECT project_id, task_id, state FROM active_card_reservations WHERE id=?").get(reservationId);
      if (!row || row.project_id !== projectId || row.task_id !== taskId) throw new Error("That launch reservation is not on this card");
      if (row.state !== "unknown") throw new Error(row.state === "reserved" ? "That launch is still in flight; wait for its outcome" : `That launch is already ${row.state}`);
      const released = resolveUnknown(db, reservationId, "released");
      if (released) {
        recordAudit(db, { projectId, taskId, taskKey: store.tasks.getTask(taskId)?.key ?? null, path: "owner app", actor: "owner", outcome: "reservation_released", occupancy: null, limit: getLimit(db, projectId).limit, cause: `released by the owner (${reservationId})` });
        publishProjectsChanged(bb, projectId);
        wakeQueues(bb, store);
      }
      return { released: released ? 1 : 0 };
    },
  };
}

// --- The sweep ---

type Reservation = { id: string; project_id: string; task_id: string; state: string; thread_id: string | null; created_at: string; expires_at: string };

/**
 * Expired reservations become `unknown` (they keep the slot). An unknown launch is resolved only by evidence of that same launch:
 * - bound to a session (an existing-thread send, or a spawn whose response arrived): the card's link for that session, made by this dispatch (`delegate_spawn` or
 *   `delegate_existing`, never a roleless manual attach), proves it attached; the session gone from the host (archived, deleted, unknown to it) releases it;
 * - unbound (a spawn whose response was lost): exactly one child of the launch's parent carrying the reservation's mark in its first prompt binds it. No mark found
 *   leaves it unknown for the owner: a later link of some other session is never taken as proof.
 */
async function reconcileReservations(bb: BbPluginApi, db: Database, nowIso: string): Promise<void> {
  const key = (taskId: string) => db.prepare<[string], { key: string }>("SELECT p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId)?.key ?? null;
  for (const row of db.prepare<[string], Reservation>("SELECT * FROM active_card_reservations WHERE state='reserved' AND expires_at<=?").all(nowIso)) {
    if (expireReservation(db, row.id, nowIso))
      recordAudit(db, { projectId: row.project_id, taskId: row.task_id, taskKey: key(row.task_id), path: "reservation", actor: "Work Board", outcome: "reservation_unknown", occupancy: null, limit: getLimit(db, row.project_id).limit, cause: "the launch took longer than expected; the slot stays held until its outcome is known" });
  }
  for (const row of db.prepare<[], Reservation & { actor: string }>("SELECT * FROM active_card_reservations WHERE state='unknown'").all()) {
    try {
      let threadId = row.thread_id;
      if (!threadId && row.actor.startsWith("thr_")) {
        const since = Date.parse(row.created_at) - 1000;
        const found: string[] = [];
        for (const child of (await bb.sdk.threads.list({ parentThreadId: row.actor, includeHidden: true, limit: 200 })).filter((thread) => thread.createdAt >= since)) {
          const { receipt } = await searchAttentionMarker(bb, child.id, slotMarker(row.id), row.created_at);
          if (receipt && ["appended", "queued", "inline"].includes(receipt.outcome)) found.push(child.id);
        }
        if (found.length === 1) { bindReservation(db, row.id, found[0]!); threadId = found[0]!; }
      }
      if (!threadId) continue;
      const delivered = db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM task_threads WHERE task_id=? AND thread_id=? AND link_origin IN ('delegate_spawn','delegate_existing')").get(row.task_id, threadId);
      if (delivered) { resolveUnknown(db, row.id, "attached"); continue; }
      const gone = await bb.sdk.threads.get({ threadId }).then((thread) => thread.archivedAt != null || thread.deletedAt != null, (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found");
      if (gone) resolveUnknown(db, row.id, "released");
    } catch (error) { bb.log.warn(`Reservation ${row.id} could not be reconciled: ${errorMessage(error)}`); }
  }
}

/** Records when a project is above its limit and why (once), and when it is back at or under it. Nothing is stopped: this is the trail the trial reads. */
function trackOverage(db: Database, projectId: string, count: number): void {
  const state = getLimit(db, projectId);
  const over = state.limit !== null && count > state.limit;
  if (over && !state.overageSince) {
    // An owner-app role exception is history of its own: its verified crossings record their cause in the same transaction, and any other one says nothing about why the count is over.
    const last = db.prepare<[string, string], { outcome: string; cause: string }>("SELECT outcome, cause FROM active_card_audit WHERE project_id=? AND actor<>? AND outcome IN ('limit_changed','admitted','overage_cleared') ORDER BY id DESC LIMIT 1").get(projectId, OVER_LIMIT_ACTOR);
    const unknownLaunch = Boolean(db.prepare<[string, string, string, string], { one: number }>(
      `SELECT 1 AS one FROM active_card_reservations WHERE project_id=? AND state='unknown'
       UNION SELECT 1 FROM scheduled_starts WHERE project_id=? AND state='unknown' UNION SELECT 1 FROM queue_starts WHERE project_id=? AND state='unknown'
       UNION SELECT 1 FROM active_card_gate_attempts WHERE project_id=? AND state IN ('unknown','attachment_pending')`).get(projectId, projectId, projectId, projectId));
    const cause = last?.outcome === "limit_changed" && last.cause.includes("nothing is stopped") ? "lowered" : unknownLaunch ? "unknown_launch" : "external_host_work";
    setOverage(db, projectId, { since: new Date().toISOString(), cause });
    recordAudit(db, { projectId, path: "sweep", actor: "Work Board", outcome: "overage", occupancy: count, limit: state.limit, cause: `${cause}: ${holdText(count, state.limit!)}; later starts are held, nothing is stopped` });
  } else if (!over && state.overageSince) {
    setOverage(db, projectId, null);
    recordAudit(db, { projectId, path: "sweep", actor: "Work Board", outcome: "overage_cleared", occupancy: count, limit: state.limit, cause: `back within the limit (since ${state.overageSince}, ${state.overageCause})` });
  }
}

/** The host counts a session as running while it is active, provisioning, starting or stopping (the SDK's own `RUNNING_RUNTIME_STATUSES`, which also names the thread status `starting` and `stopping`). */
const RUNNING = new Set(["active", "provisioning", "starting", "stopping"]);
const isRunning = (thread: { status: string; runtime?: { displayStatus?: string } | undefined }) => RUNNING.has(thread.status) || RUNNING.has(thread.runtime?.displayStatus ?? "");

/** How long a turn claim must go on seeing nothing of its dispatch before its slot is given back. The owner's practical limit (plan v8): the host does not bound a dispatch's hidden time. */
export const TURN_CLAIM_QUIET_MS = 5 * 60_000;

/**
 * A turn claim (a paused card the dispatch gate let a turn return) is given back only on one of three things, never on an event: the session can no longer start (archived, deleted or gone), the
 * owner releases it (by the claim's identity), or the claim has been observed quiet for five minutes in a row.
 * A pass observes quiet when every read is verified (the host facts, the thread, the events, the queue) and: the session is not running (active, provisioning, starting or stopping), no row of the dispatch is visibly queued (a queued claim matches
 * its original row ids, other rows never count; an inline claim conservatively matches rows created at or after `claimed_at` minus 5 s, `failed_exhausted` rows aside), and no turn event is newer than the
 * last one seen (so a short turn between two observations, a compaction included, is counted). Anything else resets the clock to zero: work, a returning row, a new turn event, an unverified or failed
 * read, or the gate seeing the rows again. The first quiet pass starts the clock, so the slot is given back by the first pass at least five minutes after it. The claim and a working session of the
 * same card are one slot. An accepted turn, even above the baseline, never releases the claim by itself. Release deletes the claim only while its identity and its clock are still those that were read, and
 * leaves a local mark (the card, the thread, the queued row ids or the inline window; it holds no slot): when the same rows come back through the gate the card is checked like a return from a pause, so at
 * a full limit the retry waits, direct owner input passes, and a free slot claims it again. Marks go with a closed or archived card and a gone thread.
 * Residual race (the host does not bound the time rows stay hidden): a dispatch already past our gate that stays in sending for more than five minutes may still start with its card uncounted.
 */
export async function settleTurnClaims(bb: BbPluginApi, db: Database, projectId: string, readFacts: () => Promise<{ facts: WorkFacts; verified: boolean }>, nowMs = Date.now()): Promise<void> {
  type Claim = { task_id: string; thread_id: string; dispatch_key: string; claimed_at: string; baseline_seq: number; quiet_since: string | null };
  const claims = db.prepare<[string], Claim>("SELECT task_id, thread_id, dispatch_key, claimed_at, baseline_seq, quiet_since FROM active_card_turn_claims WHERE project_id=?").all(projectId);
  const isGone = (threadId: string) => bb.sdk.threads.get({ threadId }).then((thread) => thread.archivedAt != null || thread.deletedAt != null, (error: unknown) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return true;
    throw error;
  });
  const keyOf = (taskId: string) => db.prepare<[string], { key: string }>("SELECT p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId)?.key ?? null;
  const identity = "task_id=? AND dispatch_key=? AND claimed_at=?";
  const reset = (claim: Claim, seq: number) => db.prepare<[number, string, string, string]>(`UPDATE active_card_turn_claims SET baseline_seq=MAX(baseline_seq, ?), quiet_since=NULL WHERE ${identity}`).run(seq, claim.task_id, claim.dispatch_key, claim.claimed_at);
  const release = (claim: Claim, why: string, requireClock: boolean) => {
    const removed = db.transaction(() => {
      const done = requireClock
        ? db.prepare<[string, string, string, string | null]>(`DELETE FROM active_card_turn_claims WHERE ${identity} AND quiet_since IS ?`).run(claim.task_id, claim.dispatch_key, claim.claimed_at, claim.quiet_since).changes
        : db.prepare<[string, string, string]>(`DELETE FROM active_card_turn_claims WHERE ${identity}`).run(claim.task_id, claim.dispatch_key, claim.claimed_at).changes;
      if (done) db.prepare<[string, string, string, string, string, string]>("INSERT OR REPLACE INTO active_card_turn_marks(task_id, project_id, thread_id, dispatch_key, claimed_at, settled_at) VALUES (?,?,?,?,?,?)").run(claim.task_id, projectId, claim.thread_id, claim.dispatch_key, claim.claimed_at, new Date(nowMs).toISOString());
      return done;
    })();
    if (removed) recordAudit(db, { projectId, taskId: claim.task_id, taskKey: keyOf(claim.task_id), path: "turn claim", actor: "Work Board", outcome: "reservation_released", occupancy: null, limit: getLimit(db, projectId).limit, cause: why });
  };
  let host: { verified: boolean } | null = null;
  for (const claim of claims) {
    try {
      if (await isGone(claim.thread_id)) { release(claim, `the session ${claim.thread_id} can no longer start, so its turn claim ended`, false); continue; }
      host ??= await readFacts().catch(() => ({ verified: false }));
      const newest = async () => (await bb.sdk.threads.events.list({ threadId: claim.thread_id, types: [...TURN_EVENTS], order: "desc", limit: "1" }))[0]?.seq ?? 0;
      const first = await newest();
      const thread = await bb.sdk.threads.get({ threadId: claim.thread_id });
      const queue = await bb.sdk.threads.queuedMessages.list({ threadId: claim.thread_id });
      const last = await newest();
      const ids = new Set(claim.dispatch_key.startsWith("queued:") ? claim.dispatch_key.slice(7).split(",") : []);
      const rows = queue.filter((row) => row.state !== "failed_exhausted" && (ids.size ? ids.has(row.id) : row.createdAt >= Date.parse(claim.claimed_at) - 5_000));
      const quiet = host.verified && !isRunning(thread) && rows.length === 0 && first === last && last <= claim.baseline_seq;
      if (!quiet) { reset(claim, Math.max(first, last)); continue; }
      if (claim.quiet_since === null) { db.prepare<[string, string, string, string]>(`UPDATE active_card_turn_claims SET quiet_since=? WHERE ${identity} AND quiet_since IS NULL`).run(new Date(nowMs).toISOString(), claim.task_id, claim.dispatch_key, claim.claimed_at); continue; }
      if (nowMs - Date.parse(claim.quiet_since) >= TURN_CLAIM_QUIET_MS) release(claim, `its turn claim was observed quiet for ${TURN_CLAIM_QUIET_MS / 60_000} minutes in a row (no work, no row of the dispatch, no new turn)`, true);
    } catch (error) {
      // An unknown read resets the clock: it is never counted as quiet.
      reset(claim, 0);
      bb.log.warn(`Turn claim of ${claim.task_id} could not be checked: ${errorMessage(error)}`);
    }
  }
  await pruneTurnMarks(bb, db, projectId, isGone);
}

/** A mark goes with its card (closed or archived) and with its thread (archived, deleted or gone). */
async function pruneTurnMarks(bb: BbPluginApi, db: Database, projectId: string, isGone: (threadId: string) => Promise<boolean>): Promise<void> {
  db.prepare<[string]>(`DELETE FROM active_card_turn_marks WHERE project_id=? AND task_id NOT IN (SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.archived_at IS NULL AND NOT ${isClosedIn("t")})`).run(projectId);
  for (const mark of db.prepare<[string], { task_id: string; thread_id: string }>("SELECT task_id, thread_id FROM active_card_turn_marks WHERE project_id=?").all(projectId)) {
    try { if (await isGone(mark.thread_id)) db.prepare<[string]>("DELETE FROM active_card_turn_marks WHERE task_id=?").run(mark.task_id); }
    catch (error) { bb.log.warn(`Turn mark of ${mark.task_id} could not be checked: ${errorMessage(error)}`); }
  }
}

const chains = new WeakMap<BbPluginApi, Promise<unknown>>();
/** Reconciles reservations and tracks overage for every project that has a limit, an overage or an open reservation. One pass at a time; failures are logged. */
export function sweepActiveLimits(bb: BbPluginApi, store: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    await reconcileReservations(bb, db, new Date().toISOString());
    const projects = db.prepare<[], { project_id: string }>("SELECT project_id FROM project_active_card_limits WHERE card_limit IS NOT NULL OR overage_since IS NOT NULL").all();
    for (const { project_id: projectId } of projects) {
      try {
        const { facts, verified } = await readWorkFacts(bb, store, projectId);
        // An unverified host read neither starts nor clears an overage record.
        await settleTurnClaims(bb, db, projectId, async () => ({ facts, verified }));
        if (verified) {
          const occupancy = computeOccupancy(db, projectId, facts, verified);
          // A count that leaves out a session nobody could attribute is not one an overage may be recorded or cleared from.
          observeHolds(db, projectId, occupancy.holders, occupancy.verified);
          if (occupancy.verified) {
            trackOverage(db, projectId, occupancy.count);
            pruneReturns(db, projectId, new Set(occupancy.holders.map((holder) => holder.taskId)));
          }
        }
      } catch (error) { bb.log.warn(`Active-card limit of ${projectId} could not be checked: ${errorMessage(error)}`); }
    }
  }).catch((error: unknown) => bb.log.warn(`Active-card limit sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
