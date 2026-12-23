import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksStore } from "../db";
import { threadUnavailable } from "../lifecycle/thread-links";
import { managerOf } from "../queue/store";
import { consumeGrant, type GrantRequest } from "../session-roles/grants";
import { isClosedStatus } from "../shared/workflow-policy";
import { hasPlan, normalizeExemptionReason, readExemption, removeExemption, writeExemption } from "./record";
import { syncPlanDebt } from "../plan-debt/store";
import { criticalHold } from "../triage/store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const PLAN_EXEMPTION_AUTHORIZE_TOOL = "work_board_authorize_plan_exemption";
/** The host still has the session and it is not archived or deleted; read outside any write transaction. */
export const sessionAvailable = async (bb: BbPluginApi, threadId: string): Promise<boolean> => {
  try { return !threadUnavailable(await bb.sdk.threads.get({ threadId })); } catch { return false; }
};

export type Authority = "manager" | "lead";

/** The card's one current lead: the exact non-historical lead slot, or null. A former lead and a retired one hold nothing. */
export const activeLeadOf = (db: Database, taskId: string): string | null =>
  db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id = ? AND role = 'lead' AND historical_lead = 0").get(taskId)?.thread_id ?? null;

/**
 * Which authority `caller` has over this card under the project's policy, or why it has none. The manager may always act (including clearing a
 * dormant record when the policy is off); a lead acts only under `lead_or_manager`, only as the exact current lead, and only when `confirmedLead` (the lead thread the host confirmed available) is that very caller.
 */
export function authorityOf(db: Database, input: { projectId: string; taskId: string; policy: string; caller: string; confirmedLead: string | null }): { authority: Authority } | { refusal: string } {
  if (managerOf(db, input.projectId) === input.caller) return { authority: "manager" };
  if (input.policy === "off") return { refusal: "plan exemptions are off in this project; the owner or the project manager enables them" };
  if (input.policy === "manager") return { refusal: "this thread is not the manager of the project; only the manager may record or clear a plan exemption here" };
  if (activeLeadOf(db, input.taskId) !== input.caller) return { refusal: "this thread is neither the manager of the project nor the active lead of this card (a former or removed lead holds nothing)" };
  if (input.confirmedLead !== input.caller) return { refusal: "the host does not confirm that this lead session is available now, so the lead cannot act; nothing was authorized" };
  return { authority: "lead" };
}

/** Why a card cannot take a new exemption (set only); the same rules run when the grant is prepared and again inside the write. */
export function setRefusal(db: Database, task: { id: string; key: string; type: string; status: string; archivedAt?: string | null }, project: Parameters<typeof isClosedStatus>[0] & { planExemptionPolicy?: string }): string | null {
  if ((project.planExemptionPolicy ?? "off") === "off") return "plan exemptions are off in this project; the owner or the project manager enables them";
  if (task.type === "epic") return `${task.key} is an epic; epics have no plan requirement`;
  if (task.archivedAt) return `${task.key} is archived; restore it first`;
  if (isClosedStatus(project, task.status)) return `${task.key} is closed`;
  if (hasPlan(db, task.id)) return `${task.key} has a plan; the exemption is for a card without one`;
  if (criticalHold(db, task.id)) return `${task.key} is critical: its plan needs the owner's approval, so it takes no plan exemption`;
  return null;
}

export type SetExemptionInput = {
  task: { id: string; key: string; projectId: string };
  enabled: boolean;
  reason: unknown;
  authorization: string | undefined;
  /** The lead thread the host confirmed available before this write (read outside the transaction), or null. Lead authority needs the grant holder to be exactly this thread, besides being the card's active lead inside the write; manager authority never reads it. */
  confirmedLead: string | null;
  store: TasksStore;
};

/**
 * Record or clear a card's plan exemption with the one-use grant prepared for exactly this change. Runs in the caller's transaction: every
 * condition is rechecked here, and the grant is spent only together with the record and its history entry.
 */
export function setPlanExemption(db: Database, input: SetExemptionInput): { holder: string; authority: Authority } {
  const reason = normalizeExemptionReason(input.reason);
  const task = input.store.getTask(input.task.id);
  if (!task) throw new Error(`Task not found: ${input.task.id}`);
  const project = input.store.getProject(task.projectId);
  if (!project) throw new Error(`Project not found: ${task.projectId}`);
  const policy = project.planExemptionPolicy ?? "off";
  if (!input.authorization) throw new Error(`Recording or clearing a plan exemption needs an authorization (--authorization): prepare one with the ${PLAN_EXEMPTION_AUTHORIZE_TOOL} tool`);
  const prior = readExemption(db, task.id);
  if (input.enabled) {
    const refusal = setRefusal(db, task, project);
    if (refusal) throw new Error(refusal);
    if (prior) throw new Error(`${task.key} already has a plan exemption; clear it first`);
  } else if (!prior) throw new Error(`${task.key} has no plan exemption to clear`);
  let authority: Authority = "manager";
  const request: GrantRequest = { kind: "plan_exemption", taskId: task.id, enabled: input.enabled, reason, hadRecord: prior !== null };
  const holder = consumeGrant(db, input.authorization, task.projectId, request, undefined, (who) => {
    const found = authorityOf(db, { projectId: task.projectId, taskId: task.id, policy, caller: who, confirmedLead: input.confirmedLead });
    if ("refusal" in found) return `The authorization no longer holds: ${found.refusal}`;
    authority = found.authority;
    return null;
  });
  if (input.enabled) {
    writeExemption(db, task.id, { reason, byThreadId: holder, at: new Date().toISOString() });
    input.store.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: `Plan exemption set on ${task.key} by @thread:${holder} (${authority}): ${reason}` });
  } else {
    removeExemption(db, task.id);
    input.store.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: `Plan exemption cleared on ${task.key} by @thread:${holder} (${authority}): ${reason}` });
  }
  syncPlanDebt(db, task.id);
  return { holder, authority };
}
