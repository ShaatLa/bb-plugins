import { safeDisplayName } from "../shared/secret-guard";
import { assertSessionDeliverable, isDefiniteSendFailure, notifyThread, withPluginHeader } from "../steer";
import { admitRole, readFactsIfLimited, reserveSlot, settle } from "../active-limit/admission";
import { slotMarker, type Reservation } from "../active-limit/store";
import { buildPlanAdvisoryNotice } from "../shared/plan-notes";
import { dispatchMarker } from "../activity/dispatch.js";
import { createPlanStore } from "../plans/store";
import { createDependencyStore } from "../dependencies/store";
import type { DependencyTask } from "../shared/contract";
import { activityService } from "../activity/index.js";
import { recordThreadLink } from "../lifecycle/thread-links";
import { DEFAULT_TASK_STATUSES, statusLabel } from "../shared/statuses.js";
import { effectiveInProgressStatus, getWorkflowPolicy, startsFromStatus } from "../shared/workflow-policy";
import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { applyRoleOnAttach, checkRoleOnAttach, correctRoleWrite, currentLeadOf, SPAWN_GATE_PLUGIN_ID, type LeadTransfer, type RolePath, writeAgentRole } from "../session-roles/service";
import { takesLeadSlot } from "../schedule/store";
import { noticeFormerLead } from "../session-roles/notice";
import { applyLeadStart } from "../session-roles/lead-start";
import { activeTriage } from "../triage/store";
import { LEAD_ROLE } from "../session-roles/catalog";
import { assertNotOracleSession } from "../db/oracle-routes";
import { rowOf as queueRowOf, currentStay, queuedLaunch, statusRevision, type QueuedLaunch } from "../queue/store";
import { BACKLOG_STATUS } from "../shared/status-roles";
import { threadUnavailable } from "../lifecycle/thread-links";
import { z } from "zod";
import { createStructuredStore } from "../structured/store";
import type { TaskQuestion } from "../shared/contract";
import type {
  Attachment,
  Comment,
  Preset,
  Project,
  Task,
  TasksStore,
  TaskThreadLiveStatus,
} from "../db";
import {
  publishCommentsChanged,
  publishProjectsChanged,
  publishTasksChanged,
  type TasksApiStore,
} from "../api";
import {
  presetPermissionModeSchema,
  presetReasoningLevelSchema,
  presetServiceTierSchema,
  type ThreadsChangedEvent,
} from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { truncateToWidth } from "../shared/text-measure";
import { delegationRpcContract } from "./contract";
import { MANUAL_PRESET_NAME, snapshotLateLink } from "./attach";

const MAX_DELEGATED_THREAD_TITLE_WIDTH = 120;
const SYSTEM_AUTHOR_NAME = "Work Board";

const presetExecutionSchema = z
  .object({
    providerId: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningLevel: presetReasoningLevelSchema,
    serviceTier: presetServiceTierSchema.nullable(),
    permissionMode: presetPermissionModeSchema,
  })
  .strict();

type DelegationErrorCode = "project_not_linked" | "spawn_target_invalid";

export class DelegationError extends Error {
  constructor(
    readonly code: DelegationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DelegationError";
  }
}

interface SeedPromptInput {
  blockedBy?: readonly DependencyTask[];
  questions?: readonly TaskQuestion[];
  task: Task;
  project: Project;
  subtasks: readonly Task[];
  epic?: Task | null;
  attachments: readonly Pick<Attachment, "id" | "fileName">[];
  recentComments: readonly Comment[];
  presetInstructions: string;
  extraInstructions?: string;
  /** Set while the card's plan exists and is not approved. */
  planWarning?: string | null;
}

function markdownSection(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
}

function formatSubtasks(subtasks: readonly Task[]): string {
  if (subtasks.length === 0) return "None.";
  return subtasks
    .map(
      (subtask) =>
        `- ${subtask.key} · ${subtask.title} (${subtask.status})`,
    )
    .join("\n");
}

function formatAttachments(
  attachments: readonly Pick<Attachment, "id" | "fileName">[],
): string {
  if (attachments.length === 0) return "None.";
  return attachments
    .map(
      (attachment) =>
        `- ${attachment.fileName} · ${attachment.id}\n` +
        `  Fetch with: bb work-board attachment get ${attachment.id} --out <path>`,
    )
    .join("\n");
}

function formatComments(comments: readonly Comment[]): string {
  if (comments.length === 0) return "None.";
  return comments
    .map(
      (comment) =>
        `### ${comment.authorName} · ${comment.kind} · ${comment.createdAt}\n\n${comment.body}`,
    )
    .join("\n\n");
}

function reportBackContract(key: string, project: Project): string {
  const policy = getWorkflowPolicy(project);
  const statuses = project.statuses?.length ? project.statuses : DEFAULT_TASK_STATUSES;
  const done = policy.reviewStatus
    ? `move the task to ${statusLabel(policy.reviewStatus, statuses)} (bb work-board update ${key} --status ${policy.reviewStatus})`
    : `move the task to the status that means review or done (bb work-board update ${key} --status <id>; ids: ${statuses.map((status) => status.id).join(", ")})`;
  return `You are working on task ${key}; this thread is attached to it and activity is tracked automatically. Keep Current state up to date with bb work-board update ${key} --progress "..." (done, next, waiting for): the owner reads it on the card. Post results and evidence as comments (bb work-board comment ${key} --body ...) and attach artifacts. When you need the owner, ask on the task with bb work-board question add ${key} --kind decision|check (steps in --step), not in chat or a comment. When done, ${done}. If this thread has a parent thread, report through the queue with bb work-board report ${key} --kind ready|question|blocker --body "...". Use ready for handoff, question or blocker with --need "<what the parent must decide or do>". For example, after approval use bb work-board report ${key} --kind ready --body "Approved; ready for release." INFO is accepted but not delivered. Routine status belongs in Current state and wakes nobody.`;
}

