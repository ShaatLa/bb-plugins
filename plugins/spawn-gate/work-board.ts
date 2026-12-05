import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { StartRefusal } from "./refusal";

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

export function showWorkBoardCard(env: Parameters<typeof readWorkBoard>[0], key: string, signal: AbortSignal) {
  return readWorkBoard(env, ["show", key, "--json", "--comments", "0"], signal);
}

export function legacyWorkBoardSetting(error: unknown, key: "sessionRoles" | "requireRecapApproval") {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "handler_error") return false;
  const message = error.message.replace(/^HTTP 500: /, "");
  const prefix = `Unknown setting ${key}; known: `;
  return message.startsWith(prefix) && /^[\w., ]+$/.test(message.slice(prefix.length));
}

export function scriptCardSelectors(args: string[]) {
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
  if (!cards.length || !roles.length) return;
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
