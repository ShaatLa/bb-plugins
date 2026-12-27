import { parentAttachmentSql, workerAttachmentSql } from "./qualification";
import { z } from "zod";
import { dispatchedTask } from "./dispatch.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { createActivityReads, MAX_SDK_READS, type AcceptedRecord, type AcceptedTurn, type ActivityReads, type BackgroundRow, type BackgroundRows, type SpawnInput, type ThreadObservation } from "./shared-reads.js";
import { epicTasksInWork } from "../attention/observe";
import { isClosedIn, isDoneIn } from "../db/status-sql";
import { isClosed } from "../shared/status-roles";
import { evaluateTaskActivity, type TaskActivity, type TaskActivitySession } from "../shared/task-activity";
import { capacityWait } from "../attention/capacity-wait";
import { advanceFocusRevision, focusRevision, lifecycleRevision } from "./lifecycle-revision";
import type { TaskThread } from "../db";
import { livePauseSql } from "../pause/live";

type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
type Snapshot = { thread: Thread | null; known: boolean; turnId: string | null; claimKey: string | null; requestId: string | null; dispatchTaskId: string | null; interactionIds: string[]; dispatchUnavailable: boolean; dispatchMissing: boolean; pending: boolean; queue: Set<string>; capacity: string | null; complete: boolean };
/**
 * Whether a link's session is positively doing this card's work in its current accepted turn, for the active-card count only:
 * `attributed` (a matching claim, the accepted request's dispatch marker or the child's own spawn input names this card), `elsewhere` (another card), `none` (the turn is verified to carry no
 * identity of this card), `idle` (not executing), `pending` (an attached child that is not executing but whose authenticated original spawn request is still outstanding or unreadable: it may be about to work on this card) or `unknown` (an unreadable or raced view of a session that may be executing).
 */
export type LinkAttribution = "attributed" | "elsewhere" | "none" | "idle" | "unknown" | "pending" | "pending-confirmed";
export type OccupancySample = { link: TaskThread; thread: Thread | null; revision: number; focusRevision: number; attribution: LinkAttribution; readFailed?: boolean; turnIdentifiable?: boolean };
/**
 * What the host's typed background rows say about one thread: the active commands and workflows, each joined to its origin turn's card focus. `focus` is the card the origin turn was positively
 * on (an exact explicit claim for that turn, or the accepted request's dispatch marker; with neither, the one open card the thread was attached to when the row began), `null` when the turn
 * is verified to name no card and no such attachment stands for it, `"unknown"` when that could not be read.
 */
export type BackgroundView = {
  readable: boolean; revision: number; focusRevision: number;
  /** Current host counts, independent of the bounded timeline. */
  liveCount?: number;
  unrepresentedCount?: number;
  /** The returned window covers the whole thread: a row that is not listed has ended. Otherwise a missing row proves nothing. */
  complete: boolean;
  /** Source items the host reports as terminal (exact evidence that a row ended), read only when the window does not cover the thread. */
  terminal: ReadonlySet<string>;
  /**
   * `explicit`: the focus comes from a claim written for that very origin turn; `stopped`: that turn was explicitly stopped (a stop supersedes every earlier automatic attribution of the turn);
   * otherwise the focus is the request's dispatch marker, else the thread's sole attachment (above), else `null`.
   */
  rows: { kind: BackgroundRow["kind"]; id: string; turnId: string; itemId: string; startedAt?: number; focus: string | null | "unknown"; explicit: boolean; stopped: boolean }[];
};
/** The child's spawn evidence: the attached attempts of a thread and what its original request says about the turn now running. */
type SpawnEvidence = { tasks: Set<string>; input: SpawnInput | null };

// Services are created per call, so sampling state lives per plugin host and is shared by all of them.
const readsByHost = new WeakMap<object, ActivityReads<Thread>>();

/** The accepted request is not among the request events read: its marker is unknown, which is not the same as absent. */
class MissingRequest extends Error { constructor() { super("The accepted request was not found in the request history"); } }

