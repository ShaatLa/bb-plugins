import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { publishCommentsChanged, publishTasksChanged } from "../api";
import { liveManager } from "../notices/once";
import { removeExemption } from "../plan-exemption/record";
import { syncPlanDebt } from "../plan-debt/store";
import { ensurePlanIterationHold } from "../plans/iteration-limit";
import { autoDispatchEnabled } from "../queue/auto-settings";
import { queueReturnToPlanning } from "../queue/store";
import { retireLead } from "../session-roles/service";
import { errorMessage } from "../shared/errors";
import { taskMarkdownLink } from "../shared/task-link";
import { isClosedStatus, isCriticalWork, planningStatusOf } from "../shared/workflow-policy";
import { deliverReport } from "../steer";
import { dispatchOracle, type OracleSnapshot } from "../structured/oracle";
import { triageEnabled, writeTriage } from "../triage/store";
import { pipelineRun, stepStarts } from "./state";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
const parameters = z.strictObject({ key: z.string().min(1), version: z.number().int().positive(), missed: z.string().trim().min(1).max(4000), failure: z.string().trim().min(1).max(4000) });
type Input = z.infer<typeof parameters> & { caller: string; taskId: string };
const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

/** The entire return is one write; neither the report nor the queue survives a refusal. */
export function returnDefect(db: Database, store: TasksApiStore, input: Input, snapshots: OracleSnapshot[] = []) {
  return store.transaction(() => {
    const task = store.tasks.getTask(input.taskId);
    const project = task && store.tasks.getProject(task.projectId);
    if (!task || !project || task.archivedAt || isClosedStatus(project, task.status)) throw new Error("card is closed, archived or missing");
    const lead = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(task.id)?.thread_id;
    const caller = db.prepare<[string, string], { role: string | null; historical_lead: number }>("SELECT role,historical_lead FROM task_threads WHERE task_id=? AND thread_id=?").get(task.id, input.caller);
    if (!lead || !caller || !((caller.role === "lead" && !caller.historical_lead) || caller.role === "review" || caller.role === "code-review")) throw new Error("only the current lead or assigned code reviewer may report a plan defect");
    const plan = db.prepare<[string], { version: number; state: string; approved_version: number | null }>("SELECT version,state,approved_version FROM task_plans WHERE task_id=?").get(task.id);
    if (!plan || plan.state !== "approved" || plan.version !== input.version || plan.approved_version !== input.version) throw new Error("the reported version is not the current approved plan");
    const planning = planningStatusOf(project);
    if (!planning || !triageEnabled(db, project.id) || !autoDispatchEnabled(db, project.id)) throw new Error("the planning pipeline is not enabled in this project");
    // A lead often starts development without moving the card out of the planning status.
    if (task.status !== planning && !isCriticalWork(project, task.status)) throw new Error(`the card is in the ${task.status} status, which is not a working status; move it to ${planning} or a development status`);
    const old = db.prepare<[string], { critical: number }>("SELECT critical FROM task_triage WHERE task_id=?").get(task.id);
    const at = new Date(Math.max(Date.now(), ...stepStarts(db, task.id).map(row => Date.parse(row.createdAt) + 1))).toISOString();
    const report = store.tasks.createComment({ taskId: task.id, threadId: input.caller, kind: "agent", authorName: "Agent", body: `Plan defect in approved v${input.version}\n\nMissed: ${input.missed}\n\nFailure: ${input.failure}` });
    db.prepare("UPDATE task_plans SET state='changes_requested', updated_at=? WHERE task_id=?").run(at, task.id);
    retireLead(db, task.id, lead);
    removeExemption(db, task.id);
    writeTriage(db, task.id, { route: "planning", critical: old?.critical === 1, reason: "plan defect", byThreadId: input.caller, at });
    db.prepare("UPDATE task_triage SET run_at=?,outcome=NULL,question_id=NULL,owes=NULL,defect_comment_id=? WHERE task_id=?").run(at, report.id, task.id);
    store.tasks.updateTask(task.id, { status: planning, statusLog: { by: "Work Board", cause: "plan defect" } });
    queueReturnToPlanning(db, task.id);
    if (!pipelineRun(db, task.id)) throw new Error("the project does not meet the planning pipeline prerequisites");
    syncPlanDebt(db, task.id);
    ensurePlanIterationHold(db, store.tasks, task.id, snapshots);
    return { task, lead, report };
  });
}

