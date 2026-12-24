import { TaskStatusesProvider, useTaskStatuses } from "../../shell/task-statuses.js";
import { statusLabel } from "../../shared/statuses.js";
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PluginMessageDirectiveProps } from "@get-bb/plugin-sdk";
import {
  useBbNavigate,
  experimental_useAppPanel,
  useRealtime,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { publicRpcContract } from "../../shared/public.js";
import { DialogScope } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import type { Task } from "../../shared/contract.js";
import { useProjects, useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { TasksRefreshProvider } from "../../shell/refresh.js";
import {
  PANEL_PATH,
  TasksNavigationContext,
  tasksRouteToSubPath,
  type TasksNavigation,
  type TasksRoute,
} from "../../shell/routes.js";
import { QueuePanel } from "../../components/queue-panel.js";
import { LockChips } from "../../components/lock-chips.js";
import { QueueMenu } from "../../components/queue-menu.js";
import { ActiveLimitMenu } from "../../components/active-limit.js";
import { ManagerQuickSet } from "../../components/manager-quick-set.js";
import { BoardView } from "../board/index.js";
import { OpenInTasksButton } from "../../components/open-in-tasks-button.js";
import { DetailView } from "../detail/index.js";
import { PlanView } from "../plan/plan-view.js";
import { HostedPlanScope, retainPlanEditRequest, invalidateHostedPlanIntent, releaseHostedPlanScope } from "../plan/open.js";
import { PRIORITY_LABELS } from "../list/lib.js";
import { StatusIcon } from "../list/icons.js";
import { openTaskTab } from "./task-tab.js";

export const TASK_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,9}-\d+$/;

type TaskTabTarget = { taskKey: string };

// The panel also renders for changes that are not the board's, such as the highlight of another project's card.
const HostedBoard = memo(BoardView);

const PANEL_ROUTE_KEY = (threadId: string) => `work-board:thread-panel-route:${threadId}`;

/** The route last shown by a hosted board in this app session. */
function loadPanelRoute(threadId: string): TasksRoute | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(PANEL_ROUTE_KEY(threadId)) ?? "null");
    if (!isRecord(value)) return null;
    if (value.kind === "all") return { kind: "all" };
    if ((value.kind === "task" || value.kind === "plan") && typeof value.taskKey === "string" && TASK_KEY_PATTERN.test(value.taskKey))
      return { kind: value.kind, taskKey: value.taskKey };
    if (value.kind === "project" && typeof value.projectId === "string")
      return { kind: "project", projectId: value.projectId, view: (typeof value.view === "string" ? value.view : null) as Extract<TasksRoute, { kind: "project" }>["view"] };
  } catch {}
  return null;
}

function savePanelRoute(threadId: string, route: TasksRoute) {
  try {
    sessionStorage.setItem(PANEL_ROUTE_KEY(threadId), JSON.stringify(route));
  } catch {}
}
type TaskEmbedState =
  | { kind: "loading" }
  | { kind: "found"; task: Task }
  | { kind: "not_found" }
  | { kind: "error" };