export function activityService(bb: BbPluginApi, store: TasksApiStore) {
  const db = bb.storage.database();
  const reads = readsByHost.get(bb) ?? readsByHost.set(bb, createActivityReads<Thread>()).get(bb)!;
  const readAccepted = async (threadId: string): Promise<AcceptedTurn | null> => {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["turn/input/accepted", "turn/started", "turn/completed"], order: "desc", limit: "50" });
    let started: AcceptedTurn | null = null;
    for (const event of events) {
      if (event.scope.kind !== "turn") continue;
      if (event.type === "turn/completed") break;
      if (started && event.scope.turnId !== started.turnId) break;
      if (event.type === "turn/input/accepted") {
        const accepted = z.object({ clientRequestId: z.string() }).safeParse(event.data);
        const requestId = accepted.success ? accepted.data.clientRequestId : null;
        return { seq: event.seq, turnId: event.scope.turnId, requestId, claimKey: JSON.stringify([event.scope.turnId, requestId]) };
      }
      if (event.type === "turn/started" && !started) started = { seq: event.seq, turnId: event.scope.turnId, requestId: null, claimKey: JSON.stringify([event.scope.turnId, null]) };
    }
    return started;
  };
  const latestTurn = async (threadId: string) => (await readAccepted(threadId))?.claimKey ?? null;
  const readDispatch = async (threadId: string, accepted: AcceptedTurn & { requestId: string }) => {
    // Only the request actually accepted into this turn can establish automatic focus.
    const requests = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", beforeSeq: String(accepted.seq), limit: "50" });
    const matching = requests.find((request) => z.object({ requestId: z.literal(accepted.requestId) }).safeParse(request.data).success);
    // The up-to-50 large request events die here; callers cache only this task id or null.
    // A request that is not in the window proves nothing about markers: that is a retryable miss, never cached as a markerless one.
    if (!matching) throw new MissingRequest();
    return dispatchedTask(matching.data, accepted.requestId);
  };
  // A shared accepted-turn read belongs to the lifecycle generation it began under: an event after it makes it unreachable, even while it is still in flight.
  const acceptedKey = (threadId: string) => JSON.stringify([threadId, lifecycleRevision(bb, threadId)]);
  const invalidate = (threadId: string) => { for (const cache of [reads.threads, reads.occupancyThreads, reads.interactions, reads.queues, reads.capacity]) cache.delete(threadId); reads.accepted.delete(acceptedKey(threadId)); };
  const ACCEPTED_WINDOW = 50;
  const readAcceptedHistory = async (threadId: string): Promise<AcceptedRecord[]> => {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["turn/input/accepted", "turn/started"], order: "desc", limit: String(ACCEPTED_WINDOW * 2) });
    const records: AcceptedRecord[] = [];
    const startedOnly = new Set<string>();
    for (const event of events) {
      if (event.scope.kind !== "turn") continue;
      const turnId = event.scope.turnId;
      if (event.type === "turn/started") { if (!records.some(record => record.turnId === turnId)) { records.push({ seq: event.seq, turnId, requestId: null }); startedOnly.add(turnId); } continue; }
      if (event.type !== "turn/input/accepted") continue;
      const data = z.object({ clientRequestId: z.string() }).safeParse(event.data);
      const record = { seq: event.seq, turnId: event.scope.turnId, requestId: data.success ? data.data.clientRequestId : null };
      const existing = records.findIndex(item => item.turnId === record.turnId);
      if (existing < 0) records.push(record); else if (startedOnly.delete(turnId)) records[existing] = record;
    }
    return records;
  };
  const rowSchema = z.object({ id: z.string().min(1), itemId: z.string().min(1), turnId: z.string().min(1).nullable(), startedAt: z.number().optional(), completedAt: z.number().nullable(), taskStatus: z.string() });
  const TERMINAL_STATES = ["completed", "failed", "killed", "stopped"];
  const readTerminalItems = async (threadId: string): Promise<string[]> => {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["item/backgroundTask/completed"], order: "desc", limit: String(ACCEPTED_WINDOW) });
    const ids: string[] = [];
    for (const event of events) {
      const parsed = z.object({ item: z.object({ id: z.string().min(1), taskStatus: z.string() }) }).safeParse(event.data);
      if (parsed.success && TERMINAL_STATES.includes(parsed.data.item.taskStatus)) ids.push(parsed.data.item.id);
    }
    return ids;
  };
  const readBackgroundRows = async (threadId: string): Promise<BackgroundRows> => {
    // The host derives the active rows from the events of the returned window (20 logical segments by default), so no smaller window is requested: a row whose start lies before the window is not listed.
    const timeline = await bb.sdk.threads.timeline({ threadId });
    const rows: BackgroundRow[] = [];
    for (const [kind, list] of [["command", timeline.activeBackgroundCommands ?? []], ["workflow", timeline.activeWorkflows ?? []]] as const)
      for (const row of list) {
        const parsed = rowSchema.safeParse(row);
        // A row with no stable id or no origin turn proves nothing, and neither does one that already ended.
        if (!parsed.success || parsed.data.turnId === null || parsed.data.completedAt !== null || !["pending", "running", "paused"].includes(parsed.data.taskStatus)) continue;
        rows.push({ kind, id: parsed.data.id, turnId: parsed.data.turnId, itemId: parsed.data.itemId, startedAt: parsed.data.startedAt });
      }
    // Only a window with no older segment covers the whole thread.
    return { rows, complete: timeline.timelinePage?.olderCursor === null };
  };
  const SPAWN_WINDOW = 40;
  /**
   * What the child's original request says about the turn that is running. Only the request whose target is `thread-start` on this exact child (the events are read from the child; a payload that names another thread is refused) is the spawn input; a first accepted input proves nothing. Bounded, and
   * a window that may have missed events is `incomplete`.
   */
  const readSpawnInput = async (threadId: string, accepted: { requestId: string } | null): Promise<SpawnInput> => {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested", "client/turn/rejected", "turn/input/accepted"], order: "asc", limit: String(SPAWN_WINDOW) });
    const whole = events.length < SPAWN_WINDOW;
    const start = events.find((event) => event.type === "client/turn/requested" && z.object({ target: z.object({ kind: z.literal("thread-start") }), threadId: z.literal(threadId).optional(), requestId: z.string() }).safeParse(event.data).success);
    if (!start) {
      // The request may simply not be visible yet: its absence clears the wait only when complete history shows an ordinary accepted request after it.
      const ordinary = events.some((event) => event.type === "turn/input/accepted");
      return whole ? (ordinary ? "terminal" : "pending-unconfirmed") : "incomplete";
    }
    const requestId = (start.data as { requestId: string }).requestId;
    if (accepted && requestId === accepted.requestId) return "match";
    const refused = events.some((event) => event.type === "client/turn/rejected" && z.object({ requestId: z.literal(requestId) }).safeParse(event.data).success);
    const taken = events.some((event) => event.type === "turn/input/accepted" && z.object({ clientRequestId: z.literal(requestId) }).safeParse(event.data).success);
    if (refused || taken) return "terminal";
    return whole ? "pending" : "incomplete";
  };
  const active = (thread: Pick<Thread, "status" | "runtime" | "archivedAt" | "deletedAt">) => thread.status === "active" && thread.runtime.displayStatus === "active" && thread.archivedAt == null && thread.deletedAt == null;
  const attributionOf = (taskId: string, snapshot: Snapshot, claim: { task_id: string; turn_id: string } | undefined, spawn: SpawnEvidence | undefined, worker: boolean): LinkAttribution => {
    const thread = snapshot.thread;
    if (!snapshot.known) return "unknown";
    if (!thread || thread.archivedAt != null || thread.deletedAt != null) return "idle";
    // An attached child that is not executing yet is protected while its own original request is still pending, before any accepted turn.
    if (!active(thread)) return worker && spawn?.tasks.has(taskId) && (spawn.input === "pending" || spawn.input === "pending-unconfirmed" || spawn.input === "incomplete") ? (spawn.input === "pending" || (spawn.input === "pending-unconfirmed" && (thread.queuedWork === "waiting" || thread.status === "starting" || thread.status === "pending")) ? "pending-confirmed" : "pending") : "idle";
    if (snapshot.turnId === null) return "unknown";
    if (snapshot.claimKey === null) return "none";
    if (claim?.turn_id === snapshot.claimKey) return claim.task_id === taskId ? "attributed" : "elsewhere";
    // A stop written for this very turn supersedes every earlier automatic attribution of it (a marker, a spawn input), whichever card it names.
    if (claim?.turn_id === `stopped:${snapshot.claimKey}`) return "none";
    if (snapshot.dispatchUnavailable || snapshot.dispatchMissing) return "unknown";
    if (snapshot.dispatchTaskId !== null) return snapshot.dispatchTaskId === taskId ? "attributed" : "elsewhere";
    if (!spawn || !worker) return "none";
    if (spawn.tasks.has(taskId)) return spawn.input === "match" ? "attributed" : spawn.input === "terminal" ? "none" : "unknown";
    return spawn.input === "match" ? "elsewhere" : "none";
  };
  return {
    /**
     * The typed active background rows of these threads, each joined to the card its origin turn was positively on. A thread whose timeline cannot be read is `readable: false`: it is incomplete
     * evidence, never an empty list. Occupancy only; nothing here changes the activity state.
     */
    async background(threadIds: readonly string[]): Promise<Map<string, BackgroundView>> {
      const views = new Map<string, BackgroundView>();
      await Promise.all([...new Set(threadIds)].map(async (id) => {
        const revision = lifecycleRevision(bb, id);
        const focus = focusRevision(bb, id);
        try {
          const thread = (await reads.limit(() => bb.sdk.threads.list({ threadIds: [id], limit: 1, includeHidden: true })))[0];
          if (!thread || thread.id !== id) throw new Error("Thread observation unavailable");
          if (thread.archivedAt != null || thread.deletedAt != null) { views.set(id, { readable: true, revision, focusRevision: focus, complete: true, liveCount: 0, unrepresentedCount: 0, terminal: new Set(), rows: [] }); return; }
          if (![thread.activity.activeBackgroundCommandCount, thread.activity.activeBackgroundAgentCount, thread.activity.activeWorkflowCount].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error("Background counts unavailable");
          const liveCount = thread.activity.activeBackgroundCommandCount + thread.activity.activeBackgroundAgentCount + thread.activity.activeWorkflowCount;
          if (!Number.isSafeInteger(liveCount) || liveCount < 0) throw new Error("Background counts unavailable");
          const { rows, complete } = await reads.backgroundRows.get(JSON.stringify([id, revision]), () => reads.limit(() => readBackgroundRows(id)));
          const unrepresentedCount = Math.max(0, thread.activity.activeBackgroundCommandCount - rows.filter(row => row.kind === "command").length) + Math.max(0, thread.activity.activeWorkflowCount - rows.filter(row => row.kind === "workflow").length) + thread.activity.activeBackgroundAgentCount;
          const resolved: BackgroundView["rows"] = [];
          if (rows.length) {
            let history: AcceptedRecord[] | undefined;
            try { history = await reads.acceptedHistory.get(JSON.stringify([id, revision]), () => reads.limit(() => readAcceptedHistory(id))); } catch { history = undefined; }
            const claim = db.prepare<[string], { task_id: string; turn_id: string }>("SELECT task_id, turn_id FROM task_activity_claims WHERE thread_id=?").get(id);
            for (const row of rows) {
              const accepted = history?.find((record) => record.turnId === row.turnId);
              if (!accepted) { resolved.push({ ...row, focus: "unknown", explicit: false, stopped: false }); continue; }
              const key = JSON.stringify([accepted.turnId, accepted.requestId]);
              // Only a claim or stop written for this very turn speaks for it; the current foreground claim is never proof for an older turn.
              if (claim?.turn_id === key) { resolved.push({ ...row, focus: claim.task_id, explicit: true, stopped: false }); continue; }
              // A stop of that turn supersedes every earlier automatic attribution of it.
              if (claim?.turn_id === `stopped:${key}`) { resolved.push({ ...row, focus: null, explicit: false, stopped: true }); continue; }
              if (accepted.requestId === null) { resolved.push({ ...row, focus: null, explicit: false, stopped: false }); continue; }
              try {
                const dispatched = await reads.dispatches.get(JSON.stringify([id, accepted.seq, accepted.turnId, accepted.requestId]), () => reads.limit(() => readDispatch(id, { seq: accepted.seq, turnId: accepted.turnId, claimKey: key, requestId: accepted.requestId! })));
                resolved.push({ ...row, focus: dispatched, explicit: false, stopped: false });
              } catch { resolved.push({ ...row, focus: "unknown", explicit: false, stopped: false }); }
            }
          }
          // A turn with no card identity on a session attached to one open card is that card's work, for a command begun under that attachment. An unreadable origin stays unknown.
          if (resolved.some((row) => row.focus === null && !row.stopped)) {
            const attached = db.prepare<[string], { task_id: string; attached_at: string }>(`SELECT x.task_id, x.attached_at FROM task_threads x JOIN tasks t ON t.id=x.task_id
              WHERE x.thread_id=? AND ${workerAttachmentSql("x")} AND t.archived_at IS NULL AND NOT ${isClosedIn("t")} LIMIT 2`).all(id);
            const sole = attached.length === 1 ? attached[0]! : null;
            if (sole) for (const row of resolved)
              if (row.focus === null && !row.stopped && row.startedAt !== undefined && Date.parse(sole.attached_at) <= row.startedAt) row.focus = sole.task_id;
          }
          // Exact terminal evidence is read only when the window does not cover the thread: a row that dropped out of a bounded window is not thereby ended.
          let terminal: string[] = [];
          if (!complete && liveCount > 0) terminal = await reads.backgroundTerminal.get(JSON.stringify([id, revision]), () => reads.limit(() => readTerminalItems(id)));
          views.set(id, { readable: true, revision, focusRevision: focus, complete, liveCount, unrepresentedCount, terminal: new Set(terminal), rows: resolved });
        } catch { views.set(id, { readable: false, revision, focusRevision: focus, complete: false, terminal: new Set(), rows: [] }); }
      }));
      return views;
    },
    async start(taskId: string, threadId: string): Promise<void> {
      const workerLink = () => db.prepare<[string, string], Record<string, unknown>>(
        `SELECT * FROM task_threads WHERE task_id=? AND thread_id=? AND ${workerAttachmentSql("task_threads")}`,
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
        if (JSON.stringify(workerLink()) !== JSON.stringify(link)) throw new Error("The worker attachment changed");
        db.prepare("INSERT INTO task_activity_claims(thread_id, task_id, turn_id) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET task_id=excluded.task_id, turn_id=excluded.turn_id").run(threadId, taskId, turnId);
        db.prepare("INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (?)").run(taskId);
      });
      advanceFocusRevision(bb, threadId);
      invalidate(threadId);
    },
    async stop(taskId: string, threadId: string): Promise<void> {
      const workerLink = () => db.prepare<[string, string], Record<string, unknown>>(`SELECT * FROM task_threads WHERE task_id=? AND thread_id=? AND ${workerAttachmentSql("task_threads")}`).get(taskId, threadId);
      const link = workerLink();
      if (!link) throw new Error("An attached worker is required");
      if (!active(await bb.sdk.threads.get({ threadId }))) throw new Error("Thread is not actively executing");
      const readClaim = () => db.prepare<[string], { task_id: string; turn_id: string }>("SELECT task_id, turn_id FROM task_activity_claims WHERE thread_id=?").get(threadId);
      const previous = readClaim();
      if (previous && previous.task_id !== taskId) return;
      const turnId = await latestTurn(threadId);
      if (!turnId) throw new Error("Current turn identity is unavailable");
      if (!active(await bb.sdk.threads.get({ threadId }))) throw new Error("Thread is not actively executing");
      if (await latestTurn(threadId) !== turnId) throw new Error("Current turn changed");
      const current = readClaim();
      if (current?.task_id !== previous?.task_id || current?.turn_id !== previous?.turn_id) return;
      store.transaction(() => {
        if (JSON.stringify(workerLink()) !== JSON.stringify(link)) throw new Error("The worker attachment changed");
        db.prepare("INSERT INTO task_activity_claims(thread_id, task_id, turn_id) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET task_id=excluded.task_id, turn_id=excluded.turn_id").run(threadId, taskId, `stopped:${turnId}`);
      });
      advanceFocusRevision(bb, threadId);
      invalidate(threadId);
    },
    /** Drops the shared reads of these threads, so the next sample asks the host again. */
    forget(threadIds: readonly string[]): void {
      for (const threadId of threadIds) invalidate(threadId);
    },
    queued(taskId: string, threadId: string, queueId: string): void {
      db.prepare("INSERT OR IGNORE INTO task_activity_queue(thread_id, queue_id, task_id) VALUES (?, ?, ?)").run(threadId, queueId, taskId);
      // A queue sample taken before this row existed must not be used to delete it.
      reads.queues.delete(threadId);
    },
    async metadata(taskIds: readonly string[], discoveryComplete = true, prefetchedLinks?: ReturnType<typeof store.tasks.listTaskThreadsForTasks>, samples?: OccupancySample[], readTasks?: () => ReturnType<typeof store.tasks.listTaskActivity>): Promise<Map<string, TaskActivity>> {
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
      // The explicit-focus generation each thread had before any read began: a claim or stop written after this makes the attribution stale.
      const focusRevisions = new Map(threadIds.map(id => [id, focusRevision(bb, id)]));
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
        snapshots.set(id, { thread: result.status === "fulfilled" ? result.value.thread : null, known: result.status === "fulfilled", turnId: null, claimKey: null, requestId: null, dispatchTaskId: null, interactionIds: [], dispatchUnavailable: false, dispatchMissing: false, pending: false, queue: new Set(), capacity: null, complete: result.status === "fulfilled" });
      });
      if (samples) for (const link of links) {
        const snapshot = snapshots.get(link.threadId)!;
        samples.push({ link, thread: snapshot.thread, revision: revisions.get(link.threadId)!, focusRevision: focusRevisions.get(link.threadId)!, attribution: "unknown", readFailed: !snapshot.known });
        // A list can be partial; an omitted ID does not prove a session absent.
        if (!snapshot.thread) { snapshot.known = false; snapshot.complete = false; }
      }
      const claims = new Map(threadIds.length ? db.prepare<string[], { thread_id: string; task_id: string; turn_id: string }>(`SELECT thread_id, task_id, turn_id FROM task_activity_claims WHERE thread_id IN (${threadIds.map(() => "?").join(",")})`).all(...threadIds).map((row) => [row.thread_id, row] as const) : []);
      // Attached Spawn Gate attempts name the card a child was started for; only their original spawn request can attribute the child's first turn without a dispatch marker.
      const spawns = new Map<string, SpawnEvidence>();
      if (samples && threadIds.length) for (const row of db.prepare<string[], { task_id: string; thread_id: string; parent_thread_id: string; bb_project_id: string; detached_lead: number }>(`SELECT a.task_id, a.thread_id, a.parent_thread_id, a.bb_project_id,
        CASE WHEN a.role='lead' AND s.origin='auto_unassigned' THEN 1 ELSE 0 END AS detached_lead
        FROM active_card_gate_attempts a LEFT JOIN scheduled_starts s ON s.launch_id=a.launch_id
        WHERE a.state='attached' AND a.thread_id IN (${threadIds.map(() => "?").join(",")})`).all(...threadIds)) {
        const thread = snapshots.get(row.thread_id)?.thread;
        if (!thread || (thread.parentThreadId !== row.parent_thread_id && !(row.detached_lead && thread.parentThreadId === null)) || thread.projectId !== row.bb_project_id) continue;
        const evidence = spawns.get(row.thread_id) ?? { tasks: new Set<string>(), input: null };
        evidence.tasks.add(row.task_id);
        spawns.set(row.thread_id, evidence);
      }
      const work = [...snapshots.entries()].filter(([, snapshot]) => snapshot.thread && snapshot.thread.archivedAt == null && snapshot.thread.deletedAt == null);
      const worker = async () => {
        for (let item = work.shift(); item; item = work.shift()) {
          const [id, snapshot] = item;
          const executing = active(snapshot.thread!);
          // Each read is shared (in flight and for a short TTL) and goes through the global read limiter; one failure never discards the others.
          const [accepted, pending, queue, capacity] = await Promise.allSettled([
            executing ? reads.accepted.get(acceptedKey(id), () => reads.limit(() => readAccepted(id))) : null,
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
            catch (error) {
              // For the general badge a request not found stays the markerless reading it always was; occupancy treats it as incomplete evidence.
              if (error instanceof MissingRequest) snapshot.dispatchMissing = true; else snapshot.dispatchUnavailable = true;
            }
            const evidence = spawns.get(id);
            const explicit = claims.get(id)?.turn_id === turn.claimKey;
            if (evidence && !explicit && snapshot.dispatchTaskId === null && !snapshot.dispatchUnavailable && !snapshot.dispatchMissing) {
              try { evidence.input = await reads.spawnInputs.get(JSON.stringify([id, lifecycleRevision(bb, id), turn.seq, turn.requestId]), () => reads.limit(() => readSpawnInput(id, request))); }
              catch { evidence.input = "incomplete"; }
            }
          } else {
            // No accepted turn to compare with (the child is idle or queued, or its first turn is not accepted yet): the original request's own state is read on its own.
            const evidence = spawns.get(id);
            if (evidence) {
              try { evidence.input = await reads.spawnInputs.get(JSON.stringify([id, lifecycleRevision(bb, id), "initial"]), () => reads.limit(() => readSpawnInput(id, null))); }
              catch { evidence.input = "incomplete"; }
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_SDK_READS, work.length) }, worker));
      for (const row of queues) {
        const snapshot = snapshots.get(row.thread_id);
        if (snapshot?.complete && snapshot.thread && !snapshot.queue.has(row.queue_id))
          db.prepare("DELETE FROM task_activity_queue WHERE thread_id=? AND queue_id=?").run(row.thread_id, row.queue_id);
      }
      // Roles can change while a host read is pending. Qualify against the current saved link.
      const assignments = new Map(db.prepare<string[], { id: string; worker: number; parent: number }>(
        `SELECT id, ${workerAttachmentSql("task_threads")} AS worker, ${parentAttachmentSql("task_threads")} AS parent
         FROM task_threads WHERE task_id IN (${placeholders})`,
      ).all(...ids).map(row => [row.id, row]));
      // Occupancy only: which links are positively on this card's work in the turn now running. The general activity state below keeps its own, wider rule.
      if (samples) for (const sample of samples) {
        const snapshot = snapshots.get(sample.link.threadId)!;
        sample.turnIdentifiable = snapshot.claimKey !== null;
        const worker = Boolean(assignments.get(sample.link.id)?.worker);
        sample.attribution = attributionOf(sample.link.taskId, snapshot, claims.get(sample.link.threadId), spawns.get(sample.link.threadId), worker);
      }
      const capacityThreads = threadIds.filter(threadId => snapshots.get(threadId)?.capacity != null);
      const attachmentsPerThread = new Map(capacityThreads.length ? db.prepare<string[], { thread_id: string; links: number }>(
        `SELECT thread_id, count(*) AS links FROM task_threads WHERE thread_id IN (${capacityThreads.map(() => "?").join(",")}) GROUP BY thread_id`,
      ).all(...capacityThreads).map(row => [row.thread_id, row.links]) : []);
      // Read after the host reads, so a status changed meanwhile counts. A caller that needs the same rows passes its reader.
      const taskData = readTasks?.() ?? store.tasks.listTaskActivity(ids);
      // One read per project of the batch, kept only for this call.
      const projects = new Map<string, ReturnType<typeof store.tasks.getProject>>();
      const projectOf = (projectId: string) => {
        if (!projects.has(projectId)) projects.set(projectId, store.tasks.getProject(projectId));
        return projects.get(projectId);
      };
      // The pauses that make a card Paused: applied, not run out, not a wait on a predecessor, and only on a card with no
      // open predecessor (the Blocked marker's rule): Blocked is its own state. The first reason explains the Paused state.
      const pauseReasons = new Map<string, string>();
      for (const row of db.prepare<(string | number)[], { task_id: string; reason: string }>(`SELECT p.task_id, p.reason FROM task_pauses p WHERE p.task_id IN (${placeholders}) AND p.applied=1 AND ${livePauseSql("p")} AND p.signal<>'held'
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
        return [id, evaluateTaskActivity({ sessions, hasWorked: history.has(id), terminal: status !== undefined && isClosed(projectOf(task!.projectId) ?? {}, status), paused: pauseReasons.has(id), pauseReason: pauseReasons.get(id), inactiveSessions, tasksInWork: tasksInWork.get(id), complete: discoveryComplete && taskLinks.every((link) => snapshots.get(link.threadId)?.complete && !snapshots.get(link.threadId)?.dispatchUnavailable) })];
      }));
    },
  };
}
