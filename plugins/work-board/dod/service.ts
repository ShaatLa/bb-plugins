import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { activeLeadOf, sessionAvailable } from "../plan-exemption/service";
import { managerOf } from "../queue/store";
import { consumeGrant, issueGrant } from "../session-roles/grants";
import { changeDod, readDod, type DodChange } from "./store";
import { normalizeDodText } from "./text";

export const dodChangeSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("add"), text: z.string() }).strict(),
  z.object({ operation: z.literal("edit"), id: z.string(), text: z.string() }).strict(),
  z.object({ operation: z.literal("remove"), id: z.string() }).strict(),
  z.object({ operation: z.literal("reorder"), ids: z.array(z.string()) }).strict(),
]);
export const normalizeChange = (change: DodChange): DodChange => change.operation === "add" || change.operation === "edit" ? { ...change, text: normalizeDodText(change.text) } : change;
const payload = (change: DodChange) => JSON.stringify(normalizeChange(dodChangeSchema.parse(change)));
const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

export function dodService(bb: BbPluginApi, store: TasksApiStore) {
  const db = bb.storage.database();
  const taskOf = (key: string) => {
    const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
    if (!task) throw new Error(`Task not found: ${key}`);
    return task;
  };
  const authority = (projectId: string, taskId: string, caller: string, confirmed: string | null) => managerOf(db, projectId) === caller || (activeLeadOf(db, taskId) === caller && confirmed === caller);
  async function change(key: string, change: DodChange, authorization: string | undefined, owner: boolean) {
    const task = taskOf(key);
    const normalized = normalizeChange(dodChangeSchema.parse(change));
    const lead = activeLeadOf(db, task.id);
    const confirmed = lead && await sessionAvailable(bb, lead) ? lead : null;
    return store.transaction(() => {
      const current = taskOf(task.id);
      let actor = "You";
      if (!owner) {
        const before = readDod(db, current.id);
        const holder = consumeGrant(db, authorization, current.projectId, { kind: "dod_change", taskId: current.id, payload: payload(normalized), prior: JSON.stringify(before) }, undefined,
          who => authority(current.projectId, current.id, who, confirmed) ? null : "Authorization holder is no longer the project manager or available current lead");
        actor = `@thread:${holder}`;
      }
      return changeDod(db, store.tasks, current.id, normalized, actor);
    });
  }
  function setting(projectId: string, enabled: boolean, authorization: string | undefined) {
    return store.transaction(() => {
      consumeGrant(db, authorization, projectId, { kind: "dod_setting", projectId, enabled });
      return store.tasks.updateProject(projectId, { dodEnabled: enabled ? "on" : "off" });
    });
  }
  return { taskOf, authority, change, setting };
}

export function registerDodTool(bb: BbPluginApi, store: TasksApiStore): void {
  const service = dodService(bb, store);
  const db = bb.storage.database();
  const params = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("change"), key: z.string(), change: dodChangeSchema }).strict(),
    z.object({ kind: z.literal("setting"), projectId: z.string(), enabled: z.boolean() }).strict(),
  ]);
  bb.agents.registerTool({
    name: "work_board_authorize_dod",
    description: "Prepare a one-use authorization for a Definition of done edit by the card lead or project manager, or for a project setting change by the manager. Pass the reference to the matching command.",
    parameters: params,
    async execute(input, ctx) {
      try {
        const caller = ctx?.threadId;
        if (!caller?.startsWith("thr_")) throw new Error("No verified calling thread");
        const parsed = params.parse(input);
        if (parsed.kind === "setting") {
          if (!store.tasks.getProject(parsed.projectId)) throw new Error("Project not found");
          if (managerOf(db, parsed.projectId) !== caller) throw new Error("Only the project manager can authorize this setting");
          const grant = issueGrant(db, caller, parsed.projectId, { kind: "dod_setting", projectId: parsed.projectId, enabled: parsed.enabled });
          return `Authorization ${grant.reference} expires ${grant.expiresAt}`;
        }
        const task = service.taskOf(parsed.key);
        const lead = activeLeadOf(db, task.id);
        const confirmed = lead === caller && await sessionAvailable(bb, caller) ? caller : null;
        if (!service.authority(task.projectId, task.id, caller, confirmed)) throw new Error("Only the project manager or available current lead may authorize this change");
        const prior = readDod(db, task.id);
        if (!prior || prior.frozen) throw new Error("The field is absent or frozen");
        const grant = issueGrant(db, caller, task.projectId, { kind: "dod_change", taskId: task.id, payload: payload(parsed.change), prior: JSON.stringify(prior) });
        return `Authorization ${grant.reference} expires ${grant.expiresAt}`;
      } catch (error) { return refuse(error instanceof Error ? error.message : String(error)); }
    },
  });
}
