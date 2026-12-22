import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { MAX_AGENT_COMMENT_BYTES } from "../api";
import { assertNoSecrets } from "../shared/secret-guard";
import { currentManagerGrantAuthority, issueManagerGrant } from "../manager-grants/grants";

export const decisionBody = (text: string): string => {
  const body = text.trim();
  if (!body) throw new Error("Decision body is required");
  assertNoSecrets(body, "comment body");
  if (Buffer.byteLength(body, "utf8") > MAX_AGENT_COMMENT_BYTES) throw new Error("Decision exceeds the comment byte limit");
  return body;
};
export const decisionHash = (body: string): string => createHash("sha256").update(body).digest("hex");
const parameters = z.strictObject({ key: z.string().min(1), operation: z.enum(["create", "set"]), body: z.string().optional(), commentId: z.string().optional(), decision: z.boolean().optional() });
const request = z.discriminatedUnion("operation", [
  z.strictObject({ key: z.string().min(1), operation: z.literal("create"), body: z.string() }),
  z.strictObject({ key: z.string().min(1), operation: z.literal("set"), commentId: z.string().min(1), decision: z.boolean() }),
]);

export function registerDecisionAuthorizeTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  bb.agents.registerTool({
    name: "work_board_authorize_decision",
    description: "Manager only: authorize one decision comment write. Pass the returned reference to the decision command.",
    parameters,
    async execute(input, ctx) {
      try {
        const parsed = request.parse(input);
        const task = store.tasks.getTaskByKey(parsed.key) ?? store.tasks.getTask(parsed.key);
        if (!task) throw new Error("Task not found");
        const manager = currentManagerGrantAuthority(db, task.projectId);
        if (!ctx?.threadId || !manager || manager.manager !== ctx.threadId) throw new Error("Only the project manager can authorize a decision");
        const grantRequest = parsed.operation === "create"
          ? { kind: "decision_create" as const, taskId: task.id, bodyHash: decisionHash(decisionBody(parsed.body)), managerRevision: manager.revision }
          : (() => {
              const comment = store.tasks.getComment(parsed.commentId);
              if (!comment || comment.taskId !== task.id) throw new Error("Comment not found on this task");
              if (comment.kind === "system" || comment.evidence) throw new Error("System and evidence comments cannot be marked as decisions");
              return { kind: "decision_set" as const, taskId: task.id, commentId: comment.id, decision: parsed.decision, prior: comment.decision === true, managerRevision: manager.revision };
            })();
        const grant = issueManagerGrant(db, ctx.threadId, task.projectId, "decision_", grantRequest);
        return `Authorization ${grant.reference} expires ${grant.expiresAt}`;
      } catch (error) {
        return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  });
}
