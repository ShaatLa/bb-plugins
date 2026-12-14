import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { publishCommentsChanged, publishProjectsChanged, publishTasksChanged, type TasksApiStore } from "../api";
import { dodChangeSchema, dodService, DodItemStale } from "./service";
import { readDod } from "./store";

const item = z.object({ id: z.string(), text: z.string(), checked: z.boolean() }).strict();
const view = z.object({ frozen: z.boolean(), items: z.array(item) }).strict();
export const dodContract = {
  dodShow: { input: z.object({ key: z.string() }).strict(), output: z.object({ dod: view.nullable() }).strict() },
  dodChange: { input: z.object({ key: z.string(), change: dodChangeSchema, authorization: z.string().optional(), agentThreadId: z.string().optional() }).strict(), output: z.object({ dod: view }).strict() },
  dodSetChecked: { input: z.object({ key: z.string(), id: z.string(), checked: z.boolean(), detail: z.string(), expectedItemText: z.string().optional(), expectedChecked: z.boolean().optional(), authorization: z.string().optional(), agentThreadId: z.string().optional() }).strict(), output: z.union([z.object({ dod: view }).strict(), z.object({ error: z.object({ code: z.literal("dod_item_stale"), message: z.string() }).strict() }).strict()]) },
  dodSetEnabled: { input: z.object({ projectId: z.string(), enabled: z.boolean(), authorization: z.string() }).strict(), output: z.object({ ok: z.literal(true) }).strict() },
};

export function registerDodRpc(bb: BbPluginApi, store: TasksApiStore): void {
  const service = dodService(bb, store);
  bb.rpc.register(dodContract, {
    dodShow: ({ key }) => ({ dod: readDod(bb.storage.database(), service.taskOf(key).id) }),
    async dodChange(input, context) {
      if (context?.experimental_caller?.kind === "plugin") throw new Error("Plugin callers cannot edit Definition of done");
      // Owner app convention: a client call with no thread identity and no plugin caller.
      const owner = input.agentThreadId === undefined && !input.authorization;
      const dod = await service.change(input.key, input.change, input.authorization, owner);
      const task = service.taskOf(input.key);
      publishCommentsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { dod };
    },
    async dodSetChecked(input, context) {
      const caller = context?.experimental_caller;
      const pluginId = caller?.kind === "plugin" ? caller.pluginId : undefined;
      const owner = !pluginId && input.agentThreadId === undefined && !input.authorization;
      let dod;
      try { dod = await service.setChecked(input.key, input.id, input.checked, input.detail, input.authorization, owner, pluginId, { text: input.expectedItemText, checked: input.expectedChecked }); }
      catch (error) { if (error instanceof DodItemStale) return { error: { code: "dod_item_stale" as const, message: error.message } }; throw error; }
      const task = service.taskOf(input.key);
      publishCommentsChanged(bb, task.id); publishTasksChanged(bb, task.id, task.projectId);
      return { dod };
    },
    dodSetEnabled(input, context) {
      if (context?.experimental_caller?.kind === "plugin") throw new Error("Plugin callers cannot change Definition of done settings");
      service.setting(input.projectId, input.enabled, input.authorization);
      publishProjectsChanged(bb, input.projectId);
      return { ok: true as const };
    },
  });
}