/**
 * The status move was skipped because the plan is not approved, but the prompt that was sent was built while it still
 * was: the executor gets one advisory notice. A failed delivery is only logged.
 */
export async function noticeSkippedMove(bb: BbPluginApi, store: TasksStore, task: Task, threadId: string, dodReason?: string | null): Promise<void> {
  if (dodReason) {
    try { await notifyThread(bb, threadId, `Automatic status move skipped: ${dodReason}`); }
    catch (error) { bb.log.warn(`failed to send status advisory of ${task.key}: ${errorMessage(error)}`); }
    return;
  }
  const advisory = createPlanStore(bb.storage.database(), store).advisoryFor(task);
  if (!advisory) return;
  try {
    await notifyThread(bb, threadId, buildPlanAdvisoryNotice(task.key, advisory));
  } catch (error) {
    bb.log.warn(`failed to send the plan advisory of ${task.key} to ${threadId}: ${errorMessage(error)}`);
  }
}

export function buildSeedPrompt(input: SeedPromptInput): string {
  const sections = [
    `${dispatchMarker(input.task.id)}\n# ${input.task.key} · ${input.task.title}`,
    markdownSection(
      "Description",
      input.task.description.trim() || "No description provided.",
    ),
    markdownSection(
      "Project context",
      `- Name: ${input.project.name}\n- Linked bb project: ${input.project.linkedBbProjectId ?? "Not linked"}`,
    ),
    ...(input.epic
      ? [
          markdownSection(
            "Epic context",
            `${input.epic.key} · ${input.epic.title}\n\n${input.epic.description}`,
          ),
        ]
      : []),
    markdownSection(
      input.task.type === "epic" ? "Tasks in epic" : "Sub-tasks",
      formatSubtasks(input.subtasks),
    ),
    markdownSection("Session role", `After your start is confirmed, run bb work-board preflight ${input.task.key} --with-dependencies once: it reports your recorded role, plan state, waits and dependency links. After an attach or a role change, check again with preflight ${input.task.key}. For project role guidance use bb work-board show ${input.task.key} --brief --role-guidance; use show --brief if you need the description.`),
    markdownSection("Attachments", formatAttachments(input.attachments)),
    markdownSection("Recent comments", formatComments(input.recentComments)),
    ...(input.blockedBy?.length ? [markdownSection("Dependency warning", `This task is blocked by unfinished predecessors:\n${input.blockedBy.map(task => `- ${task.key} · ${task.title} (${task.status})`).join("\n")}\nOnly Done satisfies a dependency. Work and status changes are allowed, but respect this ordering and report any blocker. Recheck with bb work-board dependency list ${input.task.key}.`)] : []),
    ...(input.planWarning ? [markdownSection("Plan warning", `${input.planWarning}. Wait for the approval, or ask the plan author, instead of starting. Read it with bb work-board plan show ${input.task.key}.`)] : []),
    ...(input.questions?.length
      ? [markdownSection("Questions", JSON.stringify(input.questions, null, 2))]
      : []),
    markdownSection(
      "Report-back contract",
      reportBackContract(input.task.key, input.project),
    ),
  ];

  if (input.presetInstructions.trim()) {
    sections.push(
      markdownSection("Preset instructions", input.presetInstructions.trim()),
    );
  }
  if (input.extraInstructions?.trim()) {
    sections.push(
      markdownSection(
        "Additional instructions",
        input.extraInstructions.trim(),
      ),
    );
  }

  return `${sections.join("\n\n")}\n`;
}

function taskEpic(store: TasksStore, task: Task): Task | null {
  const epicId =
    task.epicId ??
    (task.parentTaskId ? store.getTask(task.parentTaskId)?.epicId : null);
  return epicId ? (store.getTask(epicId) ?? null) : null;
}

function delegatedThreadTitle(task: Task): string {
  return truncateToWidth(
    `${task.key} · ${task.title}`,
    MAX_DELEGATED_THREAD_TITLE_WIDTH,
  );
}

function requireTask(store: TasksStore, taskId: string): Task {
  const task = store.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task;
}

function requireProject(store: TasksStore, projectId: string): Project {
  const project = store.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return project;
}

function requirePreset(store: TasksStore, presetId: string): Preset {
  const preset = store.getPreset(presetId);
  if (!preset) throw new Error(`Preset not found: ${presetId}`);
  return preset;
}

function requireLinkedBbProject(project: Project): string {
  if (project.linkedBbProjectId) return project.linkedBbProjectId;
  throw new DelegationError(
    "project_not_linked",
    `Task project "${project.name}" is not linked to a bb project`,
  );
}

function collectAttachments(
  store: TasksStore,
  taskId: string,
  comments: readonly Comment[],
): Attachment[] {
  const attachments = new Map<string, Attachment>();
  for (const attachment of store.listAttachmentsForTask(taskId)) {
    attachments.set(attachment.id, attachment);
  }
  for (const comment of comments) {
    for (const attachment of store.listAttachmentsForComment(comment.id)) {
      attachments.set(attachment.id, attachment);
    }
  }
  return [...attachments.values()];
}

type SpawnEnvironment = Parameters<
  BbPluginApi["sdk"]["threads"]["spawn"]
>[0]["environment"];

export async function presetSpawnEnvironment(
  bb: BbPluginApi,
  preset: Preset,
): Promise<SpawnEnvironment> {
  if (preset.environmentKind === "project-default") {
    return { type: "project-default" };
  }

  const hostId =
    preset.machineId ?? (await bb.sdk.system.config()).primaryHostId;
  if (hostId === null) {
    throw new DelegationError(
      "spawn_target_invalid",
      "Could not create a worktree because BB has no default machine",
    );
  }
  return {
    type: "host",
    hostId,
    workspace: {
      type: "managed-worktree",
      baseBranch:
        preset.baseBranch === null
          ? { kind: "default" }
          : { kind: "named", name: preset.baseBranch },
    },
  };
}

