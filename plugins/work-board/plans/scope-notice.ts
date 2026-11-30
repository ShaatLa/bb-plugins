import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { createUlid } from "../db/store";
import { liveManager } from "../notices/once";
import { managerOf } from "../queue/store";
import { deliverWithReceipt } from "../steer";
import { errorMessage } from "../shared/errors";
import { assertNoSecrets } from "../shared/secret-guard";
import { taskPlanMarkdownLink } from "../shared/task-link";
import type { SaveTaskPlanInput, ScopeNotice } from "../shared/contract";

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** Text that goes on the card and to the manager: one line, short, and never a secret. */
function safe(text: string, max: number, what: string): string {
  const line = oneLine(text);
  try { assertNoSecrets(line, what); } catch { return `(withheld: looks like a secret)`; }
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** The sentence that ends the refusal of a scope change: what actually happened to the notice. */
export function noticeSentence(notice: ScopeNotice): string {
  if (notice.outcome === "told") return `The project manager ${notice.recipient} was told.`;
  if (notice.outcome === "failed") return `Telling the project manager ${notice.recipient ?? "of this project"} failed (${notice.reason}); the attempt is logged on the card.`;
  return "This project has no live manager; the attempt is logged on the card.";
}

/**
 * A scope change of an approved plan was refused (nothing of the plan was written) or accepted after the owner confirmed a newer
 * understanding question. Tells the project's manager once (no retry, no outbox: the caller reports the outcome and the card keeps the
 * record), writes the card comment and the log line, and returns what happened to the notice.
 */
export async function noticeScopeChange(
  bb: BbPluginApi,
  store: TasksApiStore,
  input: SaveTaskPlanInput,
  change: { approved: number; /** Set when the change was accepted: the confirmed understanding question. */ acceptedAfter?: string },
): Promise<ScopeNotice> {
  const task = store.tasks.getTask(input.taskId)!;
  const db = bb.storage.database();
  const by = input.author.threadId ?? input.author.name;
  const summary = safe(input.summary, 300, "plan summary");
  const target = input.op === "section" ? safe(input.section, 200, "plan target") : input.op === "fragment" ? safe(input.find, 200, "plan target") : input.op === "restore" ? `v${input.restoreVersion}` : null;
  const attempt = `${input.op}${target ? `, ${target}` : ""}`;
  const verdict = change.acceptedAfter ? `accepted after ${change.acceptedAfter}` : "refused";
  let notice: ScopeNotice;
  try {
    const manager = await liveManager(bb, db, task.projectId);
    if (manager.state === "none") notice = { recipient: null, outcome: "none" };
    else if (manager.state === "gone") notice = { recipient: manager.threadId ?? null, outcome: "gone" };
    else {
      const text = [
        change.acceptedAfter
          ? `${task.key} · a scope change of the approved plan v${change.approved} was accepted after the owner confirmed ${change.acceptedAfter}`
          : `${task.key} · a scope change of the approved plan v${change.approved} was refused`,
        "",
        change.acceptedAfter
          ? `${by} changed the scope of the approved and frozen plan of ${task.key}: ${summary} (${attempt}). The plan went back to draft and needs a full review. The attempt is logged on the card.`
          : `${by} tried to change the approved and frozen plan of ${task.key}: ${summary} (${attempt}). Nothing was saved. The attempt is logged on the card.`,
        `Plan: ${taskPlanMarkdownLink(task.key)}`,
      ].join("\n");
      const receipt = await deliverWithReceipt(bb, manager.threadId!, text, `<!-- work-board-plan-scope:${createUlid()} -->`, { fresh: true });
      const told = receipt.outcome === "appended" || receipt.outcome === "queued" || receipt.outcome === "inline";
      notice = told ? { recipient: manager.threadId!, outcome: "told" } : { recipient: manager.threadId!, outcome: "failed", reason: "error" in receipt ? receipt.error : "delivery not confirmed" };
    }
  } catch (error) {
    notice = { recipient: managerOf(db, task.projectId) ?? null, outcome: "failed", reason: errorMessage(error) };
  }
  const line = `Scope change ${verdict} on approved plan v${change.approved} by ${by}: ${summary} (${attempt}). Manager: ${notice.recipient ?? "none"} · ${notice.outcome === "failed" ? `failed: ${notice.reason}` : notice.outcome}`;
  store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: line });
  bb.realtime.publish("comments:changed", { taskId: task.id });
  if (notice.outcome === "failed") bb.log.warn(`${task.key}: ${line}`);
  else bb.log.info(`${task.key}: ${line}`);
  return notice;
}

/** The refusal of a scope change, with the true outcome of the notice. */
export async function refuseScopeChange(bb: BbPluginApi, store: TasksApiStore, input: SaveTaskPlanInput, refusal: { message: string }, approved: number) {
  const notice = await noticeScopeChange(bb, store, input, { approved });
  return { ok: false as const, error: { code: "plan_scope" as const, message: `${refusal.message} ${noticeSentence(notice)}`, notice } };
}
