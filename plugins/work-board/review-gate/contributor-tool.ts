import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { createGitSyncStore } from "../git-sync/store";
import { parsePrUrl, prIdentity } from "../shared/git-sync";
import { declarePrContributor } from "./authors";

export const PR_CONTRIBUTOR_TOOL = "work_board_pr_contributor_add";

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/**
 * Optional native tool: the calling thread records its own contribution to a card's linked PR, so it is no longer an independent reviewer of that PR.
 * The thread is the host's per-call `ctx.threadId` (the Slots pattern); there is no actor or target argument, and no CLI or RPC does this, because those
 * carry a thread id the caller chooses. The host knows the thread; Work Board still rechecks the card, link and attachment in the write transaction.
 */
export function registerPrContributorTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  const links = createGitSyncStore(db);
  const write = db.transaction((taskId: string, projectId: string, identity: string, threadId: string): { refusal?: string; added?: boolean } => {
    const task = store.tasks.getTask(taskId);
    if (!task || task.projectId !== projectId) return { refusal: "the card changed while the thread was read; retry" };
    if (!store.tasks.getTaskThreadByThreadId(task.id, threadId)) return { refusal: `this thread is not attached to ${task.key}; attach it first (bb work-board attach ${task.key})` };
    if (!links.links(task.id).some((link) => prIdentity(link) === identity && !link.excluded)) return { refusal: `${task.key} has no current link to that PR; link it first with bb work-board pr link` };
    return { added: declarePrContributor(db, task.projectId, identity, threadId) };
  });
  bb.agents.registerTool({
    name: PR_CONTRIBUTOR_TOOL,
    description: "Optional: record that this thread contributed to the PR linked to a Work Board card, so it no longer counts as an independent reviewer of that PR at Done. Declares only the calling thread; the thread must be attached to the card and the PR linked to it.",
    parameters: z.object({ key: z.string().min(1).describe("Card key, e.g. ABC-12"), url: z.string().min(1).describe("Full GitHub PR URL linked to the card") }).strict(),
    async execute(params, ctx) {
      const threadId = typeof ctx?.threadId === "string" ? ctx.threadId : "";
      if (!/^thr_/.test(threadId)) return refuse("no calling thread context; nothing was recorded");
      let identity: string;
      try { identity = prIdentity(parsePrUrl(params.url)); } catch { return refuse("url must be a full GitHub pull request URL"); }
      const task = store.tasks.getTaskByKey(params.key) ?? store.tasks.getTask(params.key);
      if (!task) return refuse(`task ${params.key} not found`);
      let thread;
      try { thread = await bb.sdk.threads.get({ threadId }); }
      catch (error) { return refuse(typeof error === "object" && error && "code" in error && error.code === "thread_not_found" ? "this thread is not known to bb; nothing was recorded" : "could not read this thread; retry"); }
      const linked = store.tasks.getProject(task.projectId)?.linkedBbProjectId;
      if (linked && thread.projectId !== linked) return refuse(`this thread does not belong to the bb project of ${task.key}`);
      const result = write(task.id, task.projectId, identity, threadId);
      if (result.refusal) return refuse(result.refusal);
      return `${threadId} ${result.added ? "recorded as a contributor of" : "was already a contributor of"} ${identity.replace(/^github:github\.com:/, "")} for ${task.key}.`;
    },
  });
}
