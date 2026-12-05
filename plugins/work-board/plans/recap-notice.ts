import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { sessionAvailable } from "../plan-exemption/service";
import { managerOf } from "../queue/store";
import { taskMarkdownLink, taskPlanMarkdownLink } from "../shared/task-link";
import { isDefiniteSendFailure, notifyThreadSeparate, SessionEnvironmentGoneError } from "../steer";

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
/** A possible recipient of an owner's decision on the Recap. */
type RecapRecipient = { threadId: string; role: "lead" | "planner" | "manager" };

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
 * The state and the card comment are already saved. An explicit rejection advances to the next role; an unconfirmed send ends delivery.
 * A decision replaced before the next send is dropped, so an obsolete notice never goes out.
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
    const tried = new Set<string>();
    let failed = false;
    const roles: RecapRecipient["role"][] = decision.kind === "changes" ? ["planner", "lead", "manager"] : ["lead", "manager"];
    const currentCandidates = () => {
      const currentTask = tasks.getTask(task.id);
      return currentTask ? candidates(db, currentTask.id, currentTask.projectId) : [];
    };
    for (const role of roles) {
      if (!standing(db, task.id, decision)) return "dropped";
      // A role can have several attached planners. Select the newest available one;
      // a rejected send moves to the next role, never to another planner.
      for (const { threadId } of currentCandidates().filter((entry) => entry.role === role && !tried.has(entry.threadId))) {
        const available = await sessionAvailable(bb, threadId);
        if (!standing(db, task.id, decision)) return "dropped";
        const eligible = () => currentCandidates().some((entry) => entry.role === role && entry.threadId === threadId);
        if (!available || !eligible()) continue;
        let sent: boolean;
        try {
          sent = await notifyThreadSeparate(bb, threadId, text, () => standing(db, task.id, decision) && eligible());
        } catch (error) {
          if (error instanceof SessionEnvironmentGoneError) {
            if (!standing(db, task.id, decision)) return "dropped";
            if (!eligible()) continue;
          }
          const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
          const rejected = error instanceof SessionEnvironmentGoneError || (isDefiniteSendFailure(error) && status !== 408 && status !== 499);
          if (!rejected) {
            onCard(`The owner ${what}; telling the ${role} ${threadId} was not confirmed.`);
            return "failed";
          }
          tried.add(threadId);
          failed = true;
          onCard(`The owner ${what}; telling the ${role} ${threadId} was rejected.`);
          break;
        }
        if (sent) {
          onCard(`The owner ${what}; notice accepted by the ${role} ${threadId}.`);
          return "sent";
        }
        if (!standing(db, task.id, decision)) return "dropped";
        // The role disappeared before the transport call. No attempt was made.
      }
    }
    if (!standing(db, task.id, decision)) return "dropped";
    const unavailable = decision.kind === "changes" ? "no lead, planner or manager" : "no lead or manager";
    onCard(`The owner ${what}; ${failed ? "no further" : unavailable} session is available to tell.`);
    return failed ? "failed" : "no_thread";
  } catch {
    onCard(`The owner ${what}; telling the session failed.`);
    return "failed";
  }
}
