import type { BbPluginApi, ExperimentalPluginRpcHandlerContext, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishProjectsChanged, publishTasksChanged } from "../api";
import type { tasksRpcContract } from "../shared/contract";
import { refusePluginWrite } from "../config/manager-settings";
import { idleReport } from "./idle-reminder";
import { workingNotStartedReport } from "../working-not-started/service";
import { executorQueueWaiting, startQueueWaiting } from "./start-queue";
import { autoDispatchEnabled } from "./auto-settings";
import { autoCardBlock } from "./auto-eligibility";
import { dispatchOrder, returnQueue, type Returner, type ReturnKind } from "../pause/returners";
import { getLimit } from "../active-limit/store";
import { canTakePlace } from "../shared/queue-place";
import { leadReachability, leadState } from "./auto-dispatch";
import { readWorkFacts } from "../active-limit/occupancy";
import { inspectStartEligibility } from "./start-eligibility";
import { PARKED_WAIT_TEXT, cardWait, parkedLead, readLeadRest } from "./parked-lead";
import { listProjectQueue, listQueue, queueAdd, queueMove, queueRemove, setQueueMode, type ProjectQueue, type QueueResult } from "./store";

type Names = "queueList" | "projectQueueList" | "queueAdd" | "queueMove" | "queueRemove" | "updateQueueMode" | "queueIdleReport" | "workingNotStartedReport";

function returnCause(db: ReturnType<BbPluginApi["storage"]["database"]>, card: Returner<ReturnKind>) {
  if (card.kind === "expired pause") return "pause_ended" as const;
  if (card.kind === "pending resume") return "resume_requested" as const;
  // A cleared signal is either a session's background work or the card or PR a manual pause waited for.
  const row = db.prepare<[string, string], { signal: string }>("SELECT signal FROM task_pauses WHERE task_id=? AND cleared_at=?").get(card.taskId, card.readyAt);
  return row?.signal === "background" ? "background_ended" as const : "event" as const;
}