function isBbHttpError(
  error: unknown,
): error is Error & { code: string | null; status: number } {
  return (
    error instanceof Error &&
    "code" in error &&
    (typeof error.code === "string" || error.code === null) &&
    "status" in error &&
    typeof error.status === "number"
  );
}

const SPAWN_TARGET_ERROR_CODES = new Set([
  "host_not_found",
  "host_unavailable",
  "invalid_request",
  "project_unavailable",
  "unsupported_host",
  "workspace_unavailable",
]);

function mapSpawnTargetError(error: unknown, preset: Preset): never {
  if (
    preset.environmentKind === "new-worktree" &&
    isBbHttpError(error) &&
    error.code !== null &&
    SPAWN_TARGET_ERROR_CODES.has(error.code)
  ) {
    const machine = preset.machineId ?? "the default machine";
    const branch = preset.baseBranch ?? "the default branch";
    const detail = error.message.replace(/^HTTP \d+:\s*/u, "");
    throw new DelegationError(
      "spawn_target_invalid",
      `Could not create a worktree on ${machine} from ${branch}: ${detail}`,
    );
  }
  throw error;
}

export function createSystemComment(
  store: TasksStore,
  input: {
    taskId: string;
    presetName: string;
    threadId: string;
    body: string;
  },
): void {
  store.createComment({
    taskId: input.taskId,
    kind: "system",
    authorName: SYSTEM_AUTHOR_NAME,
    // A preset name, like a thread title in a body, is host-supplied display text: a value the guard refuses must not stop the attach or the note.
    presetName: safeDisplayName(input.presetName),
    threadId: input.threadId,
    body: input.body,
  });
}

export function publishThreadsChanged(bb: BbPluginApi, taskId: string): void {
  const payload: ThreadsChangedEvent = { taskId };
  bb.realtime.publish("threads:changed", payload);
}

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

/**
 * The launched session of a Start lead takes the card's lead slot only while it is empty, so nobody is demoted; false when another session holds it.
 * The start took the card's place under the limit when it was claimed, so the limit is not asked again. Call it inside the transaction that links the session.
 */
