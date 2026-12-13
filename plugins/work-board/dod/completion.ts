import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Task } from "../db/types";
import type { WorkflowPolicy } from "../shared/workflow-policy";
import { resolveRoles } from "../shared/status-roles";
import { isClosedStatus } from "../shared/workflow-policy";
import { readDod } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

type WorkflowProject = { id: string; workflowPolicy?: Partial<WorkflowPolicy> | null; statuses?: ReadonlyArray<{ id: string }> | null };

export function isCompletion(project: WorkflowProject, status: string): boolean {
  return status !== resolveRoles(project).canceled && isClosedStatus(project, status);
}

/** A canceled status is distinct from an open one for owner-question and override gates. */
export function completionClass(project: WorkflowProject, status: string): "open" | "cancel-role" | "completion" {
  if (status === resolveRoles(project).canceled) return "cancel-role";
  return isClosedStatus(project, status) ? "completion" : "open";
}

/** Read in the transaction that will perform the status write. */
export function dodCompletionRefusal(db: Database, task: Pick<Task, "id" | "key" | "status">, source: WorkflowProject, destination: WorkflowProject, target: string): string | null {
  if (!isCompletion(destination, target)) return null;
  if (source.id === destination.id && task.status === target && isCompletion(source, task.status)) return null;
  const unchecked = readDod(db, task.id)?.items.filter(item => !item.checked) ?? [];
  return unchecked.length ? `${task.key}: Definition of done has unchecked items: ${unchecked.map(item => item.text).join("; ")}` : null;
}
