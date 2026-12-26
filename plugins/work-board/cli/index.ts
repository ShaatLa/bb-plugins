import { listReportTypes } from "../config/report-notifications";
import { dodService } from "../dod/service";
import { writeDecision } from "../decision/service";
import { decisionContext } from "../decision/context";
import { dodItemVersions, readDod } from "../dod/store";
import { isActiveRole, sessionRoleCatalog } from "../session-roles/catalog";
import { isQuestionOpen } from "../shared/questions";
import { newestOpenQuestion, waitingOnOwner } from "../shared/waiting-on-owner";
import { heldLine, placeChecks } from "../shared/check-flow";
import { createGithubClient, githubToken } from "../git-sync/github";
import { waitForPrCi } from "../git-sync/ci-wait";
import { createPrWaitLog, createRunMeter } from "../git-sync/pr-wait-metrics";
import { gitSyncConfigSchema } from "../shared/git-sync";
import { advisoryText } from "../shared/task-advisories";
import { openPlanDebt, pendingLookupsOf, unsentNoticesOf } from "../plan-debt/store";
import { TASK_DATE_FIELDS } from "../shared/task-dates.js";
import { getWorkflowPolicy, isClosedStatus, workflowPolicySchema } from "../shared/workflow-policy.js";
import { isNotStarted, resolveRoles, SINGLE_ROLES, type SingleRole } from "../shared/status-roles.js";
import { roleIsNullable } from "../shared/status-delete.js";
import { DEFAULT_TASK_STATUSES, statusLabel, taskStatusesSchema } from "../shared/statuses.js";
import { resolve } from "node:path";
import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginCliContext,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";

import {
  createComment,
  cardRole,
  reportToParent,
  childrenCards,
  publishProjectsChanged,
  publishCommentsChanged,
  publishTasksChanged,
  publishStatusMoves,
  cardsInStatuses,
  getTaskRoleGuidance,
  registerHandlers,
  createPlanReviewFlow,
  workBoardComments,
  COMMENT_BATCH_MAX,
  type TasksApiStore,
} from "../api";
import {
  publishAttachmentChanged,
  readAttachmentContent,
  saveAttachmentFromBytes,
} from "../attachments";
import { delegationRpcContract } from "../delegate/contract";
import { handlers as delegationHandlers } from "../delegate";
import { closedThreadsBlock } from "../closure/format";
import {
  presetReasoningLevelSchema,
  tasksRpcContract,
  PRESET_PERMISSION_MODES,
  TASK_PRIORITIES,
  TASK_TYPES,
  ULID_PATTERN,
  EVIDENCE_KINDS,
  evidenceSchema,
  type Attachment,
  type DisplayComment,
  type Folder,
  type Label,
  type Project,
  type Preset,
  type Task,
  type TaskMutationResult,
} from "../shared/contract";
import type { Lock } from "../shared/locks";
import { attachmentDownloadUrl } from "../shared/attachments";
import { errorMessage } from "../shared/errors";
import {
  TASK_SORTS,
  TASKS_PAGE_DEFAULT_LIMIT,
  TASKS_PAGE_MAX_LIMIT,
} from "../shared/pagination";
import { attentionText, contextText, createSummaries, preflightText } from "./summaries";
import { activeTriage, triageLine } from "../triage/store";
import { bytes, commitWatchText, detail, oneLine, table } from "./format";
import { allocatePrefix } from "./prefix";
import { seedDemo } from "./seed";
import { exportProject, importProject } from "../archive";
import { evidenceFlags, evidenceIndex, evidenceText, matchesEvidence, reviewSummary, reviewSummaryText } from "../structured/evidence";
import { createStructuredStore } from "../structured/store";
import { ORACLE_ANSWER_TOOL, oracleHoldsFor } from "../structured/oracle";
import { ORACLE_NAMES } from "../shared/oracle";
import { UI_ORACLE_ROLE } from "../shared/session-roles";
import { taskMarkdownLink } from "../shared/task-link";
import { ACTIVITY_LABELS } from "../shared/task-activity.js";
import { threadHealthJson } from "../shared/thread-health";
import { queueCliCommands } from "../queue/cli";
import { describeAgent } from "../schedule/store";
import { joinArgs } from "../schedule/when";
import { operatorCloseCliCommands } from "../active-limit/resolution/cli";
import { startCliCommands } from "../schedule/cli";
import { planCommands } from "./plan";
import { planAdvisory } from "../shared/plan";
import { startHint } from "../shared/start-hint";
import { rolelessLabel, rolelessSummary } from "../session-roles/guidance";
import { assertPlanFlagsKept, managerSettingRefusal } from "../config/manager-settings";
import { planningOn, planningRequired } from "../shared/project-settings";
import { inWorkNow, planGatedStatuses } from "../shared/workflow-policy";
import { EVENT_HAPPENED } from "../shared/pause";
import { createPlanStore } from "../plans/store";
import { iterationQuestion } from "../plans/iteration-limit";

const TASK_KEY_PATTERN = /^([A-Z][A-Z0-9]{0,9})-(\d+)$/;
const BB_PROJECT_ID_PATTERN = /^proj_[A-Za-z0-9_-]+$/;
const DEFAULT_PROJECT_COLOR = "blue";
const DEFAULT_LABEL_COLOR = "gray";

const PRESET_ENVIRONMENTS = ["project-default", "worktree"] as const;

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

/** One line of the thread table for a lead whose link cleanup removed: history, with the reason. */
const retiredLeadRow = (lead: { threadId: string; reason: string; presetName: string; title: string }) => [lead.threadId, "Former lead", `retired (${lead.reason})`, lead.presetName, lead.title];

const ROLE_OPTION = {
  type: "string",
  placeholder: "role",
  description: "Session role key from the project's session roles (config get sessionRoles)",
} as const;

const AUTHORIZATION_OPTION = {
  type: "string",
  placeholder: "id",
  description: "The manager's one-use authorization, prepared with the work_board_authorize_session_role_change tool",
} as const;

const MACHINE_OPTION = {
  type: "string",
  placeholder: "id-or-name",
  description:
    "Enrolled machine that owns the file paths; defaults to the invoking thread's machine, otherwise the server's",
} as const;

const PROJECT_OPTION = {
  type: "string",
  placeholder: "prefix-or-id",
  description:
    "Tracker project prefix or id such as ABC, never a bb project id (proj_...); run bb work-board project list",
} as const;

const REQUIRED_PROJECT_OPTION = {
  ...PROJECT_OPTION,
  description: `${PROJECT_OPTION.description} (required)`,
} as const;

const KEY_POSITIONAL = {
  name: "key-or-id",
  description: "Task key such as ABC-12 (case-insensitive) or its ULID",
  required: true,
} as const;

interface PluginStatus {
  name: string;
  version: string;
}

type TasksDomain = ReturnType<typeof registerHandlers>;
type ListTasksInput = Parameters<TasksDomain["listTasks"]>[0];

class CliError extends PluginCliError {
  constructor(
    message: string,
    options?: { code?: string; hint?: string; exitCode?: number },
  ) {
    super(oneLine(message), options);
  }
}

function friendlyError(error: unknown): string {
  if (error instanceof PluginCliError) return error.message;
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return `${path}${issue?.message ?? "invalid input"}`;
  }
  const message = errorMessage(error);
  if (message.includes("UNIQUE constraint failed: projects.prefix")) {
    return "project prefix is already in use";
  }
  if (
    message.includes("UNIQUE constraint failed: labels.project_id, labels.name")
  ) {
    return "label name is already in use in this project";
  }
  return message;
}

const COMMENTS_PAGE_MAX = 500;

function commentsTable(comments: readonly { id: string; createdAt: string; kind: string; threadTitle: string | null; authorName: string; provider: { name: string } | null; body: string }[]): string {
  return table(
    ["ID", "TIME", "KIND", "AUTHOR", "PROVIDER", "BODY"],
    comments.map((comment) => [comment.id, comment.createdAt, comment.kind, comment.threadTitle ?? comment.authorName, comment.provider?.name ?? "-", comment.body]),
    "(none)",
  );
}

async function guard(
  action: () => Promise<string | PluginCliResult>,
  failurePrefix?: string,
): Promise<PluginCliResult> {
  try {
    const result = await action();
    return typeof result === "string"
      ? { exitCode: 0, stdout: result }
      : result;
  } catch (error) {
    const message = friendlyError(error);
    if (error instanceof PluginCliError) {
      if (!failurePrefix) throw error;
      throw new CliError(`${failurePrefix}: ${message}`, { code: error.code, hint: error.hint, exitCode: error.exitCode });
    }
    throw new CliError(failurePrefix ? `${failurePrefix}: ${message}` : message);
  }
}

function normalizePrefix(value: string): string {
  return value.trim().toUpperCase();
}

function unwrapTask(result: TaskMutationResult): Task {
  if (!result.ok) throw new CliError(result.error.message);
  return result.task;
}

function rejectExecutors(options: { executor?: unknown; "requester-thread"?: unknown }) {
  if (options.executor !== undefined || options["requester-thread"] !== undefined)
    throw new CliError("Work Board no longer has executors: ask the owner with `bb work-board question add KEY --kind check --prompt ...` (or `--kind decision` with options)");
}

async function resolveClientHostId(
  bb: BbPluginApi,
  domain: TasksDomain,
  machine: string | undefined,
  ctx: PluginCliContext,
): Promise<string | undefined> {
  if (machine !== undefined) return resolveMachineId(domain, machine);
  if (!ctx.threadId) return undefined;
  const thread = await bb.sdk.threads.get({ threadId: ctx.threadId });
  if (!thread.environmentId) return undefined;
  const environment = await bb.sdk.environments.get({
    environmentId: thread.environmentId,
  });
  return environment.hostId;
}

function isMissingClientFileError(error: unknown): boolean {
  const message = errorMessage(error);
  return /\bENOENT\b|does not exist|not found|is a directory/i.test(message);
}

async function readClientFile(
  bb: BbPluginApi,
  hostId: string | undefined,
  path: string,
): Promise<{ bytes: Buffer; text: string | null }> {
  const file = await bb.sdk.files.read({
    ...(hostId ? { hostId } : {}),
    path,
  });
  return {
    bytes: Buffer.from(
      file.content,
      file.contentEncoding === "base64" ? "base64" : "utf8",
    ),
    text: file.contentEncoding === "utf8" ? file.content : null,
  };
}

async function readAttachmentSource(
  bb: BbPluginApi,
  hostId: string | undefined,
  path: string,
): Promise<Buffer> {
  try {
    return (await readClientFile(bb, hostId, path)).bytes;
  } catch (error) {
    if (isMissingClientFileError(error)) {
      throw new CliError(`attachment source is not a file: ${path}`, {
        code: "attachment_source_missing",
      });
    }
    throw error;
  }
}

async function writeClientFile(
  bb: BbPluginApi,
  hostId: string | undefined,
  path: string,
  content: Buffer,
): Promise<void> {
  await bb.sdk.files.write({
    ...(hostId ? { hostId } : {}),
    path,
    content: content.toString("base64"),
    contentEncoding: "base64",
    createParents: true,
  });
}

function attachmentFileName(path: string): string {
  return path.split(/[\\/]/).at(-1) || "attachment";
}

async function readTextOption(
  bb: BbPluginApi,
  ctx: PluginCliContext,
  hostId: string | undefined,
  inline: string | undefined,
  file: string | undefined,
): Promise<string | undefined> {
  if (file === undefined) return inline;
  const path = resolve(ctx.cwd ?? process.cwd(), file);
  try {
    const { text } = await readClientFile(bb, hostId, path);
    if (text === null) {
      throw new CliError(`could not read ${file}: file is not UTF-8 text`);
    }
    return text;
  } catch (error) {
    if (error instanceof PluginCliError) throw error;
    throw new CliError(`could not read ${file}: ${errorMessage(error)}`);
  }
}

function derivePrefix(name: string, projects: readonly Project[]): string {
  let base = name.toUpperCase().replace(/[^A-Z0-9]/gu, "");
  if (!base || !/^[A-Z]/u.test(base)) base = `P${base}`;
  base = base.slice(0, 10);
  const prefix = allocatePrefix(
    base,
    new Set(projects.map((project) => project.prefix)),
  );
  if (prefix === null) {
    throw new CliError(`could not derive a unique prefix from ${name}`);
  }
  return prefix;
}

async function listProjects(domain: TasksDomain): Promise<Project[]> {
  return tasksRpcContract.listProjects.output.parse(
    await domain.listProjects(tasksRpcContract.listProjects.input.parse({})),
  ).projects;
}

function bbProjectIdHint(
  address: string,
  projects: readonly Project[],
): string {
  const linked = projects.filter(
    (project) => project.linkedBbProjectId === address,
  );
  const first = linked[0];
  if (linked.length === 1 && first) {
    return `${address} is a bb project id; its tracker project is ${first.prefix} — re-run with --project ${first.prefix}`;
  }
  return `${address} is a bb project id, but --project takes a tracker project prefix or id; run bb work-board project list`;
}

async function resolveProject(
  domain: TasksDomain,
  address: string,
): Promise<Project> {
  const normalized = address.trim().toUpperCase();
  const projects = await listProjects(domain);
  const project = projects.find(
    (candidate) =>
      candidate.id === normalized || candidate.prefix === normalized,
  );
  if (!project) {
    const trimmed = address.trim();
    throw new CliError(`project not found: ${address}`, {
      code: "project_not_found",
      ...(BB_PROJECT_ID_PATTERN.test(trimmed)
        ? { hint: bbProjectIdHint(trimmed, projects) }
        : {}),
    });
  }
  return project;
}

async function defaultProject(
  domain: TasksDomain,
  ctx: PluginCliContext,
  required: boolean,
): Promise<Project | undefined> {
  if (!ctx.projectId) {
    if (required) {
      throw new CliError(
        "missing --project and no BB project context is available",
        { code: "missing_required" },
      );
    }
    return undefined;
  }
  const matches = (await listProjects(domain)).filter(
    (project) => project.linkedBbProjectId === ctx.projectId,
  );
  if (matches.length === 0) {
    throw new CliError(
      `no tracker project is linked to BB project ${ctx.projectId}; pass --project or link one with bb work-board project update`,
      { code: "project_not_linked" },
    );
  }
  if (matches.length > 1) {
    throw new CliError(
      `multiple tracker projects are linked to BB project ${ctx.projectId}; pass --project explicitly`,
      { code: "project_ambiguous" },
    );
  }
  return matches[0];
}

async function selectedProject(
  domain: TasksDomain,
  ctx: PluginCliContext,
  address: string | undefined,
  required: boolean,
): Promise<Project | undefined> {
  return address
    ? resolveProject(domain, address)
    : defaultProject(domain, ctx, required);
}

async function requiredProject(
  domain: TasksDomain,
  ctx: PluginCliContext,
  address: string | undefined,
): Promise<Project> {
  if (address) return resolveProject(domain, address);
  const linked = ctx.projectId
    ? (await listProjects(domain)).filter(
        (project) => project.linkedBbProjectId === ctx.projectId,
      )
    : [];
  const suggestion = linked.length === 1 ? linked[0] : undefined;
  throw new CliError("missing required option --project", {
    code: "missing_required",
    hint: suggestion
      ? `this thread's bb project ${ctx.projectId} is linked to tracker project ${suggestion.prefix}; re-run with --project ${suggestion.prefix}`
      : "pass a tracker project prefix or id; run bb work-board project list to see them",
  });
}

async function resolveFolder(
  domain: TasksDomain,
  address: string,
): Promise<Folder> {
  const folders = tasksRpcContract.listFolders.output.parse(
    await domain.listFolders(tasksRpcContract.listFolders.input.parse(null)),
  ).folders;
  const normalizedId = address.trim().toUpperCase();
  const byId = folders.find((folder) => folder.id === normalizedId);
  if (byId) return byId;
  const byName = folders.filter(
    (folder) => folder.name.toLowerCase() === address.trim().toLowerCase(),
  );
  if (byName.length === 0) {
    throw new CliError(`folder not found: ${address}`, {
      code: "folder_not_found",
    });
  }
  if (byName.length > 1) {
    throw new CliError(`folder name is ambiguous; use its id: ${address}`, {
      code: "folder_ambiguous",
    });
  }
  return byName[0]!;
}

async function resolveTask(
  domain: TasksDomain,
  address: string,
): Promise<Task> {
  const normalized = address.trim().toUpperCase();
  if (ULID_PATTERN.test(normalized)) {
    const result = tasksRpcContract.getTask.output.parse(
      await domain.getTask(
        tasksRpcContract.getTask.input.parse({ taskId: normalized }),
      ),
    );
    if (!result.task) throw taskNotFound(address);
    return result.task;
  }
  if (!TASK_KEY_PATTERN.test(normalized)) throw taskNotFound(address);
  const result = tasksRpcContract.getTaskByKey.output.parse(
    await domain.getTaskByKey(
      tasksRpcContract.getTaskByKey.input.parse({ taskKey: normalized }),
    ),
  );
  if (!result.task) throw taskNotFound(address);
  return result.task;
}

function taskNotFound(address: string): CliError {
  return new CliError(`task not found: ${address}`, { code: "task_not_found" });
}

async function listAllTasks(
  domain: TasksDomain,
  input: ListTasksInput,
): Promise<Task[]> {
  const tasks: Task[] = [];
  let cursor = input.cursor;
  do {
    const page = tasksRpcContract.listTasks.output.parse(
      await domain.listTasks(
        tasksRpcContract.listTasks.input.parse({
          ...input,
          limit: TASKS_PAGE_MAX_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      ),
    );
    tasks.push(...page.tasks);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return tasks;
}

function resolvePreset(presets: readonly Preset[], address: string): Preset {
  const normalized = address.trim().toLowerCase();
  const matches = presets.filter(
    (preset) =>
      preset.id.toLowerCase() === normalized ||
      preset.name.toLowerCase() === normalized,
  );
  if (matches.length === 0) {
    throw new CliError(`preset not found: ${address}`, {
      code: "preset_not_found",
    });
  }
  if (matches.length > 1) {
    throw new CliError(`preset name is ambiguous; use its id: ${address}`, {
      code: "preset_ambiguous",
    });
  }
  return matches[0]!;
}

async function listTaskAttachments(
  domain: TasksDomain,
  taskId: string,
  comments: readonly { id: string }[],
): Promise<Attachment[]> {
  const attachments = [
    ...tasksRpcContract.listAttachments.output.parse(
      await domain.listAttachments(
        tasksRpcContract.listAttachments.input.parse({ taskId }),
      ),
    ).attachments,
  ];
  for (const comment of comments) {
    attachments.push(
      ...tasksRpcContract.listAttachments.output.parse(
        await domain.listAttachments(
          tasksRpcContract.listAttachments.input.parse({
            commentId: comment.id,
          }),
        ),
      ).attachments,
    );
  }
  return attachments;
}

async function listPresets(domain: TasksDomain): Promise<Preset[]> {
  return tasksRpcContract.listPresets.output.parse(
    await domain.listPresets(tasksRpcContract.listPresets.input.parse(null)),
  ).presets;
}

function presetEnvironmentLabel(preset: Preset): string {
  return preset.environmentKind === "new-worktree"
    ? "worktree"
    : "project-default";
}

function presetEnvironmentKind(
  value: (typeof PRESET_ENVIRONMENTS)[number] | undefined,
  fallback: Preset["environmentKind"],
): Preset["environmentKind"] {
  if (value === undefined) return fallback;
  return value === "worktree" ? "new-worktree" : "project-default";
}

function presetServiceTier(
  value: string | undefined,
  clear: boolean | undefined,
): string | null | undefined {
  if (clear && value !== undefined) {
    throw new CliError(
      "Cannot combine --service-tier and --clear-service-tier.",
    );
  }
  return clear ? null : value;
}

async function resolveMachineId(
  domain: TasksDomain,
  address: string,
): Promise<string> {
  const machines = tasksRpcContract.listMachines.output.parse(
    await domain.listMachines(tasksRpcContract.listMachines.input.parse({})),
  ).machines;
  const normalized = address.trim().toLocaleLowerCase();
  const matches = machines.filter(
    (machine) =>
      machine.id === address.trim() ||
      machine.name.toLocaleLowerCase() === normalized,
  );
  if (matches.length === 0) {
    throw new CliError(`machine not found: ${address}`, {
      code: "machine_not_found",
    });
  }
  if (matches.length > 1) {
    throw new CliError(`machine name is ambiguous; use its id: ${address}`, {
      code: "machine_ambiguous",
    });
  }
  return matches[0]!.id;
}

function validatePresetTargetOptions(input: {
  environmentKind: Preset["environmentKind"];
  baseBranch: string | undefined;
  machine: string | undefined;
}): void {
  if (input.environmentKind === "new-worktree") return;
  if (input.baseBranch !== undefined) {
    throw new CliError("--base-branch requires --environment worktree");
  }
  if (input.machine !== undefined) {
    throw new CliError("--machine requires --environment worktree");
  }
}

async function projectLabels(
  domain: TasksDomain,
  projectId: string,
): Promise<Label[]> {
  return tasksRpcContract.listLabels.output.parse(
    await domain.listLabels(
      tasksRpcContract.listLabels.input.parse({ projectId }),
    ),
  ).labels;
}

function resolveLabel(labels: readonly Label[], address: string): Label {
  const normalizedId = address.trim().toUpperCase();
  const label = labels.find(
    (candidate) =>
      candidate.id === normalizedId ||
      candidate.name.toLowerCase() === address.trim().toLowerCase(),
  );
  if (!label) {
    throw new CliError(`label not found: ${address}`, {
      code: "label_not_found",
    });
  }
  return label;
}

function projectTable(
  projects: readonly Project[],
  folders: readonly Folder[],
) {
  const folderNames = new Map(
    folders.map((folder) => [folder.id, folder.name]),
  );
  return table(
    ["PREFIX", "NAME", "FOLDER", "BB PROJECT", "ID"],
    projects.map((project) => [
      project.prefix,
      project.name,
      project.folderId
        ? (folderNames.get(project.folderId) ?? project.folderId)
        : "-",
      project.linkedBbProjectId ?? "-",
      project.id,
    ]),
    "No projects.",
  );
}

function withdrawalLine(q: { id: string; withdrawnBy?: string; withdrawReason?: string }): string {
  return `Question ${q.id} withdrawn by ${q.withdrawnBy}: ${q.withdrawReason}`;
}

const CHECK_NOTE_OPTIONS = {
  smoke: { type: "string", description: "Optionally record what you ran and observed (20–2000 characters)." },
  "beyond-design": { type: "string", description: "Deprecated: accepted and stored, never required or shown. Use --smoke." },
} as const;

function taskAuthor(ctx: PluginCliContext): string {
  return ctx.threadId ? `agent (${ctx.threadId})` : "cli";
}

async function labelsForTaskList(
  domain: TasksDomain,
  projects: readonly Project[],
): Promise<Map<string, Label>> {
  const labels = new Map<string, Label>();
  for (const project of projects) {
    for (const label of await projectLabels(domain, project.id)) {
      labels.set(label.id, label);
    }
  }
  return labels;
}

function resolveInvokingThreadId(
  thread: string | undefined,
  ctx: PluginCliContext,
): string {
  const threadId = thread ?? process.env.BB_THREAD_ID ?? ctx.threadId;
  if (!threadId) {
    throw new CliError("missing --thread and BB_THREAD_ID is not set", {
      code: "missing_required",
    });
  }
  return threadId;
}

function commentText(comment: DisplayComment, attachments: readonly { id: string; fileName: string; sizeBytes: number }[]): string {
  return `${detail([["ID", comment.id], ["Task", comment.taskId], ["Time", comment.createdAt], ["Kind", comment.kind], ["Author", comment.authorName], ["Preset", comment.presetName ?? "-"], ["Notified", comment.notifiedCount], ["Thread", comment.threadId ?? "-"], ["Thread title", comment.threadTitle ?? "-"], ["Provider", comment.provider?.name ?? "-"]])}\n\n${comment.body}\n\n${comment.evidence ? `Evidence\n${JSON.stringify(comment.evidence, null, 2)}\n\n` : ""}Attachments\n${table(["ID", "NAME", "SIZE"], attachments.map(a => [a.id, a.fileName, bytes(a.sizeBytes)]), "(none)")}`;
}

function groupCommand(
  group: string,
  summary: string,
  subcommands: readonly (readonly [string, string])[],
) {
  const width = Math.max(...subcommands.map(([name]) => name.length));
  return cliCommand({
    summary,
    hidden: true,
    description: [
      "Subcommands:",
      ...subcommands.map(
        ([name, text]) => `  bb work-board ${group} ${name.padEnd(width)}  ${text}`,
      ),
    ].join("\n"),
    positionals: [
      {
        name: "subcommand",
        description: `One of: ${subcommands.map(([name]) => name).join(", ")}`,
        variadic: true,
      },
    ],
    options: { json: JSON_OPTION },
    run(input) {
      const [subcommand] = input.positionals.subcommand;
      if (subcommand === undefined) return { exitCode: 1, stdout: input.help };
      throw new CliError(`unknown command: ${group} ${subcommand}`, {
        code: "unknown_command",
        hint: `run bb work-board ${group} --help for its subcommands`,
      });
    },
  });
}

const LOCK_NAME_POSITIONAL = {
  name: "name",
  description: "Lock name such as dev (a-z, 0-9, _ and -)",
  required: true,
} as const;

function lockHolder(lock: Lock): string {
  return lock.holderThreadId
    ? `${lock.holderTitle ? `${lock.holderTitle} ` : ""}(${lock.holderThreadId})`
    : "person";
}

function lockFields(lock: Lock) {
  return detail([
    ["Lock", lock.name],
    ["Holder", lockHolder(lock)],
    ["Task", lock.taskKey ?? "-"],
    ["Reason", lock.reason],
    ["Since", lock.acquiredAt],
    ["Expires", lock.expiresAt ?? "never"],
    ["State", lock.stale ? `STALE (${lock.stale})` : "held"],
  ]);
}

// Held/not-holder is a normal, scriptable outcome: --json prints it on stdout.
function lockOutcome(
  result: { ok: true; lock: Lock | null } | { ok: false; error: { code: string; message: string }; lock: Lock | null },
  json: boolean | undefined,
  text: string,
): PluginCliResult | string {
  if (result.ok) return json ? JSON.stringify(result) : text;
  if (json) return { exitCode: 1, stdout: JSON.stringify(result) };
  throw new CliError(result.error.message, { code: `lock_${result.error.code}` });
}

function lockCommands(domain: TasksDomain) {
  const common = { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION };
  return {
    lock: groupCommand("lock", "Visible per-project resource locks, e.g. the dev contour", [
      ["acquire <name>", "Take a lock (fails if held; no queueing)"],
      ["release <name>", "Release a lock you hold (--force to override)"],
      ["list", "List held locks"],
      ["show <name>", "Show a lock with its history"],
    ]),
    "lock acquire": cliCommand({
      summary: "Acquire a resource lock; exits non-zero when someone holds it",
      positionals: [LOCK_NAME_POSITIONAL],
      options: {
        ...common,
        reason: { type: "string", required: true, description: "Why you need it (1-200 chars)" },
        task: { type: "string", placeholder: "key", description: "Related task key such as EXA-12" },
        ttl: { type: "integer", min: 1, max: 1440, description: "Minutes until the lock counts as stale" },
        takeover: { type: "boolean", description: "Take over a stale lock (expired or dead holder thread)" },
      },
      run(input, ctx) {
        return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          const result = tasksRpcContract.acquireLock.output.parse(
            await domain.acquireLock(
              tasksRpcContract.acquireLock.input.parse({
                projectId: project.id,
                name: input.positionals.name,
                reason: input.options.reason,
                threadId: ctx.threadId ?? null,
                taskKey: input.options.task,
                ttlMinutes: input.options.ttl,
                takeover: input.options.takeover ?? false,
              }),
            ),
          );
          return lockOutcome(result, input.options.json, result.ok && result.lock ? lockFields(result.lock) : "");
        });
      },
    }),
    "lock release": cliCommand({
      summary: "Release a lock; only the holder may, unless --force with a reason",
      positionals: [LOCK_NAME_POSITIONAL],
      options: {
        ...common,
        force: { type: "boolean", description: "Release a lock held by someone else" },
        reason: { type: "string", description: "Why (required with --force; recorded in history)" },
      },
      run(input, ctx) {
        return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          const name = input.positionals.name;
          const result = tasksRpcContract.releaseLock.output.parse(
            await domain.releaseLock(
              tasksRpcContract.releaseLock.input.parse({
                projectId: project.id,
                name,
                threadId: ctx.threadId ?? null,
                force: input.options.force ?? false,
                reason: input.options.reason,
              }),
            ),
          );
          return lockOutcome(result, input.options.json, `Released ${name}`);
        });
      },
    }),
    "lock list": cliCommand({
      summary: "List held locks of a project",
      options: common,
      run(input, ctx) {
        return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          const { locks } = tasksRpcContract.listLocks.output.parse(
            await domain.listLocks({ projectId: project.id }),
          );
          return input.options.json
            ? JSON.stringify({ locks })
            : table(
                ["LOCK", "HOLDER", "TASK", "SINCE", "EXPIRES", "STATE", "REASON"],
                locks.map((lock) => [
                  lock.name,
                  lockHolder(lock),
                  lock.taskKey ?? "-",
                  lock.acquiredAt,
                  lock.expiresAt ?? "never",
                  lock.stale ? `STALE (${lock.stale})` : "held",
                  lock.reason,
                ]),
                "No locks held.",
              );
        });
      },
    }),
    "lock show": cliCommand({
      summary: "Show a lock and its recent history",
      positionals: [LOCK_NAME_POSITIONAL],
      options: common,
      run(input, ctx) {
        return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          const name = input.positionals.name;
          const { locks } = await domain.listLocks({ projectId: project.id });
          const lock = locks.find((candidate) => candidate.name === name) ?? null;
          const { events } = tasksRpcContract.lockHistory.output.parse(
            await domain.lockHistory(
              tasksRpcContract.lockHistory.input.parse({ projectId: project.id, name }),
            ),
          );
          if (input.options.json) return JSON.stringify({ lock, events });
          return [
            lock ? lockFields(lock) : `Lock ${name} is free`,
            "",
            table(
              ["AT", "EVENT", "BY", "TASK", "REASON"],
              events.map((event) => [
                event.at,
                event.forced ? `${event.kind} (forced)` : event.kind,
                event.threadId ?? "person",
                event.taskKey ?? "-",
                event.reason,
              ]),
              "No history.",
            ),
          ].join("\n");
        });
      },
    }),
  };
}

