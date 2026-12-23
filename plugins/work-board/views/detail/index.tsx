import { ContextPackSection } from "./context-pack";
import { shownPauses } from "../../shared/pause.js";
import { CurrentState } from "./current-state";
import { DefinitionOfDone } from "./dod";
import { useDodRefusal } from "./dod-refusal";
import { DodItemsInput, validDodItems } from "./dod-input";
import { isClosedStatus } from "../../shared/workflow-policy";
import { PlanCard } from "../plan/card.js";
import { useActivityPoll, useAdvisoryRecheck } from "../../shell/activity-poll.js";
import { ActivityStatus } from "./activity-status.js";
import type { RoleAvailability } from "../../session-roles/guidance";
import { TaskSessions } from "./sessions.js";
import { QueueBlock } from "./queue-block.js";
import { ScheduleBlock } from "./schedule-block.js";
import { PausedBlock, pauseDetailsFor } from "./paused.js";
import { isActiveThread } from "./meta.js";
import { DependenciesSection } from "./dependencies";
import { ClaimsLine } from "../../components/claims-line";
import { TaskCostSection } from "../../components/task-cost";
import { AttachmentLinkPreview, useAttachmentLinkPreview } from "../../components/markdown-links";
import { PrLinksProvider, PullRequestsSection } from "../../components/pr-links";
import { CommitWatchSection } from "../../components/commit-watch";
import { ArchiveTaskControl } from "../../components/archive-task-control";
import { useTaskStatuses } from "../../shell/task-statuses.js";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { HugeiconsIcon } from "@hugeicons/react";
import SmilePlusIcon from "@hugeicons/core-free-icons/SmilePlusIcon";
import type { Attachment, Task, TaskThread } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import {
  experimental_copyToClipboard,
  useBbNavigate,
  useSdk,
  useRealtime,
} from "@get-bb/plugin-sdk/app";
import {
  listAllTasks,
  useMentionItems,
  useTasksQuery,
  useTasksRpc,
} from "../../shell/data.js";
import { useTasksNavigation } from "../../shell/routes.js";
import { useTasksRefresh } from "../../shell/refresh.js";
import { TasksEditor } from "../../editor/tasks-editor.js";
import { TaskActivity } from "../activity/task-activity.js";
import { QuestionsSection } from "./questions";
import { QuestionCount, RecapRequest, useQuestionCounts } from "../../components/question-count";
import { AttachmentsGrid, Lightbox, uploadAttachment } from "./attachments.js";
import {
  createDescriptionSaver,
  type DescriptionSaver,
} from "./description-save.js";
import { StatusIcon } from "./meta.js";
import {
  InlineProperties,
  PropertiesRail,
  DetailsSection,
  type TaskPropertyUpdate,
} from "./rail.js";
import { DispatchControl } from "./threads.js";
import { useWideDetail } from "./use-wide-detail.js";
import { DetailToasts, useDetailToasts } from "./toast.js";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useOpenThread } from "../../components/open-thread";

interface DetailViewProps {
  surfaceMode?: "owner" | "readonly" | "session";
  taskKey: string;
  onCanonicalKey?: (taskKey: string) => void;
  onBack: () => void;
  backLabel?: string;
  headerActions?: ReactNode;
}

const DESCRIPTION_SAVE_DELAY_MS = 800;
const ACTIVE_PULL_REQUEST_REFRESH_MS = 60_000;
/** Window focus revalidates PR state only when the last lookup began longer ago than this. */
export const PR_FOCUS_STALE_MS = 15_000;

function SubTaskDonut({
  subtasks,
  onClick,
  epic,
}: {
  epic: boolean;
  subtasks: Task[];
  onClick: () => void;
}) {
  const { roles } = useTaskStatuses(subtasks[0]?.projectId);
  if (subtasks.length === 0) return null;
  const done = subtasks.filter((subtask) => subtask.status === roles.done).length;
  const degrees = (done / subtasks.length) * 360;
  return (
    <button
      type="button"
      title={epic ? "Tasks completed" : "Sub-tasks completed"}
      onClick={onClick}
      className="inline-flex shrink-0 items-center whitespace-nowrap gap-1.5 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs text-muted-foreground shadow-2xs hover:border-input hover:text-foreground"
    >
      <span
        aria-hidden
        className="inline-block size-3 rounded-full"
        style={{
          background: `conic-gradient(var(--primary) ${degrees}deg, var(--muted) 0)`,
        }}
      />
      {done}/{subtasks.length} {epic ? "tasks" : "sub-tasks"}
    </button>
  );
}

