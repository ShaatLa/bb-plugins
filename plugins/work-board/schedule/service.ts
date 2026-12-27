import { LIMIT_CODE, SPAWN_GATE_HOLD, admit, precheckGateStart, readFactsIfLimited } from "../active-limit/admission";
import { readGateCapability, withExpectedGateChild } from "../active-limit/gate";
import { getAttemptByLaunch, isUnresolved } from "../active-limit/gate-store";
import { getLimit } from "../active-limit/store";
import { gateReconcileOutput, GATE_PLUGIN } from "../shared/active-gate";
import { PluginCliError, type BbPluginApi, type ExperimentalPluginRpcHandlerContext, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { DelegationError, agentTarget, dispatchToTarget, attachThread, presetSpawnEnvironment, presetTarget, publishThreadsChanged, takeVacantLead, type DispatchTarget } from "../delegate";
import { cardComment, createOnceNotices, type NoticeRow, type Why } from "../notices/once";
import { prepareUnassignedBuilderArgs } from "../queue/auto-unassigned";
import { startQueuedCard, resolveQueueStart } from "../queue/executor-start";
import { currentStay, managerOf, rowOf, START_QUEUE } from "../queue/store";
import { inspectStartEligibility, removeStartedStartQueueCard, requireWaitingForStart } from "../queue/start-eligibility";
import type { tasksRpcContract, ScheduledStartInfo, StartAgent } from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { taskMarkdownLink } from "../shared/task-link";
import { firstReachable, searchAttentionMarker } from "../steer";
import { checkAgent } from "./agent";
import { callStart, callStartV2, isDefiniteRefusal, isRetryableRefusal, reasonCodeOf, resolveMode } from "./policy";
import {
  AUTO_UNASSIGNED_ORIGIN, CARD_REFUSED_NOTICE, SCHEDULES_REMOVED, activeStart, assertMayEdit, cardFacts, claimManualStart, currentStart, getStart, markAttached, markerOf, recordOutcome,
  queueStayMoved, resolveCommand, resolveStart, setLaunchParent, settleAutoNotLaunched, toStart, unfinishedPredecessors, type Launch, type ScheduledStart,
} from "./store";
import { splitArgs, withoutFinalPeriod } from "./when";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Names = "scheduleStart" | "startNow" | "resolveQueueStart" | "changeScheduledStart" | "cancelScheduledStart" | "resolveScheduledStart" | "getScheduledStart" | "scheduleOptions" | "listScheduledStartLog";
/** The removed scheduling calls keep their names, so a caller hears what to use instead of "unknown method". */
const removed = (): never => { throw new Error(SCHEDULES_REMOVED); };

/** The builder arguments of the bb-plugins convention; a project with another builder sets `scheduledStartArgs`. */
export const DEFAULT_START_ARGS = "--card {key} --role impl";

export function startArgsSetting(db: Database, projectId: string): string {
  return db.prepare<[string], { args: string }>("SELECT args FROM scheduled_start_settings WHERE project_id=?").get(projectId)?.args ?? DEFAULT_START_ARGS;
}
const fillKey = (args: string[], key: string) => args.map((arg) => arg.replaceAll("{key}", key));

// --- The notice a refused or unknown start owes its setter ---

type StartNoticeRow = NoticeRow & { notice_id: string; start_id: string; kind: string; detail: string; created_at: string };
function noticeText(_db: Database, row: StartNoticeRow, why: Why): string {
  const link = taskMarkdownLink(row.task_key);
  if (row.kind === CARD_REFUSED_NOTICE) return `The start of ${link} was refused and nothing was started: ${withoutFinalPeriod(row.detail)}. Only an edit of the card's description can fix this; Work Board starts it again by itself after the edit. The cards behind it are not held.`;
  return [
    row.kind === "refused" ? `The start of ${link} was refused and nothing was started: ${withoutFinalPeriod(row.detail)}.` : `The start of ${link} has an unknown outcome: ${withoutFinalPeriod(row.detail)}. A session may exist; the start is not retried. Check the project's threads, then run: ${resolveCommand(row.task_key)}.`,
    `Started by ${row.setter}.`,
    why === "archived" ? `You get this because ${row.setter} is archived or gone.` : why === "none" ? `You get this because ${row.setter} is archived or gone and no live parent was found.` : why === "owner" ? "You get this because the start was made by the owner, not by a thread." : "",
  ].filter(Boolean).join(" ");
}
export const drainStartNotices = createOnceNotices<StartNoticeRow>({ table: "scheduled_start_notices", key: "notice_id", order: "created_at", label: "Start notice", marker: (row) => `<!-- work-board-scheduled-start-notice:${row.notice_id} -->`, text: noticeText, managerOnly: (row) => row.kind === CARD_REFUSED_NOTICE });

// --- Resolving what a start needs ---

/** The thread that owns the launched session: the setter, else its nearest live ancestor, else the project's manager. Throws when a read fails. */
export async function resolveParent(bb: BbPluginApi, db: Database, setter: string, projectId: string): Promise<string | undefined> {
  if (setter !== "owner") {
    const found = await firstReachable(bb, [setter], {}, true);
    if (found) return found;
  }
  const manager = managerOf(db, projectId);
  return manager ? firstReachable(bb, [manager], {}, true) : undefined;
}

export function toInfo(start: ScheduledStart): ScheduledStartInfo {
  return {
    id: start.id, taskId: start.taskId, at: start.startAt, mode: start.mode, state: start.state, setter: start.setter, ...(start.manual ? { manual: true } : {}),
    ...(start.builderArgs ? { builderArgs: start.builderArgs } : {}), ...(start.agent ? { agent: start.agent } : {}),
    ...(start.extraInstructions ? { brief: start.extraInstructions } : {}), ...(start.threadId ? { threadId: start.threadId } : {}), ...(start.parentThreadId ? { parentThreadId: start.parentThreadId } : {}),
    ...(start.error ? { error: start.error } : {}), ...(start.reasonCode ? { reasonCode: start.reasonCode } : {}),
  };
}

type LaunchInput = { kind: "gate"; args?: string[] | undefined } | ({ kind: "agent"; brief?: string | undefined; lead?: boolean | undefined } & StartAgent);

export function scheduleHandlers(bb: BbPluginApi, store: TasksApiStore): Pick<PluginRpcHandlers<typeof tasksRpcContract>, Names> {
  const db = bb.storage.database();
  const publish = (taskId: string, projectId: string) => {
    publishTasksChanged(bb, taskId, projectId);
    publishCommentsChanged(bb, taskId);
  };

  /** The card, its bb project and how it launches; throws what a caller must hear. */
  async function context(taskId: string) {
    const card = cardFacts(db, taskId);
    if (!card) throw new Error("Task not found");
    const bbProjectId = store.tasks.getProject(card.projectId)?.linkedBbProjectId;
    if (!bbProjectId) throw new Error("The card's project is not linked to a bb project, so no session can be launched for it");
    return { card, bbProjectId, mode: await resolveMode(bb, bbProjectId) };
  }
  /**
   * Checks a launch against the mode (running Spawn Gate's builder dry) and returns it ready to store. With `overLimit` the dry run's refusal for the full limit is expected:
   * it comes after the builder accepted the arguments, and `start.v2` names it by its code.
   */
  async function prepare(input: LaunchInput, ctx: Awaited<ReturnType<typeof context>>, parentThreadId: string, overLimit = false): Promise<Launch> {
    const { card, bbProjectId, mode } = ctx;
    if (input.kind === "gate") {
      if (mode !== "spawn_gate") throw new Error("This project does not launch through Spawn Gate's Script or Card mode: start with an agent instead");
      const args = fillKey(input.args?.length ? input.args : splitArgs(startArgsSetting(db, card.projectId)), card.key);
      const dry = { projectId: bbProjectId, parentThreadId, args, dryRun: true as const };
      const dryRun = overLimit
        ? callStartV2(bb, dry).then((answer) => { if (answer.outcome === "refused" && answer.reasonCode !== "project_active_card_limit") throw new Error(answer.message); })
        : callStart(bb, dry);
      await dryRun.catch((error: unknown) => {
        const message = errorMessage(error), code = reasonCodeOf(message);
        throw new Error(`The builder refuses these arguments${code ? ` (${code})` : ""}: ${message}`);
      });
      return { mode: "spawn_gate", args };
    }
    if (mode !== "preset") throw new Error("Spawn Gate launches this project's sessions: start with the gate launch, not an agent");
    const { kind: _kind, brief, lead: _lead, ...picked } = input;
    return { mode: "preset", agent: await checkAgent(bb, bbProjectId, picked), ...(brief?.trim() ? { brief: brief.trim() } : {}) };
  }
  async function parentFor(setter: string, projectId: string) {
    const parent = await resolveParent(bb, db, setter, projectId);
    if (!parent) throw new Error(setter === "owner" ? "This project has no manager thread to own the launched session" : `Neither ${setter}, its parents nor the project's manager is live, so nothing could own the launched session`);
    return parent;
  }
  return {
    scheduleStart: removed,
    changeScheduledStart: removed,
    cancelScheduledStart: removed,
    listScheduledStartLog: removed,
    async startNow({ taskId, launch: input, actor, overLimitConfirmation }, rpc?: ExperimentalPluginRpcHandlerContext) {
      // The same rule as a role above the limit: only the owner app's confirmation is an exception, and a plugin is named by the host.
      if (overLimitConfirmation && (rpc?.experimental_caller.kind === "plugin" || actor !== "owner")) throw new Error("An over-limit start is the owner app's own confirmation and is refused for anyone else; nothing was started");
      if (overLimitConfirmation && cardFacts(db, taskId)?.projectId !== overLimitConfirmation.projectId) throw new Error(`${cardFacts(db, taskId)?.key ?? taskId} is not in the tracker whose full limit was confirmed; nothing was started. Start it again`);
      const overLimit = overLimitConfirmation !== undefined;
      // The row the person chose decides the route: a card queued for a lead goes to that lead's session, any other card is launched by the builder or an agent.
      // The destination and stay are captured here, before anything is awaited, and carried to the write of the matching path.
      const queued = rowOf(db, taskId);
      const startQueueStay = queued?.thread_id === START_QUEUE ? currentStay(db, taskId) : undefined;
      const executor = queued && queued.thread_id !== START_QUEUE ? queued.thread_id : undefined;
      const executorStay = executor ? currentStay(db, taskId)?.stay ?? null : null;
      // A card queued for a lead goes to that session: no launch, no arguments, no scheduled-start row. A plain `gate` start
      // (what the CLI sends for `start KEY`) means the same for a card queued for a lead.
      if (input.kind === "thread" || (executor && input.kind === "gate" && !input.args?.length)) return { queueStart: await startQueuedCard(bb, store, { taskId, actor, overLimit, ...(executor ? { expect: { threadId: executor, stay: executorStay } } : {}) }) };
      if (executor) throw new Error(`${cardFacts(db, taskId)?.key ?? taskId} is queued for ${executor}: the session already exists, so no builder arguments or agent apply. Start it with bb work-board start ${cardFacts(db, taskId)?.key ?? taskId}, or take it out of the queue first`);
      const ctx = await context(taskId);
      const { card } = ctx;
      // Start lead: what the automatic queue would launch for this card, whatever role the project's own arguments name.
      const takeLead = input.kind === "lead" || (input.kind === "agent" && input.lead === true);
      let requested: LaunchInput;
      if (input.kind !== "lead") requested = input;
      else {
        const prepared = prepareUnassignedBuilderArgs(db, card.projectId, card.key);
        if (!prepared.ok) throw new Error(prepared.reason);
        requested = { kind: "gate", args: prepared.args };
      }
      if (card.archived || card.closed) throw new Error(`${card.key} is closed or archived; a closed card cannot be started`);
      const existing = activeStart(db, taskId);
      if (existing) throw new Error(existing.state === "unknown" ? `${card.key} has a start whose outcome is unknown: resolve the previous start first (${resolveCommand(card.key)})` : `a start for ${card.key} is already in progress or unresolved`);
      const blockers = unfinishedPredecessors(db, taskId);
      if (blockers.length) throw new Error(`${card.key} is blocked by ${blockers.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}; only Done predecessors let it start`);
      const parentThreadId = await parentFor(actor, card.projectId);
      // With a limit on, a Spawn Gate start needs Spawn Gate's fresh capability: the slot is reserved by Spawn Gate itself, never by Work Board.
      const gated = requested.kind === "gate" && ctx.mode === "spawn_gate" && getLimit(db, card.projectId).limit !== null;
      if (gated && !(await readGateCapability(bb)).ok) throw new PluginCliError(SPAWN_GATE_HOLD, { code: LIMIT_CODE });
      // The full limit is answered in Work Board's own words and code, before Spawn Gate's dry run would answer it in the builder's.
      if (gated && !overLimit) precheckGateStart(db, { taskId, ...(await readFactsIfLimited(bb, store, card.projectId)) });
      // Nothing is stored before the builder or the agent catalog accepts the launch.
      const launchSpec = await prepare(requested, ctx, parentThreadId, gated && overLimit);
      const current = startQueueStay ? await requireWaitingForStart(bb, taskId) : undefined;
      const limited = await readFactsIfLimited(bb, store, card.projectId);
      const start = db.transaction(() => {
        const stay = currentStay(db, taskId);
        if (startQueueStay && (stay?.stay !== startQueueStay.stay || stay.threadId !== START_QUEUE || !current?.()))
          throw new Error(`${card.key} changed while checking the queue; try again`);
        // A card that was in no queue when the start was chosen is not started on that choice once it has been queued for a lead.
        if (!queued && rowOf(db, taskId)) throw new Error(`${card.key} was queued while the start was prepared; try again`);
        // A card that needs a new project slot is refused here, in the transaction that would claim the start, before anything launches.
        const excepted = gated && precheckGateStart(db, { taskId, ...limited, overLimit });
        if (!gated) admit(db, { taskId, path: "manual start", actor, ...limited, overLimit });
        return claimManualStart(db, { taskId, launch: launchSpec, setter: actor, parentThreadId, overLimit: excepted, takeLead });
      })();
      publish(taskId, start.projectId);
      try { await launch(bb, store, db, start); } catch (error) {
        bb.log.warn(`Start now of ${start.id} failed unexpectedly: ${errorMessage(error)}`);
        recordOutcome(db, start.id, "launching", { state: "unknown", error: `unexpected failure: ${errorMessage(error)}` });
      }
      await attachLaunched(bb, store, db);
      publish(taskId, start.projectId);
      return { scheduledStart: toInfo(getStart(db, start.id)!) };
    },
    async resolveQueueStart({ taskId, outcome, actor }) {
      return { queueStart: await resolveQueueStart(bb, store, { taskId, outcome, actor }) };
    },
    async resolveScheduledStart({ taskId, launchedThreadId, stoppedThreadId, notLaunched, actor }) {
      const active = activeStart(db, taskId);
      if (active && active.origin !== AUTO_UNASSIGNED_ORIGIN) {
        if (stoppedThreadId !== undefined) throw new Error("--stopped applies only to an automatic start with a bound child");
        const start = resolveStart(db, active.id, actor, notLaunched ? { notLaunched: true } : { launched: launchedThreadId! });
        await attachLaunched(bb, store, db).catch((error: unknown) => bb.log.warn(`Attaching the resolved start of ${taskId} failed: ${errorMessage(error)}`));
        publish(taskId, start.projectId);
        return { scheduledStart: toInfo(start) };
      }
      const child = launchedThreadId ?? stoppedThreadId;
      const terminalMatches = child ? db.prepare<[string, string, string, string, string], { id: string }>(
        "SELECT id FROM scheduled_starts WHERE task_id=? AND origin=? AND thread_id=? AND ((state='launched' AND ?='launched') OR (state='refused' AND reason_code='child_stopped' AND ?='stopped')) ORDER BY rowid DESC",
      ).all(taskId, AUTO_UNASSIGNED_ORIGIN, child, launchedThreadId ? "launched" : "stopped", stoppedThreadId ? "stopped" : "launched") : [];
      if (terminalMatches.length > 1) throw new Error("More than one automatic attempt names this child; reconcile the exact reservation instead.");
      const terminal = terminalMatches[0] ? getStart(db, terminalMatches[0].id) : undefined;
      const useActive = active && (active.origin !== AUTO_UNASSIGNED_ORIGIN || !child || (active.state === "unknown" && (!active.threadId || active.threadId === child)) || !terminal);
      const before = useActive ? active : terminal;
      const replay = before !== undefined && before.id === terminal?.id;
      if (!before) throw new Error("The card has no start to resolve");
      assertMayEdit(db, before, actor);
      if (before.state !== "unknown" && !replay) throw new Error(`The start is ${before.state}; only a start with an unknown outcome is resolved`);
      const attempt = before.launchId ? getAttemptByLaunch(db, before.launchId) : undefined;
      const reconcileGate = (a: NonNullable<typeof attempt>) =>
        bb.sdk.plugins.callRpc({ pluginId: GATE_PLUGIN, method: "activeCards.reconcile.v1", input: { attemptId: a.attemptId, reservationId: a.reservationId }, outputSchema: gateReconcileOutput, signal: AbortSignal.timeout(30_000) });
      if (launchedThreadId) {
        if (!attempt) throw new Error("This automatic start has no Spawn Gate reservation proving that child; resolve it with --not-launched if nothing started.");
        if (before.autoAttachBlocked) throw new Error(`Cannot attach ${launchedThreadId}: ${before.autoAttachBlocked}. Archive or delete that child and resolve with --stopped ${launchedThreadId}.`);
        if (attempt.threadId && attempt.threadId !== launchedThreadId) throw new Error(`Spawn Gate's reservation is bound to ${attempt.threadId}, not ${launchedThreadId}.`);
        if (before.threadId && before.threadId !== launchedThreadId) throw new Error(`This start names ${before.threadId}, not ${launchedThreadId}.`);
        const rec = await withExpectedGateChild(db, attempt.attemptId, launchedThreadId, "child_confirmed", () => reconcileGate(attempt));
        if (rec.status === "held") throw new Error(rec.message);
        if (rec.threadId !== launchedThreadId || rec.status !== "attached") throw new Error(`Spawn Gate did not attach ${launchedThreadId} (${rec.status}, ${rec.threadId ?? "no child"}).`);
        publish(taskId, before.projectId);
        return { scheduledStart: toInfo(getStart(db, before.id)!) };
      }
      if (stoppedThreadId) {
        if (!attempt) throw new Error("This automatic start has no Spawn Gate reservation to verify the stopped child.");
        if (attempt.threadId && attempt.threadId !== stoppedThreadId) throw new Error(`Spawn Gate's reservation is bound to ${attempt.threadId}, not ${stoppedThreadId}.`);
        if (before.threadId && before.threadId !== stoppedThreadId) throw new Error(`This start names ${before.threadId}, not ${stoppedThreadId}.`);
        const rec = await withExpectedGateChild(db, attempt.attemptId, stoppedThreadId, "child_stopped", () => reconcileGate(attempt));
        if (rec.status === "held") throw new Error(rec.message);
        const after = getAttemptByLaunch(db, before.launchId!);
        if (rec.status !== "released" || rec.threadId !== stoppedThreadId || !after || after.state !== "released" || after.outcomeCause !== "child_stopped" || after.threadId !== stoppedThreadId)
          throw new Error(`Child ${stoppedThreadId} was not confirmed stopped (${after?.state ?? "missing"}).`);
        publish(taskId, before.projectId);
        return { scheduledStart: toInfo(getStart(db, before.id)!) };
      }
      if (before.threadId || attempt?.threadId)
        throw new Error(`Cannot resolve as --not-launched: child session ${before.threadId ?? attempt?.threadId} is already bound to this attempt.`);
      if (attempt) {
        if (attempt.state === "released" && attempt.outcomeCause === "no_start" && attempt.threadId === null) {
          store.transaction(() => {
            const freshStart = getStart(db, before.id);
            const freshAttempt = before.launchId ? getAttemptByLaunch(db, before.launchId) : undefined;
            if (!freshStart || freshStart.state !== "unknown" || freshStart.threadId || !freshAttempt || freshAttempt.state !== "released" || freshAttempt.outcomeCause !== "no_start" || freshAttempt.threadId !== null)
              throw new Error("The start or reservation changed while resolving.");
            settleAutoNotLaunched(db, freshStart.id);
          });
        } else if (isUnresolved(attempt.state)) {
          const rec = await reconcileGate(attempt);
          if (rec.status === "held") throw new Error(rec.message);
          const after = getAttemptByLaunch(db, before.launchId!);
          if (!after || after.state !== "released" || after.outcomeCause !== "no_start" || after.threadId !== null)
            throw new Error(`Cannot resolve as --not-launched: Spawn Gate reconciled ${after?.state ?? rec.status}${after?.threadId ? ` (child ${after.threadId})` : ""}.`);
        } else {
          throw new Error(`Cannot resolve as --not-launched: Spawn Gate reservation is ${attempt.state}.`);
        }
      } else {
        store.transaction(() => {
          const freshStart = getStart(db, before.id);
          if (!freshStart || freshStart.state !== "unknown" || freshStart.threadId) throw new Error("The start changed while resolving.");
          if (freshStart.launchId && getAttemptByLaunch(db, freshStart.launchId))
            throw new Error("A Spawn Gate reservation now exists for this launch; reconcile through Spawn Gate first.");
          settleAutoNotLaunched(db, freshStart.id);
        });
      }
      publish(taskId, before.projectId);
      return { scheduledStart: toInfo(getStart(db, before.id)!) };
    },
    getScheduledStart({ taskId }) {
      const start = currentStart(db, taskId);
      return { scheduledStart: start && start.state !== "canceled" ? toInfo(start) : null };
    },
    async scheduleOptions({ projectId }) {
      const project = store.tasks.getProject(projectId);
      if (!project) throw new Error("Project not found");
      if (!project.linkedBbProjectId) return { mode: null, error: "The project is not linked to a bb project" };
      try { return { mode: await resolveMode(bb, project.linkedBbProjectId) }; } catch (error) {
        return { mode: null, error: errorMessage(error) };
      }
    },
  };
}

// --- The launch and the upkeep sweep ---

/** A start left `launching` by a restart lost its outcome: it is `unknown` and never launched again by itself. */
export function recoverScheduledStarts(db: Database): number {
  let count = 0;
  for (const row of db.prepare<[], { id: string }>("SELECT id FROM scheduled_starts WHERE state='launching'").all())
    if (recordOutcome(db, row.id, "launching", { state: "unknown", error: "the launch was interrupted by a restart, so it is not known whether a session was started" })) count++;
  return count;
}

/** Launches a claimed Start now. Nothing waits for a later pass: what cannot go now ends as "not now", with no comment and no notice (the caller hears it). */
async function launch(bb: BbPluginApi, store: TasksApiStore, db: Database, start: ScheduledStart): Promise<void> {
  const refuse = (error: string, reasonCode?: string) => recordOutcome(db, start.id, "launching", { state: "refused", error, ...(reasonCode ? { reasonCode } : {}) });
  const notNow = (reason: string) => recordOutcome(db, start.id, "launching", { state: "refused", error: `not now: ${withoutFinalPeriod(reason)}` }, { quiet: true });
  const card = cardFacts(db, start.taskId);
  if (!card || card.archived || card.closed) { recordOutcome(db, start.id, "launching", { state: "canceled", error: "the card was closed or archived before the session was launched" }); return; }
  const bbProjectId = store.tasks.getProject(start.projectId)?.linkedBbProjectId;
  if (!bbProjectId) { refuse("the card's project is no longer linked to a bb project"); return; }

  let parent: string | undefined;
  try {
    const mode = await resolveMode(bb, bbProjectId);
    if (mode !== start.mode) { refuse("the project's launch policy changed; start it again"); return; }
    parent = await resolveParent(bb, db, start.setter, start.projectId);
  } catch (error) { notNow(errorMessage(error)); return; }
  if (!parent) { refuse("no live parent thread or project manager could own the session"); return; }
  // The parent may differ from the one stored at the claim (the setter was archived since): reconcile reads this one.
  setLaunchParent(db, start.id, parent);

  // The card may have been queued, or removed and added again, while the reads above ran: a start chosen for one stay never launches into another.
  const moved = () => {
    if (!queueStayMoved(db, start)) return false;
    notNow(`${card.key} changed in the queue while the start was prepared; nothing was started`);
    return true;
  };
  if (start.mode === "spawn_gate") {
    try {
      // A project with a limit starts through `start.v2` with this start's launch id (Spawn Gate reserves the slot and maps the id to one attempt); an Off project keeps the plain start.
      const capped = getLimit(db, start.projectId).limit !== null;
      // Fails closed before any start call: without its launch id Spawn Gate cannot map the start to one attempt, and there is no plain-start fallback.
      if (capped && !start.launchId) { refuse("a start of a project with an active-card limit has no launch id, so it was not started"); return; }
      if (capped && !(await readGateCapability(bb)).ok) { notNow(SPAWN_GATE_HOLD); return; }
      // Right before the call, with nothing awaited in between.
      if (moved()) return;
      const args = { projectId: bbProjectId, parentThreadId: parent, args: start.builderArgs ?? [], dryRun: false as const };
      let result: { threadId?: string | undefined };
      if (capped) {
        const answer = await callStartV2(bb, { ...args, workBoardLaunchId: start.launchId! });
        if (answer.outcome === "refused") {
          // Confirmed before anything minted: a cap or an unresolved launch only waits; other refusals end the attempt.
          if (answer.retryable || ["project_active_card_limit", "project_active_card_launch_unresolved"].includes(answer.reasonCode)) notNow(answer.message);
          else refuse(answer.message, answer.reasonCode);
          return;
        }
        result = answer.result;
      } else result = await callStart(bb, args);
      if (result.threadId) recordOutcome(db, start.id, "launching", { state: "launched", threadId: result.threadId });
      else recordOutcome(db, start.id, "launching", { state: "unknown", error: "Spawn Gate answered without a thread id" });
    } catch (error) {
      const message = errorMessage(error);
      if (isRetryableRefusal(error)) notNow(message);
      else recordOutcome(db, start.id, "launching", isDefiniteRefusal(error) ? { state: "refused", error: message, reasonCode: reasonCodeOf(message) } : { state: "unknown", error: message });
    }
    return;
  }

  const target = agentTarget(start.agent!);
  if (moved()) return;
  try {
    const result = await dispatchToTarget(bb, store, {
      taskId: start.taskId, parentThreadId: parent,
      extraInstructions: [start.extraInstructions, markerOf(start.launchId!)].filter(Boolean).join("\n\n"),
      // The environment and slot reads inside the dispatch take time: the claimed stay is checked again right before the spawn, and again where the session is linked.
      takeLead: start.takeLead,
      beforeSpawn: () => { if (queueStayMoved(db, start)) throw new DelegationError("spawn_target_invalid", `${card.key} changed in the queue while the start was prepared; nothing was started`); },
      mayAttach: () => !queueStayMoved(db, start),
      onStale: () => `A session {thread} was launched for this card, but the card changed in the queue meanwhile, so it was not attached or moved; check that session.`,
    }, target);
    recordOutcome(db, start.id, "launching", { state: "launched", threadId: result.threadId });
    markAttached(db, start.id);
  } catch (error) {
    // Delegation validates before it spawns; anything else (a failed spawn, a failure after it) may have started a session.
    recordOutcome(db, start.id, "launching", error instanceof DelegationError ? { state: "refused", error: errorMessage(error) } : { state: "unknown", error: errorMessage(error) });
  }
}

/** An unknown agent start is found by the marker in its session's first prompt: exactly one such child proves it, nothing else is guessed. */
async function reconcile(bb: BbPluginApi, db: Database, start: ScheduledStart): Promise<void> {
  if (start.mode !== "preset" || !start.launchId || !start.attemptedAt || !start.parentThreadId) return;
  const since = Date.parse(start.attemptedAt);
  const children = (await bb.sdk.threads.list({ parentThreadId: start.parentThreadId, includeHidden: true, limit: 200 })).filter((thread) => thread.createdAt >= since - 1000);
  const found: string[] = [];
  for (const thread of children) {
    const { receipt } = await searchAttentionMarker(bb, thread.id, markerOf(start.launchId), start.attemptedAt);
    if (receipt && (receipt.outcome === "appended" || receipt.outcome === "queued" || receipt.outcome === "inline")) found.push(thread.id);
  }
  if (found.length === 1) recordOutcome(db, start.id, "unknown", { state: "launched", threadId: found[0]!, reconciled: true });
  else if (found.length > 1 && !start.error?.includes("Several sessions")) {
    const text = `Several sessions carry this start's marker (${found.join(", ")}); none is attached. Resolve the start by hand: ${resolveCommand(cardFacts(db, start.taskId)?.key ?? start.taskId)}`;
    db.transaction(() => {
      db.prepare<[string, string]>("UPDATE scheduled_starts SET error=? WHERE id=?").run(text, start.id);
      cardComment(db, start.taskId, text, new Date().toISOString());
    })();
  }
}

/** A launched session joins the card (a Spawn Gate one is not attached by the launch itself); retried on every sweep until it does. */
async function attachLaunched(bb: BbPluginApi, store: TasksApiStore, db: Database): Promise<void> {
  for (const row of db.prepare<[], Parameters<typeof toStart>[0]>("SELECT * FROM scheduled_starts WHERE state='launched' AND attached=0 AND thread_id IS NOT NULL AND COALESCE(origin,'')<>'auto_unassigned'").all()) {
    const start = toStart(row);
    const claim = () => db.prepare<[string, string, string]>("UPDATE scheduled_starts SET attached=1 WHERE id=? AND task_id=? AND thread_id=? AND state='launched' AND attached=0").run(start.id, start.taskId, start.threadId!).changes === 1;
    const comment = () => cardComment(db, start.taskId, `A session ${start.threadId} was launched for this card, but the card changed in the queue meanwhile, so it was not attached or moved; check that session.`, new Date().toISOString());
    // A session launched for a stay the card has left is not attached, moved or allowed to end the card's new stay: a comment says where it is, and the start is settled.
    if (queueStayMoved(db, start)) {
      const won = db.transaction(() => { if (!claim()) return false; comment(); return true; })();
      if (won) publishCommentsChanged(bb, start.taskId);
      continue;
    }
    const stay = currentStay(db, start.taskId);
    try {
      // The host read behind the attach takes time: the stay is compared again in the transaction that creates the link, and a start whose stay is gone is settled there.
      let won = false;
      const attached = await attachThread(bb, store, { taskId: start.taskId, threadId: start.threadId! }, undefined, {
        mayAttach: () => { won = claim(); return won && !queueStayMoved(db, start); },
        onStale: () => { if (won) comment(); },
        attached: () => { const task = start.takeLead ? store.tasks.getTask(start.taskId) : undefined; if (task) takeVacantLead(db, store.tasks, task, start.threadId!); },
      });
      if (!attached.attached) { if (won) publishTasksChanged(bb, start.taskId, start.projectId); continue; }
      if (stay?.threadId === START_QUEUE)
        removeStartedStartQueueCard(db, start.taskId, stay.stay, await inspectStartEligibility(bb, start.taskId));
      publishThreadsChanged(bb, start.taskId);
      publishTasksChanged(bb, start.taskId, start.projectId);
      publishCommentsChanged(bb, start.taskId);
    } catch (error) {
      bb.log.warn(`Attaching ${start.threadId} to its card failed, will retry: ${errorMessage(error)}`);
    }
  }
}

const chains = new WeakMap<BbPluginApi, Promise<unknown>>();
/** Looks for what a restart left unknown, attaches launched sessions and sends the notices owed. It launches nothing. One pass at a time. */
export function sweepScheduledStarts(bb: BbPluginApi, store: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    for (const row of db.prepare<[], Parameters<typeof toStart>[0]>("SELECT * FROM scheduled_starts WHERE state='unknown'").all()) {
      try { await reconcile(bb, db, toStart(row)); publishTasksChanged(bb, row.task_id, row.project_id); } catch (error) { bb.log.warn(`Start ${row.id} could not be reconciled: ${errorMessage(error)}`); }
    }
    await attachLaunched(bb, store, db);
    await drainStartNotices(bb);
  }).catch((error: unknown) => bb.log.warn(`Start sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
