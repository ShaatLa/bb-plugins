import { experimental_PluginRpcRefusal, type BbPluginApi, type ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishProjectsChanged, publishTasksChanged } from "../api";
import { writeAttach } from "../delegate";
import { threadUnavailable } from "../lifecycle/thread-links";
import { isActiveRole, sessionRoleCatalog } from "../session-roles/catalog";
import { noticeFormerLead } from "../session-roles/notice";
import type { LeadTransfer } from "../session-roles/service";
import { errorMessage } from "../shared/errors";
import { gateCapabilitySchema, GATE_PLUGIN, OCCUPANCY_PROOF_HOLD_MESSAGE, type GateHeld, type GateHoldCode, type GateOff, type GateReceipt } from "../shared/active-gate";
import { isClosedStatus } from "../shared/workflow-policy";
import { holdText, inspectAdmission, readFactsIfLimited } from "./admission";
import { computeOccupancy } from "./occupancy";
import { getAttempt, getAttemptByLaunch, insertAttempt, isUnresolved, localLaunchBlocking, openGateAttemptOf, sameBinding, transition, type GateAttempt } from "./gate-store";
import { getLimit, recordAudit } from "./store";
import { approvedStop, closeReleaseOf } from "./resolution/approved-stop";
import { unsettledQueueDelivery, unsettledText } from "../queue/queue-starts";
import { closePairOfAttempt, grantRowExists, readGrantRecord } from "./resolution/grant";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Caller = ExperimentalPluginRpcHandlerContext["experimental_caller"];
type Reserve = { attemptId: string; taskId: string; bbProjectId: string; parentThreadId: string; role: string; workBoardLaunchId?: string | undefined };
type Settle = { attemptId: string; reservationId: string; outcome: "no_start" | "unknown" | "child_confirmed" | "child_stopped"; threadId?: string | undefined; operatorClose?: true | undefined };

type Task = NonNullable<ReturnType<TasksApiStore["tasks"]["getTask"]>>;
type Project = NonNullable<ReturnType<TasksApiStore["tasks"]["getProject"]>>;
const PATH = "spawn gate";
const ACTOR = GATE_PLUGIN;
const READ_TIMEOUT_MS = 10_000;

const MESSAGE_MAX = 600;
/** Messages are bounded to the wire's 600 characters from the end, so a leading text (the pending prefix) always survives. */
export const held = (reasonCode: GateHoldCode, message: string, retryable: boolean, extra: { occupied?: number; limit?: number } = {}): GateHeld => ({ status: "held", reasonCode, message: message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX - 1)}…` : message, retryable, ...extra });
const receiptOf = (attempt: GateAttempt): GateReceipt => ({
  status: attempt.state, attemptId: attempt.attemptId, reservationId: attempt.reservationId, taskId: attempt.taskId, workBoardProjectId: attempt.projectId,
  bbProjectId: attempt.bbProjectId, slot: attempt.slot, threadId: attempt.threadId,
});

/** Only Spawn Gate, named by the host (never by the caller), reaches these methods; the boundary refuses everything else before any data is read. */
export function requireGateCaller(caller: Caller | undefined): void {
  if (caller?.kind !== "plugin" || caller.pluginId !== GATE_PLUGIN) throw new experimental_PluginRpcRefusal({ code: "forbidden", message: "Only Spawn Gate may use the active-card methods." });
}

const notFound = (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found";

/** Whether Spawn Gate advertises the protocol Work Board's limit needs before the owner may turn it on or raise it. Read fresh each time; never cached. */
export async function readGateCapability(bb: BbPluginApi): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const answer = await bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN, method: "activeCards.capabilities.v1", input: {}, outputSchema: gateCapabilitySchema, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    return gateCapabilitySchema.safeParse(answer).success ? { ok: true } : { ok: false, reason: "Spawn Gate answered its active-card capability read with an unknown shape" };
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? (error as { code: unknown }).code : undefined;
    return { ok: false, reason: code === "unknown_method" ? "this Spawn Gate does not reserve active-card slots yet; update it first" : `could not read Spawn Gate's active-card capability (${errorMessage(error)})` };
  }
}

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
/** `child` is the host's own answer for the exact child, the one object every later write rests on; `terminal` is affirmative (archived or deleted), never inferred from absence. */
export type ChildEvidence = { kind: "ok"; child: SdkThread; available: boolean; terminal: boolean; origin: string } | { kind: "mismatch"; message: string } | { kind: "absent" } | { kind: "unreadable"; message: string };

