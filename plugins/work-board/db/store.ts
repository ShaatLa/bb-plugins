import { normalizeReportKind } from "../config/report-notifications";
import { freezesDod, transitionDod } from "../dod/lifecycle";
import { dodEnabled } from "../dod/setting";
import { createDod } from "../dod/store";
import { completionClass, dodCompletionRefusal, dodContext, DodIncomplete } from "../dod/completion";
import { readDod } from "../dod/store";
import { revokeDodCheckGrants, revokeDodOverrideGrants } from "../dod/grants";
import { workerAttachmentSql } from "../activity/qualification";
import { OPEN_QUESTION_SQL } from "../shared/questions";
import { NOT_ITERATION_QUESTION } from "./iteration-questions";
import { WAITING_ON_OWNER, NEWEST_UNANSWERED } from "./waiting-on-owner";
import { removeTriage } from "../triage/store";
import { ARRAY_ROLES, isNotStarted, resolveRoles, SINGLE_ROLES } from "../shared/status-roles.js";
import { roleIsNullable, rolesPointingTo } from "../shared/status-delete.js";
import { effectiveInProgressStatus, ensurePlanningStatus, getWorkflowPolicy, inPositionZone, inWorkNow, inWorkZone, isClosedStatus, planningStatusOf, settlePlanFlags, usableStartTarget, withPlanningStatus, workflowPolicySchema, type WorkflowPolicy } from "../shared/workflow-policy.js";
import { recordPlanDebtEvent, syncPlanDebt, syncProjectPlanDebt } from "../plan-debt/store";
import { prIdentity, prLinkSchema } from "../shared/git-sync";
import { createClosureStore } from "../closure/store";
import { stopCommitWatch } from "../git-sync/commit-stop";
import { leaveQueue, notifyStartQueueAttachmentChanged, onStatusChange as queueStatusChange } from "../queue/store";
import { epicTasksInWork, prSettled, projectPolicies, queuedWaiting, staleRows } from "../attention/observe";
import { closeTaskOccurrences } from "../attention/ledger";
import { endPauses } from "../pause/store";
import { exemptionViews, planExemptionActive, removeExemption, type PlanExemptionView } from "../plan-exemption/record.js";
import { archiveSettingSchema, maxPlanIterationsSchema, ownerLanguageSchema, autoArchiveAfterDaysSchema, planExemptionPolicySchema, planningSchema, leadIdleMinutesSchema, maxAgentCommentKbSchema, planningOn } from "../shared/project-settings";
import { taskDateFiltersSchema } from "../shared/task-dates.js";
import {
  DEFAULT_TASK_STATUSES,
  statusLabel,
  taskStatusesSchema,
  type TaskStatusDefinition,
} from "../shared/statuses.js";
import { createHash, randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  assertNoSecrets,
  assertNoSecretsInValue,
} from "../shared/secret-guard.js";
import { evidenceSchema } from "../shared/contract.js";
import { noPlanCreateRefusal, noPlanGateRefusal, planGateRefusal, type PlanState } from "../shared/plan.js";
import { initializeTasksSchema } from "./schema";
import { assertNotOracleSession } from "./oracle-routes";
import {
  TASK_SORTS,
  TASKS_PAGE_DEFAULT_LIMIT,
  TASKS_PAGE_MAX_LIMIT,
  type TaskSort,
} from "../shared/pagination.js";
import {
  ISO_DATE_PATTERN,
  PROJECT_PREFIX_PATTERN,
  presetPermissionModeSchema,
  presetReasoningLevelSchema,
  presetServiceTierSchema,
} from "../shared/contract.js";
import type {
  Attachment,
  Comment,
  CreateAttachmentInput,
  CreateCommentInput,
  CreateFolderInput,
  CreateLabelInput,
  CreatePresetInput,
  CreateProjectInput,
  CreateTaskInput,
  DeleteFolderResult,
  Folder,
  Label,
  ListTasksFilters,
  ListTasksPage,
  MoveTaskToProjectResult,
  Preset,
  PresetEnvironmentKind,
  Project,
  Task,
  TaskLabel,
  RetiredLead,
  TaskThread,
  TaskThreadLiveStatus,
  UpdateAttachmentInput,
  UpdateCommentInput,
  UpdateFolderInput,
  UpdateLabelInput,
  UpdatePresetInput,
  UpdateProjectInput,
  StatusLog,
  UpdateTaskInput,
  UpdateTaskPositionInput,
  UpsertTaskThreadInput,
} from "./types";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
type SqlParameter = string | number;
const COMMENT_KINDS: readonly Comment["kind"][] = ["user", "agent", "system"];
type CommentRange = { after?: string | undefined; before?: string | undefined };

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const POSITION_STEP = 1_024;
const MIN_POSITION_GAP = 0.000_001;

interface FolderRow {
  id: string;
  name: string;
  parent_folder_id: string | null;
  created_at: string;
}

interface ProjectRow {
  workflow_policy: string | null;
  auto_archive_after_days: string | null;
  lead_idle_minutes: number;
  max_agent_comment_kb: number;
  max_plan_iterations: number | null;
  owner_language: string;
  archive_reviewer_on_approval: string;
  plan_exemption_policy: string;
  planning: string | null;
  plan_flags_initialized: number;
  planning_changed_at: string | null;
  planning_previous: string | null;
  statuses: string | null;
  id: string;
  name: string;
  prefix: string;
  next_task_number: number;
  color: string;
  folder_id: string | null;
  linked_bb_project_id: string | null;
  created_at: string;
}

interface TaskRow {
  archived_at: string | null;
  id: string;
  project_id: string;
  number: number;
  project_prefix: string;
  title: string;
  description: string;
  progress_note: string | null;
  progress_kind: string | null;
  progress_updated_at: string | null;
  progress_updated_by: string | null;
  status: Task["status"];
  priority: Task["priority"];
  due_date: string | null;
  parent_task_id: string | null;
  type: Task["type"];
  epic_id: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

interface TaskPageRow extends TaskRow {
  cursor_date: string;
  cursor_priority: number;
  cursor_due_null: number;
  cursor_due_date: string;
  cursor_project_id: string;
  cursor_status: string;
  cursor_position: number;
  cursor_id: string;
}

interface TaskListRevisionRow {
  revision: number;
}

interface LabelRow {
  id: string;
  project_id: string;
  name: string;
  color: string;
}

interface TaskLabelRow {
  task_id: string;
  label_id: string;
}

interface CommentRow {
  decision: number;
  evidence: string | null;
  id: string;
  task_id: string;
  kind: Comment["kind"];
  author_name: string;
  preset_name: string | null;
  thread_id: string | null;
  body: string;
  notified_count: number;
  created_at: string;
}

interface AttachmentRow {
  id: string;
  task_id: string | null;
  comment_id: string | null;
  file_name: string;
  mime: string;
  size_bytes: number;
  blob_path: string;
  is_image: number;
  created_at: string;
}

interface TaskThreadRow {
  id: string;
  task_id: string;
  thread_id: string;
  preset_name: string;
  title: string;
  live_status: TaskThreadLiveStatus;
  attached_at: string;
  updated_at: string;
  role: string | null;
  historical_lead: number;
}

interface PresetRow {
  id: string;
  name: string;
  provider_id: string;
  model_id: string;
  reasoning_level: string;
  service_tier: string | null;
  permission_mode: string;
  environment_kind: PresetEnvironmentKind;
  base_branch: string | null;
  machine_id: string | null;
  instructions: string;
  builtin: number;
  created_at: string;
}

const taskCursorSchema = z
  .object({
    version: z.literal(1),
    revision: z.number().int().nonnegative(),
    query: z.string().length(43),
    sort: z.enum(TASK_SORTS),
    key: z
      .object({
        date: z.string().default(""),
        priority: z.number().int().min(0).max(5),
        dueNull: z.number().int().min(0).max(1),
        dueDate: z.string(),
        projectId: z.string(),
        status: z.string(),
        position: z.number().finite(),
        id: z.string(),
      })
      .strict(),
  })
  .strict();

type TaskCursor = z.infer<typeof taskCursorSchema>;

export class TaskEpicError extends Error {}

export class TasksPageCursorError extends Error {
  constructor(
    readonly code: "invalid_cursor" | "cursor_query_mismatch" | "stale_cursor",
    message: string,
  ) {
    super(message);
    this.name = "TasksPageCursorError";
  }
}

function normalizedFilterValues(values: readonly string[] | undefined) {
  return values === undefined ? null : [...new Set(values)].sort();
}

function taskQueryFingerprint(
  filters: ListTasksFilters,
  sort: TaskSort,
): string {
  const normalized = JSON.stringify({
    archive: filters.archive ?? "all",
    ...(filters.dateField ? { dateField: filters.dateField } : {}),
    ...(filters.dateFrom ? { dateFrom: filters.dateFrom } : {}),
    ...(filters.dateTo ? { dateTo: filters.dateTo } : {}),
    projectId: filters.projectId ?? null,
    ...(filters.progressKind ? { progressKind: normalizeReportKind(filters.progressKind) } : {}),
    statuses: normalizedFilterValues(filters.statuses),
    excludeStatuses: normalizedFilterValues(filters.excludeStatuses),
    priorities: normalizedFilterValues(filters.priorities),
    labelIds: normalizedFilterValues(filters.labelIds),
    activeOnly: filters.activeOnly === true,
    ...(filters.staleStatus ? { staleStatus: true } : {}),
    ...(filters.waitingOnOwner ? { waitingOnOwner: true } : {}),
    ...(filters.planDebt ? { planDebt: true } : {}),
    parentTaskId:
      filters.parentTaskId === undefined
        ? { specified: false, value: null }
        : { specified: true, value: filters.parentTaskId },
    type: filters.type ?? null,
    epicId:
      filters.epicId === undefined
        ? { specified: false }
        : { value: filters.epicId },
    search: filters.search?.trim() || null,
    sort,
  });
  return createHash("sha256").update(normalized).digest("base64url");
}

function decodeTaskCursor(value: string): TaskCursor {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    const result = taskCursorSchema.safeParse(parsed);
    if (result.success) return result.data;
  } catch {}
  throw new TasksPageCursorError(
    "invalid_cursor",
    "invalid task-list cursor; start again without --cursor",
  );
}

