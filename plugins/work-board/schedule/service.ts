import { LIMIT_CODE, SPAWN_GATE_HOLD, admit, automatedHold, precheckGateStart, readFactsIfLimited } from "../active-limit/admission";
import { readGateCapability, withExpectedGateChild } from "../active-limit/gate";
import { getAttemptByLaunch, isUnresolved } from "../active-limit/gate-store";
import { readWorkFacts } from "../active-limit/occupancy";
import { getLimit, recordAudit } from "../active-limit/store";
import { gateReconcileOutput, GATE_PLUGIN } from "../shared/active-gate";
import { PluginCliError, type BbPluginApi, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { DelegationError, agentTarget, dispatchToTarget, attachThread, presetSpawnEnvironment, presetTarget, publishThreadsChanged, type DispatchTarget } from "../delegate";
import { cardComment, createOnceNotices, type NoticeRow, type Why } from "../notices/once";
import { startQueuedCard, resolveQueueStart } from "../queue/executor-start";
import { RecapGateRefusal, recapGateHold } from "../plans/recap-gate";
import { currentStay, managerOf, rowOf, START_QUEUE } from "../queue/store";
import { inspectStartEligibility, removeStartedStartQueueCard, requireWaitingForStart } from "../queue/start-eligibility";
import type { tasksRpcContract, ScheduledStartInfo, StartAgent } from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { taskMarkdownLink } from "../shared/task-link";
import { firstReachable, searchAttentionMarker } from "../steer";
import { StartRefusal, checkAgent } from "./agent";
import { PolicyReadError, callStart, callStartV2, isDefiniteRefusal, isRetryableRefusal, reasonCodeOf, resolveMode } from "./policy";
import {
  AUTO_UNASSIGNED_ORIGIN, activeStart, assertMayEdit, cancelStart, cardFacts, changeStart, claimDue, claimManualStart, currentStart, getStart, insertStart, listLog, markAttached, markerOf, pruneLog, recordOutcome,
  queueStayMoved, releaseClaim, resolveStart, setLaunchParent, settleAutoNotLaunched, toStart, unfinishedPredecessors, type Launch, type ScheduledStart,
} from "./store";
import { parseStartTime, splitArgs, withoutFinalPeriod } from "./when";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Names = "scheduleStart" | "startNow" | "resolveQueueStart" | "changeScheduledStart" | "cancelScheduledStart" | "resolveScheduledStart" | "getScheduledStart" | "scheduleOptions" | "checkScheduledStart" | "listScheduledStartLog";

/** The builder arguments of the bb-plugins convention; a project with another builder sets `scheduledStartArgs`. */
export const DEFAULT_START_ARGS = "--card {key} --role impl";
/** A policy that stays unreadable this long after the start time ends the attempt. */
export const POLICY_GIVE_UP_MS = 30 * 60_000;

const RECAP_GATED_BUILDER_ROLES = new Set(["executor", "designer", "qa"]);
const builderRoleOf = (args: readonly string[]): string | undefined => {
  const separator = args.indexOf("--");
  const named = separator < 0 ? args : args.slice(0, separator);
  for (let index = named.length - 1; index >= 0; index--) {
    const arg = named[index]!;
    if (arg === "--role") return named[index + 1];
    if (arg.startsWith("--role=")) return arg.slice("--role=".length);
  }
  return undefined;
};
/** A preset, agent or roleless builder launch is treated as executor work. An explicit builder role follows Spawn Gate's exact keys. */
export function recapHoldOf(db: Database, tasks: TasksApiStore["tasks"], start: Pick<ScheduledStart, "mode" | "builderArgs" | "taskId">): string | null {
  const role = start.mode === "spawn_gate" ? builderRoleOf(start.builderArgs ?? []) : undefined;
  if (role && !RECAP_GATED_BUILDER_ROLES.has(role)) return null;
  return recapGateHold(db, tasks, start.taskId);
}

export function startArgsSetting(db: Database, projectId: string): string {
  return db.prepare<[string], { args: string }>("SELECT args FROM scheduled_start_settings WHERE project_id=?").get(projectId)?.args ?? DEFAULT_START_ARGS;
}
const fillKey = (args: string[], key: string) => args.map((arg) => arg.replaceAll("{key}", key));

// --- The notice a refused or unknown start owes its setter ---

type StartNoticeRow = NoticeRow & { notice_id: string; start_id: string; kind: string; detail: string; created_at: string };
function noticeText(_db: Database, row: StartNoticeRow, why: Why): string {
  const link = taskMarkdownLink(row.task_key);
  return [
    row.kind === "refused" ? `The scheduled start of ${link} was refused and nothing was started: ${withoutFinalPeriod(row.detail)}.` : `The scheduled start of ${link} has an unknown outcome: ${withoutFinalPeriod(row.detail)}. A session may exist; the start is not retried. Check the project's threads, then run: bb work-board schedule resolve ${row.task_key} --launched <thread> | --not-launched.`,
    `Scheduled by ${row.setter}.`,
    why === "archived" ? `You get this because ${row.setter} is archived or gone.` : why === "none" ? `You get this because ${row.setter} is archived or gone and no live parent was found.` : why === "owner" ? "You get this because the start was scheduled by the owner, not by a thread." : "",
  ].filter(Boolean).join(" ");
}
export const drainStartNotices = createOnceNotices<StartNoticeRow>({ table: "scheduled_start_notices", key: "notice_id", order: "created_at", label: "Scheduled start notice", marker: (row) => `<!-- work-board-scheduled-start-notice:${row.notice_id} -->`, text: noticeText });

// --- Resolving what a start needs ---

/** The thread that owns the launched session: the setter, else its nearest live ancestor, else the project's manager. Throws when a read fails. */
async function resolveParent(bb: BbPluginApi, db: Database, setter: string, projectId: string): Promise<string | undefined> {
  if (setter !== "owner") {
    const found = await firstReachable(bb, [setter], {}, true);
    if (found) return found;
  }
  const manager = managerOf(db, projectId);
  return manager ? firstReachable(bb, [manager], {}, true) : undefined;
}

export function toInfo(db: Database, start: ScheduledStart): ScheduledStartInfo {
  const name = start.presetId ? db.prepare<[string], { name: string }>("SELECT name FROM presets WHERE id=?").get(start.presetId)?.name : undefined;
  return {
    id: start.id, taskId: start.taskId, at: start.startAt, mode: start.mode, state: start.state, setter: start.setter, ...(start.manual ? { manual: true } : {}),
    ...(start.builderArgs ? { builderArgs: start.builderArgs } : {}), ...(start.presetId ? { presetId: start.presetId } : {}), ...(name ? { presetName: name } : {}), ...(start.agent ? { agent: start.agent } : {}),
    ...(start.extraInstructions ? { brief: start.extraInstructions } : {}), ...(start.threadId ? { threadId: start.threadId } : {}), ...(start.parentThreadId ? { parentThreadId: start.parentThreadId } : {}),
    ...(start.error ? { error: start.error } : {}), ...(start.reasonCode ? { reasonCode: start.reasonCode } : {}), ...(start.policyError ? { policyError: start.policyError } : {}),
  };
}

type LaunchInput = { kind: "gate"; args?: string[] | undefined } | { kind: "preset"; presetId: string; brief?: string | undefined } | ({ kind: "agent"; brief?: string | undefined } & StartAgent);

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
  /** Checks a launch against the mode and returns it ready to store; with `dryRun`, Spawn Gate's builder has run on it. */
  async function prepare(input: LaunchInput, ctx: Awaited<ReturnType<typeof context>>, parentThreadId: string, dryRun: boolean): Promise<Launch> {
    const { card, bbProjectId, mode } = ctx;
    if (input.kind === "gate") {
      if (mode !== "spawn_gate") throw new Error("This project does not launch through Spawn Gate's Script or Card mode: schedule with a preset instead");
      const args = fillKey(input.args?.length ? input.args : splitArgs(startArgsSetting(db, card.projectId)), card.key);
      if (dryRun) await callStart(bb, { projectId: bbProjectId, parentThreadId, args, dryRun: true }).catch((error: unknown) => {
        const message = errorMessage(error), code = reasonCodeOf(message);
        throw new Error(`The builder refuses these arguments${code ? ` (${code})` : ""}: ${message}`);
      });
      return { mode: "spawn_gate", args };
    }
    if (mode !== "preset") throw new Error("Spawn Gate launches this project's sessions: schedule with the gate launch, not a preset or an agent");
    if (input.kind === "agent") {
      const { kind: _kind, brief, ...picked } = input;
      return { mode: "preset", agent: await checkAgent(bb, bbProjectId, picked), ...(brief?.trim() ? { brief: brief.trim() } : {}) };
    }
    const preset = store.tasks.getPreset(input.presetId);
    if (!preset) throw new Error(`Preset not found: ${input.presetId}`);
    await presetSpawnEnvironment(bb, preset);
    return { mode: "preset", presetId: preset.id, ...(input.brief?.trim() ? { brief: input.brief.trim() } : {}) };
  }
  async function parentFor(setter: string, projectId: string) {
    const parent = await resolveParent(bb, db, setter, projectId);
    if (!parent) throw new Error(setter === "owner" ? "This project has no manager thread to own a scheduled start" : `Neither ${setter}, its parents nor the project's manager is live, so nothing could own the launched session`);
    return parent;
  }
  const launchOf = (start: ScheduledStart): LaunchInput => (start.mode === "spawn_gate" ? { kind: "gate", args: start.builderArgs ?? [] } : start.agent ? { kind: "agent", ...start.agent, ...(start.extraInstructions ? { brief: start.extraInstructions } : {}) } : { kind: "preset", presetId: start.presetId!, ...(start.extraInstructions ? { brief: start.extraInstructions } : {}) });

  return {
    async scheduleStart({ taskId, at, launch: input, actor }) {
      const startAt = parseStartTime(at);
      const ctx = await context(taskId);
      if (ctx.card.archived || ctx.card.closed) throw new Error(`${ctx.card.key} is closed or archived; a closed card cannot be scheduled`);
      const existing = activeStart(db, taskId);
      if (existing) throw new Error(existing.state === "unknown" ? `${ctx.card.key} has a start whose outcome is unknown: resolve the previous start first (schedule resolve)` : `${ctx.card.key} already has a scheduled start: use schedule change or schedule cancel`);
      const parentThreadId = await parentFor(actor, ctx.card.projectId);
      const launch = await prepare(input, ctx, parentThreadId, true);
      const start = insertStart(db, { taskId, startAt, launch, setter: actor, parentThreadId });
      publish(taskId, start.projectId);
      return { scheduledStart: toInfo(db, start) };
    },
    async startNow({ taskId, launch: input, actor }) {
      // The row the person chose decides the route: a card queued for a lead goes to that lead's session, any other card is launched by the builder or an agent.
      // The destination and stay are captured here, before anything is awaited, and carried to the write of the matching path.
      const queued = rowOf(db, taskId);
      const startQueueStay = queued?.thread_id === START_QUEUE ? currentStay(db, taskId) : undefined;
      const executor = queued && queued.thread_id !== START_QUEUE ? queued.thread_id : undefined;
      const executorStay = executor ? currentStay(db, taskId)?.stay ?? null : null;
      // A card queued for a lead goes to that session: no launch, no arguments, no scheduled-start row. A plain `gate` start
      // (what the CLI sends for `start KEY`) means the same for a card queued for a lead.
      if (input.kind === "thread" || (executor && input.kind === "gate" && !input.args?.length)) return { queueStart: await startQueuedCard(bb, store, { taskId, actor, ...(executor ? { expect: { threadId: executor, stay: executorStay } } : {}) }) };
      if (executor) throw new Error(`${cardFacts(db, taskId)?.key ?? taskId} is queued for ${executor}: the session already exists, so no builder arguments or agent apply. Start it with bb work-board start ${cardFacts(db, taskId)?.key ?? taskId}, or take it out of the queue first`);
      const ctx = await context(taskId);
      const { card } = ctx;
      if (card.archived || card.closed) throw new Error(`${card.key} is closed or archived; a closed card cannot be started`);
      const existing = activeStart(db, taskId);
      if (existing) throw new Error(existing.state === "unknown" ? `${card.key} has a start whose outcome is unknown: resolve the previous start first (schedule resolve)` : existing.state === "launching" ? `a start for ${card.key} is already in progress or unresolved` : `${card.key} already has a scheduled start: cancel the scheduled start first (schedule cancel)`);
      const blockers = unfinishedPredecessors(db, taskId);
      if (blockers.length) throw new Error(`${card.key} is blocked by ${blockers.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}; only Done predecessors let it start`);
      const parentThreadId = await parentFor(actor, card.projectId);
      // Nothing is stored before the builder or the agent catalog accepts the launch.
      const launchSpec = await prepare(input, ctx, parentThreadId, true);
      const held = recapHoldOf(db, store.tasks, { mode: launchSpec.mode, builderArgs: launchSpec.mode === "spawn_gate" ? launchSpec.args : null, taskId });
      if (held) throw new Error(held);
      // With a limit on, a Spawn Gate start needs Spawn Gate's fresh capability: the slot is reserved by Spawn Gate itself, never by Work Board.
      const gated = launchSpec.mode === "spawn_gate" && getLimit(db, card.projectId).limit !== null;
      if (gated && !(await readGateCapability(bb)).ok) throw new PluginCliError(SPAWN_GATE_HOLD, { code: LIMIT_CODE });
      const current = startQueueStay ? await requireWaitingForStart(bb, taskId) : undefined;
      const limited = await readFactsIfLimited(bb, store, card.projectId);
      const start = db.transaction(() => {
        const stay = currentStay(db, taskId);
        if (startQueueStay && (stay?.stay !== startQueueStay.stay || stay.threadId !== START_QUEUE || !current?.()))
          throw new Error(`${card.key} changed while checking the queue; try again`);
        // A card that was in no queue when the start was chosen is not started on that choice once it has been queued for a lead.
        if (!queued && rowOf(db, taskId)) throw new Error(`${card.key} was queued while the start was prepared; try again`);
        // The reads above took time: the Overview gate is read again here, in the transaction that claims the start.
        const stillHeld = recapHoldOf(db, store.tasks, { mode: launchSpec.mode, builderArgs: launchSpec.mode === "spawn_gate" ? launchSpec.args : null, taskId });
        if (stillHeld) throw new Error(stillHeld);
        // A card that needs a new project slot is refused here, in the transaction that would claim the start, before anything launches.
        if (gated) precheckGateStart(db, { taskId, ...limited }); else admit(db, { taskId, path: "manual start", actor, ...limited });
        return claimManualStart(db, { taskId, startAt: new Date().toISOString(), launch: launchSpec, setter: actor, parentThreadId });
      })();
      publish(taskId, start.projectId);
      try { await launch(bb, store, db, start); } catch (error) {
        bb.log.warn(`Start now of ${start.id} failed unexpectedly: ${errorMessage(error)}`);
        recordOutcome(db, start.id, "launching", { state: "unknown", error: `unexpected failure: ${errorMessage(error)}` });
      }
      await attachLaunched(bb, store, db);
      publish(taskId, start.projectId);
      return { scheduledStart: toInfo(db, getStart(db, start.id)!) };
    },
    async resolveQueueStart({ taskId, outcome, actor }) {
      return { queueStart: await resolveQueueStart(bb, store, { taskId, outcome, actor }) };
    },
    async changeScheduledStart({ taskId, at, launch: input, actor }) {
      const before = activeStart(db, taskId);
      if (!before) throw new Error("The card has no scheduled start to change");
      assertMayEdit(db, before, actor);
      if (before.state !== "scheduled") throw new Error(before.state === "launching" ? "The launch is already in progress; change is no longer possible" : `The start is ${before.state}; change is no longer possible`);
      const startAt = at ? parseStartTime(at) : undefined;
      const ctx = await context(taskId);
      const parentThreadId = await parentFor(before.setter, ctx.card.projectId);
      const launch = await prepare(input ?? launchOf(before), ctx, parentThreadId, true);
      const start = changeStart(db, before.id, actor, { ...(startAt ? { startAt } : {}), launch, parentThreadId });
      publish(taskId, start.projectId);
      return { scheduledStart: toInfo(db, start) };
    },
    cancelScheduledStart({ taskId, reason, actor }) {
      const before = activeStart(db, taskId);
      if (!before) throw new Error("The card has no scheduled start to cancel");
      const start = cancelStart(db, before.id, actor, reason);
      publish(taskId, start.projectId);
      return { scheduledStart: toInfo(db, start) };
    },
    async resolveScheduledStart({ taskId, launchedThreadId, stoppedThreadId, notLaunched, actor }) {
      const active = activeStart(db, taskId);
      if (active && active.origin !== AUTO_UNASSIGNED_ORIGIN) {
        if (stoppedThreadId !== undefined) throw new Error("--stopped applies only to an automatic start with a bound child");
        const start = resolveStart(db, active.id, actor, notLaunched ? { notLaunched: true } : { launched: launchedThreadId! });
        await attachLaunched(bb, store, db).catch((error: unknown) => bb.log.warn(`Attaching the resolved start of ${taskId} failed: ${errorMessage(error)}`));
        publish(taskId, start.projectId);
        return { scheduledStart: toInfo(db, start) };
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
        return { scheduledStart: toInfo(db, getStart(db, before.id)!) };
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
        return { scheduledStart: toInfo(db, getStart(db, before.id)!) };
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
            settleAutoNotLaunched(db, freshStart.id, actor);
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
          settleAutoNotLaunched(db, freshStart.id, actor);
        });
      }
      publish(taskId, before.projectId);
      return { scheduledStart: toInfo(db, getStart(db, before.id)!) };
    },
    getScheduledStart({ taskId }) {
      const start = currentStart(db, taskId);
      return { scheduledStart: start && start.state !== "canceled" ? toInfo(db, start) : null };
    },
    async scheduleOptions({ projectId }) {
      const project = store.tasks.getProject(projectId);
      if (!project) throw new Error("Project not found");
      const presets = store.tasks.listPresets().map((preset) => ({ id: preset.id, name: preset.name }));
      const defaultArgs = startArgsSetting(db, projectId);
      if (!project.linkedBbProjectId) return { mode: null, error: "The project is not linked to a bb project", defaultArgs, presets };
      try { return { mode: await resolveMode(bb, project.linkedBbProjectId), defaultArgs, presets }; } catch (error) {
        return { mode: null, error: errorMessage(error), defaultArgs, presets };
      }
    },
    async checkScheduledStart({ taskId, launch: input, actor }) {
      try {
        const ctx = await context(taskId);
        await prepare(input, ctx, await parentFor(actor, ctx.card.projectId), true);
        return { ok: true, mode: ctx.mode };
      } catch (error) {
        const message = errorMessage(error), code = error instanceof StartRefusal ? error.code : reasonCodeOf(message);
        return { ok: false, error: message, ...(code ? { reasonCode: code } : {}) };
      }
    },
    listScheduledStartLog: ({ taskId, projectId, limit }) => ({ events: listLog(db, { ...(taskId ? { taskId } : {}), ...(projectId ? { projectId } : {}), ...(limit ? { limit } : {}) }) }),
  };
}