export function takeVacantLead(db: ReturnType<BbPluginApi["storage"]["database"]>, store: TasksApiStore["tasks"], task: Pick<Task, "id" | "key">, threadId: string): boolean {
  const lead = currentLeadOf(db, task.id);
  if (lead !== undefined) return lead === threadId;
  const own = db.prepare<[string, string], { role: string | null }>("SELECT role FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, threadId)?.role ?? null;
  const context = { store, actor: "Work Board", path: "lead start" as const, admitted: true };
  if (own === null) applyRoleOnAttach(db, task, threadId, LEAD_ROLE, context);
  else writeAgentRole(db, task, threadId, own, LEAD_ROLE, context);
  return true;
}

/**
 * The write of an attach that may ask for a role, inside the caller's transaction (a refusal throws before anything is written): the role checks, the slot check, the link
 * (an existing link, a title-discovered one included, is reused and promoted to a manual link) and the role. Used by the attach RPC and by Spawn Gate's settlement of an attempt.
 */
export function writeAttach(bb: BbPluginApi, store: TasksApiStore, input: { task: Task; thread: SdkThread; role: string | undefined; authorization?: string | undefined; caller?: ExperimentalPluginRpcHandlerContext["experimental_caller"] | undefined; path?: RolePath | undefined; host?: Awaited<ReturnType<typeof readFactsIfLimited>> | undefined; correlated?: boolean }): { transfer: LeadTransfer | null; existing: boolean } {
  const { task, thread, role } = input;
  const db = bb.storage.database();
  if (!input.correlated && input.caller?.kind === "plugin" && input.caller.pluginId === "spawn-gate" && role === "lead") {
    const activeAuto = db.prepare<[string, string, string], { id: string }>(
      `SELECT id FROM scheduled_starts WHERE task_id=? AND origin='auto_unassigned' AND state IN ('launching','unknown')
       UNION ALL SELECT attempt_id AS id FROM active_card_gate_attempts WHERE task_id=? AND state IN ('reserved','unknown','attachment_pending') AND launch_id IN (SELECT launch_id FROM scheduled_starts WHERE task_id=? AND origin='auto_unassigned') LIMIT 1`,
    ).get(task.id, task.id, task.id);
    if (activeAuto) throw new Error("An automatic launch for this card is in progress or awaiting reconciliation; uncorrelated lead attachment is refused.");
    const unsafeChild = db.prepare<[string, string], { id: string }>(
      "SELECT id FROM scheduled_starts WHERE task_id=? AND origin='auto_unassigned' AND thread_id=? AND auto_attach_blocked IS NOT NULL LIMIT 1",
    ).get(task.id, thread.id);
    if (unsafeChild) throw new Error("This session was blocked from attaching as lead by an automatic launch refusal and cannot be attached via taskThreadsAttach.");
  }
  // A session started for the vacant lead slot never replaces a lead who took it meanwhile.
  if (role === LEAD_ROLE && input.caller?.kind === "plugin" && input.caller.pluginId === SPAWN_GATE_PLUGIN_ID && takesLeadSlot(db, task.id, thread.id)) {
    const lead = currentLeadOf(db, task.id);
    if (lead && lead !== thread.id) throw new Error(`${task.key} already has a current lead (${lead}), so the session started for its vacant lead slot does not replace it`);
  }
  const existing = Boolean(store.tasks.getTaskThreadByThreadId(task.id, thread.id));
  const title = truncateToWidth(thread.title ?? thread.titleFallback ?? delegatedThreadTitle(task), MAX_DELEGATED_THREAD_TITLE_WIDTH);
  // A role the attach asks for is checked before anything is written; a refusal leaves no link and no role, and a retry never needs a roleless attach.
  const authorized = role !== undefined && checkRoleOnAttach(db, { task, threadId: thread.id, role, authorization: input.authorization as string, caller: input.caller });
  const path = authorized && authorized.actor === "spawn-gate" ? "Spawn Gate RPC" : input.path ?? "manager RPC";
  // Before the link is written: a roleless link of a working session would already count as the card's hold.
  if (authorized && role !== undefined) admitRole(db, { taskId: task.id, role, path, actor: authorized.actor, host: input.host });
  store.tasks.upsertTaskThread({ taskId: task.id, threadId: thread.id, presetName: MANUAL_PRESET_NAME, title, liveStatus: taskThreadLiveStatus(thread), linkOrigin: "manual" });
  const transfer = authorized && role !== undefined ? applyRoleOnAttach(db, task, thread.id, role, { store: store.tasks, actor: authorized.actor, host: input.host, path, admitted: true }) : null;
  if (!existing) recordThreadLink(store.tasks, task.id, thread.id, `Thread attached: @thread:${thread.id}`);
  return { transfer, existing };
}

export function taskThreadLiveStatus(thread: SdkThread): TaskThreadLiveStatus {
  if (thread.deletedAt != null) return "completed";
  switch (thread.status) {
    case "pending":
    case "starting":
      return "starting";
    case "active":
    case "stopping":
      return "working";
    case "idle":
      return "idle";
    case "error":
      return "failed";
  }
}

/** What a dispatch launches: the label shown on the card, the preset's own instructions, how it executes and where. */
export interface DispatchTarget {
  name: string;
  instructions: string;
  execution: { providerId: string; model: string; reasoningLevel?: string | undefined; serviceTier?: string | null | undefined; permissionMode: z.infer<typeof presetPermissionModeSchema> };
  environment: () => Promise<SpawnEnvironment>;
  spawnError: (error: unknown) => never;
}

export function presetTarget(bb: BbPluginApi, preset: Preset): DispatchTarget {
  return {
    name: preset.name,
    instructions: preset.instructions,
    execution: presetExecutionSchema.parse({ providerId: preset.providerId, model: preset.modelId, reasoningLevel: preset.reasoningLevel, serviceTier: preset.serviceTier, permissionMode: preset.permissionMode }),
    environment: () => presetSpawnEnvironment(bb, preset),
    spawnError: (error) => mapSpawnTargetError(error, preset),
  };
}

/** A provider, model and its options with no preset: the project's default environment, no instructions of its own. */
export function agentTarget(agent: { providerId: string; model: string; reasoningLevel?: string | undefined; serviceTier?: string | undefined; permissionMode?: z.infer<typeof presetPermissionModeSchema> | undefined }): DispatchTarget {
  return {
    name: `${agent.providerId} · ${agent.model}`,
    instructions: "",
    execution: { providerId: agent.providerId, model: agent.model, reasoningLevel: agent.reasoningLevel, serviceTier: agent.serviceTier ?? null, permissionMode: agent.permissionMode ?? "auto" },
    environment: async () => ({ type: "project-default" }),
    spawnError: (error) => { throw error; },
  };
}

/** Spawns a session for a card from `target`, attaches it and moves the card; the one path under `delegate` and an agent Start now. */
export async function dispatchToTarget(
  bb: BbPluginApi,
  store: TasksApiStore,
  input: {
    taskId: string; extraInstructions?: string | undefined; parentThreadId?: string | undefined; parentNotifications?: "auto" | "stuck" | "off" | undefined;
    /** Throws a `DelegationError` to refuse the spawn; read synchronously right before `threads.spawn`, after every await that precedes it. */
    beforeSpawn?: (() => void) | undefined;
    /** Read inside the transaction that links the new session: false leaves the card alone (no link, no move), because the spawn belongs to a stay the card has left. */
    mayAttach?: (() => boolean) | undefined;
    onStale?: (() => string) | undefined;
    /** Start lead: the new session takes the card's vacant lead slot. */
    takeLead?: boolean | undefined;
  },
  target: DispatchTarget,
): Promise<{ threadId: string }> {
  const task = requireTask(store.tasks, input.taskId);
  if (task.archivedAt) throw new Error("Restore the task before dispatching or changing worker links");
  const project = requireProject(store.tasks, task.projectId);
  const linkedBbProjectId = requireLinkedBbProject(project);
  const comments = store.tasks.listComments(task.id);
  const recentComments = comments.slice(-5);
  const title = delegatedThreadTitle(task);
  const execution = target.execution;
  const planWarning = createPlanStore(bb.storage.database(), store.tasks).advisoryFor(task);
  const prompt = buildSeedPrompt({
    blockedBy: createDependencyStore(bb.storage.database(), store.tasks).blockers([task.id]).get(task.id),
    questions: createStructuredStore(bb, store).listQuestions(task.id),
    planWarning,
    task,
    project,
    subtasks:
      task.type === "epic"
        ? store.tasks.listTasks({ epicId: task.id })
        : store.tasks.listSubtasks(task.id),
    epic: taskEpic(store.tasks, task),
    attachments: collectAttachments(store.tasks, task.id, comments),
    recentComments,
    presetInstructions: target.instructions,
    extraInstructions: input.extraInstructions,
  });

  const environment = await target.environment();
  // The server accepts parentNotifications on create, but the SDK typings omit it.
  const parentLink = {
    ...(input.parentThreadId
      ? { parentThreadId: input.parentThreadId }
      : {}),
    ...(input.parentThreadId && input.parentNotifications
      ? { parentNotifications: input.parentNotifications }
      : {}),
  };
  // A card that needs a new project slot takes it here, before the session exists; a card that already holds its slot (a start in flight, a lead) continues.
  const reservation = await reserveSlot(bb, store, { taskId: task.id, path: "delegate", actor: input.parentThreadId ?? "rpc" });
  // The last check: nothing is awaited between it and the spawn call. A refusal frees the reservation and creates nothing.
  try { input.beforeSpawn?.(); } catch (error) { settle(bb.storage.database(), reservation, "released"); throw error; }
  const thread = await bb.sdk.threads
    .spawn({
      projectId: linkedBbProjectId,
      environment,
      providerId: execution.providerId,
      model: execution.model,
      ...(execution.reasoningLevel ? { reasoningLevel: execution.reasoningLevel } : {}),
      ...(execution.serviceTier === null
        ? {}
        : { serviceTier: execution.serviceTier }),
      permissionMode: execution.permissionMode,
      title,
      // The reservation's mark rides in the first prompt: recovery finds the one session of exactly this launch by it.
      prompt: reservation ? `${prompt}\n\n${slotMarker(reservation.id)}` : prompt,
      ...parentLink,
    })
    .catch((error: unknown) => target.spawnError(error))
    // A definite refusal started nothing and frees the slot; any other failure may have started a session, so the slot stays held until recovery knows.
    .catch((error: unknown) => { settle(bb.storage.database(), reservation, error instanceof DelegationError ? "released" : "unknown"); throw error; });

  let skippedMove = false;
  let skippedDod: string | null = null;
  let lateClosure: string | null = null;
  let stale: string | null = null;
  const taskThread = store.transaction(() => {
    settle(bb.storage.database(), reservation, "attached", thread.id);
    // The session exists, but the card has left the stay it was started for: it is not linked or moved, and a comment says where the session is.
    if (input.mayAttach && !input.mayAttach()) {
      stale = input.onStale?.() ?? `A session ${thread.id} was started for this card, but the card changed in the queue meanwhile, so it was not attached or moved; check that session.`;
      store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: stale.replace("{thread}", thread.id) });
      return null;
    }
    const attached = store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: thread.id,
      presetName: target.name,
      title,
      liveStatus: "starting",
      linkOrigin: "delegate_spawn",
      createdForTask: true,
    });

    // As at a queue start: a lead's start decides where a Backlog or triaged card goes, so the dispatch move below does not.
    const fromBacklog = store.tasks.getTask(task.id)?.status === BACKLOG_STATUS;
    const leadStarted = input.takeLead === true && takeVacantLead(bb.storage.database(), store.tasks, task, thread.id);
    const leadPlaced = leadStarted && (fromBacklog || Boolean(activeTriage(bb.storage.database(), task.id)));
    // The spawn above took time: the card and the project are read again here, so a card canceled meanwhile stays canceled.
    const current = store.tasks.getTask(task.id) ?? task;
    // The card may have changed projects meanwhile; its own project decides the target status.
    const freshProject = store.tasks.getProject(current.projectId) ?? project;
    const inProgress = effectiveInProgressStatus(freshProject);
    const dodRefusal = !leadPlaced && inProgress && startsFromStatus(freshProject, current.status) ? store.tasks.dodGate(current, inProgress) : null;
    if (dodRefusal) {
      skippedDod = dodRefusal;
      skippedMove = true;
      store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: `Automatic status move skipped: ${dodRefusal}` });
    }
    else if (!leadPlaced && startsFromStatus(freshProject, current.status) && inProgress && store.tasks.planGate(current, inProgress)) skippedMove = true;
    else if (!leadPlaced && startsFromStatus(freshProject, current.status) && inProgress) {
      store.tasks.updateTask(task.id, { status: inProgress, statusLog: { by: "Work Board", cause: `dispatched to ${target.name}` } });
    }

    createSystemComment(store.tasks, {
      taskId: task.id,
      presetName: target.name,
      threadId: thread.id,
      body: `Dispatched to ${safeDisplayName(target.name)}`,
    });
    lateClosure = snapshotLateLink(store.tasks, task.id, attached, true, "delegate_spawn");
    return attached;
  });
  if (!taskThread) {
    publishCommentsChanged(bb, task.id);
    return { threadId: thread.id };
  }
  await store.closures.lateLink(lateClosure, thread.id);

  if (skippedMove && (!planWarning || skippedDod)) await noticeSkippedMove(bb, store.tasks, store.tasks.getTask(task.id) ?? task, thread.id, skippedDod);
  try {
    const currentThread = await bb.sdk.threads.get({ threadId: thread.id });
    const currentLiveStatus = taskThreadLiveStatus(currentThread);
    if (currentLiveStatus !== taskThread.liveStatus) {
      store.tasks.updateTaskThreadStatus(taskThread.id, currentLiveStatus);
    }
  } catch (error) {
    bb.log.warn(
      `Could not read delegated thread ${thread.id} after attach: ${errorMessage(
        error,
      )}`,
    );
  }

  publishThreadsChanged(bb, task.id);
  // The card may have changed projects during the dispatch: subscribers of its committed project hear about it.
  publishTasksChanged(bb, task.id, (store.tasks.getTask(task.id) ?? task).projectId);
  publishCommentsChanged(bb, task.id);
  return { threadId: thread.id };
}

