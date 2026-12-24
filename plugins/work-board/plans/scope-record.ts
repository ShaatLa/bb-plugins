import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { assertNoSecrets } from "../shared/secret-guard";
import type { SaveTaskPlanInput } from "../shared/contract";

/** Text that goes on the card: one line, short, and never a secret. */
function safe(text: string, max: number, what: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  try { assertNoSecrets(line, what); } catch { return `(withheld: looks like a secret)`; }
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** A `scope` change of an approved plan was saved: the card keeps the record. */
export function recordScopeChange(bb: BbPluginApi, store: TasksApiStore, input: SaveTaskPlanInput, approved: number): void {
  const by = input.author.threadId ?? input.author.name;
  const summary = safe(input.summary, 300, "plan summary");
  const target = input.op === "section" ? safe(input.section, 200, "plan target") : input.op === "fragment" ? safe(input.find, 200, "plan target") : input.op === "restore" ? `v${input.restoreVersion}` : null;
  const attempt = input.op === "batch" ? `batch, ${input.edits.length} edits` : `${input.op}${target ? `, ${target}` : ""}`;
  store.tasks.createComment({ taskId: input.taskId, kind: "system", authorName: "Work Board", body: `Scope change saved on approved plan v${approved} by ${by}: ${summary} (${attempt}).` });
  bb.realtime.publish("comments:changed", { taskId: input.taskId });
}
