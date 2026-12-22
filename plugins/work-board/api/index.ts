import { initializeTasksSchema } from "../db/schema";
import { installPackWriteMonitor } from "../archive/write-monitor";
import { createContextPackStore } from "../context-pack/store";
import { workerAttachmentSql } from "../activity/qualification";
import { assertCardOrdinaryBudget, assertContextPackRecordBudget } from "../archive/card-size";
import { activeLimitHandlers } from "../active-limit";
import { diagnosticText, holdText, resumeHold, readFactsIfLimited } from "../active-limit/admission";
import { recordAudit } from "../active-limit/store";
import { activeLeadOf, sessionAvailable, setPlanExemption } from "../plan-exemption/service";
import { evaluateRecapGate } from "../plans/recap-gate";
import { refreshIterationQuestionCopy } from "../plans/iteration-question-copy";
import { dispatchOracle, type OracleSnapshot } from "../structured/oracle";
import { planIterationDecision, projectIterationHolds } from "../plans/iteration-limit";
import { noticeRecapDecision } from "../plans/recap-notice";
import { pauseMode, resumePauses, setPauseMode, startManualPause, type PauseRow } from "../pause/store";
import { drainPauseExpiryNotices } from "../pause/expiry";
import { pauseTargets } from "../pause/targets";
import { assertNoSecrets } from "../shared/secret-guard";
import { createHash, randomUUID } from "node:crypto";
import { ORACLE_HELD, UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { pausedOnOracle } from "../plans/pause";
import { oracleHeldIds } from "../db/oracle-routes";
import { OPEN_QUESTION_SQL } from "../shared/questions";
import { NOT_ITERATION_QUESTION } from "../db/iteration-questions";
import { isClosedStatus } from "../shared/workflow-policy";
import { resolveRoles } from "../shared/status-roles";
import { isClosedIn } from "../db/status-sql";
import { observeStatusNotifications } from "../status-notifications";
import { taskAdvisories } from "../advisories";
import { idleThreshold, planningOn } from "../shared/project-settings";
import { getBadgeCriteria, getBoardPreferences, getGlobalSettings, setBadgeCriteria, setBoardPreferences, setGlobalSettings } from "../global-settings";
import { activityService } from "../activity/index.js";
import { createDependencyStore } from "../dependencies/store";
import { createPlanStore, PlanError } from "../plans/store";
import { createPlanValidation } from "../plans/validator";
import { createPlanNoteStore } from "../plans/notes";
import { createRecapNoteStore } from "../plans/recap-notes";
import { buildRecapNotesBlock, orderRecapNotes, recapNotesHandoffLines } from "../shared/recap-notes";
import { deliverPlanReview, reviewerProblem, wakeReviewer } from "../plans/delivery";
import { cardInWork, noticeLeftApproved } from "../plans/notice";
import { noticeScopeChange } from "../plans/scope-notice";
import { iterationHoldInstruction, actorLabel, buildApprovalMessage, buildFeedbackMessage, buildResultCopyMessage, buildStateChangeMessage, buildReviewRequestMessage, orderNotes, type PlanNoteKind } from "../shared/plan-notes";
import { storageService } from "../storage";
import { gitSyncService } from "../git-sync/service";
import { projectConfigHandlers } from "../config";
import { replaceCatalog } from "../session-roles/service";
import { sessionRoleCatalog } from "../session-roles/catalog";
import { queueHandlers } from "../queue/rpc";
import { transitionHandlers } from "../transitions/rpc";
import { scheduleHandlers } from "../schedule/service";
import { startsForCards, type ScheduledStart } from "../schedule/store";
import { queueWaitingFor } from "../queue/start-queue";
import { wakeReturns } from "../queue/auto-dispatch";
import { createRoleGuidance, type RoleAvailability } from "../session-roles/guidance";
import { managerOf, queuePlaces } from "../queue/store";
import { attentionUiHandlers } from "../attention/rpc";
import { createLockHandlers } from "../locks/service";
import { DEFAULT_TASK_STATUSES, STALE_STATUSES, statusLabel, taskStatusesSchema } from "../shared/statuses.js";
import { createClosureService, type ClosureService } from "../closure/service";
import { attachManualLink } from "../delegate/attach";
import { PluginCliError, type BbPluginApi, type PluginRpcHandlers } from "@get-bb/plugin-sdk";
import {
  createTasksStore,
  TaskEpicError,
  type Attachment as StoredAttachment,
  type Comment as StoredComment,
  type Task as StoredTask,
  type TaskThreadLiveStatus,
  type TasksStore,
} from "../db";
import {
  AttachmentReferencedError,
  deleteAttachmentById,
  removeAttachmentBlobs,
} from "../attachments";
import { assertSessionDeliverable, deliverOrdinaryComment, notifyThread, steerThread, deliverReport } from "../steer";
import { writeDecision } from "../decision/service";
import { reportRoute, reportDeliveryMode, normalizeReportKind, reportTypes, reportGuidance } from "../config/report-notifications";
import { registerPublicApi } from "../public-api";
import { getTaskCostSpans } from "../costs";
import { reconcileTaskThreads, reconcileTaskThreadsWithAvailability, threadLiveStatus } from "../lifecycle/thread-links";
import { truncateToWidth } from "../shared/text-measure";
import { discoverRunningTaskThreads } from "../lifecycle/discovery";
import { displayName } from "../shared/display-name";
import { evaluateThreadHealth } from "../shared/thread-health";
import { environmentPullRequests } from "../git-sync/environment-prs";
import { dodService } from "../dod/service";
import { dodContext, DodIncomplete } from "../dod/completion";
import { normalizeDodText } from "../dod/text";
import { consumeGrant } from "../session-roles/grants";
import { navigationBadgeCounts } from "./badge";
import { BADGE_CRITERIA, DEFAULT_BADGE_CRITERIA } from "../shared/badge";
import { errorMessage } from "../shared/errors";
import { SecretDetectedError } from "../shared/secret-guard.js";
import { createStructuredStore } from "../structured/store";
import type { Evidence, PlanAuthor, PlanNote, RecapNote } from "../shared/contract";
import { isSideChatShapedThread } from "../shared/side-chat";
import { closeNoticeHooks } from "../plans/iteration-routing";
import {
  tasksRpcContract,
  type Attachment as AttachmentMetadata,
  type ProjectsChangedEvent,
  type SidebarProjectSummary,
  type Task,
  type TaskPullRequest,
  type TaskThread,
  type TasksChangedEvent,
  type TasksDomainError,
  type CommentsChangedEvent,
  type CommentProvider,
} from "../shared/contract";

interface TaskLabelIdRow {
  task_id: string;
  label_id: string;
}

interface CountRow {
  count: number;
}

interface PrefixRow {
  found: number;
}

interface SummaryRow {
  project_id: string;
  task_count: number;
  active_agent_count: number;
}

const MAX_THREAD_SEARCH_RESULTS = 10;

export interface TasksApiStore {
  readonly tasks: TasksStore;
  /** What happens to the threads of a card after it closed (archive decisions, turn-bound intents, notices). */
  readonly closures: ClosureService;
  transaction<T>(operation: () => T): T;
  taskLabelIds(taskIds: readonly string[]): Map<string, string[]>;
  projectTaskCount(projectId: string): number;
  projectPrefixExists(prefix: string, excludingProjectId: string): boolean;
  openTaskCount(): number;
  sidebarSummary(): SidebarProjectSummary[];
}

export function createStore(bb: BbPluginApi): TasksApiStore {
  const database = bb.storage.database();
  initializeTasksSchema(database, (message) => bb.log.info(message));
  let budgetStore: TasksApiStore | undefined;
  installPackWriteMonitor(database, taskId => { if (budgetStore) assertContextPackRecordBudget(bb, budgetStore, taskId); });
  const tasks = createTasksStore(database, (message) => bb.log.info(message));
  observeStatusNotifications(bb, tasks);
  const closures = createClosureService(bb, tasks, closeNoticeHooks(bb));
  // A closure is evaluated once, after the commit that wrote it; the RPC and CLI paths ask the same evaluation.
  tasks.onClosure((closureId) => void closures.onClosed(closureId));
  // An epic the store moved automatically is published after the commit, whichever path wrote the child.
  tasks.onEpicMoved(({ epicId, projectId }) => { publishTasksChanged(bb, epicId, projectId); publishCommentsChanged(bb, epicId); });

  const apiStore: TasksApiStore = {
    tasks,
    closures,
    transaction<T>(operation: () => T): T {
      return tasks.closureScope(() => database.transaction(operation)());
    },
    taskLabelIds(taskIds: readonly string[]): Map<string, string[]> {
      const labelsByTask = new Map<string, string[]>();
      for (const taskId of taskIds) labelsByTask.set(taskId, []);

      for (let offset = 0; offset < taskIds.length; offset += 500) {
        const ids = taskIds.slice(offset, offset + 500);
        if (ids.length === 0) continue;
        const placeholders = ids.map(() => "?").join(", ");
        const rows = database
          .prepare<string[], TaskLabelIdRow>(
            `
              SELECT task_id, label_id
              FROM task_labels
              WHERE task_id IN (${placeholders})
              ORDER BY task_id, label_id
            `,
          )
          .all(...ids);
        for (const row of rows)
          labelsByTask.get(row.task_id)?.push(row.label_id);
      }
      return labelsByTask;
    },
    projectTaskCount(projectId: string): number {
      return (
        database
          .prepare<
            [string],
            CountRow
          >(`SELECT COUNT(*) AS count FROM tasks t WHERE project_id = ?`)
          .get(projectId)?.count ?? 0
      );
    },
    projectPrefixExists(prefix: string, excludingProjectId: string): boolean {
      return Boolean(
        database
          .prepare<[string, string], PrefixRow>(
            `
              SELECT 1 AS found FROM projects
              WHERE prefix = ? COLLATE NOCASE AND id <> ?
              LIMIT 1
            `,
          )
          .get(prefix, excludingProjectId),
      );
    },
    openTaskCount(): number {
      return (
        database
          .prepare<[], CountRow>(
            `
              SELECT COUNT(*) AS count
              FROM tasks
              WHERE archived_at IS NULL AND NOT ${isClosedIn("tasks")}
            `,
          )
          .get()?.count ?? 0
      );
    },
    sidebarSummary(): SidebarProjectSummary[] {
      return database
        .prepare<[], SummaryRow>(
          `
            SELECT
              p.id AS project_id,
              COUNT(DISTINCT t.id) AS task_count,
              COUNT(DISTINCT CASE
                WHEN tt.live_status IN ('starting', 'working') AND ${workerAttachmentSql("tt")} THEN tt.thread_id
              END) AS active_agent_count
            FROM projects p
            LEFT JOIN tasks t
              ON t.project_id = p.id AND t.archived_at IS NULL
              AND t.parent_task_id IS NULL
            LEFT JOIN task_threads tt ON tt.task_id = t.id
            GROUP BY p.id
            ORDER BY p.name COLLATE NOCASE, p.id
          `,
        )
        .all()
        .map((row) => ({
          projectId: row.project_id,
          taskCount: row.task_count,
          activeAgentCount: row.active_agent_count,
        }));
    },
  };
  budgetStore = apiStore;
  tasks.setDodMeter(taskId => assertCardOrdinaryBudget(bb, apiStore, taskId));
  return apiStore;
}

class TasksDomainFailure extends Error {
  constructor(readonly detail: TasksDomainError) {
    super(detail.message);
    this.name = "TasksDomainFailure";
  }
}

function fail(code: TasksDomainError["code"], message: string): never {
  throw new TasksDomainFailure({ code, message });
}

function taskFailure(error: TasksDomainFailure) {
  return { ok: false as const, error: error.detail };
}

/** What the card meta carries of a scheduled start. */
function cardStartOf(start: ScheduledStart) {
  return { at: start.startAt, mode: start.mode, state: start.state, setter: start.setter, ...(start.manual ? { manual: true } : {}), ...(start.agent ? { agent: start.agent } : {}), ...(start.threadId ? { threadId: start.threadId } : {}), ...(start.error ? { error: start.error } : {}) };
}

export function publishTasksChanged(
  bb: BbPluginApi,
  taskId: string,
  projectId: string,
): void {
  const payload: TasksChangedEvent = { taskId, projectId };
  bb.realtime.publish("tasks:changed", payload);
  // A predecessor's status/key changes must refresh its neighbours without board-wide polling.
  const neighbours = bb.storage.database().prepare<[string, string, string], { taskId: string; projectId: string }>(`
    SELECT DISTINCT t.id AS taskId, t.project_id AS projectId FROM task_dependencies d JOIN tasks t
      ON t.id=CASE WHEN d.task_id=? THEN d.blocking_task_id ELSE d.task_id END
    WHERE d.task_id=? OR d.blocking_task_id=?
  `).all(taskId, taskId, taskId);
  for (const neighbour of neighbours) bb.realtime.publish("tasks:changed", neighbour);
  // Subtask lists on a parent's or epic's page listen for that parent, since a new child's ID is unknown there.
  const family = bb.storage.database().prepare<[string], { parent: string | null; epic: string | null }>(
    "SELECT parent_task_id AS parent, epic_id AS epic FROM tasks WHERE id=?",
  ).get(taskId);
  for (const id of new Set([family?.parent, family?.epic])) if (id) bb.realtime.publish("tasks:changed", { taskId: id, projectId });
}

export function publishProjectsChanged(
  bb: BbPluginApi,
  projectId: string | null,
): void {
  const payload: ProjectsChangedEvent = { projectId };
  bb.realtime.publish("projects:changed", payload);
}

/** Background status changes (a check tick, a manager re-read): only the settings views read these, so the board is not reloaded. */
export function publishSettingsChanged(bb: BbPluginApi, projectId: string): void {
  const payload: ProjectsChangedEvent = { projectId };
  bb.realtime.publish("settings:changed", payload);
}

/** The cards a status deletion will move, read before it commits (afterwards they no longer hold the deleted statuses). */
export function cardsInStatuses(bb: BbPluginApi, projectId: string, statuses: readonly string[]): string[] {
  if (!statuses.length) return [];
  return bb.storage.database().prepare<[string, string], { id: string }>(
    "SELECT id FROM tasks WHERE project_id = ? AND status IN (SELECT value FROM json_each(?))",
  ).all(projectId, JSON.stringify(statuses)).map((row) => row.id);
}

/** After the commit of a status deletion: one change event per moved card and one for its new history comment. */
export function publishStatusMoves(bb: BbPluginApi, projectId: string, taskIds: readonly string[]): void {
  for (const taskId of taskIds) { publishTasksChanged(bb, taskId, projectId); publishCommentsChanged(bb, taskId); }
}

export function publishCommentsChanged(bb: BbPluginApi, taskId: string): void {
  const payload: CommentsChangedEvent = { taskId };
  bb.realtime.publish("comments:changed", payload);
}

function apiTask(store: TasksApiStore, task: StoredTask): Task {
  return apiTasks(store, [task])[0]!;
}

function apiTasks(store: TasksApiStore, tasks: StoredTask[]): Task[] {
  const labelsByTask = store.taskLabelIds(tasks.map((task) => task.id));
  const exemptions = store.tasks.planExemptions(tasks);
  return tasks.map((task) => ({
    ...task,
    labelIds: labelsByTask.get(task.id) ?? [],
    ...(exemptions.has(task.id) ? { planExemption: exemptions.get(task.id)! } : {}),
  }));
}

function validateTaskParent(
  store: TasksApiStore,
  projectId: string,
  parentTaskId: string | null,
  ownTaskId?: string,
): void {
  if (parentTaskId === null) return;
  if (parentTaskId === ownTaskId) {
    fail("task_parent_invalid", "A task cannot be its own parent");
  }

  const parent = store.tasks.getTask(parentTaskId);
  if (!parent) throw new Error(`Task not found: ${parentTaskId}`);
  if (parent.projectId !== projectId) {
    fail(
      "subtask_project_mismatch",
      "A sub-task must belong to the same project as its parent",
    );
  }
  if (parent.type === "epic") {
    fail("task_epic_invalid", "Use the epic field to add a task to an epic");
  }
  if (parent.parentTaskId !== null) {
    fail(
      "subtask_depth_exceeded",
      "Tasks support at most one level of sub-tasks",
    );
  }
  if (ownTaskId && store.tasks.listSubtasks(ownTaskId).length > 0) {
    fail(
      "subtask_depth_exceeded",
      "A task with sub-tasks cannot itself become a sub-task",
    );
  }
}

function validateTaskLabels(
  store: TasksApiStore,
  projectId: string,
  labelIds: readonly string[],
): void {
  for (const labelId of labelIds) {
    const label = store.tasks.getLabel(labelId);
    if (!label || label.projectId !== projectId) {
      fail(
        "label_project_mismatch",
        `Task labels must belong to the task project: ${labelId}`,
      );
    }
  }
}

function replaceTaskLabels(
  store: TasksApiStore,
  taskId: string,
  labelIds: readonly string[],
): void {
  const current = new Set(
    store.tasks.listTaskLabels(taskId).map((link) => link.labelId),
  );
  const next = new Set(labelIds);
  for (const labelId of current) {
    if (!next.has(labelId)) store.tasks.removeTaskLabel(taskId, labelId);
  }
  for (const labelId of next) {
    if (!current.has(labelId)) store.tasks.addTaskLabel(taskId, labelId);
  }
}

function labelsChanged(
  before: readonly string[],
  after: readonly string[],
): boolean {
  if (before.length !== after.length) return true;
  const afterSet = new Set(after);
  return before.some((labelId) => !afterSet.has(labelId));
}

function labelChangeBody(
  store: TasksApiStore,
  taskId: string,
  authorName: string,
): string {
  const names = store.tasks
    .listLabelsForTask(taskId)
    .map((label) => label.name)
    .sort((left, right) => left.localeCompare(right));
  return names.length === 0
    ? `Labels cleared by ${authorName}`
    : `Labels changed to ${names.join(", ")} by ${authorName}`;
}

/** An agent may not close a card while a question to the owner is open; the owner and automatic moves are not checked. */
function assertNoOpenOwnerQuestions(
  bb: BbPluginApi,
  store: TasksApiStore,
  task: StoredTask,
  targetStatus: string | undefined,
  agentThreadId: string | null | undefined,
): void {
  const project = store.tasks.getProject(task.projectId);
  if (!agentThreadId || !targetStatus || !project || !isClosedStatus(project, targetStatus) || isClosedStatus(project, task.status)) return;
  const open = bb.storage.database().prepare<[string], { payload: string }>(
    `SELECT q.payload FROM task_questions q WHERE q.task_id = ? AND ${NOT_ITERATION_QUESTION} AND ${OPEN_QUESTION_SQL} ORDER BY q.id`,
  ).all(task.id).map((row) => JSON.parse(row.payload) as { id: string; revision: number; kind?: string; prompt: string });
  if (!open.length) return;
  // Oracle holds some of them: the guard stays, and the message says "open", since the owner is not the one who answers.
  const oracle = oracleHeldIds(bb.storage.database(), task.id);
  const noun = open.some((q) => oracle.has(q.id)) ? "open" : "owner";
  const list = open.map((q) => `${q.id} rev ${q.revision} (${q.kind ?? "decision"}) "${q.prompt.length > 60 ? `${q.prompt.slice(0, 60)}…` : q.prompt}"`).join("; ");
  const commands = open.map((q) => `\`bb work-board question withdraw ${task.key} --question ${q.id} --revision ${q.revision} --reason "..."\``);
  throw new Error(
    `${task.key} cannot move to ${statusLabel(targetStatus, project.statuses)}: ${open.length} ${noun} question${open.length > 1 ? "s are" : " is"} still open: ${list}. ` +
    `Withdraw any question that is no longer needed (${commands.join("; ")}), then move the card.`,
  );
}

function writeSystemComments(
  store: TasksApiStore,
  taskId: string,
  authorName: string,
  bodies: readonly string[],
): void {
  for (const body of bodies) {
    store.tasks.createComment({
      taskId,
      kind: "system",
      authorName,
      body,
    });
  }
}

function attachmentMetadata(attachment: StoredAttachment): AttachmentMetadata {
  return {
    id: attachment.id,
    taskId: attachment.taskId,
    commentId: attachment.commentId,
    fileName: attachment.fileName,
    mime: attachment.mime,
    sizeBytes: attachment.sizeBytes,
    isImage: attachment.isImage,
    createdAt: attachment.createdAt,
  };
}

function attachmentsForTasks(
  store: TasksStore,
  taskIds: readonly string[],
): StoredAttachment[] {
  return taskIds.flatMap((taskId) => [
    ...store.listAttachmentsForTask(taskId),
    ...store
      .listComments(taskId)
      .flatMap((comment) => store.listAttachmentsForComment(comment.id)),
  ]);
}

interface AgentThreadInfo {
  title: string | null;
  providerId: string;
  available: boolean;
}

function sdkErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

const THREAD_LIST_CHUNK = 200; // SDK `threads.list` limit
const THREAD_GET_CONCURRENCY = 5;

/** Distinct worker threads of agent comments; system comments may reuse a thread id but never show its metadata. */
function agentThreadIds(comments: readonly StoredComment[]): Set<string> {
  const ids = new Set<string>();
  for (const comment of comments) {
    if (comment.kind === "agent" && comment.threadId !== null) ids.add(comment.threadId);
  }
  return ids;
}

type SdkThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;

function agentThreadInfo(
  thread: Pick<SdkThreadRow, "title" | "titleFallback" | "providerId" | "originKind" | "originPluginId" | "visibility" | "archivedAt" | "deletedAt" | "status">,
): AgentThreadInfo {
  const title = isSideChatShapedThread(thread)
    ? undefined
    : [thread.title, thread.titleFallback].find(
        (candidate) => candidate !== null && candidate.trim() !== "",
      );
  return { title: title ?? null, providerId: thread.providerId, available: !isSideChatShapedThread(thread) && thread.archivedAt == null && thread.deletedAt == null && thread.status !== "stopping" };
}

/**
 * Titles and providers of worker threads, same reach as one `threads.get` per id: a batched `list` (active, then
 * archived; `list` omits deleted and unknown ids), then `get` for every id still missing, a few at a time. A
 * not-found `get` is an authoritative absence; any other failure leaves the result `complete: false` so it is retried.
 */
async function resolveAgentThreadInfo(
  bb: BbPluginApi,
  threadIds: Iterable<string>,
): Promise<{ infos: Map<string, AgentThreadInfo>; complete: boolean }> {
  const infos = new Map<string, AgentThreadInfo>();
  let pending = [...threadIds];
  // A failed batched list makes the result incomplete even when the per-id reads recover every id: it is retried.
  let complete = true;
  for (const archived of [false, true]) {
    if (pending.length === 0) break;
    for (let offset = 0; offset < pending.length; offset += THREAD_LIST_CHUNK) {
      const chunk = pending.slice(offset, offset + THREAD_LIST_CHUNK);
      try {
        const rows = await bb.sdk.threads.list({
          threadIds: chunk,
          limit: chunk.length,
          includeHidden: true,
          ...(archived ? { archived: true } : {}),
        });
        for (const row of rows) infos.set(row.id, agentThreadInfo(row));
      } catch {
        complete = false; // the ids stay pending and fall through to the per-id read below
      }
    }
    pending = pending.filter((id) => !infos.has(id));
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(THREAD_GET_CONCURRENCY, pending.length) }, async () => {
      while (next < pending.length) {
        const threadId = pending[next++]!;
        try {
          infos.set(threadId, agentThreadInfo(await bb.sdk.threads.get({ threadId })));
        } catch (error) {
          if (sdkErrorCode(error) !== "thread_not_found") complete = false;
        }
      }
    }),
  );
  return { infos, complete };
}

