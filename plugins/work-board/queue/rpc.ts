import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishProjectsChanged, publishTasksChanged } from "../api";
import type { tasksRpcContract } from "../shared/contract";
import { idleReport } from "./idle-reminder";
import { workingNotStartedReport } from "../working-not-started/service";
import { executorQueueWaiting, startQueueWaiting } from "./start-queue";
import { inspectStartEligibility } from "./start-eligibility";
import { listQueue, queueAdd, queueMove, queueRemove, setQueueMode, type ProjectQueue, type QueueResult } from "./store";

type Names = "queueList" | "queueAdd" | "queueMove" | "queueRemove" | "updateQueueMode" | "queueIdleReport" | "workingNotStartedReport";

/** The queue calls of the CLI and the app. The caller's identity is the `actor` (a thread id, or `owner` from the app). */
// shortcut: plugin RPC carries no caller identity in this SDK, so the `actor` here is trusted like every owner-only app call
// (planning, attention); the CLI derives it from its own context. Check it against the caller once the SDK exposes one.
export function queueHandlers(bb: BbPluginApi, store: TasksApiStore): Pick<PluginRpcHandlers<typeof tasksRpcContract>, Names> {
  const db = bb.storage.database();
  /** Everything in the touched queue refreshes: positions of several cards change at once. */
  const publish = (result: QueueResult, extra: readonly string[] = []) => {
    const touched = result.threadId ? listQueue(db, { threadId: result.threadId, projectId: result.projectId }) : listQueue(db, { projectId: result.projectId, start: true });
    const ids = new Set([result.taskId, ...extra, ...touched.flatMap((queue) => queue.entries.map((entry) => entry.taskId))]);
    for (const id of ids) publishTasksChanged(bb, id, result.projectId);
  };
  const run = <T extends QueueResult>(write: () => T): T => store.transaction(write);
  return {
    async queueList({ threadId, projectId, start }) {
      const queues = listQueue(db, { threadId, ...(projectId ? { projectId } : {}), ...(start ? { start } : {}) });
      // Why a queued card waits is computed now, from the database (a start queue's also from one cached capacity read per project).
      const withWaiting = async (queue: ProjectQueue): Promise<ProjectQueue> => {
        const waiting = queue.kind === "start" ? await startQueueWaiting(bb, queue.projectId, store) : await executorQueueWaiting(bb, queue.projectId, store);
        return { ...queue, entries: queue.entries.map((entry) => ({ ...entry, ...(waiting.has(entry.taskId) ? { waiting: waiting.get(entry.taskId)! } : {}) })) };
      };
      return { queues: await Promise.all(queues.map(withWaiting)) };
    },
    async queueAdd(input) {
      if (!input.threadId) {
        const proof = input.start ? await inspectStartEligibility(bb, input.taskId) : undefined;
        const result = run(() => {
          if (proof && proof.kind !== "unknown" && !proof.current()) throw new Error("The card changed while checking the start queue; try again");
          if (proof?.kind === "started" && proof.cause === "started") throw new Error("This card already has a live executor");
          return queueAdd(db, input);
        });
        publish(result);
        return result;
      }
      const thread = await bb.sdk.threads.get({ threadId: input.threadId }).catch(() => null);
      if (!thread) throw new Error(`Thread ${input.threadId} was not found`);
      if (thread.archivedAt != null || thread.deletedAt != null) throw new Error(`Thread ${input.threadId} is archived or deleted; queue the card for a live thread`);
      const result = run(() => queueAdd(db, input));
      publish(result);
      return result;
    },
    queueMove(input) {
      const result = run(() => queueMove(db, input));
      publish(result);
      return result;
    },
    queueRemove(input) {
      const result = run(() => queueRemove(db, input));
      publish(result, [input.taskId]);
      return result;
    },
    queueIdleReport({ projectId, days }) {
      if (!store.tasks.getProject(projectId)) throw new Error("Project not found");
      return idleReport(db, projectId, days ?? 14);
    },
    workingNotStartedReport({ projectId, days }) {
      if (!store.tasks.getProject(projectId)) throw new Error("Project not found");
      return workingNotStartedReport(db, projectId, days ?? 14);
    },
    updateQueueMode({ projectId, mode }) {
      if (!store.tasks.getProject(projectId)) throw new Error("Project not found");
      setQueueMode(db, projectId, mode);
      publishProjectsChanged(bb, projectId);
      return { mode };
    },
  };
}
