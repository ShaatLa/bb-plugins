import { experimental_PluginRpcRefusal, type BbPluginApi, type ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishProjectsChanged, publishTasksChanged } from "../api";
import { lifecycleRevision } from "../activity/lifecycle-revision";
import { writeAttach } from "../delegate";
import { threadUnavailable } from "../lifecycle/thread-links";
import { isActiveRole, sessionRoleCatalog } from "../session-roles/catalog";
import { noticeFormerLead } from "../session-roles/notice";
import type { LeadTransfer } from "../session-roles/service";
import { errorMessage } from "../shared/errors";
import { gateCapabilitySchema, GATE_PLUGIN, OCCUPANCY_PROOF_HOLD_MESSAGE, type GateHeld, type GateHoldCode, type GateOff, type GateReceipt } from "../shared/active-gate";
import { diagnosticText, holdText, inspectAdmission, OccupancyProofRefusal, ProjectLimitRefusal, queueAdmission, queueHoldText, readFactsIfLimited } from "./admission";
import { slotRuling } from "./started";
import { wakeReturns } from "../queue/auto-dispatch";
import { forgetReturn, unreadClears } from "../pause/returners";
import { computeOccupancy } from "./occupancy";
import { getAttempt, getAttemptByLaunch, insertAttempt, isUnresolved, localLaunchBlocking, openGateAttemptOf, sameBinding, transition, type GateAttempt } from "./gate-store";
import { EXISTING_SLOT_CAUSE, getLimit, recordAudit } from "./store";
import { stepRole } from "../pipeline/state";
import type { PipelineStep } from "../schedule/store";
import { isClosedStatus, planningStatusOf, startsFromStatus } from "../shared/workflow-policy";
import { approvedStop, closeReleaseOf } from "./resolution/approved-stop";
import { unsettledQueueDelivery, unsettledText } from "../queue/queue-starts";
import { autoDispatchEnabled } from "../queue/auto-settings";
import { currentStay, leaveQueue, managerOf, START_QUEUE } from "../queue/store";
import { AUTO_UNASSIGNED_ORIGIN, bindAutoChild, getStartByLaunchId, markAutoAttachBlocked, recordOutcome, settleAutoLaunched, settleAutoNotLaunched, settleAutoStopped } from "../schedule/store";
import { closePairOfAttempt, grantRowExists, readGrantRecord } from "./resolution/grant";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export const proofMessage = (detail: string) => {
  const message = `${OCCUPANCY_PROOF_HOLD_MESSAGE} ${detail}`;
  return message.length <= 600 ? message : `${OCCUPANCY_PROOF_HOLD_MESSAGE} Wait for the host and retry.`;
};
type Caller = ExperimentalPluginRpcHandlerContext["experimental_caller"];
type Reserve = { attemptId: string; taskId: string; bbProjectId: string; parentThreadId: string; role: string; workBoardLaunchId?: string | undefined; allowRecipientDelivery?: true | undefined };
type Settle = { attemptId: string; reservationId: string; outcome: "no_start" | "unknown" | "child_confirmed" | "child_stopped"; threadId?: string | undefined; operatorClose?: true | undefined };