/**
 * Moves a card that has not started to In Progress, unless its plan is not approved (then it stays where it is). The card and its
 * project are read again, so a card that moved on meanwhile is left alone. Call it inside the transaction of the change that caused it.
 */
export function moveToInProgress(tasks: TasksStore, taskId: string, cause: string): "moved" | "gated" | "left" {
  const current = tasks.getTask(taskId);
  const project = current && tasks.getProject(current.projectId);
  const target = project && effectiveInProgressStatus(project);
  if (!current || !project || !target || !startsFromStatus(project, current.status)) return "left";
  const dodRefusal = tasks.dodGate(current, target);
  if (dodRefusal) {
    tasks.createComment({ taskId, kind: "system", authorName: "Work Board", body: `Automatic status move skipped: ${dodRefusal}` });
    return "gated";
  }
  if (tasks.planGate(current, target)) return "gated";
  tasks.updateTask(taskId, { status: target, statusLog: { by: "Work Board", cause } });
  return "moved";
}

/** What the host answered to the send: `queued` with the id of the queue row it created, or `sent`. */
export type DeliveryAnswer = { delivery?: string; queuedMessage?: { id: string } };
/** What a caller of `delegateToExistingThread` can observe of the send: an error before `beforeSend` proves nothing was sent, one after `afterSend` that it was. */
export interface ExistingThreadHooks {
  /** Awaited once the slot is reserved, for the host reads `beforeSend` judges; a throw releases the reservation and sends nothing. */
  prepareSend?(): Promise<void>;
  beforeSend?(): void;
  afterSend?(delivery: DeliveryAnswer): void;
  /** The queue attempt that is making this very send: the one delivery the same-card fence does not count against it. */
  queueStartId?: string;
  /** Inside the same transaction as the card's link and status move: a failure there rolls all of it back. It is given what the host answered to the send. */
  inTransaction?(delivery?: DeliveryAnswer): void;
  /** Read inside that transaction, before the link and the move: false leaves the card alone (only `inTransaction` and `onStale` run). */
  mayMove?(): boolean;
  onStale?(): void;
  /** The queue stay and status the caller's start was claimed on; without it they are read right before the send. */
  launch?: QueuedLaunch;
}

