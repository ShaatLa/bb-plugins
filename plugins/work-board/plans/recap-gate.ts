import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { createTasksStore } from "../db/store";
import { planExemptionActive } from "../plan-exemption/record";
import { planningOn, planningRequired } from "../shared/project-settings";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const RECAP_GATE_REASONS = ["off", "planning_not_required", "fast_path", "plan_not_approved", "recap_refresh_required", "recap_missing", "recap_changes_requested", "recap_not_approved", "approved"] as const;
export type RecapGateReason = (typeof RECAP_GATE_REASONS)[number];
/**
 * Whether the start of an executor, designer or QA session on a card waits for the owner's Approve on the Recap, and why. `enabled` is the project's
 * switch; `blocked` is only ever true while it is on. The revisions are the Recap's current one and the one the owner explicitly approved.
 */
export interface RecapGate { enabled: boolean; blocked: boolean; reason: RecapGateReason; recapRevision: number | null; approvedRecapRevision: number | null }

interface GateRow {
  state: string; recap_body: string | null; recap_revision: number;
  recap_gate_approved_revision: number | null; recap_refresh_required: number; recap_changes_revision: number | null;
}

/**
 * The one evaluator, read by the `getTaskPlan` RPC and by every Work Board path that launches work. It describes the card as it is now (the plan row
 * and the project's switch), never a plan version a reader asked for. Applicability is the strict-planning predicate; the only fast-path signal is the
 * recorded plan exemption (a card with a plan is always judged on its plan). The critic's approval is part of it: an unapproved plan blocks too.
 */
export function evaluateRecapGate(db: Database, tasks: TasksStore, taskId: string): RecapGate {
  const task = tasks.getTask(taskId);
  const project = task && tasks.getProject(task.projectId);
  const row = db.prepare<[string], GateRow>(
    "SELECT state, recap_body, recap_revision, recap_gate_approved_revision, recap_refresh_required, recap_changes_revision FROM task_plans WHERE task_id = ?",
  ).get(taskId);
  const hasRecap = Boolean(row?.recap_body?.trim());
  const recapRevision = row && hasRecap ? row.recap_revision : null;
  const approvedRecapRevision = row?.recap_gate_approved_revision ?? null;
  const gate = (reason: RecapGateReason, blocked: boolean): RecapGate => ({ enabled: project?.overview === "on" && project.requireRecapApproval === "on", blocked, reason, recapRevision, approvedRecapRevision });
  if (!task || !project || project.overview !== "on" || project.requireRecapApproval !== "on") return gate("off", false);
  if (!planningOn(project) || task.type === "epic") return gate("planning_not_required", false);
  if (!row) {
    if (!planningRequired(project)) return gate("planning_not_required", false);
    return planExemptionActive(db, task, project) ? gate("fast_path", false) : gate("plan_not_approved", true);
  }
  if (row.state !== "approved") return gate("plan_not_approved", true);
  if (row.recap_refresh_required === 1) return gate("recap_refresh_required", true);
  if (!hasRecap) return gate("recap_missing", true);
  if (row.recap_changes_revision === row.recap_revision) return gate("recap_changes_requested", true);
  return row.recap_gate_approved_revision === row.recap_revision ? gate("approved", false) : gate("recap_not_approved", true);
}

/** What a person or an agent can do about a blocked start, one sentence; the same words everywhere a Work Board launch is refused or waits. */
export function recapGateAdvice(gate: RecapGate): string {
  switch (gate.reason) {
    case "plan_not_approved": return "the card needs an approved plan; the owner presses Approve on the Overview once it is ready";
    case "recap_refresh_required": return "the Overview must be refreshed after the scope change; the owner then presses Approve on the new revision";
    case "recap_missing": return "the card has no current Overview; the lead adds it and the owner presses Approve";
    case "recap_changes_requested": return `the owner asked for changes to Overview r${gate.recapRevision ?? "?"}; the lead updates it and the owner presses Approve`;
    default: return gate.recapRevision === null ? "the owner presses Approve on the current Overview once it is available" : `the owner presses Approve on Overview r${gate.recapRevision}`;
  }
}

/** A start that the gate holds back; `waiting` text is the reason a background start shows while it stays queued. */
export class RecapGateRefusal extends Error {
  constructor(readonly key: string, readonly gate: RecapGate) {
    super(`${key} cannot start executor, designer or QA work yet: ${recapGateAdvice(gate)} (Overview approval is required in this project; reason ${gate.reason})`);
    this.name = "RecapGateRefusal";
  }
}

/** Throws a `RecapGateRefusal` when the card's executor, designer or QA start is blocked now. Callers run it at the closest boundary before a launch or a send. */
export function assertRecapGateOpen(db: Database, tasks: TasksStore, taskId: string): void {
  const gate = evaluateRecapGate(db, tasks, taskId);
  if (gate.blocked) throw new RecapGateRefusal(tasks.getTask(taskId)?.key ?? taskId, gate);
}

const stores = new WeakMap<object, TasksStore>();
/** For code that has only the database (the queues): the hold of a card, read through one cached store per database. */
export function recapGateHoldFor(db: Database, taskId: string): string | null {
  let tasks = stores.get(db);
  if (!tasks) stores.set(db, tasks = createTasksStore(db));
  return recapGateHold(db, tasks, taskId);
}

/** The refusal text when the gate holds the card back now, else null (for waiting reasons that must not throw). */
export function recapGateHold(db: Database, tasks: TasksStore, taskId: string): string | null {
  try { assertRecapGateOpen(db, tasks, taskId); return null; } catch (error) { if (error instanceof RecapGateRefusal) return error.message; throw error; }
}