async function resolveProviderBadges(
  bb: BbPluginApi,
  threadInfo: ReadonlyMap<string, AgentThreadInfo>,
): Promise<{ badges: Map<string, CommentProvider>; complete: boolean }> {
  const providerIds = new Set(
    [...threadInfo.values()].map((info) => info.providerId),
  );
  const badges = new Map<string, CommentProvider>();
  if (providerIds.size === 0) return { badges, complete: true };
  let providers: Awaited<ReturnType<typeof bb.sdk.providers.list>>;
  try {
    providers = await bb.sdk.providers.list();
  } catch {
    return { badges, complete: false };
  }
  for (const provider of providers) {
    if (providerIds.has(provider.id)) {
      badges.set(provider.id, {
        id: provider.id,
        name: provider.displayName,
        logoUrl: provider.logoUrl,
        icon: provider.icon ?? null,
        strings: { iconTint: provider.strings?.iconTint ?? null },
      });
    }
  }
  return { badges, complete: true };
}

/** Title and provider badge per thread id; a provider missing from the catalog falls back to its id. */
async function resolveCommentThreads(
  bb: BbPluginApi,
  threadIds: Iterable<string>,
): Promise<{
  byThread: Map<string, { threadTitle: string | null; provider: CommentProvider; threadAvailable: boolean }>;
  complete: boolean;
}> {
  const { infos, complete: threadsComplete } = await resolveAgentThreadInfo(bb, threadIds);
  const { badges, complete: providersComplete } = await resolveProviderBadges(bb, infos);
  const byThread = new Map<string, { threadTitle: string | null; provider: CommentProvider; threadAvailable: boolean }>();
  for (const [threadId, info] of infos) {
    byThread.set(threadId, {
      threadTitle: info.title,
      threadAvailable: info.available,
      provider: badges.get(info.providerId) ?? {
        id: info.providerId,
        name: info.providerId,
        logoUrl: null,
        icon: null,
        strings: { iconTint: null },
      },
    });
  }
  return { byThread, complete: threadsComplete && providersComplete };
}

function commentsRevisionPart(bb: BbPluginApi, taskId: string): string {
  const row = bb.storage
    .database()
    .prepare<[string], { n: number; last: string | null; notified: number | null }>(
      "/* comments revision */ SELECT COUNT(*) AS n, MAX(id) AS last, SUM(notified_count) AS notified FROM comments WHERE task_id = ?",
    )
    .get(taskId)!;
  const decisions = bb.storage.database().prepare<[string], { id: string }>(
    "SELECT id FROM comments WHERE task_id = ? AND decision = 1 ORDER BY id",
  ).all(taskId);
  const digest = createHash("sha256");
  for (const { id } of decisions) digest.update(id).update("\n");
  const deliveries = bb.storage.database().prepare<[string], { comment_id: string; payload: string }>("SELECT d.comment_id,d.payload FROM decision_deliveries d JOIN comments c ON c.id=d.comment_id WHERE c.task_id=? AND c.decision=1 ORDER BY d.comment_id").all(taskId);
  for (const row of deliveries) digest.update(row.comment_id).update("\n").update(row.payload).update("\n");
  return `${row.n}:${row.last ?? ""}:${row.notified ?? 0}:${digest.digest("hex")}`;
}

/** Count plus a digest of the whole ordered id set: a replaced non-maximum attachment still changes the token. */
function attachmentsRevisionPart(bb: BbPluginApi, taskId: string): string {
  const ids = bb.storage
    .database()
    .prepare<[string], { id: string }>(
      "/* attachments revision */ SELECT id FROM attachments WHERE comment_id IN (SELECT id FROM comments WHERE task_id = ?) ORDER BY id",
    )
    .all(taskId);
  const digest = createHash("sha1");
  for (const { id } of ids) digest.update(id).update("\n");
  return `${ids.length}:${digest.digest("hex")}`;
}

interface CreateCommentInput {
  onDelivery?: (delivery: Awaited<ReturnType<typeof deliverOrdinaryComment>>) => void;
  evidence?: Evidence;
  recordedByThread?: string | null;
  taskId: string;
  kind: StoredComment["kind"];
  authorName: string;
  presetName: string | null;
  threadId: string | null;
  body: string;
  notify: boolean;
  awaitDelivery: boolean;
}

/** Agent reports beyond this belong in an attachment; long comment logs bloat every task read and Git snapshot. */
export const MAX_AGENT_COMMENT_BYTES = 8 * 1024;

export async function createComment(
  bb: BbPluginApi,
  store: TasksApiStore,
  input: CreateCommentInput,
): Promise<StoredComment> {
  const size = Buffer.byteLength(input.body, "utf8");
  if (input.kind === "agent" && size > MAX_AGENT_COMMENT_BYTES)
    throw new Error(
      `Agent comments are limited to ${MAX_AGENT_COMMENT_BYTES / 1024} KB; this one is ${(size / 1024).toFixed(1)} KB. ` +
        "Attach the full report with `bb work-board attachment add KEY --file report.md` and comment a short summary that points to it.",
    );
  const comment = store.transaction(() =>
    store.tasks.createComment({
      taskId: input.taskId,
      kind: input.kind,
      authorName: input.authorName,
      presetName: input.presetName,
      threadId: input.threadId,
      body: input.body,
      ...(input.evidence ? { evidence: { ...input.evidence, recordedByThread: input.recordedByThread ?? input.threadId } } : {}),
    }),
  );

  publishCommentsChanged(bb, input.taskId);
  if (!input.notify) return comment;

  const deliver = async (): Promise<StoredComment> => {
    const delivery = await deliverOrdinaryComment(bb, store.tasks, {
      taskId: comment.taskId,
      commentId: comment.id,
      body: comment.body,
      authorName: comment.authorName,
    });
    input.onDelivery?.(delivery);
    const updated = store.transaction(() =>
      store.tasks.updateComment(comment.id, { notifiedCount: delivery.outcome === "sent" ? 1 : 0 }),
    );
    publishCommentsChanged(bb, input.taskId);
    return updated;
  };

  if (input.awaitDelivery) return deliver();
  void deliver().catch((error) => {
    bb.log.warn(
      `failed to update comment notification ${comment.id}: ${errorMessage(error)}`,
    );
  });
  return comment;
}

