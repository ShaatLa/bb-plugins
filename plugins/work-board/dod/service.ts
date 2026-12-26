import { createHash } from "node:crypto";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { activeLeadOf, sessionAvailable } from "../plan-exemption/service";
import { managerOf } from "../queue/store";
import { consumeGrant, issueGrant } from "../session-roles/grants";
import { assertDodChangeAllowed, changeDod, readDod, setDodChecked, type DodChange } from "./store";
import { normalizeDodText } from "./text";
import { assertCardOrdinaryBudget } from "../archive/card-size";

export class DodItemStale extends Error {
  constructor() { super("Definition of done item changed; review it and confirm again"); }
}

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
      const result = changeDod(db, store.tasks, current.id, normalized, actor);
      assertCardOrdinaryBudget(bb, store, current.id);
      return result;
    });
  }
  const roleAuthority = (projectId: string, taskId: string, caller: string, available: Set<string>) => {
    if (managerOf(db, projectId) === caller) return true;
    const link = db.prepare<[string, string], { role: string; historical_lead: number }>("SELECT role,historical_lead FROM task_threads WHERE task_id=? AND thread_id=?").get(taskId, caller);
    return !!link && !link.historical_lead && ["lead", "executor", "impl", "qa"].includes(link.role) && available.has(caller);
  };
  // All manager assignment paths advance this revision, including claims and reverts.
  const holderRole = (projectId: string, taskId: string, holder: string) => managerOf(db, projectId) === holder
    ? `manager:${db.prepare<[string], { revision: number }>("SELECT revision FROM attention_manager WHERE tracker_id=?").get(projectId)?.revision ?? 0}`
    : db.prepare<[string, string], { role: string }>("SELECT role FROM task_threads WHERE task_id=? AND thread_id=?").get(taskId, holder)?.role ?? "";
  const request = (taskId: string, id: string, checked: boolean, detail: string, role: string) => {
    const item = readDod(db, taskId)?.items.find(item => item.id === id);
    if (!item) throw new Error("Definition of done item not found");
    return { kind: "dod_check" as const, role, taskId, id, text: item.text, prior: item.checked, checked, detail };
  };
  const overrideRequest = (task: ReturnType<typeof taskOf>, target: string, reason: string) => ({
    kind: "dod_override" as const, taskId: task.id, target, reason: normalizeDodText(reason), source: task.status,
    prior: JSON.stringify(readDod(db, task.id)),
    revision: db.prepare<[string], { revision: number }>("SELECT revision FROM attention_manager WHERE tracker_id=?").get(task.projectId)?.revision ?? 0,
  });
  async function setChecked(key: string, id: string, checked: boolean, value: string, authorization: string | undefined, owner: boolean, pluginId?: string, expected?: { text?: string; checked?: boolean }) {
    const detail = normalizeDodText(value);
    const task = taskOf(key);
    const links = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=?").all(task.id);
    const available = new Set((await Promise.all(links.map(async ({ thread_id }) => await sessionAvailable(bb, thread_id) ? thread_id : null))).filter((x): x is string => !!x));
    return store.transaction(() => {
      const current = taskOf(task.id);
      if (expected?.text !== undefined || expected?.checked !== undefined) {
        const item = readDod(db, current.id)?.items.find(item => item.id === id);
        if (!item || (expected.text !== undefined && expected.text !== item.text) || (expected.checked !== undefined && expected.checked !== item.checked)) throw new DodItemStale();
      }
      let actor = "You";
      if (!owner) {
        // The reference is opaque, but its holder is needed to reconstruct the bound role.
        const digest = createHash("sha256").update(authorization ?? "").digest("hex");
        const row = db.prepare<[string], { manager: string }>("SELECT manager FROM session_role_grants WHERE digest=?").get(digest);
        const role = row ? holderRole(current.projectId, current.id, row.manager) : "";
        const holder = consumeGrant(db, authorization, current.projectId, request(current.id, id, checked, detail, role), undefined,
          who => roleAuthority(current.projectId, current.id, who, available) ? null : "Authorization holder is no longer an authorized available session");
        actor = `@thread:${holder}`;
      }
      const result = setDodChecked(db, store.tasks, current.id, id, checked, detail, actor, pluginId);
      assertCardOrdinaryBudget(bb, store, current.id);
      return result;
    });
  }
  function setting(projectId: string, enabled: boolean, authorization: string | undefined) {
    return store.transaction(() => {
      consumeGrant(db, authorization, projectId, { kind: "dod_setting", projectId, enabled });
      return store.tasks.updateProject(projectId, { dodEnabled: enabled ? "on" : "off" });
    });
  }
  return { taskOf, authority, change, setting, roleAuthority, holderRole, request, overrideRequest, setChecked };
}