/** Report text for the builder's `show --with-plan --json` input. */
export function defectReport(db: Database, taskId: string): { text: string } | null {
  const row = db.prepare<[string], { body: string }>("SELECT c.body FROM task_triage tr JOIN comments c ON c.id=tr.defect_comment_id AND c.task_id=tr.task_id WHERE tr.task_id=?").get(taskId);
  return row ? { text: row.body } : null;
}

/** Tells the project's manager once that a card came back; the defect comment stays the record when nobody can be told. */
async function tellManager(bb: BbPluginApi, task: { projectId: string; key: string }, input: z.infer<typeof parameters>): Promise<void> {
  try {
    const manager = await liveManager(bb, bb.storage.database(), task.projectId);
    if (manager.state !== "live") return;
    const text = `${taskMarkdownLink(task.key)} returned to planning, first in the queue: plan defect in approved v${input.version}.\n\nMissed: ${input.missed}\n\nFailure: ${input.failure}`;
    const outcome = await deliverReport(bb, manager.threadId!, text, false, () => true);
    if (outcome !== "sent") bb.log.warn(`The manager was not confirmed told about the plan defect of ${task.key}: ${outcome}`);
  } catch (error) { bb.log.warn(`The manager was not told about the plan defect of ${task.key}: ${errorMessage(error)}`); }
}

export function registerPlanDefectTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  bb.agents.registerTool({
    name: "work_board_report_plan_defect",
    description: "Current development lead or assigned code reviewer: report an omitted plan contract and its failure, return the card to planning and stop development sessions. Give the current approved plan version.",
    parameters,
    async execute(raw, ctx) {
      const caller = typeof ctx?.threadId === "string" ? ctx.threadId : "";
      if (!/^thr_/.test(caller)) return refuse("no verified calling thread; nothing changed");
      const parsed = parameters.safeParse(raw);
      if (!parsed.success) return refuse("provide key, approved version, missed contract and failure; nothing changed");
      const task = store.tasks.getTaskByKey(parsed.data.key) ?? store.tasks.getTask(parsed.data.key);
      if (!task) return refuse("card not found");
      const links = db.prepare<[string], { thread_id: string; role: string | null }>("SELECT thread_id,role FROM task_threads WHERE task_id=?").all(task.id);
      const impl = new Set(links.filter(link => link.role === "impl" || link.role === "executor").map(link => link.thread_id));
      const snapshots: OracleSnapshot[] = [];
      let result: ReturnType<typeof returnDefect>;
      try {
        result = returnDefect(db, store, { ...parsed.data, caller, taskId: task.id }, snapshots);
      } catch (error) { return refuse(`${error instanceof Error ? error.message : String(error)}; nothing changed`); }
      for (const snapshot of snapshots) dispatchOracle(bb, snapshot);
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      // Before the stops: one of them may end the caller's own turn.
      await tellManager(bb, result.task, parsed.data);
      const targets = [...new Set([...impl, result.lead])].sort((a, b) => Number(a === caller) - Number(b === caller));
      const failures: string[] = [];
      for (const threadId of targets) {
        try { await bb.sdk.threads.stop({ threadId }); } catch (error) { failures.push(`${threadId}: ${String(error)}`); }
      }
      if (failures.length) {
        store.tasks.createComment({ taskId: task.id, kind: "system", authorName: "Work Board", body: `Plan defect: failed to stop development sessions: ${failures.join("; ")}` });
        publishCommentsChanged(bb, task.id);
      }
      return `${task.key} returned to planning; report ${result.report.id}. ${failures.length ? `Stop failures: ${failures.join("; ")}.` : "Development sessions stopped."} End your turn; do not message the former lead.`;
    },
  });
}
