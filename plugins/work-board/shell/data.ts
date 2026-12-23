import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { z } from "zod";
import {
  tasksRpcContract,
  type TasksRpcContract,
} from "../shared/contract.js";
import type { Task, TaskPriority, TaskStatus } from "../shared/contract.js";
import { errorMessage } from "../shared/errors.js";
import { TASKS_PAGE_MAX_LIMIT, type TaskSort } from "../shared/pagination.js";
import type { MentionItem } from "../editor/extensions.js";
import {
  claimQuerySnapshotRevision,
  readQuerySnapshot,
  writeQuerySnapshot,
} from "./query-snapshot.js";
import { forgetTaskReads, getSharedTask, invalidateTaskDatasets } from "./task-dataset";
import { onRefreshRequested, useTasksRefresh } from "./refresh.js";
import {
  createTaskSignalScheduler,
  type InvalidationChannel,
  type TaskSignal,
} from "./signal-scheduler.js";

const readFlights = new Map<string, Promise<unknown>>();
// A read still in flight from before a reconnect or manual refresh may carry stale rows: no later query may join it.
onRefreshRequested(() => readFlights.clear());
// Shared reads are only safe while nothing changed: any event or mutation starts a fresh generation.
function forgetReads() {
  readFlights.clear();
  forgetTaskReads();
}
const SETTLED_QUEUE_SHARE_MS = 1_000;
let rpcUsers = 0;
const readMethods = new Set<string>([
  "listTaskDependencies", "listSequences", "listTaskClaims", "listFolders",
  "getBoardPreferences", "listProjects", "listQuestions", "questionCounts",
  "listTemplates", "getTask", "getTaskByKey", "resolveTaskKeys", "listTasks", "listLabels",
  "listComments", "commentsRevision", "listCommentThreads", "listAttachments", "listTaskThreads", "listTaskCardMeta",
  "listTaskPullRequests", "listStatusTransitions", "listPresets", "listMachines", "searchThreads",
  "listBbProjects", "getContextPack", "listContextPacks", "getTaskPlan", "listTaskPlanVersions", "listPlanNotes", "getNavigationBadgeCriteria", "navigationBadge",
  "sidebarOpenTaskCount", "sidebarSummary", "prSummaries", "dodShow",
  // Also pure reads: left out, they ran as writes, which cleared every shared read twice and split the reads of one open.
  "queueList", "projectQueueList", "listLocks", "listPauses", "listPrLinks", "getScheduledStart", "getTaskCostSpans", "getCommitWatch",
]);

// Pure reads of the settings views: never shared between callers (a refresh after an event must not join a read that started
// before it) and never clearing the shared read caches.
const freshReads = new Set<string>(["getAttentionSettings", "config.get", "listReportTypes"]);

export function useTasksRpc() {
  const rpc = useRpc<TasksRpcContract>();
  useEffect(() => {
    rpcUsers++;
    return () => {
      if (--rpcUsers === 0) readFlights.clear();
    };
  }, []);
  return useMemo(() => {
    const flights = readFlights;
    return {
      ...rpc,
      // The raw client, for reads that must not join another in-flight request with the same arguments.
      callUncached: rpc.call,
      call: ((method: keyof TasksRpcContract, ...args: unknown[]) => {
        if (freshReads.has(method)) return (rpc.call as (...args: unknown[]) => Promise<unknown>)(method, ...args);
        if (!readMethods.has(method)) {
          forgetReads();
          const write = (rpc.call as (...args: unknown[]) => Promise<unknown>)(method, ...args);
          void write.finally(forgetReads).catch(() => undefined);
          return write;
        }
        const key = JSON.stringify([method, args], (_key, value: unknown) =>
          value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
            : value);
        const existing = flights.get(key);
        if (existing) return existing;
        const read = (rpc.call as (...args: unknown[]) => Promise<unknown>)(method, ...args);
        flights.set(key, read);
        const drop = () => { if (flights.get(key) === read) flights.delete(key); };
        // The board, then its header menu, read the same queue a beat apart on open: a settled queue read is still handed on for a moment.
        // An event or a write clears it at once (`forgetReads`), and a failed read is not kept.
        if (method === "queueList" || method === "projectQueueList") read.then(() => { setTimeout(drop, SETTLED_QUEUE_SHARE_MS); }, drop);
        else void read.finally(drop).catch(() => undefined);
        return read;
      }) as typeof rpc.call,
    };
  }, [rpc]);
}

