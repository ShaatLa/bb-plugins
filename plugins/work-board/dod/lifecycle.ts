import type { Project } from "../db/types";
import { isNotStarted, resolveRoles } from "../shared/status-roles";
import { inPositionZone, isClosedStatus, planningStatusOf } from "../shared/workflow-policy";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** Work and its named later roles freeze even if a custom workflow orders those roles earlier. */
export function freezesDod(project: Project, status: string): boolean {
  if (isNotStarted(project, status) || planningStatusOf(project) === status) return false;
  const roles = resolveRoles(project);
  return isClosedStatus(project, status) || inPositionZone(project, status) || [roles.inProgress, roles.review, roles.testing, roles.bugfix].includes(status);
}

/** Apply a status transition inside the surrounding task write transaction. */
export function transitionDod(db: ReturnType<BbPluginApi["storage"]["database"]>, project: Project, taskId: string, status: string): void {
  if (isNotStarted(project, status)) db.prepare("UPDATE task_dod SET frozen=0 WHERE task_id=?").run(taskId);
  else if (freezesDod(project, status)) db.prepare("UPDATE task_dod SET frozen=1 WHERE task_id=?").run(taskId);
}