export type ReportKind = string;


export function reportNeedsAction(kind: ReportKind): boolean {
  return kind === "question" || kind === "blocker";
}

/** Action reports require a requested decision or action. Info carries only news. */
export function reportNeed(kind: ReportKind, need: string | undefined): string | null {
  const text = need?.trim() ?? "";
  if (reportNeedsAction(kind) && !text) throw new PluginCliError(`A ${kind} report needs --need "<what the recipient must decide or do>"`, { code: "missing_need", hint: "Use update KEY --progress for routine progress." });
  // A dash alone is a placeholder; "- Decide X" is a bullet that still asks for something.
  if (reportNeedsAction(kind) && /^(?:nothing|none|no action|n\/a)(?![a-z])|^-+(?!\s*\w)/i.test(text))
    throw new PluginCliError(`A ${kind} report's --need must ask the recipient to decide or do something, not "${text.slice(0, 40)}"`, { code: "missing_need", hint: "Use update KEY --progress for routine progress." });
  return text || null;
}

export const REPORT_WAIT_MINUTES = 30;

/** The calling thread's own open owner question on the card, asked within the last 30 minutes. */
export function recentOwnQuestion(bb: BbPluginApi, taskId: string, threadId: string): { id: string; oracle: boolean } | null {
  const since = new Date(Date.now() - REPORT_WAIT_MINUTES * 60_000).toISOString();
  const row = bb.storage.database().prepare<[string, string, string], { id: string; oracle: number }>(
    `SELECT q.id, ${ORACLE_HELD} AS oracle FROM task_questions q WHERE q.task_id = ? AND json_extract(q.payload, '$.askedByThread') = ?
      AND json_extract(q.payload, '$.createdAt') >= ? AND ${UNANSWERED_QUESTION} LIMIT 1`,
  ).get(taskId, threadId, since);
  return row ? { id: row.id, oracle: Boolean(row.oracle) } : null;
}

/** An Oracle assignment never bypasses the guard; it only changes the noun, since nobody waits on the owner for it. */
export function ownQuestionRefusal(kind: ReportKind, taskKey: string, oracle = false): string {
  return `A ${kind} report on ${taskKey} is refused while your own ${oracle ? "open" : "owner"} question there, asked in the last ${REPORT_WAIT_MINUTES} minutes, is open. Use update KEY --progress for routine progress.`;
}

/** How a calling thread stands on a card: its own session, or a helper whose parent already holds the card. */
export async function cardRole(bb: BbPluginApi, store: TasksApiStore, taskId: string, threadId: string) {
  const thread = await bb.sdk.threads.get({ threadId });
  // The parent fallback link only marks a card nobody works on; it makes no one a helper. One predicate, shared with the attach path.
  const sessions = store.tasks.closures.holders(taskId);
  const parentThreadId = thread.parentThreadId ?? null;
  const isLead = store.tasks.listTaskThreads(taskId).some(link => link.threadId === threadId && link.role === "lead" && !link.historicalLead);
  return { parentThreadId, attached: sessions.includes(threadId), helper: !isLead && parentThreadId !== null && sessions.includes(parentThreadId) };
}

const STATE_LIMIT = 4096;
function fitState(text: string, overflow: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= STATE_LIMIT) return text;
  const kept = new TextDecoder().decode(bytes.subarray(0, STATE_LIMIT - Buffer.byteLength(overflow, "utf8"))).replace(/\uFFFD$/, "");
  return kept + overflow;
}

