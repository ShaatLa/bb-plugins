import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isDoneIn } from "../db/status-sql";
import { createOnceNotices, liveManager, type NoticeRow } from "../notices/once";
import { resolveMode } from "../schedule/policy";
import { startArgsSetting } from "../schedule/service";
import { activeStart } from "../schedule/store";
import { formatStartTime, joinArgs, splitArgs } from "../schedule/when";
import { errorMessage } from "../shared/errors";
import { taskMarkdownLink } from "../shared/task-link";
import { hostCapacity, room, type Capacity } from "./capacity";
import { managerOf, queuePhase, START_QUEUE, zoneOf } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;


// --- The queue's cards, its head and why each waits ---

export interface StartQueueCard {
  taskId: string; key: string; title: string; status: string; position: number; stayId: string | null;
  blockedBy: { key: string; status: string }[]; scheduledAt: string | null;
}

/** The change that put the card into the start queue now: a reorder keeps it, leaving and coming back makes a new one. */
export const stayOf = (db: Database, taskId: string): string | null =>
  db.prepare<[string, string], { change_id: string }>("SELECT change_id FROM task_queue_log WHERE task_id=? AND thread_id=? AND action='add' ORDER BY id DESC LIMIT 1").get(taskId, START_QUEUE)?.change_id ?? null;

export function startQueueCards(db: Database, projectId: string): StartQueueCard[] {
  const rows = db.prepare<[string, string], { task_id: string; position: number; key: string; title: string; status: string }>(
    "SELECT q.task_id, q.position, p.prefix || '-' || t.number AS key, t.title, t.status FROM task_queue q JOIN tasks t ON t.id=q.task_id JOIN projects p ON p.id=t.project_id WHERE q.project_id=? AND q.thread_id=? ORDER BY q.position").all(projectId, START_QUEUE);
  const blockers = db.prepare<[string], { key: string; status: string }>(
    `SELECT p.prefix || '-' || t.number AS key, t.status FROM task_dependencies d JOIN tasks t ON t.id=d.blocking_task_id JOIN projects p ON p.id=t.project_id
     WHERE d.task_id=? AND NOT ${isDoneIn("t")} ORDER BY p.prefix, t.number`);
  return rows.map((row) => ({
    taskId: row.task_id, key: row.key, title: row.title, status: row.status, position: row.position, stayId: stayOf(db, row.task_id),
    blockedBy: blockers.all(row.task_id), scheduledAt: activeStart(db, row.task_id)?.startAt ?? null,
  }));
}

/** The first card with every predecessor Done and no active scheduled start; the others keep their place and show why they wait. */
export const startQueueHead = (cards: readonly StartQueueCard[]) => cards.find((card) => !card.blockedBy.length && !card.scheduledAt);

export type WaitingReason = "blocked" | "scheduled" | "behind_head" | "capacity_full" | "capacity_unknown" | "no_manager" | "no_live_manager" | "ready" | "reminding" | "reminder_failed" | "reminded" | "reminder_unconfirmed" | "reminder_on_card";
export interface Waiting { reason: WaitingReason; detail: string; readAt?: string }

interface ReminderState { created_at: string; state: string; attempts: number; last_error: string | null }
const reminderOf = (db: Database, taskId: string, stayId: string | null) =>
  stayId ? db.prepare<[string, string], ReminderState>("SELECT created_at, state, attempts, last_error FROM task_start_reminders WHERE task_id=? AND stay_id=? AND state<>'canceled'").get(taskId, stayId) : undefined;

/** What became of the reminder, in the waiting line's words; sent is the only state that says the manager was told. */
function reminderLine(row: ReminderState): { reason: WaitingReason; detail: string } {
  switch (row.state) {
    case "sent": return { reason: "reminded", detail: `ready — the manager was reminded ${formatStartTime(row.created_at)}` };
    case "unknown": case "unknown_on_card": return { reason: "reminder_unconfirmed", detail: "ready — reminder sent, delivery unconfirmed" };
    case "on_card": return { reason: "reminder_on_card", detail: "ready — no live manager; written on the card" };
    case "sending": return { reason: "reminding", detail: "ready — reminder being sent" };
    default:
      return row.attempts > 0 || row.state === "failed_on_card"
        ? { reason: "reminder_failed", detail: `ready — reminder not delivered: ${row.last_error ?? "delivery failed"}, retrying` }
        : { reason: "reminding", detail: "ready — reminder being sent" };
  }
}

