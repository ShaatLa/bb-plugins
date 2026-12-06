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

/** The sentence that says what happened to the manager's notice of a saved scope change. */
export function noticeSentence(notice: ScopeNotice): string {
  if (notice.outcome === "told") return `The project manager ${notice.recipient} was told.`;
  if (notice.outcome === "disabled") return "The manager was not told: the project turned these notices off; the change is logged on the card.";
  if (notice.outcome === "failed") return `Telling the project manager ${notice.recipient ?? "of this project"} failed (${notice.reason}); the change is logged on the card.`;
  return "This project has no live manager; the change is logged on the card.";
}

/**
 * A `scope` change of an approved plan was saved. Tells the project's manager once (no retry, no outbox: the caller reports the
 * outcome and the card keeps the record), writes the card comment and the log line, and returns what happened to the notice.
 */
export async function noticeScopeChange(bb: BbPluginApi, store: TasksApiStore, input: SaveTaskPlanInput, change: { approved: number }): Promise<ScopeNotice> {
  const task = store.tasks.getTask(input.taskId)!;
  const db = bb.storage.database();
  const by = input.author.threadId ?? input.author.name;
  const summary = safe(input.summary, 300, "plan summary");
  const target = input.op === "section" ? safe(input.section, 200, "plan target") : input.op === "fragment" ? safe(input.find, 200, "plan target") : input.op === "restore" ? `v${input.restoreVersion}` : null;
  const attempt = input.op === "batch" ? `batch, ${input.edits.length} edits` : `${input.op}${target ? `, ${target}` : ""}`;
  let notice: ScopeNotice;
  try {
    // The project's switch comes first: with it off there is no manager lookup and no delivery.
    const off = store.tasks.getProject(task.projectId)?.notifyManagerOnPlanScopeChange === "off";
    const manager = off ? null : await liveManager(bb, db, task.projectId);
    if (!manager) notice = { recipient: null, outcome: "disabled" };
    else if (manager.state === "none") notice = { recipient: null, outcome: "none" };
    else if (manager.state === "gone") notice = { recipient: manager.threadId ?? null, outcome: "gone" };
    else {
      const text = [
        `${task.key} · a scope change of the approved plan v${change.approved} was saved`,
        "",
        `${by} changed the scope of the approved and frozen plan of ${task.key}: ${summary} (${attempt}). The plan went back to draft: the review is a full one${store.tasks.getProject(task.projectId)?.overview === "on" ? ", and the Overview is updated after the approval" : ""}. The change is logged on the card.`,
        `Plan: ${taskPlanMarkdownLink(task.key)}`,
      ].join("\n");
      const receipt = await deliverWithReceipt(bb, manager.threadId!, text, `<!-- work-board-plan-scope:${createUlid()} -->`, { fresh: true });
      const told = receipt.outcome === "appended" || receipt.outcome === "queued" || receipt.outcome === "inline";
      notice = told ? { recipient: manager.threadId!, outcome: "told" } : { recipient: manager.threadId!, outcome: "failed", reason: "error" in receipt ? receipt.error : "delivery not confirmed" };
    }
  } catch (error) {
    notice = { recipient: managerOf(db, task.projectId) ?? null, outcome: "failed", reason: errorMessage(error) };
  }
  const line = `Scope change saved on approved plan v${change.approved} by ${by}: ${summary} (${attempt}). Manager: ${notice.recipient ?? "none"} · ${notice.outcome === "failed" ? `failed: ${notice.reason}` : notice.outcome}${notice.outcome === "disabled" ? " (manager was not told: the project turned these notices off)" : ""}`;
  store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: line });
  bb.realtime.publish("comments:changed", { taskId: task.id });
  if (notice.outcome === "failed") bb.log.warn(`${task.key}: ${line}`);
  else bb.log.info(`${task.key}: ${line}`);
  return notice;
}