function useTaskEmbed(taskKey: string): {
  state: TaskEmbedState;
  retry: () => void;
} {
  const rpc = useTasksRpc();
  const [state, setState] = useState<TaskEmbedState>({ kind: "loading" });
  const seqRef = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const refresh = useCallback(() => {
    if (taskKey === "") return;
    const seq = ++seqRef.current;
    rpc.call("getTaskByKey", { taskKey }).then(
      ({ task }) => {
        if (seq !== seqRef.current) return;
        setState(task ? { kind: "found", task } : { kind: "not_found" });
      },
      () => {
        if (seq !== seqRef.current) return;
        setState({ kind: "error" });
      },
    );
  }, [rpc, taskKey]);

  useEffect(() => {
    setState({ kind: "loading" });
    refresh();
  }, [refresh]);

  const onEvent = useCallback(
    (matches: (task: Task) => boolean) => {
      const current = stateRef.current;
      if (current.kind !== "found" || matches(current.task)) refresh();
    },
    [refresh],
  );
  useRealtime("tasks:changed", (payload) => {
    const taskId = isRecord(payload) ? payload.taskId : undefined;
    onEvent((task) => typeof taskId !== "string" || taskId === task.id);
  });
  useRealtime("projects:changed", (payload) => {
    const projectId = isRecord(payload) ? payload.projectId : undefined;
    onEvent(
      (task) => typeof projectId !== "string" || projectId === task.projectId,
    );
  });

  return { state, retry: refresh };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function taskDetailSubPath(taskKey: string): string {
  return tasksRouteToSubPath({ kind: "task", taskKey });
}

function CardShell({
  dashed = false,
  children,
}: {
  dashed?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      className={
        dashed
          ? "my-1 inline-flex h-7 max-w-full items-center gap-1 rounded-md border border-dashed border-border bg-surface-recessed-solid px-1 align-middle"
          : "my-1 inline-flex h-7 max-w-full items-center gap-1 rounded-md border border-border bg-card px-1 align-middle transition-colors hover:bg-state-hover"
      }
    >
      {children}
    </div>
  );
}

function embedAriaLabel(task: Task, label = statusLabel(task.status)): string {
  const parts = [
    `${task.key} — ${task.title}`,
    label.toLowerCase(),
  ];
  if (task.priority !== "none") {
    parts.push(`${PRIORITY_LABELS[task.priority].toLowerCase()} priority`);
  }
  return `${parts.join(", ")} — open task tab`;
}

function TaskDirectiveCardContent({ attributes }: PluginMessageDirectiveProps) {
  const { label: taskStatusLabel } = useTaskStatuses();
  const panel = experimental_useAppPanel();
  const navigate = useBbNavigate();
  const taskKey = attributes.key?.trim() ?? "";
  const fallbackTitle = attributes.title?.trim() || null;
  const validKey = TASK_KEY_PATTERN.test(taskKey);
  const { state, retry } = useTaskEmbed(validKey ? taskKey : "");

  if (!validKey) {
    return (
      <div className="my-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
        Invalid task link. Expected a task key like TSK-4.
      </div>
    );
  }

  if (state.kind === "loading") {
    return (
      <CardShell>
        <div
          role="status"
          aria-label={`Loading task ${taskKey}`}
          className="flex min-w-0 flex-1 items-center gap-2 px-1"
        >
          <Skeleton className="size-3.5 shrink-0 rounded-full" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {taskKey}
          </span>
          {fallbackTitle ? (
            <span className="min-w-0 flex-1 truncate text-sm font-medium text-muted-foreground">
              {fallbackTitle}
            </span>
          ) : (
            <Skeleton className="h-3.5 w-1/2" />
          )}
        </div>
      </CardShell>
    );
  }

  if (state.kind === "not_found") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <StatusIcon status="backlog" />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {taskKey}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            {fallbackTitle
              ? `${fallbackTitle} · not found`
              : "Task not found — deleted, or its key changed"}
          </span>
        </div>
        <OpenInTasksButton label="Open Work Board" />
      </CardShell>
    );
  }

  if (state.kind === "error") {
    return (
      <CardShell dashed>
        <div className="flex min-w-0 flex-1 items-center gap-2 px-1">
          <Icon
            name="AlertCircle"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            {taskKey}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
            Couldn't load this task
          </span>
        </div>
        <Button variant="ghost" size="sm" className="shrink-0" onClick={retry}>
          Retry
        </Button>
      </CardShell>
    );
  }

  const { task } = state;
  const openInWorkBoard = () => {
    if (!openTaskTab(panel, task.key)) navigate.toPluginPanel(PANEL_PATH, { subPath: taskDetailSubPath(task.key) });
  };

  return (
    <CardShell>
      <button
        type="button"
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm px-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        title={`${task.key} · ${task.title}`}
        aria-label={embedAriaLabel(task, taskStatusLabel(task.status, task.projectId))}
        onClick={openInWorkBoard}
      >
        <span aria-hidden>
          <StatusIcon projectId={task.projectId} status={task.status} />
        </span>
        <span
          aria-hidden
          className="shrink-0 font-mono text-xs text-muted-foreground"
        >
          {task.key}
        </span>
        <span
          aria-hidden
          className="min-w-0 max-w-64 flex-1 truncate text-xs font-medium"
        >
          {task.title}
        </span>
      </button>
      <Button variant="ghost" size="sm" aria-label={`Open ${task.key} task tab`} onClick={openInWorkBoard}>Open task</Button>
    </CardShell>
  );
}

