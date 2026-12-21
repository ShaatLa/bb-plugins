import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { StartRefusal } from "./refusal";

export const workBoardBuilderPath = "plugins/spawn-gate/examples/work-board/build.py";

export const cardKey = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-[0-9]{1,12}$/);
const execFileAsync = promisify(execFile);

export async function readWorkBoard(env: NodeJS.ProcessEnv & { BB_CLI: string }, args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await execFileAsync(env.BB_CLI, ["work-board", ...args], { env, signal, timeout: 60_000, maxBuffer: 16 << 20 });
    return stdout;
  } catch (error) {
    signal.throwIfAborted();
    // Work Board prints its structured CLI error to stdout.
    return typeof error === "object" && error !== null && "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
  }
}

export async function readRequiredWorkBoard(env: NodeJS.ProcessEnv & { BB_CLI: string }, args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await execFileAsync(env.BB_CLI, ["work-board", ...args], { env, signal, timeout: 60_000, maxBuffer: 16 << 20 });
    return stdout;
  } catch {
    signal.throwIfAborted();
    throw new WorkBoardReadError();
  }
}

export function showWorkBoardCard(env: Parameters<typeof readWorkBoard>[0], key: string, signal: AbortSignal) {
  return readWorkBoard(env, ["show", key, "--json", "--comments", "0"], signal);
}

export function legacyWorkBoardSetting(error: unknown, key: "sessionRoles" | "requireRecapApproval") {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "handler_error") return false;
  const message = error.message.replace(/^HTTP 500: /, "");
  const prefix = `Unknown setting ${key}; known: `;
  return message.startsWith(prefix) && /^[\w., ]+$/.test(message.slice(prefix.length));
}

export function scriptCardSelectors(args: string[], requireRoleForCard = false) {
  const cards: string[] = [], roles: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    const equals = arg.indexOf("=");
    const name = equals < 0 ? arg : arg.slice(0, equals);
    const values = name === "--card" ? cards : name === "--role" ? roles : undefined;
    if (!values) continue;
    const next = args[index + 1];
    values.push(equals >= 0 ? arg.slice(equals + 1) : next && !next.startsWith("-") ? args[++index] : "");
  }
  if (!cards.length || (!roles.length && !requireRoleForCard)) return;
  if (cards.length !== 1 || roles.length !== 1 || !cards[0].trim() || !roles[0].trim()) {
    throw new StartRefusal("invalid_arguments", "Pass --card and --role once each for a Work Board start.");
  }
  return { key: cards[0], role: roles[0] };
}

const cardSchema = z.object({
  task: z.object({ id: z.string().min(1).optional(), key: cardKey, description: z.string().nullable().optional() }).passthrough(),
  project: z.object({ id: z.string().min(1).optional(), linkedBbProjectId: z.string().nullable().optional() }).passthrough(),
  plan: z.unknown().optional(),
  dependencies: z.object({ blockedBy: z.array(z.object({ key: z.string(), status: z.string() }).passthrough()) }).passthrough(),
}).passthrough();
export const boardError = z.object({ ok: z.literal(false), error: z.object({ code: z.string() }).passthrough() }).passthrough();
export class WorkBoardReadError extends StartRefusal {
  constructor() {
    super("board_unavailable", "Work Board did not answer. Check that it is installed and the bb server is reachable, then retry.", true);
  }
}

export function readCard(stdout: string, key: string, projectId: string) {
  const unavailable = new WorkBoardReadError();
  let json: unknown;
  try { json = JSON.parse(stdout); } catch { throw unavailable; }
  const failure = boardError.safeParse(json);
  if (failure.success) {
    if (failure.data.error.code === "task_not_found") throw new StartRefusal("card_not_found", `${key} is not a Work Board card. Use the key of an existing card.`);
    throw unavailable;
  }
  const card = cardSchema.safeParse(json);
  if (!card.success) throw unavailable;
  if (card.data.project.linkedBbProjectId !== projectId) throw new StartRefusal("wrong_project", `${key} belongs to a Work Board project that is not linked to this bb project.`);
  return card.data;
}

export type WorkBoardCard = z.infer<typeof cardSchema>;

const launchLifecycle = z.object({
  task: z.object({ id: z.string().min(1), status: z.string().min(1), archivedAt: z.string().min(1).nullable() }),
  project: z.object({
    statuses: z.array(z.object({ id: z.string().min(1) })).min(1),
    workflowPolicy: z.object({
      doneStatus: z.string().min(1).nullable().optional(),
      canceledStatus: z.string().min(1).nullable().optional(),
    }).nullish(),
  }),
});

export function requireOpenCard(card: WorkBoardCard) {
  const { data } = launchLifecycle.safeParse(card);
  if (!data || !data.project.statuses.some(status => status.id === data.task.status)) {
    throw new StartRefusal("board_unavailable", `${card.task.key}: Work Board did not return verifiable card lifecycle data. Check Work Board and retry.`);
  }
  const { task, project } = data;
  const { doneStatus = "done", canceledStatus = "canceled" } = project.workflowPolicy ?? {};
  if (task.archivedAt !== null || task.status === doneStatus || task.status === canceledStatus) {
    throw new StartRefusal("card_not_open", `${card.task.key}: Restore or reopen this card, or choose another.`);
  }
}