function CopyTaskLink({
  taskKey,
  onError,
}: {
  taskKey: string;
  onError: (message: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyLink = async () => {
    try {
      if (
        !(await experimental_copyToClipboard({
          text: `[${taskKey}](/plugins/work-board/work-board/task/${encodeURIComponent(taskKey)})`,
        }))
      ) {
        throw new Error("Clipboard write failed");
      }
      setCopied(true);
    } catch {
      setCopied(false);
      onError("Could not copy task link. Please try again.");
    }
  };

  return (
    <>
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 shrink-0 text-muted-foreground hover:text-foreground max-md:pointer-coarse:size-9"
              aria-label="Copy task link"
              onClick={() => void copyLink()}
            >
              <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {copied ? "Copied" : "Copy task link"}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <span role="status" className="sr-only">
        {copied ? "Task link copied. Paste it into the agent chat." : ""}
      </span>
    </>
  );
}

function EditableTitle({
  task,
  onSave,
}: {
  task: Task;
  onSave: (title: string) => void;
}) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const element = titleRef.current;
    if (element && document.activeElement !== element) element.textContent = task.title;
  }, [task.id, task.title]);
  return (
    <div className="mb-2.5 mt-1">
      <h1
        key={task.id}
        ref={titleRef}
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-label="Task title"
        className="min-w-0 flex-1 break-words text-2xl font-semibold leading-tight outline-none"
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        onBlur={(event) => {
          const next = event.currentTarget.textContent?.trim() ?? "";
          if (!next) {
            event.currentTarget.textContent = task.title;
            return;
          }
          if (next !== task.title) onSave(next);
        }}
      />
    </div>
  );
}

function SubTasksSection({
  ref,
  task,
  subtasks,
  onCreate,
  surfaceMode,
}: {
  ref: React.Ref<HTMLElement>;
  task: Task;
  subtasks: Task[];
  onCreate: (title: string, dodItems?: string[]) => Promise<boolean>;
  surfaceMode: "owner" | "readonly" | "session";
}) {
  const navigation = useTasksNavigation();
  const taskStatuses = useTaskStatuses(task.projectId);
  const { label: statusLabel } = taskStatuses;
  const questionCounts = useQuestionCounts(subtasks);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [dodItems, setDodItems] = useState<string[]>([""]);
  const enrollment = useTasksQuery(client => client.call("config.get", { projectId: task.projectId, key: "dodEnabled" }), ["projects:changed"], [task.projectId], { enabled: adding });
  const enabled = enrollment.data?.projectId === task.projectId ? enrollment.data.values.dodEnabled : undefined;

  const submit = async () => {
    const trimmed = title.trim();
    if (surfaceMode !== "owner" || !trimmed || busy || enrollment.error || enrollment.isFetching || (enabled !== "on" && enabled !== "off") || (enabled === "on" && !validDodItems(dodItems))) return;
    setBusy(true);
    const created = await onCreate(trimmed, enabled === "on" ? dodItems.map(item => item.trim()) : undefined);
    setBusy(false);
    if (created) { setTitle(""); setDodItems([""]); }
  };

  return (
    <section ref={ref} className="mt-5 border-t border-border pt-6">
      {task.type === "epic" ? (
        <h2 className="mb-2 text-sm font-semibold">Tasks in this epic</h2>
      ) : null}
      {subtasks.map((subtask) => {
        const recapWaiting = questionCounts.details?.get(subtask.id)?.recapWaiting;
        return (
          // The recap link sits beside the row button: a link must not be nested in a button.
          <div key={subtask.id} className="flex items-center border-b border-border-hairline hover:bg-state-hover">
            <button
              type="button"
              className="flex h-8 min-w-0 flex-1 items-center gap-2 px-0.5 text-left text-sm"
              title={statusLabel(subtask.status)}
              onClick={() => navigation.go({ kind: "task", taskKey: subtask.key })}
            >
              <StatusIcon projectId={subtask.projectId} status={subtask.status} />
              <span className="shrink-0 text-xs text-muted-foreground">
                {subtask.key}
              </span>
              <span className="min-w-0 flex-1 truncate">{subtask.title}</span>
              {subtask.archivedAt ? <span className="text-xs text-muted-foreground">Archived</span> : null}
              <QuestionCount count={questionCounts.data?.get(subtask.id)} approvals={questionCounts.details?.get(subtask.id)?.planApproval ? 1 : 0} recap={recapWaiting} taskKey={subtask.key} recapLink={false} />
            </button>
            {recapWaiting ? <RecapRequest taskKey={subtask.key} /> : null}
          </div>
        );
      })}
      {adding && surfaceMode === "owner" && !task.archivedAt ? (
        <div className="border-b border-border-hairline px-0.5" onBlur={(event) => {
          if (!title.trim() && !event.currentTarget.contains(event.relatedTarget as Node | null)) setAdding(false);
        }}>
          <div className="flex h-8 items-center gap-2">
          <StatusIcon projectId={task.projectId} status={taskStatuses.roles.ready} className="opacity-60" />
          <input
            autoFocus
            value={title}
            placeholder={`${task.type === "epic" ? "Task in" : "Sub-task of"} ${task.key}…`}
            className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
              if (event.key === "Escape") {
                setAdding(false);
                setTitle("");
              }
            }}
          />
          </div>
          {enrollment.error ? <p role="alert">Could not load Definition of done setting: {enrollment.error} <button type="button" onClick={() => void enrollment.refresh()}>Retry</button></p> : enabled === undefined ? <p role="status">Loading Definition of done setting…</p> : null}
          {enabled === "on" && <DodItemsInput items={dodItems} onChange={setDodItems} />}
          {enabled === "on" && <button type="button" disabled={busy || !!enrollment.error || enrollment.isFetching || !title.trim() || !validDodItems(dodItems)} onClick={() => void submit()}>Create</button>}
        </div>
      ) : null}
      <button
        type="button"
        className="flex items-center gap-1.5 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
        hidden={Boolean(task.archivedAt) || surfaceMode !== "owner"}
        onClick={() => setAdding(true)}
      >
        <Icon name="Plus" className="size-3" />
        {task.type === "epic" ? "Add task" : "Add sub-task"}
      </button>
    </section>
  );
}

