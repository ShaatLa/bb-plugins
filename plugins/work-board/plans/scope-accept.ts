import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { questionSchema } from "../shared/contract";
import { specConfirmed } from "../shared/spec-question";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

// The rule that a `scope` edit of a frozen plan is accepted after a newer confirmed understanding question lives here and in the one
// marked branch of `save` in plans/store.ts. Without it a scope edit is always refused (`plan_scope`).
/**
 * The card's latest understanding question when it unlocks a scope change of the approved plan: posted after `approvedAt` and
 * confirmed. Null otherwise (none, older than the approval, open, withdrawn, or not confirmed; a plan whose approval time is unknown is never unlocked).
 */
export function acceptedScopeQuestion(db: Database, taskId: string, approvedAt: string | null): string | null {
  if (!approvedAt) return null;
  const row = db.prepare<[string], { payload: string }>("SELECT payload FROM task_questions WHERE task_id = ? AND json_extract(payload, '$.spec') = 1 ORDER BY id DESC LIMIT 1").get(taskId);
  if (!row) return null;
  const question = questionSchema.parse(JSON.parse(row.payload));
  return !question.withdrawnAt && question.createdAt > approvedAt && specConfirmed(question) ? question.id : null;
}