/** The queue calls of the CLI and the app. The caller's identity is the `actor` (a thread id, or `owner` from the app). */
// shortcut: plugin RPC carries no caller identity in this SDK, so the `actor` here is trusted like every owner-only app call
// (planning, attention); the CLI derives it from its own context. Check it against the caller once the SDK exposes one.
export function queueHandlers(bb: BbPluginApi, store: TasksApiStore): Pick<PluginRpcHandlers<typeof tasksRpcContract>, Names> {
  const db = bb.storage.database();
  /** Every card of the project's queue refreshes: ranks of several cards, of any lead, change at once. */
  const publish = (result: QueueResult, extra: readonly string[] = []) => {
    const ids = new Set([result.taskId, ...extra, ...listProjectQueue(db, result.projectId).map((entry) => entry.taskId)]);
    for (const id of ids) publishTasksChanged(bb, id, result.projectId);
  };
  const run = <T extends QueueResult>(write: () => T): T => store.transaction(write);
  return {
    async queueList({ threadId, projectId, start }) {
      const queues = listQueue(db, { threadId, ...(projectId ? { projectId } : {}), ...(start ? { start } : {}) });
      // Why a queued card waits is computed now, from the database (a card with no lead also from one cached capacity read per project).
      const withWaiting = async (queue: ProjectQueue): Promise<ProjectQueue> => {
        const waiting = queue.kind === "start" ? await startQueueWaiting(bb, queue.projectId, store) : await executorQueueWaiting(bb, queue.projectId, store);
        return { ...queue, entries: queue.entries.map((entry) => ({ ...entry, ...(waiting.has(entry.taskId) ? { waiting: waiting.get(entry.taskId)! } : {}) })) };
      };
      return { queues: await Promise.all(queues.map(withWaiting)) };
    },
    async projectQueueList({ projectId }) {
      if (!store.tasks.getProject(projectId)) throw new Error("Project not found");
      const entries = listProjectQueue(db, projectId);
      // Without a limit no card waits for a place, so there is no line of returns.
      const limited = getLimit(db, projectId).limit !== null;
      if (!entries.length && !limited) return { entries, returning: [] };
      const [leadless, lead] = entries.length ? await Promise.all([startQueueWaiting(bb, projectId, store), executorQueueWaiting(bb, projectId, store)]) : [new Map<string, never>(), new Map<string, never>()];
      const auto = autoDispatchEnabled(db, projectId);
      const host = limited || (auto && entries.some((entry) => entry.threadId)) ? await readWorkFacts(bb, store, projectId) : null;
      const listed = await Promise.all(entries.map(async (entry) => {
        let waiting = (entry.threadId === null ? leadless : lead).get(entry.taskId);
        // Unlike a lead's lane view, the project queue needs each skipped card's own reason.
        // Keep structured predecessor/start details and the existing refusal semantics.
        if ((entry.threadId || (!auto && !waiting?.reason.startsWith("auto_"))) && waiting?.reason !== "blocked" && waiting?.reason !== "start_unresolved" && waiting?.reason !== "delivery_held") {
          const block = autoCardBlock(db, entry.taskId);
          if (block) waiting = block.startsWith("the last automatic send")
            ? { reason: "auto_refused", detail: block }
            : { reason: "auto_skipped", detail: `not started automatically: ${block}` };
        }
        // The started cap is what holds a capped card, whatever its lead is doing.
        if (auto && host && entry.threadId && !waiting?.cap && (!waiting || waiting.reason === "auto_start" || waiting.reason === "ready" || waiting.reason === "project_limit")) {
          const reachable = await leadReachability(bb, entry.threadId);
          const state = reachable === "yes" ? leadState(db, projectId, entry.threadId, entry.taskId, host) : null;
          let detail = reachable === "no" ? "the lead is unavailable" : reachable === "unknown" ? "the lead's availability could not be verified" : state === "busy" ? "the lead is busy" : state === "unproven" ? "the lead's occupancy could not be verified" : null;
          if (!detail && parkedLead(db, entry.taskId) === entry.threadId) {
            const wait = (await readLeadRest(bb, entry.taskId, entry.threadId)).wait ?? cardWait(host.facts, entry.taskId);
            if (wait) detail = PARKED_WAIT_TEXT[wait];
          }
          if (detail) waiting = { reason: "auto_skipped", detail };
        }
        return waiting ? { ...entry, waiting } : entry;
      }));
      const urgent = new Set(db.prepare<[string], { id: string }>("SELECT id FROM tasks WHERE project_id=? AND priority='urgent'").all(projectId).map((row) => row.id));
      // The line for a free place as admission and the return pass read it: returns and, among them, the urgent queued cards.
      const line = returnQueue(db, projectId, host?.facts, host?.verified, { hintsUnresolved: true, presumeCleared: true }).waiting;
      // The card that takes the next free place: the head of that line, else the first queued card the dispatcher can take, which need not be the first by rank.
      const takes = new Set(listed.filter(canTakePlace).map((entry) => entry.taskId));
      const next = line.find((card) => card.kind !== "urgent start" || takes.has(card.taskId))?.taskId
        ?? dispatchOrder(db, projectId, listed, (entry) => entry.taskId).find((entry) => takes.has(entry.taskId))?.taskId;
      const marks = (taskId: string) => ({ ...(urgent.has(taskId) ? { urgent: true as const } : {}), ...(taskId === next ? { next: true as const } : {}) });
      const returning = line.filter((card): card is Returner<ReturnKind> => card.kind !== "urgent start").map((card) => ({ taskId: card.taskId, key: card.key, title: store.tasks.getTask(card.taskId)!.title, cause: returnCause(db, card), at: card.readyAt, ...marks(card.taskId) }));
      return { entries: listed.map((entry) => ({ ...entry, ...marks(entry.taskId) })), returning };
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
    updateQueueMode({ projectId, mode }, context?: ExperimentalPluginRpcHandlerContext) {
      if (!store.tasks.getProject(projectId)) throw new Error("Project not found");
      refusePluginWrite(context, { queueMode: mode });
      setQueueMode(db, projectId, mode);
      publishProjectsChanged(bb, projectId);
      return { mode };
    },
  };
}