// Reconcile v1 identifies the attempt, but cannot carry the operator's expected child. Persist the
// expectation across a lost response and restart so a late callback cannot settle another child.
export async function withExpectedGateChild<T>(db: Database, attemptId: string, threadId: string, outcome: Settle["outcome"], run: () => Promise<T>): Promise<T> {
  db.transaction(() => {
    // The fence names the child, not the outcome: the host proves that (stopped needs an archived or deleted child, confirmed a live one),
    // so a mistaken request for one outcome of the same child never keeps the other one out.
    const prior = db.prepare<[string], { thread_id: string; observed_thread: string | null }>("SELECT thread_id,observed_thread FROM auto_reconcile_expectations WHERE attempt_id=?").get(attemptId);
    if (prior && prior.thread_id !== threadId && prior.observed_thread !== threadId)
      throw new Error("Another exact child is already being reconciled; retry it or use the child observed by Spawn Gate.");
    db.prepare<[string, string, string]>("INSERT INTO auto_reconcile_expectations(attempt_id,thread_id,outcome) VALUES (?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET thread_id=excluded.thread_id,outcome=excluded.outcome,observed_thread=NULL,observed_outcome=NULL").run(attemptId, threadId, outcome);
  })();
  const result = await run();
  // A held reply or lost response retains the fence. An exact terminal receipt lets it go.
  if (typeof result === "object" && result !== null && "status" in result && result.status === (outcome === "child_confirmed" ? "attached" : "released") && "threadId" in result && result.threadId === threadId)
    db.prepare<[string, string, string]>("DELETE FROM auto_reconcile_expectations WHERE attempt_id=? AND thread_id=? AND outcome=?").run(attemptId, threadId, outcome);
  return result;
}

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
  const tell = (taskId: string, projectId: string) => { publishTasksChanged(bb, taskId, projectId); publishProjectsChanged(bb, projectId); wakeReturns(bb, store, projectId); };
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

  /** Confirmed structural attachment refusal for an automatic unassigned launch: stores sticky `auto_attach_blocked` on `scheduled_starts`. */
  class StructuralAttachmentRefusal extends Error {}

  /** On first acquisition the launch id must name the stored launching row of exactly this project, card and parent: another launch never borrows it. */
  function correlationHeld(input: Reserve, projectId: string): GateHeld | null {
    if (input.workBoardLaunchId === undefined) return null;
    const row = db.prepare<[string], { task_id: string; project_id: string; parent_thread_id: string | null; state: string; origin: string | null; queue_stay: string | null; step: PipelineStep | null }>(
      "SELECT task_id, project_id, parent_thread_id, state, origin, queue_stay, step FROM scheduled_starts WHERE launch_id=?",
    ).get(input.workBoardLaunchId);
    if (!row || row.state !== "launching" || row.task_id !== input.taskId || row.project_id !== projectId || row.parent_thread_id !== input.parentThreadId)
      return held("scope_mismatch", "That launch id is not a Work Board start in flight for this card and parent.", false);
    if (row.origin === AUTO_UNASSIGNED_ORIGIN) {
      const role = row.step ? stepRole(row.step) : "lead";
      if (input.role !== role) return held("scope_mismatch", `Automatic unassigned launch must reserve role ${role}.`, false);
      if (!autoDispatchEnabled(db, projectId)) return held("scope_mismatch", "Automatic queue dispatch is not enabled for this project.", true);
      if (managerOf(db, projectId) !== input.parentThreadId) return held("scope_mismatch", "The project manager changed while the launch was prepared.", true);
      const stay = currentStay(db, input.taskId);
      if (!stay || stay.threadId !== START_QUEUE || stay.stay !== (row.queue_stay ?? ""))
        return held("scope_mismatch", "The card is no longer in the same start-queue stay.", false);
      if (db.prepare<[string], { one: number }>("SELECT 1 AS one FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(input.taskId))
        return held("card_ineligible", "The card already has a current lead.", false);
    }
    return null;
  }

  return {
    /** Read-only: what a reserve would meet now. It carries no admission authority; reserve decides again. */
    async inspect(input: { taskId: string; bbProjectId: string; parentThreadId?: string | undefined }) {
      const scope = scopeOf(input.taskId, input.bbProjectId);
      if (scope.held) return scope.held;
      const projectId = scope.task.projectId;
      const host = await readFactsIfLimited(bb, store, projectId);
      // Missing or unreadable parent evidence cannot open the delivery fence.
      const parent = input.parentThreadId ? await readThread(input.parentThreadId).catch(() => null) : null;
      const again = scopeOf(input.taskId, input.bbProjectId);
      if ("held" in again || again.task.projectId !== projectId) return held("scope_mismatch", "The card changed while it was read.", true);
      // A start of this card to a session that is not settled blocks every new launch of the card, whatever the cap or the slot the card already holds says.
      const delivery = unsettledQueueDelivery(db, input.taskId);
      const eligible = parent && parent.id === input.parentThreadId && parent.projectId === input.bbProjectId && !threadUnavailable(parent) && parent.status !== "stopping";
      const otherDelivery = delivery && eligible && delivery.state === "sent" && delivery.hold === "open" && delivery.project_id === projectId && delivery.thread_id === input.parentThreadId
        ? db.prepare<[string, string], { id: string }>("SELECT id FROM queue_starts WHERE task_id=? AND id<>? AND (state IN ('sending','unknown') OR (state='sent' AND hold='open')) LIMIT 1").get(input.taskId, delivery.id)
        : true;
      if (delivery && otherDelivery) return held("project_active_card_launch_unresolved", `${unsettledText(delivery, again.task.key)}, so a new launch was not admitted.`, false);
      const admission = inspectAdmission(db, input.taskId, host.facts, host.verified);
      // The same typed retryable hold reserve would give: a count that leaves room only if sessions nobody could attribute are idle is not an available slot.
      if (admission.kind === "unproven") return held("scope_mismatch", proofMessage(diagnosticText(admission.occupancy.unresolved[0])), true);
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

      const outcome = store.transaction((): { answer: GateOff | GateReceipt | GateHeld; refusedAt?: { occupied: number; limit: number; key: string }; proofHeldAt?: { occupied: number; limit: number; key: string; detail: string }; rereadClears?: true } => {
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
        const delivery = unsettledQueueDelivery(db, input.taskId);
        const exceptDeliveryId = input.allowRecipientDelivery && input.workBoardLaunchId === undefined && !threadUnavailable(parent) && parent.status !== "stopping" && delivery?.state === "sent" && delivery.hold === "open" && delivery.project_id === projectId && delivery.thread_id === input.parentThreadId ? delivery.id : undefined;
        const blocking = open ? `a Spawn Gate launch of this card is ${open.state}` : localLaunchBlocking(db, input.taskId, input.workBoardLaunchId, exceptDeliveryId);
        if (blocking) return { answer: held("project_active_card_launch_unresolved", `${blocking}, so a new launch was not admitted.`, false) };
        const launchRow = input.workBoardLaunchId !== undefined ? getStartByLaunchId(db, input.workBoardLaunchId) : undefined;
        const isAutoUnassigned = launchRow?.origin === AUTO_UNASSIGNED_ORIGIN;
        const { limit, revision } = getLimit(db, projectId);
        if (limit === null) {
          if (!isAutoUnassigned) return { answer: { status: "off", attemptId: input.attemptId, taskId: input.taskId, workBoardProjectId: projectId, bbProjectId: input.bbProjectId, revision } };
          const slot = now.task.type === "epic" ? "exempt" as const : "new" as const;
          const attempt = insertAttempt(db, { attemptId: input.attemptId, taskId: input.taskId, taskKey: now.task.key, projectId, bbProjectId: input.bbProjectId, parentThreadId: input.parentThreadId, role: input.role, launchId: input.workBoardLaunchId ?? null, slot });
          recordAudit(db, { projectId, taskId: input.taskId, taskKey: attempt.taskKey, path: PATH, actor: ACTOR, outcome: "admitted", occupancy: null, limit: null, cause: `slot reserved for an automatic Spawn Gate launch (${attempt.reservationId}, ${slot})` });
          return { answer: receiptOf(attempt) };
        }
        if (isAutoUnassigned && unreadClears(db, projectId)) return { answer: held("scope_mismatch", "A cleared background signal is being read again before this automatic start; send the same request again.", true), rereadClears: true };
        const ignore = input.workBoardLaunchId === undefined ? {} : { ignoreLaunchId: input.workBoardLaunchId };
        // An automatic start yields to a paused card that became ready after its claim; any other launch is judged as ever.
        const admission = (isAutoUnassigned ? queueAdmission : inspectAdmission)(db, input.taskId, host.facts, host.verified, ignore);
        if (admission.kind === "full") return { answer: held("project_active_card_limit", `project active-card limit: ${admission.occupancy.count} of ${admission.limit} slots in use`, true, { occupied: admission.occupancy.count, limit: admission.limit }), refusedAt: { occupied: admission.occupancy.count, limit: admission.limit, key: now.task.key } };
        if (admission.kind === "started_cap") return { answer: held("project_active_card_limit", queueHoldText({ occupied: admission.started, limit: admission.cap, cap: { datePaused: admission.datePaused } }), true, { occupied: admission.started, limit: admission.cap }) };
        // Nothing is inserted or booked while the host cannot show which cards running sessions work on: the same request can be sent again.
        if (admission.kind === "unproven") return { answer: held("scope_mismatch", proofMessage(diagnosticText(admission.occupancy.unresolved[0])), true), proofHeldAt: { occupied: admission.occupancy.count, limit: admission.limit, key: now.task.key, detail: diagnosticText(admission.occupancy.unresolved[0]) } };
        // Decided at card level: a card that already holds its slot still gets an attempt of its own, and an epic gets the fence without a slot. The role does not change it.
        const slot = admission.kind === "exempt" ? "exempt" as const : admission.kind === "holds" ? "existing" as const : "new" as const;
        // The rule of a new slot is read before the attempt is written.
        const ruled = slot === "new" && admission.kind === "admitted" ? slotRuling(db, projectId, input.taskId, { ...ignore, holders: admission.occupancy.holders }) : null;
        const attempt = insertAttempt(db, { attemptId: input.attemptId, taskId: input.taskId, taskKey: now.task.key, projectId, bbProjectId: input.bbProjectId, parentThreadId: input.parentThreadId, role: input.role, launchId: input.workBoardLaunchId ?? null, slot });
        if (slot === "new") forgetReturn(db, input.taskId);
        const count = computeOccupancy(db, projectId, host.facts, host.verified ?? true).count;
        const cause = `slot reserved for a Spawn Gate launch (${attempt.reservationId}, ${slot === "exempt" ? "exempt" : slot === "existing" ? EXISTING_SLOT_CAUSE : "a new slot"})`;
        recordAudit(db, { projectId, taskId: input.taskId, taskKey: attempt.taskKey, path: PATH, actor: ACTOR, outcome: "admitted", occupancy: count, limit, cause: ruled ? ruled(cause) : cause });
        return { answer: receiptOf(attempt) };
      });
      if (outcome.refusedAt) {
        const { occupied, limit, key } = outcome.refusedAt;
        recordAudit(db, { projectId, taskId: input.taskId, taskKey: key, path: PATH, actor: ACTOR, outcome: "refused", occupancy: occupied, limit, cause: `project active-card limit: ${occupied} of ${limit} slots in use`, dedupe: `${limit}:${occupied}` });
      }
      if (outcome.proofHeldAt) {
        const { occupied, limit, key, detail } = outcome.proofHeldAt;
        recordAudit(db, { projectId, taskId: input.taskId, taskKey: key, path: PATH, actor: ACTOR, outcome: "held", occupancy: occupied, limit, cause: `${holdText(occupied, limit, true)}; ${detail}`, dedupe: `proof:${limit}:${occupied}:${detail}` });
      }
      if (outcome.rereadClears) wakeReturns(bb, store, projectId);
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
      const autoStart = attempt.launchId ? getStartByLaunchId(db, attempt.launchId) : undefined;
      const isAuto = autoStart?.origin === AUTO_UNASSIGNED_ORIGIN;
      const mismatchesExpected = () => {
        if (!isAuto) return false;
        // A terminal authenticated no-start contains no child to confuse with
        // the requested one; the transaction below separately proves none was bound.
        if (input.outcome === "no_start") return false;
        const expected = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM auto_reconcile_expectations WHERE attempt_id=?").get(attempt.attemptId);
        if (!expected || input.threadId === expected.thread_id) return false;
        if (input.threadId && (input.outcome === "child_confirmed" || input.outcome === "child_stopped"))
          db.prepare<[string, string, string]>("UPDATE auto_reconcile_expectations SET observed_thread=?, observed_outcome=? WHERE attempt_id=?").run(input.threadId, input.outcome, attempt.attemptId);
        return true;
      };
      if (mismatchesExpected())
        return held("attempt_conflict", "The reconciled child differs from the operator's exact request.", true);
      if (isAuto && autoStart.autoAttachBlocked && input.outcome === "child_confirmed") {
        if (attempt.state === "attached" && attempt.threadId === input.threadId && autoStart.state === "launched" && autoStart.threadId === input.threadId) {
          return receiptOf(attempt);
        }
        return held("card_ineligible", autoStart.autoAttachBlocked, false);
      }
      if (!isUnresolved(attempt.state)) {
        // A terminal attempt answers every later report with its stored receipt; only a contradicting outcome is a conflict.
        const settledBy = attempt.state === "attached" ? input.outcome === "child_confirmed" && input.threadId === attempt.threadId : input.outcome === "no_start" ? attempt.outcomeCause === "no_start" : input.outcome === "child_stopped" && input.threadId === attempt.threadId && attempt.outcomeCause === "child_stopped";
        return settledBy || input.outcome === "unknown" ? receiptOf(attempt) : held("attempt_conflict", `The attempt is already ${attempt.state}.`, false);
      }
      const need = (what: string) => held("attempt_conflict", what, false);
      if (input.outcome === "no_start") {
        if (attempt.threadId) return need("A verified child cannot become no_start.");
        if (isAuto && autoStart.threadId) return need("An automatic start with a known child cannot become no_start.");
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
          const currentStart = fresh.launchId ? getStartByLaunchId(db, fresh.launchId) : undefined;
          if (currentStart?.origin === AUTO_UNASSIGNED_ORIGIN && currentStart.threadId) return false;
          if (fresh.threadId || !transition(db, attempt.attemptId, ["reserved", "unknown", "attachment_pending"], "released", { outcomeCause: "no_start", expectThread: null })) return false;
          if (isAuto) db.prepare<[string]>("DELETE FROM auto_reconcile_expectations WHERE attempt_id=?").run(attempt.attemptId);
          if (isAuto && fresh.launchId) {
            const autoRow = getStartByLaunchId(db, fresh.launchId);
            if (autoRow && autoRow.state === "unknown") settleAutoNotLaunched(db, autoRow.id);
          }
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
        if (mismatchesExpected()) return held("attempt_conflict", "The reconciled child differs from the operator's exact request.", true);
        if (input.threadId !== undefined && attempt.threadId && attempt.threadId !== input.threadId) return need("A different child is already bound.");
        store.transaction(() => {
          const fresh = getAttempt(db, attempt.attemptId);
          if (!fresh || !isUnresolved(fresh.state)) return;
          if (bound && !fresh.threadId) transition(db, attempt.attemptId, ["reserved", "unknown", "attachment_pending"], fresh.state, { threadId: bound, pendingReason: fresh.pendingReason, expectThread: null });
          if (isAuto && bound && fresh.launchId) {
            const autoRow = getStartByLaunchId(db, fresh.launchId);
            if (autoRow) bindAutoChild(db, autoRow.id, bound);
          }
          if (fresh.state === "reserved" && transition(db, attempt.attemptId, ["reserved"], "unknown", { pendingReason: null }))
            recordAudit(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, path: PATH, actor: ACTOR, outcome: "reservation_unknown", occupancy: null, limit: getLimit(db, fresh.projectId).limit, cause: "the launch outcome is not known; the slot stays held until Spawn Gate settles it" });
        });
        return receiptOf(getAttempt(db, attempt.attemptId)!);
      }
      if (input.threadId === undefined) return need(`${input.outcome} needs the session id.`);
      if (attempt.threadId && attempt.threadId !== input.threadId) return need("A different child is already bound to this attempt.");
      const childRevision = lifecycleRevision(bb, input.threadId);
      const evidence = await childEvidence(attempt, input.threadId);
      if (mismatchesExpected()) return held("attempt_conflict", "The reconciled child differs from the operator's exact request.", true);
      if (lifecycleRevision(bb, input.threadId) !== childRevision) return pendingHold("The child's lifecycle changed while the host was read.");
      if (evidence.kind === "unreadable") return pendingHold(`The host could not be read (${evidence.message}).`);
      if (evidence.kind === "mismatch") return held("scope_mismatch", evidence.message, false);

      if (input.outcome === "child_stopped") {
        if (isAuto && autoStart.threadId && autoStart.threadId !== input.threadId) return need("A different child is already recorded on this automatic start.");
        if (attempt.threadId !== input.threadId && !(isAuto && !attempt.threadId && (!autoStart.threadId || autoStart.threadId === input.threadId))) return need("Only a previously verified bound child can be settled as stopped.");
        if (isAuto && !attempt.threadId) {
          const grant = readGrantRecord(bb);
          if (!grant.ok && grantRowExists(db)) return pendingHold("The installed owner-approved close cannot be read exactly.");
          if (grant.ok && closePairOfAttempt(grant.grant, attempt.attemptId)) return need("This historical child belongs to an owner-approved close and requires its tagged settlement.");
        }
        // Only the host's affirmative answer that this exact child is archived or deleted releases it; absence, a stopping child or a live one never does.
        if (evidence.kind !== "ok" || !evidence.terminal) return pendingHold(evidence.kind === "absent" ? "The host does not show the bound child, which does not confirm it ended." : "The bound child is not confirmed terminal: stop it first.");
        const done = store.transaction(() => {
          const current = getAttempt(db, attempt.attemptId);
          const start = current?.launchId ? getStartByLaunchId(db, current.launchId) : undefined;
          if (start?.origin === AUTO_UNASSIGNED_ORIGIN && start.threadId && start.threadId !== input.threadId) return false;
          if (current && !current.threadId && start?.origin === AUTO_UNASSIGNED_ORIGIN && (!start.threadId || start.threadId === input.threadId) && (start.state === "unknown" || start.state === "launching")) {
            if (!transition(db, current.attemptId, ["unknown", "attachment_pending", "reserved"], current.state, { threadId: input.threadId!, expectThread: null })) return false;
            bindAutoChild(db, start.id, input.threadId!);
          }
          if (!transition(db, attempt.attemptId, ["unknown", "attachment_pending", "reserved"], "released", { outcomeCause: "child_stopped", expectThread: input.threadId! })) return false;
          const fresh = getAttempt(db, attempt.attemptId)!;
          if (isAuto && fresh.launchId) {
            const autoRow = getStartByLaunchId(db, fresh.launchId);
            if (autoRow && (autoRow.state === "unknown" || autoRow.state === "launching")) {
              settleAutoStopped(db, autoRow.id, input.threadId!, autoRow.autoAttachBlocked ?? fresh.pendingReason ?? "bound child was stopped before attachment");
            }
          }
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
      let detachLead = false;
      let failure: string | null = null;
      let structural = false;
      let transfer: LeadTransfer | null = null;
      let conflict: GateHeld | null = null;
      try {
        store.transaction(() => {
          const fresh = getAttempt(db, attempt.attemptId);
          // A concurrent exact replay finds the attempt already attached to this child: the prior receipt, with no write.
          if (fresh && fresh.state === "attached" && fresh.threadId === input.threadId) { replayed = receiptOf(fresh); return; }
          if (!fresh || !isUnresolved(fresh.state)) { conflict = held("attempt_conflict", "The attempt was settled meanwhile.", false); return; }
          if (fresh.threadId && fresh.threadId !== input.threadId) { conflict = need("A different child is already bound to this attempt."); return; }
          const autoRow = fresh.launchId ? getStartByLaunchId(db, fresh.launchId) : undefined;
          if (autoRow?.origin === AUTO_UNASSIGNED_ORIGIN) {
            if (autoRow.autoAttachBlocked) throw new StructuralAttachmentRefusal(autoRow.autoAttachBlocked);
            if (autoRow.state !== "launching" && autoRow.state !== "unknown") throw new StructuralAttachmentRefusal(`Automatic launch attempt is already ${autoRow.state} and cannot attach.`);
            const scope = scopeOf(fresh.taskId, fresh.bbProjectId);
            if (scope.held) throw new StructuralAttachmentRefusal(scope.held.message);
            if (scope.task.projectId !== fresh.projectId || scope.task.projectId !== autoRow.projectId) throw new StructuralAttachmentRefusal("The card moved to another tracker.");
            const stay = currentStay(db, fresh.taskId);
            if (!stay || stay.threadId !== START_QUEUE || stay.stay !== (autoRow.queueStay ?? ""))
              throw new StructuralAttachmentRefusal("The card left or changed its start-queue stay before attachment.");
            const incumbent = db.prepare<[string, string], { thread_id: string }>(
              "SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0 AND thread_id<>?",
            ).get(fresh.taskId, input.threadId!);
            if (incumbent) throw new StructuralAttachmentRefusal(`The card already has another current lead (${incumbent.thread_id}).`);
            const wanted = autoRow.step ? stepRole(autoRow.step) : "lead";
            if (fresh.role !== wanted) throw new StructuralAttachmentRefusal(`Automatic unassigned launch must attach with role ${wanted}.`);
            let written: { transfer: LeadTransfer | null; existing: boolean };
            try {
              written = writeAttach(bb, store, { task: scope.task, thread, role: fresh.role, caller: { kind: "plugin", pluginId: GATE_PLUGIN }, path: "Spawn Gate RPC", correlated: true });
            } catch (error) {
              if (error instanceof ProjectLimitRefusal || error instanceof OccupancyProofRefusal) throw error;
              throw new StructuralAttachmentRefusal(errorMessage(error));
            }
            const attached = db.prepare<[string, string, string], { one: number }>(
              "SELECT 1 AS one FROM task_threads WHERE task_id=? AND thread_id=? AND role=? AND historical_lead=0",
            ).get(fresh.taskId, input.threadId!, wanted);
            if (!attached) throw new StructuralAttachmentRefusal(autoRow.step ? `The attached child could not be verified as ${wanted}.` : "The attached child could not be verified as current lead.");
            transfer = written.transfer;
            if (!transition(db, fresh.attemptId, ["reserved", "unknown", "attachment_pending"], "attached", { threadId: input.threadId!, outcomeCause: "child_confirmed", expectThread: fresh.threadId })) throw new Error("The attempt changed while the child was attached.");
            settleAutoLaunched(db, autoRow.id, input.threadId!);
            // A planning step leaves the card queued for the next one; the lead ends the stay.
            if (autoRow.step) {
              const planning = planningStatusOf(scope.project);
              if (planning && planning !== scope.task.status && startsFromStatus(scope.project, scope.task.status) && !store.tasks.planGate(scope.task, planning) && !store.tasks.dodGate(scope.task, planning))
                store.tasks.updateTask(scope.task.id, { status: planning, statusLog: { by: "Work Board", cause: "planning started" } });
              store.tasks.createComment({ taskId: scope.task.id, kind: "system", authorName: "Work Board", body: `Planning: ${autoRow.step} started in @thread:${input.threadId}` });
            } else leaveQueue(db, fresh.taskId, { cause: "auto_started", actor: "Work Board" });
            detachLead = !autoRow.step;
            committed = true;
            return;
          }
          const scope = scopeOf(fresh.taskId, fresh.bbProjectId);
          if (scope.held) throw new Error(scope.held.message);
          if (scope.task.projectId !== fresh.projectId) throw new Error("The card moved to another tracker.");
          const written = writeAttach(bb, store, { task: scope.task, thread, role: fresh.role, caller: { kind: "plugin", pluginId: GATE_PLUGIN }, path: "Spawn Gate RPC", correlated: true });
          transfer = written.transfer;
          if (!transition(db, fresh.attemptId, ["reserved", "unknown", "attachment_pending"], "attached", { threadId: input.threadId!, outcomeCause: "child_confirmed", expectThread: fresh.threadId })) throw new Error("The attempt changed while the child was attached.");
          committed = true;
        });
      } catch (error) {
        structural = error instanceof StructuralAttachmentRefusal;
        failure = errorMessage(error);
        transfer = null;
      }
      if (conflict) return conflict;
      if (replayed) return replayed;
      if (failure !== null) {
        // The attach rolled back with its partial link and role; what survives is the exact verified child and the reason, and the slot stays held.
        store.transaction(() => {
          const fresh = getAttempt(db, attempt.attemptId);
          if (!fresh || !isUnresolved(fresh.state) || (fresh.threadId && fresh.threadId !== input.threadId)) return;
          transition(db, fresh.attemptId, ["reserved", "unknown", "attachment_pending"], "attachment_pending", { threadId: input.threadId!, pendingReason: failure.slice(0, 500), expectThread: fresh.threadId });
          if (isAuto && fresh.launchId) {
            const autoRow = getStartByLaunchId(db, fresh.launchId);
            if (autoRow) {
              if (structural) markAutoAttachBlocked(db, autoRow.id, input.threadId!, failure.slice(0, 500));
              else if (autoRow.state === "launching") recordOutcome(db, autoRow.id, "launching", { state: "unknown", error: failure.slice(0, 500), threadId: input.threadId! }, { quiet: true });
              else bindAutoChild(db, autoRow.id, input.threadId!);
            }
          }
          recordAudit(db, { projectId: fresh.projectId, taskId: fresh.taskId, taskKey: fresh.taskKey, path: PATH, actor: ACTOR, outcome: "held", occupancy: null, limit: getLimit(db, fresh.projectId).limit, cause: `the verified child ${input.threadId} could not be attached: ${failure.slice(0, 300)}; the slot stays held`, dedupe: `pending:${fresh.reservationId}:${failure.slice(0, 80)}` });
        });
      }
      const after = getAttempt(db, attempt.attemptId)!;
      // Only a write this call committed (the attach, or the pending record) announces itself; a state another writer reached is just reported.
      if (!committed && !(failure !== null && after.state === "attachment_pending")) return receiptOf(after);
      tell(after.taskId, after.projectId);
      publishCommentsChanged(bb, after.taskId);
      if (committed && detachLead) {
        try {
          await bb.sdk.threads.update({ threadId: input.threadId!, parentThreadId: null });
        } catch (error) {
          bb.log.warn(`Could not remove the parent of launched lead ${input.threadId}: ${errorMessage(error)}`);
        }
      }
      if (transfer) await noticeFormerLead(bb, store.tasks, transfer);
      return receiptOf(after);
    },
  };
}