function DetailSkeleton() {
  return (
    <DelayedLoading>
      <div className="mx-auto w-full max-w-3xl px-8 py-12">
        <Skeleton className="mb-4 h-7 w-2/3" />
        <Skeleton className="mb-2 h-4 w-full" />
        <Skeleton className="mb-2 h-4 w-5/6" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </DelayedLoading>
  );
}

const descriptionDrafts = new Map<string, string>();

function TaskDetail({
  task,
  header,
  surfaceMode,
}: {
  task: Task;
  header: (copyAction?: ReactNode) => ReactNode;
  surfaceMode: "owner" | "readonly" | "session";
}) {
  const rpc = useTasksRpc();
  const sdk = useSdk();
  const { roles: projectRoles } = useTaskStatuses(task.projectId);
  const { ref: layoutRef, wide } = useWideDetail();
  const questionsRef = useRef<HTMLDivElement>(null);
  const questions = useTasksQuery(async client => (await client.call("listQuestions", { taskId: task.id })).questions, ["tasks:changed"], [task.id], { relevantTaskIds: [task.id] });
  const iteration = useTasksQuery(async client => client.call("getPlanIterationDecision", { taskId: task.id }),
    ["tasks:changed", "projects:changed"], [task.id], { enabled: Boolean(questions.data?.length), relevantTaskIds: [task.id] });
  const navigation = useTasksNavigation();
  const { toasts, push, dismiss } = useDetailToasts();
  const { generation, refresh: refreshAll } = useTasksRefresh();
  const refusal = useDodRefusal(refreshAll, push, surfaceMode);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const subtasksRef = useRef<HTMLElement>(null);
  const [addingQuestion, setAddingQuestion] = useState<string | null>(null);

  // A ref, not state: typing must not rerender the whole detail subtree.
  const draftRef = useRef<{ taskId: string; markdown: string } | undefined>(undefined);
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const pushRef = useRef(push);
  pushRef.current = push;
  const saverRef = useRef<DescriptionSaver | null>(null);
  saverRef.current ??= createDescriptionSaver({
    save: async (taskId, markdown) => {
      const result = await rpcRef.current.call("updateTask", {
        taskId,
        description: markdown,
      });
      return result.ok
        ? { ok: true }
        : { ok: false, errorMessage: result.error.message };
    },
    onError: (message) => pushRef.current(message),
    delayMs: DESCRIPTION_SAVE_DELAY_MS,
    drafts: descriptionDrafts,
  });

  const projects = useTasksQuery(
    async (query) => (await query.call("listProjects", {})).projects,
    ["projects:changed"],
  );
  const project = projects.data?.find((entry) => entry.id === task.projectId);

  const parent = useTasksQuery(
    async (query) =>
      task.parentTaskId
        ? (await query.call("getTask", { taskId: task.parentTaskId })).task
        : null,
    ["tasks:changed"],
    [task.parentTaskId],
    { relevantTaskIds: task.parentTaskId ? [task.parentTaskId] : [] },
  );
  const epicId = task.epicId ?? parent.data?.epicId ?? null;
  const epic = useTasksQuery(
    async (query) =>
      epicId ? (await query.call("getTask", { taskId: epicId })).task : null,
    ["tasks:changed"],
    [epicId],
    { relevantTaskIds: epicId ? [epicId] : [] },
  );
  const subtaskIdsRef = useRef<string[]>([]);
  const subtasks = useTasksQuery(
    async (query) =>
      listAllTasks(
        query,
        task.type === "epic" ? { epicId: task.id, archive: "all" } : { parentTaskId: task.id, archive: "all" },
      ),
    ["tasks:changed"],
    [task.id, task.type],
    // A new subtask is announced on its parent too (publishTasksChanged), so the parent id covers creations elsewhere.
    { relevantTaskIds: [task.id, ...subtaskIdsRef.current] },
  );
  subtaskIdsRef.current = (subtasks.data ?? []).map((subtask) => subtask.id);
  const labels = useTasksQuery(
    async (query) =>
      (await query.call("listLabels", { projectId: task.projectId })).labels,
    ["projects:changed"],
    [task.projectId],
  );
  const attachments = useTasksQuery(
    async (query) =>
      (await query.call("listAttachments", { taskId: task.id })).attachments,
    ["tasks:changed"],
    [task.id],
    { relevantTaskIds: [task.id] },
  );
  const [linkedImage, setLinkedImage] = useState<Attachment | null>(null);
  const previewLink = useAttachmentLinkPreview(attachments.data, setLinkedImage);
  // Reloads that began with an attachment on screen; the PR follow-up reads the accepted result below.
  // Loads that begin without one (first load, first attachment) are covered by the PR query becoming enabled.
  const hasThreadsRef = useRef(false);
  const reloadedWithThreads = useRef(new WeakSet<object>());
  // A "Refresh tasks" generation reloads the PR query itself, so the thread reload it causes needs no follow-up.
  const generationRef = useRef(generation);
  generationRef.current = generation;
  const threadsGeneration = useRef(generation);
  const threads = useTasksQuery<(TaskThread & { roleAvailability?: RoleAvailability })[]>(
    async (query, publish) => {
      // Captured on entry, before any await, so an older overlapping read cannot record a newer generation.
      const coveredByRefresh = threadsGeneration.current !== generationRef.current;
      threadsGeneration.current = generationRef.current;
      const startedWithThreads = hasThreadsRef.current && !coveredByRefresh;
      const cached = await query.call("listTaskThreads", { taskId: task.id, reconcile: false });
      publish(cached.taskThreads);
      const reconciled = await query.call("listTaskThreads", { taskId: task.id, roleAvailability: true });
      const list = reconciled.taskThreads.map((thread) => ({ ...thread, roleAvailability: reconciled.roleAvailability?.[thread.threadId] ?? ("unknown" as const) }));
      if (startedWithThreads) reloadedWithThreads.current.add(list);
      return list;
    },
    ["threads:changed"],
    [task.id],
    { relevantTaskIds: [task.id] },
  );
  const activity = useTasksQuery(
    async (query) => (await query.call("listTaskCardMeta", { taskIds: [task.id] })).metadata[0],
    ["threads:changed", "tasks:changed", "prs:changed"],
    [task.id],
    { relevantTaskIds: [task.id] },
  );
  useRealtime("projects:changed", (payload) => {
    const id = typeof payload === "object" && payload !== null ? Reflect.get(payload, "projectId") : undefined;
    if (typeof id !== "string" || id === task.projectId) activity.refresh();
  });
  const [pauseGeneration, setPauseGeneration] = useState(0);
  useRealtime("tasks:changed", (payload) => {
    const id = typeof payload === "object" && payload !== null ? Reflect.get(payload, "taskId") : undefined;
    if (typeof id !== "string" || id === task.id) setPauseGeneration(value => value + 1);
  });
  const pauseDetails = useTasksQuery(async (client) => {
    const rows = (await client.call("listPauses", { taskId: task.id })).pauses;
    const ids = [...new Set(rows.filter(row => row.source !== "auto" && row.threadId !== "owner").map(row => row.threadId))];
    const threads = ids.length ? await sdk.threads.list({ threadIds: ids, limit: ids.length, includeHidden: true }).catch(() => []) : [];
    return { taskId: task.id, rows, names: new Map(threads.map(thread => [thread.id, thread.title ?? thread.titleFallback ?? thread.id])) };
  }, [], [task.id, pauseGeneration], { enabled: !!activity.data?.pauses?.length });
  const dependencies = useTasksQuery(
    async query => query.call("listTaskDependencies", { taskId: task.id }),
    ["tasks:changed"], [task.id], { relevantTaskIds: [task.id] },
  );
  useActivityPoll(activity.refresh, activity.isFetching, !!activity.data?.activity?.attachedCount || !!activity.data?.taskThreads.some(isActiveThread));
  useAdvisoryRecheck(activity.data ? [activity.data] : undefined, () => activity.refresh());
  const presets = useTasksQuery(
    async (query) => (await query.call("listPresets")).presets,
    ["projects:changed"],
  );
  // Pull-request lookups only matter for a task with attached threads.
  const hasThreads = (threads.data?.length ?? 0) > 0;
  hasThreadsRef.current = hasThreads;
  // Written inside the fetcher, so every start counts (mount, signal, poll, focus), however React batches state.
  const pullRequestLookup = useRef({ startedAt: 0, outstanding: 0 });
  const pullRequestsQuery = useTasksQuery(
    async (query) => {
      const lookup = pullRequestLookup.current;
      lookup.startedAt = Date.now();
      // A count, not a flag: overlapping lookups (poll + refresh) must all settle before focus may start another.
      lookup.outstanding += 1;
      try {
        return await query.call("listTaskPullRequests", { taskId: task.id });
      } finally {
        lookup.outstanding -= 1;
      }
    },
    // No channel of its own: thread events refresh it below, once the updated thread list is in.
    [],
    [task.id],
    { enabled: hasThreads, relevantTaskIds: [task.id] },
  );
  // Without threads the last result is stale (e.g. the final thread was detached): show nothing.
  const pullRequests = hasThreads ? pullRequestsQuery : { ...pullRequestsQuery, data: undefined };
  const refreshPullRequests = pullRequests.refresh;
  const refreshPullRequestsOnFocus = useCallback(() => {
    const { startedAt, outstanding } = pullRequestLookup.current;
    if (outstanding > 0 || Date.now() - startedAt < PR_FOCUS_STALE_MS) return;
    refreshPullRequests();
  }, [refreshPullRequests]);
  // A thread event is acted on once the reloaded list is the accepted result (an unmounted or superseded
  // fetch never gets here), and only if an attachment remains.
  const refreshPullRequestsRef = useRef(refreshPullRequests);
  refreshPullRequestsRef.current = refreshPullRequests;
  useEffect(() => {
    const list = threads.data;
    if (list !== undefined && list.length > 0 && reloadedWithThreads.current.has(list)) refreshPullRequestsRef.current();
  }, [threads.data]);
  const hasActivePullRequest = (pullRequests.data?.pullRequests ?? []).some(
    (pullRequest) =>
      pullRequest.state === "open" || pullRequest.state === "draft",
  );
  useEffect(() => {
    window.addEventListener("focus", refreshPullRequestsOnFocus);
    return () => window.removeEventListener("focus", refreshPullRequestsOnFocus);
  }, [refreshPullRequestsOnFocus]);
  useEffect(() => {
    if (!hasActivePullRequest) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") refreshPullRequests();
    }, ACTIVE_PULL_REQUEST_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [hasActivePullRequest, refreshPullRequests]);

  const updateTask = async (
    input: TaskPropertyUpdate & { title?: string; description?: string },
  ) => {
    const attempt = refusal.start();
    try {
      const result = await rpc.call("updateTask", {
        taskId: task.id,
        ...input,
        ...(input.status ? { reportDodRefusal: true as const } : {}),
      });
      if (!result.ok) input.status ? refusal.refuse(task.id, input.status, result.error, attempt) : push(result.error.message);
    } catch (error) {
      push(errorMessage(error));
    }
  };

  const moveToProject = async (projectId: string) => {
    saverRef.current?.flush(task.id);
    try {
      const result = await rpc.call("moveTaskToProject", {
        taskId: task.id,
        projectId,
      });
      if (!result.ok) {
        push(result.error.message);
        return;
      }
      navigation.go(
        { kind: "task", taskKey: result.task.key },
        { replace: true },
      );
    } catch (error) {
      push(errorMessage(error));
    }
  };

  const onDescriptionChange = (markdown: string) => {
    draftRef.current = { taskId: task.id, markdown };
    saverRef.current?.onChange(task.id, markdown);
  };

  useEffect(() => {
    return () => saverRef.current?.flush(task.id);
  }, [task.id]);

  const uploadForTask = async (file: File) => {
    const result = await uploadAttachment(file, { taskId: task.id });
    attachments.refresh();
    return result;
  };

  const onPickFiles = async (files: FileList | null) => {
    for (const file of files ?? []) {
      try {
        await uploadAttachment(file, { taskId: task.id });
      } catch (error) {
        push(errorMessage(error));
      }
    }
    attachments.refresh();
  };

  const createSubtask = async (title: string, dodItems?: string[]): Promise<boolean> => {
    if (surfaceMode !== "owner") return false;
    try {
      const result = await rpc.call("createTask", {
        projectId: task.projectId,
        title,
        ...(dodItems ? { dodItems } : {}),
        ...(task.type === "epic"
          ? { epicId: task.id }
          : { parentTaskId: task.id }),
        status: projectRoles.ready,
      });
      if (!result.ok) {
        push(result.error.message);
        return false;
      }
      subtasks.refresh();
      return true;
    } catch (error) {
      push(errorMessage(error));
      return false;
    }
  };

  const mentionItems = useMentionItems();
  const navigate = useBbNavigate();
  const openThread = useOpenThread();

  const draft = draftRef.current;
  const descriptionValue =
    draft && draft.taskId === task.id
      ? draft.markdown
      : saverRef.current.getDraft(task.id) ?? task.description;
  const parentTask = parent.data ?? null;
  const activityStatus = <>
    <ActivityStatus key={task.id} task={task} onStatusChange={(status) => void updateTask({ status })} activity={activity.data?.activity} advisories={activity.data?.advisories} isFetching={activity.isFetching} error={activity.error} />
    <TaskSessions key={task.id} task={task} threads={threads.data ?? []} pullRequests={pullRequests.data?.pullRequests} unavailableThreadIds={pullRequests.data?.unavailableThreadIds ?? []} />
    {!task.archivedAt ? <>
      <QueueBlock key={`queue-${task.id}`} taskId={task.id} projectId={task.projectId} queue={activity.data?.queue} />
      <ScheduleBlock key={`start-${task.id}`} taskId={task.id} projectId={task.projectId} taskKey={task.key} start={activity.data?.scheduledStart} queuedForExecutor={activity.data?.queue?.kind === "executor"} />
    </> : null}
    <PausedBlock key={task.id} pauses={shownPauses(activity.data?.pauses, activity.data?.blockedBy)} details={pauseDetailsFor(pauseDetails, task.id)} names={pauseDetails.data?.names} questions={questions.data} resume={async () => { await rpc.call("resumeTask", { taskId: task.id, actor: "owner" }); await pauseDetails.refresh(); }} extend={async (reason, durationMs) => { await rpc.call("pauseTask", { taskId: task.id, reason, durationMs, actor: "owner" }); await pauseDetails.refresh(); }} onError={push} />
    {!task.archivedAt ? <div className="mb-4">
      <DispatchControl taskId={task.id} projectId={task.projectId} threads={threads.data ?? []} presets={presets.data} onError={push} align="start" className="w-full" />
    </div> : null}
  </>;

  // Mounted once, in the rail beside the content or in the Details section above it.
  const railSections = <>
    <TaskCostSection key={`cost-${task.id}`} taskId={task.id} epic={task.type === "epic"} />
    <ClaimsLine key={`claims-${task.id}`} taskId={task.id} />
    <PullRequestsSection key={task.id} taskId={task.id} projectId={task.projectId} />
    <CommitWatchSection key={`commit-${task.id}`} taskId={task.id} />
  </>;

  return (
    <PrLinksProvider taskId={task.id}>
    <AttachmentLinkPreview.Provider value={previewLink}>
    <div ref={layoutRef} className="@container flex min-h-full flex-col bg-surface-recessed-solid p-3">
      {refusal.view}
      <div data-wide={String(wide === true)} className="group flex flex-1 flex-col items-stretch rounded-lg border border-border bg-card shadow-2xs data-[wide=true]:flex-row">
        <div className="mx-auto w-full min-w-0 max-w-[72rem] flex-1 px-7 pb-16 pt-8 group-data-[wide=true]:px-4 group-data-[wide=true]:@[45rem]:px-7 @3xl:pl-13 @3xl:pr-8 @3xl:pt-11">
          {header(
            <CopyTaskLink key={task.id} taskKey={task.key} onError={push} />,
          )}
          {task.type === "epic" ||
          epic.data ||
          parentTask ||
          subtasks.data?.length ? (
            <div className="mb-4 flex flex-wrap items-center gap-2">
              {task.type === "epic" ? (
                <span className="shrink-0 whitespace-nowrap rounded-full border border-border px-2.5 py-0.5 text-xs font-medium">
                  Epic
                </span>
              ) : null}
              {epic.data ? (
                <button
                  type="button"
                  className="inline-flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs hover:border-input"
                  onClick={() =>
                    navigation.go({ kind: "task", taskKey: epic.data!.key })
                  }
                >
                  <Icon name="Zap" className="size-3 shrink-0" />
                  <span className="truncate">
                    {epic.data.key} · {epic.data.title}
                  </span>
                </button>
              ) : null}
              {parentTask ? (
                <button
                  type="button"
                  className="inline-flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs text-muted-foreground shadow-2xs hover:border-input"
                  onClick={() =>
                    navigation.go({ kind: "task", taskKey: parentTask.key })
                  }
                >
                  {/* Only the title shrinks; the label and the key never wrap. */}
                  <span className="shrink-0">Sub-task of</span>
                  <StatusIcon projectId={parentTask.projectId} status={parentTask.status} className="size-3 shrink-0" />
                  <span className="shrink-0 font-medium text-foreground">
                    {parentTask.key}
                  </span>
                  <span className="min-w-0 truncate">{parentTask.title}</span>
                </button>
              ) : null}
              <SubTaskDonut
                epic={task.type === "epic"}
                subtasks={subtasks.data ?? []}
                onClick={() =>
                  subtasksRef.current?.scrollIntoView({
                    behavior: "smooth",
                    block: "center",
                  })
                }
              />
            </div>
          ) : null}

          <ArchiveTaskControl task={task} onError={push} />
          <EditableTitle
            task={task}
            onSave={(title) => void updateTask({ title })}
          />

          {wide === false ? (
            <>
              {activityStatus}
              <InlineProperties
                task={task}
                project={project}
                projects={projects.data}
                labels={labels.data}
                onUpdate={(update) => void updateTask(update)}
                onMoveToProject={(projectId) => void moveToProject(projectId)}
                onAddQuestion={() => setAddingQuestion(task.id)}
                className="mb-4"
              />
              <DetailsSection project={project} archived={Boolean(task.archivedAt)} onError={(message) => push(message)}>
                {railSections}
              </DetailsSection>
            </>
          ) : null}

          <TasksEditor
            value={descriptionValue}
            onChange={onDescriptionChange}
            deferChange
            variant="doc"
            className="min-h-24"
            placeholder="Add a description… rich text: headings, lists, code, checkboxes, @mentions"
            onUploadImage={uploadForTask}
            mentionItems={mentionItems}
            onOpenThread={(threadId) => openThread(threadId)}
            onOpenUrl={(url) => navigate.openUrl(url)}
            onOpenTask={(taskKey) => navigation.go({ kind: "task", taskKey })}
          />

          <DefinitionOfDone key={`dod-${task.id}`} task={task} session={surfaceMode === "session"} closed={!!project && isClosedStatus(project, task.status)} editable={surfaceMode === "owner" && !!project && !isClosedStatus(project, task.status)} />
          <PlanCard key={`plan-${task.id}`} task={task} iteration={iteration.data?.decision} />

          <ContextPackSection key={`context-${task.id}`} taskId={task.id} />
          <CurrentState key={task.id} task={task} />

          <div className="mb-1 mt-3 flex items-center gap-1">
            <button
              type="button"
              title="Reactions coming soon"
              aria-label="Add reaction"
              disabled
              className="flex size-6.5 items-center justify-center rounded-md text-muted-foreground opacity-50"
            >
              <HugeiconsIcon icon={SmilePlusIcon} className="size-4" />
            </button>
            <button
              type="button"
              title="Attach file"
              aria-label="Attach file"
              className="flex size-6.5 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="Paperclip" className="size-4" />
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                void onPickFiles(event.target.files);
                event.target.value = "";
              }}
            />
          </div>

          <AttachmentsGrid
            attachments={attachments.data ?? []}
            onRemove={async (attachment) => {
              const result = await rpc.call("deleteAttachment", {
                attachmentId: attachment.id,
                removeDescriptionReferences: true,
              });
              if (!result.ok) throw new Error(result.error.message);
              attachments.refresh();
            }}
            onError={(message) => push(message)}
          />

          <DependenciesSection task={task} query={dependencies} onError={push} />

          {task.parentTaskId === null ? (
            <SubTasksSection
              ref={subtasksRef}
              task={task}
              subtasks={subtasks.data ?? []}
              onCreate={createSubtask}
              surfaceMode={surfaceMode}
            />
          ) : null}

          <div className="mt-1" ref={questionsRef}>
            <QuestionsSection
              key={task.id}
              taskId={task.id}
              query={questions}
              iteration={iteration.data}
              iterationError={iteration.error}
              onIterationChanged={iteration.refresh}
              adding={addingQuestion === task.id}
              onAddingChange={(adding) =>
                setAddingQuestion(adding ? task.id : null)
              }
              onError={push}
            />
            <TaskActivity
              key={task.id}
              taskId={task.id}
              pullRequests={pullRequests.data?.pullRequests}
            />
          </div>
        </div>

        {wide === true ? <PropertiesRail
          activityStatus={activityStatus}
          task={task}
          project={project}
          projects={projects.data}
          labels={labels.data}
          onUpdate={(update) => void updateTask(update)}
          onMoveToProject={(projectId) => void moveToProject(projectId)}
          onError={(message) => push(message)}
          onAddQuestion={() => setAddingQuestion(task.id)}
        >
          {railSections}
        </PropertiesRail> : null}
      </div>
      <DetailToasts toasts={toasts} onDismiss={dismiss} />
    </div>
    {linkedImage && <Lightbox attachment={linkedImage} onClose={() => setLinkedImage(null)} />}
    </AttachmentLinkPreview.Provider>
    </PrLinksProvider>
  );
}