/** Why each card of the project's start queue is not started yet. Capacity belongs to the machine, so only the head carries it. */
export async function startQueueWaiting(bb: BbPluginApi, projectId: string): Promise<Map<string, Waiting>> {
  const db = bb.storage.database();
  const cards = startQueueCards(db, projectId), head = startQueueHead(cards);
  const result = new Map<string, Waiting>();
  for (const card of cards) {
    if (card.blockedBy.length) result.set(card.taskId, { reason: "blocked", detail: `blocked by ${card.blockedBy.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}` });
    else if (card.scheduledAt) result.set(card.taskId, { reason: "scheduled", detail: `scheduled for ${formatStartTime(card.scheduledAt)}` });
    else if (head && card.taskId !== head.taskId) result.set(card.taskId, { reason: "behind_head", detail: `waiting behind ${head.key}` });
  }
  if (!head) return result;
  const capacity = await hostCapacity(bb, projectId);
  const row = reminderOf(db, head.taskId, head.stayId);
  const host = capacity.hostName ?? capacity.hostId ?? "the host";
  const capacityText = capacity.state === "unknown" ? `capacity unknown: ${capacity.reason}` : capacity.state === "full" ? `capacity full on ${host} (${room(capacity)})` : `${host} has room (${room(capacity)})`;
  let waiting: Waiting;
  if (row) { const line = reminderLine(row); waiting = { reason: line.reason, detail: `${line.detail}; ${capacityText}` }; }
  else if (capacity.state !== "free") waiting = { reason: capacity.state === "full" ? "capacity_full" : "capacity_unknown", detail: capacityText };
  else {
    // Liveness is read as the reminder's delivery reads it: the manager thread itself, never an ancestor; a failed read says nothing.
    const manager = await liveManager(bb, db, projectId).catch(() => ({ state: "live" as const }));
    waiting = manager.state === "none" ? { reason: "no_manager", detail: "No manager to remind" }
      : manager.state === "gone" ? { reason: "no_live_manager", detail: "ready — no live manager: the reminder will be written on the card" }
      : { reason: "ready", detail: `ready — ${capacityText}` };
  }
  result.set(head.taskId, { ...waiting, readAt: capacity.readAt });
  return result;
}

/** The waiting reasons of those of `taskIds` that sit in a start queue; capacity is read once per project (through the cache). */
export async function startQueueWaitingFor(bb: BbPluginApi, taskIds: readonly string[]): Promise<Map<string, Waiting>> {
  const projects = bb.storage.database().prepare<[string, string], { project_id: string }>("SELECT DISTINCT project_id FROM task_queue WHERE thread_id=? AND task_id IN (SELECT value FROM json_each(?))").all(START_QUEUE, JSON.stringify(taskIds));
  const result = new Map<string, Waiting>();
  for (const { project_id } of projects) for (const [taskId, waiting] of await startQueueWaiting(bb, project_id)) result.set(taskId, waiting);
  return result;
}

// --- The one-time reminder to the project's manager ---

/** Capacity that stays unreadable this long sends the reminder anyway, so a broken read cannot stall the queue silently. */
export const UNKNOWN_REMINDER_MS = 15 * 60_000;

type ReminderRow = NoticeRow & { reminder_id: string; stay_id: string; kind: string; detail: string; created_at: string };
const detailOf = (row: ReminderRow) => JSON.parse(row.detail) as { title: string; host: string; running?: number; limit?: number; reason?: string; command: string; gate: boolean };

function reminderText(_db: Database, row: ReminderRow): string {
  const detail = detailOf(row), link = taskMarkdownLink(row.task_key);
  const how = detail.gate ? "(the project's default arguments; pass others after `--`)" : "(pass the provider and model you want)";
  const start = `Start it with: \`${detail.command}\` ${how}, or from the card.`;
  const text = row.kind === "ready"
    ? `${link} · ${detail.title} is next in the start queue and can start now: its predecessors are Done and ${detail.host} has room (${detail.running}/${detail.limit} running). ${start}`
    : `${link} · ${detail.title} is next in the start queue; its predecessors are Done, but capacity on ${detail.host} could not be read for 15 minutes (${detail.reason}). Check the host first. ${start}`;
  return text;
}

/**
 * The command the manager would run: in a Spawn Gate project `start KEY -- <the project's default builder arguments>`, so the arguments
 * can be checked before running it; otherwise `start KEY --agent provider/model` with no default arguments shown.
 */
