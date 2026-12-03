import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { errorMessage } from "../shared/errors";
import { isSideChatShapedThread } from "../shared/side-chat";
import { notifyThread } from "../steer";
import type { LeadTransfer } from "./service";

/**
 * After the commit that handed a lead over: tell the former lead's session, once, when the host still shows it live. This is the host's
 * state at one moment, so it only decides whether to send: archived, deleted, failed, stopping or unreadable sessions are skipped, and a former
 * lead made current again before the send gets nothing. A failure never undoes the transfer, is not retried, and is logged on the card.
 */
export async function noticeFormerLead(bb: BbPluginApi, store: TasksStore, transfer: LeadTransfer): Promise<void> {
  try {
    const thread = await bb.sdk.threads.get({ threadId: transfer.previousThreadId }).catch(() => null);
    if (!thread || thread.archivedAt != null || thread.deletedAt != null || thread.status === "stopping" || thread.status === "error" || isSideChatShapedThread(thread)) return;
    const stale = () => {
      const link = store.getTaskThreadByThreadId(transfer.taskId, transfer.previousThreadId);
      return !(link && link.role === "lead" && link.historicalLead);
    };
    await notifyThread(bb, transfer.previousThreadId, () => `${transfer.taskKey}: @thread:${transfer.successorThreadId} is now the lead of this card. You no longer hold the lead role on it; your attachment stays as a former lead.`, () => !stale());
  } catch (error) {
    bb.log.warn(`Could not tell the former lead ${transfer.previousThreadId} of ${transfer.taskKey}: ${errorMessage(error)}`);
    store.createComment({ taskId: transfer.taskId, kind: "system", authorName: "Work Board", body: `The former lead @thread:${transfer.previousThreadId} could not be told that @thread:${transfer.successorThreadId} replaced it (${errorMessage(error)})` });
    bb.realtime.publish("comments:changed", { taskId: transfer.taskId });
  }
}