export async function delegateToExistingThread(
  bb: BbPluginApi,
  store: TasksApiStore,
  input: { taskId: string; threadId: string; extraInstructions?: string | undefined },
  hooks: ExistingThreadHooks = {},
): Promise<{ threadId: string }> {
  const task = requireTask(store.tasks, input.taskId);
  if (task.archivedAt) throw new Error("Restore the task before dispatching or changing worker links");
  const project = requireProject(store.tasks, task.projectId);
  const thread = await bb.sdk.threads.get({ threadId: input.threadId });
  if (
    thread.deletedAt != null ||
    thread.archivedAt != null ||
    thread.status === "stopping"
  ) {
    throw new Error(
      "Choose a thread that is not archived, deleted, or stopping",
    );
  }
  // A card's own Oracle is refused before anything is sent to it.
  assertNotOracleSession(bb.storage.database(), thread.id);
  // Before the prompt is built, any reservation or hook: a session whose environment is gone cannot take the card.
  await assertSessionDeliverable(bb, thread.id, thread);
  const comments = store.tasks.listComments(task.id);
  const planWarning = createPlanStore(bb.storage.database(), store.tasks).advisoryFor(task);
  const prompt = buildSeedPrompt({
    blockedBy: createDependencyStore(bb.storage.database(), store.tasks).blockers([task.id]).get(task.id),
    questions: createStructuredStore(bb, store).listQuestions(task.id),
    planWarning,
    task,
    project,
    subtasks:
      task.type === "epic"
        ? store.tasks.listTasks({ epicId: task.id })
        : store.tasks.listSubtasks(task.id),
    epic: taskEpic(store.tasks, task),
    attachments: collectAttachments(store.tasks, task.id, comments),
    recentComments: comments.slice(-5),
    presetInstructions: "",
    extraInstructions: input.extraInstructions,
  });
  const reservation = await reserveSlot(bb, store, { taskId: task.id, path: "existing thread", actor: "rpc", threadId: thread.id, exceptQueueStart: hooks.queueStartId });
  // A refusal here (the caller's last check) leaves nothing sent and no reservation behind.
  try { if (hooks.prepareSend) await hooks.prepareSend(); hooks.beforeSend?.(); } catch (error) { settle(bb.storage.database(), reservation, "released"); throw error; }
  // Read with nothing awaited before the send: what this start may still move when it settles.
  const launch = hooks.launch ?? queuedLaunch(bb.storage.database(), task.id, thread.id);
  const delivery = await bb.sdk.threads.send({
    threadId: thread.id,
    mode: "queue-if-active",
    input: [{ type: "text", text: withPluginHeader(bb.pluginId, prompt), mentions: [] }],
  }).catch((error: unknown) => { settle(bb.storage.database(), reservation, isDefiniteSendFailure(error) ? "released" : "unknown"); throw error; });
  hooks.afterSend?.(delivery);
  await recordExistingDispatch(bb, store, task, thread, { delivery, reservation, noticeSkippedMove: !planWarning, ...(hooks.inTransaction ? { inTransaction: hooks.inTransaction } : {}), ...(hooks.mayMove ? { mayMove: hooks.mayMove } : {}), ...(hooks.onStale ? { onStale: hooks.onStale } : {}), launch });
  return { threadId: thread.id };
}

type ThreadRecord = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
/**
 * What a delivery to an existing thread leaves on the card, in one transaction: the link, the move to In Progress (not with an unapproved
 * plan) and the comment, with `inTransaction` beside them. Then the closure, the advisory and the events. The one path of a send and of a late confirmation.
 */