async function startCommand(bb: BbPluginApi, projectId: string, key: string): Promise<{ command: string; gate: boolean }> {
  const db = bb.storage.database();
  const bbProjectId = db.prepare<[string], { id: string | null }>("SELECT linked_bb_project_id AS id FROM projects WHERE id=?").get(projectId)?.id;
  let gate = true;
  try { gate = !bbProjectId || (await resolveMode(bb, bbProjectId)) === "spawn_gate"; } catch { /* unreadable policy: the Spawn Gate form, as the default */ }
  if (!gate) return { command: `bb work-board start ${key} --agent provider/model`, gate };
  const args = splitArgs(startArgsSetting(db, projectId)).map((arg) => arg.replaceAll("{key}", key));
  return { command: `bb work-board start ${key} -- ${joinArgs(args)}`, gate };
}

/** The card is still in the stay the reminder was written for and still the head: anything else cancels a reminder not yet sent. */
function reminderIsStale(db: Database, row: ReminderRow): boolean {
  const card = row.task_id;
  const queued = db.prepare<[string, string], { project_id: string }>("SELECT project_id FROM task_queue WHERE task_id=? AND thread_id=?").get(card, START_QUEUE);
  if (!queued || stayOf(db, card) !== row.stay_id) return true;
  const head = startQueueHead(startQueueCards(db, queued.project_id));
  if (head?.taskId !== card) return true;
  return queuePhase(zoneOf(db, queued.project_id), head.status) !== "pre";
}

export const drainStartReminders = createOnceNotices<ReminderRow>({
  table: "task_start_reminders", key: "reminder_id", order: "created_at", label: "Start-queue reminder",
  marker: (row) => `<!-- work-board-start-reminder:${row.reminder_id} -->`, text: reminderText, stale: reminderIsStale, managerOnly: true,
});

/** Writes the head's reminder row unless the card already has one in this stay; false when it was written before or the card stopped being the head. */
function claimReminder(db: Database, projectId: string, card: StartQueueCard, kind: "ready" | "capacity_unknown", capacity: Capacity, how: { command: string; gate: boolean }): boolean {
  return db.transaction(() => {
    const now = startQueueHead(startQueueCards(db, projectId));
    if (!now || now.taskId !== card.taskId || !now.stayId || now.stayId !== card.stayId) return false;
    if (reminderOf(db, card.taskId, now.stayId)) return false;
    db.prepare<(string | null)[]>("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state) VALUES (?,?,?,?,?,?,?,'owner',?,'pending')")
      .run(randomUUID(), projectId, card.taskId, card.key, now.stayId, kind,
        JSON.stringify({ title: card.title, host: capacity.hostName ?? capacity.hostId ?? "the host", running: capacity.running, limit: capacity.limit, reason: capacity.reason, ...how }), new Date().toISOString());
    return true;
  })();
}

const unknownSince = new Map<string, number>();
export const resetUnknownWindows = () => unknownSince.clear();
const chains = new WeakMap<BbPluginApi, Promise<unknown>>();

/**
 * Looks at every project's start queue: when its head can start and the machine has room, the manager is reminded once. Capacity
 * `unknown` waits and sends only after 15 minutes in a row. One pass at a time; failures are logged, never thrown.
 */
export function sweepStartQueues(bb: BbPluginApi, onChanged: (projectId: string, taskId: string) => void = () => {}, nowMs: () => number = Date.now): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    const projects = db.prepare<[string], { project_id: string }>("SELECT DISTINCT project_id FROM task_queue WHERE thread_id=?").all(START_QUEUE).map((row) => row.project_id);
    for (const projectId of [...unknownSince.keys()]) if (!projects.includes(projectId)) unknownSince.delete(projectId);
    for (const projectId of projects) {
      try {
        const head = startQueueHead(startQueueCards(db, projectId));
        if (!head || !managerOf(db, projectId)) { unknownSince.delete(projectId); continue; }
        const capacity = await hostCapacity(bb, projectId, nowMs());
        let kind: "ready" | "capacity_unknown" | undefined;
        if (capacity.state === "unknown") {
          const since = unknownSince.get(projectId) ?? nowMs();
          unknownSince.set(projectId, since);
          if (nowMs() - since >= UNKNOWN_REMINDER_MS) kind = "capacity_unknown";
        } else {
          unknownSince.delete(projectId);
          if (capacity.state === "free") kind = "ready";
        }
        if (kind && claimReminder(db, projectId, head, kind, capacity, await startCommand(bb, projectId, head.key))) onChanged(projectId, head.taskId);
      } catch (error) { bb.log.warn(`Start queue of ${projectId} could not be checked: ${errorMessage(error)}`); }
    }
    await drainStartReminders(bb);
  }).catch((error: unknown) => bb.log.warn(`Start queue sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
