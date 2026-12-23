/**
 * A lead starting on a card takes it out of Backlog: to Planning, or to In progress when no plan is waited for. A triaged card
 * follows its route from any not-started status, and the route is written on the card. It runs inside the write that gives the card
 * its lead, so a refused start moves nothing and a later replay has nothing to move.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { planningOn } from "../shared/project-settings";
import { BACKLOG_STATUS } from "../shared/status-roles";
import { statusLabel } from "../shared/statuses";
import { effectiveInProgressStatus, fastTrackTarget, planningStatusOf, startsFromStatus } from "../shared/workflow-policy";
import { planExemptionActive } from "../plan-exemption/record";
import { ROUTE_LABELS, activeTriage } from "../triage/store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export function applyLeadStart(db: Database, store: TasksStore, taskId: string, cause = "its lead started"): void {
  const task = store.getTask(taskId);
  if (!task || task.archivedAt) return;
  const project = store.getProject(task.projectId);
  if (!project) return;
  const route = activeTriage(db, taskId)?.route;
  if (route ? !startsFromStatus(project, task.status) : task.status !== BACKLOG_STATUS) return;
  const stays = (reason: string) => {
    store.createComment({ taskId, kind: "system", authorName: "Work Board", body: `A lead started on ${task.key}, but the card stays in ${statusLabel(task.status, project.statuses)}: ${reason}` });
  };
  // A plan exemption is no plan: the card still starts in Planning, and leaves it through the ordinary gate.
  const approved = db.prepare<[string], { state: string }>("SELECT state FROM task_plans WHERE task_id=?").get(taskId)?.state === "approved";
  const fastTrack = route === "fast_track" && planExemptionActive(db, task, project);
  const awaitsPlan = !fastTrack && planningOn(project) && task.type !== "epic" && !approved;
  const target = awaitsPlan ? planningStatusOf(project) : fastTrack ? fastTrackTarget(project) : effectiveInProgressStatus(project);
  if (!target) return stays(awaitsPlan
    ? "the project has no valid Planning status. Set one in the project settings, or move the card."
    : "the project has no In progress status.");
  const refusal = store.dodGate(task, target) ?? store.planGate(task, target);
  if (refusal) return stays(refusal);
  if (route) store.createComment({ taskId, kind: "system", authorName: "Work Board", body: `Triage route on ${task.key}: ${ROUTE_LABELS[route]}; ${awaitsPlan ? "the card goes to planning" : "the card goes to development"}` });
  if (target !== task.status) store.updateTask(taskId, { status: target, statusLog: { by: "Work Board", cause } });
}
