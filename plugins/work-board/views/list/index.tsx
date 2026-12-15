import { waitingOrder } from "../../shared/waiting-on-owner";
import { usePrSummaries } from "../../components/pr-summary";
import { usePlanIterationHolds } from "../plan/data.js";
import { useTaskStatuses, useWaitingOnOwner } from "../../shell/task-statuses.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Label, Task } from "../../shared/contract.js";
import { errorMessage } from "../../shared/errors.js";
import { useProjects, useTasksQuery, useTasksRpc } from "../../shell/data.js";
import { useTasksNavigation } from "../../shell/routes.js";
import { NewTaskDialog } from "../manage/new-task-dialog.js";
import { DetailToasts, useDetailToasts } from "../detail/toast.js";
import { EmptyState } from "../../components/empty-state.js";
import { Button } from "@/components/ui/button";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { useLabels, useListTasks, useTaskListMeta } from "./data.js";
import {
  EMPTY_FILTERS,
  hasActiveFilters,
  ListFilterBar,
  type ListFilterState,
} from "./filter-bar.js";
import {
  listPreferenceScope,
  loadListPreference,
  storeListPreference,
  type ListPreference,
} from "./list-preference.js";
import { sortTasks } from "../../shared/sort.js";
import type { TaskSort } from "../../shared/pagination.js";
import { StatusIcon } from "./icons.js";
import {
  listScrollScopeKey,
  useListScrollRestoration,
} from "./scroll-restoration.js";
import {
  groupTasksByStatus,
  labelFilterOptions,
  selectedLabelIds,
} from "./lib.js";
import { editedTasks, matchesFilters } from "./optimistic.js";
import { useListTaskEdits } from "./use-task-edits.js";
import { useDodRefusal } from "../detail/dod-refusal";
import { useStatusTransitions } from "./transition-day.js";
import { TaskRow } from "./row.js";
import { useQuestionCounts } from "../../components/question-count";
import { rowWindows, rowWindowSettled, useRowWindowViewport } from "./row-window.js";

const NO_LABELS: readonly Label[] = [];
const NO_STATUSES: readonly string[] = [];

interface ListViewProps {
  projectId: string | null;
  activeOnly?: boolean;
}

function LoadingRows() {
  return (
    <DelayedLoading>
      <div className="px-3.5 pt-3">
        <Skeleton className="mb-3 h-4 w-28" />
        {Array.from({ length: 7 }, (_, index) => (
          <div
            key={index}
            className="flex h-[34px] items-center gap-2 border-b border-border-hairline"
          >
            <Skeleton className="size-3.5 rounded-full" />
            <Skeleton className="h-3 w-12" />
            <Skeleton className="size-3.5 rounded-full" />
            <Skeleton className="h-3 w-3/5" />
          </div>
        ))}
      </div>
    </DelayedLoading>
  );
}

