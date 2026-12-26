import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createComment, type TasksApiStore } from "../api";
import { evidenceSchema } from "../shared/contract";
import { isActiveRole, sessionRoleCatalog } from "../session-roles/catalog";
import { errorMessage } from "../shared/errors";

export const REVIEW_TOOL = "work_board_review";

const parameters = z.strictObject({
  key: z.string().min(1).describe("Card key"),
  head: z.string().regex(/^[0-9a-fA-F]{40}$/).describe("Reviewed commit, full SHA"),
  verdict: z.enum(["approve", "changes"]),
  body: z.string().refine((value) => value.trim().length > 0, "must not be blank").describe("Review Markdown"),
  pr: z.number().int().positive().optional(),
  lens: z.string().min(1).optional().describe("Review direction"),
});

const refuse = (text: string) => ({ content: [{ type: "text" as const, text: `${text}; nothing was recorded` }], isError: true });

/** A reviewer's own verdict. The author is the host's calling thread; no input can name another one. */
export function registerReviewTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  bb.agents.registerTool({
    name: REVIEW_TOOL,
    description: "Card reviewer: record your own review verdict. To record for another session use `bb work-board comment KEY --kind review --thread thr_…`.",
    parameters,
    async execute(raw, ctx) {
      const caller = ctx?.threadId;
      if (!caller?.startsWith("thr_")) return refuse("No calling thread context");
      const parsed = parameters.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return refuse(`Invalid input ${issue?.path.join(".") ?? ""}: ${issue?.message ?? ""}`);
      }
      const { key, body, ...fields } = parsed.data;
      let committed: { key: string; commentId: string } | undefined;
      let head = fields.head;
      try {
        const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
        if (!task) return refuse(`Card ${key} was not found`);
        // Read on every call: a listed tool does not prove the role.
        const role = store.tasks.getTaskThreadByThreadId(task.id, caller)?.role;
        if ((role !== "review" && role !== "critic") || !isActiveRole(sessionRoleCatalog(db, task.projectId), role))
          return refuse(`Only this card's reviewer (role review or critic) can use this tool; otherwise run \`bb work-board comment ${task.key} --kind review --head SHA --verdict approve|changes --body-file PATH\``);
        const evidence = evidenceSchema.parse({ kind: "review", thread: caller, ...fields });
        if (evidence.kind === "review") head = evidence.head;
        await createComment(bb, store, {
          taskId: task.id,
          kind: "agent",
          authorName: `agent (${caller})`,
          presetName: null,
          threadId: caller,
          recordedByThread: caller,
          body,
          evidence,
          notify: false,
          awaitDelivery: false,
          onCommit: (comment) => { committed = { key: task.key, commentId: comment.id }; },
        });
      } catch (error) {
        if (!committed) return refuse(errorMessage(error));
        // The verdict is saved; an error would invite a second record.
        bb.log.warn(`Review ${committed.commentId} of ${committed.key} was saved; a later step failed: ${errorMessage(error)}`);
      }
      return JSON.stringify({ ...committed!, head, verdict: fields.verdict, recordedByThread: caller });
    },
  });
}