export async function recordExistingDispatch(
  bb: BbPluginApi,
  store: TasksApiStore,
  task: Task,
  thread: ThreadRecord,
  options: { delivery?: DeliveryAnswer | undefined; reservation?: Reservation | null; noticeSkippedMove: boolean; inTransaction?: (delivery?: DeliveryAnswer) => void; mayMove?: () => boolean; onStale?: () => void; launch: QueuedLaunch | null },
): Promise<void> {
  let skippedMove = false;
  let skippedDod: string | null = null;
  let stale = false;
  let lateClosure: string | null = null;
  store.transaction(() => {
    // The card may have moved on while the send was in flight: then only the caller's own record is written and the card is not touched.
    if (options.mayMove && !options.mayMove()) { stale = true; settle(bb.storage.database(), options.reservation ?? null, "released"); options.inTransaction?.(options.delivery); options.onStale?.(); return; }
    const db = bb.storage.database();
    // A start to the session the card was queued for when it was sent is its lead's launch, while the card is still in that stay.
    // A card moved meanwhile, in status or in the queue, was moved by someone else and stays there. Read before the writes below move it.
    const { launch } = options;
    const queuedHere = !!launch && queueRowOf(db, task.id)?.thread_id === thread.id && (currentStay(db, task.id)?.stay ?? null) === launch.stay;
    const fromBacklog = store.tasks.getTask(task.id)?.status === BACKLOG_STATUS;
    const keepStatus = !!launch && (!queuedHere || statusRevision(db, task.id) !== launch.revision);
    const link = store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: thread.id,
      linkOrigin: "delegate_existing",
      presetName: "Existing thread",
      title: truncateToWidth(
        thread.title ?? thread.titleFallback ?? delegatedThreadTitle(task),
        MAX_DELEGATED_THREAD_TITLE_WIDTH,
      ),
      liveStatus: taskThreadLiveStatus(thread),
    });
    let leadStarted = false;
    if (queuedHere) {
      const lead = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(task.id)?.thread_id;
      const own = db.prepare<[string, string], { role: string | null }>("SELECT role FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, thread.id)?.role ?? null;
      // Only an empty lead slot is taken, whatever else the session does on the card; taken while the start's reservation still holds the card's slot.
      if (lead === undefined) {
        const context = { store: store.tasks, actor: "Work Board", path: "queue start" as const, keepStatus };
        if (own === null) applyRoleOnAttach(db, task, thread.id, LEAD_ROLE, context);
        else writeAgentRole(db, task, thread.id, own, LEAD_ROLE, context);
        leadStarted = true;
      } else if (lead === thread.id) {
        if (!keepStatus) applyLeadStart(db, store.tasks, task.id);
        leadStarted = true;
      }
    }
    settle(db, options.reservation ?? null, "attached", thread.id);
    // The send took time: the card and the project are read again here, so a card canceled meanwhile stays canceled.
    // A card whose plan is not approved stays where it is; the seed prompt carries the plan warning.
    const fresh = store.tasks.getTask(task.id);
    const freshProject = fresh && store.tasks.getProject(fresh.projectId);
    const target = freshProject && effectiveInProgressStatus(freshProject);
    // The lead's start already decided where a Backlog card goes: a card waiting for its plan stays in Planning.
    if (keepStatus) store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: "The card moved while this start was in flight (its status or its place in the queue), so the start did not move it." });
    else if (!(leadStarted && (fromBacklog || activeTriage(db, task.id)))) {
      if (fresh && freshProject && target && startsFromStatus(freshProject, fresh.status)) skippedDod = store.tasks.dodGate(fresh, target);
      skippedMove = moveToInProgress(store.tasks, task.id, "dispatched to an existing thread") === "gated";
    }
    options.inTransaction?.(options.delivery);
    createSystemComment(store.tasks, {
      taskId: task.id,
      presetName: "Existing thread",
      threadId: thread.id,
      body: `Dispatched to existing thread ${safeDisplayName(thread.title ?? thread.titleFallback ?? thread.id)}`,
    });
    lateClosure = snapshotLateLink(store.tasks, task.id, link, false, "delegate_existing");
  });
  if (stale) {
    publishTasksChanged(bb, task.id, (store.tasks.getTask(task.id) ?? task).projectId);
    publishCommentsChanged(bb, task.id);
    return;
  }
  await store.closures.lateLink(lateClosure, thread.id);
  if (skippedMove && (options.noticeSkippedMove || skippedDod)) await noticeSkippedMove(bb, store.tasks, store.tasks.getTask(task.id) ?? task, thread.id, skippedDod);
  if (options.delivery?.delivery === "queued" && options.delivery.queuedMessage)
    activityService(bb, store).queued(task.id, thread.id, options.delivery.queuedMessage.id);
  publishThreadsChanged(bb, task.id);
  // The card may have changed projects during the dispatch: subscribers of its committed project hear about it.
  publishTasksChanged(bb, task.id, (store.tasks.getTask(task.id) ?? task).projectId);
  publishCommentsChanged(bb, task.id);
}

/** The caller the host names, and the path the card history records for a manager write (the CLI says so; an RPC client is the manager RPC). */
type Context = Pick<ExperimentalPluginRpcHandlerContext, "experimental_caller"> & { path?: "manager CLI" };

/** Read inside the attach transaction, after the host read: false leaves the card alone and only `onStale` runs (in that same transaction). */
export interface AttachGuard { mayAttach(): boolean; onStale(): void; /** Runs in that transaction once the session is linked. */ attached?(): void }

/**
 * The one path of `taskThreadsAttach`. A caller that attaches a session on behalf of a claimed start passes a guard: the thread read
 * below takes time, so the stay the start was chosen for is compared again in the transaction that would create the link.
 */
export async function attachThread(
  bb: BbPluginApi,
  store: TasksApiStore,
  input: z.infer<typeof delegationRpcContract.taskThreadsAttach.input>,
  context?: Context,
  guard?: AttachGuard,
): Promise<{ threadId: string; attached: boolean }> {
  const task = requireTask(store.tasks, input.taskId);
  if (task.archivedAt) throw new Error("Restore the task before dispatching or changing worker links");
  const thread = await bb.sdk.threads.get({ threadId: input.threadId });
  if (
    thread.archivedAt != null ||
    thread.deletedAt != null ||
    thread.status === "stopping"
  )
    throw new Error(
      "Choose a thread that is not archived, deleted, or stopping",
    );
  let transfer: LeadTransfer | null = null;
  let existing = false;
  let stale = false;
  const host = input.role !== undefined ? await readFactsIfLimited(bb, store, task.projectId) : undefined;
  store.transaction(() => {
    if (guard && !guard.mayAttach()) { stale = true; guard.onStale(); return; }
    ({ transfer, existing } = writeAttach(bb, store, { task, thread, role: input.role, authorization: input.authorization, caller: context?.experimental_caller, path: context?.path, host }));
    guard?.attached?.();
  });
  if (stale) {
    publishCommentsChanged(bb, task.id);
    return { threadId: thread.id, attached: false };
  }
  if (!existing || transfer) publishCommentsChanged(bb, task.id);
  publishThreadsChanged(bb, task.id);
  publishTasksChanged(bb, task.id, task.projectId);
  if (transfer) await noticeFormerLead(bb, store.tasks, transfer);
  return { threadId: thread.id, attached: true };
}

