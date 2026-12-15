import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { GRANT_TTL_MS, issueGrant } from "../session-roles/grants";
import { normalizeExemptionReason, readExemption } from "./record";
import { PLAN_EXEMPTION_AUTHORIZE_TOOL, activeLeadOf, authorityOf, sessionAvailable, setRefusal } from "./service";

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

const parameters = z.strictObject({
  key: z.string().min(1).describe("Card key, e.g. ABC-12"),
  enabled: z.boolean().describe("true records the exemption, false clears it"),
  reason: z.string().describe("Why the card uses the fast path, or why the exemption ends; one line, at most 512 bytes, no secrets"),
});

/**
 * The manager's (or, when the project allows it, the active lead's) way to authorize one plan exemption change: a one-use reference, valid for
 * five minutes, for exactly this card, change and reason. The calling thread is the host's per-call `ctx.threadId`; no argument names it and no
 * CLI or RPC prepares a grant. The write rechecks the policy, the authority, the card and the record and spends the reference with its mutation.
 */
export function registerPlanExemptionAuthorizeTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  bb.agents.registerTool({
    name: PLAN_EXEMPTION_AUTHORIZE_TOOL,
    description: "Prepare a one-use authorization (valid 5 minutes) to record or clear a plan exemption on one Work Board card that has no plan: the card may then enter any open status requiring an approved plan without one; closed statuses are excluded. Allowed for the project's manager, and for the card's active lead when the owner's project setting planExemptionPolicy is lead_or_manager. Pass the returned reference as --authorization to bb work-board plan exemption.",
    parameters,
    async execute(input, ctx) {
      const caller = typeof ctx?.threadId === "string" ? ctx.threadId : "";
      if (!/^thr_/.test(caller)) return refuse("no calling thread context; nothing was authorized");
      const parsed = parameters.safeParse(input);
      if (!parsed.success) return refuse("provide exactly key, enabled (true or false) and reason; nothing was authorized");
      const { key, enabled } = parsed.data;
      let reason: string;
      try { reason = normalizeExemptionReason(parsed.data.reason); } catch (error) { return refuse(`${error instanceof Error ? error.message : String(error)}; nothing was authorized`); }
      const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
      if (!task) return refuse(`task ${key} not found`);
      const project = store.tasks.getProject(task.projectId);
      if (!project) return refuse(`project of ${task.key} not found`);
      const prior = readExemption(db, task.id);
      if (enabled) {
        const refusal = setRefusal(db, task, project);
        if (refusal) return refuse(`${refusal}; nothing was authorized`);
        if (prior) return refuse(`${task.key} already has a plan exemption; clear it first`);
      } else if (!prior) return refuse(`${task.key} has no plan exemption to clear`);
      const lead = activeLeadOf(db, task.id);
      const found = authorityOf(db, { projectId: project.id, taskId: task.id, policy: project.planExemptionPolicy ?? "off", caller, confirmedLead: lead === caller && await sessionAvailable(bb, caller) ? caller : null });
      if ("refusal" in found) return refuse(`${found.refusal}; nothing was authorized`);
      const grant = issueGrant(db, caller, project.id, { kind: "plan_exemption", taskId: task.id, enabled, reason, hadRecord: prior !== null });
      const quoted = `'${reason.replaceAll("'", "'\\''")}'`;
      return `Authorization ${grant.reference} (one use, valid ${GRANT_TTL_MS / 60000} minutes, until ${grant.expiresAt}). Run: bb work-board plan exemption ${task.key} ${enabled ? "--set" : "--clear"} --reason ${quoted} --authorization ${grant.reference}`;
    },
  });
}