// --- The sweep ---

/** A start left `launching` by a restart lost its outcome: it is `unknown` and never launched again by itself. */
export function recoverScheduledStarts(db: Database): number {
  let count = 0;
  for (const row of db.prepare<[], { id: string }>("SELECT id FROM scheduled_starts WHERE state='launching'").all())
    if (recordOutcome(db, row.id, "launching", { state: "unknown", error: "the launch was interrupted by a restart, so it is not known whether a session was started" })) count++;
  return count;
}

const READ_FAILED = (start: ScheduledStart, error: unknown, what: string) => {
  const waited = Date.now() - Date.parse(start.startAt);
  return waited >= POLICY_GIVE_UP_MS ? { give: true as const, error: `${what} was unreadable ${Math.round(waited / 60_000)} minutes after the start time (${errorMessage(error)})` } : { give: false as const, error: errorMessage(error) };
};

async function launch(bb: BbPluginApi, store: TasksApiStore, db: Database, start: ScheduledStart): Promise<void> {
  const refuse = (error: string, reasonCode?: string) => recordOutcome(db, start.id, "launching", { state: "refused", error, ...(reasonCode ? { reasonCode } : {}) });
  /** A manual start never goes back to the sweep: what would wait for it ends as "not now", with no comment and no notice (the caller hears it). */
  const notNow = (reason: string) => recordOutcome(db, start.id, "launching", { state: "refused", error: `not now: ${withoutFinalPeriod(reason)}` }, "system", { quiet: true });
  const card = cardFacts(db, start.taskId);
  if (!card || card.archived || card.closed) { recordOutcome(db, start.id, "launching", { state: "canceled", error: "the card was closed or archived before the start time" }); return; }
  const bbProjectId = store.tasks.getProject(start.projectId)?.linkedBbProjectId;
  if (!bbProjectId) { refuse("the card's project is no longer linked to a bb project"); return; }

  let parent: string | undefined;
  try {
    const mode = await resolveMode(bb, bbProjectId);
    if (mode !== start.mode) { refuse("the project's launch policy changed; reschedule the start"); return; }
    parent = await resolveParent(bb, db, start.setter, start.projectId);
  } catch (error) {
    // Nothing was launched, so a read failure is only waited out: the next sweep tries again.
    const failed = READ_FAILED(start, error, error instanceof PolicyReadError ? "the Spawn Gate policy" : "the parent thread");
    if (start.manual) notNow(failed.error); else if (failed.give) refuse(failed.error); else releaseClaim(db, start.id, failed.error);
    return;
  }
  if (!parent) { refuse("no live parent thread or project manager could own the session"); return; }
  // The parent may differ from the one stored when the start was set (the setter was archived since): reconcile and the log read this one.
  setLaunchParent(db, start.id, parent);

  // The card may have been queued, or removed and added again, while the reads above ran: a start chosen for one stay never launches into another.
  const moved = () => {
    if (!queueStayMoved(db, start)) return false;
    const reason = `${card.key} changed in the queue while the start was prepared; nothing was started`;
    if (start.manual) notNow(reason); else refuse(reason);
    return true;
  };
  // The reads above took time: the Recap gate is read again before anything launches. A held start waits for the owner (no attempt is used up, nothing starts).
  const wait = (reason: string) => { if (start.manual) notNow(reason); else releaseClaim(db, start.id, reason); };
  const held = recapHoldOf(db, store.tasks, start);
  if (held) { wait(held); return; }

  if (start.mode === "spawn_gate") {
    try {
      // A project with a limit starts through `start.v2` with this start's launch id (Spawn Gate reserves the slot and maps the id to one attempt); an Off project keeps the plain start.
      const capped = getLimit(db, start.projectId).limit !== null;
      // Fails closed before any start call: without its launch id Spawn Gate cannot map the start to one attempt, and there is no plain-start fallback.
      if (capped && !start.launchId) { refuse("a start of a project with an active-card limit has no launch id, so it was not started"); return; }
      if (capped && !(await readGateCapability(bb)).ok) { wait(SPAWN_GATE_HOLD); return; }
      // Right before the call, with nothing awaited in between.
      if (moved()) return;
      const args = { projectId: bbProjectId, parentThreadId: parent, args: start.builderArgs ?? [], dryRun: false as const };
      let result: { threadId?: string | undefined };
      if (capped) {
        const answer = await callStartV2(bb, { ...args, workBoardLaunchId: start.launchId! });
        if (answer.outcome === "refused") {
          // Confirmed before anything minted: a cap or an unresolved launch only waits; the owner's Approve is waiting too; other refusals end the attempt.
          if (["project_active_card_limit", "project_active_card_launch_unresolved", "recap_approval_required"].includes(answer.reasonCode)) wait(answer.message);
          else if (start.manual && answer.retryable) notNow(answer.message);
          else refuse(answer.message, answer.reasonCode);
          return;
        }
        result = answer.result;
      } else result = await callStart(bb, args);
      if (result.threadId) recordOutcome(db, start.id, "launching", { state: "launched", threadId: result.threadId });
      else recordOutcome(db, start.id, "launching", { state: "unknown", error: "Spawn Gate answered without a thread id" });
    } catch (error) {
      const message = errorMessage(error);
      if (start.manual && isRetryableRefusal(error)) notNow(message);
      // Spawn Gate holds the start on the owner's Approve too: that is waiting, not a refusal of the start.
      else if (isDefiniteRefusal(error) && reasonCodeOf(message) === "recap_approval_required") wait(message);
      else recordOutcome(db, start.id, "launching", isDefiniteRefusal(error) ? { state: "refused", error: message, reasonCode: reasonCodeOf(message) } : { state: "unknown", error: message });
    }
    return;
  }

  let target: DispatchTarget;
  if (start.agent) target = agentTarget(start.agent);
  else {
    const preset = start.presetId ? store.tasks.getPreset(start.presetId) : undefined;
    if (!preset) { refuse("the preset no longer exists"); return; }
    try { await presetSpawnEnvironment(bb, preset); target = presetTarget(bb, preset); } catch (error) { refuse(errorMessage(error)); return; }
  }
  if (moved()) return;
  try {
    const result = await dispatchToTarget(bb, store, {
      taskId: start.taskId, parentThreadId: parent,
      extraInstructions: [start.extraInstructions, markerOf(start.launchId!)].filter(Boolean).join("\n\n"),
      statusCause: start.manual ? undefined : "scheduled",
      // The environment and slot reads inside the dispatch take time: the claimed stay is checked again right before the spawn, and again where the session is linked.
      beforeSpawn: () => { if (queueStayMoved(db, start)) throw new DelegationError("spawn_target_invalid", `${card.key} changed in the queue while the start was prepared; nothing was started`); },
      mayAttach: () => !queueStayMoved(db, start),
      onStale: () => `A session {thread} was launched for this card, but the card changed in the queue meanwhile, so it was not attached or moved; check that session.`,
    }, target);
    recordOutcome(db, start.id, "launching", { state: "launched", threadId: result.threadId });
    markAttached(db, start.id);
  } catch (error) {
    if (error instanceof RecapGateRefusal) { wait(error.message); return; }
    // Delegation validates before it spawns; anything else (a failed spawn, a failure after it) may have started a session.
    recordOutcome(db, start.id, "launching", error instanceof DelegationError ? { state: "refused", error: errorMessage(error) } : { state: "unknown", error: errorMessage(error) });
  }
}