const threadId = z.string().regex(/^thr_[A-Za-z0-9_-]+$/);
export const parentAttachments = z.object({
  taskThreads: z.array(z.object({
    taskId: z.string().min(1), threadId, role: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).nullable(),
    historicalLead: z.boolean(),
  })),
});
export const projectManager = z.object({ projectId: z.string(), values: z.object({ manager: threadId.nullable() }) });

export async function requireCardParent(
  sdk: BbPluginApi["sdk"], card: WorkBoardCard, projectId: string, parentId: string, signal: AbortSignal,
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const unverified = () => new StartRefusal("card_parent_role_unverified",
    `${card.task.key}: Cannot verify the card parent's authority. Retry when Work Board can verify the parent.`, true);
  const parent = await sdk.threads.get({ threadId: parentId, signal: deadline }).catch(() => null);
  if (!parent || parent.id !== parentId || parent.projectId !== projectId || parent.archivedAt != null || parent.deletedAt != null) {
    signal.throwIfAborted();
    throw unverified();
  }
  if (parent.parentThreadId === null) return;
  if (!threadId.safeParse(parent.parentThreadId).success || !card.task.id || !card.project.id) throw unverified();
  const taskId = card.task.id;
  const trackerId = card.project.id;
  const attachments = await sdk.plugins.callRpc({
    pluginId: "work-board", method: "listTaskThreads", input: { taskId, reconcile: false }, outputSchema: parentAttachments, signal: deadline,
  }).then(value => parentAttachments.parse(value)).catch(() => null);
  signal.throwIfAborted();
  const rows = attachments?.taskThreads.filter(row => row.threadId === parentId);
  const verified = !!attachments && !!rows && rows.length <= 1 && attachments.taskThreads.every(row => row.taskId === taskId);
  const attachment = verified ? rows?.[0] : undefined;
  if (attachment?.role === "lead" && !attachment.historicalLead) return;
  const manager = await sdk.plugins.callRpc({
    pluginId: "work-board", method: "config.get", input: { projectId: trackerId, key: "manager" }, outputSchema: projectManager, signal: deadline,
  }).then(value => projectManager.parse(value)).catch(() => null);
  signal.throwIfAborted();
  if (manager?.projectId !== trackerId) throw unverified();
  if (manager.values.manager === parentId) return;
  if (!verified) throw unverified();
  const role = attachment?.historicalLead ? "a former lead" : attachment?.role ?? (attachment ? "unassigned" : "unattached");
  throw new StartRefusal("card_parent_role_forbidden",
    `${card.task.key}: The parent is ${role}. Only the current card lead or project manager may start from a nested session. Ask this card's lead to start the child.`);
}

const trackerLinks = z.object({
  projects: z.array(z.object({ id: z.string().min(1), linkedBbProjectId: z.string().min(1).nullable() })),
});
const catalogWorkBoardVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export async function readLinkedTracker(sdk: BbPluginApi["sdk"], projectId: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const incompatible = () => new Error("Cannot verify catalog authority. Enable Work Board 0.169.0 or later with compatible project and manager reads, then retry.");
  const plugins = await sdk.plugins.list({ signal: deadline }).catch(() => { throw incompatible(); });
  const peer = plugins.plugins.find(plugin => plugin.id === "work-board");
  const version = peer?.enabled && catalogWorkBoardVersion.exec(peer.version);
  if (!version || !(Number(version[1]) > 0 || Number(version[2]) > 169 ||
    (Number(version[2]) === 169 && (Number(version[3]) > 0 || !version[4])))) throw incompatible();
  const result = await sdk.plugins.callRpc({ pluginId: "work-board", method: "listProjects", input: {}, outputSchema: trackerLinks, signal: deadline })
    .then(value => trackerLinks.parse(value)).catch(() => { throw incompatible(); });
  const matches = result.projects.filter(tracker => tracker.linkedBbProjectId === projectId);
  if (matches.length !== 1) throw new Error("Authority requires exactly one Work Board tracker linked to this BB project.");
  return matches[0].id;
}

export async function readLinkedProjectManager(sdk: BbPluginApi["sdk"], projectId: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const trackerId = await readLinkedTracker(sdk, projectId, deadline);
  const manager = await sdk.plugins.callRpc({ pluginId: "work-board", method: "config.get", input: { projectId: trackerId, key: "manager" }, outputSchema: projectManager, signal: deadline })
    .then(value => projectManager.parse(value)).catch(() => { throw new Error("Cannot verify catalog authority. Enable Work Board 0.169.0 or later with compatible project and manager reads, then retry."); });
  if (manager.projectId !== trackerId) throw new Error("Cannot verify catalog authority. Enable Work Board 0.169.0 or later with compatible project and manager reads, then retry.");
  if (!manager.values.manager) throw new Error("The linked Work Board tracker has no project manager.");
  const target = await sdk.threads.get({ threadId: manager.values.manager, signal: deadline }).catch(() => null);
  if (!target || target.id !== manager.values.manager || target.projectId !== projectId || target.archivedAt != null || target.deletedAt != null) throw new Error("The Work Board manager must be a live thread in this BB project.");
  if (await readLinkedTracker(sdk, projectId, deadline) !== trackerId) throw new Error("The Work Board tracker link changed.");
  deadline.throwIfAborted();
  return { target, trackerId };
}

export async function readCatalogProjectManager(sdk: BbPluginApi["sdk"], projectId: string, signal: AbortSignal) {
  return (await readLinkedProjectManager(sdk, projectId, signal)).target;
}
