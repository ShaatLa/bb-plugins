/**
 * The card status follows the plan: a one-shot reaction to a plan event, run inside the write that records it, after the new
 * plan state and its log entry and before plan debt is synced. There is no sweeper and nothing is replayed, so a status set
 * by hand after an event is never overwritten. A card that would move but cannot gets one comment with the reason.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import type { Project, Task } from "../db/types";
import { activeLeadOf } from "../plan-exemption/record";
import { START_QUEUE, laneFront, lanePosition, rowOf } from "../queue/store";
import { planningOn } from "../shared/project-settings";
import { isNotStarted } from "../shared/status-roles";
import { statusLabel } from "../shared/statuses";
import { fastTrackTarget, inPositionZone, isClosedStatus, planningStatusOf, startsFromStatus } from "../shared/workflow-policy";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** `approved`: the plan became approved. `exempted`: a plan exemption was recorded. `left`: an approved plan stopped being approved. */
export type PlanEvent = "approved" | "exempted" | "left";

/** Whether this event moves a card from the status it is in. */
function movesFrom(project: Project, task: Task, event: PlanEvent): boolean {
  if (event === "approved") return startsFromStatus(project, task.status);
  if (event === "exempted") return task.status === planningStatusOf(project);
  return inPositionZone(project, task.status) && task.status !== planningStatusOf(project);
}

/** Moves the card for a plan event and returns the new status, or null when the card stays. */
export function followPlan(db: Database, tasks: TasksStore, taskId: string, event: PlanEvent, cause: string): { status: string; label: string } | null {
  const task = tasks.getTask(taskId);
  if (!task || task.archivedAt) return null;
  const project = tasks.getProject(task.projectId);
  if (!project || !planningOn(project) || isClosedStatus(project, task.status) || !movesFrom(project, task, event)) return null;
  const forward = event !== "left";
  if (forward && !activeLeadOf(db, taskId)) return null;
  const target = forward ? fastTrackTarget(project) : planningStatusOf(project);
  const refusal = stayReason(db, tasks, project, task, event, target);
  if (refusal) {
    tasks.createComment({ taskId, kind: "system", authorName: "Work Board", body: `Work Board did not move ${task.key} from ${statusLabel(task.status, project.statuses)} on ${cause}: ${refusal}` });
    return null;
  }
  tasks.updateTask(taskId, { status: target!, statusLog: { by: "Work Board", cause } });
  return { status: target!, label: statusLabel(target!, project.statuses) };
}

function stayReason(db: Database, tasks: TasksStore, project: Project, task: Task, event: PlanEvent, target: string | null): string | null {
  // Checked first: a status write under such a pause either ends it or aborts on the database guard, rolling back the plan write.
  // A row past its deadline that no sweep has ended yet still counts.
  if (db.prepare("SELECT 1 FROM task_pauses WHERE task_id=? AND applied=1 AND signal IN ('manual','background')").get(task.id))
    return "the card is paused";
  if (event === "approved" && isNotStarted(project, task.status)) {
    const last = db.prepare<[string], { author_name: string }>(
      "SELECT author_name FROM comments WHERE task_id=? AND kind='system' AND (body LIKE 'Status changed to %' OR body LIKE 'Status: %') ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(task.id);
    if (last && last.author_name !== "Work Board") return `${last.author_name} put it there`;
  }
  if (event !== "left") {
    // An automatic move into work would take a waiting card out of the queue.
    const row = rowOf(db, task.id);
    if (row && row.thread_id !== START_QUEUE && lanePosition(db, row) >= 2) {
      const front = laneFront(db, row.project_id, row.thread_id)!;
      return `it is queued behind ${tasks.getTask(front.task_id)!.key} for ${row.thread_id}`;
    }
  }
  if (!target) return event === "left" ? "the project has no valid Planning status" : "the project has no In progress status";
  return tasks.dodGate(task, target) ?? tasks.planGate(task, target);
}
