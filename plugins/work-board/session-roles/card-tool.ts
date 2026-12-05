import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { publishCommentsChanged, publishTasksChanged, type TasksApiStore } from "../api";
import { publishThreadsChanged } from "../delegate";
import { threadUnavailable } from "../lifecycle/thread-links";
import { errorMessage } from "../shared/errors";
import { isClosedStatus } from "../shared/workflow-policy";
import { isActiveRole, LEAD_ROLE, roleKeySchema, sessionRoleCatalog } from "./catalog";
import { noticeFormerLead } from "./notice";
import { readFactsIfLimited } from "../active-limit/admission";
import { invalidateRestore, writeAgentRole } from "./service";

export const CARD_SESSION_ROLE_TOOL = "work_board_set_card_session_role";

const parameters = z.strictObject({
  key: z.string().min(1).describe("Card key, e.g. EXA-12"),
  role: roleKeySchema.nullable().describe("Active role key, or null to clear as the current lead"),
  threadId: z.string().startsWith("thr_").optional().describe("Target attachment for a current lead action; omit to fill your own empty role"),
});

const refuse = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

export function registerCardSessionRoleTool(bb: BbPluginApi, store: TasksApiStore): void {
  const db = bb.storage.database();
  const available = async (threadId: string) => {
    try { return !threadUnavailable(await bb.sdk.threads.get({ threadId })); } catch { return false; }
  };
  bb.agents.registerTool({
    name: CARD_SESSION_ROLE_TOOL,
    description: "Fill your own empty session role on a Work Board card, or assign, change or clear an attached session's role as the card's current lead. Omit threadId for self-assignment. Only the current lead can use an explicit threadId.",
    parameters,
    async execute(input, ctx) {
      const caller = ctx?.threadId;
      if (!caller?.startsWith("thr_")) return refuse("No calling thread context; nothing was changed");
      const parsed = parameters.safeParse(input);
      if (!parsed.success) return refuse("Provide key, role and optionally a target threadId; nothing was changed");
      const { key, role, threadId } = parsed.data;
      const target = threadId ?? caller;
      const self = threadId === undefined;
      const task = store.tasks.getTaskByKey(key) ?? store.tasks.getTask(key);
      if (!task) return refuse(`Card ${key} was not found`);

      const read = () => {
        const card = store.tasks.getTask(task.id);
        const project = card && store.tasks.getProject(card.projectId);
        if (!card || !project || card.projectId !== task.projectId || card.archivedAt || isClosedStatus(project, card.status))
          throw new Error("The card must be open and still in the same project");
        const actor = store.tasks.getTaskThreadByThreadId(task.id, caller);
        const link = self ? actor : store.tasks.getTaskThreadByThreadId(task.id, target);
        if (!actor || !link) throw new Error("Both caller and target must already be attached to this card");
        const lead = db.prepare<[string], { id: string }>("SELECT id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(task.id)?.id;
        if (!self && actor.id !== lead)
          throw new Error(target === caller ? "Only the current lead can pass threadId. Omit threadId to fill your own empty role" : "Only the current lead can assign a role to another attachment");
        if (role !== null && !isActiveRole(sessionRoleCatalog(db, project.id), role))
          throw new Error("Choose an active project role");
        if (self && (role === null || (link.role !== null && link.role !== role) || link.historicalLead))
          throw new Error("Self-assignment only fills an empty role. Ask the current lead, manager or owner to change or clear a role");
        if (self && role === LEAD_ROLE && lead && lead !== actor.id)
          throw new Error("This card already has a current lead. Ask the lead, manager or owner for a handover");
        return { card, actor, link, lead };
      };
      let result;
      try {
        const before = read();
        // Host availability is a point-in-time read. Recheck every stored authority and attachment fact before writing.
        const checks = await Promise.all((target === caller ? [caller] : [caller, target]).map(available));
        if (checks.some((confirmed) => !confirmed)) return refuse("The host could not confirm the caller or target is available");
        const host = role === null ? undefined : await readFactsIfLimited(bb, store, task.projectId);
        result = db.transaction(() => {
          const { card, actor, link, lead } = read();
          if (before.actor.id !== actor.id || before.link.id !== link.id || before.lead !== lead ||
              before.link.role !== link.role || before.link.historicalLead !== link.historicalLead)
            throw new Error("The attachments or roles changed while checking availability; try again");
          if (link.role === role && !(role === LEAD_ROLE && link.historicalLead)) { if (role === null) invalidateRestore(db, card.id, target); return null; }
          return { transfer: writeAgentRole(db, card, target, link.role, role, { store: store.tasks, actor: caller, path: self ? "self role tool" : "lead role tool", host }) };
        })();
      } catch (error) {
        return refuse(`${errorMessage(error)}; nothing was changed`);
      }
      if (!result) return `${target} already has role ${role ?? "none"} on ${task.key}`;
      publishCommentsChanged(bb, task.id);
      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      if (result.transfer) await noticeFormerLead(bb, store.tasks, result.transfer);
      return `${target} now has role ${role ?? "none"} on ${task.key}`;
    },
  });
}
