import { useMemo, useRef } from "react";
import { useTasksQuery } from "./data";
import { readyPlaces } from "../shared/queue-place";
import type { CardStateQueue } from "../components/card-state";

/** The same project queue as the window, read again on every task change. */
export function useQueuePlaces(projectIds: readonly string[]): Map<string, CardStateQueue> | undefined {
  const ids = [...new Set(projectIds)].sort();
  const key = ids.join("\0");
  const query = useTasksQuery(async (rpc) => Promise.all(ids.map(async (projectId) =>
    (await rpc.call("projectQueueList", { projectId })).entries)),
    ["tasks:changed", "threads:changed", "projects:changed"], [key],
    { enabled: ids.length > 0, projectId: ids.length === 1 ? ids[0] : undefined });
  const previous = useRef(new Map<string, { encoded: string; value: CardStateQueue }>());
  return useMemo(() => {
    if (!query.data) return undefined;
    const result = new Map<string, CardStateQueue>();
    const cached = new Map<string, { encoded: string; value: CardStateQueue }>();
    for (const entries of query.data) {
      const numbers = readyPlaces(entries);
      const lanes = new Map<string, number>();
      for (const entry of entries) {
        const lane = entry.threadId ? (lanes.get(entry.threadId) ?? 0) + 1 : undefined;
        if (entry.threadId && lane) lanes.set(entry.threadId, lane);
        const number = numbers.get(entry.taskId);
        const value: CardStateQueue = { kind: entry.threadId ? "executor" : "start", threadId: entry.threadId, position: entry.position, ...(lane ? { lanePosition: lane } : {}), ...(number ? { readyPlace: number } : {}), ...(entry.waiting ? { waiting: entry.waiting } : {}) };
        const encoded = JSON.stringify(value);
        const old = previous.current.get(entry.taskId);
        const stable = old?.encoded === encoded ? old.value : value;
        result.set(entry.taskId, stable);
        cached.set(entry.taskId, { encoded, value: stable });
      }
    }
    previous.current = cached;
    return result;
  }, [query.data]);
}
