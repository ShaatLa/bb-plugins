import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { activeLeadOf } from "../plan-exemption/service";
import { threadUnavailable } from "../lifecycle/thread-links";
import { assertSessionDeliverable, isDefiniteSendFailure, serialPerThread, withPluginHeader } from "../steer";
import { consumeManagerGrant } from "../manager-grants/grants";
import { decisionBody, decisionHash } from "./tool";
import { currentManagerGrantAuthority } from "../manager-grants/authority";

type Delivery = { outcome: "sent" | "no_lead" | "recipient_unavailable" | "failed" | "skipped"; targetThreadId: string | null; reason: string | null };
const skipped: Delivery = { outcome: "skipped", targetThreadId: null, reason: null };

async function deliver(bb: BbPluginApi, taskId: string, key: string, body: string, actor: string | null): Promise<Delivery> {
  const targetThreadId = activeLeadOf(bb.storage.database(), taskId);
  if (!targetThreadId) return { outcome: "no_lead", targetThreadId: null, reason: null };
  if (targetThreadId === actor) return { outcome: "skipped", targetThreadId, reason: "The manager is the lead" };
  return serialPerThread(targetThreadId, async () => {
    try {
      const thread = await bb.sdk.threads.get({ threadId: targetThreadId });
      if (threadUnavailable(thread) || thread.status === "stopping" || activeLeadOf(bb.storage.database(), taskId) !== targetThreadId)
        return { outcome: "recipient_unavailable", targetThreadId, reason: "The lead is unavailable" };
      try { await assertSessionDeliverable(bb, targetThreadId, thread); }
      catch { return { outcome: "recipient_unavailable", targetThreadId, reason: "The lead environment is unavailable" }; }
      const current = await bb.sdk.threads.get({ threadId: targetThreadId });
      if (threadUnavailable(current) || current.status === "stopping" || activeLeadOf(bb.storage.database(), taskId) !== targetThreadId)
        return { outcome: "recipient_unavailable", targetThreadId, reason: "The lead is unavailable" };
      try {
        await bb.sdk.threads.send({ threadId: targetThreadId, originPluginId: bb.pluginId, input: [{ type: "text", text: withPluginHeader(bb.pluginId, `Decision on ${key}:\n${body}`), mentions: [] }], mode: "queue-if-active" });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { outcome: "failed", targetThreadId, reason: isDefiniteSendFailure(error) ? detail : `Delivery unconfirmed: ${detail}` };
      }
      return { outcome: "sent", targetThreadId, reason: null };
    } catch (error) { return { outcome: typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found" ? "recipient_unavailable" : "failed", targetThreadId, reason: error instanceof Error ? error.message : String(error) }; }
  });
}

export async function writeDecision(bb: BbPluginApi, store: TasksApiStore, input: { taskId: string; authorization?: string; owner: boolean } & ({ operation: "create"; body: string } | { operation: "set"; commentId: string; decision: boolean })) {
  const db = bb.storage.database();
  const attempt = randomUUID();
  const pending = (id: string) => db.prepare("INSERT INTO decision_deliveries(comment_id,attempt,payload) VALUES (?,?,?) ON CONFLICT(comment_id) DO UPDATE SET attempt=excluded.attempt,payload=excluded.payload").run(id, attempt, JSON.stringify({ outcome: "pending", targetThreadId: null, reason: null }));
  const result = store.transaction(() => {
    const task = store.tasks.getTask(input.taskId);
    if (!task) throw new Error("Task not found");
    const pendingReportId = db.prepare<[string], {pending_report_id: string | null}>("SELECT pending_report_id FROM tasks WHERE id=?").get(task.id)?.pending_report_id ?? null;
    const manager = currentManagerGrantAuthority(db, task.projectId);
    if (!input.owner && !manager) throw new Error("Manager or owner authorization required");
    if (input.operation === "create") {
      const body = decisionBody(input.body);
      const actor = input.owner ? null : consumeManagerGrant(db, input.authorization, task.projectId, { kind: "decision_create", taskId: task.id, bodyHash: decisionHash(body), managerRevision: manager!.revision }, "work_board_authorize_decision");
      const comment = store.tasks.createComment({ taskId: task.id, kind: actor ? "agent" : "user", authorName: actor ?? "You", threadId: actor, body });
      db.prepare("UPDATE comments SET decision=1 WHERE id=?").run(comment.id);
      pending(comment.id);
      return { task, comment: store.tasks.getComment(comment.id)!, actor, pendingReportId, changed: true, notify: true };
    }
    const comment = store.tasks.getComment(input.commentId);
    if (!comment || comment.taskId !== task.id) throw new Error("Comment not found on this task");
    if (comment.kind === "system" || comment.evidence) throw new Error("System and evidence comments cannot be marked as decisions");
    const prior = comment.decision === true;
    const actor = input.owner ? null : consumeManagerGrant(db, input.authorization, task.projectId, { kind: "decision_set", taskId: task.id, commentId: comment.id, decision: input.decision, prior, managerRevision: manager!.revision }, "work_board_authorize_decision");
    if (prior === input.decision) return { task, comment, actor, pendingReportId, changed: false, notify: false };
    db.prepare("UPDATE comments SET decision=? WHERE id=?").run(input.decision ? 1 : 0, comment.id);
    db.prepare("DELETE FROM decision_deliveries WHERE comment_id=?").run(comment.id);
    if (input.decision) pending(comment.id);
    return { task, comment: store.tasks.getComment(comment.id)!, actor, pendingReportId, changed: true, notify: input.decision };
  });
  if (result.changed) publishCommentsChanged(bb, result.task.id);
  const delivery = result.notify ? await deliver(bb, result.task.id, result.task.key, result.comment.body, result.actor) : skipped;
  if (result.notify) {
    const saved = store.transaction(() => {
      const updated = db.prepare("UPDATE decision_deliveries SET payload=? WHERE comment_id=? AND attempt=?").run(JSON.stringify(delivery), result.comment.id, attempt);
      const cleared = updated.changes && delivery.outcome === "sent" && result.pendingReportId
        ? db.prepare("UPDATE tasks SET pending_report_id=NULL WHERE id=? AND pending_report_id=?").run(result.task.id, result.pendingReportId).changes : 0;
      return { updated: updated.changes, cleared };
    });
    if (saved.updated) publishCommentsChanged(bb, result.task.id);
    if (saved.cleared) { const current = store.tasks.getTask(result.task.id); if (current) publishTasksChanged(bb, current.id, current.projectId); }
  }
  return { comment: result.comment, delivery };
}