type Scoped = { held: GateHeld; task?: undefined; project?: undefined } | { held?: undefined; task: Task; project: Project };

export function gateService(bb: BbPluginApi, store: TasksApiStore) {
  const db: Database = bb.storage.database();
  const tell = (taskId: string, projectId: string) => { publishTasksChanged(bb, taskId, projectId); publishProjectsChanged(bb, projectId); };
  const approvedStopOf = approvedStop(bb, store);

  /** The card, its tracker and the bb project the tracker is linked to, from Work Board's own records. A held answer names what is wrong. */
  function scopeOf(taskId: string, bbProjectId: string): Scoped {
    const task = store.tasks.getTask(taskId);
    if (!task) return { held: held("card_ineligible", "The card does not exist.", false) };
    const project = store.tasks.getProject(task.projectId);
    if (!project || project.linkedBbProjectId !== bbProjectId) return { held: held("scope_mismatch", "The card's tracker is not linked to that bb project.", false) };
    if (task.archivedAt || isClosedStatus(project, task.status)) return { held: held("card_ineligible", "The card is archived, Done or canceled.", false) };
    return { task, project };
  }

  async function readThread(threadId: string) {
    try { return await bb.sdk.threads.get({ threadId }); } catch (error) { if (notFound(error)) return null; throw error; }
  }

  /** The host's own answer for the attempt's child and its parent, compared with the immutable binding. Nothing the caller says stands in for it. */
  async function childEvidence(attempt: GateAttempt, threadId: string): Promise<ChildEvidence> {
    try {
      const child = await readThread(threadId);
      if (!child) return { kind: "absent" };
      if (child.id !== threadId || child.parentThreadId !== attempt.parentThreadId || child.projectId !== attempt.bbProjectId)
        return { kind: "mismatch", message: "The host does not show that session as a child of the bound parent in the bound bb project." };
      const parent = await readThread(attempt.parentThreadId);
      if (!parent || parent.id !== attempt.parentThreadId || parent.projectId !== attempt.bbProjectId) return { kind: "mismatch", message: "The bound parent is not in the bound bb project." };
      return { kind: "ok", child, available: !threadUnavailable(child) && child.status !== "stopping", terminal: child.archivedAt != null || child.deletedAt != null, origin: `${child.originKind ?? "none"}/${child.originPluginId ?? "none"}` };
    } catch (error) { return { kind: "unreadable", message: errorMessage(error) }; }
  }

  /** Missing, unreadable or nonterminal host proof: retryable, and the reservation and any child binding stay exactly as they were. */
  const pendingHold = (message: string) => held("scope_mismatch", `Launch outcome is not yet verified; the slot stays held. ${message}`, true);

  function replay(existing: GateAttempt, input: Reserve): GateReceipt | GateHeld {
    return sameBinding(existing, input) ? receiptOf(existing) : held("attempt_conflict", "That attempt id was admitted under a different request.", false);
  }

  /** On first acquisition the launch id must name the stored launching row of exactly this project, card and parent: another launch never borrows it. */
  function correlationHeld(input: Reserve, projectId: string): GateHeld | null {
    if (input.workBoardLaunchId === undefined) return null;
    const row = db.prepare<[string], { task_id: string; project_id: string; parent_thread_id: string | null; state: string }>("SELECT task_id, project_id, parent_thread_id, state FROM scheduled_starts WHERE launch_id=?").get(input.workBoardLaunchId);
    if (!row || row.state !== "launching" || row.task_id !== input.taskId || row.project_id !== projectId || row.parent_thread_id !== input.parentThreadId)
      return held("scope_mismatch", "That launch id is not a Work Board start in flight for this card and parent.", false);
    return null;
  }

  return {
    /** Read-only: what a reserve would meet now. It carries no admission authority; reserve decides again. */
    async inspect(input: { taskId: string; bbProjectId: string }) {
      const scope = scopeOf(input.taskId, input.bbProjectId);
      if (scope.held) return scope.held;
      const projectId = scope.task.projectId;
      const host = await readFactsIfLimited(bb, store, projectId);
      const again = scopeOf(input.taskId, input.bbProjectId);
      if ("held" in again || again.task.projectId !== projectId) return held("scope_mismatch", "The card changed while it was read.", true);
      // A start of this card to a session that is not settled blocks every new launch of the card, whatever the cap or the slot the card already holds says.
      const delivery = unsettledQueueDelivery(db, input.taskId);
      if (delivery) return held("project_active_card_launch_unresolved", `${unsettledText(delivery, again.task.key)}, so a new launch was not admitted.`, false);
      const admission = inspectAdmission(db, input.taskId, host.facts, host.verified);
      // The same typed retryable hold reserve would give: a count that leaves room only if sessions nobody could attribute are idle is not an available slot.
      if (admission.kind === "unproven") return held("scope_mismatch", OCCUPANCY_PROOF_HOLD_MESSAGE, true);
      const { limit, revision } = getLimit(db, projectId);
      const occupancy = computeOccupancy(db, projectId, host.facts, host.verified ?? true);
      return {
        status: "ok" as const, taskId: input.taskId, workBoardProjectId: projectId, bbProjectId: input.bbProjectId, limit, occupied: occupancy.count, revision, verified: occupancy.verified,
        admission: admission.kind === "off" ? "off" as const : admission.kind === "exempt" ? "exempt" as const : admission.kind === "holds" ? "holds_slot" as const : admission.kind === "full" ? "full" as const : "available" as const,
      };
    },

    async reserve(input: Reserve): Promise<GateOff | GateReceipt | GateHeld> {
      // An attempt Work Board already knows is answered from its stored receipt, before any current policy, scope or cap is read.
      const known = getAttempt(db, input.attemptId);
      if (known) return replay(known, input);
      if (input.workBoardLaunchId !== undefined && getAttemptByLaunch(db, input.workBoardLaunchId)) return held("attempt_conflict", "That launch id belongs to another attempt.", false);
      const scope = scopeOf(input.taskId, input.bbProjectId);
      if (scope.held) return scope.held;
      const projectId = scope.task.projectId;
      if (!isActiveRole(sessionRoleCatalog(db, projectId), input.role)) return held("unsupported", `Role ${input.role} is not one of the project's session roles.`, false);
      // Host reads happen here, outside the transaction; the transaction checks the stored scope and the cap again.
      const parent = await readThread(input.parentThreadId);
      if (!parent || parent.id !== input.parentThreadId || parent.projectId !== input.bbProjectId) return held("scope_mismatch", "The parent session is not in that bb project.", false);
      const host = await readFactsIfLimited(bb, store, projectId);

      const outcome = store.transaction((): { answer: GateOff | GateReceipt | GateHeld; refusedAt?: { occupied: number; limit: number; key: string }; proofHeldAt?: { occupied: number; limit: number; key: string } } => {
        const raced = getAttempt(db, input.attemptId);
        if (raced) return { answer: replay(raced, input) };
        if (input.workBoardLaunchId !== undefined && getAttemptByLaunch(db, input.workBoardLaunchId)) return { answer: held("attempt_conflict", "That launch id belongs to another attempt.", false) };
        const now = scopeOf(input.taskId, input.bbProjectId);
        if (now.held) return { answer: now.held };
        if (now.task.projectId !== projectId) return { answer: held("scope_mismatch", "The card moved to another tracker while it was checked.", true) };
        if (!isActiveRole(sessionRoleCatalog(db, projectId), input.role)) return { answer: held("unsupported", `Role ${input.role} is not one of the project's session roles.`, false) };
        const mismatch = correlationHeld(input, projectId);
        if (mismatch) return { answer: mismatch };
        const open = openGateAttemptOf(db, input.taskId);
        const blocking = open ? `a Spawn Gate launch of this card is ${open.state}` : localLaunchBlocking(db, input.taskId, input.workBoardLaunchId);
        if (blocking) return { answer: held("project_active_card_launch_unresolved", `${blocking}, so a new launch was not admitted.`, false) };
        const { limit, revision } = getLimit(db, projectId);
        if (limit === null) return { answer: { status: "off", attemptId: input.attemptId, taskId: input.taskId, workBoardProjectId: projectId, bbProjectId: input.bbProjectId, revision } };
        const admission = inspectAdmission(db, input.taskId, host.facts, host.verified, input.workBoardLaunchId === undefined ? {} : { ignoreLaunchId: input.workBoardLaunchId });
        if (admission.kind === "full") return { answer: held("project_active_card_limit", `project active-card limit: ${admission.occupancy.count} of ${admission.limit} slots in use`, true, { occupied: admission.occupancy.count, limit: admission.limit }), refusedAt: { occupied: admission.occupancy.count, limit: admission.limit, key: now.task.key } };
        // Nothing is inserted or booked while the host cannot show which cards running sessions work on: the same request can be sent again.
        if (admission.kind === "unproven") return { answer: held("scope_mismatch", OCCUPANCY_PROOF_HOLD_MESSAGE, true), proofHeldAt: { occupied: admission.occupancy.count, limit: admission.limit, key: now.task.key } };
        // Decided at card level: a card that already holds its slot still gets an attempt of its own, and an epic gets the fence without a slot. The role does not change it.
        const slot = admission.kind === "exempt" ? "exempt" as const : admission.kind === "holds" ? "existing" as const : "new" as const;
        const attempt = insertAttempt(db, { attemptId: input.attemptId, taskId: input.taskId, taskKey: now.task.key, projectId, bbProjectId: input.bbProjectId, parentThreadId: input.parentThreadId, role: input.role, launchId: input.workBoardLaunchId ?? null, slot });
        const count = computeOccupancy(db, projectId, host.facts, host.verified ?? true).count;
        recordAudit(db, { projectId, taskId: input.taskId, taskKey: attempt.taskKey, path: PATH, actor: ACTOR, outcome: "admitted", occupancy: count, limit, cause: `slot reserved for a Spawn Gate launch (${attempt.reservationId}, ${slot === "exempt" ? "exempt" : slot === "existing" ? "the card already holds a slot" : "a new slot"})` });
        return { answer: receiptOf(attempt) };
      });
      if (outcome.refusedAt) {
        const { occupied, limit, key } = outcome.refusedAt;
        recordAudit(db, { projectId, taskId: input.taskId, taskKey: key, path: PATH, actor: ACTOR, outcome: "refused", occupancy: occupied, limit, cause: `project active-card limit: ${occupied} of ${limit} slots in use`, dedupe: `${limit}:${occupied}` });
      }
      if (outcome.proofHeldAt) {
        const { occupied, limit, key } = outcome.proofHeldAt;
        recordAudit(db, { projectId, taskId: input.taskId, taskKey: key, path: PATH, actor: ACTOR, outcome: "held", occupancy: occupied, limit, cause: `${holdText(occupied, limit, true)}; the launch waits for the host to show which cards running sessions work on`, dedupe: `proof:${limit}:${occupied}` });
      }
      if ("reservationId" in outcome.answer) tell(input.taskId, projectId);
      return outcome.answer;
    },

    /** Spawn Gate's report of what happened to an admitted attempt. Only exact, verified evidence moves an attempt; everything else keeps the slot held. */
    async settle(input: Settle): Promise<GateReceipt | GateHeld> {
      const attempt = getAttempt(db, input.attemptId);
      if (!attempt) return held("scope_mismatch", "Work Board has no such attempt.", false);
      if (attempt.reservationId !== input.reservationId) return held("attempt_conflict", "That reservation belongs to a different attempt.", false);
      // A no-start has no session: refused whatever state the attempt is in, before any terminal replay.
      if (input.outcome === "no_start" && input.threadId !== undefined) return held("attempt_conflict", "A no-start has no session.", false);
      // The tagged settlement of an owner-approved close never falls through to an ordinary path, terminal replay included: it is answered only by the serialized approved path, which
      // proves the release by this close's own unique marker and its matching claim, or writes the release and the marker together.
      if (input.operatorClose === true && input.outcome === "child_stopped" && input.threadId !== undefined) {
        const approved = await approvedStopOf(attempt, input.threadId);
        if (approved.kind === "released") { tell(attempt.taskId, attempt.projectId); return receiptOf(getAttempt(db, attempt.attemptId)!); }
        if (approved.kind === "settled") return receiptOf(getAttempt(db, attempt.attemptId)!);
        // The brand marks a refusal of the approved close that came after every earlier callback of this attempt had finished, and only when the stored row, read again now, shows that
        // none of them released it: a release already committed is answered as the stored release, and a row that cannot be read exactly is never branded.
        const stored = closeReleaseOf(db, attempt.attemptId, input.threadId);
        if (stored === "released") return receiptOf(getAttempt(db, attempt.attemptId)!);
        if (stored === "unproven" || approved.kind === "unproven") return held("scope_mismatch", `${approved.message}; nothing is proven about an earlier release, so the slot stays held and the same report can be sent again.`, true);
        if (approved.kind === "wait") return held("scope_mismatch", `close_refused: ${approved.message}`, true);
        return held("attempt_conflict", `close_refused: ${approved.message}`, false);
      }
      if (!isUnresolved(attempt.state)) {
        // A terminal attempt answers every later report with its stored receipt; only a contradicting outcome is a conflict.
        const settledBy = attempt.state === "attached" ? input.outcome === "child_confirmed" && input.threadId === attempt.threadId : input.outcome === "no_start" ? attempt.outcomeCause === "no_start" : input.outcome === "child_stopped" && input.threadId === attempt.threadId && attempt.outcomeCause === "child_stopped";
        return settledBy || input.outcome === "unknown" ? receiptOf(attempt) : held("attempt_conflict", `The attempt is already ${attempt.state}.`, false);
      }
      const need = (what: string) => held("attempt_conflict", what, false);
      if (input.outcome === "no_start") {
        if (attempt.threadId) return need("A verified child cannot become no_start.");
        // An attempt of the owner-approved grant has a known historical child in Work Board's own records: a childless no-start would say nothing ever started. Only a settlement that
        // names the child (bound, host-confirmed, or the owner-approved close) can end it; this holds with or without a parked claim.
        const approved = readGrantRecord(bb);
        // A grant row that exists but cannot be read exactly (corrupt, partial, contradictory, another pin) fails closed: no childless no-start can be told apart from a grant attempt's, so every one
        // is held, retryable and unbranded, and nothing is written. The ordinary no-start resumes as soon as the grant reads exactly. With no grant row at all the ordinary rules stand.
        if (!approved.ok && grantRowExists(db)) {
          bb.log.warn(`A childless no-start was held because the installed owner-approved close cannot be read exactly: ${approved.reason}`);
          return held("scope_mismatch", `Work Board cannot read the installed owner-approved close exactly (${approved.reason}), so it cannot tell whether this attempt has a historical child; the no-start is held and can be sent again once it reads.`, true);
        }
        if (approved.ok && closePairOfAttempt(approved.grant, attempt.attemptId)) return need("Work Board's owner-approved grant records a historical child for this attempt, so a childless no-start would falsify it; settle it with the child.");
        const done = store.transaction(() => {
          const fresh = getAttempt(db, attempt.attemptId)!;
          if (fresh.threadId || !transition(db, attempt.attemptId, ["reserved", "unknown", "attachment_pending"], "released", { outcomeCause: "no_start", expectThread: null })) return false;
          recordAudit(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, path: PATH, actor: ACTOR, outcome: "reservation_released", occupancy: null, limit: getLimit(db, fresh.projectId).limit, cause: `Spawn Gate confirmed nothing started (${fresh.reservationId})` });
          return true;
        });
        if (done) tell(attempt.taskId, attempt.projectId);
        const after = getAttempt(db, attempt.attemptId)!;
        return done || after.state === "released" ? receiptOf(after) : need("The attempt now has a bound session.");
      }
      if (input.outcome === "unknown") {
        let bound = attempt.threadId;
        if (input.threadId !== undefined && !bound) {
          const evidence = await childEvidence(attempt, input.threadId);
          if (evidence.kind === "ok") bound = input.threadId;
        }
        if (input.threadId !== undefined && attempt.threadId && attempt.threadId !== input.threadId) return need("A different child is already bound.");
        store.transaction(() => {
          const fresh = getAttempt(db, attempt.attemptId);
          if (!fresh || !isUnresolved(fresh.state)) return;
          if (bound && !fresh.threadId) transition(db, attempt.attemptId, ["reserved", "unknown", "attachment_pending"], fresh.state, { threadId: bound, pendingReason: fresh.pendingReason, expectThread: null });
          if (fresh.state === "reserved" && transition(db, attempt.attemptId, ["reserved"], "unknown", { pendingReason: null }))
            recordAudit(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, path: PATH, actor: ACTOR, outcome: "reservation_unknown", occupancy: null, limit: getLimit(db, fresh.projectId).limit, cause: "the launch outcome is not known; the slot stays held until Spawn Gate settles it" });
        });
        return receiptOf(getAttempt(db, attempt.attemptId)!);
      }
      if (input.threadId === undefined) return need(`${input.outcome} needs the session id.`);
      if (attempt.threadId && attempt.threadId !== input.threadId) return need("A different child is already bound to this attempt.");
      const evidence = await childEvidence(attempt, input.threadId);
      if (evidence.kind === "unreadable") return pendingHold(`The host could not be read (${evidence.message}).`);
      if (evidence.kind === "mismatch") return held("scope_mismatch", evidence.message, false);

      if (input.outcome === "child_stopped") {
        if (attempt.threadId !== input.threadId) return need("Only a previously verified bound child can be settled as stopped.");
        // Only the host's affirmative answer that this exact child is archived or deleted releases it; absence, a stopping child or a live one never does.
        if (evidence.kind !== "ok" || !evidence.terminal) return pendingHold(evidence.kind === "absent" ? "The host does not show the bound child, which does not confirm it ended." : "The bound child is not confirmed terminal: stop it first.");
        const done = store.transaction(() => {
          if (!transition(db, attempt.attemptId, ["unknown", "attachment_pending", "reserved"], "released", { outcomeCause: "child_stopped", expectThread: input.threadId! })) return false;
          const fresh = getAttempt(db, attempt.attemptId)!;
          recordAudit(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, path: PATH, actor: ACTOR, outcome: "reservation_released", occupancy: null, limit: getLimit(db, fresh.projectId).limit, cause: `the bound child ${input.threadId} is confirmed stopped (${fresh.reservationId})` });
          return true;
        });
        if (done) tell(attempt.taskId, attempt.projectId);
        const after = getAttempt(db, attempt.attemptId)!;
        return done || after.state === "released" ? receiptOf(after) : need("The attempt changed while the child was checked.");
      }

      // child_confirmed: the host shows this exact child under the bound parent and project, and it is live.
      if (evidence.kind === "absent") return pendingHold("The host does not show that child.");
      if (!evidence.available) return pendingHold("The child is archived or no longer available; reconcile it as stopped once it is confirmed terminal.");
      // The verified object itself is what gets attached; the host is not asked again.
      const thread = evidence.child;
      let replayed: GateReceipt | null = null;
      let committed = false;
      let failure: string | null = null;
      let transfer: LeadTransfer | null = null;
      let conflict: GateHeld | null = null;
      try {
        store.transaction(() => {
          const fresh = getAttempt(db, attempt.attemptId);
          // A concurrent exact replay finds the attempt already attached to this child: the prior receipt, with no write.
          if (fresh && fresh.state === "attached" && fresh.threadId === input.threadId) { replayed = receiptOf(fresh); return; }
          if (!fresh || !isUnresolved(fresh.state)) { conflict = held("attempt_conflict", "The attempt was settled meanwhile.", false); return; }
          if (fresh.threadId && fresh.threadId !== input.threadId) { conflict = need("A different child is already bound to this attempt."); return; }
          const scope = scopeOf(fresh.taskId, fresh.bbProjectId);
          if (scope.held) throw new Error(scope.held.message);
          if (scope.task.projectId !== fresh.projectId) throw new Error("The card moved to another tracker.");
          const written = writeAttach(bb, store, { task: scope.task, thread, role: fresh.role, caller: { kind: "plugin", pluginId: GATE_PLUGIN }, path: "Spawn Gate RPC" });
          transfer = written.transfer;
          if (!transition(db, fresh.attemptId, ["reserved", "unknown", "attachment_pending"], "attached", { threadId: input.threadId!, outcomeCause: "child_confirmed", expectThread: fresh.threadId })) throw new Error("The attempt changed while the child was attached.");
          committed = true;
        });
      } catch (error) { failure = errorMessage(error); transfer = null; }
      if (conflict) return conflict;
      if (replayed) return replayed;
      if (failure !== null) {
        // The attach rolled back with its partial link and role; what survives is the exact verified child and the reason, and the slot stays held.
        store.transaction(() => {
          const fresh = getAttempt(db, attempt.attemptId);
          if (!fresh || !isUnresolved(fresh.state) || (fresh.threadId && fresh.threadId !== input.threadId)) return;
          transition(db, fresh.attemptId, ["reserved", "unknown", "attachment_pending"], "attachment_pending", { threadId: input.threadId!, pendingReason: failure.slice(0, 500), expectThread: fresh.threadId });
          recordAudit(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, path: PATH, actor: ACTOR, outcome: "held", occupancy: null, limit: getLimit(db, fresh.projectId).limit, cause: `the verified child ${input.threadId} could not be attached: ${failure.slice(0, 300)}; the slot stays held`, dedupe: `pending:${fresh.reservationId}:${failure.slice(0, 80)}` });
        });
      }
      const after = getAttempt(db, attempt.attemptId)!;
      // Only a write this call committed (the attach, or the pending record) announces itself; a state another writer reached is just reported.
      if (!committed && !(failure !== null && after.state === "attachment_pending")) return receiptOf(after);
      tell(after.taskId, after.projectId);
      publishCommentsChanged(bb, after.taskId);
      if (transfer) await noticeFormerLead(bb, store.tasks, transfer);
      return receiptOf(after);
    },
  };
}