/** The one-line report of a plan-review wake that was not delivered; empty when it was sent or none was owed. */
function planWakeLine(wake: { event: "paused" | "resumed"; delivered: string; failed: string[]; hint: string | null } | undefined): string[] {
  if (!wake || wake.delivered === "sent") return [];
  const what = wake.event === "paused" ? "the plan review is paused on this decision" : "the owner's decision is settled";
  return [`The question is saved, but ${wake.failed.join(", ")} could not be told that ${what}; tell them yourself.${wake.hint ? ` ${wake.hint}` : ""}`];
}

const REMOVED_CREATE_OPTIONS = new Set(["at", "gate", "preset", "agent", "reasoning", "permission", "brief-file"].map((name) => `--start-${name}`));

/** The removed scheduling forms (`schedule …`, `create --start-…`) answer with their refusal whatever follows, not with an unknown option. */
function asksForSchedule(argv: readonly string[]): boolean {
  const end = argv.indexOf("--"), words = end === -1 ? argv : argv.slice(0, end);
  return words[0] === "schedule" || (words[0] === "help" && words[1] === "schedule") || (words[0] === "create" && words.some((word) => REMOVED_CREATE_OPTIONS.has(word.split("=", 1)[0]!)));
}

export function registerTasksCli(
  bb: BbPluginApi,
  store: TasksApiStore,
  status: PluginStatus,
): void {
  const structured = createStructuredStore(bb, store);
  const domain = registerHandlers(bb, store, structured);
  const summaries = createSummaries(bb.storage.database(), store.tasks, domain);
  // A session that took its card by message is never attached by title; its first report or state note attaches it.
  const attachCardSession = async (taskId: string, threadId: string): Promise<{ attached: boolean; warnings: string[] }> => {
    try {
      const role = await cardRole(bb, store, taskId, threadId);
      if (!role.parentThreadId || role.attached || role.helper) return { attached: false, warnings: [] };
      await delegationHandlers(bb, store).taskThreadsAttach({ taskId, threadId });
      return { attached: true, warnings: [] };
    } catch (error) {
      return { attached: false, warnings: [`Could not attach ${threadId} to the card: ${errorMessage(error)}; run bb work-board attach KEY`] };
    }
  };
  // Told, never assigned: a session attached without a role, on a card with no current lead, learns how to take it.
  const leadRoleHint = (task: { id: string; key: string; projectId: string; status: string }, threadId: string): string | undefined => {
    const links = store.tasks.listTaskThreads(task.id);
    const own = links.find((link) => link.threadId === threadId);
    if (!own || own.role || links.some((link) => link.role === "lead" && !link.historicalLead)) return undefined;
    const project = store.tasks.getProject(task.projectId);
    if (!project || isClosedStatus(project, task.status) || !isActiveRole(sessionRoleCatalog(bb.storage.database(), task.projectId), "lead")) return undefined;
    return `${task.key} has no lead and this session has no role. To take the lead role, call work_board_set_card_session_role {"key":"${task.key}","role":"lead"} without threadId. If that tool is not available, the owner can set the role in the card's role picker.`;
  };
  const templateReadCommands = Object.fromEntries(
    (["list", "show", "delete"] as const).map((action) => [
      `template ${action}`,
      cliCommand({
        summary: `${action} project description templates`,
        options: {
          project: REQUIRED_PROJECT_OPTION,
          name: {
            type: "string",
            required: action !== "list",
            description: "Template name",
          },
          json: JSON_OPTION,
        },
        run(input, ctx) {
          return guard(async () => {
            const project = await requiredProject(
              domain,
              ctx,
              input.options.project,
            );
            const { templates } = await domain.listTemplates({
              projectId: project.id,
            });
            if (action === "list")
              return input.options.json
                ? JSON.stringify({ templates })
                : table(
                    ["ID", "NAME", "LABEL"],
                    templates.map((template) => [
                      template.id,
                      template.name,
                      template.labelId ?? "-",
                    ]),
                    "(none)",
                  );
            const template = templates.find(
              (item) =>
                item.name.toLowerCase() === input.options.name?.toLowerCase(),
            );
            if (!template) throw new CliError("Template not found");
            if (action === "show")
              return input.options.json
                ? JSON.stringify({ template })
                : template.body;
            const result = await domain.deleteTemplate({
              templateId: template.id,
            });
            return input.options.json
              ? JSON.stringify(result)
              : `Deleted template ${template.name}`;
          });
        },
      }),
    ]),
  );
  const cli = defineCli({
      name: "work-board",
      summary:
        "Create and manage task-tracker projects, tasks, labels, and comments",
      description:
        "Tasks are addressed by key (ABC-12) or ULID. --project takes a tracker project prefix or id, never a bb project id (proj_...).",
      commands: {
        preflight: cliCommand({
          summary: "Read stored role, planning and waits before work; --with-dependencies adds every dependency link. Advisory only.",
          positionals: [KEY_POSITIONAL],
          options: {
            "with-dependencies": { type: "boolean", description: "Start check in one call: the full dependency list result and the summary computed from it" },
            json: JSON_OPTION,
          },
          run: (input, ctx) => guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            if (input.options["with-dependencies"]) {
              const context = await summaries.context(task.id, ctx.threadId);
              return input.options.json ? JSON.stringify(context) : contextText(context);
            }
            const result = await summaries.preflight(task.id, ctx.threadId);
            return input.options.json ? JSON.stringify(result) : preflightText(result);
          }),
        }),
        attention: cliCommand({
          summary: "Scan a page for owner waits, stale status, unmet dependencies or unknown evidence",
          options: {
            project: REQUIRED_PROJECT_OPTION,
            limit: { type: "integer", min: 1, max: 100, default: 50, description: "Cards scanned before filtering" },
            cursor: { type: "string", description: "Continue from nextCursor, even after an empty page" },
            json: JSON_OPTION,
          },
          run: (input, ctx) => guard(async () => {
            const project = await requiredProject(domain, ctx, input.options.project);
            const { limit, cursor } = input.options;
            const result = await summaries.attention(project.id, limit, cursor);
            return input.options.json ? JSON.stringify(result) : attentionText(result, project.prefix, limit);
          }),
        }),
        pause: cliCommand({
          summary: "Pause an unfinished task while waiting",
          description: "A turn on a thread linked to the card also ends the pause. With --until-merged or --until-done the card holds no slot while it waits and comes back by itself when that happens; --for is then the longest wait.",
          positionals: [KEY_POSITIONAL],
          options: {
            reason: { type: "string", required: true, description: "What the card is waiting for" }, for: { type: "string", required: true, description: "Duration, e.g. 30m, 2h or 3d (at least 1 minute)" },
            "until-merged": { type: "string", description: "Wait for this PR (URL) to be merged; its repository must be in the Git/PR sync settings" },
            "until-done": { type: "string", description: "Wait for this card to be Done" },
            json: JSON_OPTION,
          },
          run(input, ctx) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const match = /^(\d+)(m|h|d)$/.exec(input.options.for);
            if (!match) throw new CliError("Duration must use minutes, hours or days, e.g. 30m, 2h or 3d");
            const durationMs = Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as "m" | "h" | "d"];
            const caller = ctx.threadId ?? process.env.BB_THREAD_ID;
            const untilMerged = input.options["until-merged"], untilDone = input.options["until-done"];
            if (untilMerged !== undefined && untilDone !== undefined) throw new CliError("Use --until-merged or --until-done, not both");
            const event = untilMerged !== undefined ? { untilMerged } : untilDone !== undefined ? { untilDone: (await resolveTask(domain, untilDone)).id } : {};
            const result = await domain.pauseTask({ taskId: task.id, reason: input.options.reason, durationMs, actor: caller ?? "owner", ...event }, ctx.threadId);
            // A plain read of the stored links (reconcile: false), the set a turn on a linked thread ends the pause for; a failed read never fails the pause.
            let ends: { threadId: string; title: string; caller: boolean }[] | null = null;
            try {
              const { taskThreads } = tasksRpcContract.listTaskThreads.output.parse(await domain.listTaskThreads(tasksRpcContract.listTaskThreads.input.parse({ taskId: task.id, reconcile: false })));
              const linked = taskThreads.map(link => ({ threadId: link.threadId, title: link.title, caller: link.threadId === caller }));
              ends = [...linked.filter(link => link.caller), ...linked.filter(link => !link.caller)];
            } catch { /* shortcut: the hint is dropped, the pause stands */ }
            if (input.options.json) return JSON.stringify(ends ? { ...result, endsOnTurnOf: ends } : result);
            const named = (ends ?? []).map(link => `${link.threadId}${link.caller ? " (you)" : ""}${link.title ? ` "${link.title}"` : ""}`);
            const waits = untilMerged !== undefined || untilDone !== undefined;
            return `Paused ${task.key} until ${result.until}${waits ? " at the latest; it holds no slot and returns by itself when the awaited event happens" : ""}${named.length ? `. It also ends when a linked thread starts a turn: ${named.join(", ")}.` : ends ? "" : " (could not list linked threads)"}`;
          }); },
        }),
        resume: cliCommand({
          summary: "Resume a paused task", positionals: [KEY_POSITIONAL], options: { json: JSON_OPTION },
          run(input, ctx) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = await domain.resumeTask({ taskId: task.id, actor: ctx.threadId ?? process.env.BB_THREAD_ID ?? "owner" });
            if (input.options.json) return JSON.stringify(result);
            const done = result.pending ? `Resume of ${task.key} is pending: ${result.diagnostic}` : result.ended ? `Resumed ${task.key}` : null;
            return [done, result.waiting?.message].filter(Boolean).join("\n") || `${task.key} is not paused`;
          }); },
        }),
        "pause log": cliCommand({
          summary: "Show pause history", positionals: [{ name: "key-or-id", description: "Optional task key" }],
          options: { project: PROJECT_OPTION, since: { type: "string", description: "ISO timestamp" }, cursor: { type: "integer", min: 1, max: Number.MAX_SAFE_INTEGER, description: "Next page cursor" }, limit: { type: "integer", min: 1, max: 200, description: "Page size" }, json: JSON_OPTION },
          run(input, ctx) { return guard(async () => {
            const task = input.positionals["key-or-id"] ? await resolveTask(domain, input.positionals["key-or-id"]) : undefined;
            const project = input.options.project ? await requiredProject(domain, ctx, input.options.project) : undefined;
            const result = await domain.listPauseLog(tasksRpcContract.listPauseLog.input.parse({ taskId: task?.id, projectId: project?.id, since: input.options.since, cursor: input.options.cursor, limit: input.options.limit }));
            if (input.options.json) return JSON.stringify(result);
            const lines = result.entries.map(row => `${row.at}  ${row.task_key ?? "-"}  ${row.event}  ${row.signal ?? "-"}  ${row.end_reason ?? row.detail ?? "-"}`);
            if (result.nextCursor) lines.push(`More: --cursor ${result.nextCursor}`);
            return lines.join("\n") || "No pause history.";
          }); },
        }),
        ...startCliCommands({
          domain, guard, task: (address) => resolveTask(domain, address), fail: (message) => new CliError(message),
          readText: async (ctx, file) => (await readTextOption(bb, ctx, undefined, undefined, file)) ?? "",
        }),
        ...operatorCloseCliCommands({ bb, group: groupCommand, guard }),
        ...queueCliCommands({ domain, group: groupCommand, guard, task: (address) => resolveTask(domain, address), project: (address) => resolveProject(domain, address), fail: (message) => new CliError(message) }),
        storage: groupCommand("storage", "Inspect and maintain plugin-owned storage", [["status", "Show disk usage and unreachable files"], ["clean", "Remove orphan files older than 24h and unreachable cache rows"], ["optimize", "Also share identical blobs and compact SQLite (may take time)"]]),
        ...Object.fromEntries((["status", "clean", "optimize"] as const).map(action => [`storage ${action}`, cliCommand({
          summary: `${action} storage across all projects; preserve accessible task history`,
          options: { json: JSON_OPTION },
          run(input) { return guard(async () => {
            const result = action === "status" ? await domain.getStorageStatus(null) : await domain.maintainStorage({ optimize: action === "optimize" });
            if (input.options.json) return JSON.stringify(result);
            const status = "after" in result ? result.after : result;
            return [
              `Database: ${status.databaseBytes} B; WAL: ${status.walBytes} B; reclaimable pages: ${status.freeDatabaseBytes} B`,
              `Blobs: ${status.blobLogicalBytes} B logical, ${status.blobPhysicalBytes} B allocated; ${status.blobFiles} files`,
              `Orphans older than 24h: ${status.orphanFiles} (${status.orphanBytes} B); missing attachments: ${status.missingAttachments}`,
              ...("removedFiles" in result ? [`Removed ${result.removedFiles} files / ${result.removedRows} cache rows; shared ${result.deduplicatedFiles} duplicate files; warnings: ${result.warnings}`] : []),
            ].join("\n");
          }); },
        })])),
        dependency: groupCommand("dependency", "Manage task blockers (warnings only; predecessors must be Done) and related links", [["add KEY --blocked-by KEY", "Add a predecessor"], ["add KEY --relates-to KEY", "Link a related task (no blocking)"], ["remove KEY --blocked-by KEY", "Remove a predecessor"], ["remove KEY --relates-to KEY", "Remove a related link"], ["list KEY", "Show blockers, dependents and related tasks"]]),
        ...Object.fromEntries((["add", "remove", "list"] as const).map(action => [`dependency ${action}`, cliCommand({
          summary: `${action} task dependencies; only Done satisfies a predecessor`,
          positionals: [KEY_POSITIONAL],
          options: { json: JSON_OPTION, ...(action === "list" ? {} : {
            "blocked-by": { type: "string" as const, description: "Predecessor task key or ID (same project)" },
            "relates-to": { type: "string" as const, description: "Related task key or ID (same project); never blocks" },
          }) },
          run(input, ctx) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            if (action !== "list" && (input.options["blocked-by"] === undefined) === (input.options["relates-to"] === undefined))
              throw new Error("Pass exactly one of --blocked-by or --relates-to");
            if (action !== "list" && input.options["relates-to"] !== undefined) {
              const other = await resolveTask(domain, String(input.options["relates-to"]));
              const args = { taskId: task.id, relatedTaskId: other.id, authorName: taskAuthor(ctx) };
              const result = action === "add"
                ? await domain.addTaskRelation(tasksRpcContract.addTaskRelation.input.parse(args))
                : await domain.removeTaskRelation(tasksRpcContract.removeTaskRelation.input.parse(args));
              return input.options.json ? JSON.stringify(result) : `${task.key}: ${action === "add" ? "related to" : "no longer related to"} ${other.key}${result.changed ? "" : " (unchanged)"}`;
            }
            if (action !== "list") {
              const blocker = await resolveTask(domain, String(input.options["blocked-by"]));
              const args = { taskId: task.id, blockingTaskId: blocker.id, authorName: taskAuthor(ctx) };
              const result = action === "add"
                ? await domain.addTaskDependency(tasksRpcContract.addTaskDependency.input.parse(args))
                : await domain.removeTaskDependency(tasksRpcContract.removeTaskDependency.input.parse(args));
              return input.options.json ? JSON.stringify(result) : `${task.key}: ${action === "add" ? "blocked by" : "removed dependency on"} ${blocker.key}${result.changed ? "" : " (unchanged)"}`;
            }
            const result = await domain.listTaskDependencies({ taskId: task.id });
            // Predecessors live in the task's own project, so its done status says which ones are satisfied.
            const doneOf = resolveRoles((await listProjects(domain)).find(project => project.id === task.projectId) ?? {}).done;
            return input.options.json ? JSON.stringify(result) : [
              `Blocked by: ${result.blockedBy.map(t => `${t.key} (${t.status}${t.status === doneOf ? "; satisfied" : "; waiting for Done"})`).join(", ") || "none"}`,
              `Blocks: ${result.blocks.map(t => `${t.key} (${t.status})`).join(", ") || "none"}`,
              `Related: ${result.related.map(t => `${t.key} (${t.status})`).join(", ") || "none"}`,
            ].join("\n");
          }); },
        })])),
        seq: groupCommand("seq", "Manage project sequences", [["create", "Create a sequence"], ["list", "List sequences"], ["show", "Show sequence and claims"], ["set-next", "Resync next value"], ["delete", "Delete a sequence"]]),
        ...Object.fromEntries((["create", "list", "show", "set-next", "delete"] as const).map(action => [`seq ${action}`, cliCommand({
          summary: `${action} a project sequence`,
          positionals: action === "list" ? [] : [{ name: "name", description: "Sequence name", required: true }],
          options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION, ...(action === "create" || action === "set-next" ? { next: { type: "string" as const, required: true as const, description: "Next integer" } } : {}), ...(action === "create" ? { format: { type: "string" as const, description: "Format containing {n}" } } : {}), ...(action === "set-next" ? { force: { type: "boolean" as const, description: "Allow a next value at or below claimed values" } } : {}) },
          run(input, ctx) { return guard(async () => {
            const project = await requiredProject(domain, ctx, input.options.project);
            const name = input.positionals.name;
            if (action === "list") { const result = await domain.listSequences({ projectId: project.id }); return input.options.json ? JSON.stringify(result) : result.sequences.map(s => `${s.name}  ${s.next}  ${s.format}`).join("\n") || "No sequences."; }
            const key = { projectId: project.id, name };
            if (action === "show") { const result = await domain.showSequence(tasksRpcContract.showSequence.input.parse(key)); return input.options.json ? JSON.stringify(result) : [`${result.sequence.name} next=${result.sequence.next} format=${result.sequence.format}`, ...result.claims.map(c => `${c.rendered}  ${c.taskKey}  ${c.state}${c.prUrl ? `  ${c.prUrl}` : ""}`)].join("\n"); }
            if (action === "delete") { const result = await domain.deleteSequence(tasksRpcContract.deleteSequence.input.parse(key)); return input.options.json ? JSON.stringify(result) : `Deleted sequence ${name}`; }
            const raw = input.options.next; if (!raw || !/^\d+$/.test(String(raw))) throw new CliError("next must be a non-negative integer");
            const next = Number(raw);
            const result = action === "create" ? await domain.createSequence(tasksRpcContract.createSequence.input.parse({ ...key, next, format: input.options.format })) : await domain.setSequenceNext(tasksRpcContract.setSequenceNext.input.parse({ ...key, next, force: input.options.force ?? false }));
            return input.options.json ? JSON.stringify(result) : `${name} next=${result.sequence.next}`;
          }); },
        })])),
        claim: cliCommand({ summary: "Claim a sequence value for a task", positionals: [{ name: "name", description: "Sequence name", required: true }], options: { project: REQUIRED_PROJECT_OPTION, task: { type: "string", required: true, description: "Task key" }, pr: { type: "string", description: "PR URL" }, another: { type: "boolean", description: "Take an additional value" }, json: JSON_OPTION }, run(input, ctx) { return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project); const task = await resolveTask(domain, input.options.task);
          const result = await domain.claimSequence(tasksRpcContract.claimSequence.input.parse({ projectId: project.id, name: input.positionals.name, taskId: task.id, prUrl: input.options.pr ?? null, threadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null, another: input.options.another ?? false }));
          return input.options.json ? JSON.stringify(result) : result.claim.rendered;
        }); } }),
        "claim release": cliCommand({ summary: "Release a claimed value", positionals: [{ name: "name", description: "Sequence name", required: true }, { name: "value", description: "Integer value", required: true }], options: { project: REQUIRED_PROJECT_OPTION, reason: { type: "string", required: true, description: "Release reason" }, json: JSON_OPTION }, run(input, ctx) { return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project); if (!/^\d+$/.test(input.positionals.value)) throw new CliError("value must be a non-negative integer");
          const result = await domain.releaseClaim(tasksRpcContract.releaseClaim.input.parse({ projectId: project.id, name: input.positionals.name, value: Number(input.positionals.value), reason: input.options.reason }));
          return input.options.json ? JSON.stringify(result) : `Released ${result.claim.rendered}`;
        }); } }),
        sync: cliCommand({
          summary: "Show how to refresh a card or sync a project as its manager",
          options: { project: { ...REQUIRED_PROJECT_OPTION, required: false }, json: JSON_OPTION },
          run() { return guard(async () => { throw new CliError("Use bb work-board pr refresh KEY for a card. Managers use the work_board_sync_project tool for a whole tracker."); }); },
        }),
        config: groupCommand("config", "Read or change one project setting at a time", [
          ["get", "Show one project setting, or all of them"],
          ["set", "Change one project setting"],
        ]),
        "config get": cliCommand({
          summary: "Show one project setting, or all of them without a key",
          positionals: [{ name: "key", description: "Setting key, e.g. autoArchiveAfterDays or git.requiredChecks" }],
          options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION },
          run(input, ctx) {
            return guard(async () => {
              const project = await requiredProject(domain, ctx, input.options.project);
              const result = await domain["config.get"]({ projectId: project.id, key: input.positionals.key });
              if (input.options.json) return JSON.stringify(result);
              return Object.entries(result.values).map(([key, value]) => `${key}=${key === "maxPlanIterations" && value === null ? "none" : typeof value === "string" ? value : JSON.stringify(value)}`).join("\n");
            });
          },
        }),
        "config set": cliCommand({
          summary: "Change one project setting; lists take JSON or a comma-separated value",
          description: [
            "A value that starts with `--` is read as an option. For `scheduledStartArgs` put it after `--` and everything there is the value:",
            "  bb work-board config set scheduledStartArgs --project EXA -- --card {key} --role impl",
            "`scheduledStartArgs` holds the Spawn Gate builder arguments of Start now, the queue reminder and automatic dispatch; `{key}` is the card key.",
            "Any key also takes the value as one JSON string: `config set scheduledStartArgs '\"--card {key} --role impl\"' --project EXA`.",
            "Settings other agents cannot change (activeCardLimit, activeCardLimitAuto, activeCardLimitMin, activeCardLimitMax, planning, maxPlanIterations, planExemptionPolicy, manager, oracleMode, oracleThread, oracleSessionType, oracleCardProject, oracleTier, oracleReasoning, uiOracleEnabled, uiOracleMode, uiOracleThread, uiOracleSessionType, uiOracleCardProject, uiOracleTier, uiOracleReasoning, statusRequiresApprovedPlan.<status-id>), and turning triage off take the project manager's --authorization from work_board_authorize_project_setting.",
            "An authorization is bound to the value the setting had when it was prepared: a change made meanwhile refuses the write. An authorization passed for a direction every agent already has (triage on) is checked and used up like any other. activeCardLimit also takes --expected-revision. oracleProject follows oracleThread and uiOracleProject follows uiOracleThread; both are read-only.",
            "`reportTypes.<kind>` sets the recipients of one report type: lead, manager, both, none, or `up` (the card's active lead reports to the manager, any other sender to the lead). `null` removes the type:",
            "  For a new custom type, first set reportWhen.<kind>, then set reportTypes.<kind> to activate it.",
            "  bb work-board config set reportTypes.ready up --project EXA",
            "`reportIcon.<kind>` and `reportColor.<kind>` set card appearance; icon accepts hidden, and null restores each default.",
          ].join("\n"),
          positionals: [
            { name: "key", description: "Setting key; `config get` lists them", required: true },
            { name: "value", description: "New value: JSON, or plain text" },
          ],
          passthrough: true,
          options: {
            project: REQUIRED_PROJECT_OPTION,
            "expected-revision": { type: "integer", min: 0, max: 2147483647, placeholder: "n", description: "sessionRoles or activeCardLimit: the revision (sessionRolesRevision, activeCardLimitRevision) the value was read at" },
            authorization: { ...AUTHORIZATION_OPTION, description: "The manager's one-use authorization: work_board_authorize_project_setting for a manager setting, work_board_authorize_session_role_change for sessionRoles, work_board_authorize_dod for dodEnabled" },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const project = await requiredProject(domain, ctx, input.options.project);
              const afterDashes = input.passthrough.length > 0;
              if (afterDashes && (input.positionals.key !== "scheduledStartArgs" || input.positionals.value !== undefined)) throw new CliError("text after `--` is the value of scheduledStartArgs only; give other values as the value argument");
              if (!afterDashes && input.positionals.value === undefined) throw new CliError("missing the value: give it as an argument, or after `--` for scheduledStartArgs");
              // Quoting that `splitArgs` reads back exactly keeps an argument with spaces whole.
              const raw = afterDashes ? joinArgs(input.passthrough) : input.positionals.value!;
              let value: unknown = raw;
              if (!afterDashes) {
                try { value = JSON.parse(raw); } catch { /* plain text stays a string */ }
              }
              const result = await domain["config.set"]({ projectId: project.id, key: input.positionals.key, value, ...(input.options["expected-revision"] !== undefined ? { expected: input.options["expected-revision"] } : {}), ...(input.options.authorization !== undefined ? { authorization: input.options.authorization } : {}) });
              return input.options.json ? JSON.stringify(result) : `${result.key}=${typeof result.value === "string" ? result.value : JSON.stringify(result.value)}`;
            });
          },
        }),
        "git-config": cliCommand({ summary: "Show or replace project Git/PR configuration from JSON", options: { project: REQUIRED_PROJECT_OPTION, file: { type: "string", description: "JSON configuration file on the invoking machine" }, machine: MACHINE_OPTION, json: JSON_OPTION }, run(input, ctx) { return guard(async () => { const project = await requiredProject(domain, ctx, input.options.project); if (input.options.file) { const hostId = await resolveClientHostId(bb, domain, input.options.machine, ctx); const text = await readTextOption(bb, ctx, hostId, undefined, input.options.file); return JSON.stringify(await domain.setGitSyncConfig(tasksRpcContract.setGitSyncConfig.input.parse({ projectId: project.id, config: JSON.parse(text ?? "") }))); } return JSON.stringify(await domain.getGitSyncConfig({ projectId: project.id })); }); } }),
        pr: groupCommand("pr", "Manage persistent task-to-PR links and wait for PR CI", [["link", "Link/confirm a PR"], ["list", "Show PR, CI and merge state"], ["refresh", "Refresh linked PR snapshots on a card"], ["unlink", "Exclude a PR from rediscovery"], ["wait --url URL", "Block until the PR head's required checks settle (exit 0 green, 1 red, 2 cancelled/superseded, 3 no verdict)"]]),
        commit: groupCommand("commit", "Wait for the build of a commit pushed without a PR", [["watch KEY --sha SHA", "Tell the card's lead once the commit's build finishes"], ["show KEY", "Show the watched commit and its build"], ["clear KEY", "Stop waiting"]]),
        "commit watch": cliCommand({
          summary: "Watch a pushed commit: the card's lead gets one message per build result, or when it does not start or finish in time",
          description: "After registering, end your turn: Work Board sends the message and a paused card stays paused. The same SHA and repository change nothing; another one replaces the watch.",
          positionals: [{ name: "key", description: "Task key or ID", required: true }],
          options: {
            sha: { type: "string", required: true, description: "Full 40-character commit SHA" },
            repo: { type: "string", description: "owner/repo, needed when the project tracks several repositories" },
            json: JSON_OPTION,
          },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals.key);
            const { watch } = await domain.watchCommit({ taskId: task.id, sha: input.options.sha, ...(input.options.repo ? { repository: input.options.repo } : {}) });
            return input.options.json ? JSON.stringify(watch) : `${commitWatchText(watch)}\n${watch.stopped ? `Not watched any more; \`bb work-board commit clear ${task.key}\` and register again to restart.` : "End your turn; the card's lead is messaged when the build finishes."}`;
          }); },
        }),
        "commit show": cliCommand({
          summary: "Show the watched commit, its build and the messages about it",
          positionals: [{ name: "key", description: "Task key or ID", required: true }],
          options: { json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals.key);
            const { watch } = await domain.getCommitWatch({ taskId: task.id });
            if (input.options.json) return JSON.stringify(watch);
            if (!watch) return "No watched commit.";
            return [commitWatchText(watch), ...watch.notices.map((notice) => `${notice.createdAt} · ${notice.state}${notice.threadId ? ` · @thread:${notice.threadId}` : ""}${notice.error ? ` · ${notice.error}` : ""}\n${notice.text}`)].join("\n");
          }); },
        }),
        "commit clear": cliCommand({
          summary: "Stop waiting for the card's commit and drop its undelivered messages",
          positionals: [{ name: "key", description: "Task key or ID", required: true }],
          options: { json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals.key);
            const result = await domain.clearCommitWatch({ taskId: task.id });
            return input.options.json ? JSON.stringify(result) : result.cleared ? `Stopped waiting for the commit of ${task.key}.` : "No watched commit.";
          }); },
        }),
        "pr refresh": cliCommand({
          summary: "Refresh each eligible PR already linked to a card",
          positionals: [{ name: "key", description: "Task key or ID", required: true }],
          options: { json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals.key);
            const result = await domain.refreshCardPrs({ taskId: task.id });
            return input.options.json ? JSON.stringify(result) : result.links.map((link) =>
              link.status === "refreshed" ? `${link.url}  ${link.state}  ${link.observedAt}` : `${link.url}  ${link.status}  ${link.reason}`,
            ).join("\n") || "No linked PRs.";
          }); },
        }),
        "pr wait": cliCommand({
          summary: "Block until every required check of a PR head settles; exit 0 green, 1 red, 2 cancelled or superseded, 3 no verdict",
          options: {
            url: { type: "string", required: true, description: "Full GitHub PR URL, e.g. https://github.com/owner/repo/pull/123" },
            head: { type: "string", description: "Full 40-character head SHA to judge (default: the PR head when the wait starts)" },
            timeout: { type: "duration", defaultUnit: "m", default: 45 * 60_000, min: 60_000, max: 60 * 60_000, description: "How long to wait, 1 to 60 min (default 45 min)" },
            "ignore-context": { type: "string", repeatable: true, description: "Required check posted after CI by a gate; reported, never waited for. Adds to the project's Git setting; repeatable" },
            json: JSON_OPTION,
          },
          run(input, ctx) { return guard(async () => {
            const match = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(input.options.url.trim());
            if (!match) throw new CliError(`"${input.options.url}" is not a GitHub pull request URL`);
            const head = input.options.head?.toLowerCase();
            if (head !== undefined && !/^[0-9a-f]{40}$/.test(head))
              throw new PluginCliError(`--head needs the full 40-character SHA, got "${input.options.head}"`, { code: "sha_not_full", hint: 'Pass --head "$(git rev-parse HEAD)".' });
            const signal = ctx.signal ?? new AbortController().signal;
            let token: { at: number; value: Promise<string | undefined> } | undefined;
            const meter = createRunMeter();
            const client = createGithubClient({ signal, observe: meter.observe, token: () => {
              if (!token || Date.now() - token.at > 60_000) token = { at: Date.now(), value: githubToken(signal) };
              return token.value;
            } });
            const ignored = new Set<string>(input.options["ignore-context"] ?? []);
            const linked: string[] = [], owners: string[] = [];
            const required: { linked: boolean; names: string[] }[] = [];
            for (const project of await listProjects(domain)) {
              const config = gitSyncConfigSchema.parse((await domain.getGitSyncConfig({ projectId: project.id })).config);
              const isLinked = Boolean(ctx.projectId) && project.linkedBbProjectId === ctx.projectId;
              if (config.repositories.some((repository) => repository.toLowerCase() === match[1]!.toLowerCase())) {
                owners.push(project.id);
                if (config.enabled) required.push({ linked: isLinked, names: [...config.requiredChecks].sort() });
              }
              if (isLinked) linked.push(project.id);
            }
            // The default branch's configured checks: those of the caller's tracker, else of all. Trackers that disagree give none.
            const own = required.filter((entry) => entry.linked);
            const candidates = own.length ? own : required;
            const configured = new Set(candidates.map((entry) => JSON.stringify(entry.names))).size === 1 ? candidates[0]!.names : [];
            // Request accounting for the manager: the tracker project of this session, else the one project owning the repository.
            const log = createPrWaitLog((message) => bb.log.info(message), linked.length === 1 ? { project: linked[0]!, projectSource: "context", thread: ctx.threadId ?? null, bbProject: ctx.projectId ?? null }
              : owners.length === 1 ? { project: owners[0]!, projectSource: "repository", thread: ctx.threadId ?? null, bbProject: ctx.projectId ?? null }
              : { project: null, projectSource: "undetermined", thread: ctx.threadId ?? null, bbProject: ctx.projectId ?? null }, meter);
            log.start();
            let outcome = "error";
            let result: Awaited<ReturnType<typeof waitForPrCi>>;
            try {
              result = await waitForPrCi(client, { repository: match[1]!, number: Number(match[2]), head, timeoutMs: input.options.timeout, configured, ignored: [...ignored], onPoll: log.poll, scope: log.scope }, signal);
              outcome = result.verdict;
            } catch (error) {
              if (signal.aborted) outcome = "aborted";
              throw error;
            } finally {
              log.end(outcome);
            }
            const from = head ? "--head" : "the PR head";
            return {
              exitCode: result.exitCode,
              stdout: input.options.json
                ? JSON.stringify({ url: result.url || input.options.url, repository: match[1], number: Number(match[2]), sha: result.sha, shaFrom: from, verdict: result.verdict, exitCode: result.exitCode, message: result.message, failed: result.failed ?? [], ignored: [...ignored], waitedMs: result.waitedMs })
                : `${match[1]}#${match[2]} at ${result.sha || "unknown head"} (from ${from}), waited ${Math.round(result.waitedMs / 60_000)} min\n${result.message}`,
            };
          }); },
        }),
        ...Object.fromEntries((["link", "list", "unlink"] as const).map(action => [`pr ${action}`, cliCommand({
          summary: action === "list" ? "List persistent PR links and their cached status" : action === "link" ? "Link or confirm a PR with an explicit role" : "Exclude a PR (survives discovery)",
          positionals: [KEY_POSITIONAL], options: { json: JSON_OPTION, ...(action === "list" ? {} : { url: { type: "string" as const, required: true as const, description: "Full GitHub PR URL" } }), ...(action === "link" ? { role: { type: "enum" as const, values: ["delivers", "design", "related"] as const, default: "delivers" as const, description: "Relationship to task delivery" }, part: { type: "string" as const, description: "Delivery part k/m" } } : {}) },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            if (action === "list") { const result = await domain.listPrLinks({ taskId: task.id }); return input.options.json ? JSON.stringify(result) : result.links.map(({ link, snapshot, stale }) => `${link.repository}#${link.number} · ${link.role}${link.part ? ` ${link.part}` : ""} · ${link.excluded ? "excluded" : link.confirmed ? "confirmed" : `suggested (${link.source})`} · ${snapshot?.state ?? "unknown"} · CI ${snapshot?.ci ?? "unknown"}${stale ? " · stale" : ""}`).join("\n") || "No PR links."; }
            if (action === "unlink") return JSON.stringify(await domain.unlinkPr(tasksRpcContract.unlinkPr.input.parse({ taskId: task.id, url: input.options.url })));
            return JSON.stringify(await domain.linkPr(tasksRpcContract.linkPr.input.parse({ taskId: task.id, url: input.options.url, role: input.options.role, part: input.options.part })));
          }); },
        })])),
        ...Object.fromEntries(["archive", "restore"].map(action => [action, cliCommand({
          summary: action === "archive" ? "Archive a completed task and its children" : "Restore a task and its children from the archive",
          positionals: [KEY_POSITIONAL],
          options: { json: JSON_OPTION },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const result = tasksRpcContract.archiveTask.output.parse(await domain.archiveTask({ taskId: task.id, archived: action === "archive", authorName: taskAuthor(ctx) }));
              const updated = unwrapTask(result);
              return input.options.json ? JSON.stringify({ task: updated }) : `${updated.key} ${action === "archive" ? "archived" : "restored"}`;
            });
          },
        })])),
        "archive-completed": cliCommand({
          summary: "Archive completed tasks in a project",
          options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION },
          run(input, ctx) { return guard(async () => {
            const project = await requiredProject(domain, ctx, input.options.project);
            const result = await domain.archiveCompleted({ projectId: project.id, authorName: taskAuthor(ctx) });
            return input.options.json ? JSON.stringify(result) : `Archived ${result.archivedCount} tasks`;
          }); },
        }),
        ...templateReadCommands,
        ...lockCommands(domain),
        ...planCommands({ bb, domain, review: createPlanReviewFlow(bb, store), guard, resolveTask, resolveClientHostId, readTextOption, taskAuthor, keyPositional: KEY_POSITIONAL, jsonOption: JSON_OPTION, machineOption: MACHINE_OPTION }),
        dod: groupCommand("dod", "Manage Definition of done", [["show", "Show items"], ["add", "Add an item"], ["edit", "Edit an item"], ["remove", "Remove an item"], ["reorder", "Reorder items"], ["check", "Check an item"], ["uncheck", "Uncheck an item"], ["setting", "Change project enrollment"]]),
        "dod show": cliCommand({ summary: "Show Definition of done", positionals: [KEY_POSITIONAL], options: { json: JSON_OPTION }, run(input) { return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dod = readDod(bb.storage.database(), task.id);
          return input.options.json ? JSON.stringify({ dod: dod && { ...dod, items: dodItemVersions(bb.storage.database(), task.id, dod.items) } }) : dod ? `${dod.frozen ? "Frozen" : "Editable"}\n${dod.items.map(item => `${item.id} ${item.text}`).join("\n")}` : "No Definition of done field";
        }); } }),
        "dod add": cliCommand({ summary: "Add item", positionals: [KEY_POSITIONAL], options: { text: { type: "string", required: true, description: "Value" }, authorization: { type: "string", required: true, description: "Value" }, json: JSON_OPTION }, run(input) { return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dod = await dodService(bb, store).change(task.id, { operation: "add", text: input.options.text }, input.options.authorization, false);
          publishCommentsChanged(bb, task.id); publishTasksChanged(bb, task.id, task.projectId); return JSON.stringify({ dod });
        }); } }),
        "dod edit": cliCommand({ summary: "Edit item", positionals: [KEY_POSITIONAL], options: { id: { type: "string", required: true, description: "Value" }, text: { type: "string", required: true, description: "Value" }, authorization: { type: "string", required: true, description: "Value" }, json: JSON_OPTION }, run(input) { return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dod = await dodService(bb, store).change(task.id, { operation: "edit", id: input.options.id, text: input.options.text }, input.options.authorization, false);
          publishCommentsChanged(bb, task.id); publishTasksChanged(bb, task.id, task.projectId); return JSON.stringify({ dod });
        }); } }),
        "dod remove": cliCommand({ summary: "Remove item", positionals: [KEY_POSITIONAL], options: { id: { type: "string", required: true, description: "Value" }, authorization: { type: "string", required: true, description: "Value" }, json: JSON_OPTION }, run(input) { return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dod = await dodService(bb, store).change(task.id, { operation: "remove", id: input.options.id }, input.options.authorization, false);
          publishCommentsChanged(bb, task.id); publishTasksChanged(bb, task.id, task.projectId); return JSON.stringify({ dod });
        }); } }),
        "dod reorder": cliCommand({ summary: "Reorder all items", positionals: [KEY_POSITIONAL], options: { id: { type: "string", repeatable: true, description: "Item ID in order" }, authorization: { type: "string", required: true, description: "Value" } }, run(input) { return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dod = await dodService(bb, store).change(task.id, { operation: "reorder", ids: input.options.id }, input.options.authorization, false);
          publishCommentsChanged(bb, task.id); publishTasksChanged(bb, task.id, task.projectId); return JSON.stringify({ dod });
        }); } }),
        "dod check": cliCommand({ summary: "Check item", positionals: [KEY_POSITIONAL], options: { id: { type: "string", required: true, description: "Item ID" }, evidence: { type: "string", required: true, description: "Reference" }, authorization: { type: "string", required: true, description: "One-use authorization" }, json: JSON_OPTION }, run(input) { return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dod = await dodService(bb, store).setChecked(task.id, input.options.id, true, input.options.evidence, input.options.authorization, false);
          publishCommentsChanged(bb, task.id); publishTasksChanged(bb, task.id, task.projectId); return JSON.stringify({ dod });
        }); } }),
        "dod uncheck": cliCommand({ summary: "Uncheck item", positionals: [KEY_POSITIONAL], options: { id: { type: "string", required: true, description: "Item ID" }, reason: { type: "string", required: true, description: "Reference" }, authorization: { type: "string", required: true, description: "One-use authorization" } }, run(input) { return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const dod = await dodService(bb, store).setChecked(task.id, input.options.id, false, input.options.reason, input.options.authorization, false);
          publishCommentsChanged(bb, task.id); publishTasksChanged(bb, task.id, task.projectId); return JSON.stringify({ dod });
        }); } }),
        "dod setting": cliCommand({ summary: "Set project Definition of done enrollment", options: { project: REQUIRED_PROJECT_OPTION, value: { type: "enum", values: ["on", "off"] as const, required: true, description: "Enrollment setting" }, authorization: { type: "string", required: true, description: "Value" } }, run(input, ctx) { return guard(async () => {
          const project = await requiredProject(domain, ctx, input.options.project);
          dodService(bb, store).setting(project.id, input.options.value === "on", input.options.authorization);
          publishProjectsChanged(bb, project.id); return `Definition of done ${input.options.value}`;
        }); } }),
        template: groupCommand(
          "template",
          "Manage project description templates",
          [
            ["set", "Save a Markdown template"],
            ["show", "Show a template"],
            ["list", "List templates"],
            ["delete", "Delete a template"],
          ],
        ),
        "template set": cliCommand({
          summary: "Save a project description template from a Markdown file",
          options: {
            project: REQUIRED_PROJECT_OPTION,
            name: {
              type: "string",
              required: true,
              description: "Template name",
            },
            "body-file": {
              type: "string",
              required: true,
              description: "Markdown file on the invoking machine",
            },
            label: {
              type: "string",
              description: "Bind to this project label",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const project = await requiredProject(
                domain,
                ctx,
                input.options.project,
              );
              const hostId = await resolveClientHostId(
                bb,
                domain,
                input.options.machine,
                ctx,
              );
              const body = await readTextOption(
                bb,
                ctx,
                hostId,
                undefined,
                input.options["body-file"],
              );
              const templates = (
                await domain.listTemplates({ projectId: project.id })
              ).templates;
              const current = templates.find(
                (template) =>
                  template.name.toLowerCase() ===
                  input.options.name.toLowerCase(),
              );
              const labelId = input.options.label
                ? resolveLabel(
                    await projectLabels(domain, project.id),
                    input.options.label,
                  ).id
                : (current?.labelId ?? null);
              const result = await domain.setTemplate(
                tasksRpcContract.setTemplate.input.parse({
                  projectId: project.id,
                  name: input.options.name,
                  body,
                  labelId,
                }),
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Saved template ${result.template.name}  ${result.template.id}`;
            });
          },
        }),
        question: groupCommand(
          "question",
          "Ask and answer questions on a task",
          [
            ["add", "Add a single or multiple choice question"],
            ["list", "List questions and answer IDs"],
            ["answer", "Save or clear an answer"],
            [
              "update",
              "Edit a question; answered questions require explicit reopen",
            ],
            ["delete", "Delete a question"],
          ],
        ),
        "question add": cliCommand({
          summary: "Ask the owner one decision or one check (short, one link; check steps in --step, evidence in a comment)",
          positionals: [KEY_POSITIONAL],
          options: {
            ...CHECK_NOTE_OPTIONS,
            kind: { type: "enum", values: ["decision", "check"] as const, description: "Question type (default decision); a check is refused while the card has plan debt. When an existing check's state changed, do not add a parallel check: edit it while it is open, --reopen it when its prompt and steps are unchanged, or replace it with --supersedes" },
            supersedes: {
              type: "string",
              description: "ID of the check on this card this new --kind check replaces because its state changed (a prompt link or step changed); requires --supersedes-revision. The old check closes and keeps its answer and remark. Start the new prompt with what changed since the previous check.",
            },
            "supersedes-revision": {
              type: "integer",
              min: 1,
              max: Number.MAX_SAFE_INTEGER,
              description: "The revision of the --supersedes check you read; a newer revision or answer refuses the add",
            },
            "supersedes-task": {
              type: "string",
              description: "Key or ID of the card that holds the --supersedes check, when it is not this card: the owner rejected it there and the work moved to this card, which must be related to it or in a dependency with it in the same tracker. Requires --supersedes and --supersedes-revision. The old check closes with its answer kept and links to the new one here; this card gets an ordinary pending check.",
            },
            prompt: {
              type: "string",
              required: true,
              description: "One or two short sentences, at most one link; evidence and history go in a task comment",
            },
            ui: { type: "boolean", description: "The question is about the interface (a mockup check, or a choice of look or behaviour): it goes to the UI Oracle while that is on. Not for acceptance of the installed product, permissions or a change of scope or policy" },
            mockup: { type: "string", description: "The mockup for --ui, required for a --ui check: the ID of an attachment on this card or one of its comments, or an http(s) link the UI Oracle opens itself" },
            step: {
              type: "string",
              repeatable: true,
              description: "One \"How to check\" step: one action or one observation in one sentence, shown as a numbered list under the question. Repeat in order (at most 10): \"press A, then B and check C\" is three steps. Joined actions and several sentences in one step are refused. The prompt and all steps together carry at most one link, so separate states are separate --kind check questions",
            },
            option: {
              type: "string",
              repeatable: true,
              description: "Option text; repeat for each option (required for a decision; a check defaults to Approve / Reject)",
            },
            multiple: {
              type: "boolean",
              description: "Allow multiple answers",
            },
            recommend: {
              type: "string",
              repeatable: true,
              description:
                "Recommend this option number (1-based); repeat for multiple choice",
            },
            "recommendation-reason": {
              type: "string",
              description: "Optional reason for the recommended option(s)",
            },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const optionLabels = input.options.option.length ? input.options.option : input.options.kind === "check" ? ["Approve", "Reject"] : [];
              const recommended = input.options.recommend.map((value) =>
                z.coerce.number().int().min(1).max(20).parse(value),
              );
              if (
                recommended.some(
                  (number) => number > optionLabels.length,
                )
              )
                throw new CliError(
                  "Recommended option number is outside the supplied options",
                );
              if (
                input.options["recommendation-reason"] &&
                recommended.length === 0
              )
                throw new CliError(
                  "--recommendation-reason requires --recommend",
                );
              if ((input.options.supersedes === undefined) !== (input.options["supersedes-revision"] === undefined))
                throw new CliError("--supersedes and --supersedes-revision go together: name the check and the revision you read (bb work-board question list KEY)");
              if (input.options["supersedes-task"] !== undefined && input.options.supersedes === undefined)
                throw new CliError("--supersedes-task goes with --supersedes and --supersedes-revision: name the check, its revision and the card that holds it");
              // The source is resolved once; the store reads every fact about it again in the write.
              const supersedesTask = input.options["supersedes-task"] !== undefined ? (await resolveTask(domain, input.options["supersedes-task"])).id : undefined;
              const project = task.progressNote ? undefined : (await listProjects(domain).catch(() => [])).find(project => project.id === task.projectId);
              const result = await domain.createQuestion(
                tasksRpcContract.createQuestion.input.parse({
                  taskId: task.id,
                  kind: input.options.kind ?? "decision",
                  askedByThread: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                  prompt: input.options.prompt,
                  authorName: taskAuthor(ctx),
                  smoke: input.options.smoke,
                  beyondDesign: input.options["beyond-design"],
                  steps: input.options.step,
                  options: optionLabels.map((label, index) =>
                    recommended.includes(index + 1)
                      ? {
                          label,
                          recommended: true,
                          recommendationReason:
                            input.options["recommendation-reason"],
                        }
                      : label,
                  ),
                  mode: input.options.multiple ? "multiple" : "single",
                  ...(input.options.ui ? { ui: true } : {}),
                  ...(input.options.mockup !== undefined ? { mockup: input.options.mockup } : {}),
                  ...(input.options.supersedes ? { supersedes: { questionId: input.options.supersedes, revision: input.options["supersedes-revision"], ...(supersedesTask ? { taskId: supersedesTask } : {}) } } : {}),
                }),
              );
              const warnings = [
                ...(result.warnings ?? []),
                ...(!task.progressNote && isNotStarted(project ?? {}, task.status)
                  ? [`Task is in ${task.status} with no Current state; set it with ` + `\`bb work-board update ${task.key} --progress ...\`` + " and move the status if the work stage changed, so the owner sees why it waits on them."] : []),
                // More than one link is refused by the store; length stays a warning.
                ...(input.options.prompt.length > 300
                  ? ["The question is long. Ask one decision or one check in one or two short sentences; put what to do in --step, split a multi-part acceptance into several --kind check questions and put evidence in a task comment."] : []),
                ...planWakeLine(result.planWake),
              ];
              return input.options.json
                ? JSON.stringify({ ...result, warnings })
                : {
                    exitCode: 0,
                    stdout: [
                      `Added question ${result.question.id}`,
                      ...warnings.flatMap(warning => warning.split(/\r?\n/).map(line => `Warning: ${line}`)),
                      JSON.stringify(result.question, null, 2),
                    ].join("\n"),
                  };
            }, "Question not added");
          },
        }),
        "question list": cliCommand({
          summary: "List a task's questions, option IDs and saved answers",
          positionals: [KEY_POSITIONAL],
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const result = await domain.listQuestions({ taskId: task.id });
              // Checks come in flow order with their number, state and the failed check that holds them.
              const placed = { questions: placeChecks(tasksRpcContract.listQuestions.output.parse(result).questions) };
              if (input.options.json) return JSON.stringify(placed);
              const held = placed.questions.filter((question) => question.heldBy).map(heldLine);
              const superseded = result.questions.filter((question) => question.supersededBy).map((question) => `Question ${question.id} is superseded by ${question.supersededBy}${question.supersededByTask ? ` on ${question.supersededByTask.key}` : ""}; act on that question${question.supersededByTask ? ` (\`bb work-board question list ${question.supersededByTask.key}\`)` : ""}.`);
              const withdrawn = result.questions.filter(q => q.withdrawnAt).map(withdrawalLine);
              return { exitCode: 0, stdout: JSON.stringify(placed, null, 2), stderr: [...held, ...superseded, ...withdrawn].join("\n") };
            });
          },
        }),
        "question answer": cliCommand({
          summary: "Save a question answer; revision protects concurrent edits",
          positionals: [KEY_POSITIONAL],
          options: {
            question: {
              type: "string",
              required: true,
              description: "Question ID",
            },
            answer: {
              type: "string",
              repeatable: true,
              description: "Selected option ID; repeat for multiple choice",
            },
            clear: { type: "boolean", description: "Clear the answer." },
            text: {
              type: "string",
              description: "Free-text answer",
            },
            "owner-request": {
              type: "string",
              description: "Manager only: the owner's request for this answer, as a quote or @thread:<id>#msg=<number>",
            },
            revision: {
              type: "integer",
              min: 1,
              max: Number.MAX_SAFE_INTEGER,
              required: true,
              description: "Question revision returned by list",
            },
            file: { type: "string", repeatable: true, description: "Answer attachment file (at most 25 MB); repeat for multiple files" },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const session = ctx.threadId;
              const ownerRequest = input.options["owner-request"];
              if (!session && (process.env.BB_THREAD_ID || ownerRequest !== undefined))
                throw new CliError("Answering for the owner requires the manager's session context");
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const question = (await domain.listQuestions({ taskId: task.id })).questions.find(q => q.id === input.options.question);
              if (!question) throw new CliError("Question does not belong to this task");
              // Advice, not authentication: the CLI thread context is supplied by the invoking process, so the configured Oracle session is pointed to the native tool.
              if (session && oracleHoldsFor(bb.storage.database(), session, question.id))
                throw new CliError(`This question is assigned to Oracle. Answer it with the ${ORACLE_ANSWER_TOOL} tool (cardId, questionId, revision), not with this command.`);
              if (iterationQuestion(bb.storage.database(), question.id)) throw new CliError("Only the owner app answers a plan iteration decision");
              if (
                Boolean(input.options.clear) ===
                (input.options.answer.length > 0 ||
                  Boolean(input.options.text?.trim()))
              )
                throw new CliError(
                  "Use --answer/--text or --clear, exclusively",
                );
              if (input.options.clear && input.options.file.length) throw new CliError("Files require an answer");
              const attachmentIds: string[] = [];
              let result;
              try {
                const hostId = input.options.file.length ? await resolveClientHostId(bb, domain, input.options.machine, ctx) : undefined;
                for (const file of input.options.file) {
                  const path = resolve(ctx.cwd ?? process.cwd(), file);
                  const attachment = await saveAttachmentFromBytes(store.tasks, await readAttachmentSource(bb, hostId, path), { taskId: task.id, fileName: attachmentFileName(path) });
                  attachmentIds.push(attachment.id);
                  publishAttachmentChanged(bb, store.tasks, attachment);
                }
                const answer = tasksRpcContract.answerQuestion.input.parse({
                  attachmentIds,
                  questionId: input.options.question,
                  selectedOptionIds: input.options.clear
                    ? []
                    : input.options.answer,
                  answerText: input.options.clear ? null : input.options.text,
                  revision: input.options.revision,
                  authorName: taskAuthor(ctx),
                });
                result = session
                  ? await structured.answerQuestionFromSession(answer, session, ownerRequest, ctx.signal)
                  : await domain.answerQuestion(answer);
              } catch (error) {
                await Promise.allSettled(attachmentIds.map(attachmentId => domain.deleteAttachment({ attachmentId, removeDescriptionReferences: false })));
                throw error;
              }
              return input.options.json
                ? JSON.stringify(result)
                : [`Saved answer to ${result.question.id}`, ...(session ? [`Answered by ${session} for the owner`] : []), ...planWakeLine(result.planWake)].join("\n");
            });
          },
        }),
        "question update": cliCommand({
          summary: "Edit question content at its current revision",
          positionals: [KEY_POSITIONAL],
          options: {
            ...CHECK_NOTE_OPTIONS,
            question: {
              type: "string",
              required: true,
              description: "Question ID",
            },
            revision: {
              type: "integer",
              min: 1,
              max: Number.MAX_SAFE_INTEGER,
              required: true,
              description: "Current question revision",
            },
            prompt: {
              type: "string",
              description: "Replacement question text",
            },
            step: {
              type: "string",
              repeatable: true,
              description: "Replacement \"How to check\" steps, each one action or one observation in one sentence; repeat in order (omit to keep the current steps). The prompt and all steps together carry at most one link",
            },
            mode: {
              type: "enum",
              values: ["single", "multiple"],
              description: "Answer selection mode",
            },
            "options-file": {
              type: "string",
              description:
                "JSON array of {id?, label, recommended?, recommendationReason?}; retain existing IDs",
            },
            recommend: {
              type: "string",
              repeatable: true,
              description:
                "Recommend this existing option ID; replaces current recommendations",
            },
            "no-recommendation": {
              type: "boolean",
              description: "Clear all recommendations",
            },
            "recommendation-reason": {
              type: "string",
              description: "Optional reason; requires --recommend",
            },
            reopen: {
              type: "boolean",
              description:
                "Clear the existing answer and ask the same thing again; the reopening thread becomes the asker. An answered check must keep its ordered steps and prompt links exactly; any added, removed, reordered or changed step or link is a new state: replace the check with `question add --kind check --supersedes ID --supersedes-revision N`. An answered decision cannot gain steps or links; ask that as a fresh decision question with `question add --kind decision`",
            },
            mockup: { type: "string", description: "Attachment ID or http(s) link of the new mockup of a question asked with --ui; omit to keep the current one" },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const current = (
                await domain.listQuestions({ taskId: task.id })
              ).questions.find(
                (question) => question.id === input.options.question,
              );
              if (!current)
                throw new CliError("Question does not belong to this task");
              let options: unknown = current.options;
              if (input.options["options-file"]) {
                const hostId = await resolveClientHostId(
                  bb,
                  domain,
                  input.options.machine,
                  ctx,
                );
                const text = await readTextOption(
                  bb,
                  ctx,
                  hostId,
                  undefined,
                  input.options["options-file"],
                );
                try {
                  options = JSON.parse(text!);
                } catch {
                  throw new CliError(
                    "Options file must contain a JSON array of {id?, label}",
                  );
                }
              }
              const update = tasksRpcContract.updateQuestion.input.parse({
                questionId: current.id,
                revision: input.options.revision,
                prompt: input.options.prompt ?? current.prompt,
                ...(input.options.step.length ? { steps: input.options.step } : {}),
                mode: input.options.mode ?? current.mode,
                options,
                smoke: input.options.smoke,
                beyondDesign: input.options["beyond-design"],
                reopen: input.options.reopen,
                ...(input.options.mockup !== undefined ? { mockup: input.options.mockup } : {}),
                ...((ctx.threadId ?? process.env.BB_THREAD_ID) ? { askedByThread: ctx.threadId ?? process.env.BB_THREAD_ID } : {}),
                authorName: taskAuthor(ctx),
              });
              const recommended = input.options.recommend;
              if (
                input.options["no-recommendation"] &&
                (recommended.length || input.options["recommendation-reason"])
              )
                throw new CliError(
                  "Use --no-recommendation or --recommend, exclusively",
                );
              if (
                input.options["recommendation-reason"] &&
                recommended.length === 0
              )
                throw new CliError(
                  "--recommendation-reason requires --recommend",
                );
              if (
                recommended.some(
                  (id) => !update.options.some((option) => option.id === id),
                )
              )
                throw new CliError(
                  "Recommended option ID does not belong to this question's options",
                );
              if (recommended.length || input.options["no-recommendation"]) {
                update.options = update.options.map((option) => ({
                  ...option,
                  recommended:
                    recommended.includes(option.id ?? "") || undefined,
                  recommendationReason: recommended.includes(option.id ?? "")
                    ? input.options["recommendation-reason"]
                    : undefined,
                }));
              }
              const result = await domain.updateQuestion(update);
              const warnings = [...(result.warnings ?? []), ...planWakeLine(result.planWake)];
              return input.options.json
                ? JSON.stringify({ ...result, warnings })
                : { exitCode: 0, stdout: `Saved question ${result.question.id} (revision ${result.question.revision})`, stderr: warnings.join("\n") };
            });
          },
        }),
        "question withdraw": cliCommand({
          summary: "Close an open question or retire an answered check with an owner decision",
          positionals: [KEY_POSITIONAL],
          options: {
            question: { type: "string", required: true, description: "Question ID" },
            revision: { type: "integer", min: 1, max: Number.MAX_SAFE_INTEGER, required: true, description: "Current question revision" },
            reason: { type: "string", required: true, description: "Why the question is no longer needed" },
            "owner-decision": { type: "string", description: "Later answered owner decision ID on this card" },
            "owner-decision-revision": { type: "integer", min: 1, max: Number.MAX_SAFE_INTEGER, description: "Current revision of that owner decision" },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const id = input.options["owner-decision"];
              const revision = input.options["owner-decision-revision"];
              if ((id === undefined) !== (revision === undefined))
                throw new CliError("--owner-decision and --owner-decision-revision must be passed together");
              const result = await domain.withdrawQuestion({
                taskId: task.id, questionId: input.options.question, revision: input.options.revision,
                reason: input.options.reason, authorName: taskAuthor(ctx),
                ...(id !== undefined && revision !== undefined ? { ownerDecision: { id, revision } } : {}),
              });
              const decision = result.question.withdrawnByDecision;
              const message = decision
                ? `Withdrew check ${result.question.id} by owner decision ${decision.id} (revision ${decision.revision}). Kept the check answer.`
                : "Withdrew question";
              return input.options.json ? JSON.stringify(result) : [message, ...planWakeLine(result.planWake)].join("\n");
            });
          },
        }),
        "question delete": cliCommand({
          summary: "Delete a question at its current revision",
          positionals: [KEY_POSITIONAL],
          options: {
            question: {
              type: "string",
              required: true,
              description: "Question ID",
            },
            revision: {
              type: "integer",
              min: 1,
              max: Number.MAX_SAFE_INTEGER,
              required: true,
              description: "Current question revision",
            },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              if (
                !(
                  await domain.listQuestions({ taskId: task.id })
                ).questions.some(
                  (question) => question.id === input.options.question,
                )
              )
                throw new CliError("Question does not belong to this task");
              const result = await domain.deleteQuestion({
                questionId: input.options.question,
                revision: input.options.revision,
              });
              return input.options.json
                ? JSON.stringify(result)
                : ["Deleted question", ...planWakeLine(result.planWake)].join("\n");
            });
          },
        }),
        evidence: cliCommand({
          summary: "List structured evidence without deciding completeness",
          positionals: [KEY_POSITIONAL],
          options: {
            pr: {
              type: "integer",
              min: 1,
              max: Number.MAX_SAFE_INTEGER,
              description: "PR number",
            },
            head: { type: "string", description: "Full git head SHA" },
            kind: {
              type: "enum",
              values: EVIDENCE_KINDS,
              repeatable: true,
              description: "Evidence kind; repeat to include several",
            },
            summary: {
              type: "boolean",
              description:
                "Review verdicts without their texts: the card-wide count of changes and one entry per verdict",
            },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              if (
                input.options.head &&
                !/^[a-fA-F0-9]{40}$/.test(input.options.head)
              )
                throw new CliError("head must be a full 40-character git SHA");
              if (input.options.summary) {
                if (input.options.kind.some((kind) => kind !== "review"))
                  throw new CliError("--summary reads review verdicts only: use --kind review --summary");
                const summary = reviewSummary(store.tasks.listEvidence(task.id), {
                  pr: input.options.pr,
                  head: input.options.head?.toLowerCase(),
                });
                return input.options.json
                  ? JSON.stringify({ key: task.key, ...summary })
                  : reviewSummaryText(task.key, summary);
              }
              const { comments } = await domain.listComments({
                taskId: task.id,
              });
              const index = evidenceIndex(comments);
              const records = index.records.filter(
                (record) =>
                  matchesEvidence(record, input.options) &&
                  (input.options.kind.length === 0 ||
                    input.options.kind.includes(record.kind)),
              );
              const filtered = {
                records,
                summary: index.summary.filter(
                  (entry) =>
                    input.options.pr === undefined ||
                    entry.pr === input.options.pr,
                ),
              };
              return input.options.json
                ? JSON.stringify(filtered)
                : evidenceText(filtered);
            });
          },
        }),
        export: cliCommand({
          summary:
            "Export a project, task records and attachment files by immutable ID",
          options: {
            project: REQUIRED_PROJECT_OPTION,
            out: {
              type: "string",
              required: true,
              description: "Dedicated export directory on the invoking machine",
              placeholder: "directory",
            },
            "compact-auto-pause-comments": {
              type: "boolean",
              description:
                "Leave out the automatic pause and resume comments this machine proved it generated; nothing is deleted locally, the default export keeps every comment",
            },
            "compact-agent-comments": {
              type: "boolean",
              description: "Shorten long agent comments in the exported snapshot only",
            },
            "compact-plan-versions": {
              type: "boolean",
              description: "Compact old plan versions of closed tasks in the exported snapshot only",
            },
            "compact-review-comments": {
              type: "boolean",
              description: "Shorten long agent review comments in the exported snapshot only",
            },
            "staffing-v2": {
              type: "boolean",
              description: "Allow v39 when the archive includes staffing v2 history",
            },
            "page-large-task-records": {
              type: "boolean",
              description: "Use archive v40 pages for task records that exceed the ordinary file limits",
            },
            "task-record-headroom": {
              type: "boolean",
              description: "Include task records over 50% of either size limit in the JSON report",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const project = await selectedProject(
                domain,
                ctx,
                input.options.project,
                true,
              );
              if (!project) throw new CliError("project is required");
              const hostId = await resolveClientHostId(
                bb,
                domain,
                input.options.machine,
                ctx,
              );
              const result = await exportProject(
                bb,
                store,
                project.id,
                resolve(ctx.cwd ?? process.cwd(), input.options.out),
                hostId,
                {
                  compactAutoPauseComments: input.options["compact-auto-pause-comments"] === true,
                  compactAgentComments: input.options["compact-agent-comments"] === true,
                  compactReviewComments: input.options["compact-review-comments"] === true,
                  compactPlanVersions: input.options["compact-plan-versions"] === true,
                  pageLargeTaskRecords: input.options["page-large-task-records"] === true,
                  taskRecordHeadroom: input.options["task-record-headroom"] === true,
                  staffingV2: input.options["staffing-v2"] === true,
                },
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Exported ${result.tasks} tasks and ${result.attachments} attachments to ${result.out}`;
            });
          },
        }),
        import: cliCommand({
          summary: "Import a project snapshot without deleting omitted records",
          options: {
            from: {
              type: "string",
              required: true,
              description: "Project export directory on the invoking machine",
              placeholder: "directory",
            },
            overwrite: {
              type: "boolean",
              description:
                "Replace conflicting records with imported values; omitted records are retained",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const hostId = await resolveClientHostId(
                bb,
                domain,
                input.options.machine,
                ctx,
              );
              const result = await importProject(
                bb,
                store,
                resolve(ctx.cwd ?? process.cwd(), input.options.from),
                input.options.overwrite,
                hostId,
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Imported ${result.tasks} tasks and ${result.attachments} attachments into project ${result.projectId}`;
            });
          },
        }),
        status: cliCommand({
          summary: "Show the Tasks plugin name and version",
          description:
            "Plugin health only. To filter tasks by workflow status run bb work-board list --status <status>; to change one run bb work-board update <key-or-id> --status <status>.",
          options: { json: JSON_OPTION },
          run(input) {
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(status)
                : `${status.name} ${status.version}`,
            };
          },
        }),

        project: groupCommand(
          "project",
          "Create, list, show, or update tracker projects",
          [
            ["create", "Create a tracker project"],
            ["list", "List tracker projects"],
            ["show", "Show one tracker project"],
            ["update", "Rename, recolor, refile, or relink a project"],
          ],
        ),
        activity: groupCommand("activity", "Record optional task focus for diagnostics; badges follow live sessions", [["start <key-or-id>", "Record this card as the current turn focus"], ["stop <key-or-id>", "Clear this turn focus; does not stop the session"]]),
        "activity start": cliCommand({
          summary: "record diagnostic task focus for the current turn",
          positionals: [{ name: "key-or-id", required: true, description: "Task key or id" }],
          options: { thread: { type: "string", description: "Session id; defaults to this session" }, json: JSON_OPTION },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const threadId = input.options.thread ?? ctx.threadId ?? process.env.BB_THREAD_ID;
              if (!threadId) throw new CliError("Pass --thread or run this command from a session");
              const result = await domain.setTaskActivity({ taskId: task.id, threadId, active: true });
              return input.options.json ? JSON.stringify(result) : "Activity start: " + task.key;
            });
          },
        }),
        "activity stop": cliCommand({
          summary: "clear diagnostic task focus without stopping the session",
          positionals: [{ name: "key-or-id", required: true, description: "Task key or id" }],
          options: { thread: { type: "string", description: "Session id; defaults to this session" }, json: JSON_OPTION },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const threadId = input.options.thread ?? ctx.threadId ?? process.env.BB_THREAD_ID;
              if (!threadId) throw new CliError("Pass --thread or run this command from a session");
              const result = await domain.setTaskActivity({ taskId: task.id, threadId, active: false });
              return input.options.json ? JSON.stringify(result) : "Activity stop: " + task.key;
            });
          },
        }),
        "project create": cliCommand({
          summary: "Create a tracker project",
          options: {
            name: {
              type: "string",
              required: true,
              description: "Human-readable project name",
            },
            prefix: {
              type: "string",
              placeholder: "PREFIX",
              description:
                "Task key prefix: uppercase letters and digits, starts with a letter, at most 10 characters (derived from --name when omitted)",
            },
            folder: {
              type: "string",
              placeholder: "id-or-name",
              description: "Folder that holds the project",
            },
            "link-bb-project": {
              type: "string",
              placeholder: "proj_id",
              aliases: ["bb-project", "link-project"],
              description:
                "bb project id (proj_...) whose threads track this tracker project",
            },
            color: {
              type: "string",
              default: DEFAULT_PROJECT_COLOR,
              description: "Accent color name",
            },
            json: JSON_OPTION,
          },
          unexpectedPositionalHint:
            "the project name belongs in --name <name>.",
          run(input) {
            return guard(async () => {
              const name = input.options.name;
              const projects = await listProjects(domain);
              const folderAddress = input.options.folder;
              const folder = folderAddress
                ? await resolveFolder(domain, folderAddress)
                : undefined;
              const result = tasksRpcContract.createProject.output.parse(
                await domain.createProject(
                  tasksRpcContract.createProject.input.parse({
                    name,
                    prefix: input.options.prefix
                      ? normalizePrefix(input.options.prefix)
                      : derivePrefix(name, projects),
                    color: input.options.color,
                    folderId: folder?.id ?? null,
                    linkedBbProjectId: input.options["link-bb-project"] ?? null,
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Created project ${result.project.prefix}  ${result.project.name}`;
            });
          },
        }),
        "project list": cliCommand({
          summary: "List tracker projects",
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const projects = await listProjects(domain);
              const folders = tasksRpcContract.listFolders.output.parse(
                await domain.listFolders(
                  tasksRpcContract.listFolders.input.parse(null),
                ),
              ).folders;
              return input.options.json
                ? JSON.stringify({ projects })
                : projectTable(projects, folders);
            });
          },
        }),
        "project show": cliCommand({
          summary: "Show one tracker project",
          positionals: [
            {
              name: "prefix-or-id",
              description: "Tracker project prefix such as ABC, or its ULID",
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const project = await resolveProject(
                domain,
                input.positionals["prefix-or-id"],
              );
              const folder = project.folderId
                ? await resolveFolder(domain, project.folderId)
                : null;
              if (input.options.json) {
                return JSON.stringify({ project, folder });
              }
              return detail([
                ["Project", `${project.prefix} — ${project.name}`],
                ["ID", project.id],
                ["Color", project.color],
                ["Folder", folder?.name ?? "-"],
                ["BB project", project.linkedBbProjectId ?? "-"],
                ["Auto archive (days)", project.autoArchiveAfterDays ?? "off"],
                ["Planning", project.planning ?? "off"],
                ["Plan-gated statuses", planGatedStatuses(project).join(", ") || "-"],
                ["Planning changed", project.planningChangedAt ? `${project.planningChangedAt}, was ${project.planningPrevious ?? "off"}` : "-"],
                ["Next task", `${project.prefix}-${project.nextTaskNumber}`],
                ["Created", project.createdAt],
              ]);
            });
          },
        }),
        "project update": cliCommand({
          summary: "Update a project's identity, workflow or archiving settings",
          positionals: [
            {
              name: "prefix-or-id",
              description: "Tracker project prefix such as ABC, or its ULID",
              required: true,
            },
          ],
          options: {
            "workflow-policy-file": { type: "string", description: "JSON project workflow policy" },
            "statuses-file": { type: "string", description: "JSON array of project statuses [{id,name}] from the invoking machine; any status can be dropped (cards still in it need --move-status, roles pointing at it need --set-role)" },
            "move-status": { type: "string", repeatable: true, placeholder: "from=to", description: "With --statuses-file: move the cards of a deleted status to a status the project keeps; repeatable" },
            "set-role": { type: "string", repeatable: true, placeholder: "role=status|none", description: `Set a workflow role (${SINGLE_ROLES.join(", ")}) to a status id, or none where the role allows it; repeatable` },
            "auto-archive": { type: "enum", values: ["off", "3", "7", "14", "30"] as const, description: "Project auto-archive interval in days" },
            planning: { type: "enum", values: ["off", "optional", "required"] as const, description: "Refused here: the project manager uses config set planning with an authorization, the owner the project settings" },
            machine: MACHINE_OPTION,
            name: { type: "string", description: "New project name" },
            color: { type: "string", description: "New accent color name" },
            folder: {
              type: "string",
              placeholder: "id-or-name",
              description: "Folder that holds the project",
            },
            "no-folder": {
              type: "boolean",
              description: "Move the project to the top level",
            },
            "link-bb-project": {
              type: "string",
              placeholder: "proj_id",
              aliases: ["bb-project", "link-project"],
              description: "bb project id (proj_...) to link",
            },
            "unlink-bb-project": {
              type: "boolean",
              description: "Remove the bb project link",
            },
            "rename-prefix": {
              type: "string",
              placeholder: "PREFIX",
              description:
                "New task key prefix; existing task keys are rewritten",
            },
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "at-most-one", options: ["folder", "no-folder"] },
            {
              kind: "at-most-one",
              options: ["link-bb-project", "unlink-bb-project"],
            },
          ],
          run(input, ctx) {
            return guard(async () => {
              const project = await resolveProject(
                domain,
                input.positionals["prefix-or-id"],
              );
              const folderAddress = input.options.folder;
              const folder = folderAddress
                ? await resolveFolder(domain, folderAddress)
                : undefined;
              let statuses;
              if (input.options["statuses-file"]) {
                const hostId = await resolveClientHostId(bb, domain, input.options.machine, ctx);
                const text = await readTextOption(bb, ctx, hostId, undefined, input.options["statuses-file"]);
                try {
                  // A flag is the owner's: a file never changes one (an existing status keeps its flag, a new one gets the default).
                  statuses = taskStatusesSchema.parse(JSON.parse(text!)).map(({ requiresApprovedPlan: _flag, ...status }) => status);
                }
                catch { throw new CliError("Invalid statuses file: expected 1 to 32 unique [{id,name}] definitions"); }
              } else if (input.options.machine && !input.options["workflow-policy-file"]) throw new CliError("--machine requires a file option");
              let workflowPolicy;
              if (input.options["workflow-policy-file"]) {
                const hostId = await resolveClientHostId(bb, domain, input.options.machine, ctx);
                const text = await readTextOption(bb, ctx, hostId, undefined, input.options["workflow-policy-file"]);
                try { workflowPolicy = workflowPolicySchema.parse(JSON.parse(text!)); }
                catch { throw new CliError("Invalid workflow policy file"); }
              }
              const statusMoves: Record<string, string> = {};
              for (const entry of input.options["move-status"]) {
                const [from, to, ...rest] = entry.split("=");
                if (!from || !to || rest.length || from in statusMoves) throw new CliError(`--move-status takes one <from>=<to> per deleted status, got "${entry}"`);
                statusMoves[from] = to;
              }
              // A role is set on top of the project's current policy (or the policy file), so the other roles keep their values.
              const setRoles = input.options["set-role"];
              if (setRoles.length) {
                const roles: Record<string, string | null> = {};
                for (const entry of setRoles) {
                  const [role, value, ...rest] = entry.split("=");
                  if (!role || !value || rest.length || !(SINGLE_ROLES as readonly string[]).includes(role)) throw new CliError(`--set-role takes <role>=<status|none> with a role from: ${SINGLE_ROLES.join(", ")}; got "${entry}"`);
                  if (value === "none" && !roleIsNullable(role as SingleRole)) throw new CliError(`${role} cannot be none: choose a status`);
                  roles[role] = value === "none" ? null : value;
                }
                try { workflowPolicy = workflowPolicySchema.parse({ ...(workflowPolicy ?? getWorkflowPolicy(project)), ...roles }); }
                catch (error) { throw new CliError(`Invalid --set-role: ${error instanceof Error ? error.message : String(error)}`); }
              }
              if (input.options.planning !== undefined) throw new CliError(`${managerSettingRefusal("planning").message} Use config set planning.`, { code: "owner_only" });
              const changes = {
                workflowPolicy,
                statuses,
                autoArchiveAfterDays: input.options["auto-archive"],
                planning: input.options.planning,
                name: input.options.name,
                color: input.options.color,
                folderId: input.options["no-folder"] ? null : folder?.id,
                linkedBbProjectId: input.options["unlink-bb-project"]
                  ? null
                  : input.options["link-bb-project"],
                ...(Object.keys(statusMoves).length ? { statusMoves, authorName: taskAuthor(ctx) } : {}),
              };
              const renamePrefix = input.options["rename-prefix"];
              if (
                renamePrefix === undefined &&
                changes.name === undefined &&
                changes.color === undefined &&
                changes.folderId === undefined &&
                changes.workflowPolicy === undefined &&
                changes.statuses === undefined &&
                changes.autoArchiveAfterDays === undefined &&
                changes.planning === undefined &&
                changes.linkedBbProjectId === undefined
              ) {
                throw new CliError("no project changes were provided", {
                  code: "no_changes",
                });
              }
              const renameInput =
                renamePrefix === undefined
                  ? undefined
                  : tasksRpcContract.renameProjectPrefix.input.parse({
                      projectId: project.id,
                      prefix: normalizePrefix(renamePrefix),
                    });
              const hasFieldChanges =
                changes.name !== undefined ||
                changes.color !== undefined ||
                changes.folderId !== undefined ||
                changes.workflowPolicy !== undefined ||
                changes.statuses !== undefined ||
                changes.autoArchiveAfterDays !== undefined ||
                changes.planning !== undefined ||
                changes.linkedBbProjectId !== undefined;
              const updateInput = hasFieldChanges
                ? tasksRpcContract.updateProject.input.parse({
                    projectId: project.id,
                    ...changes,
                  })
                : undefined;
              if (
                renameInput &&
                store.projectPrefixExists(renameInput.prefix, project.id)
              ) {
                throw new CliError(
                  `Project prefix is already in use: ${renameInput.prefix}`,
                );
              }
              const moving = cardsInStatuses(bb, project.id, Object.keys(statusMoves));
              const updated = store.transaction(() => {
                const before = store.tasks.getProject(project.id);
                const written = store.tasks.updateProject(project.id, {
                  prefix: renameInput?.prefix,
                  workflowPolicy: updateInput?.workflowPolicy,
                  statuses: updateInput?.statuses,
                  autoArchiveAfterDays: updateInput?.autoArchiveAfterDays,
                  planning: updateInput?.planning,
                  name: updateInput?.name,
                  color: updateInput?.color,
                  folderId: updateInput?.folderId,
                  linkedBbProjectId: updateInput?.linkedBbProjectId,
                  statusMoves: updateInput?.statusMoves,
                  authorName: updateInput?.authorName,
                });
                assertPlanFlagsKept(before, written);
                return written;
              });
              publishProjectsChanged(bb, updated.id);
              publishStatusMoves(bb, updated.id, moving);
              return input.options.json
                ? JSON.stringify({ project: updated })
                : `Updated project ${updated.prefix}  ${updated.name}`;
            });
          },
        }),

        folder: groupCommand(
          "folder",
          "Create, list, update, or delete project folders",
          [
            ["create", "Create a folder"],
            ["list", "List folders"],
            ["update", "Rename or move a folder"],
            ["delete", "Delete a folder, keeping its contents"],
          ],
        ),
        "folder create": cliCommand({
          summary: "Create a project folder",
          options: {
            name: {
              type: "string",
              required: true,
              description: "Folder name",
            },
            parent: {
              type: "string",
              placeholder: "id-or-name",
              description: "Parent folder id or name",
            },
            json: JSON_OPTION,
          },
          unexpectedPositionalHint: "the folder name belongs in --name <name>.",
          run(input) {
            return guard(async () => {
              const parentAddress = input.options.parent;
              const parent = parentAddress
                ? await resolveFolder(domain, parentAddress)
                : undefined;
              const result = tasksRpcContract.createFolder.output.parse(
                await domain.createFolder(
                  tasksRpcContract.createFolder.input.parse({
                    name: input.options.name,
                    parentFolderId: parent?.id ?? null,
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Created folder ${result.folder.name}  ${result.folder.id}`;
            });
          },
        }),
        "folder list": cliCommand({
          summary: "List project folders",
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const result = tasksRpcContract.listFolders.output.parse(
                await domain.listFolders(
                  tasksRpcContract.listFolders.input.parse(null),
                ),
              );
              const names = new Map(
                result.folders.map((folder) => [folder.id, folder.name]),
              );
              return input.options.json
                ? JSON.stringify(result)
                : table(
                    ["NAME", "PARENT", "ID"],
                    result.folders.map((folder) => [
                      folder.name,
                      folder.parentFolderId
                        ? (names.get(folder.parentFolderId) ??
                          folder.parentFolderId)
                        : "-",
                      folder.id,
                    ]),
                    "No folders.",
                  );
            });
          },
        }),
        "folder update": cliCommand({
          summary: "Rename or move a project folder",
          positionals: [
            {
              name: "id-or-name",
              description: "Folder id or its unique name",
              required: true,
            },
          ],
          options: {
            name: { type: "string", description: "New folder name" },
            parent: {
              type: "string",
              placeholder: "id-or-name",
              description: "New parent folder id or name",
            },
            "no-parent": {
              type: "boolean",
              description: "Move the folder to the top level",
            },
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "at-most-one", options: ["parent", "no-parent"] },
          ],
          run(input) {
            return guard(async () => {
              const folder = await resolveFolder(
                domain,
                input.positionals["id-or-name"],
              );
              const parentAddress = input.options.parent;
              const noParent = input.options["no-parent"];
              const name = input.options.name;
              if (
                name === undefined &&
                parentAddress === undefined &&
                !noParent
              ) {
                throw new CliError("no folder changes were provided", {
                  code: "no_changes",
                });
              }
              const parent = parentAddress
                ? await resolveFolder(domain, parentAddress)
                : null;
              const renameInput =
                name === undefined
                  ? undefined
                  : tasksRpcContract.renameFolder.input.parse({
                      folderId: folder.id,
                      name,
                    });
              const moveInput =
                parentAddress === undefined && !noParent
                  ? undefined
                  : tasksRpcContract.moveFolder.input.parse({
                      folderId: folder.id,
                      parentFolderId: parent?.id ?? null,
                    });
              const updated = store.transaction(() =>
                store.tasks.updateFolder(folder.id, {
                  name: renameInput?.name,
                  parentFolderId: moveInput?.parentFolderId,
                }),
              );
              publishProjectsChanged(bb, null);
              return input.options.json
                ? JSON.stringify({ folder: updated })
                : `Updated folder ${updated.name}  ${updated.id}`;
            });
          },
        }),
        "folder delete": cliCommand({
          summary: "Delete a folder and unfile its contents",
          description:
            "Deleting a folder moves its projects and subfolders to the top level. No tasks are deleted.",
          positionals: [
            {
              name: "id-or-name",
              description: "Folder id or its unique name",
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const address = input.positionals["id-or-name"];
              const folder = await resolveFolder(domain, address);
              const result = tasksRpcContract.deleteFolder.output.parse(
                await domain.deleteFolder(
                  tasksRpcContract.deleteFolder.input.parse({
                    folderId: folder.id,
                  }),
                ),
              );
              if (!result.deleted) {
                throw new CliError(
                  `folder not found: ${address} (it was deleted by another client)`,
                  { code: "folder_not_found" },
                );
              }
              if (input.options.json) {
                return JSON.stringify({ ...result, folder });
              }
              const projectCount = result.movedProjectIds.length;
              const folderCount = result.movedFolderIds.length;
              const moved = [
                projectCount > 0
                  ? `${projectCount} project${projectCount > 1 ? "s" : ""}`
                  : null,
                folderCount > 0
                  ? `${folderCount} subfolder${folderCount > 1 ? "s" : ""}`
                  : null,
              ].filter((part) => part !== null);
              return moved.length === 0
                ? `Deleted folder ${folder.name}`
                : `Deleted folder ${folder.name}; ${moved.join(" and ")} moved to the top level. No tasks were deleted.`;
            });
          },
        }),

        create: cliCommand({
          summary: "Create a task",
          unexpectedPositionalHint:
            "the task title belongs in --title <title>.",
          options: {
            "requester-thread": {
              type: "string",
              description: "Removed: ask the owner with a task question",
              hidden: true,
            },
            executor: {
              type: "string",
              description: "Removed: ask the owner with a task question",
              hidden: true,
            },
            type: {
              type: "enum",
              values: TASK_TYPES,
              default: "task",
              description: "Task or epic",
            },
            epic: {
              type: "string",
              placeholder: "key-or-id",
              description: "Epic from the same project",
            },
            project: PROJECT_OPTION,
            template: {
              type: "string",
              description:
                "Project description template; --description is appended",
            },
            title: {
              type: "string",
              required: true,
              aliases: ["name", "subject"],
              description: "Task title",
            },
            description: {
              type: "string",
              placeholder: "markdown",
              aliases: ["body", "details", "text", "content"],
              description:
                "Markdown description; use --description-file for long text",
            },
            "description-file": {
              type: "string",
              placeholder: "path",
              description:
                "Read the description from this UTF-8 file on the invoking machine",
            },
            "dod-item": { type: "string", repeatable: true, description: "Definition of done item; repeat up to ten times" },
            queue: { type: "boolean", description: "Append the new card to the project queue without a lead (unavailable with triage)" },
            "blocked-by": { type: "string", repeatable: true, placeholder: "key", description: "Predecessor task key; repeat to add multiple dependencies" },
            status: { type: "string", placeholder: "status-id", description: "Project workflow status ID (default: the project's new-card status)" },
            priority: {
              type: "enum",
              values: TASK_PRIORITIES,
              default: "none",
              description: "Task priority",
            },
            label: {
              type: "string",
              repeatable: true,
              split: ",",
              placeholder: "name",
              aliases: ["labels"],
              description:
                "Existing label name; repeat the flag or pass a comma-separated list",
            },
            due: {
              type: "string",
              placeholder: "YYYY-MM-DD",
              aliases: ["due-date"],
              description: "Due date as a calendar date, YYYY-MM-DD",
            },
            parent: {
              type: "string",
              placeholder: "key-or-id",
              description:
                "Parent task key or id; tasks support at most one level of sub-tasks",
            },
            attach: {
              type: "string",
              repeatable: true,
              placeholder: "path",
              aliases: ["file", "attachment"],
              description:
                "File to attach, repeatable; read from the invoking machine, at most 25 MB each",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          constraints: [
            {
              kind: "at-most-one",
              options: ["description", "description-file"],
            },
          ],
          run(input, ctx) {
            return guard(async () => {
              rejectExecutors(input.options);
              const attachPaths = input.options.attach.map((path) =>
                resolve(ctx.cwd ?? process.cwd(), path),
              );
              const descriptionFile = input.options["description-file"];
              const usesClientFiles =
                attachPaths.length > 0 || descriptionFile !== undefined;
              if (input.options.machine !== undefined && !usesClientFiles) {
                throw new CliError(
                  "--machine requires --attach or --description-file",
                );
              }
              const clientHostId = usesClientFiles
                ? await resolveClientHostId(
                    bb,
                    domain,
                    input.options.machine,
                    ctx,
                  )
                : undefined;
              const attachSources: Array<{ path: string; bytes: Buffer }> = [];
              for (const path of attachPaths) {
                attachSources.push({
                  path,
                  bytes: await readAttachmentSource(bb, clientHostId, path),
                });
              }
              const project = await selectedProject(
                domain,
                ctx,
                input.options.project,
                true,
              );
              if (!project) throw new CliError("project is required");
              const labels = await projectLabels(domain, project.id);
              const labelIds = input.options.label.map(
                (name) => resolveLabel(labels, name).id,
              );
              const parentAddress = input.options.parent;
              const parent = parentAddress
                ? await resolveTask(domain, parentAddress)
                : undefined;
              const created = tasksRpcContract.createTask.input.parse({
                projectId: project.id,
                queue: input.options.queue,
                blockedBy: input.options["blocked-by"],
                agentThreadId: ctx.threadId ?? null,
                dodItems: input.options["dod-item"],
                title: input.options.title,
                status: input.options.status,
                template: input.options.template,
                type: input.options.type,
                epicId: input.options.epic
                  ? (await resolveTask(domain, input.options.epic)).id
                  : null,
                description:
                  (await readTextOption(
                    bb,
                    ctx,
                    clientHostId,
                    input.options.description,
                    descriptionFile,
                  )) ?? "",
                priority: input.options.priority,
                dueDate: input.options.due ?? null,
                parentTaskId: parent?.id ?? null,
                labelIds,
              });
              const task = unwrapTask(
                tasksRpcContract.createTask.output.parse(
                  await domain.createTask(created, ctx.threadId),
                ),
              );
              const attachments: Attachment[] = [];
              const failedAttachments: Array<{ path: string; error: string }> =
                [];
              for (const source of attachSources) {
                try {
                  const attachment = await saveAttachmentFromBytes(
                    store.tasks,
                    source.bytes,
                    {
                      taskId: task.id,
                      fileName: attachmentFileName(source.path),
                    },
                  );
                  publishAttachmentChanged(bb, store.tasks, attachment);
                  attachments.push(attachment);
                } catch (error) {
                  failedAttachments.push({
                    path: source.path,
                    error: errorMessage(error),
                  });
                }
              }
              const stdout = input.options.json
                ? JSON.stringify({ task, link: taskMarkdownLink(task.key), attachments, failedAttachments })
                : [
                    `Created ${task.key}  ${task.title}`,
                    `Link: ${taskMarkdownLink(task.key)}`,
                    ...attachments.map(
                      (attachment) =>
                        `Attached ${attachment.fileName}  ${attachment.id}`,
                    ),
                    ...failedAttachments.map(
                      (entry) =>
                        `Failed to attach ${entry.path}: ${entry.error}`,
                    ),
                    ...failedAttachments.map(
                      (entry) =>
                        `Retry with: bb work-board attachment add ${task.key} --file ${entry.path}`,
                    ),
                  ].join("\n");
              if (failedAttachments.length === 0) return stdout;
              return {
                exitCode: 1,
                stdout,
                stderr: `created ${task.key}, but ${failedAttachments.length} of ${attachPaths.length} attachments failed; see stdout for per-file recovery commands`,
              };
            });
          },
        }),

        list: cliCommand({
          summary: "List and filter tasks",
          options: {
            "progress-kind": { type: "string", description: "Filter by Current state report type" },
            "date-field": { type: "enum", values: TASK_DATE_FIELDS, description: "Date used for filtering and newest order: archived by default with --archived, otherwise created" },
            from: { type: "string", description: "Inclusive start date (YYYY-MM-DD, UTC)" },
            to: { type: "string", description: "Inclusive end date (YYYY-MM-DD, UTC)" },
            on: { type: "string", description: "One UTC calendar date; cannot combine with --from/--to" },
            latest: { type: "integer", min: 1, max: TASKS_PAGE_MAX_LIMIT, description: "Return the latest N matching tasks (newest first, up to 500 per page)" },
            archived: { type: "boolean", description: "List only archived tasks" },
            "include-scheduled": { type: "boolean", description: "No effect: Scheduled tasks were retired; former scheduled cards are ordinary and always listed." },
            "include-archived": { type: "boolean", description: "Include archived and unarchived tasks" },
            executor: {
              type: "string",
              description: "Removed: ask the owner with a task question",
              hidden: true,
            },
            type: {
              type: "enum",
              values: TASK_TYPES,
              description: "Task or epic",
            },
            epic: {
              type: "string",
              placeholder: "key-or-id",
              description: "Epic from the same project",
            },
            project: PROJECT_OPTION,
            status: {
              type: "string",
              placeholder: "status-id",
              repeatable: true,
              split: ",",
              aliases: ["statuses", "state"],
              description:
                "Keep only these workflow statuses; repeat the flag or pass a comma-separated list",
            },
            "stale-status": { type: "boolean", description: "Only tasks with stale status diagnostics based on recorded observations" },
            "exclude-status": {
              type: "string",
              placeholder: "status-id",
              repeatable: true,
              split: ",",
              description:
                "Exclude these workflow statuses, including from --status; repeat or comma-separate",
            },
            priority: {
              type: "enum",
              values: TASK_PRIORITIES,
              repeatable: true,
              split: ",",
              aliases: ["priorities"],
              description:
                "Keep only these priorities; repeat the flag or pass a comma-separated list",
            },
            label: {
              type: "string",
              repeatable: true,
              split: ",",
              placeholder: "name",
              aliases: ["labels"],
              description:
                "Keep only tasks carrying these label names; repeat or comma-separate",
            },
            active: {
              type: "boolean",
              description: "Keep only tasks with a live agent thread",
            },
            "waiting-on-owner": { type: "boolean", description: "Keep only tasks waiting on you" },
            "plan-debt": { type: "boolean", description: "Keep only tasks in work without an approved plan" },
            search: {
              type: "string",
              placeholder: "query",
              aliases: ["query", "q"],
              description: "Match task key, title and description text",
            },
            sort: {
              type: "enum",
              values: TASK_SORTS,
              default: "manual",
              description: "Row order",
            },
            limit: {
              type: "integer",
              min: 1,
              max: TASKS_PAGE_MAX_LIMIT,
              default: TASKS_PAGE_DEFAULT_LIMIT,
              description: "Rows per page",
            },
            cursor: {
              type: "string",
              placeholder: "opaque",
              description:
                "Continue from a previous page's nextCursor with identical filters",
            },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              rejectExecutors(input.options);
              const project = await selectedProject(
                domain,
                ctx,
                input.options.project,
                false,
              );
              const projects = project ? [project] : await listProjects(domain);
              const labelById = await labelsForTaskList(domain, projects);
              const labelIds = input.options.label.map((name) => {
                const matches = [...labelById.values()].filter(
                  (label) =>
                    label.name.toLowerCase() === name.trim().toLowerCase(),
                );
                if (matches.length === 0) {
                  throw new CliError(`label not found: ${name}`, {
                    code: "label_not_found",
                  });
                }
                if (matches.length > 1 && !project) {
                  throw new CliError(
                    `label name exists in multiple projects; pass --project: ${name}`,
                    { code: "label_ambiguous" },
                  );
                }
                return matches[0]!.id;
              });
              if (input.options.archived && input.options["include-archived"]) throw new CliError("Use only one of --archived or --include-archived", { code: "invalid_value" });
              const excludedStatuses = new Set(input.options["exclude-status"]);
              const knownStatuses = new Set([...DEFAULT_TASK_STATUSES.map((status) => status.id), ...projects.flatMap((entry) => (entry.statuses ?? DEFAULT_TASK_STATUSES).map((status) => status.id))]);
              for (const value of [...input.options.status, ...excludedStatuses]) if (!knownStatuses.has(value)) throw new CliError(`Unknown task status: ${value}`, { code: "invalid_value" });
              const statuses = (
                input.options.status.length > 0
                  ? input.options.status
                  : [...new Set(projects.flatMap((entry) => (entry.statuses ?? DEFAULT_TASK_STATUSES).map((status) => status.id)))]
              ).filter((status) => !excludedStatuses.has(status));
              if (input.options.on && (input.options.from || input.options.to)) throw new CliError("Use --on or --from/--to", { code: "invalid_value" });
              if (input.options.latest !== undefined && input.options.sort !== "manual" && input.options.sort !== "newest") throw new CliError("--latest requires newest order", { code: "invalid_value" });
              const limit = input.options.latest ?? input.options.limit;
              const result = tasksRpcContract.listTasks.output.parse(
                await domain.listTasks(
                  tasksRpcContract.listTasks.input.parse({
                    progressKind: input.options["progress-kind"],
                    dateField: input.options["date-field"],
                    dateFrom: input.options.on ?? input.options.from,
                    dateTo: input.options.on ?? input.options.to,
                    archive: input.options.archived ? "archived" : input.options["include-archived"] ? "all" : "active",
                    projectId: project?.id,
                    type: input.options.type,
                    epicId: input.options.epic
                      ? (await resolveTask(domain, input.options.epic)).id
                      : undefined,
                    statuses:
                      input.options.status.length > 0 ||
                      excludedStatuses.size > 0
                        ? statuses
                        : undefined,
                    priorities:
                      input.options.priority.length > 0
                        ? input.options.priority
                        : undefined,
                    labelIds: labelIds.length > 0 ? labelIds : undefined,
                    activeOnly: input.options.active,
                    staleStatus: input.options["stale-status"],
                    waitingOnOwner: input.options["waiting-on-owner"],
                    planDebt: input.options["plan-debt"],
                    search: input.options.search,
                    sort: input.options.latest !== undefined ? "newest" : input.options.sort,
                    limit,
                    cursor: input.options.cursor,
                  }),
                ),
              );
              const metadata = (await domain.listTaskCardMeta({ taskIds: result.tasks.map((task) => task.id), skipStaleStatusFlags: true })).metadata;
              // The flags the page was selected with, not a second read at another instant.
              const flags = new Map(result.staleStatusFlags.map((row) => [row.taskId, row.flags]));
              const blockedBy = new Map(metadata.map(row => [row.taskId, row.blockedBy ?? []]));
              const advisories = new Map(metadata.map(row => [row.taskId, row.advisories ?? []]));
              const health = new Map(
                metadata.map(
                  (row) => [row.taskId, threadHealthJson(row.threadHealth)],
                ),
              );
              const counts = new Map((await domain.questionCounts({ taskIds: result.tasks.map(task => task.id) })).counts.map(row => [row.taskId, row]));
              const tasks = [];
              for (const task of result.tasks) {
                tasks.push({
                  ...task,
                  waitingOnOwner: counts.get(task.id)?.waitingOnOwner ?? false,
                  labels: task.labelIds.map(
                    (id) => labelById.get(id)?.name ?? id,
                  ),
                  agentsWorking: metadata.find((row) => row.taskId === task.id)?.taskThreads.length ?? 0,
                  threadHealth: health.get(task.id),
                  staleStatusFlags: flags.get(task.id) ?? [],
                  blockedBy: blockedBy.get(task.id) ?? [],
                  advisories: advisories.get(task.id) ?? [],
                });
              }
              if (input.options.json) {
                return JSON.stringify({
                  tasks,
                  nextCursor: result.nextCursor,
                  limit,
                });
              }
              const output = table(
                [
                  "KEY",
                  "STATUS",
                  "PRIORITY",
                  "DUE",
                  "TITLE",
                  "LABELS",
                  "AGENTS",
                  "STALE STATUS",
                  "BLOCKED BY",
                  "ADVISORIES",
                ],
                tasks.map((task) => [
                  task.key,
                  task.status,
                  task.priority,
                  task.dueDate ?? "-",
                  task.title,
                  task.labels.join(", ") || "-",
                  task.agentsWorking,
                  task.staleStatusFlags.join(", ") || "-",
                  task.blockedBy.map(blocker => blocker.key).join(", ") || "-",
                  task.advisories.map(item => item.kind === "merged-predecessor" ? `Check ${item.predecessor.key}: merged PR #${item.pr.number}` : item.kind === "plan-debt" ? "Plan debt" : "No live session").join("; ") || "-",
                ]),
                "No tasks.",
              );
              return result.nextCursor === null
                ? output
                : `${output}\n\nMore results are available. Re-run with the same filters and add: --limit ${limit} --cursor ${result.nextCursor}`;
            });
          },
        }),

        show: cliCommand({
          summary: "Show full task details",
          aliases: ["get"],
          suggestFor: ["view", "read", "info", "detail", "details", "describe"],
          positionals: [KEY_POSITIONAL],
          options: {
            brief: { type: "boolean", description: "Leave out comments, evidence records, question history and per-check PR details; counts stay" },
            comments: { type: "integer", min: 0, max: COMMENTS_PAGE_MAX, description: "Include only the latest N comments (default: none in text, all in JSON, or none with --brief)" },
            "role-guidance": { type: "boolean", description: "Print role guidance again for this session (human output only)" },
            "with-plan": { type: "boolean", description: "Print the full task plan after the description (JSON: plan.body); without it show lists only the plan's version and state" },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const project = await resolveProject(domain, task.projectId);
              const allLabels = await projectLabels(domain, project.id);
              const labelById = new Map(
                allLabels.map((label) => [label.id, label]),
              );
              const labels = task.labelIds
                .map((id) => labelById.get(id)!)
                .filter(Boolean);
              const subtasks = await listAllTasks(
                domain,
                tasksRpcContract.listTasks.input.parse({
                  archive: "all",
                  ...(task.type === "epic"
                    ? { epicId: task.id }
                    : { parentTaskId: task.id }),
                }),
              );
              const { taskThreads, retiredLeads, roleAvailability } = tasksRpcContract.listTaskThreads.output.parse(
                await domain.listTaskThreads(
                  tasksRpcContract.listTaskThreads.input.parse({
                    taskId: task.id,
                    ...(!input.options.json ? { roleAvailability: true } : {}),
                  }),
                ),
              );
              const comments = tasksRpcContract.listComments.output.parse(
                await domain.listComments(
                  tasksRpcContract.listComments.input.parse({
                    taskId: task.id,
                  }),
                ),
              ).comments;
              const { questions: stored } = await domain.listQuestions({
                taskId: task.id,
              });
              const questions = placeChecks(tasksRpcContract.listQuestions.output.parse({ questions: stored }).questions);
              const newestQuestion = newestOpenQuestion(questions, new Map(questions.filter((question) => question.heldBy || question.oracle?.state === "pending" || question.oracle?.state === "assigned").map((question) => [question.id, question.heldBy?.id ?? "oracle"])));
              // Owner action: a question Oracle holds is on the card but is not waited on from the owner.
              const waiting = waitingOnOwner(task, newestQuestion ? 1 : 0);
              const evidence = evidenceIndex(comments);
              const attachments = await listTaskAttachments(
                domain,
                task.id,
                comments,
              );
              const brief = input.options.brief === true;
              const keep = input.options.comments ?? (brief || !input.options.json ? 0 : comments.length);
              const shownComments = keep ? comments.slice(-keep) : [];
              const omittedComments = comments.length - shownComments.length;
              const shownQuestions = brief ? questions.map(({ history: _history, ...question }) => !isQuestionOpen(question) ? {
                id: question.id, prompt: question.prompt, kind: question.kind, askedByThread: question.askedByThread,
                ...(question.beyondDesign ? { beyondDesign: question.beyondDesign } : {}),
                ...(question.withdrawnAt ? {
                  withdrawnAt: question.withdrawnAt, withdrawnBy: question.withdrawnBy, withdrawReason: question.withdrawReason,
                } : {
                  answer: [...question.options.filter(option => question.selectedOptionIds.includes(option.id)).map(option => option.label), ...(question.answerText ? [question.answerText] : [])].join("; "),
                  answeredBy: question.answeredBy,
                }),
                updatedAt: question.updatedAt,
                ...(question.number !== undefined ? { number: question.number, state: question.state, round: question.round } : {}),
                verdict: question.verdict ?? null,
                ...(question.supersedes ? { supersedes: question.supersedes } : {}),
                ...(question.supersededBy ? { supersededBy: question.supersededBy, supersededAt: question.supersededAt } : {}),
                ...(question.supersedesTask ? { supersedesTask: question.supersedesTask } : {}),
                ...(question.supersededByTask ? { supersededByTask: question.supersededByTask } : {}),
              } : question) : questions;
              const latestCommentId = comments.at(-1)?.id ?? null;
              const cardMeta = (await domain.listTaskCardMeta({ taskIds: [task.id] })).metadata[0]!;
              const { pauses, automatic } = await domain.listPauses({ taskId: task.id });
              const activity = cardMeta.activity;
              const threadHealth = threadHealthJson(cardMeta.threadHealth);
              const { pullRequests, unavailableThreadIds } =
                tasksRpcContract.listTaskPullRequests.output.parse(
                  await domain.listTaskPullRequests(
                    tasksRpcContract.listTaskPullRequests.input.parse({
                      taskId: task.id,
                    }),
                  ),
                );
              const { links: allPrLinks, overlaps } = await domain.listPrLinks({ taskId: task.id });
              const { watch: commitWatch } = await domain.getCommitWatch({ taskId: task.id });
              const prLinks = brief
                ? allPrLinks.map((entry) => entry.snapshot ? { ...entry, snapshot: (({ checks: _checks, ...snapshot }) => snapshot)(entry.snapshot) } : entry)
                : allPrLinks;
              const dependencies = await domain.listTaskDependencies({ taskId: task.id });
              // With planning off the plan is not part of the card: no read of it, no summary, body or warning.
              const planning = project.planning ?? "off";
              const taskPlan = planningOn(project) ? (await domain.getTaskPlan({ taskId: task.id })).plan : null;
              const withPlan = input.options["with-plan"] === true;
              const triage = activeTriage(bb.storage.database(), task.id);
              // Advisory only: a new approval has a new time, so it no longer matches the edit's.
              const edit = store.tasks.getDescriptionEdit(task.id);
              const descriptionChanged = taskPlan && taskPlan.approvedVersion !== null && edit?.followedApproval && edit.followedApproval === taskPlan.approvedAt && inWorkNow(project, task.status)
                ? { approvedVersion: taskPlan.approvedVersion, editedBy: edit.editedBy, editedAt: edit.editedAt }
                : null;
              // A sub-task has no epic of its own: its parent's counts.
              const epicId = task.epicId ?? (task.parentTaskId ? (await resolveTask(domain, task.parentTaskId)).epicId : null);
              const epic = epicId ? await resolveTask(domain, epicId) : null;
              const hint = startHint(project, task, taskPlan, epic);
              const more: Record<string, string> = {};
              if (omittedComments) more.comments = `bb work-board comment list ${task.key} --kind user --kind agent --kind system`;
              if (brief && evidence.records.length) more.evidence = `bb work-board evidence ${task.key}`;
              if (brief && questions.some(q => !isQuestionOpen(q) || q.history?.length)) more.questions = `bb work-board question list ${task.key}`;
              if (brief && allPrLinks.some(link => link.snapshot && "checks" in link.snapshot)) more.checks = `bb work-board show ${task.key} --json --comments 0`;
              // The debt of the card now, with the reminders still owed: an unresolved one is visible here, not silent.
              const debtNow = openPlanDebt(bb.storage.database(), task.id);
              const planDebt = debtNow && { ...debtNow, pendingLookups: pendingLookupsOf(bb.storage.database(), task.id), notices: unsentNoticesOf(bb.storage.database(), task.id).map(({ trigger, destination, state, attempts, lastError }) => ({ trigger, destination, state, attempts, lastError })) };
              if (input.options.json) {
                return JSON.stringify({
                  prLinks,
                  overlaps,
                  ...(commitWatch ? { commitWatch } : {}),
                  planDebt,
                  pauses,
                  automaticPause: automatic,
                  task: { ...task, waitingOnOwner: waiting },
                  ...(cardMeta.queue ? { queue: cardMeta.queue } : {}),
                  ...(cardMeta.scheduledStart ? { scheduledStart: cardMeta.scheduledStart } : {}),
                  link: taskMarkdownLink(task.key),
                  startHint: hint,
                  planning,
                  ...(planning !== "off" ? { planWarning: planAdvisory(taskPlan, planningRequired(project) && task.type !== "epic") } : {}),
                  ...(descriptionChanged ? { descriptionChangedAfterApproval: descriptionChanged } : {}),
                  ...(withPlan ? { defectReport: defectReport(bb.storage.database(), task.id) } : {}),
                  plan: taskPlan ? { version: taskPlan.version, state: taskPlan.state, approvedVersion: taskPlan.approvedVersion, approvedAt: taskPlan.approvedAt, scopeChangedAt: taskPlan.scopeChangedAt, firstApprovedVersion: taskPlan.firstApprovedVersion, reviewer: taskPlan.reviewer, review: { paused: taskPlan.paused }, noteCounts: taskPlan.noteCounts, updatedAt: taskPlan.updatedAt, updatedBy: taskPlan.updatedBy.name, ...(withPlan ? { body: taskPlan.requested.body } : {}) } : null,
                  project,
                  labels,
                  subtasks: task.type === "epic" ? [] : subtasks,
                  ...(task.type === "epic" ? { epicTasks: subtasks } : {}),
                  attachments,
                  taskThreads,
                  retiredLeads,
                  threadHealth,
                  staleStatusFlags: cardMeta.staleStatusFlags,
                  activity,
                  advisories: cardMeta.advisories ?? [],
                  dependencies,
                  blocked: dependencies.blockedBy.some(blocker => blocker.status !== resolveRoles(project).done),
                  pullRequests,
                  pullRequestUnavailableThreadIds: unavailableThreadIds,
                  latestCommentId,
                  ...(Object.keys(more).length ? { more } : {}),
                  comments: shownComments,
                  commentCount: comments.length,
                  ...(omittedComments ? { commentsOmitted: omittedComments } : {}),
                  questions: shownQuestions,
                  ...(brief ? {} : { evidence: evidence.records }),
                  evidenceSummary: evidence.summary,
                  evidenceFlags: evidenceFlags(evidence.records, pullRequests, prLinks),
                });
              }
              // The deprecated `beyondDesign` stays in stored data and `--json`, and is left out of the text views, history included.
              const hideBeyondDesign = (key: string, value: unknown) => key === "beyondDesign" ? undefined : value;
              const questionText = brief ? shownQuestions.map(q => {
                if ("withdrawnAt" in q && q.withdrawnAt) return `${oneLine(q.prompt)} — ${withdrawalLine(q)}`;
                if (q.supersededBy) return `superseded by ${q.supersededBy}${"supersededByTask" in q && q.supersededByTask ? ` on ${q.supersededByTask.key}` : ""}: ${oneLine(q.prompt).slice(0, 160)}${"answer" in q && q.answer ? ` → ${oneLine(q.answer).slice(0, 160)}` : ""} (${q.id})`;
                const place = "number" in q && q.number != null ? `check ${q.number} (${({ confirmed: "approved", problem: "rejected" } as Record<string, string>)[q.state as string] ?? q.state}) ` : "";
                if ("answer" in q) return `✓ ${place}${oneLine(q.prompt).slice(0, 160)} → ${oneLine(q.answer).slice(0, 160)} (${q.id})`;
                return `${"heldBy" in q && q.heldBy ? `${heldLine(q)}\n` : ""}${JSON.stringify(q, hideBeyondDesign)}`;
              }).join("\n") : [JSON.stringify(shownQuestions, hideBeyondDesign, 2), ...questions.filter(q => q.withdrawnAt).map(withdrawalLine)].join("\n");
              const caller = ctx.threadId || process.env.BB_THREAD_ID;
              const guidance = caller ? getTaskRoleGuidance(bb, store, {
                taskId: task.id, caller, availability: roleAvailability?.[caller] ?? "unknown", reprint: input.options["role-guidance"],
              }) : null;
              return [
                ...(guidance ? [guidance.text] : []),
                ...(prLinks.length ? [`Git/PR links\n${prLinks.map(({link,snapshot,stale}) => `${link.repository}#${link.number} · ${link.role} · ${link.excluded ? "excluded" : snapshot?.state ?? "unchecked"} · CI ${snapshot?.ci ?? "unknown"}${stale ? " · stale" : ""}`).join("\n")}`] : []),
                detail([
                  ["Task", `${task.key} — ${task.title}`],
                  ["Link", taskMarkdownLink(task.key)],
                  ["Type", task.type],
                  [
                    "Epic",
                    task.epicId
                      ? (await resolveTask(domain, task.epicId)).key
                      : "-",
                  ],
                  ["ID", task.id],
                  ["Project", `${project.prefix} — ${project.name}`],
                  ["Status", task.status],
                  ["Automatic pause", automatic],
                  ...(commitWatch ? [["Commit", commitWatchText(commitWatch)] as const] : []),
                  ...(cardMeta.queue ? [["Queue", cardMeta.queue.kind === "start" ? `Project queue #${cardMeta.queue.position}, no lead${cardMeta.queue.waiting ? `, ${cardMeta.queue.waiting.detail}` : ""}` : `${(cardMeta.queue.lanePosition ?? cardMeta.queue.position) === 1 ? `Current for ${cardMeta.queue.threadId}, project queue #${cardMeta.queue.position}` : `Project queue #${cardMeta.queue.position}, waiting behind the current card of ${cardMeta.queue.threadId}`}${cardMeta.queue.waiting ? `, ${cardMeta.queue.waiting.detail}` : ""}`] as const] : []),
                  ...(cardMeta.scheduledStart ? [["Start", `${cardMeta.scheduledStart.state === "launched" ? `Launched ${cardMeta.scheduledStart.threadId}` : `Start ${cardMeta.scheduledStart.state}${cardMeta.scheduledStart.error ? `: ${cardMeta.scheduledStart.error}` : ""}`}, ${cardMeta.scheduledStart.mode === "spawn_gate" ? "Spawn Gate" : cardMeta.scheduledStart.agent ? describeAgent(cardMeta.scheduledStart.agent) : "preset"}, set by ${cardMeta.scheduledStart.setter}`] as const] : []),
                  ...pauses.map(pause => ["Paused", `${pause.reason}${pause.eventHappened ? `; ${EVENT_HAPPENED}` : pause.until ? `, until ${pause.until}` : ""}`] as const),
                  ["Blocked by", dependencies.blockedBy.map(blocker => `${blocker.key} (${blocker.status}${blocker.status === resolveRoles(project).done ? "; satisfied" : "; waiting for Done"})`).join(", ") || "-"],
                  ["Blocks", dependencies.blocks.map(dependent => `${dependent.key} (${dependent.status})`).join(", ") || "-"],
                  ["Related", dependencies.related.map(other => `${other.key} (${other.status})`).join(", ") || "-"],
                  ...(task.archivedAt ? [["Archived", task.archivedAt] as const] : []),
                  ["Priority", task.priority],
                  ["Due", task.dueDate ?? "-"],
                  ["Parent", task.parentTaskId ?? "-"],
                  [
                    "Labels",
                    labels.map((label) => label.name).join(", ") || "-",
                  ],
                  ["Plan", taskPlan ? `v${taskPlan.version} · ${taskPlan.state}${taskPlan.paused ? (taskPlan.pausedOnOracle ? " · waiting for Oracle" : " · waiting for the owner's decision") : ""}${taskPlan.noteCounts.open ? ` · ${taskPlan.noteCounts.open} open note${taskPlan.noteCounts.open === 1 ? "" : "s"}` : ""} · reviewer ${taskPlan.reviewer.threadId ?? "owner"} · bb work-board plan show ${task.key}` : planning === "off" ? "planning is off for this project" : "-"],
                  ...(descriptionChanged ? [["Description", `description edited after plan approval v${descriptionChanged.approvedVersion} · ${descriptionChanged.editedBy} · ${descriptionChanged.editedAt}`] as const] : []),
                  ...(triage ? [["Triage", triageLine(triage, task.planExemption?.active === true)] as const] : []),
                  ...(task.planExemption ? [["Plan exemption", `${task.planExemption.active ? "active" : "inactive"} · ${task.planExemption.reason} · @thread:${task.planExemption.byThreadId} · ${task.planExemption.at}`] as const] : []),
                  ["Created", task.createdAt],
                  ["Updated", task.updatedAt],
                ]),
                ...(cardMeta.advisories?.length ? [`Advisories\n${cardMeta.advisories.map(item => advisoryText(item) + (item.kind === "merged-predecessor" ? ` \n${item.pr.url}` : "")).join("\n")}`] : []),
                ...(activity ? [`Activity: ${activity.state ? ACTIVITY_LABELS[activity.state] : "No activity"}
${activity.diagnostics?.explanation ?? "Diagnostic details unavailable."}${activity.diagnostics && !activity.diagnostics.complete ? "\nWarning: session data is incomplete." : ""}
${activity.sessions.map((session) => `${ACTIVITY_LABELS[session.state]} · @thread:${session.threadId} · ${session.title}\n${session.diagnostics?.explanation ?? ""}${session.diagnostics ? `\nThread ${session.diagnostics.threadStatus ?? "unknown"}; runtime ${session.diagnostics.runtimeStatus ?? "unknown"}; focus ${session.diagnostics.focusedTaskKey ?? session.diagnostics.focusedTaskId ?? "none"}; turn ${session.diagnostics.turnId ?? "unknown"}; request ${session.diagnostics.requestId ?? "unknown"}; queue ${session.diagnostics.queueIds.join(", ") || "none"}; interactions ${session.diagnostics.interactionIds.join(", ") || "none"}` : ""}`).join("\n")}
${activity.diagnostics?.inactiveSessions.map((session) => `@thread:${session.threadId} · ${session.title} · ${session.reason}; excluded from current activity`).join("\n") ?? ""}`] : []),
                ...(activity?.diagnostics?.hasWorked ? [`Activity reports\n${comments.filter((comment) => comment.kind === "agent" && comment.threadId).slice(-5).map((comment) => `${comment.createdAt} · @thread:${comment.threadId} · comment ${comment.id}`).join("\n") || "Previous work is recorded; historical execution details were not retained."}`] : []),
                ...(waiting ? [`Waiting on you: ${newestQuestion?.prompt.split(/\r?\n/)[0] ?? "Question"}`] : []),
                ...(brief ? [`Report types:\n${listReportTypes(bb.storage.database(), project.id).types.map(t => `- ${t.kind}: ${t.when ?? "missing guidance"}; recipient: ${t.recipient === "up" ? "up (lead sends to manager, others to lead)" : t.recipient}`).join("\n") || "(none)"}`] : []),
                `Description\n${task.description || "(none)"}`,
                ...(planning !== "off" && planAdvisory(taskPlan, planningRequired(project) && task.type !== "epic") ? [`Plan warning\n${planAdvisory(taskPlan, planningRequired(project) && task.type !== "epic")}`] : []),
                ...(withPlan && taskPlan ? [`Plan v${taskPlan.version} (${taskPlan.state})\n${taskPlan.requested.body}`] : []),
                task.progressNote ? `Current state (updated ${task.progressUpdatedAt} by ${task.progressUpdatedBy})\n${task.progressNote}` : "Current state\n(none)",
                `${task.type === "epic" ? "Tasks in epic" : "Sub-tasks"}\n${table(
                  ["KEY", "STATUS", "PRIORITY", "TITLE"],
                  subtasks.map((subtask) => [
                    subtask.key,
                    subtask.status,
                    subtask.priority,
                    subtask.title,
                  ]),
                  "(none)",
                )}`,
                `Attachments\n${table(
                  ["ID", "NAME", "SIZE"],
                  attachments.map((attachment) => [
                    attachment.id,
                    attachment.fileName,
                    bytes(attachment.sizeBytes),
                  ]),
                  "(none)",
                )}`,
                `Attached threads\n${table(
                  ["THREAD", "ROLE", "STATUS", "PRESET", "TITLE"],
                  [
                    ...taskThreads.map((thread) => [
                      thread.threadId,
                      thread.role === "lead" ? (thread.historicalLead ? "Former lead" : "Active lead") : thread.role ?? "-",
                      thread.liveStatus,
                      thread.presetName,
                      thread.title,
                    ]),
                    ...retiredLeads.map(retiredLeadRow),
                  ],
                  "(none)",
                )}`,
                `Pull requests\n${table(
                  ["PR", "STATE", "TITLE", "URL"],
                  pullRequests.map((pullRequest) => [
                    `#${pullRequest.number}`,
                    pullRequest.state,
                    pullRequest.title,
                    pullRequest.url,
                  ]),
                  "(none)",
                )}${
                  unavailableThreadIds.length > 0
                    ? `\nPR lookup unavailable for: ${unavailableThreadIds.join(", ")}`
                    : ""
                }`,
                `Questions\n${questionText}`,
                brief ? `Evidence: ${evidence.records.length} record(s); \`bb work-board evidence ${task.key}\` lists them` : `Evidence\n${evidenceText(evidence)}`,
                !brief && input.options.comments === undefined
                  ? `Comments: ${comments.length}\nLatest comment: ${latestCommentId ?? "(none)"}\nRead with \`bb work-board comment list ${task.key} --preview --limit 20\` or \`bb work-board comment show <comment-id>\``
                  : `Comments\nLatest comment: ${latestCommentId ?? "(none)"}\n${commentsTable(shownComments)}${omittedComments ? `\n${omittedComments} of ${comments.length} comment(s) not shown; read them with \`bb work-board comment list ${task.key} --kind user --kind agent --kind system\`` : ""}`,
                ...Object.entries(more).filter(([part]) => part !== "comments").map(([part, command]) => `${part} omitted; read with \`${command}\``),
                ...(hint ? [`Next step\n${hint}`] : []),
              ].join("\n\n");
            });
          },
        }),

        update: cliCommand({
          summary: "Update task fields and labels",
          positionals: [KEY_POSITIONAL],
          options: {
            "requester-thread": {
              type: "string",
              description: "Removed: ask the owner with a task question",
              hidden: true,
            },
            executor: {
              type: "string",
              description: "Removed: ask the owner with a task question",
              hidden: true,
            },
            type: {
              type: "enum",
              values: TASK_TYPES,
              description: "Task or epic",
            },
            epic: {
              type: "string",
              placeholder: "key-or-id",
              description: "Epic from the same project",
            },
            status: {
              type: "string",
              placeholder: "status-id",
              aliases: ["state"],
              description:
                "Project workflow status id (project show --json lists them); the project's review status when implementation needs review, done when the criteria are met",
            },
            "dod-override-reason": { type: "string", description: "Reason for overriding unchecked Definition of done items" },
            "dod-authorization": { type: "string", description: "One-use manager authorization for the override" },
            priority: {
              type: "enum",
              values: TASK_PRIORITIES,
              description: "New priority",
            },
            title: {
              type: "string",
              aliases: ["name", "subject"],
              description: "New title",
            },
            description: {
              type: "string",
              placeholder: "markdown",
              aliases: ["body", "details", "text", "content"],
              description:
                "Replacement markdown description; use --description-file for long text",
            },
            "description-file": {
              type: "string",
              placeholder: "path",
              description:
                "Read the replacement description from this UTF-8 file on the invoking machine",
            },
            progress: { type: "string", description: "Replace the current state note (4 KB maximum)" },
            "progress-file": { type: "string", description: "Read current state from a UTF-8 file on the invoking machine" },
            "clear-progress": { type: "boolean", description: "Clear the current state note" },
            due: {
              type: "string",
              placeholder: "YYYY-MM-DD",
              aliases: ["due-date"],
              description: "New due date as a calendar date, YYYY-MM-DD",
            },
            "no-due": { type: "boolean", description: "Clear the due date" },
            parent: {
              type: "string",
              placeholder: "key-or-id",
              description:
                "New parent task key or id; tasks support at most one level of sub-tasks",
            },
            "no-epic": {
              type: "boolean",
              description: "Remove the task from its epic",
            },
            "no-parent": {
              type: "boolean",
              description: "Promote the task to the top level",
            },
            "add-label": {
              type: "string",
              repeatable: true,
              split: ",",
              placeholder: "name",
              description:
                "Existing label name to add; repeat or comma-separate",
            },
            "remove-label": {
              type: "string",
              repeatable: true,
              split: ",",
              placeholder: "name",
              description: "Label name to remove; repeat or comma-separate",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "at-most-one", options: ["progress", "progress-file", "clear-progress"] },
            {
              kind: "at-most-one",
              options: ["description", "description-file"],
            },
            { kind: "at-most-one", options: ["due", "no-due"] },
            { kind: "at-most-one", options: ["parent", "no-parent"] },
            { kind: "at-most-one", options: ["epic", "no-epic"] },

          ],
          run(input, ctx) {
            return guard(async () => {
              rejectExecutors(input.options);
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const dueDate = input.options.due;
              const noDue = input.options["no-due"];
              const parentAddress = input.options.parent;
              const noParent = input.options["no-parent"];
              const parent =
                parentAddress === undefined
                  ? undefined
                  : await resolveTask(domain, parentAddress);
              const descriptionFile = input.options["description-file"];
              if (input.options.machine && !descriptionFile && !input.options["progress-file"]) throw new CliError("--machine requires --description-file or --progress-file");
              const clientHostId =
                (descriptionFile !== undefined || input.options["progress-file"] !== undefined)
                  ? await resolveClientHostId(
                      bb,
                      domain,
                      input.options.machine,
                      ctx,
                    )
                  : undefined;
              const description = await readTextOption(
                bb,
                ctx,
                clientHostId,
                input.options.description,
                descriptionFile,
              );
              const progressNote = input.options["clear-progress"] ? null : await readTextOption(bb, ctx, clientHostId, input.options.progress, input.options["progress-file"]);
              const labels = await projectLabels(domain, task.projectId);
              const nextLabels = new Set(task.labelIds);
              for (const name of input.options["add-label"]) {
                nextLabels.add(resolveLabel(labels, name).id);
              }
              for (const name of input.options["remove-label"]) {
                nextLabels.delete(resolveLabel(labels, name).id);
              }
              const labelsChanged =
                input.options["add-label"].length > 0 ||
                input.options["remove-label"].length > 0;
              if (
                input.options.status === undefined &&
                input.options.priority === undefined &&
                input.options.title === undefined &&
                description === undefined &&
                progressNote === undefined &&
                dueDate === undefined &&
                !noDue &&
                parentAddress === undefined &&
                !noParent &&
                !labelsChanged &&
                input.options.executor === undefined &&
                input.options["requester-thread"] === undefined &&
                input.options.type === undefined &&
                input.options.epic === undefined &&
                !input.options["no-epic"]
              ) {
                throw new CliError("no task changes were provided", {
                  code: "no_changes",
                });
              }
              if (input.options["dod-override-reason"] && !input.options["dod-authorization"]) throw new CliError("DoD overrides require a manager authorization");
              const result = tasksRpcContract.updateTask.output.parse(
                await domain.updateTask(
                  tasksRpcContract.updateTask.input.parse({
                    taskId: task.id,
                    agentThreadId: ctx.threadId ?? null,
                    attachCaller: progressNote != null && ctx.threadId ? true : undefined,
                    type: input.options.type,
                    epicId: input.options["no-epic"]
                      ? null
                      : input.options.epic
                        ? (await resolveTask(domain, input.options.epic)).id
                        : undefined,
                    status: input.options.status,
                    dodOverrideReason: input.options["dod-override-reason"],
                    dodAuthorization: input.options["dod-authorization"],
                    priority: input.options.priority,
                    title: input.options.title,
                    description,
                    progressNote,
                    dueDate: noDue ? null : dueDate,
                    parentTaskId:
                      parentAddress === undefined && !noParent
                        ? undefined
                        : (parent?.id ?? null),
                    labelIds: labelsChanged ? [...nextLabels] : undefined,
                    authorName: progressNote !== undefined ? ctx.threadId ?? taskAuthor(ctx) : taskAuthor(ctx),
                  }),
                ),
              );
              const updated = unwrapTask(result);
              const closedThreads = result.ok ? result.closedThreads : undefined;
              const attach = {
                attached: result.ok && result.attached === true,
                warnings: result.ok && result.attachWarning ? [result.attachWarning.replace("attach KEY", `attach ${updated.key}`)] : [],
              };
              const closedBlock = closedThreads ? closedThreadsBlock(updated.key, closedThreads) : "";
              const roleHint = attach.attached && ctx.threadId ? leadRoleHint(updated, ctx.threadId) : undefined;
              return input.options.json
                ? JSON.stringify({
                    task: updated,
                    ...(attach.attached ? { attached: true } : {}),
                    ...(roleHint ? { roleHint } : {}),
                    ...(attach.warnings.length ? { warnings: attach.warnings } : {}),
                    ...(closedThreads ? { closedThreads } : {}),
                  })
                : { exitCode: 0, stdout: `Updated ${updated.key}  ${updated.title}${attach.attached ? `; attached ${ctx.threadId}` : ""}${closedBlock ? `\n${closedBlock}` : ""}${roleHint ? `\n${roleHint}` : ""}`, stderr: attach.warnings.join("\n") };
            });
          },
        }),

        move: cliCommand({
          summary: "Move a task and its sub-tasks to another project",
          description:
            "Moved tasks get new keys in the target project; their old keys keep resolving. Labels are matched by name in the target project and created there when missing. A sub-task moved on its own is detached from its parent.",
          positionals: [KEY_POSITIONAL],
          options: {
            project: REQUIRED_PROJECT_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const project = await requiredProject(
                domain,
                ctx,
                input.options.project,
              );
              const result = tasksRpcContract.moveTaskToProject.output.parse(
                await domain.moveTaskToProject(
                  tasksRpcContract.moveTaskToProject.input.parse({
                    taskId: task.id,
                    projectId: project.id,
                    agentThreadId: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                    authorName: taskAuthor(ctx),
                  }),
                ),
              );
              const moved = unwrapTask(result);
              if (input.options.json) {
                return JSON.stringify({ task: moved, previousKey: task.key });
              }
              return moved.key === task.key
                ? `${task.key} is already in ${project.prefix}`
                : `Moved ${task.key} to ${moved.key}  ${moved.title}`;
            });
          },
        }),

        "comment show": cliCommand({
          summary: "Read a full comment and its attachments",
          positionals: [{ name: "comment-id", description: "Comment ID from comment list", required: true }],
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const id = input.positionals["comment-id"]!.trim().toUpperCase();
              const stored = store.tasks.getComment(id);
              if (!stored) throw new CliError(`comment not found: ${id}`);
              const { comments } = await domain.listComments({ taskId: stored.taskId });
              const comment = comments.find(comment => comment.id === id)!;
              const { attachments } = await domain.listAttachments({ commentId: id });
              if (input.options.json) return JSON.stringify({ comment, attachments });
              return commentText(comment, attachments);
            });
          },
        }),

        "comment batch": cliCommand({
          summary: "Read several full comments of one task by ID",
          description: `Returns one result per --id in the requested order, with what comment show returns for each. An ID that is missing or belongs to another task is reported as unavailable. At most ${COMMENT_BATCH_MAX} --id values per call, repeats included.`,
          positionals: [KEY_POSITIONAL],
          options: {
            id: { type: "string", repeatable: true, placeholder: "comment-id", description: `Comment ID; repeat for each, at most ${COMMENT_BATCH_MAX}` },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const ids = input.options.id.map(id => id.trim().toUpperCase());
              if (!ids.length) throw new CliError("missing --id", { code: "missing_required" });
              if (ids.length > COMMENT_BATCH_MAX) throw new CliError(`at most ${COMMENT_BATCH_MAX} --id values per call, got ${ids.length}`, { code: "invalid_value" });
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const batch = await workBoardComments(bb, store, task.id, ids);
              if (input.options.json) return JSON.stringify(batch);
              return batch.results.map(result => result.available
                ? commentText(result.comment, result.attachments)
                : `ID  ${result.id}\nUnavailable: no such comment on ${task.key}`).join("\n\n---\n\n");
            });
          },
        }),

        "comment list": cliCommand({
          summary: "List a task's comments one page at a time, newest page first",
          positionals: [KEY_POSITIONAL],
          options: {
            limit: { type: "integer", min: 1, max: COMMENTS_PAGE_MAX, description: "Comments per page (default 20)" },
            cursor: { type: "string", description: "nextCursor from the previous page: comments older than that one" },
            after: { type: "string", description: "Only comments strictly newer than this comment ID" },
            preview: { type: "boolean", description: "Show a 200-character index; use comment show ID for full text and attachments" },
            kind: { type: "enum", values: ["user", "agent", "system"] as const, repeatable: true, description: "Only these comment kinds; default user and agent" },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const kinds: readonly string[] = input.options.kind.length ? input.options.kind : ["user", "agent"];
              const all = tasksRpcContract.listComments.output.parse(
                await domain.listComments({ taskId: task.id }),
              ).comments;
              const boundary = (option: "after" | "cursor", fallback: number) => {
                const id = input.options[option];
                if (!id) return fallback;
                const index = all.findIndex(comment => comment.id === id);
                if (index < 0) throw new CliError(`${option} not found: ${id}; restart without --${option}`);
                return index;
              };
              const window = all.slice(boundary("after", -1) + 1, boundary("cursor", all.length));
              const hiddenSystem = kinds.includes("system") ? 0 : window.filter(c => c.kind === "system").length;
              const comments = window.filter(comment => kinds.includes(comment.kind));
              const page = comments.slice(-(input.options.limit ?? 20));
              const nextCursor = comments.length > page.length ? page[0]!.id : null;
              const latestCommentId = all.at(-1)?.id ?? null;
              const previews = page.map(comment => ({
                id: comment.id, createdAt: comment.createdAt, kind: comment.kind,
                author: comment.threadTitle ?? comment.authorName,
                bytes: Buffer.byteLength(comment.body, "utf8"),
                preview: oneLine(comment.body).slice(0, 200),
                truncated: oneLine(comment.body).length > 200,
              }));
              const more: Record<string, string> = input.options.preview && page.length ? { comment: "bb work-board comment show <ID>" } : {};
              if (hiddenSystem) more.system = `bb work-board comment list ${task.key} --kind system${input.options.after ? ` --after ${input.options.after}` : ""}${input.options.cursor ? ` --cursor ${input.options.cursor}` : ""}`;
              if (input.options.json) return JSON.stringify({ comments: input.options.preview ? previews : page, total: comments.length, nextCursor, latestCommentId, hiddenSystem, ...(Object.keys(more).length ? { more } : {}) });
              const rendered = input.options.preview ? table(["ID", "TIME", "KIND", "AUTHOR", "SIZE", "PREVIEW"], previews.map(c => [c.id, c.createdAt, c.kind, c.author, bytes(c.bytes), c.preview]), "(none)") : commentsTable(page);
              return `${rendered}${nextCursor ? `\n\nOlder comments: add --cursor ${nextCursor}` : ""}${hiddenSystem ? `\n${hiddenSystem} system comment(s) hidden; read with \`${more.system}\`` : ""}${more.comment ? `\nFull comment and attachments: \`${more.comment}\`` : ""}`;
            });
          },
        }),

        decision: groupCommand("decision", "Manage decision comments", [["create", "Create a decision"], ["mark", "Mark a comment"], ["unmark", "Clear a mark"], ["list", "List decisions"], ["context", "Read compact context"]]),
        "decision create": cliCommand({
          summary: "Create a decision with manager authorization",
          positionals: [KEY_POSITIONAL],
          options: { body: { type: "string", description: "Decision text" }, "body-file": { type: "string", description: "File containing the decision" }, authorization: { type: "string", description: "Manager authorization" }, machine: MACHINE_OPTION, json: JSON_OPTION },
          constraints: [{ kind: "exactly-one", options: ["body", "body-file"] }, { kind: "requires", option: "machine", needs: ["body-file"] }],
          run(input, ctx) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const host = input.options["body-file"] !== undefined ? await resolveClientHostId(bb, domain, input.options.machine, ctx) : undefined;
            const body = await readTextOption(bb, ctx, host, input.options.body, input.options["body-file"]);
            if (body === undefined) throw new CliError("Missing decision body");
            const result = await writeDecision(bb, store, { taskId: task.id, operation: "create", body, authorization: input.options.authorization, owner: false });
            return input.options.json ? JSON.stringify(result) : `Saved decision ${result.comment.id}; delivery: ${result.delivery.outcome}${result.delivery.reason ? ` (${result.delivery.reason})` : ""}`;
          }); },
        }),
        "decision mark": cliCommand({
          summary: "Mark a comment as a decision",
          positionals: [KEY_POSITIONAL],
          options: { comment: { type: "string", required: true, description: "Comment ID" }, authorization: { type: "string", description: "Manager authorization" }, json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: input.options.comment, decision: true, authorization: input.options.authorization, owner: false });
            return input.options.json ? JSON.stringify(result) : `Saved decision ${result.comment.id}; delivery: ${result.delivery.outcome}${result.delivery.reason ? ` (${result.delivery.reason})` : ""}`;
          }); },
        }),
        "decision unmark": cliCommand({
          summary: "Clear a decision mark",
          positionals: [KEY_POSITIONAL],
          options: { comment: { type: "string", required: true, description: "Comment ID" }, authorization: { type: "string", description: "Manager authorization" }, json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = await writeDecision(bb, store, { taskId: task.id, operation: "set", commentId: input.options.comment, decision: false, authorization: input.options.authorization, owner: false });
            return input.options.json ? JSON.stringify(result) : `Cleared decision ${result.comment.id}; delivery: ${result.delivery.outcome}`;
          }); },
        }),
        "decision list": cliCommand({
          summary: "List marked decisions",
          positionals: [KEY_POSITIONAL], options: { json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = await domain.listDecisionComments({ taskId: task.id });
            return input.options.json ? JSON.stringify(result) : commentsTable(result.comments.map(comment => ({ ...comment, threadTitle: null, provider: null })));
          }); },
        }),
        "decision context": cliCommand({
          summary: "Read the latest decision and owner answer",
          positionals: [KEY_POSITIONAL], options: { json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = decisionContext(bb, store, task.id);
            return input.options.json ? JSON.stringify(result) : `Latest decision: ${result.latestDecision?.text ?? "(none)"}\nLatest owner answer: ${result.latestOwnerAnswer?.text ?? "(none)"}\nEarlier decisions: ${result.earlierDecisionCount}; earlier answers: ${result.earlierOwnerAnswerCount}\n${result.decisionHistoryCommand}\n${result.ownerAnswerHistoryCommand}`;
          }); },
        }),
        comment: cliCommand({
          summary: "Add a markdown comment to a task",
          positionals: [KEY_POSITIONAL],
          options: {
            kind: {
              type: "enum",
              values: EVIDENCE_KINDS,
              description:
                "Structured evidence kind; omitted for an ordinary comment",
            },
            pr: {
              type: "integer",
              min: 1,
              max: Number.MAX_SAFE_INTEGER,
              description: "Pull request number",
            },
            head: { type: "string", description: "Full git head SHA" },
            merge: { type: "string", description: "Full trunk merge SHA" },
            verdict: { type: "string", description: "Review or QA verdict" },
            thread: {
              type: "string",
              description: "bb thread id for review or QA; a review defaults to the calling session",
            },
            lens: { type: "string", description: "Review lens" },
            target: {
              type: "string",
              description: "QA target: local, development or localenv",
            },
            note: {
              type: "string",
              description: "Repository-relative findings note",
            },
            part: { type: "string", description: "Delivery part k/m" },
            run: { type: "string", description: "CI run id or URL" },
            env: { type: "string", description: "Deploy environment" },
            row: { type: "string", description: "Exempt obligation" },
            reason: { type: "string", description: "Exemption reason" },
            "owner-quote": {
              type: "string",
              description: "Owner waiver quote; requires --date",
            },
            date: {
              type: "string",
              description: "Owner waiver date YYYY-MM-DD",
            },
            body: {
              type: "string",
              placeholder: "markdown",
              aliases: ["message", "text", "content"],
              description:
                "Comment markdown; use --body-file for long text (exactly one of the two)",
            },
            "body-file": {
              type: "string",
              placeholder: "path",
              description:
                "Read the comment from this UTF-8 file on the invoking machine",
            },
            author: {
              type: "string",
              placeholder: "name",
              description:
                "Display name for the comment; defaults to the invoking thread or cli",
            },
            notify: {
              type: "boolean",
              description:
                "Deliver the comment to the thread that wrote the task's latest agent reply",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "exactly-one", options: ["body", "body-file"] },
            { kind: "requires", option: "machine", needs: ["body-file"] },
          ],
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const bodyFile = input.options["body-file"];
              const clientHostId =
                bodyFile !== undefined
                  ? await resolveClientHostId(
                      bb,
                      domain,
                      input.options.machine,
                      ctx,
                    )
                  : undefined;
              const body = await readTextOption(
                bb,
                ctx,
                clientHostId,
                input.options.body,
                bodyFile,
              );
              if (body === undefined) {
                throw new CliError("missing required --body or --body-file", {
                  code: "missing_required",
                });
              }
              if (!body.trim()) {
                throw new CliError("comment body must not be blank");
              }
              const evidenceFields = Object.fromEntries(
                [
                  "pr",
                  "head",
                  "merge",
                  "verdict",
                  "thread",
                  "lens",
                  "target",
                  "note",
                  "part",
                  "run",
                  "env",
                  "row",
                  "reason",
                  "date",
                ].flatMap((key) => {
                  const value =
                    input.options[key as keyof typeof input.options];
                  return value === undefined ? [] : [[key, value]];
                }),
              );
              if (input.options["owner-quote"] !== undefined)
                evidenceFields.ownerQuote = input.options["owner-quote"];
              if (!input.options.kind && Object.keys(evidenceFields).length > 0)
                throw new CliError("Evidence fields require --kind");
              // Only the calling session: the server's BB_THREAD_ID may name another one.
              if (input.options.kind === "review" && evidenceFields.thread === undefined) {
                if (!ctx.threadId)
                  throw new CliError("No calling session is known; pass --thread thr_… to name the reviewer");
                evidenceFields.thread = ctx.threadId;
              }
              const evidence = input.options.kind
                ? evidenceSchema.parse({
                    kind: input.options.kind,
                    ...evidenceFields,
                  })
                : undefined;
              let delivery: { outcome: string; targetThreadId: string | null; reason: string | null } | undefined;
              const comment = await createComment(bb, store, {
                taskId: task.id,
                kind: ctx.threadId ? "agent" : "user",
                authorName: input.options.author ?? taskAuthor(ctx),
                presetName: null,
                threadId: ctx.threadId ?? null,
                recordedByThread: ctx.threadId ?? process.env.BB_THREAD_ID ?? null,
                body,
                ...(evidence ? { evidence } : {}),
                notify: input.options.notify,
                awaitDelivery: true,
                onDelivery: (value) => { delivery = value; },
              });
              const recorder = ctx.threadId ?? process.env.BB_THREAD_ID ?? null;
              const proxy =
                evidence && (evidence.kind === "review" || evidence.kind === "qa") && evidence.thread !== recorder
                  ? `\nNote: recorded by ${recorder ?? "no thread"} for ${evidence.thread}; the Done gate counts it only when ${evidence.thread} records it itself.`
                  : "";
              return input.options.json
                ? JSON.stringify({ comment, ...(delivery ? { delivery } : {}) })
                : `Commented on ${task.key}  ${comment.id}${proxy}${delivery ? `\nDelivery: ${(delivery as { outcome: string; reason: string | null }).outcome}${(delivery as { reason: string | null }).reason ? ` (${(delivery as { reason: string }).reason})` : ""}` : ""}`;
            });
          },
        }),

        "report-types": cliCommand({
          summary: "List report types and guidance for a project",
          options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION },
          run(input, ctx) { return guard(async () => {
            const project = await requiredProject(domain, ctx, input.options.project);
            const result = listReportTypes(bb.storage.database(), project.id);
            return input.options.json ? JSON.stringify(result) : result.types.map(t => `${t.kind}: ${t.when ?? "missing guidance"}; recipient: ${t.recipient}${t.action ? `; what to do: ${t.action}` : ""}`).join("\n") || "No report types";
          }); },
        }),
        report: cliCommand({
          summary: "Report to configured card roles, or send an incident to the manager",
          positionals: [KEY_POSITIONAL],
          options: {
            kind: { type: "string", description: "Configured report type; list with report-types --project PREFIX" },
            incident: { type: "boolean", description: "Send an incident to the manager" },
            need: { type: "string", description: "Required for question and blocker" },
            body: { type: "string", aliases: ["message", "text", "content"], description: "Report Markdown" },
            "body-file": { type: "string", description: "Read the report from a UTF-8 file" },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "exactly-one", options: ["body", "body-file"] },
            { kind: "exactly-one", options: ["kind", "incident"] },
            { kind: "requires", option: "machine", needs: ["body-file"] },
          ],
          run(input, ctx) { return guard(async () => {
            const threadId = ctx.threadId ?? process.env.BB_THREAD_ID;
            if (!threadId) throw new CliError("report must run inside a bb thread", { code: "missing_thread" });
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const bodyFile = input.options["body-file"];
            const clientHostId = bodyFile !== undefined ? await resolveClientHostId(bb, domain, input.options.machine, ctx) : undefined;
            const body = await readTextOption(bb, ctx, clientHostId, input.options.body, bodyFile);
            if (!body?.trim()) throw new CliError("report body must not be blank");
            const result = await reportToParent(bb, store, { taskId: task.id, threadId, kind: input.options.kind ?? "incident", incident: input.options.incident, body, need: input.options.need });
            const attach = await attachCardSession(task.id, threadId);
            const text = result.receipts.map(r => `${r.role}: ${r.outcome} (${r.reason})${r.threadId ? ` @thread:${r.threadId}` : ""}`).join("\n");
            return { exitCode: result.failed ? 1 : 0, stdout: input.options.json ? JSON.stringify({ ...result, ...attach }) : text, stderr: attach.warnings.join("\n") };
          }); },
        }),

        "report-log": cliCommand({
          summary: "Show delivery journal for a card",
          positionals: [KEY_POSITIONAL],
          options: { limit: { type: "integer", min: 1, max: 100, description: "Maximum entries" }, cursor: { type: "integer", min: 1, max: 2147483647, description: "Continue before this entry" }, json: JSON_OPTION },
          run(input) { return guard(async () => {
            const task = await resolveTask(domain, input.positionals["key-or-id"]);
            const result = await domain.reportLog({ taskId: task.id, limit: input.options.limit ?? 50, cursor: input.options.cursor });
            return input.options.json ? JSON.stringify(result) : result.entries.map(r => `${r.id} ${r.createdAt} ${r.targetRole} ${r.outcome} ${r.reason}`).join("\n") + (result.nextCursor ? `\nNext cursor: ${result.nextCursor}` : "");
          }); },
        }),

        children: cliCommand({
          summary: "Show your child threads, their cards and each card's current state note",
          options: {
            thread: {
              type: "string",
              placeholder: "thr_...",
              description: "Parent thread to inspect; defaults to the invoking thread",
            },
            all: {
              type: "boolean",
              description: "Include Done and Canceled cards, hidden by default",
            },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const parent = input.options.thread ?? ctx.threadId ?? process.env.BB_THREAD_ID;
              if (!parent)
                throw new CliError("children needs --thread outside a bb thread", { code: "missing_thread" });
              const result = await childrenCards(bb, store, parent, input.options.all ?? false);
              if (input.options.json) return JSON.stringify(result);
              if (!result.children.length) return `No open child threads under ${parent}`;
              return result.children.map((child) => [
                `${child.threadId}  ${child.status}  ${child.title ?? ""}`,
                ...(child.cards.length ? child.cards.map((card) =>
                  `  ${card.key}  ${card.status}  ${card.progressNote ? `state ${card.progressUpdatedAt}: ${oneLine(card.progressNote).slice(0, 200)}` : "no state note"}`)
                  : [child.hiddenFinishedCards ? "  (no open cards)" : "  (no linked cards)"]),
                ...(child.hiddenFinishedCards ? [`  +${child.hiddenFinishedCards} Done/Canceled (--all)`] : []),
              ].join("\n")).join("\n") + (result.truncated ? "\nOnly the first 200 children are shown." : "") + "\nFull notes: add --json";
            });
          },
        }),

        label: groupCommand("label", "Create, list, rename, or delete project labels", [
          ["create", "Create a label in a project"],
          ["list", "List a project's labels"],
          ["rename", "Rename a label"],
          ["delete", "Delete a label"],
        ]),
        "label create": cliCommand({
          summary: "Create a project label",
          options: {
            project: REQUIRED_PROJECT_OPTION,
            name: { type: "string", required: true, description: "Label name" },
            color: {
              type: "string",
              default: DEFAULT_LABEL_COLOR,
              description: "Label color name",
            },
            json: JSON_OPTION,
          },
          unexpectedPositionalHint: "the label name belongs in --name <name>.",
          run(input, ctx) {
            return guard(async () => {
              const project = await requiredProject(
                domain,
                ctx,
                input.options.project,
              );
              const result = tasksRpcContract.createLabel.output.parse(
                await domain.createLabel(
                  tasksRpcContract.createLabel.input.parse({
                    projectId: project.id,
                    name: input.options.name,
                    color: input.options.color,
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Created label ${result.label.name}  ${result.label.id}`;
            });
          },
        }),
        "label list": cliCommand({
          summary: "List a project's labels",
          options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION },
          run(input, ctx) {
            return guard(async () => {
              const project = await requiredProject(
                domain,
                ctx,
                input.options.project,
              );
              const labels = await projectLabels(domain, project.id);
              return input.options.json
                ? JSON.stringify({ labels })
                : table(
                    ["NAME", "COLOR", "ID"],
                    labels.map((label) => [label.name, label.color, label.id]),
                    "No labels.",
                  );
            });
          },
        }),
        "label rename": cliCommand({
          summary: "Rename a project label, keeping it on its cards",
          positionals: [{ name: "name-or-id", description: "Label name or its ULID", required: true }],
          options: { project: REQUIRED_PROJECT_OPTION, name: { type: "string", required: true, description: "New label name" }, json: JSON_OPTION },
          run(input, ctx) {
            return guard(async () => {
              const project = await requiredProject(domain, ctx, input.options.project);
              const labels = await projectLabels(domain, project.id);
              const label = resolveLabel(labels, input.positionals["name-or-id"]);
              const result = tasksRpcContract.updateLabel.output.parse(await domain.updateLabel(tasksRpcContract.updateLabel.input.parse({ labelId: label.id, name: input.options.name })));
              return input.options.json ? JSON.stringify(result) : `Renamed label ${label.name} to ${result.label.name}`;
            });
          },
        }),
        "label delete": cliCommand({
          summary: "Delete a project label",
          positionals: [
            {
              name: "name-or-id",
              description: "Label name or its ULID",
              required: true,
            },
          ],
          options: { project: REQUIRED_PROJECT_OPTION, json: JSON_OPTION },
          run(input, ctx) {
            return guard(async () => {
              const project = await requiredProject(
                domain,
                ctx,
                input.options.project,
              );
              const label = resolveLabel(
                await projectLabels(domain, project.id),
                input.positionals["name-or-id"],
              );
              const result = tasksRpcContract.deleteLabel.output.parse(
                await domain.deleteLabel(
                  tasksRpcContract.deleteLabel.input.parse({
                    labelId: label.id,
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify({ ...result, label })
                : `Deleted label ${label.name}`;
            });
          },
        }),

        attachment: groupCommand(
          "attachment",
          "Add, download, list, or remove task attachments",
          [
            ["add", "Attach a file to a task or comment"],
            ["get", "Download an attachment to a path"],
            ["list", "List a task's attachments"],
            ["remove", "Remove an attachment"],
          ],
        ),
        "attachment add": cliCommand({
          summary: "Attach a file to a task or comment",
          description:
            "File paths are read from the invoking machine: the thread's machine inside an agent thread, otherwise the server's.",
          positionals: [
            {
              name: "key-or-comment-id",
              description:
                "Task key such as ABC-12, a task ULID, or a comment ULID",
              required: true,
            },
          ],
          options: {
            file: {
              type: "string",
              required: true,
              placeholder: "path",
              aliases: ["path", "attach"],
              description: "Source file to upload, at most 25 MB",
            },
            name: {
              type: "string",
              description: "Stored file name; defaults to the source basename",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const ownerAddress = input.positionals["key-or-comment-id"];
              const sourcePath = resolve(
                ctx.cwd ?? process.cwd(),
                input.options.file,
              );
              const normalizedOwner = ownerAddress.trim().toUpperCase();
              const comment = ULID_PATTERN.test(normalizedOwner)
                ? store.tasks.getComment(normalizedOwner)
                : undefined;
              if (ULID_PATTERN.test(normalizedOwner) && !comment) {
                throw new CliError(`comment not found: ${ownerAddress}`, {
                  code: "comment_not_found",
                });
              }
              const owner = comment
                ? { commentId: comment.id }
                : { taskId: (await resolveTask(domain, ownerAddress)).id };
              const clientHostId = await resolveClientHostId(
                bb,
                domain,
                input.options.machine,
                ctx,
              );
              const content = await readAttachmentSource(
                bb,
                clientHostId,
                sourcePath,
              );
              const attachment = await saveAttachmentFromBytes(
                store.tasks,
                content,
                {
                  ...owner,
                  fileName:
                    input.options.name ?? attachmentFileName(sourcePath),
                },
              );
              publishAttachmentChanged(bb, store.tasks, attachment);
              return input.options.json
                ? JSON.stringify({
                    attachment,
                    url: attachmentDownloadUrl(attachment.id),
                  })
                : `Added attachment ${attachment.fileName}  ${attachment.id}`;
            });
          },
        }),
        "attachment get": cliCommand({
          summary: "Download an attachment to a path",
          description:
            "The file is written on the invoking machine: the thread's machine inside an agent thread, otherwise the server's.",
          positionals: [
            {
              name: "attachment-id",
              description: "Attachment ULID from bb work-board attachment list",
              required: true,
            },
          ],
          options: {
            out: {
              type: "string",
              required: true,
              placeholder: "path",
              short: "o",
              aliases: ["output", "to"],
              description:
                "Destination path; missing parent directories are created",
            },
            machine: MACHINE_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const outPath = resolve(
                ctx.cwd ?? process.cwd(),
                input.options.out,
              );
              const clientHostId = await resolveClientHostId(
                bb,
                domain,
                input.options.machine,
                ctx,
              );
              const { attachment, content } = await readAttachmentContent(
                store.tasks,
                input.positionals["attachment-id"],
              );
              await writeClientFile(bb, clientHostId, outPath, content);
              return input.options.json
                ? JSON.stringify({ attachment, out: outPath })
                : `Saved ${attachment.fileName}  ${outPath}`;
            });
          },
        }),
        "attachment list": cliCommand({
          summary: "List a task's attachments",
          positionals: [KEY_POSITIONAL],
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const comments = tasksRpcContract.listComments.output.parse(
                await domain.listComments(
                  tasksRpcContract.listComments.input.parse({
                    taskId: task.id,
                  }),
                ),
              ).comments;
              const attachments = await listTaskAttachments(
                domain,
                task.id,
                comments,
              );
              return input.options.json
                ? JSON.stringify({ task, attachments })
                : table(
                    ["ID", "NAME", "TYPE", "SIZE"],
                    attachments.map((attachment) => [
                      attachment.id,
                      attachment.fileName,
                      attachment.mime,
                      bytes(attachment.sizeBytes),
                    ]),
                    "No attachments.",
                  );
            });
          },
        }),
        "attachment remove": cliCommand({
          summary: "Remove an attachment",
          positionals: [
            {
              name: "attachment-id",
              description: "Attachment ULID from bb work-board attachment list",
              required: true,
            },
          ],
          options: {
            "remove-references": {
              type: "boolean",
              description:
                "Also strip the attachment's links from the task description",
            },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const attachmentId = input.positionals["attachment-id"];
              const result = tasksRpcContract.deleteAttachment.output.parse(
                await domain.deleteAttachment(
                  tasksRpcContract.deleteAttachment.input.parse({
                    attachmentId: attachmentId.trim(),
                    removeDescriptionReferences:
                      input.options["remove-references"],
                  }),
                ),
              );
              if (!result.ok) throw new CliError(result.error.message);
              if (!result.deleted) {
                throw new CliError(`attachment not found: ${attachmentId}`, {
                  code: "attachment_not_found",
                });
              }
              return input.options.json
                ? JSON.stringify({
                    deleted: true,
                    attachment: result.attachment,
                  })
                : `Removed attachment ${result.attachment.fileName}  ${result.attachment.id}`;
            });
          },
        }),

        preset: groupCommand(
          "preset",
          "List, show, create, update, or delete dispatch presets",
          [
            ["list", "List dispatch presets"],
            ["show", "Show one preset"],
            ["create", "Create a preset"],
            ["update", "Update a preset"],
            ["delete", "Delete a preset"],
          ],
        ),
        "preset list": cliCommand({
          summary: "List dispatch presets",
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const presets = await listPresets(domain);
              return input.options.json
                ? JSON.stringify({ presets })
                : table(
                    [
                      "NAME",
                      "PROVIDER",
                      "MODEL",
                      "REASONING",
                      "SERVICE TIER",
                      "PERMISSION",
                      "ENVIRONMENT",
                      "BASE BRANCH",
                      "MACHINE",
                      "BUILTIN",
                      "ID",
                    ],
                    presets.map((preset) => [
                      preset.name,
                      preset.providerId,
                      preset.modelId,
                      preset.reasoningLevel,
                      preset.serviceTier ?? "-",
                      preset.permissionMode,
                      presetEnvironmentLabel(preset),
                      preset.baseBranch ?? "-",
                      preset.machineId ?? "-",
                      preset.builtin ? "yes" : "no",
                      preset.id,
                    ]),
                    "No presets.",
                  );
            });
          },
        }),
        "preset show": cliCommand({
          summary: "Show one dispatch preset",
          positionals: [
            {
              name: "name-or-id",
              description: "Preset name (case-insensitive) or its ULID",
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const preset = resolvePreset(
                await listPresets(domain),
                input.positionals["name-or-id"],
              );
              return input.options.json
                ? JSON.stringify({ preset })
                : detail([
                    ["Name", preset.name],
                    ["Provider", preset.providerId],
                    ["Model", preset.modelId],
                    ["Reasoning", preset.reasoningLevel],
                    ["Service tier", preset.serviceTier ?? "-"],
                    ["Permission", preset.permissionMode],
                    ["Environment", presetEnvironmentLabel(preset)],
                    ["Base branch", preset.baseBranch ?? "-"],
                    ["Machine", preset.machineId ?? "-"],
                    ["Instructions", preset.instructions || "-"],
                    ["Built in", preset.builtin ? "yes" : "no"],
                    ["ID", preset.id],
                  ]);
            });
          },
        }),
        "preset create": cliCommand({
          summary: "Create a dispatch preset",
          options: {
            name: {
              type: "string",
              required: true,
              description: "Preset name shown in dispatch menus",
            },
            provider: {
              type: "string",
              required: true,
              placeholder: "id",
              description: "Provider id such as codex or claude-code",
            },
            model: {
              type: "string",
              required: true,
              placeholder: "id",
              description: "Model id as the provider spells it",
            },
            reasoning: {
              type: "string",
              required: true,
              placeholder: "level",
              description: "Reasoning level id the model lists",
            },
            permission: {
              type: "enum",
              values: PRESET_PERMISSION_MODES,
              required: true,
              description: "Permission mode for the dispatched thread",
            },
            "service-tier": {
              type: "string",
              placeholder: "tier",
              description:
                "Service tier id the provider lists for the model, such as default or fast",
            },
            "clear-service-tier": {
              type: "boolean",
              description: "Leave the preset without a service tier",
            },
            environment: {
              type: "enum",
              values: PRESET_ENVIRONMENTS,
              default: "project-default",
              description:
                "Where the thread runs; --base-branch and --machine require worktree",
            },
            "base-branch": {
              type: "string",
              placeholder: "branch",
              description: "Branch new worktrees start from",
            },
            machine: {
              type: "string",
              placeholder: "id-or-name",
              description: "Enrolled machine that hosts the worktree",
            },
            instructions: {
              type: "string",
              placeholder: "text",
              description: "Extra instructions added after the task context and report-back contract of every dispatch",
            },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const environmentKind = presetEnvironmentKind(
                input.options.environment,
                "project-default",
              );
              const baseBranch = input.options["base-branch"];
              const machine = input.options.machine;
              validatePresetTargetOptions({
                environmentKind,
                baseBranch,
                machine,
              });
              const result = tasksRpcContract.createPreset.output.parse(
                await domain.createPreset(
                  tasksRpcContract.createPreset.input.parse({
                    name: input.options.name,
                    providerId: input.options.provider,
                    modelId: input.options.model,
                    reasoningLevel: input.options.reasoning,
                    serviceTier:
                      presetServiceTier(
                        input.options["service-tier"],
                        input.options["clear-service-tier"],
                      ) ?? null,
                    permissionMode: input.options.permission,
                    environmentKind,
                    baseBranch: baseBranch ?? null,
                    machineId:
                      machine === undefined
                        ? null
                        : await resolveMachineId(domain, machine),
                    instructions: input.options.instructions ?? "",
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Created preset ${result.preset.name}  ${result.preset.id}`;
            });
          },
        }),
        "preset update": cliCommand({
          summary: "Update a dispatch preset",
          positionals: [
            {
              name: "name-or-id",
              description: "Preset name (case-insensitive) or its ULID",
              required: true,
            },
          ],
          options: {
            name: { type: "string", description: "New preset name" },
            provider: {
              type: "string",
              placeholder: "id",
              description: "Provider id such as codex or claude-code",
            },
            model: {
              type: "string",
              placeholder: "id",
              description: "Model id as the provider spells it",
            },
            reasoning: {
              type: "string",
              placeholder: "level",
              description: "Reasoning level id the model lists",
            },
            permission: {
              type: "enum",
              values: PRESET_PERMISSION_MODES,
              description: "Permission mode for the dispatched thread",
            },
            "service-tier": {
              type: "string",
              placeholder: "tier",
              description:
                "Service tier id the provider lists for the model, such as default or fast",
            },
            "clear-service-tier": {
              type: "boolean",
              description: "Leave the preset without a service tier",
            },
            environment: {
              type: "enum",
              values: PRESET_ENVIRONMENTS,
              description:
                "Where the thread runs; switching to project-default clears --base-branch and --machine",
            },
            "base-branch": {
              type: "string",
              placeholder: "branch",
              description: "Branch new worktrees start from",
            },
            machine: {
              type: "string",
              placeholder: "id-or-name",
              description: "Enrolled machine that hosts the worktree",
            },
            instructions: {
              type: "string",
              placeholder: "text",
              description: "Extra instructions added after the task context and report-back contract of every dispatch",
            },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const preset = resolvePreset(
                await listPresets(domain),
                input.positionals["name-or-id"],
              );
              const environmentOption = input.options.environment;
              const environmentKind = presetEnvironmentKind(
                environmentOption,
                preset.environmentKind,
              );
              const baseBranch = input.options["base-branch"];
              const machine = input.options.machine;
              validatePresetTargetOptions({
                environmentKind,
                baseBranch,
                machine,
              });
              const result = tasksRpcContract.updatePreset.output.parse(
                await domain.updatePreset(
                  tasksRpcContract.updatePreset.input.parse({
                    presetId: preset.id,
                    name: input.options.name,
                    providerId: input.options.provider,
                    modelId: input.options.model,
                    reasoningLevel: input.options.reasoning,
                    serviceTier: presetServiceTier(
                      input.options["service-tier"],
                      input.options["clear-service-tier"],
                    ),
                    permissionMode: input.options.permission,
                    environmentKind:
                      environmentOption === undefined
                        ? undefined
                        : environmentKind,
                    baseBranch:
                      environmentOption !== undefined &&
                      environmentKind === "project-default"
                        ? null
                        : baseBranch,
                    machineId:
                      environmentOption !== undefined &&
                      environmentKind === "project-default"
                        ? null
                        : machine === undefined
                          ? undefined
                          : await resolveMachineId(domain, machine),
                    instructions: input.options.instructions,
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify(result)
                : `Updated preset ${result.preset.name}  ${result.preset.id}`;
            });
          },
        }),
        "preset delete": cliCommand({
          summary: "Delete a dispatch preset",
          positionals: [
            {
              name: "name-or-id",
              description: "Preset name (case-insensitive) or its ULID",
              required: true,
            },
          ],
          options: { json: JSON_OPTION },
          run(input) {
            return guard(async () => {
              const preset = resolvePreset(
                await listPresets(domain),
                input.positionals["name-or-id"],
              );
              const result = tasksRpcContract.deletePreset.output.parse(
                await domain.deletePreset(
                  tasksRpcContract.deletePreset.input.parse({
                    presetId: preset.id,
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify({ ...result, preset })
                : `Deleted preset ${preset.name}`;
            });
          },
        }),

        dispatch: cliCommand({
          summary: "Dispatch a task using a preset or to an existing thread",
          aliases: ["delegate"],
          suggestFor: ["start", "run", "spawn"],
          positionals: [KEY_POSITIONAL],
          options: {
            preset: {
              type: "string",
              placeholder: "name-or-id",
              description:
                "Dispatch preset name or id; run bb work-board preset list to see them",
            },
            thread: {
              type: "string",
              placeholder: "thread-id",
              description:
                "Existing thread to receive the task; use instead of --preset",
            },
            instructions: {
              type: "string",
              placeholder: "text",
              aliases: ["extra-instructions"],
              description: "Extra instructions for this dispatch only",
            },
            "no-parent": {
              type: "boolean",
              description:
                "With --preset, do not parent the new thread to the invoking thread",
            },
            "parent-notifications": {
              type: "string",
              placeholder: "auto|stuck|off",
              choices: ["auto", "stuck", "off"],
              description:
                "With --preset, which child turn outcomes wake the parent (default: bb default)",
            },
            json: JSON_OPTION,
          },
          constraints: [
            {
              kind: "at-most-one",
              options: ["no-parent", "parent-notifications"],
            },
          ],
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              if (
                Boolean(input.options.thread) === Boolean(input.options.preset)
              ) {
                throw new CliError(
                  "Specify exactly one of --preset or --thread",
                );
              }
              if (input.options.thread) {
                const result = await delegationHandlers(
                  bb,
                  store,
                ).delegateToThread(
                  delegationRpcContract.delegateToThread.input.parse({
                    taskId: task.id,
                    threadId: input.options.thread,
                    extraInstructions: input.options.instructions,
                  }),
                );
                return input.options.json
                  ? JSON.stringify({ task, ...result })
                  : result.threadId;
              }
              const preset = resolvePreset(
                await listPresets(domain),
                input.options.preset!,
              );
              const result = delegationRpcContract.delegate.output.parse(
                await delegationHandlers(bb, store).delegate(
                  delegationRpcContract.delegate.input.parse({
                    taskId: task.id,
                    presetId: preset.id,
                    extraInstructions: input.options.instructions,
                    parentThreadId: input.options["no-parent"]
                      ? undefined
                      : (ctx.threadId ?? process.env.BB_THREAD_ID),
                    parentNotifications: input.options["parent-notifications"],
                  }),
                ),
              );
              return input.options.json
                ? JSON.stringify({ task, preset, ...result })
                : result.threadId;
            });
          },
        }),

        attach: cliCommand({
          summary: "Attach an existing agent thread to a task",
          positionals: [KEY_POSITIONAL],
          options: {
            thread: {
              type: "string",
              placeholder: "thread-id",
              aliases: ["thread-id"],
              description:
                "Thread to attach; defaults to BB_THREAD_ID or the invoking thread",
            },
            role: { ...ROLE_OPTION, description: "Role for an authorized attach. Without a grant, attach first and assign the role on the card." },
            authorization: AUTHORIZATION_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              if (input.options.authorization !== undefined && input.options.role === undefined) throw new CliError("--authorization applies to --role", { code: "invalid_option" });
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const threadId = resolveInvokingThreadId(
                input.options.thread,
                ctx,
              );
              const planWarning = createPlanStore(bb.storage.database(), store.tasks).advisoryFor(task);
              // Read before the attach: a repeated attach changes nothing and gets no hint.
              const mayHint = input.options.role === undefined && threadId === (ctx.threadId ?? process.env.BB_THREAD_ID) && !store.tasks.getTaskThreadByThreadId(task.id, threadId);
              // A CLI caller is a client: --role carries no authority of its own, only a manager's authorization does.
              const result =
                delegationRpcContract.taskThreadsAttach.output.parse(
                  await delegationHandlers(bb, store).taskThreadsAttach(
                    delegationRpcContract.taskThreadsAttach.input.parse({
                      taskId: task.id,
                      threadId,
                      ...(input.options.role !== undefined ? { role: input.options.role } : {}),
                      ...(input.options.authorization !== undefined ? { authorization: input.options.authorization } : {}),
                    }),
                    { experimental_caller: { kind: "client" }, path: "manager CLI" },
                  ),
                );
              const roleHint = mayHint ? leadRoleHint(task, threadId) : undefined;
              return input.options.json
                ? JSON.stringify({ task, ...result, ...(input.options.role !== undefined ? { role: input.options.role } : {}), planWarning, ...(roleHint ? { roleHint } : {}) })
                : `Attached ${result.threadId} to ${task.key}${input.options.role !== undefined ? ` as ${input.options.role}` : ""}${planWarning ? `\n${planWarning}` : ""}${roleHint ? `\n${roleHint}` : ""}`;
            });
          },
        }),

        detach: cliCommand({
          summary: "Detach an agent thread from a task",
          positionals: [KEY_POSITIONAL],
          options: {
            thread: {
              type: "string",
              placeholder: "thread-id",
              aliases: ["thread-id"],
              description:
                "Thread to detach; defaults to BB_THREAD_ID or the invoking thread",
            },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const threadId = resolveInvokingThreadId(
                input.options.thread,
                ctx,
              );
              const result =
                delegationRpcContract.taskThreadsDetach.output.parse(
                  await delegationHandlers(bb, store).taskThreadsDetach(
                    delegationRpcContract.taskThreadsDetach.input.parse({
                      taskId: task.id,
                      threadId,
                    }),
                  ),
                );
              return input.options.json
                ? JSON.stringify({ task, ...result })
                : `Detached ${result.threadId} from ${task.key}`;
            });
          },
        }),

        threads: cliCommand({
          summary: "List agent threads attached to a task, optionally only those holding one role",
          positionals: [KEY_POSITIONAL],
          options: {
            role: { type: "string", placeholder: "role", description: "Only the attachments holding exactly this role key (a removed key included)" },
            json: JSON_OPTION,
          },
          run(input) {
            return guard(async () => {
              const task = await resolveTask(
                domain,
                input.positionals["key-or-id"],
              );
              const result = tasksRpcContract.listTaskThreads.output.parse(
                await domain.listTaskThreads(
                  tasksRpcContract.listTaskThreads.input.parse({
                    taskId: task.id,
                    ...(!input.options.json ? { roleAvailability: true } : {}),
                    ...(input.options.role !== undefined ? { role: input.options.role } : {}),
                  }),
                ),
              );
              if (input.options.json) return JSON.stringify({ task, taskThreads: result.taskThreads, retiredLeads: result.retiredLeads, ...(result.oracleSessions ? { oracleSessions: result.oracleSessions } : {}) });
              const catalog = sessionRoleCatalog(bb.storage.database(), task.projectId);
              // The slot's holder and a replaced lead are named from the stored fact, never from a title; a key the catalog dropped says so separately.
              const roleText = (thread: { role: string | null; historicalLead: boolean; threadId: string }) => {
                if (thread.role === null) return rolelessLabel(result.roleAvailability?.[thread.threadId]);
                const base = thread.role === "lead" ? (thread.historicalLead ? "Former lead" : "Active lead") : thread.role;
                return isActiveRole(catalog, thread.role) ? base : `${base} (retired)`;
              };
              const count = result.taskThreads.filter((thread) => thread.role === null && result.roleAvailability?.[thread.threadId] === "live").length;
              const rows = table(
                ["THREAD", "ROLE", "STATUS", "PRESET", "TITLE"],
                [
                  ...result.taskThreads.map((thread) => [thread.threadId, roleText(thread), thread.liveStatus, thread.presetName, thread.title]),
                  ...result.retiredLeads.map(retiredLeadRow),
                  ...(result.oracleSessions ?? []).map((session) => {
                    const name = ORACLE_NAMES[session.role === UI_ORACLE_ROLE ? "ui" : "decision"];
                    return [session.threadId, name, session.endedAt === null ? "open" : "ended", "-", `${name} · ${task.key}`];
                  }),
                ],
                input.options.role !== undefined ? `No attached threads with the role ${input.options.role}.` : "No attached threads.",
              );
              return count ? `${rolelessSummary(count)}\n${rows}` : rows;
            });
          },
        }),

        "threads set-role": cliCommand({
          summary: "Correct or clear the role of an attached session (manager, with an authorization)",
          description: "Needs the project manager's one-use authorization for exactly this change, prepared with the work_board_authorize_session_role_change tool. The owner uses the role picker on the card.",
          positionals: [KEY_POSITIONAL],
          options: {
            thread: { type: "string", placeholder: "thread-id", aliases: ["thread-id"], description: "Attached session to change; defaults to BB_THREAD_ID or the invoking thread" },
            role: ROLE_OPTION,
            clear: { type: "boolean", description: "Clear the role instead of setting one" },
            authorization: AUTHORIZATION_OPTION,
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              if ((input.options.role === undefined) === !input.options.clear) throw new CliError("give exactly one of --role ROLE or --clear", { code: "invalid_option" });
              if (!input.options.authorization) throw new CliError("--authorization is required: prepare one with the work_board_authorize_session_role_change tool", { code: "missing_required" });
              const task = await resolveTask(domain, input.positionals["key-or-id"]);
              const threadId = resolveInvokingThreadId(input.options.thread, ctx);
              const result = delegationRpcContract.setTaskThreadRole.output.parse(
                await delegationHandlers(bb, store).setTaskThreadRole(
                  delegationRpcContract.setTaskThreadRole.input.parse({ taskId: task.id, threadId, role: input.options.clear ? null : input.options.role, authorization: input.options.authorization }),
                  { experimental_caller: { kind: "client" }, path: "manager CLI" },
                ),
              );
              return input.options.json
                ? JSON.stringify({ task, ...result })
                : `${result.taskThread.threadId} on ${task.key}: role ${result.taskThread.role ?? "cleared"}`;
            });
          },
        }),

        "seed-demo": cliCommand({
          summary:
            "Create sample folders, projects, labels, tasks, and comments",
          options: {
            yes: {
              type: "boolean",
              description: "Confirm writing sample data into this workspace",
            },
            json: JSON_OPTION,
          },
          run(input, ctx) {
            return guard(async () => {
              if (!input.options.yes) {
                throw new CliError(
                  "seed-demo creates sample data; re-run with --yes",
                  { code: "confirmation_required" },
                );
              }
              const result = await seedDemo(domain, ctx.projectId);
              return input.options.json
                ? JSON.stringify(result)
                : detail([
                    ["Folders", result.foldersCreated],
                    ["Projects", result.projectsCreated],
                    ["Labels", result.labelsCreated],
                    ["Tasks", result.tasksCreated],
                    ["Comments", result.commentsCreated],
                    ["BB project", result.linkedBbProjectId ?? "-"],
                  ]);
            });
          },
        }),
      },
  });
  bb.cli.register({
    ...cli,
    run: (argv, ctx) => cli.run(asksForSchedule(argv) ? ["schedule", ...(argv.includes("--json") ? ["--json"] : [])] : argv, ctx),
  });
}
import { defectReport } from "../plans/defect";
