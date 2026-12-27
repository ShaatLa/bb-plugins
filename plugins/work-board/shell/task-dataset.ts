import type { Task } from "../shared/contract";
import { tasksRpcContract } from "../shared/contract";
import { TASKS_PAGE_MAX_LIMIT } from "../shared/pagination";
import type { TasksRpc } from "./data";
import { readQuerySnapshot } from "./query-snapshot";

type Publish = (tasks: Task[]) => void;
interface Flight { promise: Promise<Task[]>; listeners: Set<Publish>; latest?: Task[]; completed?: boolean; invalidated?: boolean }
const flights = new Map<string, Flight>();
const taskReads = new Map<string, Promise<Task | null>>();

/** Drop shared task reads so a read issued after a change never joins one issued before it. */
export function forgetTaskReads() { taskReads.clear(); }

/** List rows of these cards, in the order asked (null: no such card): one grouped read for those no pending read covers. */
export function getSharedTasks(rpc: TasksRpc, taskIds: readonly string[]): Promise<Array<Task | null>> {
  const missing = taskIds.filter((taskId) => !taskReads.has(taskId));
  if (missing.length) {
    const batch = rpc.call("listTaskRows", { taskIds: missing }).then(({ tasks }) => new Map(tasks.map((task) => [task.id, task])));
    for (const taskId of missing) {
      const read = batch.then((rows) => rows.get(taskId) ?? null);
      taskReads.set(taskId, read);
      void read.finally(() => { if (taskReads.get(taskId) === read) taskReads.delete(taskId); }).catch(() => undefined);
    }
  }
  return Promise.all(taskIds.map((taskId) => taskReads.get(taskId)!));
}

export let taskDatasetEpoch = 0;
export function resetTaskDatasetCachesForTest() { flights.clear(); taskReads.clear(); taskDatasetEpoch++; }
export function invalidateTaskDatasets(force = false) {
  for (const [key, flight] of flights) {
    if (force || flight.completed) flights.delete(key);
    else flight.invalidated = true;
  }
}

export function taskDatasetSnapshot(projectId: string | null) {
  return { name: `task-search-index:${projectId ?? "all"}`, schema: tasksRpcContract.listTasks.output.shape.tasks };
}

// Live UI reads reconcile mutations through realtime patches; CLI cursors remain strict.
// The board and search share one paginated read, publishing each page before metadata arrives.
// Dataset rows carry no description/progressNote (listTasks `omitBodies`); detail reads use getTask*, and the
// description search reads descriptions alone (`loadTaskDescriptions`).
export function loadTaskDataset(rpc: TasksRpc, projectId: string | null, publish: Publish = () => {}): Promise<Task[]> {
  const snapshot = taskDatasetSnapshot(projectId);
  const flightKey = snapshot.name;
  const existing = flights.get(flightKey);
  if (existing) {
    if (!existing.completed) existing.listeners.add(publish);
    if (existing.latest) publish(existing.latest);
    return existing.promise;
  }
  const cached = readQuerySnapshot(snapshot.name, snapshot.schema);
  if (cached) publish(cached);
  const flight: Flight = { listeners: new Set([publish]), latest: cached, promise: Promise.resolve([] as Task[]) };
  flight.promise = Promise.resolve().then(async () => {
    let tasks: Task[] = [];
    let cursor: string | undefined;
    do {
      const page = await rpc.call("listTasks", {
        archive: "active", allowStaleCursor: true, omitBodies: true, ...(projectId ? { projectId } : {}), limit: TASKS_PAGE_MAX_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      tasks = [...new Map([...tasks, ...page.tasks].map((task) => [task.id, task])).values()];
      const partial = page.nextCursor && cached
        ? [...new Map([...cached, ...tasks].map((task) => [task.id, task])).values()]
        : tasks;
      flight.latest = partial;
      for (const listener of flight.listeners) listener(partial);
      cursor = page.nextCursor ?? undefined;
      if (cursor && typeof window !== "undefined") await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    } while (cursor);
    return tasks;
  }).then((tasks) => {
    flight.completed = true;
    flight.listeners.clear();
    if (flight.invalidated && flights.get(flightKey) === flight) flights.delete(flightKey);
    setTimeout(() => { if (flights.get(flightKey) === flight) flights.delete(flightKey); }, 1000);
    return tasks;
  }, (error: unknown) => {
    if (flights.get(flightKey) === flight) flights.delete(flightKey);
    throw error;
  });
  flights.set(flightKey, flight);
  return flight.promise;
}

export interface TaskDescription { taskId: string; description: string }

/** Descriptions of the active cards, publishing each page; never persisted and never shared between searches. */
export async function loadTaskDescriptions(rpc: TasksRpc, projectId: string | null, publish: (rows: TaskDescription[]) => void = () => {}): Promise<TaskDescription[]> {
  const rows: TaskDescription[] = [];
  let cursor: string | undefined;
  do {
    const page = await rpc.call("listTaskDescriptions", { ...(projectId ? { projectId } : {}), ...(cursor ? { cursor } : {}) });
    rows.push(...page.descriptions);
    publish([...rows]);
    cursor = page.nextCursor ?? undefined;
    if (cursor && typeof window !== "undefined") await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  } while (cursor);
  return rows;
}

/** Re-read the descriptions of changed cards; null (past 25 cards) asks for a full reload. */
export async function patchTaskDescriptions(rpc: TasksRpc, current: TaskDescription[], projectId: string | null, taskIds: readonly string[]): Promise<TaskDescription[] | null> {
  if (!taskIds.length) return current;
  if (taskIds.length > 25) return null;
  const { descriptions } = await rpc.call("listTaskDescriptions", { taskIds: [...taskIds], ...(projectId ? { projectId } : {}) });
  const changed = new Set(taskIds);
  // A deleted, archived or moved-away card is not returned, so its old text goes.
  return [...current.filter((row) => !changed.has(row.taskId)), ...descriptions];
}