export function ListView({ projectId, activeOnly = false }: ListViewProps) {
  const waitingOnOwner = useWaitingOnOwner();
  const queues = useTasksQuery(async (client) => (await client.call("queueList", { projectId: projectId! })).queues, ["tasks:changed"], [projectId], { enabled: projectId !== null });
  const { ids: statusIds, label: statusLabel } = useTaskStatuses(projectId);
  const navigation = useTasksNavigation();
  const rpc = useTasksRpc();
  const openTask = useCallback(
    (taskKey: string) => navigation.go({ kind: "task", taskKey }),
    [navigation],
  );
  const projects = useProjects();
  const { toasts, push, dismiss } = useDetailToasts();
  const preferenceScope = listPreferenceScope(projectId, activeOnly);
  const [preference, setPreference] = useState<ListPreference>(() =>
    loadListPreference(preferenceScope),
  );
  useEffect(() => {
    setPreference(loadListPreference(preferenceScope));
  }, [preferenceScope]);
  const filters = preference.filters;
  const sort = preference.sort;
  const setFilters = (next: ListFilterState) => {
    setPreference((current) => {
      const updated: ListPreference = { filters: next, sort: current.sort };
      storeListPreference(preferenceScope, updated);
      return updated;
    });
  };
  const setSort = (next: TaskSort) => {
    setPreference((current) => {
      const updated: ListPreference = { filters: current.filters, sort: next };
      storeListPreference(preferenceScope, updated);
      return updated;
    });
  };
  const [newTaskOpen, setNewTaskOpen] = useState(false);

  const labelProjectIds = useMemo(
    () =>
      projectId !== null
        ? [projectId]
        : (projects.data ?? []).map((project) => project.id),
    [projectId, projects.data],
  );
  const labels = useLabels(labelProjectIds);
  const labelOptions = useMemo(
    () => labelFilterOptions(labels.data ?? []),
    [labels.data],
  );
  const labelIds = useMemo((): readonly string[] | null => {
    if (filters.labelNames.length === 0) return null;
    if (labels.data === undefined) return null;
    return selectedLabelIds(labelOptions, filters.labelNames);
  }, [filters.labelNames, labelOptions, labels.data]);

  // With a day, the Status filter asks where a card moved on that day: the current status is not checked, and a sub-task that moved is its own row.
  const transitions = useStatusTransitions(filters.transitionDay, projectId, filters.statuses);
  const currentStatuses = filters.transitionDay === undefined ? filters.statuses : NO_STATUSES;
  const tasksQuery = useListTasks(projectId, activeOnly, {
    type: filters.type,
    statuses: currentStatuses,
    priorities: filters.priorities,
    labelIds,
    subtasks: filters.unansweredOnly || filters.transitionDay !== undefined,
  });
  const questionCounts = useQuestionCounts(tasksQuery.data ?? []);
  const iterations = usePlanIterationHolds((projects.data ?? []).filter(project => (projectId === null || projectId === project.id) && project.planning !== "off" && project.planFreeze === "on" && project.maxPlanIterations != null).map(project => project.id).sort());
  const prSummaries = usePrSummaries(tasksQuery.data ?? []);
  const refusal = useDodRefusal(() => { void tasksQuery.refresh(); }, push, "owner");
  useEffect(() => { refusal.cancel(); }, [projectId]);
  const edits = useListTaskEdits(tasksQuery.data, (message) => push(message), refusal.refuse, refusal.start);

  const labelsById = useMemo(
    () => new Map((labels.data ?? []).map((label) => [label.id, label])),
    [labels.data],
  );
  const labelsByProject = useMemo(() => {
    const map = new Map<string, Label[]>();
    for (const label of labels.data ?? []) {
      const bucket = map.get(label.projectId);
      if (bucket) bucket.push(label);
      else map.set(label.projectId, [label]);
    }
    return map;
  }, [labels.data]);
  const moveToProject = useCallback(
    (task: Task, targetProjectId: string) => {
      rpc
        .call("moveTaskToProject", {
          taskId: task.id,
          projectId: targetProjectId,
        })
        .then(
          (result) => {
            if (!result.ok) push(result.error.message);
          },
          (error: unknown) => push(errorMessage(error)),
        );
    },
    [rpc, push],
  );
  const projectsById = useMemo(
    () =>
      new Map((projects.data ?? []).map((project) => [project.id, project])),
    [projects.data],
  );

  // With a day, the rows are those the history answers among all the cards: nothing is shown or "loaded" before that answer and the
  // whole task set (it publishes a partial set after each page) are both in, and a failed page is an error, never a short result.
  const dayPending = filters.transitionDay !== undefined && (transitions.ids === undefined || tasksQuery.isLoading || tasksQuery.error !== null);
  const displayTasks = useMemo(() => {
    if (tasksQuery.data === undefined) return undefined;
    if (dayPending) return undefined;
    return editedTasks(tasksQuery.data, edits.entries).filter(
      (task) =>
        (transitions.ids === undefined || transitions.ids.has(task.id)) &&
        (!filters.unansweredOnly ||
          waitingOnOwner(task, questionCounts.data?.get(task.id) ?? 0)) &&
        matchesFilters(
          task,
          currentStatuses,
          filters.priorities,
          labelIds ?? [],
        ),
    );
  }, [
    tasksQuery.data,
    edits.entries,
    currentStatuses,
    dayPending,
    transitions.ids,
    filters.priorities,
    labelIds,
    filters.unansweredOnly,
    questionCounts.data,
  ]);
  const metaScope = JSON.stringify([projectId, activeOnly, filters]);
  const settledMetaRows = useRef<{ scope: string; tasks: readonly Task[] }>({ scope: metaScope, tasks: [] });
  if (displayTasks !== undefined) settledMetaRows.current = { scope: metaScope, tasks: displayTasks };
  const metaRows = displayTasks ?? (settledMetaRows.current.scope === metaScope ? settledMetaRows.current.tasks : []);
  const meta = useTaskListMeta(projectId, metaRows);
  const groups = useMemo(
    () => groupTasksByStatus(filters.unansweredOnly && sort === "manual" ? [...(displayTasks ?? [])].sort((a, b) => waitingOrder(a, b, questionCounts.details)) : sortTasks(displayTasks ?? [], sort), statusIds),
    [displayTasks, sort, statusIds, filters.unansweredOnly, questionCounts.details],
  );

  const showProject = projectId === null;
  const filtered = hasActiveFilters(filters);
  const dayRows = filters.transitionDay === undefined ? null : displayTasks?.length ?? 0;

  const scrollRef = useRef<HTMLDivElement>(null);
  const scopeKey = listScrollScopeKey({ projectId, activeOnly, filters, sort, transitionDate: transitions.date });
  const settledScope = useRef(scopeKey);
  const scopeChanged = settledScope.current !== scopeKey;
  useEffect(() => {
    if (!tasksQuery.isLoading && !dayPending) settledScope.current = scopeKey;
  }, [scopeKey, tasksQuery.isLoading, tasksQuery.data, dayPending]);
  const routeScope = `${projectId ?? "-"}/${activeOnly}`;
  const [settledRouteScope, setSettledRouteScope] = useState(routeScope);
  const routeScopeChanged = settledRouteScope !== routeScope;
  const previousRouteScope = useRef(routeScope);
  useEffect(() => {
    const routeScopeJustChanged = previousRouteScope.current !== routeScope;
    previousRouteScope.current = routeScope;
    if (!routeScopeJustChanged && !tasksQuery.isLoading) {
      setSettledRouteScope(routeScope);
    }
  }, [routeScope, tasksQuery.isLoading, tasksQuery.data]);
  // Measured before restoring the scroll offset: the cold fallback DOM is too short to hold a deep offset.
  const viewport = useRowWindowViewport(scrollRef, groups);
  useListScrollRestoration(scrollRef, scopeKey, {
    contentReady: tasksQuery.data !== undefined && tasksQuery.data.length > 0 && !dayPending && (dayRows === null || dayRows > 0),
    loading: tasksQuery.isLoading || scopeChanged || dayPending,
    measured: rowWindowSettled(
      groups.reduce((sum, group) => sum + group.tasks.length, 0),
      viewport.rowHeight,
    ),
    revision: dayRows ?? tasksQuery.data?.length ?? 0,
  });
  const ranges = rowWindows({
    counts: groups.map((group) => group.tasks.length),
    headerHeight: viewport.headerHeight,
    rowHeight: viewport.rowHeight,
    scrollTop: viewport.scrollTop,
    viewportHeight: viewport.height,
  });

  let body: React.ReactNode;
  if (filters.transitionDay !== undefined && tasksQuery.error !== null) {
    body = (
      <EmptyState
        icon="AlertCircle"
        title="Couldn't load tasks"
        description={tasksQuery.error}
        action={<Button variant="outline" size="sm" onClick={() => void tasksQuery.refresh()}>Retry</Button>}
      />
    );
  } else if (transitions.error !== null) {
    body = (
      <EmptyState
        icon="AlertCircle"
        title="Couldn't load status changes"
        description={transitions.error}
        action={<Button variant="outline" size="sm" onClick={() => void transitions.refresh()}>Retry</Button>}
      />
    );
  } else if (
    routeScopeChanged ||
    tasksQuery.data === undefined ||
    displayTasks === undefined
  ) {
    body =
      !routeScopeChanged && tasksQuery.error !== null ? (
        <EmptyState
          icon="AlertCircle"
          title="Couldn't load tasks"
          description={tasksQuery.error}
        />
      ) : (
        <LoadingRows />
      );
  } else if (displayTasks.length === 0) {
    if (filtered) {
      body = (
        <EmptyState
          icon="Search"
          title="No tasks match these filters"
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => setFilters(EMPTY_FILTERS)}
            >
              Clear filters
            </Button>
          }
        />
      );
    } else if (activeOnly) {
      body = (
        <EmptyState
          icon="Zap"
          title="No agents working right now"
          description="Dispatch a task to an agent preset and it will show up here while it runs."
        />
      );
    } else {
      body = (
        <EmptyState
          icon="ListTodo"
          title="No tasks yet"
          description="Create the first task to start tracking work."
          action={
            <Button size="sm" onClick={() => setNewTaskOpen(true)}>
              <Icon name="Plus" className="size-3.5" />
              New task
            </Button>
          }
        />
      );
    }
  } else {
    const keyChars = Math.max(0, ...groups.flatMap((group) => group.tasks.map((task) => task.key.length)));
    body = groups.map((group, groupIndex) => {
      const [start, end] = ranges[groupIndex] ?? [0, group.tasks.length];
      const hiddenAbove = start * viewport.rowHeight;
      const hiddenBelow = (group.tasks.length - end) * viewport.rowHeight;
      return (
        <section key={group.status}>
          <div
            data-status-group-header={group.status}
            className="sticky top-0 z-20 isolate flex items-center gap-2 border-b border-border-hairline bg-background px-3.5 pb-1.5 pt-2.5 text-sm font-semibold"
          >
            <StatusIcon projectId={projectId} status={group.status} />
            {statusLabel(group.status)}
            <span className="text-xs font-normal tabular-nums text-subtle-foreground">
              {group.tasks.length}
            </span>
          </div>
          {hiddenAbove > 0 ? (
            <div aria-hidden style={{ height: hiddenAbove }} />
          ) : null}
          {group.tasks.slice(start, end).map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              meta={meta.data?.get(task.id)}
              queueTotal={queues.data?.find((q) => q.threadId === meta.data?.get(task.id)?.queue?.threadId)?.entries.length}
              prSummary={prSummaries.data?.get(task.id)}
              questionKinds={questionCounts.details?.get(task.id)}
              planIterationHold={iterations.data?.get(task.id)}
              unansweredQuestions={questionCounts.data?.get(task.id)}
              project={projectsById.get(task.projectId)}
              showProject={showProject}
              labelsById={labelsById}
              projectLabels={labelsByProject.get(task.projectId) ?? NO_LABELS}
              projects={projects.data ?? []}
              onMoveToProject={moveToProject}
              onEdit={edits.edit}
              onOpen={openTask}
              pending={edits.pending.has(task.id)}
              keyChars={keyChars}
            />
          ))}
          {hiddenBelow > 0 ? (
            <div aria-hidden style={{ height: hiddenBelow }} />
          ) : null}
        </section>
      );
    });
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {refusal.view}
      <ListFilterBar
        projectId={projectId}
        filters={filters}
        onChange={setFilters}
        sort={sort}
        onSortChange={setSort}
        labelOptions={labelOptions}
        taskCount={displayTasks?.length}
      />
      {filters.unansweredOnly && questionCounts.error ? (
        <p role="alert" className="px-4 py-2 text-sm text-destructive">
          Couldn't load question counts.{" "}
          <Button size="sm" variant="ghost" onClick={questionCounts.refresh}>
            Retry questions
          </Button>
        </p>
      ) : null}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto @container"
      >
        {body}
      </div>
      <NewTaskDialog
        open={newTaskOpen}
        onOpenChange={setNewTaskOpen}
        projectId={projectId}
      />
      <DetailToasts toasts={toasts} onDismiss={dismiss} />
    </div>
  );
}
