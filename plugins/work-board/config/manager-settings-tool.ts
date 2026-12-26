import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { TasksApiStore } from "../api";
import { currentManagerGrantAuthority, issueManagerGrant } from "../manager-grants/grants";
import { getLimit } from "../active-limit/store";
import { isAutoLimitKey } from "../shared/active-limit";
import { AUTHORIZE_SETTING_TOOL, checkExpected, normalizeManagerSetting, settingGrantRequest } from "./manager-settings";

export const parameters = z.strictObject({
  project: z.string().min(1).describe("Tracker project prefix or id"),
  key: z.string().min(1).describe("One setting key, as config set takes it"),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]).describe("The new value, as config set takes it; null clears or turns off a limit"),
  expected: z.number().int().min(0).optional().describe("activeCardLimit only, required: activeCardLimitRevision from config get"),
});
const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The project manager's way to authorize one setting change. The calling thread is the host's per-call `ctx.threadId`: no argument names it, and no
 * CLI or RPC reaches this tool.
 */
export function registerProjectSettingAuthorizeTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  bb.agents.registerTool({
    name: AUTHORIZE_SETTING_TOOL,
    description: "Manager only: prepare a one-use authorization (valid 5 minutes) to change one setting of a project you manage that other agents cannot change, such as activeCardLimit, planning, maxPlanIterations, manager or statusRequiresApprovedPlan.<status-id>. Pass the returned reference as --authorization to bb work-board config set.",
    parameters,
    async execute(input, ctx) {
      try {
        const caller = typeof ctx?.threadId === "string" ? ctx.threadId : "";
        if (!caller.startsWith("thr_")) return refuse("no calling thread context; nothing was authorized");
        const { project: address, key, expected, ...rest } = parameters.parse(input);
        const project = store.tasks.listProjects().find((entry) => entry.id === address || entry.prefix.toLowerCase() === address.toLowerCase());
        if (!project) return refuse(`project ${address} not found`);
        const authority = currentManagerGrantAuthority(db, project.id);
        const ownerWhere = key === "activeCardLimit" || isAutoLimitKey(key) ? "in the limit of the cards window on the board" : "in the project settings";
        if (authority?.manager !== caller) return refuse(`this thread is not the manager of the project; nothing was authorized. The owner changes this setting ${ownerWhere}`);
        checkExpected(key, expected);
        const value = normalizeManagerSetting(key, rest.value);
        if (expected !== undefined) {
          const { revision } = getLimit(db, project.id);
          if (revision !== expected) return refuse(`the active-card limit is at revision ${revision}, not ${expected}; read it again with config get activeCardLimitRevision`);
        }
        const grant = issueManagerGrant(db, caller, project.id, "project_setting_", settingGrantRequest(bb, store, project.id, key, value, expected));
        const revision = expected === undefined ? "" : ` --expected-revision ${expected}`;
        return `Authorization ${grant.reference} (one use, until ${grant.expiresAt}). Run: bb work-board config set ${key} ${quoted(JSON.stringify(value))} --project ${project.prefix}${revision} --authorization ${grant.reference}`;
      } catch (error) { return refuse(error instanceof Error ? error.message : String(error)); }
    },
  });
}
