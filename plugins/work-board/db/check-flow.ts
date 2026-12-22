import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { checkFlow } from "../shared/check-flow";
import type { TaskQuestion } from "../shared/contract";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;

/** Rewrites one card's rows from its questions. Call it in the same transaction as every question write. */
export function refreshCheckFlow(db: PluginDatabase, taskId: string): void {
  const rows = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE task_id = ? ORDER BY id").all(taskId);
  const held = checkFlow(rows.map((row) => JSON.parse(row.payload) as TaskQuestion)).held;
  db.prepare<[string]>("DELETE FROM task_question_holds WHERE task_id = ?").run(taskId);
  const insert = db.prepare<[string, string, string]>("INSERT INTO task_question_holds (question_id, task_id, held_by) VALUES (?, ?, ?)");
  for (const [questionId, heldBy] of held) insert.run(questionId, taskId, heldBy);
}
