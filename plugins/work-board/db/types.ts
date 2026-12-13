import type { TaskSort } from "../shared/pagination.js";
import type { TaskDateFilters } from "../shared/task-dates.js";
import type { TaskStatusDefinition } from "../shared/statuses.js";
import type { Evidence } from "../shared/contract.js";
import type { Project as ProjectContract } from "../shared/contract.js";
import type {
  PRESET_ENVIRONMENT_KINDS,
  PresetPermissionMode,
  PresetReasoningLevel,
  PresetServiceTier,
  TASK_THREAD_LIVE_STATUSES,
  TaskPriority,
  TaskStatus,
  TaskType,
} from "../shared/contract.js";

export type { TaskPriority, TaskStatus };

type CommentKind = "user" | "agent" | "system";

export type TaskThreadLiveStatus = (typeof TASK_THREAD_LIVE_STATUSES)[number];

export type PresetEnvironmentKind = (typeof PRESET_ENVIRONMENT_KINDS)[number];

export const LINK_ORIGINS = ["delegate_spawn", "delegate_existing", "scheduled_spawn", "scheduled_existing", "discovery", "parent", "manual"] as const;
export type LinkOrigin = (typeof LINK_ORIGINS)[number];

export interface Folder {
  id: string;
  name: string;
  parentFolderId: string | null;
  createdAt: string;
}

export interface Project {
  workflowPolicy?: import("../shared/workflow-policy.js").WorkflowPolicy;
  autoArchiveAfterDays?: ProjectContract["autoArchiveAfterDays"];
  staleIdleMinutes?: ProjectContract["staleIdleMinutes"];
  statusNotifications?: ProjectContract["statusNotifications"];
  archiveThreadsOnClose?: ProjectContract["archiveThreadsOnClose"];
  checkReceipt?: ProjectContract["checkReceipt"];
  checkReadiness?: ProjectContract["checkReadiness"];
  doneRequiresReview?: ProjectContract["doneRequiresReview"];
  doneFromStatuses?: ProjectContract["doneFromStatuses"];
  strictPlanning?: ProjectContract["strictPlanning"];
  planFreeze?: ProjectContract["planFreeze"];
  overview?: ProjectContract["overview"];
  maxPlanIterations?: ProjectContract["maxPlanIterations"];
  ownerLanguage?: ProjectContract["ownerLanguage"];
  archiveReviewerOnApproval?: ProjectContract["archiveReviewerOnApproval"];
  notifyManagerOnPlanScopeChange?: ProjectContract["notifyManagerOnPlanScopeChange"];
  steerReviewerVerdicts?: ProjectContract["steerReviewerVerdicts"];
  planExemptionPolicy?: ProjectContract["planExemptionPolicy"];
  requireRecapApproval?: ProjectContract["requireRecapApproval"];
  sessionRoleInstructions?: ProjectContract["sessionRoleInstructions"];
  planning?: ProjectContract["planning"];
  planFlagsInitialized?: boolean;
  planningChangedAt?: ProjectContract["planningChangedAt"];
  planningPrevious?: ProjectContract["planningPrevious"];
  id: string;
  name: string;
  prefix: string;
  nextTaskNumber: number;
  statuses?: TaskStatusDefinition[];
  color: string;
  folderId: string | null;
  linkedBbProjectId: string | null;
  createdAt: string;
}

