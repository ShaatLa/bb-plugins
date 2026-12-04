import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { sessionAvailable } from "../plan-exemption/service";
import { managerOf } from "../queue/store";
import { errorMessage } from "../shared/errors";
import { taskMarkdownLink, taskPlanMarkdownLink } from "../shared/task-link";
import { notifyThread } from "../steer";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * `notes` are the owner's Recap notes sent with the request: the block and the lines that say how to read and answer them. `comment` is what is
 * stored on the plan (the owner's comment, or the line that names the notes when he wrote none); `ownerComment` is his own text, null when he wrote none.
 */
export type RecapDecision =
  | { kind: "approved"; revision: number }
  | { kind: "changes"; revision: number; comment: string; ownerComment?: string | null; notes?: { block: string; handoff: readonly string[] } };
/** How a notice ended: told, nobody to tell, not confirmed or failed, or no longer wanted (the decision was replaced first). */
export type RecapNoticeOutcome = "sent" | "no_thread" | "failed" | "dropped";
/** The session an owner's decision on the Recap is told to, in order: the card's current lead, then its planner (the newest attachment, the larger id on a tie), then the project's manager. */
export type RecapRecipient = { threadId: string; role: "lead" | "planner" | "manager" };

/** Attached sessions by session role (a former lead holds no lead slot), newest first; availability is the host's, read by the caller outside any write. */
function candidates(db: Database, taskId: string, projectId: string): RecapRecipient[] {
  const rows = db.prepare<[string], { thread_id: string; role: string; historical_lead: number }>(
    "SELECT thread_id, role, historical_lead FROM task_threads WHERE task_id = ? AND role IN ('lead', 'planner') ORDER BY attached_at DESC, id DESC",
  ).all(taskId);
  const found: RecapRecipient[] = [
    ...rows.filter((row) => row.role === "lead" && row.historical_lead === 0).map((row): RecapRecipient => ({ threadId: row.thread_id, role: "lead" })),
    ...rows.filter((row) => row.role === "planner").map((row): RecapRecipient => ({ threadId: row.thread_id, role: "planner" })),
  ];
  const manager = managerOf(db, projectId);
  return manager ? [...found, { threadId: manager, role: "manager" }] : found;
}

/** The first candidate the host still has (not archived, not deleted); null when none. */
export async function recapRecipient(bb: BbPluginApi, db: Database, taskId: string, projectId: string): Promise<RecapRecipient | null> {
  for (const candidate of candidates(db, taskId, projectId)) if (await sessionAvailable(bb, candidate.threadId)) return candidate;
  return null;
}

/** The decision still stands now: the same Approve, or the same objection to the same revision. */
function standing(db: Database, taskId: string, decision: RecapDecision): boolean {
  const row = db.prepare<[string], { rev: number; gate: number | null; changes: number | null; comment: string | null }>(
    "SELECT recap_revision AS rev, recap_gate_approved_revision AS gate, recap_changes_revision AS changes, recap_changes_comment AS comment FROM task_plans WHERE task_id = ?",
  ).get(taskId);
  if (!row || row.rev !== decision.revision) return false;
  return decision.kind === "approved" ? row.gate === decision.revision : row.changes === decision.revision && row.comment === decision.comment;
}

/**
 * After the commit of the owner's Approve or request for changes: tells one session once, by queue, with the revision (and the comment for changes).
 * The state and the card comment are already saved, so a failure never undoes them: it is written on the card, and nothing is retried. A decision that
 * was replaced before the send (a newer Recap, an Approve taken back, another comment) is dropped, so an obsolete notice never goes out.
 */
export async function noticeRecapDecision(bb: BbPluginApi, tasks: TasksStore, input: { taskId: string } & RecapDecision): Promise<RecapNoticeOutcome> {
  const task = tasks.getTask(input.taskId);
  if (!task) return "failed";
  const db = bb.storage.database();
  const decision: RecapDecision = input.kind === "approved" ? { kind: "approved", revision: input.revision } : { kind: "changes", revision: input.revision, comment: input.comment, ownerComment: input.ownerComment, notes: input.notes };
  const what = decision.kind === "approved" ? `approved Overview r${decision.revision}` : `asked for changes to Overview r${decision.revision}`;
  const onCard = (body: string) => {
    tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body });
    bb.realtime.publish("comments:changed", { taskId: task.id });
  };
  try {
    const recipient = await recapRecipient(bb, db, task.id, task.projectId);
    if (!recipient) {
      onCard(`The owner ${what}; no lead, planner or manager session is available to tell.`);
      return "no_thread";
    }
    const text = [
      `${taskMarkdownLink(task.key)} · the owner ${what}`,
      "",
      ...(decision.kind === "approved"
        ? [`Ready for work: the plan is approved and the owner approved Overview r${decision.revision}. Next, start the executor when the remaining start conditions allow it.`]
        : decision.notes
          ? [
              `Update the Overview (\`bb work-board plan recap ${task.key}\`) and tell the owner when it is ready for a new Approve.${decision.ownerComment ? " His comment:" : ""}`,
              ...(decision.ownerComment ? ["", decision.ownerComment] : []),
              "",
              decision.notes.block,
              "",
              ...decision.notes.handoff,
            ]
          : [`Update the Overview (\`bb work-board plan recap ${task.key}\`) and tell the owner when it is ready for a new Approve. His comment:`, "", decision.comment]),
      "",
      `Plan: ${taskPlanMarkdownLink(task.key)}`,
    ].join("\n");
    const sent = await notifyThread(bb, recipient.threadId, text, () => standing(db, task.id, decision));
    if (sent) return "sent";
    if (!standing(db, task.id, decision)) return "dropped";
    onCard(`The owner ${what}; telling the ${recipient.role} ${recipient.threadId} was not confirmed.`);
    return "failed";
  } catch (error) {
    bb.log.warn(`${task.key}: could not tell a session that the owner ${what}: ${errorMessage(error)}`);
    onCard(`The owner ${what}; telling the session failed (${errorMessage(error)}).`);
    return "failed";
  }
}
