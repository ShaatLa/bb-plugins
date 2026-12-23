import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { publishTasksChanged } from "../api";
import { advancePipelines } from "../pipeline/advance";
import { sweepAutoDispatch } from "./auto-dispatch";
import { sweepQueueStarts } from "./executor-start";
import { drainQueueNotices, recoverQueueNotices, retireQueueNotices } from "./notices";
import { sweepIdleReminders } from "./idle-reminder";
import { recoverQueueStarts } from "./queue-starts";
import { sweepStartQueues } from "./start-queue";
import { dropThreadQueues, onQueueChanged, onQueueShifted, onStartQueueAttachmentChanged, START_QUEUE } from "./store";

/** Starts the queue's delivery; the queue itself is written by the store and the queue calls. */
export function registerQueue(bb: BbPluginApi, store: TasksApiStore): () => void {
  const db = bb.storage.database();
  const drain = () => { void drainQueueNotices(bb).catch((error: unknown) => bb.log.warn(`next-card notices failed: ${String(error)}`)); };
  const interrupted = recoverQueueNotices(db);
  if (interrupted) bb.log.warn(`${interrupted} next-card notice(s) were interrupted by a restart; their delivery is unknown and they are not resent`);
  const retired = retireQueueNotices(db);
  if (retired) bb.log.info(`${retired} unsent next-card notice(s) were retired: the manager starts the next card now`);
  drain();
  // A start to a session left `sending` by a restart lost its outcome: it is `unknown`, never sent again by itself, and found by its marker.
  const lost = recoverQueueStarts(db);
  if (lost) bb.log.warn(`${lost} start(s) to a session were interrupted by a restart; their delivery is unknown and they are not resent`);
  bb.background.schedule("queue-scan", "*/10 * * * *", () => {
    return drainQueueNotices(bb);
  });
  // The queues: each head is looked at again on every change and every minute (capacity has no events); a reminder is written at most once per stay.
  const sweepStart = async () => { await sweepStartQueues(bb, (projectId, taskId) => publishTasksChanged(bb, taskId, projectId), Date.now, store); await sweepQueueStarts(bb, store); const planning = advancePipelines(bb, store); if (planning) await planning; await sweepAutoDispatch(bb, store); await sweepIdleReminders(bb, store); };
  const stopChanged = onQueueChanged(() => { void sweepStart(); });
  bb.onDispose(stopChanged);
  // A removal for any reason (closed, review, archived or deleted card or session, a launch) shifts the ranks of cards behind it, in every destination: they all refresh.
  const stopShifted = onQueueShifted((projectId, taskIds) => { for (const taskId of taskIds) publishTasksChanged(bb, taskId, projectId); });
  bb.onDispose(stopShifted);
  // Keep the lifecycle's per-link writes free of additional queries. Look up affected
  // start queue cards once per batch after the link transaction has settled.
  const changedAttachments = new Set<string>();
  const queuedAttachment = db.prepare<[string, string], { found: number }>(
    "SELECT 1 AS found FROM task_queue WHERE thread_id=? AND task_id IN (SELECT value FROM json_each(?)) LIMIT 1",
  );
  let attachmentTimer: ReturnType<typeof setTimeout> | undefined;
  const stopAttachments = onStartQueueAttachmentChanged(db, taskId => {
    changedAttachments.add(taskId);
    if (attachmentTimer !== undefined) return;
    attachmentTimer = setTimeout(() => {
      attachmentTimer = undefined;
      const taskIds = JSON.stringify([...changedAttachments]);
      changedAttachments.clear();
      try {
        if (queuedAttachment.get(START_QUEUE, taskIds)) void sweepStart();
      } catch (error) {
        bb.log.warn(`Start queue could not recheck changed attachments: ${String(error)}`);
      }
    }, 0);
  });
  bb.onDispose(() => { stopAttachments(); clearTimeout(attachmentTimer); });
  bb.background.schedule("start-queue", "* * * * *", sweepStart);
  void sweepStart();
  // A planning step's session that stops is what the pipeline waits for.
  for (const type of ["thread.idle", "thread.failed"] as const) {
    bb.events.on(type, ({ thread }) => {
      if (db.prepare<[string], { one: number }>("SELECT 1 AS one FROM scheduled_starts WHERE step IS NOT NULL AND thread_id=? LIMIT 1").get(thread.id)) void sweepStart();
    });
  }
  // An executor thread that is archived or deleted leaves nobody to work its queue: the cards leave it.
  for (const type of ["thread.archived", "thread.deleted"] as const) {
    bb.events.on(type, ({ thread }) => {
      const cards = db.prepare<[string], { task_id: string; project_id: string }>("SELECT task_id, project_id FROM task_queue WHERE thread_id=?").all(thread.id);
      if (!cards.length) return;
      dropThreadQueues(db, thread.id, type === "thread.archived" ? "thread archived" : "thread deleted");
      for (const card of cards) publishTasksChanged(bb, card.task_id, card.project_id);
    });
  }
  // The listeners this call added, for a caller that outlives them (a test).
  return () => { stopChanged(); stopShifted(); };
}