/** Save a report before independently delivering to the configured roles. */
export async function reportToParent(
  bb: BbPluginApi, store: TasksApiStore,
  input: { taskId: string; threadId: string; kind: string; incident?: boolean; body: string; need?: string },
) {
  const db = bb.storage.database();
  const task = store.tasks.getTask(input.taskId);
  if (!task) throw new Error("Task not found");
  const kind = input.incident ? null : normalizeReportKind(input.kind);
  const route = kind === null ? "manager" : reportRoute(db, task.projectId, kind);
  if (route === null) throw new Error(`Unknown report type: ${kind}. Available report types: ${reportTypes(db, task.projectId).join(", ") || "none"}`);
  const mode = input.incident ? "queue" : reportDeliveryMode(db, task.projectId, kind!);
  if (!input.body.trim()) throw new Error("Report body must not be blank");
  assertNoSecrets(input.body, "report body");
  const need = reportNeed(kind ?? "incident", input.need);
  if (need) assertNoSecrets(need, "report need");
  const own = kind && reportNeedsAction(kind) ? recentOwnQuestion(bb, task.id, input.threadId) : null;
  if (own) throw new PluginCliError(ownQuestionRefusal(kind!, task.key, own.oracle), { code: "owner_question_open", hint: "Use update KEY --progress for routine progress." });
  const relation = await cardRole(bb, store, task.id, input.threadId);
  const body = need ? `Needed: ${need}\n\n${input.body}` : input.body;
  const label = kind?.toUpperCase() ?? "INCIDENT";
  const reportId = randomUUID();
  const target = (role: "lead" | "manager") => role === "lead"
    ? store.tasks.listTaskThreads(task.id).find(link => link.role === "lead" && !link.historicalLead)?.threadId ?? null
    : managerOf(db, task.projectId);
  // `up` picks the role from the sender's authority now: the active lead reports to the manager, anyone else to the lead.
  const senderIsLead = () => target("lead") === input.threadId;
  const senderLead = senderIsLead();
  const recipients = route === "none" ? [] : route === "both" ? ["lead", "manager"] as const : route === "up" ? [senderLead ? "manager" : "lead"] as const : [route] as const;
  const planned = recipients.map(role => ({ role, thread: target(role) }));
  let writtenState: ReturnType<typeof store.tasks.getTask>;
  let stateText = "";
  let writtenRevision: number | undefined;
  let pointerWritten = false;
  const saveState = (deliveredTo?: string) => {
    const updated = store.transaction(() => {
      const current = store.tasks.getTask(task.id);
      if (!current) return null;
      if (deliveredTo) {
        if (!writtenState || db.prepare<[string], { progress_revision: number }>("SELECT progress_revision FROM tasks WHERE id=?").get(task.id)?.progress_revision !== writtenRevision || current.progressNote !== writtenState.progressNote || current.progressUpdatedAt !== writtenState.progressUpdatedAt || current.progressUpdatedBy !== writtenState.progressUpdatedBy || current.progressKind !== kind) return null;
      } else {
        const handoff = (current.progressNote ?? "").split("\n").filter(line => line.startsWith("Handoff:"));
        stateText = [...handoff, `**${label}**\n\n${body}`].join("\n\n");
      }
      const progressNote = fitState(stateText, deliveredTo ? `\n\n… (cut; the full report went to @thread:${deliveredTo})` : "\n\n… (cut)");
      store.tasks.updateTask(task.id, { progressNote, authorName: input.threadId });
      db.prepare("UPDATE tasks SET progress_kind=? WHERE id=?").run(kind, task.id);
      if (db.prepare<[string]>("SELECT 1 FROM task_dod WHERE task_id=?").get(task.id)) assertCardOrdinaryBudget(bb, store, task.id);
      writtenRevision = db.prepare<[string], { progress_revision: number }>("SELECT progress_revision FROM tasks WHERE id=?").get(task.id)?.progress_revision;
      return store.tasks.getTask(task.id);
    });
    if (updated) { writtenState = updated; publishTasksChanged(bb, task.id, updated.projectId); }
  };
  const stateUpdated = !relation.helper;
  if (stateUpdated) saveState();
  const log = (role: string, thread: string | null, outcome: string, reason: string) => {
    const inserted = db.prepare("INSERT INTO report_delivery_log(report_id,created_at,project_id,task_id,task_key,sender,kind,incident,route,target_role,target_thread,mode,outcome,reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(reportId,new Date().toISOString(),task.projectId,task.id,task.key,input.threadId,kind,input.incident ? 1 : 0,route,role,thread,mode,outcome,reason);
    return inserted.lastInsertRowid;
  };
  const receipts: { role: string; threadId: string | null; outcome: string; reason: string }[] = [];
  if (!planned.length) {
    const current = store.tasks.getTask(task.id);
    const reason = current?.projectId === task.projectId && reportRoute(db, task.projectId, kind!) === route && reportDeliveryMode(db, task.projectId, kind!) === mode ? "policy_none" : "routing_changed";
    log("none", null, "suppressed", reason); receipts.push({ role: "none", threadId: null, outcome: "suppressed", reason });
  }
  const seen = new Set<string>();
  for (const {role, thread} of planned) {
    let outcome = "suppressed", reason = "";
    const wanted = () => {
      const current = store.tasks.getTask(task.id);
      return !!current && current.projectId === task.projectId && target(role) === thread && (route !== "up" || senderIsLead() === senderLead) && (input.incident || (reportRoute(db, task.projectId, kind!) === route && reportDeliveryMode(db, task.projectId, kind!) === mode));
    };
    if (!wanted()) reason = "routing_changed";
    else if (!thread) { outcome = "failed"; reason = "missing_recipient"; }
    else if (thread === input.threadId) reason = "self";
    else if (seen.has(thread)) reason = "duplicate";
    else {
      seen.add(thread);
      const id = log(role, thread, "pending", "pending");
      const action = kind === null ? null : reportGuidance(db, task.projectId, kind, "action");
      const result = await deliverReport(bb, thread, `**${task.key} · ${label}** from @thread:${input.threadId}\n\n${body}${action ? `\n\nWhat to do: ${action}` : ""}\n\n[Open ${task.key}](/plugins/work-board/work-board/task/${task.key})`, mode === "steer", wanted);
      outcome = result === "skipped" ? "suppressed" : result === "unavailable" ? "failed" : result;
      reason = result === "skipped" ? "routing_changed" : result === "sent" ? "delivered" : result === "unknown" ? "delivery_unknown" : result === "unavailable" ? "recipient_unavailable" : "send_failed";
      db.prepare("UPDATE report_delivery_log SET outcome=?,reason=? WHERE id=?").run(outcome,reason,id);
      if (result === "sent" && stateUpdated && !pointerWritten && Buffer.byteLength(stateText,"utf8") > STATE_LIMIT) { saveState(thread); pointerWritten = true; }
      receipts.push({ role, threadId: thread, outcome, reason });
      continue;
    }
    log(role, thread, outcome, reason);
    receipts.push({ role, threadId: thread, outcome, reason });
  }
  return { parentThreadId: relation.parentThreadId, accepted: true, notified: receipts.some(r => r.outcome === "sent"), stateUpdated, receipts, failed: receipts.some(r => r.outcome === "failed" || r.outcome === "unknown") };
}

// shortcut: one page of 200 children, page with offset if a parent ever has more.
const MAX_CHILDREN = 200;

/** A parent's open child threads with the cards each one is linked to and their state notes. */
export async function childrenCards(bb: BbPluginApi, store: TasksApiStore, parentThreadId: string, includeFinished = false) {
  const threads = await bb.sdk.threads.list({ parentThreadId, limit: MAX_CHILDREN });
  const children = threads
    .filter((thread) => thread.archivedAt == null)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((thread) => {
      const rows = store.tasks
        .listTaskThreadsByThreadId(thread.id)
        .filter((link) => link.presetName !== "Parent thread")
        .flatMap((link) => {
          const task = store.tasks.getTask(link.taskId);
          return task && !task.archivedAt
            ? [{ closed: isClosedStatus(store.tasks.getProject(task.projectId) ?? {}, task.status), card: { key: task.key, title: task.title, status: task.status, progressNote: task.progressNote, progressUpdatedAt: task.progressUpdatedAt } }]
            : [];
        });
      const cards = rows.map((row) => row.card);
      const shown = includeFinished ? cards : rows.filter((row) => !row.closed).map((row) => row.card);
      return {
        threadId: thread.id,
        title: thread.title ?? thread.titleFallback ?? null,
        status: thread.status,
        cards: shown,
        hiddenFinishedCards: cards.length - shown.length,
      };
    });
  return { parentThreadId, children, truncated: threads.length >= MAX_CHILDREN };
}

interface TaskPullRequestsResult {
  pullRequests: TaskPullRequest[];
  unavailableThreadIds: string[];
}

async function listTaskPullRequests(
  bb: BbPluginApi,
  store: TasksApiStore,
  taskId: string,
): Promise<TaskPullRequestsResult> {
  const taskThreads = store.tasks.listTaskThreads(taskId);

  const unavailable = new Set<string>();
  const threadIdsByEnvironment = new Map<string, string[]>();
  await Promise.all(
    taskThreads.map(async (taskThread) => {
      try {
        const thread = await bb.sdk.threads.get({
          threadId: taskThread.threadId,
        });
        if (!thread.environmentId) return;
        const group = threadIdsByEnvironment.get(thread.environmentId) ?? [];
        group.push(taskThread.threadId);
        threadIdsByEnvironment.set(thread.environmentId, group);
      } catch {
        unavailable.add(taskThread.threadId);
      }
    }),
  );

  const byUrl = new Map<string, TaskPullRequest>();
  const lookups = await environmentPullRequests(bb, threadIdsByEnvironment.keys());
  for (const [environmentId, threadIds] of threadIdsByEnvironment) {
    const result = lookups.get(environmentId)!;
    if (result.outcome === "unavailable") {
      for (const threadId of threadIds) unavailable.add(threadId);
      continue;
    }
    if (result.outcome === "absent") continue;
    const { pullRequest } = result;
    const existing = byUrl.get(pullRequest.url);
    if (!existing) {
      byUrl.set(pullRequest.url, {
        url: pullRequest.url,
        number: pullRequest.number,
        title: pullRequest.title,
        state: pullRequest.state,
        updatedAt: pullRequest.updatedAt,
        threadIds: [...threadIds],
      });
      continue;
    }
    const threadIdUnion = [...existing.threadIds, ...threadIds];
    if (pullRequest.updatedAt.localeCompare(existing.updatedAt) > 0) {
      byUrl.set(pullRequest.url, {
        url: pullRequest.url,
        number: pullRequest.number,
        title: pullRequest.title,
        state: pullRequest.state,
        updatedAt: pullRequest.updatedAt,
        threadIds: threadIdUnion,
      });
    } else {
      existing.threadIds = threadIdUnion;
    }
  }

  const threadOrder = new Map(
    taskThreads.map((taskThread, index) => [taskThread.threadId, index]),
  );
  const orderByThread = (threadId: string) =>
    threadOrder.get(threadId) ?? Number.MAX_SAFE_INTEGER;
  const pullRequests = [...byUrl.values()].map((pullRequest) => ({
    ...pullRequest,
    threadIds: [...pullRequest.threadIds].sort(
      (left, right) => orderByThread(left) - orderByThread(right),
    ),
  }));

  return {
    pullRequests: pullRequests.sort((left, right) =>
      right.updatedAt.localeCompare(left.updatedAt),
    ),
    unavailableThreadIds: [...unavailable].sort(
      (left, right) => orderByThread(left) - orderByThread(right),
    ),
  };
}


/** In a project with strict planning the approval message asks the lead for the Recap; after a scope change, for its update. */
function recapAsk(store: TasksApiStore, taskId: string, scopeChanged: boolean): { recap?: { afterScopeChange: boolean } } {
  const task = store.tasks.getTask(taskId);
  return task && store.tasks.getProject(task.projectId)?.overview === "on" ? { recap: { afterScopeChange: scopeChanged } } : {};
}

/** Runs a note write; refusals come back as results, and a success refreshes the task feeds. */
function runNoteWrite<T extends { taskId: string }>(bb: BbPluginApi, store: TasksApiStore, write: () => T, options: { comments?: boolean } = {}) {
  try {
    const result = store.transaction(write);
    const task = store.tasks.getTask(result.taskId)!;
    publishTasksChanged(bb, task.id, task.projectId);
    if (options.comments) publishCommentsChanged(bb, task.id);
    return { ok: true as const, result };
  } catch (error) {
    if (error instanceof PlanError) return { ok: false as const, error: { code: error.code, message: error.message } };
    if (error instanceof SecretDetectedError) return { ok: false as const, error: { code: "secret_detected" as const, message: error.message } };
    throw error;
  }
}

/**
 * Plan decisions: feedback and approval by the owner (RPC) or by the assigned reviewer thread (CLI only; `version` is
 * then the version the reviewer read), with the message to the session that waits on the review. Reviewer-only writes
 * (notes, dismiss, resolve, reopen) live here too and are not RPCs, so no caller-supplied author can act as a reviewer.
 */
export function createPlanReviewFlow(bb: BbPluginApi, store: TasksApiStore) {
  const plans = createPlanStore(bb.storage.database(), store.tasks);
  const notes = createPlanNoteStore(bb.storage.database(), store.tasks, plans.head);
  const noteResult = (taskId: string, write: () => PlanNote) => {
    const outcome = runNoteWrite(bb, store, () => ({ taskId, note: write() }));
    return outcome.ok ? { ok: true as const, note: outcome.result.note } : outcome;
  };
  // Only an agent reviewer's version-bound verdict can be steered, and only in a project that opted in; the owner's decisions queue.
  const steersPlanVerdict = (taskId: string, reviewerVersion: number | undefined) =>
    reviewerVersion !== undefined && store.tasks.getProject(store.tasks.getTask(taskId)!.projectId)?.steerReviewerVerdicts === "on";
  return {
    sendFeedback: async (taskId: string, by: PlanAuthor, reviewerVersion?: number) => {
      const before = plans.head(taskId)?.state;
      const snapshots: OracleSnapshot[] = [];
      const outcome = runNoteWrite(bb, store, () => ({ taskId, ...notes.sendFeedback(taskId, by, reviewerVersion, snapshots) }), { comments: true });
      if (!outcome.ok) return outcome;
      snapshots.forEach(snapshot => dispatchOracle(bb, snapshot));
      const { plan, version, body, taskKey, notes: sent, reviewer } = outcome.result;
      // Eligibility for the executor notice is read at the commit, before the delivery below can take any time.
      const inWork = before === "approved" && cardInWork(store.tasks, taskId);
      // The feedback is saved above; delivery only wakes the author, and its failure is reported, not undone.
      const text = () => buildFeedbackMessage({ taskKey, version, notes: orderNotes(sent, body), by: reviewerVersion === undefined ? "the owner" : actorLabel(by), reviewer, holdInstruction: iterationHoldInstruction(planIterationDecision(bb.storage.database(), store.tasks, taskId).decision) });
      const recipients = plans.resultRecipients(taskId, version);
      const delivery = await deliverPlanReview(bb, {
        taskId,
        recipients,
        text,
        copyText: (actor) => buildResultCopyMessage({ taskKey, headline: text().split("\n")[0]!, actor }),
        steerActor: steersPlanVerdict(taskId, reviewerVersion),
      });
      if (before === "approved")
        await noticeLeftApproved(bb, store.tasks, { taskId, version, state: plan.state, reason: "changes were requested", changedBy: by.threadId, inWork, exclude: [...Object.values(recipients), ...delivery.deliveries.map((entry) => entry.threadId)] });
      return { ok: true as const, plan, ...delivery, notes: sent.length };
    },
    approve: async (taskId: string, by: PlanAuthor, text?: string, reviewerVersion?: number) => {
      const outcome = runNoteWrite(bb, store, () => ({ taskId, ...notes.approve(taskId, by, text, reviewerVersion) }), { comments: true });
      if (!outcome.ok) return outcome;
      const { plan, version, taskKey, note: given, scopeChanged } = outcome.result;
      const message = buildApprovalMessage({ taskKey, version, by: reviewerVersion === undefined ? "the owner" : actorLabel(by), note: given, ...recapAsk(store, taskId, scopeChanged) });
      const delivery = await deliverPlanReview(bb, {
        taskId,
        recipients: plans.resultRecipients(taskId, version),
        text: message,
        copyText: (actor) => buildResultCopyMessage({ taskKey, headline: message.split("\n")[0]!, actor }),
        steerActor: steersPlanVerdict(taskId, reviewerVersion),
      });
      return { ok: true as const, plan, ...delivery, notes: 0 };
    },
    addNote: (input: { taskId: string; by: PlanAuthor; version: number; kind?: PlanNoteKind; body: string; quote?: string; section?: string }) =>
      noteResult(input.taskId, () => notes.createByReviewer(input)),
    dismiss: (taskId: string, by: PlanAuthor, version: number, numbers: readonly number[]) => {
      const outcome = runNoteWrite(bb, store, () => notes.dismissByReviewer(taskId, by, version, numbers));
      return outcome.ok ? { ok: true as const, removed: outcome.result.removed } : outcome;
    },
    setState: (taskId: string, by: PlanAuthor, version: number, numbers: readonly number[], state: "resolved" | "draft") => {
      const outcome = runNoteWrite(bb, store, () => ({ taskId, notes: notes.setStateByReviewer(taskId, by, version, numbers, state) }));
      return outcome.ok ? { ok: true as const, notes: outcome.result.notes } : outcome;
    },
  };
}

// CLI commands execute in the plugin backend; share first-read state across invocations.
const roleGuidanceByBackend = new WeakMap<BbPluginApi, ReturnType<typeof createRoleGuidance>>();

export function getTaskRoleGuidance(
  bb: BbPluginApi,
  store: TasksApiStore,
  { taskId, caller, availability, reprint }: { taskId: string; caller: string; availability: RoleAvailability; reprint?: boolean },
) {
  const task = store.tasks.getTask(taskId);
  const project = task && store.tasks.getProject(task.projectId);
  if (!task || !project) throw new Error("Task or project not found");
  const links = store.tasks.listTaskThreads(task.id);
  const link = links.find((item) => item.threadId === caller);
  const db = bb.storage.database();
  let guidance = roleGuidanceByBackend.get(bb);
  if (!guidance) roleGuidanceByBackend.set(bb, (guidance = createRoleGuidance()));
  return { text: guidance({
    projectId: project.id, taskId, key: task.key, caller, link,
    retired: !link && store.tasks.listRetiredLeads(task.id).some((item) => item.threadId === caller),
    hasLead: links.some((item) => item.role === "lead" && !item.historicalLead),
    manager: managerOf(db, project.id) === caller,
    roles: sessionRoleCatalog(db, project.id).roles,
    instructions: project.sessionRoleInstructions,
    availability,
    force: reprint,
  }) };
}

export function registerHandlers(
  bb: BbPluginApi,
  store: TasksApiStore,
  structured = createStructuredStore(bb, store),
): Omit<PluginRpcHandlers<typeof tasksRpcContract>, "createTask" | "listReportTypes"> & {
  createTask: (input: Parameters<PluginRpcHandlers<typeof tasksRpcContract>["createTask"]>[0], trustedCliThread?: string | import("@get-bb/plugin-sdk").ExperimentalPluginRpcHandlerContext) => ReturnType<PluginRpcHandlers<typeof tasksRpcContract>["createTask"]>;
} {
  const contextPacks = createContextPackStore(bb, store);
  const dependencies = createDependencyStore(bb.storage.database(), store.tasks);
  const recapNotes = createRecapNoteStore(bb.storage.database(), store.tasks);
  const plans = createPlanStore(bb.storage.database(), store.tasks, recapNotes);
  // Plan writes report refusals as results; every success logs a system comment, so both feeds refresh.
  function planWrite<T extends { plan: { taskId: string } }>(write: () => T, transactional = true) {
    try {
      const result = transactional ? store.transaction(write) : write();
      const task = store.tasks.getTask(result.plan.taskId)!;
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      return { ok: true as const, ...result };
    } catch (error) {
      if (error instanceof PlanError) return { ok: false as const, error: { code: error.code, message: error.message } };
      if (error instanceof SecretDetectedError) return { ok: false as const, error: { code: "secret_detected" as const, message: error.message } };
      throw error;
    }
  }
  const validation = createPlanValidation(bb, store.tasks, plans);
  const refusal = (error: unknown) => error instanceof PlanError ? { ok: false as const, error: { code: error.code, message: error.message } } : null;
  const planNotes = createPlanNoteStore(bb.storage.database(), store.tasks, plans.head);
  const review = createPlanReviewFlow(bb, store);
  /** Runs a note write; refusals come back as results, and a success refreshes the task feeds. */
  const noteWrite = <T extends { taskId: string }>(write: () => T, options: { comments?: boolean } = {}) => runNoteWrite(bb, store, write, options);
  const noteResult = (write: () => PlanNote) => {
    const outcome = noteWrite(write);
    return outcome.ok ? { ok: true as const, note: outcome.result } : outcome;
  };
  /** A Recap note write: refusals come back as results; a reopen and a reply also write a card comment. */
  const recapNoteResult = (write: () => RecapNote) => {
    const outcome = noteWrite(() => { const note = write(); return { taskId: note.taskId, note }; }, { comments: true });
    return outcome.ok ? { ok: true as const, note: outcome.result.note } : outcome;
  };
  function changeDependency(input: { taskId: string; blockingTaskId: string; authorName: string }, add: boolean) {
    const changed = store.transaction(() => {
      const changed = add ? dependencies.add(input.taskId, input.blockingTaskId) : dependencies.remove(input.taskId, input.blockingTaskId);
      if (changed) {
        const task = store.tasks.getTask(input.taskId)!, blocker = store.tasks.getTask(input.blockingTaskId)!;
        writeSystemComments(store, task.id, input.authorName, [`${add ? "Dependency added" : "Dependency removed"}: blocked by ${blocker.key} (until Done) by ${input.authorName}`]);
        writeSystemComments(store, blocker.id, input.authorName, [`${add ? "Dependency added" : "Dependency removed"}: blocks ${task.key} (until Done) by ${input.authorName}`]);
      }
      return changed;
    });
    if (changed) for (const id of [input.taskId, input.blockingTaskId]) {
      publishTasksChanged(bb, id, store.tasks.getTask(id)!.projectId);
      publishCommentsChanged(bb, id);
    }
    return { changed };
  }
  function changeRelation(input: { taskId: string; relatedTaskId: string; authorName: string }, add: boolean) {
    const changed = store.transaction(() => {
      const changed = add ? dependencies.relate(input.taskId, input.relatedTaskId) : dependencies.unrelate(input.taskId, input.relatedTaskId);
      if (changed) {
        const task = store.tasks.getTask(input.taskId)!, other = store.tasks.getTask(input.relatedTaskId)!;
        writeSystemComments(store, task.id, input.authorName, [`${add ? "Related task added" : "Related task removed"}: ${other.key} by ${input.authorName}`]);
        writeSystemComments(store, other.id, input.authorName, [`${add ? "Related task added" : "Related task removed"}: ${task.key} by ${input.authorName}`]);
      }
      return changed;
    });
    if (changed) for (const id of [input.taskId, input.relatedTaskId]) {
      publishTasksChanged(bb, id, store.tasks.getTask(id)!.projectId);
      publishCommentsChanged(bb, id);
    }
    return { changed };
  }
  return {
    updatePauseMode: ({ projectId, mode }) => {
      if (!store.tasks.getProject(projectId)) throw new Error("Project not found");
      setPauseMode(bb.storage.database(), projectId, mode);
      publishProjectsChanged(bb, projectId);
      return { mode };
    },
    pauseTask: ({ taskId, reason, durationMs, actor }) => {
      assertNoSecrets(reason, "pause reason");
      const row = startManualPause(bb.storage.database(), taskId, reason, durationMs, actor);
      const task = store.tasks.getTask(taskId)!;
      publishTasksChanged(bb, taskId, task.projectId); publishCommentsChanged(bb, taskId);
      wakeReturns(bb, store, task.projectId);
      return { ok: true as const, until: row.until! };
    },
    resumeTask: async ({ taskId, actor }) => {
      const db = bb.storage.database();
      // The host facts and the request belong to the tracker the card is in when they are written: a move during the host read starts over.
      for (let attempt = 1; ; attempt++) {
        const task = store.tasks.getTask(taskId);
        if (!task) throw new Error("Task not found");
        const host = await readFactsIfLimited(bb, store, task.projectId);
        // The slot check and the end share one transaction, so a slot taken meanwhile cannot be overshot.
        const result = db.transaction(() => {
          if (store.tasks.getTask(taskId)?.projectId !== task.projectId) return null;
          const ending = db.prepare<[string], { id: string }>("SELECT id FROM task_pauses WHERE task_id=? AND signal IN ('manual','background')").all(taskId).map(row => row.id);
          if (!ending.length) {
            db.prepare<[string]>("DELETE FROM task_pause_resume_requests WHERE task_id=?").run(taskId);
            return { ended: 0, pending: false, diagnostic: null };
          }
          // The request is written first: it is what puts the card in line, from the first time it was asked.
          const inserted = db.prepare<[string, string, string, string]>("INSERT OR IGNORE INTO task_pause_resume_requests(task_id,project_id,actor,requested_at) VALUES (?,?,?,?)").run(taskId, task.projectId, actor, new Date().toISOString()).changes > 0;
          const hold = resumeHold(db, taskId, ending, "resume", host);
          if (hold) {
            const diagnostic = `${holdText(hold.occupied, hold.limit, hold.unproven)}; ${hold.unproven ? diagnosticText(hold.blocker) : "the card resumes by itself when a slot frees"}`;
            db.prepare<[string, string]>("UPDATE task_pause_resume_requests SET diagnostic=? WHERE task_id=?").run(diagnostic, taskId);
            if (inserted) recordAudit(db, { projectId: task.projectId, taskId, taskKey: task.key, path: "resume", actor, outcome: "held", occupancy: hold.occupied, limit: hold.limit, cause: diagnostic });
            return { ended: 0, pending: true, diagnostic };
          }
          // A request made by this very call never waited: the card just takes a free slot, and is not named as a returning one.
          if (inserted) db.prepare<[string]>("DELETE FROM task_pause_resume_requests WHERE task_id=?").run(taskId);
          return { ended: resumePauses(db, taskId, actor, new Date().toISOString(), host), pending: false, diagnostic: null };
        })();
        if (!result) {
          if (attempt < 3) continue;
          throw new Error(`${task.key} moved between trackers each time its resume was checked; nothing was changed. Run it again`);
        }
        if (result.ended || result.pending) { publishTasksChanged(bb, taskId, task.projectId); publishCommentsChanged(bb, taskId); }
        if (result.ended) void drainPauseExpiryNotices(bb);
        return result;
      }
    },
    listPauses: ({ taskId }) => {
      const db = bb.storage.database();
      const task = store.tasks.getTask(taskId);
      if (!task) throw new Error("Task not found");
      const automatic = pauseMode(db, task.projectId) === "off" ? "off in this project" : "on for this card";
      const pauses = db.prepare<[string, string], PauseRow>("SELECT * FROM task_pauses WHERE task_id=? AND applied=1 AND (until IS NULL OR until>?) ORDER BY started_at").all(taskId, new Date().toISOString()).map(row => ({ id: row.id, source: row.source, signal: row.signal, threadId: row.thread_id, reason: row.reason, startedAt: row.started_at, until: row.until }));
      const pendingResume = !!db.prepare<[string]>("SELECT 1 FROM task_pause_resume_requests WHERE task_id=?").get(taskId);
      return { pauses, automatic, pendingResume };
    },
    listPauseLog: ({ taskId, projectId, since, cursor, limit }) => {
      const db = bb.storage.database();
      const rows = db.prepare<(string | number | null)[], Record<string, unknown>>("SELECT * FROM pause_log WHERE (? IS NULL OR task_id=?) AND (? IS NULL OR project_id=?) AND (? IS NULL OR at>=?) AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?").all(taskId ?? null, taskId ?? null, projectId ?? null, projectId ?? null, since ?? null, since ?? null, cursor ?? null, cursor ?? null, limit + 1);
      const page = rows.slice(0, limit);
      return { entries: page, nextCursor: rows.length > limit ? page.at(-1)!.id as number : null };
    },
    getContextPack: ({ taskId, version }) => ({ contextPack: contextPacks.get(taskId, version) }),
    listContextPacks: ({ taskId }) => ({ versions: contextPacks.list(taskId) }),
    saveContextPack: ({ taskId, pack, author }) => {
      const contextPack = contextPacks.save(taskId, pack, author);
      const task = store.tasks.getTask(taskId)!;
      publishTasksChanged(bb, taskId, task.projectId);
      return { contextPack };
    },
    getTaskPlan: ({ taskId, version }) => {
      // Planning off refuses plan reads, as it always did, unless the Recap gate is on: Spawn Gate needs its answer (planning_not_required) and nothing else.
      const task = store.tasks.getTask(taskId);
      const project = task && store.tasks.getProject(task.projectId);
      if (project && !planningOn(project) && project.requireRecapApproval === "on") return { plan: null, recapGate: evaluateRecapGate(bb.storage.database(), store.tasks, taskId) };
      const plan = plans.get(taskId, version);
      return { plan: plan && { ...plan, noteCounts: planNotes.counts(taskId) }, recapGate: evaluateRecapGate(bb.storage.database(), store.tasks, taskId) };
    },
    listTaskPlanVersions: ({ taskId }) => { const paused = plans.paused(taskId); return { ...plans.listVersions(taskId), noteCounts: planNotes.counts(taskId), paused, ...(paused && pausedOnOracle(bb.storage.database(), taskId) ? { pausedOnOracle: true } : {}) }; },
    listPlanNotes: ({ taskId }) => ({ notes: planNotes.list(taskId) }),
    createPlanNote: (input) => noteResult(() => planNotes.create(input as Parameters<typeof planNotes.create>[0])),
    updatePlanNote: ({ noteId, body }) => noteResult(() => planNotes.update(noteId, body)),
    deletePlanNote: ({ noteId }) => {
      const outcome = noteWrite(() => ({ taskId: planNotes.remove(noteId) }));
      return outcome.ok ? { ok: true as const } : outcome;
    },
    setPlanNoteState: ({ noteId, state }) => noteResult(() => planNotes.setState(noteId, state)),
    replyPlanNote: (input) => noteResult(() => planNotes.reply(input)),
    // The owner's decisions: an `author` passed here names the actor in the log but never acts as a reviewer.
    listRecapNotes: ({ taskId }) => recapNotes.list(taskId),
    createRecapNote: (input) => recapNoteResult(() => recapNotes.create(input as Parameters<typeof recapNotes.create>[0])),
    updateRecapNote: ({ noteId, body }) => recapNoteResult(() => recapNotes.update(noteId, body)),
    deleteRecapNote: ({ noteId }) => {
      const outcome = noteWrite(() => ({ taskId: recapNotes.remove(noteId) }));
      return outcome.ok ? { ok: true as const } : outcome;
    },
    setRecapNoteState: ({ noteId, state }) => recapNoteResult(() => recapNotes.setState(noteId, state)),
    replyRecapNote: (input) => recapNoteResult(() => recapNotes.reply(input)),
    sendPlanFeedback: ({ taskId, author }) => review.sendFeedback(taskId, author),
    approvePlan: ({ taskId, author, note }) => review.approve(taskId, author, note),
    listPlanReviews: ({ taskId }) => { const paused = plans.paused(taskId); return { reviews: plans.listReviews(taskId), paused, ...(paused && pausedOnOracle(bb.storage.database(), taskId) ? { pausedOnOracle: true } : {}) }; },
    diffTaskPlan: ({ taskId, from, to }) => plans.diff(taskId, from, to),
    getPlanIterationHolds: ({ projectId }) => ({ holds: projectIterationHolds(bb.storage.database(), store.tasks, projectId) }),
    getPlanIterationDecision: ({ taskId }) => planIterationDecision(bb.storage.database(), store.tasks, taskId),
    saveTaskPlan: async (input) => {
      const before = plans.head(input.taskId)?.state;
      const snapshots: OracleSnapshot[] = [];
      const result = planWrite(() => {
        const saved = store.transaction(() => plans.saveAttempt(input, snapshots));
        snapshots.forEach(snapshot => dispatchOracle(bb, snapshot));
        if (saved.iterationError !== undefined) {
          const task = store.tasks.getTask(saved.taskId)!;
          publishTasksChanged(bb, task.id, task.projectId);
          throw new PlanError("plan_iteration_limit", saved.iterationError);
        }
        return saved;
      }, false);
      if (!result.ok) return result;
      const { scopeFrom, ...saved } = result;
      if (before === "approved")
        await noticeLeftApproved(bb, store.tasks, { taskId: input.taskId, version: saved.plan.version, state: saved.plan.state, reason: "a new version was saved", changedBy: input.author.threadId });
      if (!scopeFrom) return saved;
      // The scope change is saved; the manager is told what happened.
      const notice = await noticeScopeChange(bb, store, input, { approved: scopeFrom.approved });
      return { ...saved, scopeChange: { notice } };
    },
    setPlanRecap: ({ taskId, body, author, includeRewriteWarning }) => planWrite(() => {
      const { rewriteWarning, ...result } = plans.setRecap(taskId, body, author);
      return includeRewriteWarning && rewriteWarning ? { ...result, rewriteWarning } : result;
    }),
    async setTaskPlanExemption({ taskId, enabled, reason, authorization }) {
      const task = store.tasks.getTask(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      // The host is asked about the card's current lead here, outside the write; the write decides on that answer.
      const lead = activeLeadOf(bb.storage.database(), task.id);
      const confirmedLead = lead && await sessionAvailable(bb, lead) ? lead : null;
      store.transaction(() => setPlanExemption(bb.storage.database(), { task, enabled, reason, authorization, confirmedLead, store: store.tasks }));
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      return { task: apiTask(store, store.tasks.getTask(task.id)!) };
    },
    acknowledgePlanRecap: async ({ taskId, revision, baselineRevision, author }) => {
      const result = planWrite(() => plans.acknowledgeRecap(taskId, revision, author, baselineRevision));
      if (!result.ok) return result;
      // The state and the card comment are committed: the lead hears about an Approve the gate recorded, once (a repeat changes nothing and sends nothing).
      if (result.approved) await noticeRecapDecision(bb, store.tasks, { taskId, kind: "approved", revision });
      return { ok: true as const, plan: result.plan };
    },
    requestPlanRecapChanges: async ({ taskId, revision, baselineRevision, comment, notes, author }) => {
      const result = planWrite(() => plans.requestRecapChanges(taskId, revision, comment, author, { baseline: baselineRevision, notes }));
      if (!result.ok) return result;
      const task = store.tasks.getTask(taskId)!;
      // The notes that went with the request, in Recap order as the store and the CLI judge it; a repeat of a send says what was sent and sends nothing.
      const ordered = result.sent ? orderRecapNotes(result.sent.notes, plans.head(taskId)?.recap?.body ?? "") : [];
      let delivery = result.sent?.delivery ?? null;
      if (result.changed) {
        const body = comment.trim();
        const outcome = await noticeRecapDecision(bb, store.tasks, {
          taskId,
          kind: "changes",
          revision,
          comment: result.comment,
          ownerComment: body || null,
          ...(result.sent ? { notes: { block: buildRecapNotesBlock({ taskKey: task.key, revision, notes: ordered }), handoff: recapNotesHandoffLines(task.key).slice(0, 2) } } : {}),
        });
        // A notice replaced before it left (a newer decision stands) is no failure of this send: its receipt stays pending.
        if (result.sent) {
          delivery = outcome === "dropped" ? "pending" : outcome;
          recapNotes.setReceiptDelivery(taskId, result.sent.key, delivery);
        }
      }
      return { ok: true as const, plan: result.plan, sent: result.sent ? { numbers: ordered.map(({ note }) => note.number), replayed: result.sent.replayed, delivery: delivery! } : null };
    },
    submitTaskPlan: async ({ taskId, author, reviewer, dedicatedReviewer }) => {
      const task = store.tasks.getTask(taskId);
      // Without a reviewer a revised plan goes back to the reviewer of the latest attempt. These lookups may be slow, so they
      // run before the card's serialized step; the transaction rechecks that the choice still holds.
      let latest;
      try {
        latest = plans.listReviews(taskId).at(-1)?.reviewer;
      } catch (error) {
        const refused = refusal(error);
        if (refused) return refused;
        throw error;
      }
      const chosen = reviewer ?? (latest ? (latest.kind === "owner" ? "owner" : latest.threadId) : undefined);
      if (!chosen) return { ok: false as const, error: { code: "plan_invalid" as const, message: "This plan was never submitted with a reviewer: pass --reviewer owner (only when the user asked to approve the plan) or --reviewer <thread id>" } };
      const thread = chosen === "owner" ? null : chosen;
      const problem = thread ? await reviewerProblem(bb, thread, task?.key ?? taskId) : null;
      const defaulted = reviewer === undefined ? (latest ?? null) : null;
      // The preflight refusals, the validator and the transaction are one serialized step of the card.
      const result = await validation.serialized(taskId, async () => {
        let guard;
        try {
          plans.submitPreflight(taskId, author, thread, problem, defaulted);
          guard = await validation.check(taskId);
        } catch (error) {
          const refused = refusal(error);
          if (refused) return refused;
          throw error;
        }
        return planWrite(() => plans.submit(taskId, author, thread, problem, defaulted, dedicatedReviewer === true, guard));
      });
      if (!result.ok) return result;
      if (!thread) return { ...result, delivered: null, deliveryHint: null };
      const text = buildReviewRequestMessage({
        taskKey: task!.key,
        version: result.plan.version,
        decidedVersion: plans.lastDecidedVersion(taskId, thread),
        blockingNotes: planNotes.blockingCount(taskId),
        // A change of a frozen plan goes back as the diff from its approved version (a full review after a scope change).
        approvedVersion: store.tasks.getProject(task!.projectId)?.strictPlanning === "on" ? result.plan.approvedVersion : null,
        scopeChanged: result.plan.scopeChangedAt !== null,
      });
      const wake = await wakeReviewer(bb, { taskId, taskKey: task!.key, threadId: thread, text });
      return { ...result, delivered: wake.delivered, deliveryHint: wake.hint };
    },
    setTaskPlanState: async ({ taskId, state, author }) => {
      const before = plans.head(taskId)?.state;
      const snapshots: OracleSnapshot[] = [];
      const write = () => planWrite(() => plans.setState(taskId, state, author, undefined, snapshots));
      // The entry into review is validated like a submit, one step per card; a repeat of the state only snapshots the plan.
      const result = !plans.entersReview(state) ? write() : await validation.serialized(taskId, async () => {
        let guard;
        try {
          guard = await validation.check(taskId, { run: !plans.setStatePreflight(taskId, state).noop });
        } catch (error) {
          const refused = refusal(error);
          if (refused) return refused;
          throw error;
        }
        return planWrite(() => plans.setState(taskId, state, author, guard, snapshots));
      });
      if (!result.ok) return result;
      snapshots.forEach(snapshot => dispatchOracle(bb, snapshot));
      // A repeated state changed nothing and sends nothing. An approval or a request for changes reaches the waiting
      // author like the dedicated owner commands do, and the outcome is returned.
      const inWork = before === "approved" && cardInWork(store.tasks, taskId);
      let deliveries: Awaited<ReturnType<typeof deliverPlanReview>>["deliveries"] = [];
      if (result.changed && (state === "approved" || state === "changes_requested")) {
        const task = store.tasks.getTask(taskId)!;
        const { version } = result.plan;
        const text = state === "approved"
          ? buildApprovalMessage({ taskKey: task.key, version, by: "the owner", ...recapAsk(store, taskId, result.scopeChanged) })
          : () => buildStateChangeMessage({ taskKey: task.key, version, holdInstruction: iterationHoldInstruction(planIterationDecision(bb.storage.database(), store.tasks, taskId).decision), reviewer: result.plan.reviewer.kind === "thread" && result.plan.reviewer.threadId ? result.plan.reviewer.threadId : "owner" });
        const recipients = plans.resultRecipients(taskId, version);
        deliveries = (await deliverPlanReview(bb, { taskId, recipients, text, copyText: (actor) => buildResultCopyMessage({ taskKey: task.key, headline: (typeof text === "string" ? text : text()).split("\n")[0]!, actor }) })).deliveries;
      }
      if (before === "approved" && state !== "approved")
        await noticeLeftApproved(bb, store.tasks, { taskId, version: result.plan.version, state, reason: "the owner changed its state", changedBy: author.threadId, inWork, exclude: deliveries.map((entry) => entry.threadId) });
      return { ok: true as const, plan: result.plan, version: result.version, deliveries };
    },
    listTaskDependencies: ({ taskId }) => dependencies.list(taskId),
    addTaskRelation: (input) => changeRelation(input, true),
    removeTaskRelation: (input) => changeRelation(input, false),
    getStorageStatus: () => storageService(bb).status(),
    maintainStorage: ({ optimize }) => storageService(bb).run(optimize),
    addTaskDependency: (input) => changeDependency(input, true),
    removeTaskDependency: (input) => changeDependency(input, false),
    createSequence: (input) => ({ sequence: store.tasks.createSequence(input.projectId, input.name, input.next, input.format) }),
    listSequences: (input) => ({ sequences: store.tasks.listSequences(input.projectId) }),
    showSequence: (input) => { const sequence = store.tasks.getSequence(input.projectId, input.name); if (!sequence) throw new Error("Sequence not found"); return { sequence, claims: store.tasks.listSequenceClaims(input.projectId, input.name) }; },
    setSequenceNext: (input) => ({ sequence: store.tasks.setSequenceNext(input.projectId, input.name, input.next, input.force) }),
    deleteSequence: (input) => ({ deleted: store.tasks.deleteSequence(input.projectId, input.name) }),
    claimSequence: (input) => { const claim = store.tasks.claimSequence(input.projectId, input.name, input.taskId, input.prUrl, input.threadId, input.another); publishTasksChanged(bb, input.taskId, input.projectId); return { claim }; },
    releaseClaim: (input) => { const claim = store.tasks.releaseClaim(input.projectId, input.name, input.value, input.reason); if (claim.taskId) publishTasksChanged(bb, claim.taskId, input.projectId); return { claim }; },
    listTaskClaims: (input) => ({ claims: store.tasks.listTaskClaims(input.taskId) }),
    ...structured.handlers,
    ...gitSyncService(bb, store).handlers,
    ...projectConfigHandlers(bb, store),
    getSessionRoles({ projectId }) {
      if (!store.tasks.getProject(projectId)) throw new Error(`Project not found: ${projectId}`);
      return sessionRoleCatalog(bb.storage.database(), projectId);
    },
    updateSessionRoles({ projectId, roles, expectedRevision }) {
      if (!store.tasks.getProject(projectId)) throw new Error(`Project not found: ${projectId}`);
      const catalog = store.transaction(() => replaceCatalog(bb.storage.database(), { projectId, roles, expectedRevision, actor: { kind: "owner" } }));
      publishProjectsChanged(bb, projectId);
      return catalog;
    },
    ...activeLimitHandlers(bb, store),
    ...attentionUiHandlers(bb, store),
    ...queueHandlers(bb, store),
    ...transitionHandlers(bb, store),
    ...scheduleHandlers(bb, store),
    ...createLockHandlers(bb, store),
    createFolder(input) {
      const folder = store.tasks.createFolder(input);
      publishProjectsChanged(bb, null);
      return { folder };
    },
    renameFolder(input) {
      const folder = store.tasks.updateFolder(input.folderId, {
        name: input.name,
      });
      publishProjectsChanged(bb, null);
      return { folder };
    },
    moveFolder(input) {
      const folder = store.tasks.updateFolder(input.folderId, {
        parentFolderId: input.parentFolderId,
      });
      publishProjectsChanged(bb, null);
      return { folder };
    },
    deleteFolder(input) {
      const result = store.tasks.deleteFolder(input.folderId);
      if (result.deleted) publishProjectsChanged(bb, null);
      return result;
    },
    listFolders() {
      return { folders: store.tasks.listFolders() };
    },
    getBoardPreferences() {
      return getBoardPreferences(bb);
    },
    async "globalSettings.set"({ values, expected }) {
      return { values: await setGlobalSettings(bb, values, expected) };
    },
    async "globalSettings.get"() {
      return { values: await getGlobalSettings(bb) };
    },
    async setBoardPreferences(input) {
      await setBoardPreferences(bb, input);
      publishProjectsChanged(bb, null);
      return input;
    },
    createProject(input) {
      const project = store.tasks.createProject(input);
      publishProjectsChanged(bb, project.id);
      return { project };
    },
    updateProject(input, context?: import("@get-bb/plugin-sdk").ExperimentalPluginRpcHandlerContext) {
      if (input.dodEnabled !== undefined && context?.experimental_caller?.kind === "plugin") throw new Error("Only the owner app can change Definition of done settings here");
      const { projectId, baseStatuses, ...changes } = input;
      const canonical = (statuses: unknown) => JSON.stringify(taskStatusesSchema.parse(statuses));
      const moving = cardsInStatuses(bb, projectId, Object.keys(changes.statusMoves ?? {}));
      const oracleSnapshots: OracleSnapshot[] = [];
      const { before, project, questions } = store.transaction(() => {
        const before = store.tasks.getProject(projectId);
        if (baseStatuses && canonical(before?.statuses ?? DEFAULT_TASK_STATUSES) !== canonical(baseStatuses)) throw new Error(STALE_STATUSES);
        const project = store.tasks.updateProject(projectId, changes);
        const questions = project.ownerLanguage !== before?.ownerLanguage || project.maxPlanIterations !== before?.maxPlanIterations
          ? refreshIterationQuestionCopy(bb.storage.database(), { projectId }, oracleSnapshots) : [];
        return { before, project, questions };
      });
      oracleSnapshots.forEach(snapshot => dispatchOracle(bb, snapshot));
      if ((project.strictPlanning ?? "off") !== (before?.strictPlanning ?? "off")) bb.log.info(`strict planning for ${project.prefix}: ${before?.strictPlanning ?? "off"} → ${project.strictPlanning}`);
      if ((project.planExemptionPolicy ?? "off") !== (before?.planExemptionPolicy ?? "off")) bb.log.info(`plan exemption policy for ${project.prefix}: ${before?.planExemptionPolicy ?? "off"} → ${project.planExemptionPolicy}`);
      if ((project.requireRecapApproval ?? "off") !== (before?.requireRecapApproval ?? "off")) bb.log.info(`require Overview approval for ${project.prefix}: ${before?.requireRecapApproval ?? "off"} → ${project.requireRecapApproval}`);
      if ((project.planning ?? "off") !== (before?.planning ?? "off")) bb.log.info(`planning for ${project.prefix}: ${before?.planning ?? "off"} → ${project.planning}`);
      publishProjectsChanged(bb, project.id);
      publishStatusMoves(bb, project.id, moving);
      for (const taskId of questions) bb.realtime.publish("tasks:changed", { taskId, projectId });
      return { project };
    },
    statusCardCounts(input) {
      const counts: Record<string, { cards: number; archived: number }> = {};
      for (const row of bb.storage.database().prepare<[string], { status: string; cards: number; archived: number }>(
        "SELECT status, COUNT(*) AS cards, COALESCE(SUM(archived_at IS NOT NULL), 0) AS archived FROM tasks WHERE project_id = ? GROUP BY status",
      ).all(input.projectId)) counts[row.status] = { cards: row.cards, archived: row.archived };
      return { counts };
    },
    renameProjectPrefix(input) {
      try {
        if (store.projectPrefixExists(input.prefix, input.projectId)) {
          fail(
            "project_prefix_conflict",
            `Project prefix is already in use: ${input.prefix}`,
          );
        }
        const project = store.tasks.updateProject(input.projectId, {
          prefix: input.prefix,
        });
        publishProjectsChanged(bb, project.id);
        return { ok: true, project };
      } catch (error) {
        if (error instanceof TasksDomainFailure) return taskFailure(error);
        throw error;
      }
    },
    async deleteProject(input) {
      try {
        if (!input.force && store.projectTaskCount(input.projectId) > 0) {
          fail(
            "project_not_empty",
            "A project must be empty before it can be deleted; pass force: true to delete its tasks",
          );
        }
        const taskIds = store.tasks
          .listTasks({ projectId: input.projectId })
          .map((task) => task.id);
        const attachments = attachmentsForTasks(store.tasks, taskIds);
        const deleted = store.tasks.deleteProject(input.projectId);
        if (deleted) {
          await removeAttachmentBlobs(bb, store.tasks, attachments);
          publishProjectsChanged(bb, input.projectId);
        }
        return { ok: true, deleted };
      } catch (error) {
        if (error instanceof TasksDomainFailure) return taskFailure(error);
        throw error;
      }
    },
    listProjects(input) {
      return { projects: store.tasks.listProjects(input.folderId) };
    },
    createTask(input, trustedCliThread) {
      try {
        if (input.idempotencyKey !== undefined) assertNoSecrets(input.idempotencyKey, "idempotency key");
        const db = bb.storage.database();
        const lookup = () => {
          const row = db.prepare<[string, string], { task_id: string }>("SELECT task_id FROM task_idempotency WHERE project_id=? AND key=?").get(input.projectId, input.idempotencyKey!);
          if (!row) return null;
          const task = store.tasks.getTask(row.task_id);
          if (!task || task.projectId !== input.projectId) fail("idempotency_target_gone", "The original task is no longer in this project");
          return apiTask(store, task);
        };
        const write = () => store.transaction(() => {
          if (input.idempotencyKey !== undefined) {
            const existing = lookup();
            if (existing) return existing;
          }
          validateTaskParent(store, input.projectId, input.parentTaskId);
          validateTaskLabels(store, input.projectId, input.labelIds);
          const created = store.tasks.createTask({
            agentThreadId: input.agentThreadId,
            dodCreatorThreadId: typeof trustedCliThread === "string" ? trustedCliThread : undefined,
            dodCreatorPluginId: typeof trustedCliThread === "object" && trustedCliThread?.experimental_caller?.kind === "plugin" ? trustedCliThread.experimental_caller.pluginId : undefined,
            dodItems: input.dodItems,
            projectId: input.projectId,
            title: input.title,
            description: structured.applyTemplate(
              input.projectId,
              input.template,
              input.labelIds,
              input.description,
            ),
            status: input.status,
            priority: input.priority,
            dueDate: input.dueDate,
            parentTaskId: input.parentTaskId,
            type: input.type,
            epicId: input.epicId,
          });
          replaceTaskLabels(store, created.id, input.labelIds);
          if (input.idempotencyKey !== undefined) db.prepare<[string, string, string, string]>("INSERT INTO task_idempotency (project_id, key, task_id, created_at) VALUES (?, ?, ?, ?)").run(input.projectId, input.idempotencyKey, created.id, new Date().toISOString());
          return apiTask(store, created);
        });
        let task;
        try { task = write(); } catch (error) {
          if (input.idempotencyKey === undefined || !String(error).includes("UNIQUE constraint failed: task_idempotency.project_id, task_idempotency.key")) throw error;
          task = store.transaction(lookup);
          if (!task) throw error;
        }
        publishTasksChanged(bb, task.id, task.projectId);
        return { ok: true, task };
      } catch (error) {
        if (error instanceof SecretDetectedError) {
          return {
            ok: false,
            error: { code: "secret_detected", message: error.message },
          };
        }
        if (error instanceof TaskEpicError) {
          return {
            ok: false,
            error: { code: "task_epic_invalid", message: error.message },
          };
        }
        if (error instanceof TasksDomainFailure) return taskFailure(error);
        throw error;
      }
    },
    getTask(input) {
      const task = store.tasks.getTask(input.taskId);
      return { task: task ? apiTask(store, task) : null };
    },
    getTaskByKey(input) {
      const task = store.tasks.getTaskByKey(input.taskKey);
      return { task: task ? apiTask(store, task) : null };
    },
    resolveTaskKeys(input) {
      // One getTaskByKey per distinct key: it applies the current-key and alias rules exactly, and the call itself is the batch (max 500 keys).
      const tasks = [];
      for (const key of new Set(input.keys)) {
        const task = store.tasks.getTaskByKey(key);
        if (!task) continue;
        const statusName = store.tasks.getProject(task.projectId)?.statuses?.find((status) => status.id === task.status)?.name;
        tasks.push({ key, currentKey: task.key, title: task.title, status: task.status, statusName: statusName ?? task.status, archived: task.archivedAt !== null });
      }
      return { tasks };
    },
    async updateTask(input, context?: import("@get-bb/plugin-sdk").ExperimentalPluginRpcHandlerContext) {
      try {
        const current = store.tasks.getTask(input.taskId);
        if (!current) throw new Error(`Task not found: ${input.taskId}`);
        const parentTaskId =
          input.parentTaskId === undefined
            ? current.parentTaskId
            : input.parentTaskId;
        validateTaskParent(store, current.projectId, parentTaskId, current.id);
        if (input.labelIds) {
          validateTaskLabels(store, current.projectId, input.labelIds);
        }

        // The SDK reads that attaching the caller needs come first; the transaction below re-checks the local conditions.
        let attachment: { threadId: string; parentThreadId: string | null; title: string; liveStatus: TaskThreadLiveStatus } | undefined;
        let attachWarning: string | undefined;
        if (input.attachCaller) {
          const caller = input.agentThreadId;
          try {
            if (!caller || input.progressNote == null) throw new Error("it needs the calling thread and a progress note");
            // One read: its parent id is the one the write checks, so the two cannot disagree.
            const thread = await bb.sdk.threads.get({ threadId: caller });
            if (thread.parentThreadId) {
              if (thread.archivedAt != null || thread.deletedAt != null || thread.status === "stopping")
                throw new Error("Choose a thread that is not archived, deleted, or stopping");
              attachment = { threadId: caller, parentThreadId: thread.parentThreadId, title: truncateToWidth(thread.title ?? thread.titleFallback ?? current.key, 120), liveStatus: threadLiveStatus(thread) };
            }
          } catch (error) {
            attachWarning = `Could not attach ${caller ?? "the caller"} to the card: ${errorMessage(error)}; run bb work-board attach KEY`;
          }
        }
        const closureBefore = store.tasks.closures.currentId(current.id);
        const result = store.transaction(() => {
          const beforeLabelIds = store.tasks
            .listTaskLabels(current.id)
            .map((link) => link.labelId);
          // The card as it is now, after the SDK reads: its archive state and the old values the history lines compare.
          const before = store.tasks.getTask(current.id);
          if (!before) throw new Error(`Task not found: ${input.taskId}`);
          let mover = input.agentThreadId;
          let dodOverride: { actor: string; reason: string } | undefined;
          if (input.expectedDodContext !== undefined) {
            if (!input.status || input.dodOverrideReason === undefined) throw new Error("A status and override reason are required with expectedDodContext");
            const project = store.tasks.getProject(before.projectId);
            if (!project || dodContext(bb.storage.database(), before, project, input.status) !== input.expectedDodContext)
              throw new TasksDomainFailure({ code: "dod_context_changed", message: "Definition of done or the status context changed; try again" });
          }
          if (input.dodOverrideReason !== undefined || input.dodAuthorization !== undefined) {
            if (!input.status || input.dodOverrideReason === undefined) throw new Error("A status and override reason are required");
            const reason = normalizeDodText(input.dodOverrideReason);
            if (!store.tasks.dodGate(before, input.status)) throw new Error("No Definition of done override is required for this move");
            if (input.dodAuthorization !== undefined) {
              const request = dodService(bb, store).overrideRequest(before, input.status, reason);
              const holder = consumeGrant(bb.storage.database(), input.dodAuthorization, before.projectId, request);
              mover = holder;
              dodOverride = { actor: `@thread:${holder}`, reason };
            } else {
              if (context?.experimental_caller?.kind === "plugin" || input.agentThreadId != null) throw new Error("A manager authorization is required for this override");
              mover = null;
              dodOverride = { actor: "You", reason };
            }
          }
          if (input.expectedDueDate !== undefined && before.dueDate !== input.expectedDueDate) {
            throw new TasksDomainFailure({ code: "due_date_conflict", message: "The due date has changed", currentDueDate: before.dueDate });
          }
          // The caller's own session is attached first, so the closure snapshot below includes it.
          assertNoOpenOwnerQuestions(bb, store, before, input.status, mover);
          const attached = attachment && !before.archivedAt && (!dodOverride || attachment.threadId === mover)
            ? attachManualLink(store.tasks, current.id, attachment) : undefined;
          const actor = dodOverride?.actor ?? input.authorName;
          const updated = store.tasks.updateTask(current.id, {
            closerThreadId: mover ?? null,
            dodOverride,
            title: input.title,
            description: input.description,
            notifyStatus: Boolean(mover),
            progressNote: input.progressNote,
            authorName: actor,
            status: input.status,
            statusLog: { by: actor },
            priority: input.priority,
            dueDate: input.dueDate,
            parentTaskId: input.parentTaskId,
            type: input.type,
            epicId: input.epicId,
          });
          if (input.labelIds) {
            replaceTaskLabels(store, current.id, input.labelIds);
          }

          const bodies: string[] = [];
          if (updated.type !== before.type) {
            bodies.push(
              `Type changed to ${displayName(updated.type)} by ${actor}`,
            );
          }
          if (updated.epicId !== before.epicId) {
            const epic = updated.epicId
              ? store.tasks.getTask(updated.epicId)
              : null;
            bodies.push(
              epic
                ? `Added to epic ${epic.key} by ${actor}`
                : `Removed from epic by ${actor}`,
            );
          }
          if (updated.priority !== before.priority) {
            bodies.push(
              `Priority changed to ${displayName(updated.priority)} by ${actor}`,
            );
          }
          if (updated.dueDate !== before.dueDate) {
            bodies.push(
              updated.dueDate === null
                ? `Due date removed by ${actor}`
                : `Due date changed to ${updated.dueDate} by ${actor}`,
            );
          }
          if (input.labelIds && labelsChanged(beforeLabelIds, input.labelIds)) {
            bodies.push(labelChangeBody(store, current.id, actor));
          }
          writeSystemComments(store, current.id, actor, bodies);
          return {
            task: apiTask(store, updated),
            systemCommentsWritten: bodies.length + (updated.status !== before.status ? 1 : 0),
            attached,
          };
        });

        publishTasksChanged(bb, result.task.id, result.task.projectId);
        // A card that closed or went back to Backlog may have freed its slot.
        if (input.status !== undefined) wakeReturns(bb, store, result.task.projectId);
        if (result.systemCommentsWritten > 0) {
          publishCommentsChanged(bb, result.task.id);
        }
        if (result.attached) bb.realtime.publish("threads:changed", { taskId: result.task.id });
        const closureAfter = store.tasks.closures.currentId(current.id);
        const closedThreads = closureAfter && closureAfter !== closureBefore ? await store.closures.onClosed(closureAfter) : undefined;
        return { ok: true, task: result.task, ...(closedThreads ? { closedThreads } : {}), ...(result.attached === undefined ? {} : { attached: result.attached }), ...(attachWarning ? { attachWarning } : {}) };
      } catch (error) {
        if (input.reportDodRefusal && error instanceof DodIncomplete) return { ok: false, error: { code: "dod_incomplete", message: error.message, unchecked: error.unchecked, expectedDodContext: error.expectedDodContext } };
        if (error instanceof SecretDetectedError) {
          return {
            ok: false,
            error: { code: "secret_detected", message: error.message },
          };
        }
        if (error instanceof TaskEpicError) {
          return {
            ok: false,
            error: { code: "task_epic_invalid", message: error.message },
          };
        }
        if (error instanceof TasksDomainFailure) return taskFailure(error);
        throw error;
      }
    },
    async deleteTask(input) {
      const task = store.tasks.getTask(input.taskId);
      const dependents = task
        ? [
            ...store.tasks.listSubtasks(task.id),
            ...store.tasks.listTasks({ epicId: task.id }),
          ]
        : [];
      const attachments = attachmentsForTasks(store.tasks, [input.taskId]);
      const dependencyNeighbours = dependencies.related(input.taskId);
      const deleted = store.tasks.deleteTask(input.taskId);
      if (deleted && task) {
        wakeReturns(bb, store, task.projectId);
        await removeAttachmentBlobs(bb, store.tasks, attachments);
        publishTasksChanged(bb, task.id, task.projectId);
        for (const dependent of dependents) {
          publishTasksChanged(bb, dependent.id, dependent.projectId);
        }
        for (const neighbour of dependencyNeighbours) publishTasksChanged(bb, neighbour.id, neighbour.projectId);
      }
      return { deleted };
    },
    reportLog(input) {
      if (!store.tasks.getTask(input.taskId)) throw new Error("Task not found");
      const rows = bb.storage.database().prepare<[string, number, number], { id: number; report_id: string; created_at: string; project_id: string; task_id: string; task_key: string; sender: string; kind: string | null; incident: number; route: string; target_role: string; target_thread: string | null; mode: string; outcome: string; reason: string }>("SELECT * FROM report_delivery_log WHERE task_id=? AND id<? ORDER BY id DESC LIMIT ?").all(input.taskId, input.cursor ?? Number.MAX_SAFE_INTEGER, input.limit + 1);
      const more = rows.length > input.limit;
      const entries = rows.slice(0, input.limit).map(r => ({ id: r.id, reportId: r.report_id, createdAt: r.created_at, projectId: r.project_id, taskId: r.task_id, taskKey: r.task_key, sender: r.sender, kind: r.kind, incident: !!r.incident, route: r.route, targetRole: r.target_role, targetThread: r.target_thread, mode: r.mode, outcome: r.outcome, reason: r.reason }));
      return { entries, nextCursor: more ? entries.at(-1)!.id : null };
    },
    listTasks(input) {
      // One clock for the selection and the flags returned with it.
      const nowMs = Date.now();
      const page = store.tasks.listTasksPage({
        nowMs,
        archive: input.archive,
        dateField: input.dateField,
        dateFrom: input.dateFrom,
        dateTo: input.dateTo,
        projectId: input.projectId,
        progressKind: input.progressKind,
        statuses: input.statuses,
        excludeStatuses: input.excludeStatuses,
        priorities: input.priorities,
        labelIds: input.labelIds,
        activeOnly: input.activeOnly,
        staleStatus: input.staleStatus,
        waitingOnOwner: input.waitingOnOwner,
        planDebt: input.planDebt,
        parentTaskId: input.parentTaskId,
        type: input.type,
        epicId: input.epicId,
        search: input.search,
        sort: input.sort,
        limit: input.limit,
        cursor: input.cursor,
        allowStaleCursor: input.allowStaleCursor,
      });
      const flags = store.tasks.staleStatusFlags(page.tasks.map((task) => task.id), undefined, nowMs);
      const tasks = apiTasks(store, page.tasks);
      return {
        tasks: input.omitBodies ? tasks.map((task) => ({ ...task, description: "", progressNote: null })) : tasks,
        staleStatusFlags: page.tasks.map((task) => ({ taskId: task.id, flags: flags.get(task.id) ?? [] })),
        nextCursor: page.nextCursor,
      };
    },
    async boardMove(input) {
      try {
      const current = store.tasks.getTask(input.taskId);
      if (!current) throw new Error(`Task not found: ${input.taskId}`);
      const closureBefore = store.tasks.closures.currentId(current.id);
      const result = store.transaction(() => {
        const before = store.tasks.getTask(current.id);
        if (!before) throw new Error(`Task not found: ${input.taskId}`);
        assertNoOpenOwnerQuestions(bb, store, before, input.status, input.agentThreadId);
        const moved = store.tasks.updatePosition(current.id, {
          closerThreadId: input.agentThreadId ?? null,
          status: input.status,
          statusLog: { by: input.authorName },
          notifyStatus: Boolean(input.agentThreadId),
          beforeTaskId: input.beforeTaskId,
          afterTaskId: input.afterTaskId,
        });
        const statusChanged = moved.status !== current.status;
        return { task: apiTask(store, moved), statusChanged };
      });
      publishTasksChanged(bb, result.task.id, result.task.projectId);
      if (result.statusChanged) publishCommentsChanged(bb, result.task.id);
      const closureAfter = store.tasks.closures.currentId(current.id);
      const closedThreads = closureAfter && closureAfter !== closureBefore ? await store.closures.onClosed(closureAfter) : undefined;
      return { ok: true, task: result.task, ...(closedThreads ? { closedThreads } : {}) };
      } catch (error) {
        if (input.reportDodRefusal && error instanceof DodIncomplete) return { ok: false, error: { code: "dod_incomplete", message: error.message, unchecked: error.unchecked, expectedDodContext: error.expectedDodContext } };
        throw error;
      }
    },
    async moveTaskToProject(input) {
      const current = store.tasks.getTask(input.taskId);
      if (!current) throw new Error(`Task not found: ${input.taskId}`);
      const result = store.transaction(() => {
        const outcome = store.tasks.moveTaskToProject(
          current.id,
          input.projectId,
          input.agentThreadId,
        );
        if (bb.storage.database().prepare<[], { found: number }>(`
          SELECT 1 AS found FROM task_dependencies d JOIN tasks t ON t.id=d.task_id
          JOIN tasks b ON b.id=d.blocking_task_id WHERE t.project_id<>b.project_id
          UNION ALL SELECT 1 FROM task_relations r JOIN tasks t ON t.id=r.task_id
          JOIN tasks b ON b.id=r.related_task_id WHERE t.project_id<>b.project_id LIMIT 1
        `).get()) throw new Error("Remove dependencies and related links outside the moving task family before changing projects");
        for (const { previousKey, task } of outcome.moved) {
          writeSystemComments(store, task.id, input.authorName, [
            `Moved from ${previousKey} to ${task.key} by ${input.authorName}`,
          ]);
        }
        return { task: apiTask(store, outcome.task), moved: outcome.moved };
      });
      if (result.moved.length > 0) {
        for (const { task } of result.moved) {
          publishTasksChanged(bb, task.id, current.projectId);
          publishTasksChanged(bb, task.id, task.projectId);
        }
        publishProjectsChanged(bb, result.task.projectId);
        for (const { task } of result.moved) {
          publishCommentsChanged(bb, task.id);
        }
      }
      return { ok: true, task: result.task };
    },
    createLabel(input) {
      const label = store.tasks.createLabel(input);
      publishProjectsChanged(bb, label.projectId);
      return { label };
    },
    updateLabel(input) {
      const label = store.tasks.updateLabel(input.labelId, {
        name: input.name,
        color: input.color,
      });
      publishProjectsChanged(bb, label.projectId);
      return { label };
    },
    deleteLabel(input) {
      const label = store.tasks.getLabel(input.labelId);
      const deleted = store.tasks.deleteLabel(input.labelId);
      if (deleted && label) publishProjectsChanged(bb, label.projectId);
      return { deleted };
    },
    listLabels(input) {
      return { labels: store.tasks.listLabels(input.projectId) };
    },
    async createComment(input) {
      let delivery: Awaited<ReturnType<typeof deliverOrdinaryComment>> | undefined;
      const comment = await createComment(bb, store, {
        taskId: input.taskId,
        kind: "user",
        authorName: "You",
        presetName: null,
        threadId: null,
        body: input.body,
        ...(input.evidence ? { evidence: input.evidence } : {}),
        notify: input.notify,
        awaitDelivery: true,
        onDelivery: (value) => { delivery = value; },
      });
      return { comment, ...(delivery ? { delivery } : {}) };
    },
    createDecisionComment(input) {
      return writeDecision(bb, store, { ...input, owner: false, operation: "create" });
    },
    setDecisionComment(input) {
      return writeDecision(bb, store, { ...input, owner: false, operation: "set" });
    },
    createOwnerDecisionComment(input, context?: import("@get-bb/plugin-sdk").ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller?.kind === "plugin") throw new Error("Only the owner can write a decision without manager authorization");
      return writeDecision(bb, store, { ...input, owner: true, operation: "create" });
    },
    setOwnerDecisionComment(input, context?: import("@get-bb/plugin-sdk").ExperimentalPluginRpcHandlerContext) {
      if (context?.experimental_caller?.kind === "plugin") throw new Error("Only the owner can write a decision without manager authorization");
      return writeDecision(bb, store, { ...input, owner: true, operation: "set" });
    },
    listDecisionComments(input) {
      return { comments: store.tasks.listComments(input.taskId).filter((comment) => comment.decision).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) };
    },
    async getDecisionTarget(input) {
      const threadId = activeLeadOf(bb.storage.database(), input.taskId);
      if (!threadId) return { kind: "none" as const, threadId: null, title: null };
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        const info = agentThreadInfo(thread);
        if (info.available) await assertSessionDeliverable(bb, threadId, thread);
        return { kind: info.available ? "ready" as const : "unavailable" as const, threadId, title: info.title };
      } catch { return { kind: "unavailable" as const, threadId, title: null }; }
    },
    async listComments(input) {
      const comments = store.tasks.listComments(input.taskId);
      const deliveryRows = bb.storage.database().prepare<[string], { comment_id: string; payload: string }>("SELECT d.comment_id,d.payload FROM decision_deliveries d JOIN comments c ON c.id=d.comment_id WHERE c.task_id=? AND c.decision=1").all(input.taskId);
      const deliveries = new Map(deliveryRows.map(row => [row.comment_id, JSON.parse(row.payload)]));
      const addDelivery = (comment: StoredComment) => ({ ...comment, ...(deliveries.has(comment.id) ? { decisionDelivery: deliveries.get(comment.id) } : {}) });
      // Taken in the same synchronous step as the rows, so the token is never newer than the data it came with.
      const revision = input.withRevision ? { revision: commentsRevisionPart(bb, input.taskId) } : {};
      if (input.resolveMetadata === false) {
        return { comments: comments.map((comment) => ({ ...addDelivery(comment), threadTitle: null, provider: null })), ...revision };
      }
      const { byThread } = await resolveCommentThreads(bb, agentThreadIds(comments));
      return {
        comments: comments.map((comment) => {
          const meta =
            comment.kind === "agent" && comment.threadId !== null
              ? byThread.get(comment.threadId)
              : undefined;
          return { ...addDelivery(comment), threadTitle: meta?.threadTitle ?? null, provider: meta?.provider ?? null, ...(meta ? { threadAvailable: meta.threadAvailable } : {}) };
        }),
        ...revision,
      };
    },
    commentsRevision(input) {
      return { revision: `${commentsRevisionPart(bb, input.taskId)}|${attachmentsRevisionPart(bb, input.taskId)}` };
    },
    async listCommentThreads(input) {
      const ids = bb.storage
        .database()
        .prepare<[string], { id: string }>(
          "SELECT DISTINCT thread_id AS id FROM comments WHERE task_id = ? AND kind = 'agent' AND thread_id IS NOT NULL",
        )
        .all(input.taskId)
        .map((row) => row.id);
      const { byThread, complete } = await resolveCommentThreads(bb, ids);
      return {
        threads: [...byThread].map(([threadId, meta]) => ({ threadId, ...meta })),
        complete,
      };
    },
    listAttachments(input) {
      const attachments =
        "taskId" in input
          ? store.tasks.listAttachmentsForTask(input.taskId)
          : "commentId" in input
            ? store.tasks.listAttachmentsForComment(input.commentId)
            : store.tasks.listAttachmentsForTaskComments(
                input.commentsOfTaskId,
              );
      return {
        attachments: attachments.map(attachmentMetadata),
        ...("commentsOfTaskId" in input && input.withRevision
          ? { revision: attachmentsRevisionPart(bb, input.commentsOfTaskId) }
          : {}),
      };
    },
    async deleteAttachment(input) {
      try {
        const attachment = await deleteAttachmentById(
          bb,
          store.tasks,
          input.attachmentId,
          {
            removeDescriptionReferences: input.removeDescriptionReferences,
          },
        );
        return attachment
          ? {
              ok: true,
              deleted: true,
              attachment: attachmentMetadata(attachment),
            }
          : { ok: true, deleted: false, attachment: null };
      } catch (error) {
        if (error instanceof AttachmentReferencedError) {
          return {
            ok: false,
            error: {
              code: "attachment_referenced",
              message: error.message,
            },
          };
        }
        throw error;
      }
    },
    archiveTask(input) {
      const changed = store.transaction(() => {
        const changed = store.tasks.setTaskArchived(input.taskId, input.archived);
        for (const task of changed) store.tasks.createComment({ taskId: task.id, kind: "system", authorName: input.authorName, body: input.archived ? "Task archived" : "Task restored from archive" });
        return changed;
      });
      for (const task of changed) {
        publishTasksChanged(bb, task.id, task.projectId);
        publishCommentsChanged(bb, task.id);
        wakeReturns(bb, store, task.projectId);
      }
      return { ok: true as const, task: apiTask(store, store.tasks.getTask(input.taskId)!) };
    },
    archiveCompleted(input) {
      const changed = store.transaction(() => {
        const changed = store.tasks.archiveCompletedTasks(input.projectId);
        for (const task of changed) store.tasks.createComment({ taskId: task.id, kind: "system", authorName: input.authorName, body: "Task archived" });
        return changed;
      });
      for (const task of changed) {
        publishTasksChanged(bb, task.id, task.projectId);
        publishCommentsChanged(bb, task.id);
      }
      wakeReturns(bb, store, input.projectId);
      return { archivedCount: changed.length };
    },
    async setTaskActivity({ taskId, threadId, active }) {
      const task = store.tasks.getTask(taskId);
      if (!task) throw new Error("Task not found");
      const service = activityService(bb, store);
      if (active) await service.start(taskId, threadId);
      else await service.stop(taskId, threadId);
      const affected = new Set([taskId, ...store.tasks.listTaskThreadsByThreadId(threadId).map((link) => link.taskId)]);
      for (const id of affected) bb.realtime.publish("threads:changed", { taskId: id });
      return { ok: true as const };
    },
    async listTaskCardMeta({ taskIds, skipStaleStatusFlags }) {
      const ids = [...new Set(taskIds)];
      if (ids.length === 0) return { metadata: [] };
      const discoveryComplete = await discoverRunningTaskThreads(bb, store);
      const counts = new Map(bb.storage.database().prepare<string[], { task_id: string; count: number }>(
        `SELECT task_id, COUNT(*) AS count FROM attachments WHERE task_id IN (${ids.map(() => "?").join(",")}) GROUP BY task_id`,
      ).all(...ids).map((row) => [row.task_id, row.count]));
      const readAt = new Date().toISOString();
      // A pause past its deadline is shown only while its requested resume waits for a slot; the old deadline is left out.
      const pauses = bb.storage.database().prepare<(string | number)[], { task_id: string; signal: string; reason: string; until: string | null }>(`SELECT task_id,signal,reason,CASE WHEN until<=? THEN NULL ELSE until END AS until FROM task_pauses x WHERE task_id IN (${ids.map(() => "?").join(",")}) AND applied=1
        AND (until IS NULL OR until>? OR (signal IN ('manual','background') AND EXISTS (SELECT 1 FROM task_pause_resume_requests r WHERE r.task_id=x.task_id)))`).all(readAt, ...ids, readAt);
      const pendingResumes = new Set(bb.storage.database().prepare<string[], { task_id: string }>(`SELECT task_id FROM task_pause_resume_requests WHERE task_id IN (${ids.map(() => "?").join(",")})`).all(...ids).map(row => row.task_id));
      const targets = pauseTargets(bb.storage.database(), [...new Set(pauses.filter(pause => pause.signal === "held").map(pause => pause.task_id))], [...new Set(pauses.filter(pause => pause.signal === "owner_question").map(pause => pause.task_id))]);
      const threads = new Map<string, TaskThread[]>();
      const allLinks = store.tasks.listTaskThreadsForTasks(ids);
      for (const thread of allLinks) {
        const entries = threads.get(thread.taskId) ?? [];
        entries.push(thread);
        threads.set(thread.taskId, entries);
      }
      const flags = skipStaleStatusFlags ? new Map<string, string[]>() : store.tasks.staleStatusFlags(ids);
      const activity = store.tasks.listTaskActivity(ids);
      const scopedActivity = await activityService(bb, store).metadata(ids, discoveryComplete, allLinks);
      const blockedBy = dependencies.blockers(ids);
      const places = queuePlaces(bb.storage.database(), ids);
      const startWaiting = places.size ? await queueWaitingFor(bb, [...places.keys()], store) : new Map();
      const starts = startsForCards(bb.storage.database(), ids);
      const advisories = taskAdvisories(bb, activity, blockedBy, scopedActivity, threads);
      const projects = store.tasks.listProjects();
      const thresholds = new Map(projects.map((project) => [project.id, idleThreshold(project)]));
      const waitingStatuses = new Map(projects.map((project) => [project.id, [resolveRoles(project).review]]));
      const closedStatuses = new Map(projects.map((project) => [project.id, resolveRoles(project).closed]));
      const waitingOnOwner = new Set(bb.storage.database().prepare<string[], { task_id: string }>(
        `SELECT DISTINCT q.task_id FROM task_questions q WHERE q.task_id IN (${ids.map(() => "?").join(",")}) AND ${UNANSWERED_QUESTION}`,
      ).all(...ids).map((row) => row.task_id));
      return { metadata: ids.map((taskId) => {
        const links = threads.get(taskId) ?? [];
        const task = activity.get(taskId);
        return {
          taskId,
          attachmentCount: counts.get(taskId) ?? 0,
          staleStatusFlags: flags.get(taskId) ?? [],
          ...(places.has(taskId) ? { queue: { ...places.get(taskId)!, ...(startWaiting.has(taskId) ? { waiting: startWaiting.get(taskId) } : {}) } } : {}),
          ...(starts.has(taskId) ? { scheduledStart: cardStartOf(starts.get(taskId)!) } : {}),
          pauses: pauses.filter(pause => pause.task_id === taskId).map(({ signal, reason, until }) => ({ signal, reason, until,
            ...(pendingResumes.has(taskId) && (signal === "manual" || signal === "background") ? { pendingResume: true } : {}),
            ...(signal === "held" || signal === "owner_question" ? { targets: targets[signal].get(taskId) ?? [] } : {}) })),
          activity: scopedActivity.get(taskId),
          blockedBy: blockedBy.get(taskId) ?? [],
          advisories: advisories.get(taskId) ?? [],
          taskThreads: links.filter((link) => link.liveStatus === "starting" || link.liveStatus === "working"),
          threadHealth: evaluateThreadHealth(task?.status ?? "", links, task?.lastActivityAt ?? "", task ? thresholds.get(task.projectId) ?? null : null, task ? waitingStatuses.get(task.projectId) : undefined, waitingOnOwner.has(taskId), task ? closedStatuses.get(task.projectId) : undefined),
        };
      }) };
    },
    async getTaskCostSpans(input) {
      return getTaskCostSpans(bb.storage.database(), input.taskId);
    },
    async listTaskThreads(input) {
      if (input.reconcile !== false) await discoverRunningTaskThreads(bb, store);
      const { links, availability } = input.reconcile === false
        ? { links: store.tasks.listTaskThreads(input.taskId), availability: {} }
        : await reconcileTaskThreadsWithAvailability(bb, store.tasks, input.taskId);
      return {
        ...(input.roleAvailability ? { roleAvailability: availability } : {}),
        taskThreads: input.role === undefined ? links : links.filter((link) => link.role === input.role),
        retiredLeads: input.role === undefined || input.role === "lead" ? store.tasks.listRetiredLeads(input.taskId) : [],
      };
    },
    async listTaskPullRequests(input) {
      return listTaskPullRequests(bb, store, input.taskId);
    },
    createPreset(input) {
      const preset = store.tasks.createPreset({ ...input, builtin: false });
      publishProjectsChanged(bb, null);
      return { preset };
    },
    updatePreset(input) {
      const { presetId, ...changes } = input;
      const preset = store.tasks.updatePreset(
        presetId,
        changes.environmentKind === "project-default"
          ? { ...changes, baseBranch: null, machineId: null }
          : changes,
      );
      publishProjectsChanged(bb, null);
      return { preset };
    },
    deletePreset(input) {
      const deleted = store.tasks.deletePreset(input.presetId);
      if (deleted) publishProjectsChanged(bb, null);
      return { deleted };
    },
    listPresets() {
      return { presets: store.tasks.listPresets() };
    },
    async listMachines() {
      const machines = await bb.sdk.hosts.list();
      return {
        machines: machines.map((machine) => ({
          id: machine.id,
          name: machine.name,
        })),
      };
    },
    async searchThreads(input) {
      const query = input.query.trim();
      const limit = Math.min(input.limit ?? MAX_THREAD_SEARCH_RESULTS, 10);
      const candidates =
        query.length >= 2
          ? await bb.sdk.threads.search({
              query,
              limitPerGroup: String(MAX_THREAD_SEARCH_RESULTS),
            })
          : null;
      const threads = candidates
        ? [...candidates.active.results, ...candidates.archived.results].map(
            (result) => result.thread,
          )
        : (
            await bb.sdk.threads.list({
              limit: MAX_THREAD_SEARCH_RESULTS,
            })
          ).filter((thread) => {
            if (query.length === 0) return true;
            const title = thread.title ?? thread.titleFallback ?? "";
            return title
              .toLocaleLowerCase()
              .includes(query.toLocaleLowerCase());
          });
      return {
        threads: threads
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .slice(0, limit)
          .map((thread) => ({
            id: thread.id,
            title: thread.title ?? thread.titleFallback ?? "Untitled thread",
            status: thread.status,
          })),
      };
    },
    async listBbProjects() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return {
        bbProjects: projects.map((project) => ({
          id: project.id,
          name: project.name,
        })),
      };
    },
    async getNavigationBadgeCriteria() {
      return { criteria: await getBadgeCriteria(bb) };
    },
    async setNavigationBadgeCriteria({ criteria }) {
      const saved = await setBadgeCriteria(bb, criteria);
      bb.realtime.publish("badge:changed", {});
      return { criteria: saved };
    },
    async navigationBadge() {
      const criteria = await getBadgeCriteria(bb);
      return {
        ...navigationBadgeCounts(bb, store, criteria, Date.now()),
        criteria,
        timeBased: criteria.includes("stale_idle") && store.tasks.listProjects().some((project) => idleThreshold(project) !== null),
      };
    },
    sidebarOpenTaskCount() {
      return { openTaskCount: store.openTaskCount() };
    },
    sidebarSummary() {
      return { projects: store.sidebarSummary() };
    },
  };
}

export function registerTasksApi(
  bb: BbPluginApi,
  store: TasksApiStore,
): void {
  const structured = createStructuredStore(bb, store);
  structured.reconcileRetirements();
  const { listReportTypes: _publicMethod, ...privateContract } = tasksRpcContract;
  bb.rpc.register(privateContract, registerHandlers(bb, store, structured));
  registerPublicApi(bb, store.tasks);
}