/** A one-shot request to show a task, or its plan where the Plan tab cannot open (a host in another plugin's panel). */
export type OpenTaskRequest = { target: TaskTabTarget; view?: "plan"; sequence: number; clear: () => void } | null;
const requestedRoute = (request: NonNullable<OpenTaskRequest>): TasksRoute =>
  ({ kind: request.view === "plan" ? "plan" : "task", taskKey: request.target.taskKey });

function ThreadBoardContent({ threadId, target = null }: { threadId: string; target?: OpenTaskRequest }) {
  const sdk = useSdk();
  const hostedScope = useContext(HostedPlanScope);
  const navigate = useBbNavigate();
  const publicRpc = useRpc<typeof publicRpcContract>();
  const readOwnKeys = async () => new Set((await publicRpc.call("threadTasks", { threadId }).catch(() => ({ tasks: [] }))).tasks.map((task) => task.key));
  // The thread's cards can be in any project, so every task event re-reads them. An unchanged set is kept as it is, so the board under it does not render.
  const ownKeys = useTasksQuery(readOwnKeys, ["tasks:changed", "threads:changed"], [threadId], {
    applySignals: async (_rpc, current) => {
      const next = await readOwnKeys();
      return next.size === current.size && [...next].every((key) => current.has(key)) ? current : next;
    },
  });
  const [route, setRoute] = useState<TasksRoute>(() =>
    target ? requestedRoute(target) : (loadPanelRoute(threadId) ?? { kind: "all" }),
  );
  // A target is a one-shot "open this task" request: bb keeps it for the whole session until cleared,
  // so consume it, or every remount of the panel would reopen that task.
  // Invalidate before any Plan body passive effect can start editing for a superseded request.
  useLayoutEffect(() => {
    if (target && hostedScope) invalidateHostedPlanIntent(hostedScope);
  }, [target?.sequence, hostedScope]);
  useEffect(() => {
    if (!target) return;
    setRoute(requestedRoute(target));
    target.clear();
  }, [target?.sequence]);
  useEffect(() => {
    savePanelRoute(threadId, route);
    if (hostedScope) retainPlanEditRequest(hostedScope, route.kind === "plan" ? route.taskKey : null);
  }, [threadId, route, hostedScope]);
  const projects = useProjects();
  const threadProject = useTasksQuery(
    async () => (await sdk.threads.get({ threadId })).projectId,
    [],
    [threadId],
  );
  const project = projects.data?.find((candidate) =>
    route.kind === "project"
      ? candidate.id === route.projectId
      : threadProject.data != null && candidate.linkedBbProjectId === threadProject.data,
  );
  // The board gets only its own project's keys, as the same set while they stay the same.
  const projectKeys = [...(ownKeys.data ?? [])].filter((key) => key.startsWith(`${project?.prefix}-`)).sort().join();
  const highlightKeys = useMemo(() => new Set(projectKeys.split(",")), [projectKeys]);
  // One navigation for the panel's life, whatever bb's navigate does between renders: a new one would render the board.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const navigation = useMemo<TasksNavigation>(() => ({
    go: (next, options) => {
      // Hosted task and plan routes stay inside their host.
      if (next.kind === "task" || next.kind === "project" || next.kind === "plan") setRoute(next);
      else navigateRef.current.toPluginPanel(PANEL_PATH, {
        subPath: tasksRouteToSubPath(next),
        ...(options?.replace ? { replace: true } : {}),
      });
    },
  }), []);
  const taskKey = route.kind === "task" ? route.taskKey : null;
  const boardRoute: TasksRoute | null = project
    ? { kind: "project", projectId: project.id, view: "board" }
    : null;

  let content;
  if (route.kind === "plan") {
    const planKey = route.taskKey;
    content = (
      <div className="flex min-h-0 flex-1 flex-col">
        <header className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
          <Button variant="ghost" size="sm" className="h-7 gap-1 px-2" onClick={() => setRoute({ kind: "task", taskKey: planKey })}>
            <Icon name="ArrowLeft" className="size-3.5" />Back to {planKey}
          </Button>
        </header>
        <div className="min-h-0 flex-1"><PlanView key={planKey} taskKey={planKey} surface="panel" /></div>
      </div>
    );
  } else if (taskKey !== null) {
    content = (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DetailView
          surfaceMode="owner"
          taskKey={taskKey}
          onBack={() => setRoute({ kind: "all" })}
          backLabel="Back to project board"
          headerActions={
            <OpenInTasksButton
              label={`Open ${taskKey} in Tasks`}
              subPath={taskDetailSubPath(taskKey)}
            />
          }
        />
      </div>
    );
  } else if (projects.error || threadProject.error) {
    content = (
      <div className="space-y-3 p-4 text-sm">
        <p role="alert">{projects.error ?? threadProject.error}</p>
        <Button variant="outline" onClick={() => { projects.refresh(); threadProject.refresh(); }}>Retry</Button>
      </div>
    );
  } else if (projects.data === undefined || threadProject.data === undefined) {
    content = <p role="status" className="p-4 text-sm text-muted-foreground">Loading project board…</p>;
  } else if (project) {
    content = <div className="min-h-0 flex-1"><HostedBoard key={project.id} projectId={project.id} highlightKeys={highlightKeys} /></div>;
  } else {
    content = (
      <div className="space-y-3 p-4 text-sm text-muted-foreground">
        <p>No Tasks project is linked to this thread's bb project.</p>
        <Button variant="outline" onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "manage" })}>Manage projects</Button>
      </div>
    );
  }

  return (
    <TasksNavigationContext.Provider value={navigation}>
      <section
        aria-label="Thread tasks"
        className="flex h-full min-h-0 flex-col"
      >
        {taskKey === null && route.kind !== "plan" ? (
          <header className="@container flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-1">
            <div className="min-w-0 truncate text-sm font-medium">
              {project?.name ?? "Project board"}
            </div>
            {project ? <><ManagerQuickSet projectId={project.id} className="ml-6 mr-4" /><QueueMenu projectId={project.id} /><ActiveLimitMenu key={project.id} projectId={project.id} labelClassName="sr-only" /></> : null}
            <span aria-hidden className="ml-auto" />
            {project ? <LockChips projectId={project.id} /> : null}
            <OpenInTasksButton
              label="Open board in Tasks"
              subPath={boardRoute ? tasksRouteToSubPath(boardRoute) : undefined}
            />
          </header>
        ) : null}
        {taskKey === null && route.kind !== "plan" ? <QueuePanel threadId={threadId} /> : null}
        {content}
      </section>
    </TasksNavigationContext.Provider>
  );
}

/** A thread's board and task detail inside a host node in another plugin. */
export function ThreadBoard({ threadId, target = null }: { threadId: string; target?: OpenTaskRequest }) {
  const scope = useId();
  useEffect(() => () => releaseHostedPlanScope(scope), [scope]);
  return (
    <HostedPlanScope.Provider value={scope}><DialogScope className="relative h-full min-h-0">
      <TasksRefreshProvider>
        <TaskStatusesProvider><ThreadBoardContent key={threadId} threadId={threadId} target={target} /></TaskStatusesProvider>
      </TasksRefreshProvider>
    </DialogScope></HostedPlanScope.Provider>
  );
}

export function TaskDirectiveCard(props: PluginMessageDirectiveProps) {
  const content = <TaskDirectiveCardContent {...props} />;
  return <TasksRefreshProvider>{TASK_KEY_PATTERN.test(props.attributes.key?.trim() ?? "") ? <TaskStatusesProvider>{content}</TaskStatusesProvider> : content}</TasksRefreshProvider>;
}