export function DetailView({
  taskKey,
  surfaceMode = "readonly",
  onCanonicalKey,
  onBack,
  backLabel = "Back (Esc)",
  headerActions,
}: DetailViewProps) {
  // Before the first load the id is unknown, so every event refetches.
  const [loaded, setLoaded] = useState<{ taskKey: string; id: string } | null>(null);
  const query = useTasksQuery(
    async (rpc) => (await rpc.call("getTaskByKey", { taskKey })).task,
    ["tasks:changed"],
    [taskKey],
    { relevantTaskIds: loaded?.taskKey === taskKey ? [loaded.id] : undefined },
  );
  const loadedId = query.data?.id;
  useEffect(() => {
    setLoaded(loadedId ? { taskKey, id: loadedId } : null);
  }, [taskKey, loadedId]);
  const canonicalKey = query.data?.key;
  useEffect(() => {
    if (canonicalKey) onCanonicalKey?.(canonicalKey);
  }, [canonicalKey, onCanonicalKey]);

  const header = (copyAction?: ReactNode) => (
    <header
      aria-label="Task heading"
      className="mb-4 flex min-w-0 items-center gap-2"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-7 shrink-0 text-muted-foreground hover:text-foreground max-md:pointer-coarse:size-9"
        aria-label={backLabel}
        onClick={onBack}
      >
        <Icon name="ArrowLeft" className="size-4" />
      </Button>
      <span className="min-w-0 truncate text-sm font-medium text-muted-foreground">
        {canonicalKey ?? taskKey}
      </span>
      {copyAction}
      {headerActions ? (
        <div className="ml-auto flex shrink-0">{headerActions}</div>
      ) : null}
    </header>
  );

  if (query.data == null) {
    return (
      <div className="flex min-h-full flex-col p-7">
        {header()}
        {query.data === undefined ? (
          query.error ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-destructive">
              {query.error}
            </div>
          ) : (
            <DetailSkeleton />
          )
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
            <Icon name="FileQuestion" className="size-5" />
            Task {taskKey} was not found.
          </div>
        )}
      </div>
    );
  }
  return <TaskDetail key={query.data.id} task={query.data} header={header} surfaceMode={surfaceMode} />;
}