type UseTasksRpc = ReturnType<typeof useTasksRpc>;
export type TasksRpc = Omit<UseTasksRpc, "callUncached"> & Partial<Pick<UseTasksRpc, "callUncached">>;

interface TaskListQuery {
  archive?: "active" | "archived" | "all";
  projectId?: string;
  statuses?: TaskStatus[];
  excludeStatuses?: TaskStatus[];
  priorities?: TaskPriority[];
  labelIds?: string[];
  activeOnly?: boolean;
  parentTaskId?: string | null;
  type?: Task["type"];
  epicId?: string | null;
  search?: string;
  sort?: TaskSort;
  omitBodies?: boolean;
}

export async function listAllTasks(
  rpc: TasksRpc,
  input: TaskListQuery = {},
): Promise<Task[]> {
  const tasks: Task[] = [];
  let cursor: string | undefined;
  do {
    const page = await rpc.call("listTasks", {
      ...input,
      limit: TASKS_PAGE_MAX_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    tasks.push(...page.tasks);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return tasks;
}

/** Open cards first, then the closed ones (`closedStatuses`: the closed status ids of the projects read); the union is complete either way. */
export async function listTasksOpenFirst(
  rpc: TasksRpc,
  input: Omit<TaskListQuery, "statuses">,
  publish: (open: Task[]) => void,
  closedStatuses: readonly TaskStatus[],
): Promise<Task[]> {
  const openRequest = listAllTasks(rpc, {
    ...input,
    excludeStatuses: [...closedStatuses],
  }).then((open) => {
    publish(open);
    return open;
  });
  const closedRequest = listAllTasks(rpc, {
    ...input,
    statuses: [...closedStatuses],
  });
  const [open, closed] = await Promise.all([openRequest, closedRequest]);
  const byId = new Map<string, Task>();
  for (const task of open) byId.set(task.id, task);
  for (const task of closed) byId.set(task.id, task);
  return [...byId.values()];
}

export async function patchTasks(
  rpc: TasksRpc,
  current: readonly Task[],
  taskIds: readonly string[],
  belongs: (task: Task) => boolean,
  keepBodies = false,
): Promise<Task[] | null> {
  if (taskIds.length === 0) return [...current];
  if (taskIds.length > 25) return null;
  const fetched = await Promise.all(
    taskIds.map(async (taskId) => {
      const task = await getSharedTask(rpc, taskId);
      // Dataset rows are list rows: keep them light so snapshots do not regrow with edited bodies.
      return [taskId, task && !keepBodies ? { ...task, description: "", progressNote: null } : task] as const;
    }),
  );
  const updates = new Map(fetched);
  const next: Task[] = [];
  for (const task of current) {
    if (!updates.has(task.id)) {
      next.push(task);
      continue;
    }
    const updated = updates.get(task.id) ?? null;
    updates.delete(task.id);
    if (updated !== null && belongs(updated)) next.push(updated);
  }
  for (const task of updates.values()) {
    if (task !== null && belongs(task)) next.push(task);
  }
  return next;
}

interface TasksQuery<T> {
  data: T | undefined;
  error: string | null;
  isLoading: boolean;
  isFetching: boolean;
  /** Resolves once this read settles; a read started earlier can no longer replace its result. */
  refresh: () => Promise<void>;
  patch: (update: (rpc: TasksRpc, current: T) => Promise<T>) => Promise<void>;
  invalidateTasks: (taskIds: readonly string[]) => void;
}

interface TasksQuerySnapshot<T> {
  name: string;
  schema: z.ZodType<T>;
}

type ApplySignals<T> = (
  rpc: TasksRpc,
  current: T,
  signals: readonly TaskSignal[],
) => Promise<T | null>;

export type QueryPublish<T> = (partial: T) => void;

export function useTasksQuery<T>(
  fetcher: (rpc: TasksRpc, publish: QueryPublish<T>) => Promise<T>,
  channels: readonly InvalidationChannel[],
  deps: readonly unknown[] = [],
  options: {
    enabled?: boolean;
    dataScope?: string;
    snapshot?: TasksQuerySnapshot<T>;
    applySignals?: ApplySignals<T>;
    emptyForSignals?: () => T;
    relevantTaskIds?: readonly string[];
    /** The one project whose cards the query reads: a `tasks:changed` of another project leaves it alone. */
    projectId?: string;
    signalDelayMs?: (channel: InvalidationChannel) => number;
  } = {},
): TasksQuery<T> {
  const rpc = useTasksRpc();
  const { generation, beginGenerationWork, endGenerationWork } =
    useTasksRefresh();
  const enabled = options.enabled !== false;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const snapshotRef = useRef(options.snapshot);
  snapshotRef.current = options.snapshot;
  const emptyForSignalsRef = useRef(options.emptyForSignals);
  emptyForSignalsRef.current = options.emptyForSignals;
  const applySignalsRef = useRef(options.applySignals);
  applySignalsRef.current = options.applySignals;
  const [state, setState] = useState<{
    data: T | undefined;
    error: string | null;
    isLoading: boolean;
    isFetching: boolean;
  }>(() => ({
    data:
      options.snapshot === undefined
        ? undefined
        : readQuerySnapshot(options.snapshot.name, options.snapshot.schema),
    error: null,
    isLoading: true,
    isFetching: true,
  }));
  const seqRef = useRef(0);
  const dataRef = useRef(state.data);
  const mountedRef = useRef(true);
  const refreshRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const signalStateRef = useRef<{
    channels: readonly InvalidationChannel[];
    relevantTaskIds: readonly string[] | undefined;
    projectId: string | undefined;
    signalDelayMs?: (channel: InvalidationChannel) => number;
    refresh: () => Promise<void>;
    preparePatch: (signals: TaskSignal[]) => (() => Promise<void>) | null;
  }>({
    channels,
    relevantTaskIds: options.relevantTaskIds,
    projectId: options.projectId,
    refresh: () => Promise.resolve(),
    preparePatch: () => null,
  });
  const [scheduler] = useState(() =>
    createTaskSignalScheduler({
      channels: () => signalStateRef.current.channels,
      relevantTaskIds: () => signalStateRef.current.relevantTaskIds,
      projectId: () => signalStateRef.current.projectId,
      signalDelayMs: (channel) => signalStateRef.current.signalDelayMs?.(channel) ?? 50,
      isHidden: () => document.visibilityState === "hidden",
      setTimer: (callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      },
      refetch: () => {
        void signalStateRef.current.refresh();
      },
      refetchAfterFetch: () => {
        if (mountedRef.current) void refreshRef.current();
      },
      preparePatch: (signals) => signalStateRef.current.preparePatch(signals),
    }),
  );
  const previousGenerationRef = useRef(generation);
  const depsKey = JSON.stringify(deps);
  const dataScopeKey = options.dataScope ?? depsKey;
  const dataDepsKeyRef = useRef(dataScopeKey);
  const refresh = useCallback(() => {
    if (!enabledRef.current) return Promise.resolve();
    const seq = ++seqRef.current;
    setState((current) => ({ ...current, isFetching: true }));
    const snapshot = snapshotRef.current;
    const snapshotRevision =
      snapshot === undefined ? 0 : claimQuerySnapshotRevision(snapshot.name);
    const publish: QueryPublish<T> = (data) => {
      if (seq !== seqRef.current) return;
      dataDepsKeyRef.current = dataScopeKey;
      dataRef.current = data;
      setState({ data, error: null, isLoading: true, isFetching: true });
    };
    return scheduler.trackFetch(() =>
      fetcherRef.current(rpc, publish).then(
        (data) => {
          if (seq !== seqRef.current) return;
          if (snapshot !== undefined) {
            writeQuerySnapshot(snapshot.name, data, snapshotRevision);
          }
          if (seq !== seqRef.current) return;
          dataDepsKeyRef.current = dataScopeKey;
          dataRef.current = data;
          setState({ data, error: null, isLoading: false, isFetching: false });
        },
        (error: unknown) => {
          if (seq !== seqRef.current) return;
          const keepsData = dataDepsKeyRef.current === dataScopeKey;
          if (!keepsData) {
            dataRef.current = undefined;
            dataDepsKeyRef.current = dataScopeKey;
          }
          setState((current) => ({
            data: keepsData ? current.data : undefined,
            error: errorMessage(error),
            isLoading: false,
            isFetching: false,
          }));
        },
      ),
    );
  }, [rpc, depsKey, dataScopeKey, scheduler]);
  const patch = useCallback(async (update: (rpc: TasksRpc, current: T) => Promise<T>) => {
    const current = dataRef.current;
    if (!enabledRef.current || current === undefined) return;
    const seq = seqRef.current;
    const next = await update(rpc, current);
    if (seq !== seqRef.current || next === current) return;
    dataRef.current = next;
    const snapshot = snapshotRef.current;
    if (snapshot) writeQuerySnapshot(snapshot.name, next, claimQuerySnapshotRevision(snapshot.name));
    setState((previous) => ({ ...previous, data: next }));
  }, [rpc]);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);
  useEffect(() => {
    if (!enabled) { seqRef.current++; return; }
    const generationBumped = previousGenerationRef.current !== generation;
    previousGenerationRef.current = generation;
    setState((current) => ({ ...current, isLoading: true }));
    if (generationBumped) beginGenerationWork();
    let settled = false;
    const finish = () => {
      if (!generationBumped || settled) return;
      settled = true;
      endGenerationWork();
    };
    void refresh().finally(finish);
    return () => {
      finish();
    };
  }, [refresh, generation, enabled, beginGenerationWork, endGenerationWork]);
  const preparePatch = (signals: TaskSignal[]) => {
    if (!enabledRef.current) return null;
    const apply = applySignalsRef.current;
    if (apply === undefined) return null;
    const seq = seqRef.current;
    return async () => {
      const current = dataRef.current ?? emptyForSignalsRef.current?.();
      if (seq !== seqRef.current || current === undefined) return;
      let next: T | null;
      try {
        next = await apply(rpc, current, signals);
      } catch {
        next = null;
      }
      if (seq !== seqRef.current) return;
      if (next === null) {
        void refresh();
        return;
      }
      if (next === current) return;
      dataRef.current = next;
      const snapshot = snapshotRef.current;
      if (snapshot) writeQuerySnapshot(snapshot.name, next, claimQuerySnapshotRevision(snapshot.name));
      setState((previous) => ({ ...previous, data: next }));
    };
  };
  signalStateRef.current = {
    channels,
    relevantTaskIds: options.relevantTaskIds,
    projectId: options.projectId,
    signalDelayMs: options.signalDelayMs,
    refresh,
    preparePatch,
  };
  useEffect(() => {
    document.addEventListener("visibilitychange", scheduler.flush);
    return () => {
      document.removeEventListener("visibilitychange", scheduler.flush);
      scheduler.dispose();
    };
  }, [scheduler]);
  useRealtime("tasks:changed", (payload) => {
    forgetReads();
    invalidateTaskDatasets();
    scheduler.push("tasks:changed", payload);
  });
  useRealtime("projects:changed", (payload) => {
    forgetReads();
    invalidateTaskDatasets();
    scheduler.push("projects:changed", payload);
  });
  // Settings-only signal: no forgetReads, so it never clears reads other views share; only hooks that list the channel react.
  useRealtime("settings:changed", (payload) => scheduler.push("settings:changed", payload));
  useRealtime("comments:changed", (payload) => { forgetReads(); scheduler.push("comments:changed", payload); });
  useRealtime("threads:changed", (payload) => { forgetReads(); scheduler.push("threads:changed", payload); });
  useRealtime("prs:changed", (payload) => { forgetReads(); scheduler.push("prs:changed", payload); });
  useRealtime("locks:changed", (payload) => { forgetReads(); scheduler.push("locks:changed", payload); });
  useRealtime("badge:changed", (payload) => { forgetReads(); scheduler.push("badge:changed", payload); });
  const sameScope = dataDepsKeyRef.current === dataScopeKey;
  const invalidateTasks = useCallback((taskIds: readonly string[]) => {
    for (const taskId of taskIds) scheduler.push("tasks:changed", { taskId });
  }, [scheduler]);
  return { ...state, data: sameScope ? state.data : undefined, isLoading: enabled && (!sameScope || state.isLoading), isFetching: enabled && state.isFetching, refresh, patch, invalidateTasks };
}

const foldersSnapshot = {
  name: "folders",
  schema: tasksRpcContract.listFolders.output.shape.folders,
};

export function useFolders() {
  return useTasksQuery(
    async (rpc) => (await rpc.call("listFolders")).folders,
    ["projects:changed"],
    [],
    { snapshot: foldersSnapshot },
  );
}

const projectsSnapshot = {
  name: "projects",
  schema: tasksRpcContract.listProjects.output.shape.projects,
};

export function useProjects() {
  return useTasksQuery(
    async (rpc) => (await rpc.call("listProjects", {})).projects,
    ["projects:changed"],
    [],
    { snapshot: projectsSnapshot },
  );
}

export function usePresets() {
  return useTasksQuery(
    async (rpc) => (await rpc.call("listPresets")).presets,
    ["projects:changed"],
  );
}

const sidebarSummarySnapshot = {
  name: "sidebar-summary",
  schema: tasksRpcContract.sidebarSummary.output.shape.projects,
};

export function useSidebarSummary() {
  return useTasksQuery(
    async (rpc) => (await rpc.call("sidebarSummary")).projects,
    ["tasks:changed", "projects:changed", "threads:changed"],
    [],
    { snapshot: sidebarSummarySnapshot, signalDelayMs: sidebarSignalDelay },
  );
}

const MENTION_DEBOUNCE_MS = 150;

interface MentionBurst {
  promise: Promise<MentionItem[]>;
  resolve: (result: Promise<MentionItem[]>) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export function useMentionItems() {
  const rpc = useTasksRpc();
  const newest = useRef<Promise<MentionItem[]>>(Promise.resolve([]));
  const burst = useRef<MentionBurst | null>(null);
  return useCallback(
    (query: string): Promise<MentionItem[]> => {
      const trimmed = query.trim();
      const search = (): Promise<MentionItem[]> => {
        const run: Promise<MentionItem[]> = Promise.all([
          rpc.call("listTasks", {
            ...(trimmed ? { search: trimmed } : {}),
            limit: 8,
          }),
          rpc
            .call("searchThreads", { query: trimmed, limit: 5 })
            .catch(() => ({ threads: [] })),
        ]).then(([taskResult, threadResult]) => {
          // A slower, older response hands off to the newest search instead of overwriting it.
          if (run !== newest.current) return newest.current;
          return [
            ...taskResult.tasks.slice(0, 8).map((task) => ({
              type: "task" as const,
              id: task.id,
              key: task.key,
              title: task.title,
            })),
            ...threadResult.threads.map((thread) => ({
              type: "thread" as const,
              id: thread.id,
              title: thread.title,
            })),
          ];
        });
        newest.current = run;
        return run;
      };
      // Keystrokes within one debounce window share a promise, so superseded callers still resolve.
      if (!burst.current) {
        let resolve!: MentionBurst["resolve"];
        const promise = new Promise<MentionItem[]>((done) => {
          resolve = done;
        });
        burst.current = { promise, resolve };
      }
      const current = burst.current;
      clearTimeout(current.timer);
      const flush = () => {
        burst.current = null;
        current.resolve(search());
      };
      if (trimmed) current.timer = setTimeout(flush, MENTION_DEBOUNCE_MS);
      else flush();
      return current.promise;
    },
    [rpc],
  );
}

export function useActiveTasks() {
  return useTasksQuery(
    async (rpc) => listAllTasks(rpc, { activeOnly: true }),
    ["tasks:changed", "threads:changed", "projects:changed"],
    [],
    { signalDelayMs: sidebarSignalDelay },
  );
}

const sidebarSignalDelay = (channel: InvalidationChannel) =>
  channel === "projects:changed" ? 0 : 1500;

/**
 * Orders reads against writes in one view: stamp a read when it starts and a write when it is acknowledged. A written
 * value then outlives every read stamped before it, even one that answers later or fails.
 */
export function useOrderClock() {
  const clock = useRef(0);
  return useCallback(() => ++clock.current, []);
}
