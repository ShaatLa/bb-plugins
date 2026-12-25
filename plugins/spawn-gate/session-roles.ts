import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { roleName } from "./card";
import { StartRefusal } from "./refusal";
import { legacyWorkBoardSetting, type WorkBoardCard } from "./work-board";

export const roleCatalog = z.array(z.object({ key: roleName, label: z.string().trim().min(1).max(64) })).max(32)
  .refine(entries => new Set(entries.map(entry => entry.key)).size === entries.length);
export const roleCatalogResponse = z.object({ projectId: z.string(), values: z.object({ sessionRoles: roleCatalog }) });
const roleThreads = z.object({ taskThreads: z.array(z.object({
  threadId: z.string().min(1), role: roleName.nullable(), historicalLead: z.boolean(),
})) });
const attachedThread = z.object({ threadId: z.string().min(1) });
const attachmentFields = { card: z.string(), role: roleName };
export const attachmentResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("attached"), ...attachmentFields }).strict(),
  z.object({ status: z.literal("unconfirmed"), ...attachmentFields, message: z.string() }).strict(),
]);

type CardRole = { taskId: string; card: string; role: string };

async function readCatalog(sdk: BbPluginApi["sdk"], card: WorkBoardCard, signal: AbortSignal) {
  const { task, project } = card;
  if (project.id) {
    const response = await sdk.plugins.callRpc({
      pluginId: "work-board", method: "config.get", input: { projectId: project.id, key: "sessionRoles" },
      outputSchema: roleCatalogResponse, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch((error: unknown) => legacyWorkBoardSetting(error, "sessionRoles") ? "legacy" as const : undefined);
    signal.throwIfAborted();
    if (response === "legacy") return undefined;
    const parsed = roleCatalogResponse.safeParse(response);
    if (parsed.success && parsed.data.projectId === project.id) return parsed.data.values.sessionRoles;
  }
  throw new StartRefusal("session_roles_unavailable", `${task.key}: Work Board could not read this project's sessionRoles catalog. Restore Work Board access and retry.`);
}

export async function prepareRoleAttachment(sdk: BbPluginApi["sdk"], card: WorkBoardCard, role: string, signal: AbortSignal): Promise<CardRole | undefined> {
  const catalog = await readCatalog(sdk, card, signal);
  if (!catalog) return undefined;
  if (!catalog.some(entry => entry.key === role)) {
    throw new StartRefusal("session_role_not_in_catalog", `${card.task.key}: role ${JSON.stringify(role)} is not in this project's Work Board sessionRoles catalog. Choose an active role or have the project owner add it.`);
  }
  if (!card.task.id) throw new StartRefusal("board_unavailable", `${card.task.key}: Work Board did not return a task ID for the role attachment.`);
  return { taskId: card.task.id, card: card.task.key, role };
}

export async function attachStartedThread(bb: BbPluginApi, { taskId, card, role }: CardRole, threadId: string): Promise<z.infer<typeof attachmentResult>> {
  const result = await bb.sdk.plugins.callRpc({
    pluginId: "work-board", method: "taskThreadsAttach", input: { taskId, threadId, role },
    outputSchema: attachedThread, signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  const parsed = attachedThread.safeParse(result);
  if (parsed.success && parsed.data.threadId === threadId) return { status: "attached", card, role };
  bb.log.warn(`Work Board role attachment unconfirmed for card ${card}, role ${role}, thread ${threadId}`);
  return { status: "unconfirmed", card, role,
    message: `The child was started on ${card}, but Work Board could not confirm attachment with role ${JSON.stringify(role)}. Check or correct the existing child's attachment in Work Board.` };
}

export async function findSessionsByRole(sdk: BbPluginApi["sdk"], card: WorkBoardCard, role: string, signal: AbortSignal) {
  const { id: taskId, key } = card.task;
  const unavailable = () => new Error(`${key}: Work Board could not verify the card's role attachments.`);
  const catalog = await readCatalog(sdk, card, signal).catch(error => {
    if (error instanceof StartRefusal && error.reasonCode === "session_roles_unavailable") throw unavailable();
    throw error;
  });
  if (!catalog) throw new Error(`${key}: this Work Board version does not support session attachment roles. Update Work Board to look up role ${JSON.stringify(role)}.`);
  if (!taskId) throw unavailable();

  const response = await sdk.plugins.callRpc({
    pluginId: "work-board", method: "listTaskThreads", input: { taskId, role, reconcile: false },
    outputSchema: roleThreads, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  }).catch(() => undefined);
  signal.throwIfAborted();
  const parsed = roleThreads.safeParse(response);
  if (!parsed.success) throw unavailable();
  const threadIds = parsed.data.taskThreads
    .filter(link => link.role === role && (role !== "lead" || !link.historicalLead))
    .map(link => link.threadId);
  if (!threadIds.length) throw new Error(`${key}: no Work Board session is attached with role ${JSON.stringify(role)}.`);
  return { card: key, role, threadIds };
}
