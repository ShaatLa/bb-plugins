import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishProjectsChanged, publishTasksChanged } from "../api";
import { sweepStartQueues } from "../queue/start-queue";
import { PolicyReadError, resolveMode } from "../schedule/policy";
import { sweepScheduledStarts } from "../schedule/service";
import { errorMessage } from "../shared/errors";
import { holdText } from "./admission";
import { readGateCapability } from "./gate";
import { listUnresolvedGateAttempts } from "./gate-store";
import { gateReconcileOutput, GATE_PLUGIN } from "../shared/active-gate";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { searchAttentionMarker } from "../steer";
import { readTypePreparation, saveTypePreparation } from "./preparation";
import { bindReservation, expireReservation, getLimit, listAudit, listProcessCards, recordAudit, resolveUnknown, setOverage, setProcessCard, slotMarker, writeLimit } from "./store";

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

/** Wakes ordinary queue evaluation: a raised or removed limit frees slots, and the start queue and scheduled starts look again at once. */
export function wakeQueues(bb: BbPluginApi, store: TasksApiStore): void {
  void sweepStartQueues(bb, (projectId, taskId) => publishTasksChanged(bb, taskId, projectId), Date.now, store);
  void sweepScheduledStarts(bb, store);
}

export function activeLimitHandlers(bb: BbPluginApi, store: TasksApiStore) {
  const db = bb.storage.database();
  const requireProject = (projectId: string) => {
    if (!store.tasks.getProject(projectId)) throw new Error(`Project not found: ${projectId}`);
  };
  return {
    getTypePreparation({ projectId }: { projectId: string }) {
      requireProject(projectId);
      const receipts = db.prepare<[string, string, string, string], { kind: string; id: string; taskId: string; state: string }>(`
        SELECT 'reservation' AS kind, id, task_id AS taskId, state FROM active_card_reservations WHERE project_id=? AND state IN ('reserved','unknown')
        UNION ALL SELECT 'spawn gate', reservation_id, task_id, state FROM active_card_gate_attempts WHERE project_id=? AND state IN ('reserved','unknown','attachment_pending')
        UNION ALL SELECT 'scheduled', id, task_id, state FROM scheduled_starts WHERE project_id=? AND (state IN ('launching','unknown') OR (state='launched' AND attached=0))
        UNION ALL SELECT 'queue', id, task_id, state FROM queue_starts WHERE project_id=? AND state IN ('sending','unknown')
        ORDER BY kind, id`).all(projectId, projectId, projectId, projectId);
      return { preparation: readTypePreparation(db, projectId), receipts };
    },
    saveTypePreparation(input: { projectId: string; name: string; expectedLegacyRevision: number; expectedPreparationRevision: number; confirmSoleDefault: true }, context?: { experimental_caller: { kind: "client" } | { kind: "plugin"; pluginId: string } }) {
      if (context?.experimental_caller.kind === "plugin") throw new Error("Type preparation is changed by the owner in project settings");
      requireProject(input.projectId);
      const before = readTypePreparation(db, input.projectId);
      const saved = saveTypePreparation(db, input);
      if (saved.revision !== before?.revision) publishProjectsChanged(bb, input.projectId);
      return saved;
    },
    async getActiveCardLimit({ projectId }: { projectId: string }) {
      requireProject(projectId);
      const { facts, verified } = await readWorkFacts(bb, store, projectId);
      const occupancy = computeOccupancy(db, projectId, facts, verified);
      const reservations = new Map(db.prepare<[string], { id: string; task_id: string; state: "reserved" | "unknown" }>("SELECT id, task_id, state FROM active_card_reservations WHERE project_id=? AND state IN ('reserved','unknown')").all(projectId).map((row) => [row.task_id, row] as const));
      return {
        limit: occupancy.limit, revision: occupancy.revision, count: occupancy.count, pending: occupancy.pending, overLimit: occupancy.overLimit, verified: occupancy.verified, readAt: occupancy.readAt,
        holders: occupancy.holders.map((holder) => ({ ...holder, ...(reservations.has(holder.taskId) ? { reservation: reservations.get(holder.taskId)!.state, reservationId: reservations.get(holder.taskId)!.id } : {}) })),
        enablement: await enablement(bb, store, projectId),
        gateAttempts: listUnresolvedGateAttempts(db, projectId).map((attempt) => ({ attemptId: attempt.attemptId, reservationId: attempt.reservationId, taskId: attempt.taskId, key: attempt.taskKey, state: attempt.state as "reserved" | "unknown" | "attachment_pending", slot: attempt.slot, threadId: attempt.threadId, pendingReason: attempt.pendingReason, createdAt: attempt.createdAt })),
        processCards: listProcessCards(db, projectId),
        audit: listAudit(db, projectId, 20),
      };
    },
    /** The owner's write from the settings page or the top bar: checked against the revision it was read at, in one transaction with the revision advance. */
    async updateActiveCardLimit({ projectId, limit, expectedRevision }: { projectId: string; limit: number | null; expectedRevision: number }) {
      requireProject(projectId);
      // While Spawn Gate starts the project's cards, only a step towards stricter is allowed: turning it off or lowering it. Turning it on or raising it is refused.
      const now = getLimit(db, projectId).limit;
      const stricter = limit === null || limit === now || (now !== null && limit < now);
      const { facts, verified } = await readWorkFacts(bb, store, projectId);
      // The launch policy is read last, after the host read, so the answer is the latest one before the write.
      const linkedAtCheck = store.tasks.getProject(projectId)?.linkedBbProjectId ?? null;
      const gate = !stricter ? await enablement(bb, store, projectId) : { allowed: true as boolean, reason: undefined as string | undefined };
      if (!gate.allowed) { const current = getLimit(db, projectId); return { status: "refused" as const, limit: current.limit, revision: current.revision, message: gate.reason! }; }
      const result = store.transaction(() => {
        // The capability was read for this link; if the project's link moved meanwhile, the read does not cover it.
        if (!stricter && (store.tasks.getProject(projectId)?.linkedBbProjectId ?? null) !== linkedAtCheck) return { status: "relinked" as const };
        const written = writeLimit(db, projectId, limit, expectedRevision);
        if (written.status === "saved" && written.changed) {
          const count = computeOccupancy(db, projectId, facts, verified).count;
          const lowered = limit !== null && (written.before === null || limit < written.before) && count > limit;
          recordAudit(db, { projectId, path: "owner app", actor: "owner", outcome: "limit_changed", occupancy: count, limit,
            cause: `limit ${written.before ?? "off"} → ${limit ?? "off"}${lowered ? `; ${count} are in use, nothing is stopped or archived` : ""}` });
        }
        return written;
      });
      if (result.status === "relinked") { const current = getLimit(db, projectId); return { status: "refused" as const, limit: current.limit, revision: current.revision, message: "The project's bb link changed while Spawn Gate was checked; try again." }; }
      if (result.status === "conflict") return { status: "conflict" as const, limit: result.limit, revision: result.revision, message: "The limit changed since it was read; the current value is shown." };
      if (result.changed) {
        publishProjectsChanged(bb, projectId);
        if (limit === null || (result.before !== null && limit > result.before) || result.before === null) wakeQueues(bb, store);
      }
      return { status: "saved" as const, limit: result.limit, revision: result.revision };
    },
    /** The owner's designation of a card as a process card (never counted). The app route only: the CLI refuses it. */
    updateProcessCard({ projectId, taskId, process }: { projectId: string; taskId: string; process: boolean }) {
      requireProject(projectId);
      const task = store.tasks.getTask(taskId);
      if (!task || task.projectId !== projectId) throw new Error("Card not found in this project");
      if (setProcessCard(db, taskId, process)) {
        recordAudit(db, { projectId, taskId, taskKey: task.key, path: "owner app", actor: "owner", outcome: "limit_changed", occupancy: null, limit: getLimit(db, projectId).limit, cause: process ? "designated a process card: it holds no slot" : "no longer a process card" });
        publishProjectsChanged(bb, projectId);
        if (process) wakeQueues(bb, store);
      }
      return { process };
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
    const last = db.prepare<[string], { outcome: string; cause: string }>("SELECT outcome, cause FROM active_card_audit WHERE project_id=? AND outcome IN ('limit_changed','admitted','overage_cleared') ORDER BY id DESC LIMIT 1").get(projectId);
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
        if (verified) trackOverage(db, projectId, computeOccupancy(db, projectId, facts, verified).count);
      } catch (error) { bb.log.warn(`Active-card limit of ${projectId} could not be checked: ${errorMessage(error)}`); }
    }
  }).catch((error: unknown) => bb.log.warn(`Active-card limit sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