export function handlers(
  bb: BbPluginApi,
  store: TasksApiStore,
) {
  const publishRoleChange = (task: Task, transfer: LeadTransfer | null, exception: boolean) => {
    publishThreadsChanged(bb, task.id);
    publishTasksChanged(bb, task.id, task.projectId);
    // An over-limit exception writes its own history comment, with or without a lead handover.
    if (transfer || exception) publishCommentsChanged(bb, task.id);
    if (exception) publishProjectsChanged(bb, task.projectId);
  };
  /** The host still has the session and it is not archived, deleted or stopping; read before the write, never inside it. */
  const sessionAvailable = async (threadId: string) => {
    try { return !threadUnavailable(await bb.sdk.threads.get({ threadId })); } catch { return false; }
  };
  /** `overLimitProjectId` is the tracker whose full limit the owner confirmed an exception for; it is checked against the card's tracker inside the write. */
  const correct = async (input: { taskId: string; threadId: string; role: string | null; expected?: { role: string | null; historicalLead: boolean } }, actor: Parameters<typeof correctRoleWrite>[1]["actor"], path: RolePath, overLimitProjectId?: string) => {
    const task = requireTask(store.tasks, input.taskId);
    if (task.archivedAt) throw new Error("Restore the task before dispatching or changing worker links");
    const before = store.tasks.getTaskThreadByThreadId(task.id, input.threadId);
    // Bringing a former lead back needs its session to exist: the host is asked here, outside the write, and the write decides on that answer.
    const available = before?.role === "lead" && before.historicalLead && input.role === "lead" ? await sessionAvailable(input.threadId) : undefined;
    // The host facts behind the slot check are read here, outside the write; the write checks again with them.
    const host = input.role ? await readFactsIfLimited(bb, store, task.projectId) : undefined;
    const written = store.transaction(() => {
      // The card is read again with the write: a move, an archive or a tracker change since the host was read changes what was checked.
      const fresh = store.tasks.getTask(task.id);
      if (!fresh || fresh.archivedAt) throw new Error("Restore the task before dispatching or changing worker links");
      if (overLimitProjectId !== undefined && fresh.projectId !== overLimitProjectId) throw new Error(`${task.key} is not in the tracker whose full limit was confirmed; nothing was changed. Choose the role again`);
      if (fresh.projectId !== task.projectId) throw new Error(`${task.key} moved to another tracker while the role was being set; nothing was changed. Choose the role again`);
      // The state the caller saw is compared inside the write, so a role or a lead change made since then is never overwritten blindly.
      const current = input.expected ? store.tasks.getTaskThreadByThreadId(task.id, input.threadId) : undefined;
      if (input.expected && current && (current.role !== input.expected.role || current.historicalLead !== input.expected.historicalLead))
        throw new Error(`The role of this session changed since the card was loaded (now ${current.role === "lead" ? (current.historicalLead ? "Former lead" : "Active lead") : current.role ?? "no role"}); reload and try again`);
      return correctRoleWrite(bb.storage.database(), { task: fresh, threadId: input.threadId, role: input.role, actor, store: store.tasks, path, available, host, overLimit: overLimitProjectId !== undefined });
    });
    const { transfer } = written;
    publishRoleChange(task, transfer, written.exception);
    if (transfer) await noticeFormerLead(bb, store.tasks, transfer);
    return { taskThread: store.tasks.getTaskThreadByThreadId(task.id, input.threadId)! };
  };
  return {
    delegateToThread: (input: z.infer<typeof delegationRpcContract.delegateToThread.input>) => delegateToExistingThread(bb, store, input),
    async delegate(input: z.infer<typeof delegationRpcContract.delegate.input>) {
      return dispatchToTarget(bb, store, input, presetTarget(bb, requirePreset(store.tasks, input.presetId)));
    },

    async taskThreadsAttach(input: z.infer<typeof delegationRpcContract.taskThreadsAttach.input>, context?: Context) {
      const { threadId } = await attachThread(bb, store, input, context);
      return { threadId };
    },

    setTaskThreadRole(input: z.infer<typeof delegationRpcContract.setTaskThreadRole.input>, context?: Context) {
      return correct(input, { kind: "manager", authorization: input.authorization }, context?.path ?? "manager RPC");
    },

    updateTaskThreadRole(input: z.infer<typeof delegationRpcContract.updateTaskThreadRole.input>, context?: Context) {
      // The route cannot prove who calls it; a plugin at least is named by the host, and a plugin never gets the over-limit exception.
      if (input.overLimitConfirmation && context?.experimental_caller.kind === "plugin") throw new Error("An over-limit role assignment is the owner app's own confirmation and is refused for a plugin; nothing was changed");
      return correct(input, { kind: "owner" }, "owner app", input.overLimitConfirmation?.projectId);
    },

    async taskThreadsDetach(input: z.infer<typeof delegationRpcContract.taskThreadsDetach.input>) {
      const task = requireTask(store.tasks, input.taskId);
      if (task.archivedAt) throw new Error("Restore the task before dispatching or changing worker links");
      const taskThread = store.tasks.getTaskThreadByThreadId(
        task.id,
        input.threadId,
      );
      if (!taskThread) {
        throw new Error(
          `Thread ${input.threadId} is not attached to ${task.key}`,
        );
      }
      store.transaction(() => {
        store.tasks.deleteTaskThread(taskThread.id);
        recordThreadLink(
          store.tasks,
          task.id,
          taskThread.threadId,
          `Thread detached (manual): @thread:${taskThread.threadId} (attached ${taskThread.attachedAt})`,
        );
      });
      publishCommentsChanged(bb, task.id);
      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: taskThread.threadId };
    },
  };
}

export function registerDelegation(
  bb: BbPluginApi,
  store: TasksApiStore,
): void {
  bb.rpc.register(delegationRpcContract, handlers(bb, store));
}
