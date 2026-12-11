import { parentAttachmentSql, workerAttachmentSql } from "./qualification";
import { z } from "zod";
import { dispatchedTask } from "./dispatch.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { createActivityReads, MAX_SDK_READS, type AcceptedTurn, type ActivityReads, type ThreadObservation } from "./shared-reads.js";
import { epicTasksInWork } from "../attention/observe";
import { isDoneIn } from "../db/status-sql";
import { isClosed } from "../shared/status-roles";
import { evaluateTaskActivity, type TaskActivity, type TaskActivitySession } from "../shared/task-activity";
import { capacityWait } from "../attention/capacity-wait";
import { lifecycleRevision } from "./lifecycle-revision";
import type { TaskThread } from "../db";

type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type Snapshot = { thread: Thread | null; known: boolean; turnId: string | null; claimKey: string | null; requestId: string | null; dispatchTaskId: string | null; interactionIds: string[]; dispatchUnavailable: boolean; pending: boolean; queue: Set<string>; capacity: string | null; complete: boolean };
export type OccupancySample = { link: TaskThread; thread: Thread | null; revision: number };

// Services are created per call, so sampling state lives per plugin host and is shared by all of them.
const readsByHost = new WeakMap<object, ActivityReads<Thread>>();

export function activityService(bb: BbPluginApi, store: TasksApiStore) {
  const db = bb.storage.database();
  const reads = readsByHost.get(bb) ?? readsByHost.set(bb, createActivityReads<Thread>()).get(bb)!;
  const readAccepted = async (threadId: string): Promise<AcceptedTurn | null> => {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["turn/input/accepted", "turn/completed"], order: "desc", limit: "1" });
    const event = events[0];
    if (event?.type !== "turn/input/accepted" || event.scope.kind !== "turn") return null;
    const accepted = z.object({ clientRequestId: z.string() }).safeParse(event.data);
    const requestId = accepted.success ? accepted.data.clientRequestId : null;
    // Keep only small parsed identity; the raw event is dropped.
    return { seq: event.seq, turnId: event.scope.turnId, requestId, claimKey: requestId === null ? null : JSON.stringify([event.scope.turnId, requestId]) };
  };
  const latestTurn = async (threadId: string) => (await readAccepted(threadId))?.claimKey ?? null;
  const readDispatch = async (threadId: string, accepted: AcceptedTurn & { requestId: string }) => {
    // Only the request actually accepted into this turn can establish automatic focus.
    const requests = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", beforeSeq: String(accepted.seq), limit: "50" });
    const matching = requests.find((request) => z.object({ requestId: z.literal(accepted.requestId) }).safeParse(request.data).success);
    // The up-to-50 large request events die here; callers cache only this task id or null.
    return matching ? dispatchedTask(matching.data, accepted.requestId) : null;
  };
  const invalidate = (threadId: string) => { for (const cache of [reads.threads, reads.occupancyThreads, reads.accepted, reads.interactions, reads.queues, reads.capacity]) cache.delete(threadId); };
  const active = (thread: Pick<Thread, "status" | "runtime" | "archivedAt" | "deletedAt">) => thread.status === "active" && thread.runtime.displayStatus === "active" && thread.archivedAt == null && thread.deletedAt == null;
  return {
    async start(taskId: string, threadId: string): Promise<void> {
      const workerLink = () => db.prepare<[string, string], { id: string }>(
        `SELECT id FROM task_threads WHERE task_id=? AND thread_id=? AND ${workerAttachmentSql("task_threads")}`,
      ).get(taskId, threadId);
      const link = workerLink();
      if (!link) throw new Error("An attached worker is required");
      const thread = await bb.sdk.threads.get({ threadId });
      if (!active(thread)) throw new Error("Thread is not actively executing");
      const turnId = await latestTurn(threadId);
      if (!turnId) throw new Error("Current turn identity is unavailable");
      // Recheck both the link and execution after the asynchronous reads.
      const current = await bb.sdk.threads.get({ threadId });
      if (!active(current)) throw new Error("Thread is not actively executing");
      if (await latestTurn(threadId) !== turnId) throw new Error("Current turn changed");
      store.transaction(() => {
        if (workerLink()?.id !== link.id) throw new Error("The worker attachment changed");
        db.prepare("INSERT INTO task_activity_claims(thread_id, task_id, turn_id) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET task_id=excluded.task_id, turn_id=excluded.turn_id").run(threadId, taskId, turnId);
        db.prepare("INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (?)").run(taskId);
      });
      invalidate(threadId);
    },
    async stop(taskId: string, threadId: string): Promise<void> {
      const readClaim = () => db.prepare<[string], { task_id: string; turn_id: string }>("SELECT task_id, turn_id FROM task_activity_claims WHERE thread_id=?").get(threadId);
      const previous = readClaim();
      if (previous && previous.task_id !== taskId) return;
      const turnId = await latestTurn(threadId);
      const current = readClaim();
      if (current?.task_id !== previous?.task_id || current?.turn_id !== previous?.turn_id) return;
      if (turnId) db.prepare("INSERT INTO task_activity_claims(thread_id, task_id, turn_id) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET task_id=excluded.task_id, turn_id=excluded.turn_id").run(threadId, taskId, `stopped:${turnId}`);
      else db.prepare("DELETE FROM task_activity_claims WHERE task_id=? AND thread_id=?").run(taskId, threadId);
      invalidate(threadId);
    },
    queued(taskId: string, threadId: string, queueId: string): void {
      db.prepare("INSERT OR IGNORE INTO task_activity_queue(thread_id, queue_id, task_id) VALUES (?, ?, ?)").run(threadId, queueId, taskId);
      // A queue sample taken before this row existed must not be used to delete it.
      reads.queues.delete(threadId);
    },
    async metadata(taskIds: readonly string[], discoveryComplete = true, prefetchedLinks?: ReturnType<typeof store.tasks.listTaskThreadsForTasks>, samples?: OccupancySample[]): Promise<Map<string, TaskActivity>> {
      const ids = [...new Set(taskIds)];
      if (!ids.length) return new Map();
      const placeholders = ids.map(() => "?").join(",");
      const history = new Set(db.prepare<string[], { task_id: string }>(`SELECT task_id FROM task_activity_history WHERE task_id IN (${placeholders})`).all(...ids).map((row) => row.task_id));
      const queues = db.prepare<string[], { thread_id: string; task_id: string; queue_id: string }>(`SELECT thread_id, task_id, queue_id FROM task_activity_queue WHERE task_id IN (${placeholders})`).all(...ids);
      // A caller that already read the links of these same ids passes them, so one poll reads them once.
      const links = prefetchedLinks ?? store.tasks.listTaskThreadsForTasks(ids);
      // Group once so metadata work scales with links and queued messages, not cards times those rows.
      const linksByTask = new Map<string, typeof links>();
      for (const link of links) {
        const group = linksByTask.get(link.taskId) ?? [];
        group.push(link);
        linksByTask.set(link.taskId, group);
      }
      const queuesByThread = new Map<string, Map<string, string[]>>();
      for (const row of queues) {
        const tasks = queuesByThread.get(row.thread_id) ?? new Map<string, string[]>();
        const group = tasks.get(row.task_id) ?? [];
        group.push(row.queue_id);
        tasks.set(row.task_id, group);
        queuesByThread.set(row.thread_id, tasks);
      }
      const threadIds = [...new Set(links.map((link) => link.threadId))];
      const revisions = new Map(threadIds.map(id => [id, lifecycleRevision(bb, id)]));
      // An older shared DTO can only settle a link that existed unchanged when that read was registered.
      const bindings = new Map<string, Map<string, string>>();
      const origins = new Map(links.length ? db.prepare<string[], { id: string; link_origin: string | null }>(`SELECT id, link_origin FROM task_threads WHERE task_id IN (${placeholders})`).all(...ids).map(row => [row.id, row.link_origin] as const) : []);
      for (const link of links) {
        const group = bindings.get(link.threadId) ?? new Map<string, string>();
        group.set(link.id, JSON.stringify([link, origins.get(link.id)]));
        bindings.set(link.threadId, group);
      }
      const snapshots = new Map<string, Snapshot>();
      // Register every missing thread before yielding, so overlapping calls join these requests instead of repeating them.
      const pendingThreads = new Map<string, Promise<ThreadObservation<Thread>>>();
      const threadCache = samples ? reads.occupancyThreads : reads.threads;
      const listLimit = samples ? reads.occupancyListLimit : reads.listLimit;
      const missing: string[] = [];
      for (const id of threadIds) {
        const shared = threadCache.peek(id);
        if (shared) pendingThreads.set(id, shared); else missing.push(id);
      }
      for (let offset = 0; offset < missing.length; offset += 200) {
        const batch = missing.slice(offset, offset + 200); // SDK list limit
        const rows = listLimit(async () => {
          const started = new Map(batch.map(id => [id, lifecycleRevision(bb, id)]));
          const byId = new Map((await bb.sdk.threads.list({ threadIds: batch, limit: batch.length, includeHidden: true })).map((row) => [row.id, row] as const));
          return { started, byId };
        });
        for (const id of batch) {
          const registered = bindings.get(id) ?? new Map<string, string>();
          pendingThreads.set(id, threadCache.set(id, rows.then(({ byId, started }) => ({ thread: byId.get(id) ?? null, revision: started.get(id)!, bindings: registered }))));
        }
      }
      const settledThreads = await Promise.allSettled(threadIds.map((id) => pendingThreads.get(id)!));
      threadIds.forEach((id, index) => {
        const result = settledThreads[index]!;
        if (result.status === "fulfilled") {
          const matchingLinks = [...(bindings.get(id) ?? [])].every(([linkId, signature]) => result.value.bindings.get(linkId) === signature);
          revisions.set(id, samples && (revisions.get(id) !== result.value.revision || !matchingLinks) ? -1 : result.value.revision);
        }
        // Snapshots are built per call from the shared thread DTO; they are never shared between consumers.
        snapshots.set(id, { thread: result.status === "fulfilled" ? result.value.thread : null, known: result.status === "fulfilled", turnId: null, claimKey: null, requestId: null, dispatchTaskId: null, interactionIds: [], dispatchUnavailable: false, pending: false, queue: new Set(), capacity: null, complete: result.status === "fulfilled" });
      });
      if (samples) for (const link of links) {
        const snapshot = snapshots.get(link.threadId)!;
        samples.push({ link, thread: snapshot.thread, revision: revisions.get(link.threadId)! });
        // A list can be partial; an omitted ID does not prove a session absent.
        if (!snapshot.thread) { snapshot.known = false; snapshot.complete = false; }
      }
      const work = [...snapshots.entries()].filter(([, snapshot]) => snapshot.thread && snapshot.thread.archivedAt == null && snapshot.thread.deletedAt == null);
      const worker = async () => {
        for (let item = work.shift(); item; item = work.shift()) {
          const [id, snapshot] = item;
          const executing = active(snapshot.thread!);
          // Each read is shared (in flight and for a short TTL) and goes through the global read limiter; one failure never discards the others.
          const [accepted, pending, queue, capacity] = await Promise.allSettled([
            executing ? reads.accepted.get(id, () => reads.limit(() => readAccepted(id))) : null,
            executing ? reads.interactions.get(id, () => reads.limit(async () => (await bb.sdk.threads.interactions.list({ threadId: id })).filter((interaction) => interaction.status === "pending").map((interaction) => ({ id: interaction.id, turnId: interaction.turnId ?? null })))) : [],
            queuesByThread.has(id) ? reads.queues.get(id, () => reads.limit(async () => (await bb.sdk.threads.queuedMessages.list({ threadId: id })).map((row) => row.id))) : [],
            !executing && snapshot.thread!.queuedWork === "waiting" ? reads.capacity.get(id, () => reads.limit(async () => (await capacityWait(bb, [id])).get(id) ?? null)) : null,
          ]);
          if (accepted.status === "rejected" || pending.status === "rejected" || queue.status === "rejected" || capacity.status === "rejected") snapshot.complete = false;
          if (capacity.status === "fulfilled") snapshot.capacity = capacity.value;
          const turn = accepted.status === "fulfilled" ? accepted.value : null;
          snapshot.turnId = turn?.turnId ?? null;
          snapshot.claimKey = turn?.claimKey ?? null;
          snapshot.requestId = turn?.requestId ?? null;
          if (pending.status === "fulfilled") {
            const mine = snapshot.turnId ? pending.value.filter((interaction) => interaction.turnId === snapshot.turnId) : [];
            snapshot.pending = mine.length > 0;
            snapshot.interactionIds = mine.map((interaction) => interaction.id);
          }
          if (queue.status === "fulfilled") snapshot.queue = new Set(queue.value);
          if (turn?.requestId) {
            const request = { ...turn, requestId: turn.requestId };
            // Keyed by the immutable accepted request, so repeated polls do not re-read the large request history.
            try { snapshot.dispatchTaskId = await reads.dispatches.get(JSON.stringify([id, turn.seq, turn.turnId, turn.requestId]), () => reads.limit(() => readDispatch(id, request))); }
            catch { snapshot.dispatchUnavailable = true; }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_SDK_READS, work.length) }, worker));
      for (const row of queues) {
        const snapshot = snapshots.get(row.thread_id);
        if (snapshot?.complete && snapshot.thread && !snapshot.queue.has(row.queue_id))
          db.prepare("DELETE FROM task_activity_queue WHERE thread_id=? AND queue_id=?").run(row.thread_id, row.queue_id);
      }
      const claims = new Map(threadIds.length ? db.prepare<string[], { thread_id: string; task_id: string; turn_id: string }>(`SELECT thread_id, task_id, turn_id FROM task_activity_claims WHERE thread_id IN (${threadIds.map(() => "?").join(",")})`).all(...threadIds).map((row) => [row.thread_id, row] as const) : []);
      // Agent comments are work evidence, not assignment; only a confirmed lost link permits Abandoned.
      const lost = new Set(db.prepare<string[], { task_id: string }>(`SELECT DISTINCT task_id FROM comments WHERE task_id IN (${placeholders}) AND kind='system' AND (body LIKE 'Thread detached (archived):%' OR body LIKE 'Thread detached (deleted):%' OR body LIKE 'Thread detached (missing):%' OR body LIKE 'Thread detached (manual):%' OR body LIKE 'Thread detached (private):%')`).all(...ids).map(row => row.task_id));
      // Roles can change while a host read is pending. Qualify against the current saved link.
      const assignments = new Map(db.prepare<string[], { id: string; worker: number; parent: number }>(
        `SELECT id, ${workerAttachmentSql("task_threads")} AS worker, ${parentAttachmentSql("task_threads")} AS parent
         FROM task_threads WHERE task_id IN (${placeholders})`,
      ).all(...ids).map(row => [row.id, row]));
      const capacityThreads = threadIds.filter(threadId => snapshots.get(threadId)?.capacity != null);
      const attachmentsPerThread = new Map(capacityThreads.length ? db.prepare<string[], { thread_id: string; links: number }>(
        `SELECT thread_id, count(*) AS links FROM task_threads WHERE thread_id IN (${capacityThreads.map(() => "?").join(",")}) GROUP BY thread_id`,
      ).all(...capacityThreads).map(row => [row.thread_id, row.links]) : []);
      const taskData = store.tasks.listTaskActivity(ids);
      // The pauses that make a card Paused: applied, not run out, not a wait on a predecessor, and only on a card with no
      // open predecessor (the Blocked marker's rule): Blocked is its own state. The first reason explains the Paused state.
      const pauseReasons = new Map<string, string>();
      for (const row of db.prepare<(string | number)[], { task_id: string; reason: string }>(`SELECT p.task_id, p.reason FROM task_pauses p WHERE p.task_id IN (${placeholders}) AND p.applied=1 AND (p.until IS NULL OR p.until>?) AND p.signal<>'held'
        AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocking_task_id WHERE d.task_id=p.task_id AND NOT ${isDoneIn("b")})
        ORDER BY p.started_at DESC`).all(...ids, new Date().toISOString())) pauseReasons.set(row.task_id, row.reason);
      const focusedKeys = new Map<string, string | null>();
      const focusedKey = (taskId: string | null) => {
        if (!taskId) return null;
        if (!focusedKeys.has(taskId)) focusedKeys.set(taskId, store.tasks.getTask(taskId)?.key ?? null);
        return focusedKeys.get(taskId)!;
      };
      const tasksInWork = epicTasksInWork(db, ids);
      return new Map(ids.map((id) => {
        const taskLinks = linksByTask.get(id) ?? [];
        const sessions: TaskActivitySession[] = [];
        const inactiveSessions: NonNullable<TaskActivity["diagnostics"]>["inactiveSessions"] = [];
        for (const link of taskLinks) {
          const assignment = assignments.get(link.id);
          if (!assignment) continue;
          const snapshot = snapshots.get(link.threadId)!;
          if (snapshot.known && (!snapshot.thread || snapshot.thread.archivedAt != null || snapshot.thread.deletedAt != null)) {
            inactiveSessions.push({ threadId: link.threadId, title: link.title, reason: !snapshot.thread ? "missing" : snapshot.thread.deletedAt != null ? "deleted" : "archived" });
            continue;
          }
          const claim = claims.get(link.threadId);
          const executing = snapshot.thread !== null && active(snapshot.thread);
          const explicit = snapshot.claimKey !== null && claim?.turn_id === snapshot.claimKey;
          const focusedTaskId = explicit ? claim!.task_id : snapshot.dispatchTaskId;
          const qualifies = Boolean(assignment.worker) && (focusedTaskId === null || focusedTaskId === id);
          if (executing && qualifies && !history.has(id)) {
            db.prepare("INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (?)").run(id);
            history.add(id);
          }
          const queueIds = (queuesByThread.get(link.threadId)?.get(id) ?? []).filter((queueId) => snapshot.queue.has(queueId));
          const queued = Boolean(assignment.worker) && snapshot.complete && (queueIds.length > 0 ||
            (snapshot.capacity !== null && (focusedTaskId === id || (focusedTaskId === null && attachmentsPerThread.get(link.threadId) === 1))));
          const state = executing && qualifies ? (snapshot.pending ? "waiting-owner" : "working") : snapshot.thread?.status === "error" ? "error" : queued ? "queued" : "attached";
          const explanation = !snapshot.known ? "Session data is unavailable; execution cannot be verified."
            : executing && !qualifies ? "The session is executing, but its attachment or turn focus does not establish work on this card."
            : executing ? (snapshot.pending ? "The attached session has a pending owner interaction." : "The attached session is actively executing.")
            : state === "error" ? "The attached session reports an error."
            : queued && snapshot.capacity !== null ? `Waiting for a free session slot: ${snapshot.capacity}`
            : queued ? "A dispatched request is queued; the attached session is not actively executing."
            : "The session is attached but is not actively executing.";
          sessions.push({ threadId: link.threadId, title: link.title, role: assignment.parent ? "parent" : "worker", state,
            diagnostics: { explanation, threadStatus: snapshot.thread?.status ?? null, runtimeStatus: snapshot.thread?.runtime.displayStatus ?? null, turnId: snapshot.turnId, requestId: snapshot.requestId, focusedTaskId, focusedTaskKey: focusedKey(focusedTaskId), queueIds, interactionIds: executing ? snapshot.interactionIds : [] } });
        }
        const task = taskData.get(id);
        const status = task?.status;
        return [id, evaluateTaskActivity({ sessions, hasWorked: history.has(id), hasLostSession: inactiveSessions.length > 0 || lost.has(id), terminal: status !== undefined && isClosed(store.tasks.getProject(task!.projectId) ?? {}, status), paused: pauseReasons.has(id), pauseReason: pauseReasons.get(id), inactiveSessions, tasksInWork: tasksInWork.get(id), complete: discoveryComplete && taskLinks.every((link) => snapshots.get(link.threadId)?.complete && !snapshots.get(link.threadId)?.dispatchUnavailable) })];
      }));
    },
  };
}