function encodeTaskCursor(cursor: TaskCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

let lastUlidMs = -1;
let lastUlidRandom = 0n;

export function createUlid(now = Date.now()): string {
  let random: bigint;
  if (now === lastUlidMs) {
    random = lastUlidRandom + 1n;
  } else {
    random = 0n;
    for (const byte of randomBytes(10)) random = (random << 8n) | BigInt(byte);
  }
  lastUlidMs = now;
  lastUlidRandom = random;
  let value = (BigInt(now) << 80n) | random;

  let id = "";
  for (let index = 0; index < 26; index += 1) {
    id = ULID_ALPHABET[Number(value & 31n)] + id;
    value >>= 5n;
  }
  return id;
}

function nowIso(): string {
  return new Date().toISOString();
}

function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} must not be empty`);
  return trimmed;
}

function validatePrefix(prefix: string): string {
  if (!PROJECT_PREFIX_PATTERN.test(prefix)) {
    throw new Error(
      "Project prefix must be uppercase alphanumeric, start with a letter, and contain at most 10 characters",
    );
  }
  return prefix;
}

function validateDueDate(dueDate: string | null): string | null {
  if (dueDate === null) return null;
  if (!ISO_DATE_PATTERN.test(dueDate)) {
    throw new Error("dueDate must be an ISO date in YYYY-MM-DD format");
  }
  const parsed = new Date(`${dueDate}T00:00:00.000Z`);
  if (
    Number.isNaN(parsed.valueOf()) ||
    parsed.toISOString().slice(0, 10) !== dueDate
  ) {
    throw new Error("dueDate must be a valid calendar date");
  }
  return dueDate;
}

function validateLinkedBbProjectId(id: string | null): string | null {
  if (id !== null && !id.startsWith("proj_")) {
    throw new Error("linkedBbProjectId must be a bb proj_* id");
  }
  return id;
}

function validateThreadId(id: string): string;
function validateThreadId(id: null): null;
function validateThreadId(id: string | null): string | null;
function validateThreadId(id: string | null): string | null {
  if (id !== null && !id.startsWith("thr_")) {
    throw new Error("threadId must be a bb thr_* id");
  }
  return id;
}

function validateBlobPath(blobPath: string): string {
  const path = requireNonEmpty(blobPath, "Attachment blobPath");
  const segments = path.split(/[\\/]/);
  if (
    path.startsWith("/") ||
    path.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    segments.includes("..")
  ) {
    throw new Error(
      "Attachment blobPath must be relative to the plugin data directory",
    );
  }
  return path;
}

function folderFromRow(row: FolderRow): Folder {
  return {
    id: row.id,
    name: row.name,
    parentFolderId: row.parent_folder_id,
    createdAt: row.created_at,
  };
}

function projectFromRow(row: ProjectRow): Project {
  return {
    ...(row.workflow_policy == null ? {} : { workflowPolicy: workflowPolicySchema.parse(JSON.parse(row.workflow_policy)) }),
    autoArchiveAfterDays: autoArchiveAfterDaysSchema.parse(row.auto_archive_after_days ?? "off"),
    leadIdleMinutes: leadIdleMinutesSchema.parse(row.lead_idle_minutes),
    maxAgentCommentKb: maxAgentCommentKbSchema.parse(row.max_agent_comment_kb),
    maxPlanIterations: maxPlanIterationsSchema.parse(row.max_plan_iterations),
    ownerLanguage: ownerLanguageSchema.parse(row.owner_language),
    archiveReviewerOnApproval: archiveSettingSchema.parse(row.archive_reviewer_on_approval),
    planExemptionPolicy: planExemptionPolicySchema.parse(row.plan_exemption_policy ?? "off"),
    planning: planningSchema.parse(row.planning ?? "off"),
    planFlagsInitialized: row.plan_flags_initialized === 1,
    planningChangedAt: row.planning_changed_at,
    planningPrevious: row.planning_previous === null ? null : planningSchema.parse(row.planning_previous),
    statuses:
      row.statuses == null
        ? DEFAULT_TASK_STATUSES.map((status) => ({ ...status }))
        : taskStatusesSchema.parse(JSON.parse(row.statuses)),
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    nextTaskNumber: row.next_task_number,
    color: row.color,
    folderId: row.folder_id,
    linkedBbProjectId: row.linked_bb_project_id,
    createdAt: row.created_at,
  };
}

/** A card without its texts: the empty ones are selected under the same names, the stored ones stay in SQLite. */
const LIST_ROW_COLUMNS = `t.id, t.archived_at, t.project_id, t.number, t.title, '' AS description, NULL AS progress_note, t.progress_kind, t.progress_updated_at,
  t.progress_updated_by, t.status, t.priority, t.due_date, t.parent_task_id, t.type, t.epic_id, t.position, t.created_at, t.updated_at`;

function taskFromRow(row: TaskRow): Task {
  return {
    id: row.id,
    archivedAt: row.archived_at,
    projectId: row.project_id,
    number: row.number,
    key: `${row.project_prefix}-${row.number}`,
    title: row.title,
    description: row.description,
    progressNote: row.progress_note,
    progressKind: row.progress_kind ?? null,
    progressUpdatedAt: row.progress_updated_at,
    progressUpdatedBy: row.progress_updated_by,
    status: row.status,
    priority: row.priority,
    dueDate: row.due_date,
    parentTaskId: row.parent_task_id,
    type: row.type,
    epicId: row.epic_id,
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function labelFromRow(row: LabelRow): Label {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    color: row.color,
  };
}

function taskLabelFromRow(row: TaskLabelRow): TaskLabel {
  return { taskId: row.task_id, labelId: row.label_id };
}

function commentFromRow(row: CommentRow): Comment {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    authorName: row.author_name,
    presetName: row.preset_name,
    threadId: row.thread_id,
    body: row.body,
    ...(row.decision ? { decision: true as const } : {}),
    ...(row.evidence
      ? { evidence: evidenceSchema.parse(JSON.parse(row.evidence)) }
      : {}),
    notifiedCount: row.notified_count,
    createdAt: row.created_at,
  };
}

function attachmentFromRow(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    taskId: row.task_id,
    commentId: row.comment_id,
    fileName: row.file_name,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    blobPath: row.blob_path,
    isImage: row.is_image === 1,
    createdAt: row.created_at,
  };
}

interface RetiredLeadRow {
  id: string;
  task_id: string;
  thread_id: string;
  preset_name: string;
  title: string;
  attached_at: string;
  retired_at: string;
  reason: RetiredLead["reason"];
}

function retiredLeadFromRow(row: RetiredLeadRow): RetiredLead {
  return { id: row.id, taskId: row.task_id, threadId: row.thread_id, presetName: row.preset_name, title: row.title, attachedAt: row.attached_at, retiredAt: row.retired_at, reason: row.reason, role: "lead", historicalLead: true };
}

function taskThreadFromRow(row: TaskThreadRow): TaskThread {
  return {
    id: row.id,
    taskId: row.task_id,
    threadId: row.thread_id,
    presetName: row.preset_name,
    title: row.title,
    liveStatus: row.live_status,
    attachedAt: row.attached_at,
    updatedAt: row.updated_at,
    role: row.role ?? null,
    historicalLead: row.historical_lead === 1,
  };
}

function presetFromRow(row: PresetRow): Preset {
  return {
    id: row.id,
    name: row.name,
    providerId: row.provider_id,
    modelId: row.model_id,
    reasoningLevel: presetReasoningLevelSchema.parse(row.reasoning_level),
    serviceTier:
      row.service_tier === null
        ? null
        : presetServiceTierSchema.parse(row.service_tier),
    permissionMode: presetPermissionModeSchema.parse(row.permission_mode),
    environmentKind: row.environment_kind,
    baseBranch: row.base_branch,
    machineId: row.machine_id,
    instructions: row.instructions,
    builtin: row.builtin === 1,
    createdAt: row.created_at,
  };
}

function validatePresetEnvironment(input: {
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
}): {
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
} {
  const baseBranch =
    input.baseBranch === null
      ? null
      : requireNonEmpty(input.baseBranch, "Preset baseBranch");
  const machineId =
    input.machineId === null
      ? null
      : requireNonEmpty(input.machineId, "Preset machineId");
  if (
    input.environmentKind === "project-default" &&
    (baseBranch !== null || machineId !== null)
  ) {
    throw new Error(
      "Preset baseBranch and machineId require environmentKind new-worktree",
    );
  }
  return { environmentKind: input.environmentKind, baseBranch, machineId };
}

export function escapeLike(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

export function createTasksStore(db: PluginDatabase, log: (message: string) => void = () => {}) {
  let dodMeter: ((taskId: string) => void) | undefined;
  initializeTasksSchema(db, log);
  const closures = createClosureStore(db);
  // Closures written by the current writes. They are handed to the listener only after the outermost commit; a rollback
  // drops the ones added inside it, and a closure row a raw rollback took with it is found missing by the listener.
  const pendingClosures: string[] = [];
  let cancellationListener: ((taskId: string) => void) | null = null;
  let closureListener: ((closureId: string) => void) | null = null;
  let closureScopes = 0;
  function drainClosures(): void {
    if (db.inTransaction) { setTimeout(drainClosures, 0); return; }
    for (let id = pendingClosures.shift(); id !== undefined; id = pendingClosures.shift()) {
      try { closureListener?.(id); } catch { /* the listener reports its own failures */ }
    }
  }
  /** Runs one write (or one whole transaction) and dispatches its closures after the outermost commit, now or in a microtask. */
  function closureScope<T>(run: () => T, defer = false): T {
    const mark = pendingClosures.length;
    closureScopes++;
    let done = false;
    try {
      const result = run();
      done = true;
      return result;
    } finally {
      closureScopes--;
      if (!done) pendingClosures.length = Math.min(pendingClosures.length, mark);
      else if (closureScopes === 0 && pendingClosures.length) { if (defer) queueMicrotask(drainClosures); else drainClosures(); }
    }
  }
  // Epic moves written by the current writes; like closures they are published after the outermost commit, and a
  // record whose comment row a rollback took away is dropped.
  type EpicMove = { epicId: string; commentId: string; projectId: string };
  const pendingEpicMoves: EpicMove[] = [];
  let epicMoveListener: ((move: EpicMove) => void) | null = null;
  function flushEpicMoves(): void {
    if (db.inTransaction) { setTimeout(flushEpicMoves, 0); return; }
    for (const move of pendingEpicMoves.splice(0)) {
      if (!db.prepare("SELECT 1 FROM comments WHERE id=?").get(move.commentId)) continue;
      try { epicMoveListener?.(move); } catch { /* the listener reports its own failures */ }
    }
  }
  /** The write moved a card between open and closed: closing records a closure, reopening ends the current one. */
  function trackClosure(task: Task, status: string, closerThreadId: string | null | undefined, source?: Project): void {
    if (status === task.status) return;
    const project = requireProject(task.projectId);
    // A deletion move reads the old status under the project as it was; the new status under the project as it is.
    const was = isClosedStatus(source ?? project, task.status);
    const now = isClosedStatus(project, status);
    // Closing ends Oracle's authority over the card's questions in the same write; the saved answer and its provenance stay.
    if (!was && now) db.prepare("UPDATE oracle_routes SET state='released', reason='card_closed', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE task_id=? AND state<>'released'").run(task.id);
    if (!was && now) { db.prepare("UPDATE tasks SET pending_report_id=NULL WHERE id=?").run(task.id); stopCommitWatch(db, task.id, "closed"); }
    if (!was && now) pendingClosures.push(closures.open(task.id, closerThreadId ?? null));
    else if (was && !now) closures.reopen(task.id);
  }

  const getFolderRow = db.prepare<[string], FolderRow>(
    "SELECT * FROM folders WHERE id = ?",
  );
  const getProjectRow = db.prepare<[string], ProjectRow>(
    "SELECT * FROM projects WHERE id = ?",
  );
  const taskSelect = `
    SELECT t.*, p.prefix AS project_prefix
    FROM tasks t
    JOIN projects p ON p.id = t.project_id
  `;
  const getTaskRow = db.prepare<[string], TaskRow>(
    `${taskSelect} WHERE t.id = ?`,
  );
  const getLabelRow = db.prepare<[string], LabelRow>(
    "SELECT * FROM labels WHERE id = ?",
  );
  const getCommentRow = db.prepare<[string], CommentRow>(
    "SELECT * FROM comments WHERE id = ?",
  );
  const getAttachmentRow = db.prepare<[string], AttachmentRow>(
    "SELECT * FROM attachments WHERE id = ?",
  );
  const getTaskThreadRow = db.prepare<[string], TaskThreadRow>(
    "SELECT * FROM task_threads WHERE id = ?",
  );
  const getPresetRow = db.prepare<[string], PresetRow>(
    "SELECT * FROM presets WHERE id = ?",
  );

  function getFolder(id: string): Folder | undefined {
    const row = getFolderRow.get(id);
    return row ? folderFromRow(row) : undefined;
  }

  function requireFolder(id: string): Folder {
    const folder = getFolder(id);
    if (!folder) throw new Error(`Folder not found: ${id}`);
    return folder;
  }

  function validateFolderParent(folderId: string | null, ownId?: string): void {
    if (folderId === null) return;
    if (folderId === ownId) throw new Error("A folder cannot contain itself");
    const parent = requireFolder(folderId);
    if (parent.parentFolderId !== null) {
      throw new Error("Folders support at most one level of nesting");
    }
    if (ownId) {
      const hasChildren = db
        .prepare<
          [string],
          { found: number }
        >("SELECT 1 AS found FROM folders WHERE parent_folder_id = ? LIMIT 1")
        .get(ownId);
      if (hasChildren) {
        throw new Error("A folder with children cannot be nested");
      }
    }
  }

  function createFolder(input: CreateFolderInput): Folder {
    assertNoSecrets(input.name, "folder name");
    const id = createUlid();
    const parentFolderId = input.parentFolderId ?? null;
    validateFolderParent(parentFolderId, id);
    db.prepare<[string, string, string | null, string]>(
      "INSERT INTO folders (id, name, parent_folder_id, created_at) VALUES (?, ?, ?, ?)",
    ).run(
      id,
      requireNonEmpty(input.name, "Folder name"),
      parentFolderId,
      nowIso(),
    );
    return requireFolder(id);
  }

  function listFolders(): Folder[] {
    return db
      .prepare<
        [],
        FolderRow
      >("SELECT * FROM folders ORDER BY parent_folder_id IS NOT NULL, name COLLATE NOCASE, id")
      .all()
      .map(folderFromRow);
  }

  function updateFolder(id: string, input: UpdateFolderInput): Folder {
    const current = requireFolder(id);
    assertNoSecrets(input.name, "folder name");
    const parentFolderId =
      input.parentFolderId === undefined
        ? current.parentFolderId
        : input.parentFolderId;
    validateFolderParent(parentFolderId, id);
    db.prepare<[string, string | null, string]>(
      "UPDATE folders SET name = ?, parent_folder_id = ? WHERE id = ?",
    ).run(
      input.name === undefined
        ? current.name
        : requireNonEmpty(input.name, "Folder name"),
      parentFolderId,
      id,
    );
    return requireFolder(id);
  }

  const selectFolderProjectIds = db.prepare<[string], { id: string }>(
    "SELECT id FROM projects WHERE folder_id = ? ORDER BY name COLLATE NOCASE, id",
  );
  const selectChildFolderIds = db.prepare<[string], { id: string }>(
    "SELECT id FROM folders WHERE parent_folder_id = ? ORDER BY name COLLATE NOCASE, id",
  );
  const deleteFolderRow = db.prepare<[string]>(
    "DELETE FROM folders WHERE id = ?",
  );

  const deleteFolderTransaction = db.transaction(
    (id: string): DeleteFolderResult => {
      const movedProjectIds = selectFolderProjectIds
        .all(id)
        .map((row) => row.id);
      const movedFolderIds = selectChildFolderIds.all(id).map((row) => row.id);
      const deleted = deleteFolderRow.run(id).changes > 0;
      return deleted
        ? { deleted, movedProjectIds, movedFolderIds }
        : { deleted, movedProjectIds: [], movedFolderIds: [] };
    },
  );

  function deleteFolder(id: string): DeleteFolderResult {
    return deleteFolderTransaction(id);
  }

  function getProject(id: string): Project | undefined {
    const row = getProjectRow.get(id);
    return row ? projectFromRow(row) : undefined;
  }

  function requireProject(id: string): Project {
    const project = getProject(id);
    if (!project) throw new Error(`Project not found: ${id}`);
    return project;
  }

  function validateTaskStatus(projectId: string, status: string, key?: string) {
    const project = requireProject(projectId);
    const listed = project.statuses ?? DEFAULT_TASK_STATUSES;
    if (!listed.some((entry) => entry.id === status))
      throw new Error(`${key ?? project.prefix}: status \`${status}\` is not in this project (statuses: ${listed.map((entry) => entry.id).join(", ")})`);
  }

  function createProject(input: CreateProjectInput): Project {
    assertNoSecrets(input.name, "project name");
    const id = createUlid();
    const folderId = input.folderId ?? null;
    if (folderId !== null) requireFolder(folderId);
    db.prepare<
      [string, string, string, string, string | null, string | null, string]
    >(
      `
      INSERT INTO projects
        (id, name, prefix, next_task_number, color, folder_id, linked_bb_project_id, created_at, auto_archive_after_days)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, 'off')
    `,
    ).run(
      id,
      requireNonEmpty(input.name, "Project name"),
      validatePrefix(input.prefix),
      requireNonEmpty(input.color, "Project color"),
      folderId,
      validateLinkedBbProjectId(input.linkedBbProjectId ?? null),
      nowIso(),
    );
    return requireProject(id);
  }

  function listProjects(folderId?: string | null): Project[] {
    if (folderId === undefined) {
      return db
        .prepare<
          [],
          ProjectRow
        >("SELECT * FROM projects ORDER BY name COLLATE NOCASE, id")
        .all()
        .map(projectFromRow);
    }
    const rows =
      folderId === null
        ? db
            .prepare<
              [],
              ProjectRow
            >("SELECT * FROM projects WHERE folder_id IS NULL ORDER BY name COLLATE NOCASE, id")
            .all()
        : db
            .prepare<
              [string],
              ProjectRow
            >("SELECT * FROM projects WHERE folder_id = ? ORDER BY name COLLATE NOCASE, id")
            .all(folderId);
    return rows.map(projectFromRow);
  }

  /** Cards per status of a project, archived ones counted apart. */
  function statusCardCounts(projectId: string): Map<string, { cards: number; archived: number }> {
    return new Map(db.prepare<[string], { status: string; cards: number; archived: number }>(
      "SELECT status, COUNT(*) AS cards, COALESCE(SUM(archived_at IS NOT NULL), 0) AS archived FROM tasks WHERE project_id = ? GROUP BY status",
    ).all(projectId).map((row) => [row.status, { cards: row.cards, archived: row.archived }]));
  }

  /**
   * Settles a status deletion before anything is written. Returns the policy with the deleted ids dropped from its explicit
   * arrays, or throws one error that lists everything the request still lacks: cards with no move, single roles still
   * pointing at a deleted status. Moves are checked here and run by the caller.
   */
  function settleStatusDeletion(project: Project, nextStatuses: readonly TaskStatusDefinition[], nextPolicy: WorkflowPolicy | undefined, moves: Record<string, string>): WorkflowPolicy | undefined {
    const nextIds = new Set(nextStatuses.map((status) => status.id));
    const before = project.statuses ?? DEFAULT_TASK_STATUSES;
    const counts = statusCardCounts(project.id);
    const removed = [...new Set([...before.map((status) => status.id), ...counts.keys()])].filter((id) => !nextIds.has(id));
    const label = (id: string) => { const name = before.find((status) => status.id === id)?.name; return name && name !== id ? `${name} (${id})` : id; };
    const problems: string[] = [];
    for (const [from, to] of Object.entries(moves)) {
      if (!removed.includes(from)) problems.push(`--move-status ${from}=${to}: ${from} is not being deleted`);
      else if (!nextIds.has(to)) problems.push(`--move-status ${from}=${to}: ${to} is not a status the project keeps (statuses: ${[...nextIds].join(", ")})`);
    }
    for (const id of removed) {
      const held = counts.get(id);
      if (held && held.cards > 0 && !(id in moves))
        problems.push(`${held.cards} card${held.cards === 1 ? " is" : "s are"} in ${label(id)}${held.archived ? ` (${held.archived} archived)` : ""}; move ${held.cards === 1 ? "it" : "them"} with --move-status ${id}=<status>`);
    }
    const roles = removed.flatMap((id) => rolesPointingTo({ workflowPolicy: nextPolicy, statuses: before }, id).map((role) => ({ role, id })));
    for (const { role, id } of roles)
      problems.push(`${role} points to the deleted status ${label(id)}; set it with --set-role ${role}=<status${roleIsNullable(role) ? "|none" : ""}>`);
    if (problems.length) throw new Error(`Cannot delete ${removed.map(label).join(", ")}: ${problems.join("; ")}`);
    if (!removed.length || !nextPolicy) return nextPolicy;
    const trimmed: Record<string, unknown> = { ...nextPolicy };
    for (const role of ARRAY_ROLES) if (Array.isArray(trimmed[role])) trimmed[role] = (trimmed[role] as string[]).filter((id) => !removed.includes(id));
    return trimmed as WorkflowPolicy;
  }

  /** A role this write changes must name a status the new list holds (null only where the role allows it); one it leaves alone is tolerated as before. */
  function assertChangedRoles(project: Project, nextStatuses: readonly TaskStatusDefinition[], nextPolicy: WorkflowPolicy | undefined): void {
    if (!nextPolicy) return;
    const ids = new Set(nextStatuses.map((status) => status.id));
    const was = getWorkflowPolicy(project) as Record<string, unknown>;
    const now = nextPolicy as Record<string, unknown>;
    for (const role of SINGLE_ROLES) {
      if (JSON.stringify(now[role]) === JSON.stringify(was[role])) continue;
      const value = now[role];
      if (value === null && !roleIsNullable(role)) throw new Error(`${role} cannot be none`);
      if (typeof value === "string" && !ids.has(value)) throw new Error(`${role}: status \`${value}\` is not in this project (statuses: ${[...ids].join(", ")})`);
    }
    for (const role of ARRAY_ROLES) {
      if (JSON.stringify(now[role]) === JSON.stringify(was[role])) continue;
      const missing = ((now[role] as string[] | undefined) ?? []).filter((id) => !ids.has(id));
      if (missing.length) throw new Error(`${role}: ${missing.map((id) => `\`${id}\``).join(", ")} not in this project (statuses: ${[...ids].join(", ")})`);
    }
  }

  function updateProject(id: string, input: UpdateProjectInput): Project {
    return closureScope(() => db.transaction(() => {
      const current = requireProject(id);
      if (input.dodEnabled !== undefined && Object.keys(input).every(key => key === "dodEnabled")) {
        db.prepare("UPDATE projects SET dod_enabled=? WHERE id=?").run(archiveSettingSchema.parse(input.dodEnabled) === "on" ? 1 : 0, id);
        return current;
      }
      // A rename changes no status, role or planning fact, so no card has to be checked or rewritten.
      // `authorName` only signs the cards a status deletion moves.
      if (input.name !== undefined && Object.entries(input).every(([key, value]) => value === undefined || key === "name" || key === "authorName")) {
        assertNoSecrets(input.name, "project name");
        db.prepare("UPDATE projects SET name=? WHERE id=?").run(requireNonEmpty(input.name, "Project name"), id);
        return requireProject(id);
      }
      const requested = taskStatusesSchema.parse(
        input.statuses ?? current.statuses ?? DEFAULT_TASK_STATUSES,
      );
      let policy = input.workflowPolicy === undefined ? current.workflowPolicy : workflowPolicySchema.parse(input.workflowPolicy);
      // A change of planning is recorded with its time and old value in the same write; the same value changes nothing.
      const nextPlanning = planningSchema.parse(input.planning ?? current.planning ?? "off");
      const planningChanged = nextPlanning !== (current.planning ?? "off");
      const settled = settlePlanFlags({ statuses: requested, previous: current.statuses, planning: nextPlanning, initialized: current.planFlagsInitialized === true, workflowPolicy: policy });
      let statuses = settled.statuses;
      // Turning planning on settles the planning status: an existing one is found, else one is inserted before In progress.
      if (planningChanged && nextPlanning !== "off") {
        const ensured = ensurePlanningStatus({ statuses, workflowPolicy: policy });
        statuses = ensured.statuses;
        policy = withPlanningStatus(policy, ensured.planningStatus) ?? undefined;
        if (ensured.planningStatus === null) log(`planning status not set for ${current.prefix}: ${ensured.reason}`);
      }
      assertNoSecretsInValue(statuses, "statuses");
      assertNoSecretsInValue(policy, "workflowPolicy");
      assertNoSecrets(input.name, "project name");
      const moves = input.statusMoves ?? {};
      assertChangedRoles(current, statuses, policy);
      // Nothing is written until the whole request validates: cards still in a deleted status need a move, and a single
      // role still pointing at one needs a new value in the same request.
      policy = settleStatusDeletion(current, statuses, policy, moves);
      const folderId =
        input.folderId === undefined ? current.folderId : input.folderId;
      if (folderId !== null) requireFolder(folderId);
      db.prepare<
        [string, string, string, string | null, string | null, string, string | null, string, string, string, number, string | null, string | null, string]
      >(
        `
      UPDATE projects
      SET name = ?, prefix = ?, color = ?, folder_id = ?, linked_bb_project_id = ?, statuses = ?, workflow_policy = ?,
          auto_archive_after_days = ?, archive_reviewer_on_approval = ?, planning = ?, plan_flags_initialized = ?, planning_changed_at = ?, planning_previous = ?
      WHERE id = ?
    `,
      ).run(
        input.name === undefined
          ? current.name
          : requireNonEmpty(input.name, "Project name"),
        input.prefix === undefined
          ? current.prefix
          : validatePrefix(input.prefix),
        input.color === undefined
          ? current.color
          : requireNonEmpty(input.color, "Project color"),
        folderId,
        input.linkedBbProjectId === undefined
          ? current.linkedBbProjectId
          : validateLinkedBbProjectId(input.linkedBbProjectId),
        JSON.stringify(statuses),
        policy ? JSON.stringify(policy) : null,
        autoArchiveAfterDaysSchema.parse(input.autoArchiveAfterDays ?? current.autoArchiveAfterDays ?? "off"),
        archiveSettingSchema.parse(input.archiveReviewerOnApproval ?? current.archiveReviewerOnApproval ?? "on"),
        nextPlanning,
        settled.initialized ? 1 : 0,
        planningChanged ? nowIso() : (current.planningChangedAt ?? null),
        planningChanged ? (current.planning ?? "off") : (current.planningPrevious ?? null),
        id,
      );
      if (input.dodEnabled !== undefined) db.prepare("UPDATE projects SET dod_enabled=? WHERE id=?").run(archiveSettingSchema.parse(input.dodEnabled) === "on" ? 1 : 0, id);
      if (input.leadIdleMinutes !== undefined) db.prepare<[number, string]>("UPDATE projects SET lead_idle_minutes = ? WHERE id = ?").run(leadIdleMinutesSchema.parse(input.leadIdleMinutes), id);
      if (input.maxAgentCommentKb !== undefined) db.prepare<[number, string]>("UPDATE projects SET max_agent_comment_kb = ? WHERE id = ?").run(maxAgentCommentKbSchema.parse(input.maxAgentCommentKb), id);
      if (input.planExemptionPolicy !== undefined) db.prepare<[string, string]>("UPDATE projects SET plan_exemption_policy = ? WHERE id = ?").run(planExemptionPolicySchema.parse(input.planExemptionPolicy), id);
      if (input.ownerLanguage !== undefined) db.prepare<[string, string]>("UPDATE projects SET owner_language = ? WHERE id = ?").run(ownerLanguageSchema.parse(input.ownerLanguage), id);
      if (input.maxPlanIterations !== undefined) db.prepare<[number | null, string]>("UPDATE projects SET max_plan_iterations = ? WHERE id = ?").run(maxPlanIterationsSchema.parse(input.maxPlanIterations), id);

      const ids = new Set(statuses.map((status) => status.id));
      // Archived cards count too: the query takes every card of the project.
      const stranded = db.prepare<[string], { id: string }>("SELECT id FROM tasks WHERE project_id = ? ORDER BY status, position, id").all(id).map((row) => requireTask(row.id)).filter((task) => !ids.has(task.status));
      const movedIds: string[] = [];
      if (stranded.length) {
        const before = current.statuses ?? DEFAULT_TASK_STATUSES;
        const by = input.authorName ?? "You";
        const refused: string[] = [];
        // Each card goes through the status-change path of `update --status`, judged against the project as this request
        // leaves it (new list, roles and plan flags), with the old project only for the old status. A refusal of any card
        // aborts the whole request: the transaction rolls everything back, the project write included.
        for (const task of stranded) {
          const target = moves[task.status]!;
          try {
            updateTaskTransaction(task.id, { status: target, statusLog: { by, cause: "status deleted" } }, { fromLabel: statusLabel(task.status, before), source: current });
            movedIds.push(task.id);
          } catch (error) {
            refused.push(`${task.key}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (refused.length) throw new Error(`Cannot delete the status: ${refused.join("; ")}`);
      }
      // A retained status may become work when its workflow roles or order change, even without a status move.
      // Do not unfreeze cards when settings move a role out of work: only a status move to not-started does that.
      const updatedProject = requireProject(id);
      const oldStatusIds = new Set((current.statuses ?? DEFAULT_TASK_STATUSES).map(status => status.id));
      const completionRolesChanged = [...new Set([...oldStatusIds, ...(updatedProject.statuses ?? DEFAULT_TASK_STATUSES).map(status => status.id)])].some(status => completionClass(current, status) !== completionClass(updatedProject, status));
      for (const row of db.prepare<[string], { id: string }>("SELECT id FROM tasks WHERE project_id=?").all(id)) {
        const task = requireTask(row.id);
        if (movedIds.includes(task.id)) continue;
        // A retained status that the new roles make closed ends Oracle's authority over the card, exactly as a status move into it would.
        if (!isClosedStatus(current, task.status) && isClosedStatus(updatedProject, task.status))
          db.prepare("UPDATE oracle_routes SET state='released', reason='card_closed', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE task_id=? AND state<>'released'").run(task.id);
        if (isClosedStatus(updatedProject, task.status)) db.prepare("UPDATE tasks SET pending_report_id=NULL WHERE id=?").run(task.id);
        const refusal = dodCompletionRefusal(db, task, current, updatedProject, task.status);
        if (refusal) throw new Error(refusal);
        if (completionRolesChanged) revokeDodOverrideGrants(db, task.id);
      }
      const editable = db.prepare<[string], { id: string; status: string }>(
        "SELECT t.id, t.status FROM tasks t JOIN task_dod d ON d.task_id=t.id WHERE t.project_id=? AND t.archived_at IS NULL AND d.frozen=0",
      ).all(id);
      const freeze = db.prepare("UPDATE task_dod SET frozen=1 WHERE task_id=?");
      for (const task of editable) {
        if (oldStatusIds.has(task.status) && !freezesDod(current, task.status) && freezesDod(updatedProject, task.status)) freeze.run(task.id);
      }
      syncProjectPlanDebt(db, id);
      return requireProject(id);
    })(), true);
  }

  function deleteProject(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
  }

  function getTask(id: string): Task | undefined {
    const row = getTaskRow.get(id);
    return row ? taskFromRow(row) : undefined;
  }

  /** List rows (no texts) of the cards among these ids, in one query; one bound parameter per id, so callers keep to 500. */
  function listTaskRows(ids: readonly string[]): Task[] {
    if (!ids.length) return [];
    return db.prepare<string[], TaskRow>(
      `SELECT ${LIST_ROW_COLUMNS}, p.prefix AS project_prefix FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id IN (${ids.map(() => "?").join(",")})`,
    ).all(...ids).map(taskFromRow);
  }

  /** Non-empty descriptions of active cards in id order, after `cursor`. */
  function listDescriptions({ projectId, taskIds, cursor, limit }: { projectId?: string; taskIds?: readonly string[]; cursor?: string; limit: number }): Array<{ taskId: string; description: string }> {
    if (taskIds && !taskIds.length) return [];
    const where = ["archived_at IS NULL", "description <> ''"];
    const values: Array<string | number> = [];
    if (projectId) { where.push("project_id = ?"); values.push(projectId); }
    if (taskIds) { where.push(`id IN (${taskIds.map(() => "?").join(",")})`); values.push(...taskIds); }
    if (cursor) { where.push("id > ?"); values.push(cursor); }
    return db.prepare<Array<string | number>, { taskId: string; description: string }>(
      `SELECT id AS taskId, description FROM tasks WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`,
    ).all(...values, limit);
  }

  const getTaskByKeyRow = db.prepare<[string, number], TaskRow>(
    `${taskSelect} WHERE p.prefix = ? COLLATE NOCASE AND t.number = ?`,
  );

  const getTaskByAliasRow = db.prepare<[string, number], TaskRow>(
    `${taskSelect}
     JOIN task_key_aliases a ON a.task_id = t.id
     WHERE a.prefix = ? AND a.number = ?`,
  );

  function parseTaskKey(key: string): [prefix: string, number: number] | undefined {
    const match = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d+)$/.exec(key.trim());
    return match ? [match[1]!, Number(match[2])] : undefined;
  }

  function getTaskByKey(key: string): Task | undefined {
    const parsed = parseTaskKey(key);
    if (!parsed) return undefined;
    const row = getTaskByKeyRow.get(...parsed) ?? getTaskByAliasRow.get(...parsed);
    return row ? taskFromRow(row) : undefined;
  }

  /** `getTaskByKey` for a batch of keys, without the card texts: one query for the cards, one for their projects' status names. Keys that name no card are absent. */
  function resolveTaskKeys(keys: readonly string[]): Map<string, { currentKey: string; title: string; status: string; statusName: string; archived: boolean }> {
    const wanted = keys.flatMap((key) => {
      const parsed = parseTaskKey(key);
      return parsed ? [[key, ...parsed]] : [];
    });
    const columns = "k.key, t.project_id, p.prefix || '-' || t.number AS current_key, t.title, t.status, t.archived_at";
    // CROSS JOIN keeps the keys as the outer loop, so each one is an index lookup. A current key (former 0) wins over a former one.
    const rows = db.prepare<[string], { key: string; project_id: string; current_key: string; title: string; status: string; archived_at: string | null; former: number }>(`
      WITH k(key, prefix, number) AS (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?))
      SELECT ${columns}, 0 AS former FROM k CROSS JOIN projects p ON p.prefix = k.prefix COLLATE NOCASE CROSS JOIN tasks t ON t.project_id = p.id AND t.number = k.number
      UNION ALL
      SELECT ${columns}, 1 AS former FROM k CROSS JOIN task_key_aliases a ON a.prefix = k.prefix AND a.number = k.number CROSS JOIN tasks t ON t.id = a.task_id JOIN projects p ON p.id = t.project_id
      ORDER BY former`).all(JSON.stringify(wanted));
    const found = new Map<string, { currentKey: string; title: string; status: string; statusName: string; archived: boolean }>();
    if (!rows.length) return found;
    const statuses = new Map(db.prepare<[string], ProjectRow>("SELECT * FROM projects WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...new Set(rows.map((row) => row.project_id))])).map((row) => [row.id, projectFromRow(row).statuses]));
    for (const row of rows) if (!found.has(row.key)) found.set(row.key, { currentKey: row.current_key, title: row.title, status: row.status,
      statusName: statuses.get(row.project_id)?.find((status) => status.id === row.status)?.name ?? row.status, archived: row.archived_at !== null });
    return found;
  }

  function requireTask(id: string): Task {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    return task;
  }

  function validateTaskParent(
    projectId: string,
    parentTaskId: string | null,
    ownId?: string,
  ): void {
    if (parentTaskId === null) return;
    if (parentTaskId === ownId)
      throw new Error("A task cannot be its own parent");
    const parent = requireTask(parentTaskId);
    if (parent.archivedAt) throw new Error("Restore the parent task before adding sub-tasks");
    if (parent.projectId !== projectId) {
      throw new Error(
        "A sub-task must belong to the same project as its parent",
      );
    }
    if (parent.type === "epic") {
      throw new TaskEpicError("Use the epic field to add a task to an epic");
    }
    if (parent.parentTaskId !== null) {
      throw new Error("Tasks support at most one level of sub-tasks");
    }
    if (ownId) {
      const hasChildren = db
        .prepare<
          [string],
          { found: number }
        >("SELECT 1 AS found FROM tasks WHERE parent_task_id = ? LIMIT 1")
        .get(ownId);
      if (hasChildren) {
        throw new Error(
          "A task with sub-tasks cannot itself become a sub-task",
        );
      }
    }
  }

  function validateTaskEpic(
    projectId: string,
    type: Task["type"],
    epicId: string | null,
    parentTaskId: string | null,
    ownId?: string,
  ): void {
    if (type === "epic" && (parentTaskId !== null || epicId !== null)) {
      throw new TaskEpicError(
        "An epic cannot have a parent or belong to another epic",
      );
    }
    if (epicId !== null) {
      const epic = getTask(epicId);
      if (
        !epic ||
        epic.archivedAt ||
        epic.type !== "epic" ||
        epic.projectId !== projectId ||
        epicId === ownId
      ) {
        throw new TaskEpicError("Choose an epic from the same project");
      }
      if (parentTaskId !== null) {
        throw new TaskEpicError(
          "Sub-tasks inherit their epic from their parent task",
        );
      }
    }
    if (ownId && type === "epic" && listSubtasks(ownId).length > 0) {
      throw new TaskEpicError(
        "Remove sub-tasks before converting a task to an epic",
      );
    }
    if (
      ownId &&
      type === "task" &&
      getTask(ownId)?.type === "epic" &&
      listTasks({ epicId: ownId }).length > 0
    ) {
      throw new TaskEpicError(
        "Remove the epic's tasks before converting it to a task",
      );
    }
  }

  /** A card is started once it left Backlog and Todo and is not closed; Planning counts (unlike the plan gate's work zone). */
  function isStarted(project: Project, status: string): boolean {
    return !isNotStarted(project, status) && !isClosedStatus(project, status);
  }

  /** The epic a card belongs to: its own, or for a sub-task (which has none) its parent's. */
  function effectiveEpicId(task: Task): string | null {
    return task.epicId ?? (task.parentTaskId ? getTask(task.parentTaskId)?.epicId ?? null : null);
  }

  /** The effective epic of a card by id, read without loading the card; null for a missing id. */
  function effectiveEpicOf(taskId: string): string | null {
    return db.prepare<[string], { epic_id: string | null }>("SELECT COALESCE(t.epic_id, par.epic_id) AS epic_id FROM tasks t LEFT JOIN tasks par ON par.id=t.parent_task_id WHERE t.id=?").get(taskId)?.epic_id ?? null;
  }

  /** Moves the epic of a started card from Backlog or Todo to In progress, with one system comment; skips anything unusable. */
  function startEpicOf(task: Task, project: Project): void {
    const epicId = effectiveEpicId(task);
    const epic = epicId ? getTask(epicId) : undefined;
    if (!epic || epic.type !== "epic" || epic.archivedAt || !isNotStarted(project, epic.status)) return;
    const target = usableStartTarget(project, epic.status);
    if (!target) return;
    try {
      // A savepoint: a refusal inside leaves the epic and the child's write untouched.
      db.transaction(() => {
        updateTaskTransaction(epic.id, { status: target, statusLog: { by: "Work Board", cause: `${task.key} started` } });
        pendingEpicMoves.push({ epicId: epic.id, commentId: lastStatusComment!.id, projectId: project.id });
      })();
    } catch { return; }
    queueMicrotask(flushEpicMoves);
  }

  /**
   * Called at the end of a write of `task`; `before` is the card before it (null for a new card). Only a change from not
   * started to started, or a changed epic of a started card, moves the epic, so one the owner moved back stays put.
   */
  function advanceEpicFor(task: Task, before: Task | null, source?: Project): void {
    if (task.type === "epic") return;
    const project = requireProject(task.projectId);
    // Compared by effective epic: moving a sub-task between two tasks of the same epic changes nothing for the epic.
    const epicChanged = before !== null && effectiveEpicId(before) !== effectiveEpicId(task);
    const startedNow = before === null || !isStarted(source ?? project, before.status);
    if (isStarted(project, task.status) && (startedNow || epicChanged)) startEpicOf(task, project);
    // Sub-tasks inherit the epic: a task joining one brings its started sub-tasks with it.
    if (epicChanged && task.type === "task" && before?.epicId !== task.epicId)
      for (const subtask of listSubtasks(task.id)) if (isStarted(project, subtask.status)) startEpicOf(subtask, project);
  }

  const createTaskTransaction = db.transaction(
    (input: CreateTaskInput): Task => {
      const project = requireProject(input.projectId);
      const id = createUlid();
      const status = input.status ?? resolveRoles(project).newCard;
      validateTaskStatus(project.id, status);
      const parentTaskId = input.parentTaskId ?? null;
      const type = input.type ?? "task";
      // A new card has no plan yet, so a project that requires one cannot have it created in In progress.
      if (project.planning === "required" && type !== "epic" && inWorkZone(project, status))
        throw new Error(noPlanCreateRefusal(project.prefix, statusLabel(status, project.statuses)));
      const enabled = dodEnabled(db, project.id);
      const dodItems = type !== "epic" && enabled ? input.dodItems ?? [] : null;
      const epicId = input.epicId ?? null;
      validateTaskEpic(project.id, type, epicId, parentTaskId);
      validateTaskParent(project.id, parentTaskId, id);
      const position =
        db
          .prepare<[string, Task["status"]], { position: number }>(
            `
          SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
          FROM tasks WHERE project_id = ? AND status = ?
        `,
          )
          .get(project.id, status)?.position ?? POSITION_STEP;
      const createdAt = nowIso();

      const allocated = db
        .prepare<[string, number]>(
          `
        UPDATE projects
        SET next_task_number = next_task_number + 1
        WHERE id = ? AND next_task_number = ?
      `,
        )
        .run(project.id, project.nextTaskNumber);
      if (allocated.changes !== 1) {
        throw new Error(
          `Could not allocate the next task number for ${project.id}`,
        );
      }

      db.prepare<
        [
          string,
          string,
          number,
          string,
          string,
          Task["status"],
          Task["priority"],
          string | null,
          string | null,
          Task["type"],
          string | null,
          number,
          string,
          string,
        ]
      >(
        `
      INSERT INTO tasks (
        id, project_id, number, title, description, status, priority, due_date,
        parent_task_id, type, epic_id, position, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      ).run(
        id,
        project.id,
        project.nextTaskNumber,
        requireNonEmpty(input.title, "Task title"),
        input.description ?? "",
        status,
        input.priority ?? "none",
        validateDueDate(input.dueDate ?? null),
        parentTaskId,
        type,
        epicId,
        position,
        createdAt,
        createdAt,
      );
      const created = requireTask(id);
      if (dodItems) createDod(db, { createComment }, id, dodItems, freezesDod(project, status), input.dodCreatorThreadId && /^thr_[A-Za-z0-9_-]+$/.test(input.dodCreatorThreadId) ? `@thread:${input.dodCreatorThreadId}` : input.dodCreatorPluginId ? `plugin:${input.dodCreatorPluginId}` : "Work Board");
      const refusal = dodCompletionRefusal(db, { ...created, status: "" }, project, project, status);
      if (refusal) throw new Error(refusal);
      syncPlanDebt(db, id);
      advanceEpicFor(created, null);
      if (dodItems) {
        if (!dodMeter) throw new Error("Definition of done size measurement is unavailable");
        dodMeter(id);
      }
      return created;
    },
  );

  function createTask(input: CreateTaskInput): Task {
    assertNoSecrets(input.title, "title");
    assertNoSecrets(input.description, "description");
    return createTaskTransaction(input);
  }

  function staleStatusFlags(taskIds?: readonly string[], projectId?: string, nowMs = Date.now()): Map<string, string[]> {
    const policies = projectPolicies(db);
    const rows = staleRows(db, taskIds, projectId, nowMs);
    const waiting = queuedWaiting(db, rows);
    const inWork = epicTasksInWork(db, rows.filter((row) => row.type === "epic").map((row) => row.id));
    const result = new Map<string, string[]>();
    // The planning status is read from the live project, so a settings edit that made it invalid counts at once.
    const planning = new Map(listProjects().map((project) => [project.id, planningStatusOf(project)]));
    for (const row of rows) {
      const policy = policies.get(row.project_id);
      if (!policy) continue;
      if (waiting.has(row.id)) continue;
      const flags: string[] = [];
      // A card held behind an unfinished predecessor, or waiting on an open owner question, is waiting, not abandoned. Planning is active work like In progress.
      if (!row.paused && (row.status === policy.inProgressStatus || (planning.get(row.project_id) ?? null) === row.status) && !row.active && !row.held && !row.waiting_owner && !inWork.has(row.id)) flags.push("no_active_thread");
      // Testing after the merge (a check on a shared environment) is expected, so a merged PR satisfies it; review gets a grace.
      // An open owner question holds back no_open_pr only: there is nothing to do on the card until the owner answers.
      if (!row.paused && (row.status === policy.reviewStatus || row.status === policy.testingStatus) && !prSettled(row, policy, nowMs) && (row.unknown_pr || (row.project_uses_prs && !row.waiting_owner))) flags.push(row.unknown_pr ? "pr_state_unavailable" : "no_open_pr");
      if (row.status === policy.doneStatus && !row.merge_evidence && !row.outcome && !row.legacy_outcome) flags.push("no_merge_or_outcome");
      if (!row.paused && row.closed_known) flags.push("closed_unmerged_pr");
      if (flags.length) result.set(row.id, flags);
    }
    return result;
  }

  function listTasksPage(filters: ListTasksFilters = {}): ListTasksPage {
    if (filters.excludeStatuses?.length) {
      const allowed = new Set([
        ...DEFAULT_TASK_STATUSES.map((status) => status.id),
        ...listProjects().flatMap((project) =>
          (project.statuses ?? DEFAULT_TASK_STATUSES).map(
            (status) => status.id,
          ),
        ),
      ]);
      for (const status of filters.excludeStatuses)
        if (!allowed.has(status))
          throw new Error(`Unknown task status: ${status}`);
    }
    if (filters.statuses?.length) {
      const known = new Set([
        ...DEFAULT_TASK_STATUSES.map((status) => status.id),
        ...(filters.projectId
          ? [requireProject(filters.projectId)]
          : listProjects()
        ).flatMap((project) =>
          (project.statuses ?? DEFAULT_TASK_STATUSES).map(
            (status) => status.id,
          ),
        ),
      ]);
      for (const status of filters.statuses)
        if (!known.has(status))
          throw new Error(`Unknown task status: ${status}`);
    }
    taskDateFiltersSchema.parse(filters);
    const dateField = filters.dateField ?? (filters.archive === "archived" ? "archived" : "created");
    const dateColumn = { created: "t.created_at", updated: "t.updated_at", archived: "t.archived_at" }[dateField];
    const clauses: string[] = [];
    if (filters.waitingOnOwner) clauses.push(WAITING_ON_OWNER);
    if (filters.planDebt) clauses.push("EXISTS (SELECT 1 FROM plan_debt_episodes e WHERE e.task_id = t.id AND e.ended_at IS NULL)");
    if (filters.archive === "active") clauses.push("t.archived_at IS NULL");
    if (filters.archive === "archived") clauses.push("t.archived_at IS NOT NULL");
    const parameters: Record<string, SqlParameter> = {};
    if (filters.staleStatus) {
      clauses.push("t.id IN (SELECT value FROM json_each(@staleIds))");
      parameters.staleIds = JSON.stringify([...staleStatusFlags(undefined, filters.projectId, filters.nowMs).keys()]);
    }
    if (filters.dateFrom) {
      clauses.push(`${dateColumn} >= @dateFrom`);
      parameters.dateFrom = `${filters.dateFrom}T00:00:00.000Z`;
    }
    if (filters.dateTo) {
      clauses.push(`${dateColumn} <= @dateTo`);
      parameters.dateTo = `${filters.dateTo}T23:59:59.999Z`;
    }

    if (filters.progressKind !== undefined) { clauses.push("t.progress_kind = @progressKind"); parameters.progressKind = normalizeReportKind(filters.progressKind); }
    if (filters.projectId !== undefined) {
      clauses.push("t.project_id = @projectId");
      parameters.projectId = filters.projectId;
    }
    if (filters.statuses !== undefined) {
      if (filters.statuses.length === 0) {
        clauses.push("0 = 1");
      } else {
        const names = filters.statuses.map((status, index) => {
          const name = `status${index}`;
          parameters[name] = status;
          return `@${name}`;
        });
        clauses.push(`t.status IN (${names.join(", ")})`);
      }
    }
    if (filters.excludeStatuses?.length) {
      const names = filters.excludeStatuses.map((status, index) => {
        const name = `excludedStatus${index}`;
        parameters[name] = status;
        return `@${name}`;
      });
      clauses.push(`t.status NOT IN (${names.join(", ")})`);
    }
    if (filters.priorities !== undefined) {
      if (filters.priorities.length === 0) {
        clauses.push("0 = 1");
      } else {
        const names = filters.priorities.map((priority, index) => {
          const name = `priority${index}`;
          parameters[name] = priority;
          return `@${name}`;
        });
        clauses.push(`t.priority IN (${names.join(", ")})`);
      }
    }
    if (filters.labelIds !== undefined) {
      if (filters.labelIds.length === 0) {
        clauses.push("0 = 1");
      } else {
        const names = filters.labelIds.map((labelId, index) => {
          const name = `label${index}`;
          parameters[name] = labelId;
          return `@${name}`;
        });
        clauses.push(`EXISTS (
          SELECT 1 FROM task_labels tl
          WHERE tl.task_id = t.id AND tl.label_id IN (${names.join(", ")})
        )`);
      }
    }
    if (filters.activeOnly === true) {
      clauses.push(`EXISTS (
        SELECT 1 FROM task_threads tt
        WHERE tt.task_id = t.id AND tt.live_status IN ('starting', 'working') AND ${workerAttachmentSql("tt")}
      )`);
    }
    if (filters.parentTaskId !== undefined) {
      if (filters.parentTaskId === null) {
        clauses.push("t.parent_task_id IS NULL");
      } else {
        clauses.push("t.parent_task_id = @parentTaskId");
        parameters.parentTaskId = filters.parentTaskId;
      }
    }
    if (filters.type !== undefined) {
      clauses.push("t.type = @type");
      parameters.type = filters.type;
    }
    if (filters.epicId !== undefined) {
      if (filters.epicId === null) clauses.push("t.epic_id IS NULL");
      else {
        clauses.push("t.epic_id = @epicId");
        parameters.epicId = filters.epicId;
      }
    }
    const search = filters.search?.trim();
    if (search) {
      clauses.push(
        search
          .split(/\s+/)
          .map((term, index) => {
            const name = `search${index}`;
            parameters[name] = `%${escapeLike(term)}%`;
            return `(
              t.title LIKE @${name} ESCAPE '\\'
              OR t.description LIKE @${name} ESCAPE '\\'
              OR (p.prefix || '-' || t.number) LIKE @${name} ESCAPE '\\'
            )`;
          })
          .join(" AND "),
      );
    }

    const limit = filters.limit ?? TASKS_PAGE_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > TASKS_PAGE_MAX_LIMIT) {
      throw new Error(
        `Task page limit must be an integer from 1 to ${TASKS_PAGE_MAX_LIMIT}`,
      );
    }
    const waitingOrder = filters.waitingOnOwner && (!filters.sort || filters.sort === "manual");
    const sort = waitingOrder ? "newest" : filters.sort ?? "manual";
    // Question edits can change waiting order without changing the task-list revision.
    const questionRevision = filters.waitingOnOwner ? JSON.stringify([db.prepare("SELECT id, json_extract(payload, '$.revision') AS revision FROM task_questions ORDER BY id").all(), db.prepare("SELECT question_id FROM task_question_holds ORDER BY question_id").all(), db.prepare("SELECT question_id, revision, state FROM oracle_routes WHERE state IN ('pending', 'assigned') ORDER BY question_id").all()]) : "";
    const fingerprint = taskQueryFingerprint(filters, sort);
    const baseQuery = filters.waitingOnOwner ? createHash("sha256").update(fingerprint).update(questionRevision).digest("base64url") : fingerprint;
    const query = filters.staleStatus ? createHash("sha256").update(baseQuery).update(String(parameters.staleIds)).digest("base64url") : baseQuery;
    const cursor =
      filters.cursor === undefined ? null : decodeTaskCursor(filters.cursor);
    if (cursor !== null && cursor.sort !== sort) {
      throw new TasksPageCursorError(
        "cursor_query_mismatch",
        "task-list cursor does not match --sort; start again without --cursor",
      );
    }
    if (cursor !== null && cursor.query !== query) {
      throw new TasksPageCursorError(
        "cursor_query_mismatch",
        "task-list cursor does not match the current filters; start again without --cursor",
      );
    }

    const orderBy =
      sort === "newest"
        ? "cursor_date DESC, cursor_id DESC"
        : sort === "manual"
        ? "cursor_project_id, cursor_status, cursor_position, cursor_id"
        : sort === "priority"
          ? "cursor_priority, cursor_due_null, cursor_due_date, cursor_project_id, cursor_status, cursor_position, cursor_id"
          : "cursor_due_null, cursor_due_date, cursor_priority, cursor_project_id, cursor_status, cursor_position, cursor_id";
    const cursorWhere =
      cursor === null
        ? ""
        : sort === "newest"
          ? "WHERE (cursor_date, cursor_id) < (@cursorDate, @cursorId)"
        : sort === "manual"
          ? "WHERE (cursor_project_id, cursor_status, cursor_position, cursor_id) > (@cursorProjectId, @cursorStatus, @cursorPosition, @cursorId)"
          : sort === "priority"
            ? "WHERE (cursor_priority, cursor_due_null, cursor_due_date, cursor_project_id, cursor_status, cursor_position, cursor_id) > (@cursorPriority, @cursorDueNull, @cursorDueDate, @cursorProjectId, @cursorStatus, @cursorPosition, @cursorId)"
            : "WHERE (cursor_due_null, cursor_due_date, cursor_priority, cursor_project_id, cursor_status, cursor_position, cursor_id) > (@cursorDueNull, @cursorDueDate, @cursorPriority, @cursorProjectId, @cursorStatus, @cursorPosition, @cursorId)";
    if (cursor !== null) {
      parameters.cursorDate = cursor.key.date;
      parameters.cursorPriority = cursor.key.priority;
      parameters.cursorDueNull = cursor.key.dueNull;
      parameters.cursorDueDate = cursor.key.dueDate;
      parameters.cursorProjectId = cursor.key.projectId;
      parameters.cursorStatus = cursor.key.status;
      parameters.cursorPosition = cursor.key.position;
      parameters.cursorId = cursor.key.id;
    }
    parameters.pageLimit = limit + 1;
    const filteredWhere =
      clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const taskColumns = filters.omitBodies ? LIST_ROW_COLUMNS : "t.*";
    const readPage = db.transaction((): ListTasksPage => {
      const revision = db
        .prepare<
          [],
          TaskListRevisionRow
        >("SELECT revision FROM task_list_revision WHERE id = 1")
        .get()?.revision;
      if (revision === undefined) {
        throw new Error("Task-list revision state is unavailable");
      }
      if (cursor !== null && cursor.revision !== revision && !filters.allowStaleCursor) {
        throw new TasksPageCursorError(
          "stale_cursor",
          "task-list data changed after this cursor was issued; restart pagination without --cursor",
        );
      }

      const rows = db
        .prepare<Record<string, SqlParameter>, TaskPageRow>(
          `
            WITH filtered_tasks AS (
              SELECT
                ${taskColumns},
                ${waitingOrder ? `CASE WHEN ${NEWEST_UNANSWERED} IS NOT NULL THEN '1' || ${NEWEST_UNANSWERED} ELSE '0' || t.updated_at END` : `COALESCE(${dateColumn}, '')`} AS cursor_date,
                p.prefix AS project_prefix,
                CASE t.priority
                  WHEN 'urgent' THEN 0
                  WHEN 'high' THEN 1
                  WHEN 'medium' THEN 2
                  WHEN 'low' THEN 3
                  WHEN 'none' THEN 4
                  ELSE 5
                END AS cursor_priority,
                CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END AS cursor_due_null,
                COALESCE(t.due_date, '') AS cursor_due_date,
                t.project_id AS cursor_project_id,
                t.status AS cursor_status,
                t.position AS cursor_position,
                t.id AS cursor_id
              FROM tasks t
              JOIN projects p ON p.id = t.project_id
              ${filteredWhere}
            )
            SELECT *
            FROM filtered_tasks
            ${cursorWhere}
            ORDER BY ${orderBy}
            LIMIT @pageLimit
          `,
        )
        .all(parameters);
      const hasMore = rows.length > limit;
      const pageRows = rows.slice(0, limit);
      const last = pageRows.at(-1);
      return {
        tasks: pageRows.map(taskFromRow),
        nextCursor:
          hasMore && last !== undefined
            ? encodeTaskCursor({
                version: 1,
                revision,
                query,
                sort,
                key: {
                  date: last.cursor_date,
                  priority: last.cursor_priority,
                  dueNull: last.cursor_due_null,
                  dueDate: last.cursor_due_date,
                  projectId: last.cursor_project_id,
                  status: last.cursor_status,
                  position: last.cursor_position,
                  id: last.cursor_id,
                },
              })
            : null,
      };
    });

    return readPage();
  }

  function listTasks(filters: ListTasksFilters = {}): Task[] {
    const unpagedFilters: ListTasksFilters = { ...filters };
    delete unpagedFilters.limit;
    delete unpagedFilters.cursor;
    const tasks: Task[] = [];
    let cursor: string | undefined;
    do {
      const page = listTasksPage({
        ...unpagedFilters,
        limit: TASKS_PAGE_MAX_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      });
      tasks.push(...page.tasks);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return tasks;
  }

  function listSubtasks(parentTaskId: string): Task[] {
    requireTask(parentTaskId);
    return db
      .prepare<[string], TaskRow>(
        `
        ${taskSelect}
        WHERE t.parent_task_id = ?
        ORDER BY t.position, t.created_at, t.id
      `,
      )
      .all(parentTaskId)
      .map(taskFromRow);
  }

  /**
   * Why a card may not enter the work zone of `destination` as `status`, or null. Only a destination that requires
   * planning refuses, only an entry from outside the zone (zone membership is read under each project's own status
   * order), and never an epic. A card already in the zone is never pushed out.
   */
  function gateRefusal(task: Task, status: string, source: Project, destination: Project): string | null {
    if (destination.planning !== "required" || task.type === "epic" || inWorkZone(source, task.status) || !inWorkZone(destination, status)) return null;
    const project = destination;
    // An active exemption admits same-project entries to open plan-gated statuses.
    if (source.id === destination.id && !isClosedStatus(destination, status) && inWorkZone(destination, status) && planExemptionActive(db, task, destination)) return null;
    const target = statusLabel(status, project.statuses);
    const plan = db.prepare<[string], { version: number; state: PlanState }>("SELECT version, state FROM task_plans WHERE task_id = ?").get(task.id);
    return plan ? planGateRefusal(task.key, plan, target) : noPlanGateRefusal(task.key, target);
  }
  function isDone(project: Project, status: string) {
    return status !== resolveRoles(project).canceled && isClosedStatus(project, status);
  }

  /** The plan exemption records of these cards (only cards that have one), with whether each acts now. */
  function planExemptions(tasks: readonly Task[]): Map<string, PlanExemptionView> {
    const projects = new Map<string, Project | undefined>();
    return exemptionViews(db, tasks, (projectId) => {
      if (!projects.has(projectId)) projects.set(projectId, getProject(projectId));
      return projects.get(projectId);
    });
  }
  function planGate(task: Task, status: string): string | null {
    const project = requireProject(task.projectId);
    return gateRefusal(task, status, project, project);
  }
  function dodGate(task: Task, status: string): string | null {
    const project = requireProject(task.projectId);
    return dodCompletionRefusal(db, task, project, project, status);
  }

  /** `source` is the project as it was before a status deletion that moves the card: the gate lets a card already in a zone stay. */
  function validateWorkflowTransition(task: Task, status: string, source?: Project, overrideDod = false) {
    const destination = requireProject(task.projectId);
    const dodRefusal = dodCompletionRefusal(db, task, source ?? destination, destination, status);
    if (dodRefusal && !overrideDod) throw new DodIncomplete(dodRefusal, (readDod(db, task.id)?.items ?? []).filter(item => !item.checked).map(({ id, text }) => ({ id, text })), dodContext(db, task, destination, status));
    const gate = source ? gateRefusal(task, status, source, requireProject(task.projectId)) : planGate(task, status);
    if (gate) throw new Error(gate);
    // The source status is judged by the project it was in, the target by the project as it is now (they differ in a deletion move).
    const sourcePolicy = getWorkflowPolicy(source ?? requireProject(task.projectId));
    const policy = getWorkflowPolicy(requireProject(task.projectId));
    if (status !== task.status && sourcePolicy.bugfixStatus && policy.doneStatus && task.status === sourcePolicy.bugfixStatus && status === policy.doneStatus)
      throw new Error("Cannot move directly from bugfix to done: failed review or testing must be resolved first");
  }
  const statusLogSchema = z.object({ by: z.string().trim().min(1), cause: z.string().trim().min(1).optional() }).strict();
  /** The comment the last status entry wrote; the epic roll-up reads it right after its own write. */
  let lastStatusComment: Comment | null = null;
  /** Every status change writes its history entry here, in the write's own transaction: no caller can skip it. */
  function writeStatusEntry(task: Task, status: string, log: StatusLog | undefined, fromLabel?: string): void {
    revokeDodOverrideGrants(db, task.id);
    const project = requireProject(task.projectId);
    transitionDod(db, project, task.id, status);
    const { by, cause } = statusLogSchema.parse(log ?? { by: "Work Board" });
    const label = statusLabel(status, requireProject(task.projectId).statuses);
    // A deletion move names the old status by its own label, which the history keeps after the status is gone.
    const body = fromLabel ? `Status: ${fromLabel} → ${label}${cause ? ` (${cause})` : ""}` : `Status changed to ${label} by ${by}${cause ? ` (${cause})` : ""}`;
    lastStatusComment = createComment({ taskId: task.id, kind: "system", authorName: by, body });
  }
  /** A queued card changing status, in the write's own transaction; the writes that carry no actor name are automatic. */
  function queueStatusGate(task: Task, status: string, log: StatusLog | undefined): void {
    if (status === task.status) return;
    const automatic = log === undefined || log.by === "Work Board";
    queueStatusChange(db, task.id, status, { automatic, by: log?.by ?? "Work Board", ...(log?.cause ? { cause: log.cause } : {}) });
  }
  /**
   * `relocation` marks a status move made by a status deletion, run after the new list, policy and flags are written: it
   * names the old label, keeps the project as it was (`source`) for the old status's meaning, and leaves the card's epic
   * and parent unjudged.
   */
  const updateTaskTransaction = db.transaction(
    (id: string, input: UpdateTaskInput, relocation?: { fromLabel: string; source: Project }): Task => {
      const current = requireTask(id);
      const status = input.status ?? current.status;
      if (input.closerThreadId && !getTaskThreadByThreadId(id, input.closerThreadId) && !db.prepare<[string, string]>("SELECT 1 FROM task_pauses WHERE task_id=? AND thread_id=? AND signal='manual'").get(id, input.closerThreadId))
        // A card this write closes holds no slot, so the takeover is not held for want of one.
        endPauses(db, id, isClosedStatus(requireProject(current.projectId), status) ? "status_change" : "takeover", input.closerThreadId);
      const type = input.type ?? current.type;
      if (current.type === "epic" && type === "task" && dodEnabled(db, current.projectId))
        throw new Error("An epic cannot be converted to a task while Definition of done enrollment is enabled");
      if (type === "epic" && current.type !== "epic" && db.prepare("SELECT 1 FROM task_dod WHERE task_id=?").get(id))
        throw new Error("A card with a Definition of done cannot be converted to an epic");
      validateTaskStatus(current.projectId, status, current.key);
      // The gate reads the resulting type: converting an epic and moving it in one update is judged as the task it becomes.
      validateWorkflowTransition({ ...current, type }, status, relocation?.source, !!input.dodOverride);
      const parentTaskId =
        input.parentTaskId === undefined
          ? current.parentTaskId
          : input.parentTaskId;
      const epicId = input.epicId === undefined ? current.epicId : input.epicId;
      // A status deletion moves archived cards too; their unchanged epic and parent are not judged again.
      if (!relocation) {
        validateTaskEpic(current.projectId, type, epicId, parentTaskId, id);
        validateTaskParent(current.projectId, parentTaskId, id);
      }

      let position = current.position;
      if (status !== current.status) {
        position =
          db
            .prepare<[string, Task["status"]], { position: number }>(
              `
              SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
              FROM tasks WHERE project_id = ? AND status = ?
            `,
            )
            .get(current.projectId, status)?.position ?? POSITION_STEP;
      }

      if (status !== current.status) {
        const actor = input.closerThreadId ?? "owner";
        const linked = actor === "owner" || Boolean(getTaskThreadByThreadId(id, actor)) || Boolean(db.prepare<[string, string]>("SELECT 1 FROM task_pauses WHERE task_id=? AND thread_id=? AND signal='manual'").get(id, actor));
        endPauses(db, id, linked || isClosedStatus(requireProject(current.projectId), status) ? "status_change" : "takeover", actor, { keepEventWait: input.keepEventWait });
      }
      queueStatusGate(current, status, input.statusLog);
      trackClosure(current, status, input.closerThreadId, relocation?.source);
      const now = nowIso();
      // The status guard refuses a change under an applied pause: the event pause the automatic move keeps is set aside for this one write.
      const aside = (applied: 0 | 1) => { if (input.keepEventWait) db.prepare<[number, string]>("UPDATE task_pauses SET applied=? WHERE task_id=? AND signal='manual' AND (wait_pr IS NOT NULL OR wait_task_id IS NOT NULL)").run(applied, id); };
      aside(0);
      db.prepare<
        [
          string,
          string,
          Task["status"],
          Task["priority"],
          string | null,
          string | null,
          Task["type"],
          string | null,
          number,
          string,
          string,
        ]
      >(
        `
        UPDATE tasks SET
          title = ?, description = ?, status = ?, priority = ?, due_date = ?,
          parent_task_id = ?, type = ?, epic_id = ?, position = ?, updated_at = ?
        WHERE id = ?
      `,
      ).run(
        input.title === undefined
          ? current.title
          : requireNonEmpty(input.title, "Task title"),
        input.description ?? current.description,
        status,
        input.priority ?? current.priority,
        input.dueDate === undefined
          ? current.dueDate
          : validateDueDate(input.dueDate),
        parentTaskId,
        type,
        epicId,
        position,
        now,
        id,
      );
      aside(1);
      // A write without an author, such as the attachment-link cleanup, keeps the last edit's attribution.
      if (input.description !== undefined && input.description !== current.description && input.authorName !== undefined) {
        const approval = inWorkNow(requireProject(current.projectId), status)
          ? db.prepare<[string], { approved_at: string | null }>("SELECT approved_at FROM task_plans WHERE task_id=? AND approved_version IS NOT NULL").get(id)?.approved_at
          : null;
        db.prepare("UPDATE tasks SET description_edited_at=?, description_edited_by=?, description_edited_after_approval=? WHERE id=?")
          .run(now, input.authorName, approval ?? null, id);
      }
      if (input.progressNote !== undefined) {
        db.prepare("UPDATE tasks SET progress_note=?, progress_updated_at=?, progress_updated_by=?, progress_kind=NULL, pending_report_id=NULL, progress_revision=progress_revision+1 WHERE id=?")
          .run(input.progressNote, input.progressNote === null ? null : nowIso(), input.progressNote === null ? null : input.authorName ?? "You", id);
      }
      const updated = requireTask(id);
      if (status !== current.status && status === resolveRoles(requireProject(current.projectId)).canceled) cancellationListener?.(id);
      if (status !== current.status) writeStatusEntry(current, status, input.statusLog, relocation?.fromLabel);
      if (input.dodOverride) createComment({ taskId: id, kind: "system", authorName: input.dodOverride.actor, body: `Definition of done override by ${input.dodOverride.actor}: ${input.dodOverride.reason}` });
      syncPlanDebt(db, id);
      advanceEpicFor(updated, current, relocation?.source);
      if (input.dodOverride && db.prepare("SELECT 1 FROM task_dod WHERE task_id=?").get(id)) {
        if (!dodMeter) throw new Error("Definition of done size measurement is unavailable");
        dodMeter(id);
      }
      return updated;
    },
  );

  /** The latest attributed description edit; `followedApproval` is the approval time it came after, if made in work. */
  function getDescriptionEdit(id: string): { editedAt: string; editedBy: string; followedApproval: string | null } | null {
    return db.prepare<[string], { editedAt: string; editedBy: string; followedApproval: string | null }>(
      "SELECT description_edited_at AS editedAt, description_edited_by AS editedBy, description_edited_after_approval AS followedApproval FROM tasks WHERE id=? AND description_edited_at IS NOT NULL",
    ).get(id) ?? null;
  }

  function updateTask(id: string, input: UpdateTaskInput): Task {
    assertNoSecrets(input.title, "title");
    assertNoSecrets(input.description, "description");
    assertNoSecrets(input.progressNote ?? undefined, "current state");
    if (input.progressNote != null && Buffer.byteLength(input.progressNote, "utf8") > 4096)
      throw new Error("Current state exceeds 4 KB; keep it to current state and move details to a comment or attachment");
    return closureScope(() => updateTaskTransaction(id, input), true);
  }

  /**
   * A check replaced across cards is one chain over two cards of one tracker. Leaving the tracker, or being deleted, is allowed
   * only for a set that holds both ends; otherwise one end would be left with a link to a card that is gone or elsewhere.
   */
  function assertNoCrossCardChainSplit(taskIds: readonly string[], action: "delete" | "move"): void {
    const ids = [...new Set(taskIds)];
    const marks = ids.map(() => "?").join(",");
    const split = db.prepare<string[], { id: string; other_task: string }>(`
      SELECT q.id AS id, o.task_id AS other_task FROM task_questions q
      JOIN task_questions o ON o.id IN (json_extract(q.payload, '$.supersededBy'), json_extract(q.payload, '$.supersedes'))
      WHERE q.task_id IN (${marks}) AND o.task_id <> q.task_id AND o.task_id NOT IN (${marks}) LIMIT 1
    `).get(...ids, ...ids);
    if (!split) return;
    const other = getTask(split.other_task);
    throw new Error(`Question ${split.id} replaced or was replaced by a check on ${other?.key ?? split.other_task}, so this card cannot be ${action === "delete" ? "deleted" : "moved to another tracker"} without it: its supersede link would be stranded. ${action === "delete" ? "Delete or archive" : "Move"} both cards together, or archive this one.`);
  }

  const scheduleTemplate = db.prepare("SELECT 1 FROM task_schedules WHERE template_task_id=?");

  const moveTaskToProjectTransaction = db.transaction(
    (id: string, projectId: string, agentThreadId?: string | null): MoveTaskToProjectResult => {
      const root = requireTask(id);
      const target = requireProject(projectId);
      if (root.projectId === target.id) return { task: root, moved: [] };
      const source = requireProject(root.projectId);
      const moving = archiveFamily(root.id);
      if (moving.some(task => scheduleTemplate.get(task.id)))
        throw new Error("This card was a schedule template and keeps its schedule history in its project. Archive it instead, or create a new card in the target project.");
      for (const task of moving) validateTaskStatus(target.id, task.status, task.key);
      // The whole family stays in the source when any non-epic card would enter the destination's gated work zone.
      for (const task of moving) {
        const dodRefusal = dodCompletionRefusal(db, task, source, target, task.status);
        if (dodRefusal) throw new Error(`${dodRefusal}; the whole family stays in ${source.prefix}`);
        const refusal = gateRefusal(task, task.status, source, target);
        if (refusal) throw new Error(`${refusal}; the whole family stays in ${source.prefix} because of ${task.key}`);
      }
      const movingIds = new Set(moving.map((task) => task.id));
      assertNoCrossCardChainSplit([...movingIds], "move");

      const allocated = db
        .prepare<[number, string, number]>(
          `
          UPDATE projects
          SET next_task_number = next_task_number + ?
          WHERE id = ? AND next_task_number = ?
        `,
        )
        .run(moving.length, target.id, target.nextTaskNumber);
      if (allocated.changes !== 1) {
        throw new Error(`Could not allocate task numbers for ${target.id}`);
      }

      const nextPosition = db.prepare<
        [string, Task["status"]],
        { position: number }
      >(
        `
        SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
        FROM tasks WHERE project_id = ? AND status = ?
      `,
      );
      const recordAlias = db.prepare<[string, number, string]>(
        `
        INSERT INTO task_key_aliases (prefix, number, task_id) VALUES (?, ?, ?)
        ON CONFLICT (prefix, number) DO UPDATE SET task_id = excluded.task_id
      `,
      );
      const dropAlias = db.prepare<[string, number]>(
        "DELETE FROM task_key_aliases WHERE prefix = ? AND number = ?",
      );
      const moveRow = db.prepare<
        [string, number, number, string | null, string | null, string, string]
      >(
        `
        UPDATE tasks
        SET project_id = ?, number = ?, position = ?, parent_task_id = ?, epic_id = ?,
          updated_at = ?
        WHERE id = ?
      `,
      );
      const targetLabelByName = db.prepare<[string, string], LabelRow>(
        "SELECT * FROM labels WHERE project_id = ? AND name = ?",
      );
      const clearTaskLabels = db.prepare<[string]>(
        "DELETE FROM task_labels WHERE task_id = ?",
      );
      const insertTaskLabel = db.prepare<[string, string]>(
        `
        INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)
        ON CONFLICT (task_id, label_id) DO NOTHING
      `,
      );

      const updatedAt = nowIso();
      const moved = moving.map((task, index) => {
        revokeDodCheckGrants(db, task.id);
        revokeDodOverrideGrants(db, task.id);
        endPauses(db, task.id, agentThreadId && !getTaskThreadByThreadId(task.id, agentThreadId) ? "takeover" : "status_change", agentThreadId ?? "owner");
        leaveQueue(db, task.id, { cause: "moved", actor: agentThreadId ?? "owner" });
        stopCommitWatch(db, task.id, "moved");
        const number = target.nextTaskNumber + index;
        const sourceLabels = listLabelsForTask(task.id);
        recordAlias.run(source.prefix, task.number, task.id);
        dropAlias.run(target.prefix, number);
        moveRow.run(
          target.id,
          number,
          nextPosition.get(target.id, task.status)?.position ?? POSITION_STEP,
          task.parentTaskId && movingIds.has(task.parentTaskId)
            ? task.parentTaskId
            : null,
          task.epicId && movingIds.has(task.epicId) ? task.epicId : null,
          updatedAt,
          task.id,
        );
        if (isClosedStatus(target, task.status)) db.prepare("UPDATE tasks SET pending_report_id=NULL WHERE id=?").run(task.id);
        // A retained status can mean work in the destination even when it did not in the source.
        if (freezesDod(target, task.status)) db.prepare("UPDATE task_dod SET frozen=1 WHERE task_id=?").run(task.id);
        removeTriage(db, task.id);
        // The exemption was granted for the source tracker's policy; it does not follow the card.
        const exemption = removeExemption(db, task.id);
        if (exemption) createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: `Plan exemption cleared: ${task.key} moved to ${target.prefix} (recorded by @thread:${exemption.byThreadId}: ${exemption.reason})` });
        clearTaskLabels.run(task.id);
        for (const label of sourceLabels) {
          const row = targetLabelByName.get(target.id, label.name);
          const targetLabel = row
            ? labelFromRow(row)
            : createLabel({
                projectId: target.id,
                name: label.name,
                color: label.color,
              });
          insertTaskLabel.run(task.id, targetLabel.id);
        }
        syncPlanDebt(db, task.id);
        return { previousKey: task.key, task: requireTask(task.id) };
      });
      return { task: requireTask(root.id), moved };
    },
  );

  function moveTaskToProject(
    id: string,
    projectId: string,
    agentThreadId?: string | null,
  ): MoveTaskToProjectResult {
    return moveTaskToProjectTransaction(id, projectId, agentThreadId);
  }

  function renormalizeColumn(
    projectId: string,
    status: Task["status"],
    excludedTaskId: string,
  ): void {
    const rows = db
      .prepare<[string, Task["status"], string], { id: string }>(
        `
        SELECT id FROM tasks
        WHERE project_id = ? AND status = ? AND id <> ?
        ORDER BY position, id
      `,
      )
      .all(projectId, status, excludedTaskId);
    const update = db.prepare<[number, string]>(
      "UPDATE tasks SET position = ? WHERE id = ?",
    );
    rows.forEach((row, index) =>
      update.run((index + 1) * POSITION_STEP, row.id),
    );
  }

  const updatePositionTransaction = db.transaction(
    (id: string, input: UpdateTaskPositionInput): Task => {
      const task = requireTask(id);
      validateTaskStatus(task.projectId, input.status);
      validateWorkflowTransition(task, input.status);
      if (input.beforeTaskId === id || input.afterTaskId === id) {
        throw new Error("A task cannot be its own reorder neighbor");
      }

      const readNeighbor = (
        neighborId: string | null | undefined,
      ): Task | undefined => {
        if (neighborId == null) return undefined;
        const neighbor = requireTask(neighborId);
        if (
          neighbor.projectId !== task.projectId ||
          neighbor.status !== input.status
        ) {
          throw new Error(
            "Reorder neighbors must be in the destination project and status",
          );
        }
        return neighbor;
      };

      let before = readNeighbor(input.beforeTaskId);
      let after = readNeighbor(input.afterTaskId);
      if (before && after && before.position >= after.position) {
        throw new Error(
          "The before neighbor must sort before the after neighbor",
        );
      }

      const gapIsExhausted =
        before && after
          ? after.position - before.position <= MIN_POSITION_GAP
          : !before && after
            ? after.position <= MIN_POSITION_GAP
            : false;
      if (gapIsExhausted) {
        renormalizeColumn(task.projectId, input.status, id);
        before = readNeighbor(input.beforeTaskId);
        after = readNeighbor(input.afterTaskId);
      }

      let position: number;
      if (before && after) position = (before.position + after.position) / 2;
      else if (before) position = before.position + POSITION_STEP;
      else if (after) position = after.position / 2;
      else {
        position =
          db
            .prepare<[string, Task["status"], string], { position: number }>(
              `
              SELECT COALESCE(MAX(position), 0) + ${POSITION_STEP} AS position
              FROM tasks WHERE project_id = ? AND status = ? AND id <> ?
            `,
            )
            .get(task.projectId, input.status, id)?.position ?? POSITION_STEP;
      }

      if (input.status !== task.status) {
        const actor = input.closerThreadId ?? "owner";
        const linked = actor === "owner" || Boolean(getTaskThreadByThreadId(id, actor)) || Boolean(db.prepare<[string, string]>("SELECT 1 FROM task_pauses WHERE task_id=? AND thread_id=? AND signal='manual'").get(id, actor));
        endPauses(db, id, linked || isClosedStatus(requireProject(task.projectId), input.status) ? "status_change" : "takeover", actor);
      }
      queueStatusGate(task, input.status, input.statusLog);
      trackClosure(task, input.status, input.closerThreadId);
      db.prepare<[Task["status"], number, string, string]>(
        `
        UPDATE tasks SET status = ?, position = ?, updated_at = ? WHERE id = ?
      `,
      ).run(input.status, position, nowIso(), id);
      const moved = requireTask(id);
      if (input.status !== task.status && input.status === resolveRoles(requireProject(task.projectId)).canceled) cancellationListener?.(id);
      if (input.status !== task.status) writeStatusEntry(task, input.status, input.statusLog);
      syncPlanDebt(db, id);
      advanceEpicFor(moved, task);
      return moved;
    },
  );

  function updatePosition(id: string, input: UpdateTaskPositionInput): Task {
    return closureScope(() => updatePositionTransaction(id, input), true);
  }

  function archiveFamily(id: string): Task[] {
    const root = requireTask(id);
    const members = root.type === "epic" ? listTasks({ epicId: root.id }) : [];
    return [root, ...members, ...[root, ...members].flatMap(task => listSubtasks(task.id))];
  }

  const setTaskArchived = db.transaction((id: string, archived: boolean): Task[] => {
    const root = requireTask(id);
    if (archived && root.archivedAt || !archived && !root.archivedAt) return [];
    const parentId = root.parentTaskId ?? root.epicId;
    if (!archived && parentId && requireTask(parentId).archivedAt)
      throw new Error(`Restore parent ${requireTask(parentId).key} first`);
    const family = archiveFamily(id);
    if (archived && family.some(task => !isClosedStatus(requireProject(task.projectId), task.status)))
      throw new Error("Complete or cancel the task and its children before archiving");
    const timestamp = nowIso();
    const changed = family.filter(task => archived ? !task.archivedAt : Boolean(task.archivedAt));
    const update = db.prepare<[string | null, string, string]>("UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?");
    for (const task of changed) { update.run(archived ? timestamp : null, timestamp, task.id); if (archived) { leaveQueue(db, task.id, { cause: "archived", actor: "Work Board" }); stopCommitWatch(db, task.id, "archived"); } syncPlanDebt(db, task.id); }
    return changed.map(task => requireTask(task.id));
  });

  const archiveCompletedTasks = db.transaction((projectId: string, inactiveBefore?: string): Task[] => {
    requireProject(projectId);
    const changed: Task[] = [];
    for (const task of listTasks({ projectId, archive: "active", parentTaskId: null })) {
      // The root is part of its own family, so a root that is not closed can never archive; skip before building the family.
      if (!isClosedStatus(requireProject(projectId), task.status)) continue;
      const family = archiveFamily(task.id);
      if (inactiveBefore && family.some(member => !member.archivedAt && (
        member.updatedAt > inactiveBefore ||
        db.prepare<{ taskId: string; cutoff: string }, { found: number }>(`
          SELECT 1 AS found WHERE
            EXISTS (SELECT 1 FROM comments WHERE task_id = @taskId AND created_at > @cutoff)
            OR EXISTS (SELECT 1 FROM attachments a LEFT JOIN comments c ON c.id = a.comment_id
              WHERE (a.task_id = @taskId OR c.task_id = @taskId) AND a.created_at > @cutoff)
            OR EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id = @taskId AND
              ${NOT_ITERATION_QUESTION} AND ((${OPEN_QUESTION_SQL}) OR json_extract(q.payload, '$.updatedAt') > @cutoff))
            OR EXISTS (SELECT 1 FROM task_threads WHERE task_id = @taskId AND live_status IN ('starting', 'working'))
        `).get({ taskId: member.id, cutoff: inactiveBefore })
      ))) continue;
      if (family.every(member => isClosedStatus(requireProject(projectId), member.status)))
        changed.push(...setTaskArchived(task.id, true));
    }
    return changed;
  });

  function deleteTask(id: string): boolean {
    if (scheduleTemplate.get(id))
      throw new Error("This card was a schedule template and keeps its schedule history. Archive it instead; a card that is not finished needs Done or Canceled first.");
    return db.transaction(() => {
      assertNoCrossCardChainSplit([id], "delete");
      leaveQueue(db, id, { cause: "deleted", actor: "Work Board" });
      return db.prepare<[string]>("DELETE FROM tasks WHERE id = ?").run(id).changes > 0;
    })();
  }

  function getLabel(id: string): Label | undefined {
    const row = getLabelRow.get(id);
    return row ? labelFromRow(row) : undefined;
  }

  function requireLabel(id: string): Label {
    const label = getLabel(id);
    if (!label) throw new Error(`Label not found: ${id}`);
    return label;
  }

  function createLabel(input: CreateLabelInput): Label {
    assertNoSecrets(input.name, "label name");
    const id = createUlid();
    requireProject(input.projectId);
    db.prepare<[string, string, string, string]>(
      `
      INSERT INTO labels (id, project_id, name, color) VALUES (?, ?, ?, ?)
    `,
    ).run(
      id,
      input.projectId,
      requireNonEmpty(input.name, "Label name"),
      requireNonEmpty(input.color, "Label color"),
    );
    return requireLabel(id);
  }

  function listLabels(projectId: string): Label[] {
    return db
      .prepare<
        [string],
        LabelRow
      >("SELECT * FROM labels WHERE project_id = ? ORDER BY name COLLATE NOCASE, id")
      .all(projectId)
      .map(labelFromRow);
  }

  function updateLabel(id: string, input: UpdateLabelInput): Label {
    const current = requireLabel(id);
    assertNoSecrets(input.name, "label name");
    db.prepare<[string, string, string]>(
      "UPDATE labels SET name = ?, color = ? WHERE id = ?",
    ).run(
      input.name === undefined
        ? current.name
        : requireNonEmpty(input.name, "Label name"),
      input.color === undefined
        ? current.color
        : requireNonEmpty(input.color, "Label color"),
      id,
    );
    return requireLabel(id);
  }

  function deleteLabel(id: string): boolean {
    return (
      db.prepare<[string]>("DELETE FROM labels WHERE id = ?").run(id).changes >
      0
    );
  }

  function addTaskLabel(taskId: string, labelId: string): TaskLabel {
    const task = requireTask(taskId);
    const label = requireLabel(labelId);
    if (task.projectId !== label.projectId) {
      throw new Error("A task can only use labels from its own project");
    }
    db.prepare<[string, string]>(
      `
      INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)
      ON CONFLICT (task_id, label_id) DO NOTHING
    `,
    ).run(taskId, labelId);
    return { taskId, labelId };
  }

  function removeTaskLabel(taskId: string, labelId: string): boolean {
    return (
      db
        .prepare<
          [string, string]
        >("DELETE FROM task_labels WHERE task_id = ? AND label_id = ?")
        .run(taskId, labelId).changes > 0
    );
  }

  function listTaskLabels(taskId: string): TaskLabel[] {
    return db
      .prepare<
        [string],
        TaskLabelRow
      >("SELECT task_id, label_id FROM task_labels WHERE task_id = ? ORDER BY label_id")
      .all(taskId)
      .map(taskLabelFromRow);
  }

  // Project-wide batch reads for archive capture: one statement per table instead of one per task.
  function listTaskLabelsForProject(projectId: string): TaskLabel[] {
    return db
      .prepare<[string], TaskLabelRow>(
        `SELECT tl.task_id, tl.label_id FROM task_labels tl
         JOIN tasks t ON t.id = tl.task_id WHERE t.project_id = ?
         ORDER BY tl.task_id, tl.label_id`,
      )
      .all(projectId)
      .map(taskLabelFromRow);
  }

  function listLabelsForTask(taskId: string): Label[] {
    return db
      .prepare<[string], LabelRow>(
        `
        SELECT l.* FROM labels l
        JOIN task_labels tl ON tl.label_id = l.id
        WHERE tl.task_id = ?
        ORDER BY l.name COLLATE NOCASE, l.id
      `,
      )
      .all(taskId)
      .map(labelFromRow);
  }

  function getComment(id: string): Comment | undefined {
    const row = getCommentRow.get(id);
    return row ? commentFromRow(row) : undefined;
  }

  function requireComment(id: string): Comment {
    const comment = getComment(id);
    if (!comment) throw new Error(`Comment not found: ${id}`);
    return comment;
  }

  /**
   * A merge record says its PR was delivered: the card's one link with that number, if it is unconfirmed or a discovered
   * `related`, becomes a confirmed delivering link, in the record's transaction. A manual role, an excluded link and a
   * number shared by several links are left alone (the gate still counts the record).
   */
  function confirmMergedLink(taskId: string, pr: number): void {
    const named = db.prepare<[string, number], { identity: string; payload: string }>(
      "SELECT identity, payload FROM task_pr_links WHERE task_id=? AND json_extract(payload,'$.number')=? AND COALESCE(json_extract(payload,'$.excluded'),0)=0",
    ).all(taskId, pr);
    if (named.length !== 1) return;
    const link = prLinkSchema.parse(JSON.parse(named[0]!.payload));
    if (link.source === "manual" || (link.confirmed && link.role !== "related")) return;
    db.prepare<[string, string, string]>("UPDATE task_pr_links SET payload=? WHERE task_id=? AND identity=?")
      .run(JSON.stringify({ ...link, confirmed: true, role: "delivers", updatedAt: new Date().toISOString() }), taskId, named[0]!.identity);
    if (!link.confirmed) recordPlanDebtEvent(db, taskId, `pr:${prIdentity(link)}`);
    insertComment({ taskId, kind: "system", authorName: "Work Board", presetName: null, threadId: null, body: `${link.repository}#${link.number} confirmed as delivering: a merge was recorded on this card` });
  }

  const createComment = (input: CreateCommentInput): Comment => db.transaction(() => {
    const comment = insertComment(input);
    if (comment.evidence?.kind === "merge") confirmMergedLink(comment.taskId, comment.evidence.pr);
    return comment;
  })();

  function insertComment(input: CreateCommentInput): Comment {
    assertNoSecrets(input.body, "comment body");
    assertNoSecrets(input.authorName, "comment author");
    assertNoSecrets(input.presetName ?? undefined, "comment preset");
    const evidence =
      input.evidence === undefined
        ? undefined
        : evidenceSchema.parse(input.evidence);
    if (evidence) assertNoSecretsInValue(evidence, "evidence");
    const id = createUlid();
    requireTask(input.taskId);
    if (input.kind === "agent" && input.threadId && !getTaskThreadByThreadId(input.taskId, input.threadId)) {
      const author = db.prepare<[string, string]>("SELECT 1 FROM task_pauses WHERE task_id=? AND thread_id=? AND signal='manual'").get(input.taskId, input.threadId);
      if (!author) endPauses(db, input.taskId, "takeover", input.threadId);
    }
    db.prepare<
      [
        string,
        string,
        Comment["kind"],
        string,
        string | null,
        string | null,
        string,
        string,
        string | null,
      ]
    >(
      `
      INSERT INTO comments (
        id, task_id, kind, author_name, preset_name, thread_id, body,
        created_at, evidence
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      input.taskId,
      input.kind,
      requireNonEmpty(input.authorName, "Comment authorName"),
      input.presetName ?? null,
      validateThreadId(input.threadId ?? null),
      input.body,
      nowIso(),
      evidence ? JSON.stringify(evidence) : null,
    );
    // Older journal rows retain their insertion order until an import establishes
    // an explicit causal sequence. New entries always follow that baseline.
    if (input.kind === "system" && input.body.startsWith("Definition of done ")) {
      db.prepare(`UPDATE comments SET dod_order=(SELECT MAX(COALESCE(MAX(dod_order), 0),
        (SELECT COUNT(*) FROM comments WHERE task_id=? AND id<>? AND kind='system' AND body LIKE 'Definition of done %' AND dod_order IS NULL))
        FROM comments WHERE task_id=?) + 1 WHERE id=?`).run(input.taskId, id, input.taskId, id);
    }
    return requireComment(id);
  }

  function listComments(taskId: string): Comment[] {
    return db
      .prepare<[string], CommentRow>(
        `
        SELECT * FROM comments WHERE task_id = ? ORDER BY created_at, rowid
      `,
      )
      .all(taskId)
      .map(commentFromRow);
  }

  // Narrow reads of one card's history: a caller that shows, counts or checks a few comments loads only their texts.

  /** Comments strictly between two comments of the card, in listComments order. */
  const COMMENT_RANGE = `task_id = @taskId
    AND (@after IS NULL OR (created_at, rowid) > (SELECT created_at, rowid FROM comments WHERE id = @after))
    AND (@before IS NULL OR (created_at, rowid) < (SELECT created_at, rowid FROM comments WHERE id = @before))`;
  const rangeParams = (taskId: string, range: CommentRange) => ({ taskId, after: range.after ?? null, before: range.before ?? null });

  function hasComment(taskId: string, id: string): boolean {
    return db.prepare<[string, string]>("SELECT 1 FROM comments WHERE id = ? AND +task_id = ?").get(id, taskId) !== undefined;
  }

  function countCommentsByKind(taskId: string, range: CommentRange = {}): Map<Comment["kind"], number> {
    return new Map(db
      .prepare<[ReturnType<typeof rangeParams>], { kind: Comment["kind"]; n: number }>(
        `SELECT kind, COUNT(*) AS n FROM comments WHERE ${COMMENT_RANGE} GROUP BY kind`,
      )
      .all(rangeParams(taskId, range))
      .map((row) => [row.kind, row.n]));
  }

  function latestCommentId(taskId: string): string | null {
    return db
      .prepare<[string], { id: string }>("SELECT id FROM comments WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(taskId)?.id ?? null;
  }

  /** The newest `limit` comments of the range, oldest first. */
  function listLatestComments(taskId: string, limit: number, range: CommentRange & { kinds?: readonly string[] } = {}): Comment[] {
    return db
      .prepare<[ReturnType<typeof rangeParams> & { kinds: string; limit: number }], CommentRow>(
        `SELECT * FROM comments WHERE ${COMMENT_RANGE} AND kind IN (SELECT value FROM json_each(@kinds))
         ORDER BY created_at DESC, rowid DESC LIMIT @limit`,
      )
      .all({ ...rangeParams(taskId, range), kinds: JSON.stringify(range.kinds ?? COMMENT_KINDS), limit })
      .reverse()
      .map(commentFromRow);
  }

  /** The newest agent comments that name their session, oldest first, without the texts. */
  function listLatestAgentReports(taskId: string, limit: number): { id: string; threadId: string; createdAt: string }[] {
    return db
      .prepare<[string, number], Pick<CommentRow, "id" | "thread_id" | "created_at">>(
        `SELECT id, thread_id, created_at FROM comments WHERE task_id = ? AND kind = 'agent' AND thread_id <> ''
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(taskId, limit)
      .reverse()
      .map((row) => ({ id: row.id, threadId: row.thread_id!, createdAt: row.created_at }));
  }

  function listEvidenceComments(taskId: string): Comment[] {
    return db
      .prepare<[string], CommentRow>("SELECT * FROM comments WHERE task_id = ? AND evidence IS NOT NULL ORDER BY created_at, rowid")
      .all(taskId)
      .map(commentFromRow);
  }

  function listDecisions(taskId: string): Comment[] {
    return db
      .prepare<[string], CommentRow>("SELECT * FROM comments WHERE task_id = ? AND decision = 1 ORDER BY created_at, rowid")
      .all(taskId)
      .map(commentFromRow);
  }

  /** System comments whose last line is one of `lines`. Compared as bytes: SQLite's text functions stop at a NUL. */
  function listSystemCommentsEndingWith(taskId: string, lines: readonly string[]): Comment[] {
    return db
      .prepare<[string, string], CommentRow>(
        `SELECT * FROM comments WHERE task_id = ? AND kind = 'system' AND EXISTS (
           SELECT 1 FROM json_each(?) WHERE body = value
             OR substr(CAST(body AS BLOB), -length(CAST(value AS BLOB)) - 1) = CAST(char(10) || value AS BLOB)
         ) ORDER BY created_at, rowid`,
      )
      .all(taskId, JSON.stringify(lines))
      .map(commentFromRow);
  }

  /** The attach and detach notes of the card's sessions, oldest first, without the texts. */
  function listThreadAttachNotes(taskId: string): { threadId: string; parentFallback: boolean }[] {
    return db
      .prepare<[string], { thread_id: string; fallback: number }>(
        `SELECT thread_id, body GLOB 'Thread attached (parent fallback):*' AS fallback FROM comments
         WHERE task_id = ? AND kind = 'system' AND thread_id <> ''
           AND (body GLOB 'Thread attached (parent fallback):*' OR body GLOB 'Thread attached:*' OR body GLOB 'Thread detached*')
         ORDER BY created_at, rowid`,
      )
      .all(taskId)
      .map((row) => ({ threadId: row.thread_id, parentFallback: row.fallback === 1 }));
  }

  /** A card's evidence records without the comment texts, for readers that only count and cite them. */
  function listEvidence(taskId: string): Pick<Comment, "id" | "taskId" | "threadId" | "createdAt" | "evidence">[] {
    return db
      .prepare<[string], Pick<CommentRow, "id" | "task_id" | "thread_id" | "created_at" | "evidence">>(
        "SELECT id, task_id, thread_id, created_at, evidence FROM comments WHERE task_id = ? AND evidence IS NOT NULL",
      )
      .all(taskId)
      .map((row) => ({
        id: row.id,
        taskId: row.task_id,
        threadId: row.thread_id,
        createdAt: row.created_at,
        evidence: evidenceSchema.parse(JSON.parse(row.evidence!)),
      }));
  }

  /**
   * The card's comments among `ids`, read by primary key. The unary plus keeps SQLite off the card's index, which would
   * walk the whole history.
   */
  function listCommentsByIds(taskId: string, ids: readonly string[]): Comment[] {
    return db
      .prepare<[string, string], CommentRow>(
        "SELECT * FROM comments WHERE id IN (SELECT value FROM json_each(?)) AND +task_id = ?",
      )
      .all(JSON.stringify(ids), taskId)
      .map(commentFromRow);
  }

  function listCommentsForProject(projectId: string): Comment[] {
    return db
      .prepare<[string], CommentRow>(
        `SELECT c.* FROM comments c JOIN tasks t ON t.id = c.task_id
         WHERE t.project_id = ? ORDER BY c.task_id, c.created_at, c.rowid`,
      )
      .all(projectId)
      .map(commentFromRow);
  }

  function getLatestAgentComment(
    taskId: string,
    excludeCommentId: string,
  ): Comment | undefined {
    const row = db
      .prepare<[string, string], CommentRow>(
        `
        SELECT * FROM comments
        WHERE task_id = ?
          AND kind = 'agent'
          AND id <> ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `,
      )
      .get(taskId, excludeCommentId);
    return row ? commentFromRow(row) : undefined;
  }

  function updateComment(id: string, input: UpdateCommentInput): Comment {
    requireComment(id);
    db.prepare<[number, string]>(
      "UPDATE comments SET notified_count = ? WHERE id = ?",
    ).run(input.notifiedCount, id);
    return requireComment(id);
  }

  function getAttachment(id: string): Attachment | undefined {
    const row = getAttachmentRow.get(id);
    return row ? attachmentFromRow(row) : undefined;
  }

  function requireAttachment(id: string): Attachment {
    const attachment = getAttachment(id);
    if (!attachment) throw new Error(`Attachment not found: ${id}`);
    return attachment;
  }

  function createAttachment(input: CreateAttachmentInput): Attachment {
    assertNoSecrets(input.fileName, "attachment filename");
    assertNoSecrets(input.mime, "attachment MIME type");
    const taskId = input.taskId ?? null;
    const commentId = input.commentId ?? null;
    if ((taskId === null) === (commentId === null)) {
      throw new Error(
        "An attachment must belong to exactly one task or comment",
      );
    }
    if (taskId !== null) requireTask(taskId);
    if (commentId !== null) requireComment(commentId);
    const id = createUlid();
    db.prepare<
      [
        string,
        string | null,
        string | null,
        string,
        string,
        number,
        string,
        number,
        string,
      ]
    >(
      `
      INSERT INTO attachments (
        id, task_id, comment_id, file_name, mime, size_bytes, blob_path,
        is_image, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      taskId,
      commentId,
      requireNonEmpty(input.fileName, "Attachment fileName"),
      requireNonEmpty(input.mime, "Attachment mime"),
      input.sizeBytes,
      validateBlobPath(input.blobPath),
      input.isImage ? 1 : 0,
      nowIso(),
    );
    return requireAttachment(id);
  }

  function listAttachmentsForTask(taskId: string): Attachment[] {
    return db
      .prepare<[string], AttachmentRow>(
        `
        SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at, id
      `,
      )
      .all(taskId)
      .map(attachmentFromRow);
  }

  function listAttachmentsForComment(commentId: string): Attachment[] {
    return db
      .prepare<[string], AttachmentRow>(
        `
        SELECT * FROM attachments WHERE comment_id = ? ORDER BY created_at, id
      `,
      )
      .all(commentId)
      .map(attachmentFromRow);
  }

  function listAttachmentsForCommentIds(commentIds: readonly string[]): Attachment[] {
    return db
      .prepare<[string], AttachmentRow>(
        "SELECT * FROM attachments WHERE comment_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id",
      )
      .all(JSON.stringify(commentIds))
      .map(attachmentFromRow);
  }

  /** Comment-owned attachments of a card, grouped in the comments' own order. */
  function listAttachmentsInCommentOrder(taskId: string): Attachment[] {
    return db
      .prepare<[string], AttachmentRow>(
        `SELECT a.* FROM attachments a JOIN comments c ON c.id = a.comment_id
         WHERE c.task_id = ? ORDER BY c.created_at, c.rowid, a.created_at, a.id`,
      )
      .all(taskId)
      .map(attachmentFromRow);
  }

  function listAttachmentsForTaskComments(taskId: string): Attachment[] {
    return db
      .prepare<[string], AttachmentRow>(
        `
        SELECT attachments.* FROM attachments
        JOIN comments ON comments.id = attachments.comment_id
        WHERE comments.task_id = ?
        ORDER BY attachments.created_at, attachments.id
      `,
      )
      .all(taskId)
      .map(attachmentFromRow);
  }

  // Task-owned and comment-owned attachments of a project; the owner is task_id or the comment's task.
  function listAttachmentsForProject(projectId: string): Attachment[] {
    return db
      .prepare<[string, string], AttachmentRow>(
        `SELECT a.* FROM attachments a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?
         UNION ALL
         SELECT a.* FROM attachments a JOIN comments c ON c.id = a.comment_id
         JOIN tasks t ON t.id = c.task_id WHERE t.project_id = ?`,
      )
      .all(projectId, projectId)
      .map(attachmentFromRow);
  }

  function updateAttachment(
    id: string,
    input: UpdateAttachmentInput,
  ): Attachment {
    requireAttachment(id);
    db.prepare<[string, string]>(
      "UPDATE attachments SET blob_path = ? WHERE id = ?",
    ).run(validateBlobPath(input.blobPath), id);
    return requireAttachment(id);
  }

  function deleteAttachment(id: string): boolean {
    return (
      db.prepare<[string]>("DELETE FROM attachments WHERE id = ?").run(id)
        .changes > 0
    );
  }

  function getTaskThread(id: string): TaskThread | undefined {
    const row = getTaskThreadRow.get(id);
    return row ? taskThreadFromRow(row) : undefined;
  }

  function getTaskThreadByThreadId(
    taskId: string,
    threadId: string,
  ): TaskThread | undefined {
    const row = db
      .prepare<[string, string], TaskThreadRow>(
        `
        SELECT * FROM task_threads WHERE task_id = ? AND thread_id = ?
      `,
      )
      .get(taskId, threadId);
    return row ? taskThreadFromRow(row) : undefined;
  }

  function listTaskThreadsByThreadId(threadId: string): TaskThread[] {
    return db
      .prepare<[string], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE thread_id = ?
        ORDER BY task_id, id
      `,
      )
      .all(threadId)
      .map(taskThreadFromRow);
  }

  function listLifecycleTaskThreads(threadId: string) {
    return db.prepare<[string], TaskThreadRow & { has_latch: number }>(`
      SELECT task_threads.*,
        EXISTS(SELECT 1 FROM pause_latches l WHERE l.task_id=task_threads.task_id AND l.thread_id=task_threads.thread_id AND l.release_on='idle') AS has_latch
      FROM task_threads WHERE thread_id = ? ORDER BY task_id, id
    `).all(threadId).map(row => ({ ...taskThreadFromRow(row), hasLatch: !!row.has_latch }));
  }

  function requireTaskThread(id: string): TaskThread {
    const thread = getTaskThread(id);
    if (!thread) throw new Error(`Task thread not found: ${id}`);
    return thread;
  }

  const nextLinkTime = (previous?: string) => new Date(Math.max(Date.now(), previous ? Date.parse(previous) + 1 : 0)).toISOString();

  function upsertTaskThread(input: UpsertTaskThreadInput): TaskThread {
    requireTask(input.taskId);
    const previous = getTaskThreadByThreadId(input.taskId, input.threadId);
    if (!previous) {
      assertNotOracleSession(db, input.threadId);
      endPauses(db, input.taskId, "takeover", input.threadId);
      // A session attached again is live again; its retired record would be a second line for the same session.
      db.prepare<[string, string]>("DELETE FROM task_retired_leads WHERE task_id = ? AND thread_id = ?").run(input.taskId, input.threadId);
    }
    const id = createUlid();
    const timestamp = nextLinkTime(previous?.updatedAt);
    db.prepare<
      [
        string,
        string,
        string,
        string,
        string,
        TaskThreadLiveStatus,
        string,
        string,
        number,
        string | null,
      ]
    >(
      `
      INSERT INTO task_threads (
        id, task_id, thread_id, preset_name, title, live_status, attached_at, updated_at, created_for_task, link_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (task_id, thread_id) DO UPDATE SET
        preset_name = excluded.preset_name,
        title = excluded.title,
        live_status = excluded.live_status,
        updated_at = excluded.updated_at,
        created_for_task = excluded.created_for_task,
        link_origin = excluded.link_origin
    `,
    ).run(
      id,
      input.taskId,
      validateThreadId(input.threadId),
      requireNonEmpty(input.presetName, "Task thread presetName"),
      requireNonEmpty(input.title, "Task thread title"),
      input.liveStatus,
      timestamp,
      timestamp,
      input.createdForTask && input.linkOrigin ? 1 : 0,
      input.linkOrigin ?? null,
    );
    if ((input.liveStatus === "starting" || input.liveStatus === "working") && previous?.liveStatus !== input.liveStatus)
      db.prepare<[string, string, string]>(`UPDATE task_threads SET last_working_at=? WHERE task_id=? AND thread_id=? AND ${workerAttachmentSql("task_threads")}`).run(timestamp, input.taskId, input.threadId);
    const thread = getTaskThreadByThreadId(input.taskId, input.threadId);
    if (!thread) throw new Error("Task thread upsert failed");
    notifyStartQueueAttachmentChanged(db, input.taskId);
    // A session that comes back after an archive: the record names this first attachment (kept for a restart), and the session is offered its last role once, after the enclosing write has settled.
    if (!previous && db.prepare<[string, string, string, string]>("UPDATE task_role_restorations SET link_id = ?, link_attached_at = ? WHERE task_id = ? AND thread_id = ? AND link_id IS NULL").run(thread.id, thread.attachedAt, input.taskId, input.threadId).changes && reattachListener) {
      const listener = reattachListener;
      queueMicrotask(() => listener(input.taskId, input.threadId));
    }
    return thread;
  }

  /** Called once, after the write that made it, for a new link whose session has a saved role from an archive; set by the lifecycle. */
  let reattachListener: ((taskId: string, threadId: string) => void) | undefined;
  function onReattachWithSavedRole(listener: (taskId: string, threadId: string) => void): void { reattachListener = listener; }

  function listTaskThreadsForTasks(taskIds: readonly string[]): TaskThread[] {
    if (!taskIds.length) return [];
    return db.prepare<string[], TaskThreadRow>(
      `SELECT * FROM task_threads WHERE task_id IN (${taskIds.map(() => "?").join(",")})
       ORDER BY task_id, attached_at, id`,
    ).all(...taskIds).map(taskThreadFromRow);
  }

  // Status plus the latest task-level update: the task row itself or a non-system comment (evidence lives on comments).
  function listTaskActivity(taskIds: readonly string[]): Map<string, { projectId: string; status: string; lastActivityAt: string; progressKind: string | null; progressUpdatedAt: string | null; pendingReportId: string | null }> {
    if (!taskIds.length) return new Map();
    return new Map(db.prepare<string[], { id: string; project_id: string; status: string; at: string; progress_kind: string | null; progress_updated_at: string | null; pending_report_id: string | null }>(
      `SELECT t.id, t.project_id, t.status, t.progress_kind, t.progress_updated_at, t.pending_report_id, MAX(t.updated_at, COALESCE(
         (SELECT MAX(c.created_at) FROM comments c WHERE c.task_id = t.id AND c.kind <> 'system'), '')) AS at
       FROM tasks t WHERE t.id IN (${taskIds.map(() => "?").join(",")})`,
    ).all(...taskIds).map((row) => [row.id, { projectId: row.project_id, status: row.status, lastActivityAt: row.at, progressKind: row.progress_kind, progressUpdatedAt: row.progress_updated_at, pendingReportId: row.pending_report_id }]));
  }

  /** The threads linked only as a parent fallback (the archived worker's parent), never a session the card chose. */
  function parentFallbackThreadIds(taskId: string): Set<string> {
    return new Set(db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND link_origin='parent'").all(taskId).map((row) => row.thread_id));
  }

  function listTaskThreadsForProject(projectId: string): TaskThread[] {
    return db
      .prepare<[string], TaskThreadRow>(
        `SELECT th.* FROM task_threads th JOIN tasks t ON t.id = th.task_id
         WHERE t.project_id = ? ORDER BY th.task_id, th.id`,
      )
      .all(projectId)
      .map(taskThreadFromRow);
  }

  function listTaskThreads(taskId: string): TaskThread[] {
    return db
      .prepare<[string], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE task_id = ?
        ORDER BY
          CASE WHEN live_status IN ('completed', 'failed') THEN 1 ELSE 0 END,
          attached_at DESC,
          id DESC
      `,
      )
      .all(taskId)
      .map(taskThreadFromRow);
  }

  function updateTaskThreadStatus(
    id: string,
    liveStatus: TaskThreadLiveStatus,
  ): TaskThread {
    const previous = getTaskThread(id);
    if (!previous) throw new Error(`Task thread not found: ${id}`);
    const at = nextLinkTime(previous.updatedAt);
    db.prepare<[TaskThreadLiveStatus, string, TaskThreadLiveStatus, TaskThreadLiveStatus, string, string]>(
      `UPDATE task_threads SET live_status = ?, updated_at = ?, last_working_at = CASE WHEN ? IN ('starting','working') AND live_status <> ? AND ${workerAttachmentSql("task_threads")} THEN ? ELSE last_working_at END WHERE id = ?`,
    ).run(liveStatus, at, liveStatus, liveStatus, at, id);
    if (previous.liveStatus !== liveStatus) notifyStartQueueAttachmentChanged(db, previous.taskId);
    return requireTaskThread(id);
  }

  function setLinkLiveStatusIf(id: string, expected: { liveStatus: TaskThreadLiveStatus; updatedAt: string }, next: TaskThreadLiveStatus): TaskThread | undefined {
    const changed = db.prepare("UPDATE task_threads SET live_status=?, updated_at=? WHERE id=? AND live_status=? AND updated_at=?")
      .run(next, nextLinkTime(expected.updatedAt), id, expected.liveStatus, expected.updatedAt).changes;
    return changed ? requireTaskThread(id) : undefined;
  }

  const deleteTaskThread = db.transaction((id: string): boolean => {
    const removed = db.prepare<[string], { task_id: string; thread_id: string }>("DELETE FROM task_threads WHERE id = ? RETURNING task_id, thread_id").get(id);
    if (removed) {
      revokeDodCheckGrants(db, removed.task_id, { holder: removed.thread_id });
      // A detach, a release or a deletion is not an archive: no saved role may outlive it.
      db.prepare<[string, string]>("DELETE FROM task_role_restorations WHERE task_id = ? AND thread_id = ?").run(removed.task_id, removed.thread_id);
      notifyStartQueueAttachmentChanged(db, removed.task_id);
    }
    return !!removed;
  });

  /**
   * Automatic cleanup of a link: a lead (current or former) leaves a retired record, so its history survives the removal; any other
   * link just goes. An explicit detach uses `deleteTaskThread` and keeps no record.
   */
  function retireTaskThread(id: string, reason: RetiredLead["reason"]): boolean {
    const link = getTaskThread(id);
    if (link?.role === "lead")
      db.prepare<[string, string, string, string, string, string, string, string]>(
        `INSERT INTO task_retired_leads (id, task_id, thread_id, preset_name, title, attached_at, retired_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (task_id, thread_id) DO UPDATE SET id = excluded.id, preset_name = excluded.preset_name, title = excluded.title, attached_at = excluded.attached_at, retired_at = excluded.retired_at, reason = excluded.reason`,
      ).run(link.id, link.taskId, link.threadId, link.presetName, link.title, link.attachedAt, new Date().toISOString(), reason);
    const removed = deleteTaskThread(id);
    // Only an archive saves a role, and never a former lead's or an empty one: the deletion above already dropped any older record.
    if (removed && reason === "archived" && link?.role && !link.historicalLead)
      db.prepare<[string, string, string, string, string, string]>("INSERT INTO task_role_restorations (task_id, thread_id, role, captured_at, episode, project_id) VALUES (?, ?, ?, ?, ?, (SELECT project_id FROM tasks WHERE id = ?))").run(link.taskId, link.threadId, link.role, new Date().toISOString(), createUlid(), link.taskId);
    return removed;
  }

  function listRetiredLeads(taskId: string): RetiredLead[] {
    return db.prepare<[string], RetiredLeadRow>("SELECT * FROM task_retired_leads WHERE task_id = ? ORDER BY retired_at, id").all(taskId).map(retiredLeadFromRow);
  }

  function listRetiredLeadsForProject(projectId: string): RetiredLead[] {
    return db.prepare<[string], RetiredLeadRow>("SELECT r.* FROM task_retired_leads r JOIN tasks t ON t.id = r.task_id WHERE t.project_id = ? ORDER BY r.task_id, r.id").all(projectId).map(retiredLeadFromRow);
  }

  function getPreset(id: string): Preset | undefined {
    const row = getPresetRow.get(id);
    return row ? presetFromRow(row) : undefined;
  }

  function requirePreset(id: string): Preset {
    const preset = getPreset(id);
    if (!preset) throw new Error(`Preset not found: ${id}`);
    return preset;
  }

  function createPreset(input: CreatePresetInput): Preset {
    const id = createUlid();
    const environment = validatePresetEnvironment(input);
    db.prepare<
      [
        string,
        string,
        string,
        string,
        string,
        string | null,
        string,
        PresetEnvironmentKind,
        string | null,
        string | null,
        string,
        number,
        string,
      ]
    >(
      `
      INSERT INTO presets (
        id, name, provider_id, model_id, reasoning_level, service_tier,
        permission_mode,
        environment_kind, base_branch, machine_id, instructions, builtin,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      requireNonEmpty(input.name, "Preset name"),
      requireNonEmpty(input.providerId, "Preset providerId"),
      requireNonEmpty(input.modelId, "Preset modelId"),
      requireNonEmpty(input.reasoningLevel, "Preset reasoningLevel"),
      input.serviceTier,
      requireNonEmpty(input.permissionMode, "Preset permissionMode"),
      environment.environmentKind,
      environment.baseBranch,
      environment.machineId,
      input.instructions,
      input.builtin ? 1 : 0,
      nowIso(),
    );
    return requirePreset(id);
  }

  function listPresets(): Preset[] {
    return db
      .prepare<
        [],
        PresetRow
      >("SELECT * FROM presets ORDER BY builtin DESC, name COLLATE NOCASE, id")
      .all()
      .map(presetFromRow);
  }

  function updatePreset(id: string, input: UpdatePresetInput): Preset {
    const current = requirePreset(id);
    const environment = validatePresetEnvironment({
      environmentKind: input.environmentKind ?? current.environmentKind,
      baseBranch:
        input.baseBranch === undefined ? current.baseBranch : input.baseBranch,
      machineId:
        input.machineId === undefined ? current.machineId : input.machineId,
    });
    db.prepare<
      [
        string,
        string,
        string,
        string,
        string | null,
        string,
        PresetEnvironmentKind,
        string | null,
        string | null,
        string,
        number,
        string,
      ]
    >(
      `
      UPDATE presets SET
        name = ?, provider_id = ?, model_id = ?, reasoning_level = ?,
        service_tier = ?, permission_mode = ?, environment_kind = ?, base_branch = ?,
        machine_id = ?, instructions = ?, builtin = ?
      WHERE id = ?
    `,
    ).run(
      input.name === undefined
        ? current.name
        : requireNonEmpty(input.name, "Preset name"),
      input.providerId === undefined
        ? current.providerId
        : requireNonEmpty(input.providerId, "Preset providerId"),
      input.modelId === undefined
        ? current.modelId
        : requireNonEmpty(input.modelId, "Preset modelId"),
      input.reasoningLevel === undefined
        ? current.reasoningLevel
        : requireNonEmpty(input.reasoningLevel, "Preset reasoningLevel"),
      input.serviceTier === undefined ? current.serviceTier : input.serviceTier,
      input.permissionMode === undefined
        ? current.permissionMode
        : requireNonEmpty(input.permissionMode, "Preset permissionMode"),
      environment.environmentKind,
      environment.baseBranch,
      environment.machineId,
      input.instructions ?? current.instructions,
      (input.builtin ?? current.builtin) ? 1 : 0,
      id,
    );
    return requirePreset(id);
  }

  function deletePreset(id: string): boolean {
    return (
      db.prepare<[string]>("DELETE FROM presets WHERE id = ?").run(id).changes >
      0
    );
  }

  type Sequence = { projectId: string; name: string; next: number; format: string };
  type Claim = { id: number; projectId: string; name: string; value: number; rendered: string; taskId: string | null; taskKey: string; prUrl: string | null; threadId: string | null; claimedAt: string; state: "active" | "released"; releasedAt: string | null; reason: string | null };
  const sequenceSelect = `SELECT project_id AS projectId, name, next, format FROM sequences`;
  const claimSelect = `SELECT id, project_id AS projectId, name, value, rendered, task_id AS taskId, task_key AS taskKey, pr_url AS prUrl, thread_id AS threadId, claimed_at AS claimedAt, state, released_at AS releasedAt, reason FROM sequence_claims`;
  const getSequence = (projectId: string, name: string) => db.prepare<[string, string], Sequence>(`${sequenceSelect} WHERE project_id = ? AND name = ? AND deleted = 0`).get(projectId, name);
  const listSequences = (projectId: string) => db.prepare<[string], Sequence>(`${sequenceSelect} WHERE project_id = ? AND deleted = 0 ORDER BY name`).all(projectId);
  const listSequenceClaims = (projectId: string, name: string) => db.prepare<[string, string], Claim>(`${claimSelect} WHERE project_id = ? AND name = ? ORDER BY id DESC LIMIT 100`).all(projectId, name);
  const listTaskClaims = (taskId: string) => db.prepare<[string], Claim>(`${claimSelect} WHERE task_id = ? AND state = 'active' ORDER BY id DESC`).all(taskId);
  const maxClaim = (projectId: string, name: string) => db.prepare<[string, string], { max: number | null }>(`SELECT MAX(value) AS max FROM sequence_claims WHERE project_id = ? AND name = ?`).get(projectId, name)?.max ?? -1;
  function validateNext(next: number) { if (!Number.isSafeInteger(next) || next < 0 || next >= Number.MAX_SAFE_INTEGER) throw new Error("next must be a non-negative safe integer below the maximum"); }
  function createSequence(projectId: string, name: string, next: number, format: string) {
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(name)) throw new Error("Invalid sequence name");
    if (format.length > 40 || format.split("{n}").length !== 2) throw new Error("format must contain exactly one {n} and be at most 40 characters");
    assertNoSecrets(format, "format"); validateNext(next);
    return db.transaction(() => {
      if (getSequence(projectId, name)) throw new Error("Sequence already exists");
      if (next <= maxClaim(projectId, name)) throw new Error("next must exceed every claimed value");
      db.prepare<[string, string, number, string]>(`INSERT INTO sequences(project_id, name, next, format) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, name) DO UPDATE SET next=excluded.next, format=excluded.format, deleted=0`).run(projectId, name, next, format);
      return getSequence(projectId, name)!;
    })();
  }
  function setSequenceNext(projectId: string, name: string, next: number, force: boolean) {
    validateNext(next);
    return db.transaction(() => {
      if (!getSequence(projectId, name)) throw new Error("Sequence not found");
      if (!force && next <= maxClaim(projectId, name)) throw new Error("next must exceed every claimed value");
      db.prepare<[number, string, string]>(`UPDATE sequences SET next=? WHERE project_id=? AND name=?`).run(next, projectId, name);
      return getSequence(projectId, name)!;
    })();
  }
  function deleteSequence(projectId: string, name: string) {
    return db.transaction(() => {
      if (!getSequence(projectId, name)) throw new Error("Sequence not found");
      if (db.prepare<[string, string]>(`SELECT 1 FROM sequence_claims WHERE project_id=? AND name=? AND state='active' LIMIT 1`).get(projectId, name)) throw new Error("Sequence has active claims");
      db.prepare<[string, string]>(`UPDATE sequences SET deleted=1 WHERE project_id=? AND name=?`).run(projectId, name); return true;
    })();
  }
  function claimSequence(projectId: string, name: string, taskId: string, prUrl: string | null, threadId: string | null, another: boolean) {
    assertNoSecrets(prUrl ?? undefined, "PR URL");
    return db.transaction(() => {
      const seq = getSequence(projectId, name); if (!seq) throw new Error("Sequence not found");
      const task = getTask(taskId); if (!task || task.projectId !== projectId) throw new Error("Task not found in project");
      const previous = db.prepare<[string, string, string], Claim>(`${claimSelect} WHERE project_id=? AND name=? AND task_id=? AND state='active' ORDER BY id DESC LIMIT 1`).get(projectId, name, taskId);
      if (previous && !another) return previous;
      validateNext(seq.next);
      if (seq.next <= maxClaim(projectId, name)) throw new Error("next would reuse a claimed value; resync the sequence");
      db.prepare<[number, string, string]>(`UPDATE sequences SET next=? WHERE project_id=? AND name=?`).run(seq.next + 1, projectId, name);
      db.prepare<[string, string, number, string, string, string, string | null, string | null, string]>(`INSERT INTO sequence_claims(project_id,name,value,rendered,task_id,task_key,pr_url,thread_id,claimed_at,state) VALUES (?,?,?,?,?,?,?,?,?,'active')`).run(projectId, name, seq.next, seq.format.replace('{n}', String(seq.next)), task.id, task.key, prUrl, threadId, nowIso());
      return listSequenceClaims(projectId, name)[0]!;
    })();
  }
  function releaseClaim(projectId: string, name: string, value: number, reason: string) {
    assertNoSecrets(reason, "release reason"); if (!reason.trim()) throw new Error("reason must not be blank");
    return db.transaction(() => {
      const claim = db.prepare<[string, string, number], Claim>(`${claimSelect} WHERE project_id=? AND name=? AND value=? AND state='active'`).get(projectId, name, value);
      if (!claim) throw new Error("Active claim not found");
      db.prepare<[string, string, number]>(`UPDATE sequence_claims SET state='released', released_at=?, reason=? WHERE id=?`).run(nowIso(), reason, claim.id);
      return { ...claim, state: "released" as const, releasedAt: nowIso(), reason };
    })();
  }

  // Each of these writes is one transaction.
  const atomic = <A extends unknown[], R>(fn: (...args: A) => R) => {
    const run = db.transaction(fn);
    return (...args: A): R => run(...args) as R;
  };
  const deleteCard = atomic((id: string): boolean => {
    // A deleted card has nothing left to observe, so its occurrences close with it.
    const removed = deleteTask(id);
    if (removed) closeTaskOccurrences(db, id, "deleted");
    return removed;
  });

  return {
    setDodMeter: (meter: (taskId: string) => void) => { dodMeter = meter; },
    createSequence, getSequence, listSequences, listSequenceClaims, listTaskClaims, setSequenceNext, deleteSequence, claimSequence, releaseClaim,
    createFolder,
    getFolder,
    listFolders,
    updateFolder,
    deleteFolder,
    createProject,
    getProject,
    listProjects,
    updateProject,
    deleteProject,
    createTask: atomic(createTask),
    getTask,
    listTaskRows,
    listDescriptions,
    getDescriptionEdit,
    getTaskByKey,
    resolveTaskKeys,
    listTasksPage,
    staleStatusFlags,
    listTasks,
    listSubtasks,
    updateTask: atomic(updateTask),
    closures,
    closureScope,
    onCancellation: (listener: (taskId: string) => void) => { cancellationListener = listener; },
    onClosure: (listener: (closureId: string) => void) => { closureListener = listener; },
    onEpicMoved: (listener: (move: { epicId: string; commentId: string; projectId: string }) => void) => { epicMoveListener = listener; },
    planGate,
    planExemptions,
    dodGate,
    archiveFamily,
    moveTaskToProject: atomic(moveTaskToProject),
    updatePosition: atomic(updatePosition),
    deleteTask: deleteCard,
    setTaskArchived: atomic(setTaskArchived),
    archiveCompletedTasks: atomic(archiveCompletedTasks),
    createLabel,
    getLabel,
    listLabels,
    updateLabel,
    deleteLabel,
    addTaskLabel: atomic(addTaskLabel),
    removeTaskLabel: atomic(removeTaskLabel),
    listTaskLabels,
    listTaskLabelsForProject,
    listLabelsForTask,
    createComment: atomic(createComment),
    getComment,
    listComments,
    listEvidence,
    listCommentsByIds,
    hasComment,
    countCommentsByKind,
    latestCommentId,
    listLatestComments,
    listLatestAgentReports,
    listEvidenceComments,
    listDecisions,
    listSystemCommentsEndingWith,
    listThreadAttachNotes,
    listCommentsForProject,
    getLatestAgentComment,
    updateComment,
    createAttachment,
    getAttachment,
    listAttachmentsForTask,
    listAttachmentsForComment,
    listAttachmentsForCommentIds,
    listAttachmentsForTaskComments,
    listAttachmentsInCommentOrder,
    listAttachmentsForProject,
    updateAttachment,
    deleteAttachment,
    upsertTaskThread: atomic(upsertTaskThread),
    onReattachWithSavedRole,
    getTaskThread,
    getTaskThreadByThreadId,
    listTaskThreadsByThreadId,
    listLifecycleTaskThreads,
    listTaskThreads,
    parentFallbackThreadIds,
    listTaskThreadsForProject,
    listTaskThreadsForTasks,
    listTaskActivity,
    updateTaskThreadStatus: atomic(updateTaskThreadStatus),
    setLinkLiveStatusIf: atomic(setLinkLiveStatusIf),
    deleteTaskThread: atomic(deleteTaskThread),
    retireTaskThread: atomic(retireTaskThread),
    listRetiredLeads,
    listRetiredLeadsForProject,
    createPreset,
    getPreset,
    listPresets,
    updatePreset,
    deletePreset,
  };
}

export type TasksStore = ReturnType<typeof createTasksStore>;
