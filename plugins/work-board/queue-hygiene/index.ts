import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { errorMessage } from "../shared/errors";
import { serialPerThread } from "../steer";

/**
 * A notice queued on an archived or deleted thread is never read, so Work Board removes its own. Only archival or
 * deletion counts, and it is read again after the queue: a thread unarchived while the sweep waited keeps its rows.
 */
export function registerQueueHygiene(bb: BbPluginApi): void {
  for (const event of ["thread.archived", "thread.deleted"] as const) bb.events.on(event, ({ thread }) => sweep(bb, thread.id));
  // Once per activation: what was already queued on threads that are gone.
  bb.background.service("sweep-gone-queues", {
    async start(signal) {
      try {
        const rows = await bb.sdk.threads.queue.list({ signal });
        const threadIds = new Set(rows.filter((row) => row.originPluginId === bb.pluginId).map((row) => row.threadId));
        for (const threadId of threadIds) {
          if (signal.aborted) return;
          await sweep(bb, threadId);
        }
      } catch (error) {
        if (!signal.aborted) bb.log.warn(`Queue cleanup failed: ${errorMessage(error)}`);
      }
    },
  });
}

/** Never throws: what a failed read or delete leaves behind waits for the next activation. */
function sweep(bb: BbPluginApi, threadId: string): Promise<void> {
  return serialPerThread(threadId, async () => {
    try {
      const rows = (await bb.sdk.threads.queuedMessages.list({ threadId })).filter((row) => row.originPluginId === bb.pluginId);
      if (!rows.length || !(await isGone(bb, threadId))) return;
      for (const row of rows) await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: row.id });
    } catch (error) {
      bb.log.warn(`Queue cleanup of ${threadId} failed: ${errorMessage(error)}`);
    }
  });
}

async function isGone(bb: BbPluginApi, threadId: string): Promise<boolean> {
  try {
    const thread = await bb.sdk.threads.get({ threadId });
    return thread.archivedAt != null || thread.deletedAt != null;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return true;
    throw error;
  }
}