export interface Task {
  archivedAt?: string | null;
  id: string;
  projectId: string;
  number: number;
  key: string;
  title: string;
  description: string;
  progressNote: string | null;
  progressUpdatedAt: string | null;
  progressUpdatedBy: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  parentTaskId: string | null;
  type: TaskType;
  epicId: string | null;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface Label {
  id: string;
  projectId: string;
  name: string;
  color: string;
}

export interface TaskLabel {
  taskId: string;
  labelId: string;
}

export interface Comment {
  evidence?: Evidence;
  id: string;
  taskId: string;
  kind: CommentKind;
  authorName: string;
  presetName: string | null;
  threadId: string | null;
  body: string;
  notifiedCount: number;
  createdAt: string;
}

export interface Attachment {
  id: string;
  taskId: string | null;
  commentId: string | null;
  fileName: string;
  mime: string;
  sizeBytes: number;
  blobPath: string;
  isImage: boolean;
  createdAt: string;
}

export interface TaskThread {
  id: string;
  taskId: string;
  threadId: string;
  presetName: string;
  title: string;
  liveStatus: TaskThreadLiveStatus;
  attachedAt: string;
  updatedAt: string;
  /** The role this session holds on the card (a catalog key, possibly retired since); null when none was assigned. */
  role: string | null;
  /** True on a lead that another session replaced: it keeps the role as history and is no longer the card's current lead. */
  historicalLead: boolean;
}

/** A lead whose link automatic cleanup removed (its session was archived, deleted, missing, or released from a closed card): history only, never a live worker or a destination. */
export interface RetiredLead {
  id: string;
  taskId: string;
  threadId: string;
  presetName: string;
  title: string;
  attachedAt: string;
  retiredAt: string;
  reason: RetiredLeadReason;
  role: "lead";
  historicalLead: true;
}

export type RetiredLeadReason = "archived" | "deleted" | "missing" | "released";

export interface Preset {
  id: string;
  name: string;
  providerId: string;
  modelId: string;
  reasoningLevel: PresetReasoningLevel;
  serviceTier: PresetServiceTier | null;
  permissionMode: PresetPermissionMode;
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
  instructions: string;
  builtin: boolean;
  createdAt: string;
}

export interface CreateFolderInput {
  name: string;
  parentFolderId?: string | null;
}

export interface UpdateFolderInput {
  name?: string;
  parentFolderId?: string | null;
}

export interface DeleteFolderResult {
  deleted: boolean;
  movedProjectIds: string[];
  movedFolderIds: string[];
}

export interface CreateProjectInput {
  name: string;
  prefix: string;
  color: string;
  folderId?: string | null;
  linkedBbProjectId?: string | null;
}

export interface UpdateProjectInput {
  workflowPolicy?: import("../shared/workflow-policy.js").WorkflowPolicy;
  autoArchiveAfterDays?: ProjectContract["autoArchiveAfterDays"];
  staleIdleMinutes?: ProjectContract["staleIdleMinutes"];
  statusNotifications?: ProjectContract["statusNotifications"];
  archiveThreadsOnClose?: ProjectContract["archiveThreadsOnClose"];
  checkReceipt?: ProjectContract["checkReceipt"];
  checkReadiness?: ProjectContract["checkReadiness"];
  doneRequiresReview?: ProjectContract["doneRequiresReview"];
  doneFromStatuses?: ProjectContract["doneFromStatuses"];
  strictPlanning?: ProjectContract["strictPlanning"];
  planFreeze?: ProjectContract["planFreeze"];
  overview?: ProjectContract["overview"];
  maxPlanIterations?: ProjectContract["maxPlanIterations"];
  ownerLanguage?: ProjectContract["ownerLanguage"];
  archiveReviewerOnApproval?: ProjectContract["archiveReviewerOnApproval"];
  notifyManagerOnPlanScopeChange?: ProjectContract["notifyManagerOnPlanScopeChange"];
  steerReviewerVerdicts?: ProjectContract["steerReviewerVerdicts"];
  dodEnabled?: "on" | "off";
  planExemptionPolicy?: ProjectContract["planExemptionPolicy"];
  requireRecapApproval?: ProjectContract["requireRecapApproval"];
  sessionRoleInstructions?: ProjectContract["sessionRoleInstructions"];
  planning?: ProjectContract["planning"];
  name?: string;
  prefix?: string;
  color?: string;
  folderId?: string | null;
  linkedBbProjectId?: string | null;
  statuses?: TaskStatusDefinition[];
  /** Deleted status id → listed status its cards move to, in the same write. */
  statusMoves?: Record<string, string>;
  /** Who the moves of a status deletion are written as; default "You". */
  authorName?: string;
}

export interface CreateTaskInput {
  /** Supplied only by host-backed CLI and native tool paths, never by RPC input. */
  dodCreatorThreadId?: string;
  /** Supplied only from the host RPC caller context. */
  dodCreatorPluginId?: string;
  dodItems?: string[];
  agentThreadId?: string | null;
  projectId: string;
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: string | null;
  parentTaskId?: string | null;
  type?: TaskType;
  epicId?: string | null;
}

/** Who changed a status and why; the store writes it into the card history. Only these two fields are accepted. */
export interface StatusLog {
  by: string;
  cause?: string;
}

export interface UpdateTaskInput {
  /** Internal: admission already authorized in the surrounding transaction. */
  dodOverride?: { actor: string; reason: string };
  notifyStatus?: boolean;
  /** The history entry for a status change; without it the entry names Work Board and no cause. */
  statusLog?: StatusLog;
  /** The thread that closes the card; it is archived after its closing turn instead of at once. */
  closerThreadId?: string | null;
  progressNote?: string | null;
  authorName?: string;
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  dueDate?: string | null;
  parentTaskId?: string | null;
  type?: TaskType;
  epicId?: string | null;
}

export interface MoveTaskToProjectResult {
  task: Task;
  moved: Array<{ previousKey: string; task: Task }>;
}

export interface ListTasksFilters extends TaskDateFilters {
  allowStaleCursor?: boolean;
  archive?: "active" | "archived" | "all";
  projectId?: string;
  statuses?: readonly TaskStatus[];
  excludeStatuses?: readonly TaskStatus[];
  priorities?: readonly TaskPriority[];
  labelIds?: readonly string[];
  activeOnly?: boolean;
  staleStatus?: boolean;
  /** The request's one clock for the stale-status selection, so the flags shown with the page agree with it. */
  nowMs?: number;
  waitingOnOwner?: boolean;
  /** Only cards with an open plan-debt episode. */
  planDebt?: boolean;
  parentTaskId?: string | null;
  type?: TaskType;
  epicId?: string | null;
  search?: string;
  sort?: TaskSort;
  limit?: number;
  cursor?: string;
}

export interface ListTasksPage {
  tasks: Task[];
  nextCursor: string | null;
}

export interface UpdateTaskPositionInput {
  notifyStatus?: boolean;
  statusLog?: StatusLog;
  closerThreadId?: string | null;
  status: TaskStatus;
  beforeTaskId?: string | null;
  afterTaskId?: string | null;
}

export interface CreateLabelInput {
  projectId: string;
  name: string;
  color: string;
}

export interface UpdateLabelInput {
  name?: string;
  color?: string;
}

export interface CreateCommentInput {
  evidence?: Evidence;
  taskId: string;
  kind: CommentKind;
  authorName: string;
  presetName?: string | null;
  threadId?: string | null;
  body: string;
}

export interface UpdateCommentInput {
  notifiedCount: number;
}

export interface CreateAttachmentInput {
  taskId?: string | null;
  commentId?: string | null;
  fileName: string;
  mime: string;
  sizeBytes: number;
  blobPath: string;
  isImage: boolean;
}

export interface UpdateAttachmentInput {
  blobPath: string;
}

export interface UpsertTaskThreadInput {
  taskId: string;
  threadId: string;
  presetName: string;
  title: string;
  liveStatus: TaskThreadLiveStatus;
  /** Who wrote the link; null for writers that do not say. Only a spawned link (`createdForTask`) can be archived. */
  linkOrigin?: LinkOrigin | null;
  createdForTask?: boolean;
}

export interface CreatePresetInput {
  name: string;
  providerId: string;
  modelId: string;
  reasoningLevel: PresetReasoningLevel;
  serviceTier: PresetServiceTier | null;
  permissionMode: PresetPermissionMode;
  environmentKind: PresetEnvironmentKind;
  baseBranch: string | null;
  machineId: string | null;
  instructions: string;
  builtin?: boolean;
}

export interface UpdatePresetInput {
  name?: string;
  providerId?: string;
  modelId?: string;
  reasoningLevel?: PresetReasoningLevel;
  serviceTier?: PresetServiceTier | null;
  permissionMode?: PresetPermissionMode;
  environmentKind?: PresetEnvironmentKind;
  baseBranch?: string | null;
  machineId?: string | null;
  instructions?: string;
  builtin?: boolean;
}
