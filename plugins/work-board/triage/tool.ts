/**
 * The manager's one call that triages a card. A native tool, not a CLI command, because it records a plan exemption and only a tool
 * call has a verified caller (the host's per-call `ctx.threadId`).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { normalizeExemptionReason, readExemption, removeExemption, writeExemption } from "../plan-exemption/record";
import { setRefusal } from "../plan-exemption/service";
import { syncPlanDebt } from "../plan-debt/store";
import { hasCurrentLead } from "../queue/auto-eligibility";
import { autoDispatchEnabled } from "../queue/auto-settings";
import { START_QUEUE, managerOf, notifyQueueChanged, queueAdd, rowOf } from "../queue/store";
import { planningOn } from "../shared/project-settings";
import { isClosedStatus, fastTrackTarget, planningStatusOf, startsFromStatus } from "../shared/workflow-policy";
import { ROUTE_LABELS, TRIAGE_ROUTES, triageEnabled, writeTriage, type TriageRoute } from "./store";

export const TRIAGE_TOOL = "work_board_triage_card";

export const parameters = z.strictObject({
  key: z.string().min(1).describe("Card key, e.g. ABC-12"),
  route: z.enum(TRIAGE_ROUTES).describe("fast_track: no plan, development at once; planning: a plan first"),
  reason: z.string().describe("Why this route; one line, at most 512 bytes, no secrets"),
  critical: z.boolean().optional().describe("planning only: the owner approves the plan after the reviewer"),
});

export type TriageInput = { taskId: string; route: TriageRoute; reason: string; critical: boolean; caller: string };

/** Checks and writes one triage in one transaction; a refusal throws and changes nothing. */
export function triageCard(db: ReturnType<BbPluginApi["storage"]["database"]>, store: TasksApiStore, input: TriageInput): void {
  store.transaction(() => {
    const task = store.tasks.getTask(input.taskId);
    const project = task && store.tasks.getProject(task.projectId);
    if (!task || !project) throw new Error("the card or its project is gone");
    if (!triageEnabled(db, project.id)) throw new Error(`triage is off in project ${project.prefix}; turn it on with bb work-board config set triage on --project ${project.prefix}`);
    if (!autoDispatchEnabled(db, project.id)) throw new Error("automatic dispatch is not active: it needs queueMode on and queueDispatchMode auto");
    if (managerOf(db, project.id) !== input.caller) throw new Error("only the manager of the project may triage a card");
    if (task.archivedAt || isClosedStatus(project, task.status)) throw new Error(`${task.key} is closed or archived`);
    if (task.type === "epic") throw new Error(`${task.key} is an epic; epics are not triaged`);
    if (!startsFromStatus(project, task.status)) throw new Error(`${task.key} has already started (${task.status})`);
    if (hasCurrentLead(db, task.id)) throw new Error(`${task.key} already has a lead`);
    const queued = rowOf(db, task.id);
    if (queued && queued.thread_id !== START_QUEUE) throw new Error(`${task.key} is queued for ${queued.thread_id}`);

    if (input.route === "fast_track") {
      if (input.critical) throw new Error("a critical card takes the planning route: Fast Track has no plan for the owner to approve");
      if (!fastTrackTarget(project)) throw new Error("the project has no usable open development status; set the In progress status in the project settings");
    }

    const at = new Date().toISOString();
    let exemption = "";
    // Recorded before the route checks: a critical card takes no exemption, and this call may lift the mark. A refusal rolls it back.
    writeTriage(db, task.id, { route: input.route, critical: input.critical, reason: input.reason, byThreadId: input.caller, at });
    if (input.route === "fast_track") {
      const refusal = setRefusal(db, task, project);
      if (refusal) throw new Error(refusal);
      if (!readExemption(db, task.id)) {
        writeExemption(db, task.id, { reason: input.reason, byThreadId: input.caller, at });
        exemption = "; plan exemption recorded";
      }
    } else {
      if (!planningOn(project)) throw new Error(`planning is off for project ${project.prefix}`);
      if (!planningStatusOf(project)) throw new Error("the project has no valid Planning status");
      if (db.prepare<[string], { state: string }>("SELECT state FROM task_plans WHERE task_id=?").get(task.id)?.state === "approved") throw new Error(`${task.key} already has an approved plan`);
      if (removeExemption(db, task.id)) exemption = "; plan exemption cleared";
    }
    syncPlanDebt(db, task.id);
    if (!queued) queueAdd(db, { taskId: task.id, start: true, actor: input.caller });
    else notifyQueueChanged(project.id);
    store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: `Triage: ${task.key} → ${ROUTE_LABELS[input.route]}${input.critical ? " (critical)" : ""} by @thread:${input.caller}: ${input.reason}${exemption}` });
  });
}

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

export function registerTriageTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  bb.agents.registerTool({
    name: TRIAGE_TOOL,
    description: "Manager only: triage one unstarted Work Board card without a lead. fast_track records a plan exemption and the dispatcher sends the card to development; planning sends it to a plan first. The card joins the project queue with no lead. Needs the project setting triage on and automatic dispatch.",
    parameters,
    async execute(input, ctx) {
      const caller = typeof ctx?.threadId === "string" ? ctx.threadId : "";
      if (!/^thr_/.test(caller)) return refuse("no calling thread context; nothing was changed");
      const parsed = parameters.safeParse(input);
      if (!parsed.success) return refuse("provide key, route (fast_track or planning), reason and optionally critical; nothing was changed");
      const { key, route, critical = false } = parsed.data;
      const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
      if (!task) return refuse(`task ${key} not found`);
      try {
        triageCard(db, store, { taskId: task.id, route, critical, reason: normalizeExemptionReason(parsed.data.reason, "triage"), caller });
      } catch (error) {
        return refuse(`${error instanceof Error ? error.message : String(error)}; nothing was changed`);
      }
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      return `${task.key} triaged to ${ROUTE_LABELS[route]}${critical ? " (critical)" : ""}; it is in the project queue with no lead and the dispatcher starts it.`;
    },
  });
}