/** An unknown preset start is found by the marker in its session's first prompt: exactly one such child proves it, nothing else is guessed. */
async function reconcile(bb: BbPluginApi, db: Database, start: ScheduledStart): Promise<void> {
  if (start.mode !== "preset" || !start.launchId || !start.attemptedAt || !start.parentThreadId) return;
  const since = Date.parse(start.attemptedAt);
  const children = (await bb.sdk.threads.list({ parentThreadId: start.parentThreadId, includeHidden: true, limit: 200 })).filter((thread) => thread.createdAt >= since - 1000);
  const found: string[] = [];
  for (const thread of children) {
    const { receipt } = await searchAttentionMarker(bb, thread.id, markerOf(start.launchId), start.attemptedAt);
    if (receipt && (receipt.outcome === "appended" || receipt.outcome === "queued" || receipt.outcome === "inline")) found.push(thread.id);
  }
  if (found.length === 1) recordOutcome(db, start.id, "unknown", { state: "launched", threadId: found[0]!, event: "reconciled" });
  else if (found.length > 1 && !start.error?.includes("Several sessions")) {
    const text = `Several sessions carry this start's marker (${found.join(", ")}); none is attached. Resolve the start by hand: bb work-board schedule resolve --launched <thread> | --not-launched`;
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
/** Launches what is due, then looks for what a restart left unknown, attaches launched sessions and sends the notices owed. One pass at a time. */
export function sweepScheduledStarts(bb: BbPluginApi, store: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    // A start released after a read failure is due again at once: each is claimed at most once per pass.
    const seen = new Set<string>();
    // Projects with a limit are read from the host once, before any start is claimed (never inside the claim's transaction).
    const dueProjects = db.prepare<[string], { project_id: string }>("SELECT DISTINCT project_id FROM scheduled_starts WHERE state='scheduled' AND start_at<=?").all(new Date().toISOString()).map((row) => row.project_id).filter((id) => getLimit(db, id).limit !== null);
    const hostFacts = new Map(await Promise.all(dueProjects.map(async (id) => [id, await readWorkFacts(bb, store, id)] as const)));
    // A Spawn Gate launch of a project with a limit waits (fails closed) while Spawn Gate does not advertise slot reservation; the capability is read fresh, once per pass.
    const gatedDue = db.prepare<[string], { project_id: string }>("SELECT project_id FROM scheduled_starts WHERE state='scheduled' AND mode='spawn_gate' AND start_at<=?").all(new Date().toISOString()).some((row) => getLimit(db, row.project_id).limit !== null);
    const gateCapable = gatedDue ? (await readGateCapability(bb)).ok : true;
    const gateHold = (due: ScheduledStart) => {
      const limit = due.mode === "spawn_gate" ? getLimit(db, due.projectId).limit : null;
      if (limit === null || gateCapable) return null;
      recordAudit(db, { projectId: due.projectId, taskId: due.taskId, path: "scheduled start", actor: due.setter, outcome: "held", occupancy: null, limit, cause: "Spawn Gate does not advertise slot reservation, so the launch is held", dedupe: "spawn_gate" });
      return SPAWN_GATE_HOLD;
    };
    const holds = (due: ScheduledStart) => recapHoldOf(db, store.tasks, due) ?? gateHold(due) ?? automatedHold(db, { taskId: due.taskId, path: "scheduled start", actor: due.setter, ...hostFacts.get(due.projectId) });
    for (let start = claimDue(db, new Date().toISOString(), seen, holds); start; start = claimDue(db, new Date().toISOString(), seen, holds)) {
      seen.add(start.id);
      try { await launch(bb, store, db, start); } catch (error) {
        // `launch` records its own outcomes; a throw here is a bug after the claim, so the start must not stay `launching`.
        bb.log.warn(`Scheduled start ${start.id} failed unexpectedly: ${errorMessage(error)}`);
        recordOutcome(db, start.id, "launching", { state: "unknown", error: `unexpected failure: ${errorMessage(error)}` });
      }
      publishTasksChanged(bb, start.taskId, start.projectId);
      publishCommentsChanged(bb, start.taskId);
    }
    for (const row of db.prepare<[], Parameters<typeof toStart>[0]>("SELECT * FROM scheduled_starts WHERE state='unknown'").all()) {
      try { await reconcile(bb, db, toStart(row)); publishTasksChanged(bb, row.task_id, row.project_id); } catch (error) { bb.log.warn(`Scheduled start ${row.id} could not be reconciled: ${errorMessage(error)}`); }
    }
    await attachLaunched(bb, store, db);
    pruneLog(db);
    await drainStartNotices(bb);
  }).catch((error: unknown) => bb.log.warn(`Scheduled start sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