export function registerDodTool(bb: BbPluginApi, store: TasksApiStore): void {
  const service = dodService(bb, store);
  const db = bb.storage.database();
  const params = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("change"), key: z.string(), change: dodChangeSchema }).strict(),
    z.object({ kind: z.literal("check"), key: z.string(), id: z.string(), checked: z.boolean(), detail: z.string() }).strict(),
    z.object({ kind: z.literal("override"), key: z.string(), target: z.string(), reason: z.string() }).strict(),
    z.object({ kind: z.literal("setting"), projectId: z.string(), enabled: z.boolean() }).strict(),
  ]);
  // The SDK publishes object schemas; keep the discriminated union for strict
  // validation after parsing the public, transport-friendly object shape.
  const publishedParams = z.object({
    kind: z.enum(["change", "check", "override", "setting"]),
    key: z.string().optional().describe("Required for change, check and override"),
    change: z.object({
      operation: z.enum(["add", "edit", "remove", "reorder"]),
      text: z.string().optional().describe("Required for add and edit"),
      id: z.string().optional().describe("Required for edit and remove"),
      ids: z.array(z.string()).optional().describe("Required for reorder"),
    }).strict().optional().describe("Required for change"),
    id: z.string().optional().describe("Required for check"),
    checked: z.boolean().optional().describe("Required for check"),
    detail: z.string().optional().describe("Required for check"),
    target: z.string().optional().describe("Required for override"),
    reason: z.string().optional().describe("Required for override"),
    projectId: z.string().optional().describe("Required for setting"),
    enabled: z.boolean().optional().describe("Required for setting"),
  }).strict();
  bb.agents.registerTool({
    name: "work_board_authorize_dod",
    description: "Prepare a one-use authorization for a Definition of done edit, check, override, or project setting change. For override provide key, target and reason. Pass the reference to the matching command.",
    parameters: publishedParams,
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
        if (parsed.kind === "override") {
          if (managerOf(db, task.projectId) !== caller) throw new Error("Only the project manager may authorize a Definition of done override");
          const grant = issueGrant(db, caller, task.projectId, service.overrideRequest(task, parsed.target, parsed.reason));
          return `Authorization ${grant.reference} expires ${grant.expiresAt}`;
        }
        if (parsed.kind === "check") {
          const available = new Set<string>();
          if (await sessionAvailable(bb, caller)) available.add(caller);
          if (!service.roleAuthority(task.projectId, task.id, caller, available)) throw new Error("Only an authorized current card session or manager may authorize this change");
          const detail = normalizeDodText(parsed.detail);
          const grant = issueGrant(db, caller, task.projectId, service.request(task.id, parsed.id, parsed.checked, detail, service.holderRole(task.projectId, task.id, caller)));
          return `Authorization ${grant.reference} expires ${grant.expiresAt}`;
        }
        const lead = activeLeadOf(db, task.id);
        const confirmed = lead === caller && await sessionAvailable(bb, caller) ? caller : null;
        if (!service.authority(task.projectId, task.id, caller, confirmed)) throw new Error("Only the project manager or available current lead may authorize this change");
        const project = store.tasks.getProject(task.projectId);
        if (!project) throw new Error("Project not found");
        const prior = readDod(db, task.id);
        assertDodChangeAllowed(db, task, project, prior, parsed.change.operation);
        const grant = issueGrant(db, caller, task.projectId, { kind: "dod_change", taskId: task.id, payload: payload(parsed.change), prior: JSON.stringify(prior) });
        return `Authorization ${grant.reference} expires ${grant.expiresAt}`;
      } catch (error) { return refuse(error instanceof Error ? error.message : String(error)); }
    },
  });
}
