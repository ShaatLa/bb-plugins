import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { getWorkflowPolicy, isClosedStatus, startsFromStatus } from "../shared/workflow-policy";
import type { TriageRoute } from "../triage/store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export type QueueMode = "off" | "on";
export type QueuePhase = "closed" | "pre" | "work";

export interface QueueEntry {
  taskId: string;
  key: string;
  title: string;
  status: string;
  position: number;
  addedBy: string;
  addedAt: string;
  /** The card's triage route, while its project has triage on. */
  route?: TriageRoute;
}
export type QueueKind = "executor" | "start";
/** The read-only projection of one destination's cards (`threadId` is the queued lead, null for the leadless ones); positions are the project-wide ranks. */
export interface ProjectQueue { projectId: string; kind: QueueKind; threadId: string | null; entries: QueueEntry[] }
/** One card of the project's single queue, in order; `threadId` is the queued lead, null when no lead is named. */
export interface ProjectQueueEntry extends QueueEntry { threadId: string | null }

/**
 * A project has one ordered queue in `task_queue`; `position` is the project-wide rank and `thread_id` names the queued lead. A card with no lead
 * carries this reserved `thread_id` (real ids begin with `thr_`). It never leaves the store: every output maps a stored row through `publicOwner`,
 * and every text says "no lead". A lead's "lane" is its cards in the project's order; the lane's first card is the lead's current one.
 */
export const START_QUEUE = "start";
export const publicOwner = (threadId: string): { kind: QueueKind; threadId: string | null } => (threadId === START_QUEUE ? { kind: "start", threadId: null } : { kind: "executor", threadId });
const ownerName = (threadId: string) => (threadId === START_QUEUE ? "no lead" : threadId);

interface TaskFacts { id: string; project_id: string; status: string; archived_at: string | null; key: string; title: string }
interface QueueRow { task_id: string; project_id: string; thread_id: string; position: number; added_by: string; added_at: string }
type Zone = { statuses: { id: string; requiresApprovedPlan?: boolean }[] | null; workflowPolicy: Parameters<typeof getWorkflowPolicy>[0]["workflowPolicy"] };

const nowIso = () => new Date().toISOString();

// A queue change (or any status change in a project that has a queue) asks for a fresh look at the queues' heads: a head that can start reminds the manager.
const queueListeners = new Set<(projectId: string) => void>();
export function onQueueChanged(listener: (projectId: string) => void): () => void {
  queueListeners.add(listener);
  return () => { queueListeners.delete(listener); };
}
/** Cards whose rank changed in one write (any destination), told after it: their metadata and the controls built on it refresh by card id. */
const shiftListeners = new Set<(projectId: string, taskIds: readonly string[]) => void>();
export function onQueueShifted(listener: (projectId: string, taskIds: readonly string[]) => void): () => void {
  shiftListeners.add(listener);
  return () => { shiftListeners.delete(listener); };
}
const notifyQueueShifted = (projectId: string, taskIds: readonly string[]) => { setTimeout(() => { for (const listener of shiftListeners) listener(projectId, taskIds); }, 0); };
export const notifyQueueChanged = (projectId: string) => { setTimeout(() => { for (const listener of queueListeners) listener(projectId); }, 0); };

/** `on` unless the owner turned it off; a project with no row (or a stored `trial` from before it was removed) is on. */
export function queueMode(db: Database, projectId: string): QueueMode {
  return db.prepare<[string], { mode: string }>("SELECT mode FROM queue_modes WHERE project_id=?").get(projectId)?.mode === "off" ? "off" : "on";
}

/** The owner's mode change, logged with its time. */
export function setQueueMode(db: Database, projectId: string, mode: QueueMode, actor = "owner", authorize?: () => string): void {
  db.transaction(() => {
    const by = authorize?.() ?? actor;
    const previous = queueMode(db, projectId);
    if (previous === mode) return;
    const at = nowIso();
    db.prepare<[string, string, string]>("INSERT INTO queue_modes(project_id, mode, changed_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET mode=excluded.mode, changed_at=excluded.changed_at").run(projectId, mode, at);
    db.prepare<[string, string, string, string, string]>("INSERT INTO task_queue_log(change_id, at, project_id, action, actor, cause) VALUES (?,?,?,'mode',?,?)")
      .run(randomUUID(), at, projectId, by, `${previous}->${mode}`);
  })();
}

export function zoneOf(db: Database, projectId: string): Zone {
  const row = db.prepare<[string], { statuses: string | null; workflow_policy: string | null }>("SELECT statuses, workflow_policy FROM projects WHERE id=?").get(projectId);
  if (!row) throw new Error(`Project not found: ${projectId}`);
  return { statuses: row.statuses ? JSON.parse(row.statuses) : null, workflowPolicy: row.workflow_policy ? JSON.parse(row.workflow_policy) : null };
}

/** `pre`: Backlog, Todo or the planning status; `work`: any other open status. */
export function queuePhase(zone: Zone, status: string): QueuePhase {
  if (isClosedStatus(zone, status)) return "closed";
  return startsFromStatus(zone, status) ? "pre" : "work";
}

const attachmentListeners = new WeakMap<Database, (taskId: string) => void>();
export function onStartQueueAttachmentChanged(db: Database, listener: (taskId: string) => void): () => void {
  attachmentListeners.set(db, listener);
  return () => { attachmentListeners.delete(db); };
}
export function notifyStartQueueAttachmentChanged(db: Database, taskId: string): void {
  attachmentListeners.get(db)?.(taskId);
}

function taskFacts(db: Database, taskId: string): TaskFacts {
  const row = db.prepare<[string], TaskFacts>("SELECT t.id, t.project_id, t.status, t.archived_at, p.prefix || '-' || t.number AS key, t.title FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId);
  if (!row) throw new Error(`Task not found: ${taskId}`);
  return row;
}

/** Every card of the project in its single order. */
export const projectRows = (db: Database, projectId: string) =>
  db.prepare<[string], QueueRow>("SELECT * FROM task_queue WHERE project_id=? ORDER BY position, added_at, task_id").all(projectId);
/** The cards of one destination (a lead, or the leadless ones) in the project's order. */
const queueRows = (db: Database, projectId: string, threadId: string) =>
  db.prepare<[string, string], QueueRow>("SELECT * FROM task_queue WHERE project_id=? AND thread_id=? ORDER BY position").all(projectId, threadId);
/** The lead's first card in the project's order: its current one, whatever its project-wide rank. */
export const laneFront = (db: Database, projectId: string, threadId: string): QueueRow | undefined => queueRows(db, projectId, threadId)[0];
/** The 1-based place of the card among its destination's cards (1 is the lead's current card); the project-wide rank is `position`. */
export const lanePosition = (db: Database, row: QueueRow): number =>
  db.prepare<[string, string, number], { n: number }>("SELECT COUNT(*) AS n FROM task_queue WHERE project_id=? AND thread_id=? AND position<=?").get(row.project_id, row.thread_id, row.position)!.n;
/** SQL for the same place; `alias` is the task_queue alias in the surrounding query. */
export const lanePositionSql = (alias: string) => `(SELECT COUNT(*) FROM task_queue lq WHERE lq.project_id=${alias}.project_id AND lq.thread_id=${alias}.thread_id AND lq.position<=${alias}.position)`;
export const rowOf = (db: Database, taskId: string) => db.prepare<[string], QueueRow>("SELECT * FROM task_queue WHERE task_id=?").get(taskId);

/** The change that put the card into the queue it is in now: a reorder keeps it, leaving and coming back makes a new one. */
export function currentStay(db: Database, taskId: string): { stay: string; threadId: string } | undefined {
  const row = rowOf(db, taskId);
  if (!row) return undefined;
  const add = db.prepare<[string, string], { change_id: string }>("SELECT change_id FROM task_queue_log WHERE task_id=? AND thread_id=? AND action='add' ORDER BY id DESC LIMIT 1").get(taskId, row.thread_id);
  return add ? { stay: add.change_id, threadId: row.thread_id } : undefined;
}

/** The queued card starts a new stay at the same rank, as if it left its queue and came back. */
export function renewStay(db: Database, taskId: string, cause: string): void {
  const row = rowOf(db, taskId);
  if (row) logRow(db, { changeId: randomUUID(), at: nowIso(), projectId: row.project_id, actor: "Work Board" }, row.thread_id, taskId, "add", cause, row.position, row.position);
}

/** How many times the card's status changed, so a card moved and moved back still counts as moved. */
export const statusRevision = (db: Database, taskId: string): number =>
  db.prepare<[string], { revision: number }>("SELECT revision FROM task_status_revisions WHERE task_id=?").get(taskId)?.revision ?? 0;

/** The queue stay and status a card had when its start was sent to the session it was queued for. */
export interface QueuedLaunch { stay: string | null; revision: number }
export function queuedLaunch(db: Database, taskId: string, threadId: string): QueuedLaunch | null {
  if (rowOf(db, taskId)?.thread_id !== threadId) return null;
  return { stay: currentStay(db, taskId)?.stay ?? null, revision: statusRevision(db, taskId) };
}

export function managerOf(db: Database, projectId: string): string | null {
  return db.prepare<[string], { manager: string | null }>("SELECT manager FROM attention_manager WHERE tracker_id=?").get(projectId)?.manager ?? null;
}

/** The queued lead edits its own cards, the project's manager any card of that project (a card with no lead: only it), the owner (the UI) any card. */
export function assertMayEdit(db: Database, projectId: string, threadId: string, actor: string): void {
  if (actor === "owner" || actor === threadId) return;
  const manager = managerOf(db, projectId);
  if (manager && actor === manager) return;
  if (threadId === START_QUEUE) throw new Error(`Only the project's manager${manager ? ` ${manager}` : ""} or the owner can change a card that has no lead`);
  throw new Error(`Only the lead ${threadId}${manager ? `, the project's manager ${manager}` : ""} or the owner can change this card`);
}

function assertQueueOn(db: Database, projectId: string): void {
  if (queueMode(db, projectId) === "off") throw new Error("the queue is off in this project");
}

interface Change { changeId: string; at: string; projectId: string; actor: string }
const logRow = (db: Database, change: Change, threadId: string, taskId: string, action: string, cause: string | null, oldPosition: number | null, newPosition: number | null, laneHead: boolean | null = null) =>
  db.prepare<(string | number | null)[]>("INSERT INTO task_queue_log(change_id, at, project_id, thread_id, task_id, action, actor, cause, old_position, new_position, lane_head_departure) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(change.changeId, change.at, change.projectId, threadId, taskId, action, change.actor, cause, oldPosition, newPosition, laneHead === null ? null : laneHead ? 1 : 0);

/**
 * Makes `order` the project's queue: inserts the new card, removes the dropped one, renumbers densely, and logs one row per affected card
 * with the card's own destination and its project-wide ranks. `primary` is the card the change is about; every other card whose rank moved is a shift.
 * A removal says whether the card was the first of its destination before the write (`lane_head_departure`).
 */
function applyOrder(db: Database, change: Change, order: string[], owners: ReadonlyMap<string, string>, primary: { taskId: string; action: "add" | "move" | "remove"; cause: string | null }): void {
  const rows = projectRows(db, change.projectId);
  const before = new Map(rows.map((row) => [row.task_id, row.position]));
  const firstOf = new Map<string, string>();
  for (const row of rows) if (!firstOf.has(row.thread_id)) firstOf.set(row.thread_id, row.task_id);
  const shiftAction = primary.action === "remove" ? "advance" : "move";
  const primaryOwner = owners.get(primary.taskId)!;
  if (primary.action === "remove") db.prepare<[string]>("DELETE FROM task_queue WHERE task_id=?").run(primary.taskId);
  order.forEach((taskId, index) => {
    const position = index + 1;
    const old = before.get(taskId) ?? null;
    const owner = owners.get(taskId)!;
    if (taskId === primary.taskId && primary.action === "add")
      db.prepare<(string | number)[]>("INSERT INTO task_queue(task_id, project_id, thread_id, position, added_by, added_at) VALUES (?,?,?,?,?,?)").run(taskId, change.projectId, owner, position, change.actor, change.at);
    else if (old !== position) db.prepare<[number, string]>("UPDATE task_queue SET position=? WHERE task_id=?").run(position, taskId);
    if (taskId === primary.taskId) logRow(db, change, owner, taskId, primary.action, primary.cause, old, position);
    else if (old !== position) logRow(db, change, owner, taskId, shiftAction, "shift", old, position);
  });
  if (primary.action === "remove") logRow(db, change, primaryOwner, primary.taskId, "remove", primary.cause, before.get(primary.taskId) ?? null, null, firstOf.get(primaryOwner) === primary.taskId);
  notifyQueueChanged(change.projectId);
  notifyQueueShifted(change.projectId, [primary.taskId, ...order.filter((taskId, index) => taskId !== primary.taskId && before.get(taskId) !== index + 1)]);
}

/** Within one lead's cards only the first may be in work; the other cards wait in a pre-work status. A card with no lead has no such rule. */
function assertOrder(db: Database, zone: Zone, order: readonly string[], owners: ReadonlyMap<string, string>, owner: string, moved: string): void {
  if (owner === START_QUEUE) return;
  order.filter((taskId) => owners.get(taskId) === owner).forEach((taskId, index) => {
    if (index === 0) return;
    const facts = taskFacts(db, taskId);
    if (queuePhase(zone, facts.status) === "pre") return;
    if (taskId === moved) throw new Error(`${facts.key} is in ${facts.status}: only the first card of a lead may be in work. Move it back to Todo first, or put it first.`);
    throw new Error(`This would put ${facts.key} (in ${facts.status}) behind another card of the same lead. Move ${facts.key} back to Todo, or out of the queue, first.`);
  });
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export interface QueueResult { changeId: string; taskId: string; kind: QueueKind; threadId: string | null; projectId: string; position: number }
const resultOf = (change: Change, taskId: string, owner: string, position: number): QueueResult => ({ changeId: change.changeId, taskId, ...publicOwner(owner), projectId: change.projectId, position });

const ownersOf = (rows: readonly QueueRow[]) => new Map(rows.map((row) => [row.task_id, row.thread_id]));
/** The owner and the project's manager may place a card at any rank; the queued lead only among its own cards. */
const isLeadOnly = (db: Database, projectId: string, owner: string, actor: string): boolean => {
  if (owner === START_QUEUE || actor === "owner") return false;
  const manager = managerOf(db, projectId);
  return actor === owner && actor !== manager;
};

/** Appends the card for the queued lead, or with `start` for no lead; with `position`, inserts it at that project-wide rank. Thread existence is checked by the caller. */
export function queueAdd(db: Database, input: { taskId: string; threadId?: string | undefined; start?: boolean | undefined; position?: number | undefined; actor: string }): QueueResult {
  return add(db, input, false);
}

/** Only for a card being created in the caller's surrounding transaction. */
export function queueNewTask(db: Database, taskId: string, actor: string): QueueResult {
  return add(db, { taskId, start: true, actor }, true);
}

/**
 * Work Board returns a card to the queue after an internally authorized transition: a new stay with no lead, first in the project's order,
 * so started work does not wait behind cards nobody started.
 */
export function queueReturnToPlanning(db: Database, taskId: string): QueueResult {
  return db.transaction(() => {
    leaveQueue(db, taskId, { cause: "plan defect", actor: "Work Board" });
    return add(db, { taskId, start: true, position: 1, actor: "Work Board" }, true);
  })();
}

function add(db: Database, input: { taskId: string; threadId?: string | undefined; start?: boolean | undefined; position?: number | undefined; actor: string }, internal: boolean): QueueResult {
  return db.transaction((): QueueResult => {
    if (Boolean(input.start) === Boolean(input.threadId)) throw new Error("Name a lead thread or no lead (start), exactly one");
    const owner = input.start ? START_QUEUE : input.threadId!;
    const task = taskFacts(db, input.taskId);
    const zone = zoneOf(db, task.project_id);
    if (task.archived_at) throw new Error(`${task.key} is archived`);
    if (queuePhase(zone, task.status) === "closed") throw new Error(`${task.key} is already closed`);
    if (!internal) assertMayEdit(db, task.project_id, owner, input.actor);
    assertQueueOn(db, task.project_id);
    const existing = rowOf(db, task.id);
    if (existing) throw new Error(`${task.key} is already queued #${existing.position} ${existing.thread_id === START_QUEUE ? "with" : "for"} ${ownerName(existing.thread_id)}; move or remove it first`);
    const rows = projectRows(db, task.project_id);
    const order = rows.map((row) => row.task_id);
    const position = clamp(input.position ?? order.length + 1, 1, order.length + 1);
    if (position <= order.length && isLeadOnly(db, task.project_id, owner, input.actor))
      throw new Error(`Only the project's manager or the owner can put a card ahead of others (rank ${position}). Add ${task.key} at the end, then reorder your own cards with bb work-board queue move`);
    order.splice(position - 1, 0, task.id);
    const owners = ownersOf(rows).set(task.id, owner);
    assertOrder(db, zone, order, owners, owner, task.id);
    const change: Change = { changeId: randomUUID(), at: nowIso(), projectId: task.project_id, actor: input.actor };
    applyOrder(db, change, order, owners, { taskId: task.id, action: "add", cause: null });
    return resultOf(change, task.id, owner, position);
  })();
}

/**
 * Places a queued card at a project-wide rank. The owner and the manager move any card anywhere. A queued lead reorders only its own cards among the ranks
 * they already hold (a rank held by another destination is refused); every other card keeps its rank.
 */
export function queueMove(db: Database, input: { taskId: string; position: number; actor: string }): QueueResult {
  return db.transaction((): QueueResult => {
    const task = taskFacts(db, input.taskId);
    const row = rowOf(db, task.id);
    if (!row) throw new Error(`${task.key} is not in a queue`);
    assertMayEdit(db, row.project_id, row.thread_id, input.actor);
    const zone = zoneOf(db, row.project_id);
    const rows = projectRows(db, row.project_id);
    const owners = ownersOf(rows);
    // A stale position is clamped to what the queue holds now; the log shows the result.
    const position = clamp(input.position, 1, rows.length);
    const change: Change = { changeId: randomUUID(), at: nowIso(), projectId: row.project_id, actor: input.actor };
    if (position === row.position) return resultOf(change, task.id, row.thread_id, position);
    let order: string[];
    if (isLeadOnly(db, row.project_id, row.thread_id, input.actor)) {
      if (rows[position - 1]!.thread_id !== row.thread_id) throw new Error(`Rank ${position} is held by ${ownerName(rows[position - 1]!.thread_id)}. You can move ${task.key} only among your own cards' ranks; the manager or the owner can place it elsewhere`);
      const slots = rows.map((entry, index) => (entry.thread_id === row.thread_id ? index : -1)).filter((index) => index >= 0);
      const lane = rows.filter((entry) => entry.thread_id === row.thread_id && entry.task_id !== task.id).map((entry) => entry.task_id);
      lane.splice(slots.indexOf(position - 1), 0, task.id);
      order = rows.map((entry) => entry.task_id);
      slots.forEach((slot, index) => { order[slot] = lane[index]!; });
    } else {
      order = rows.map((entry) => entry.task_id).filter((id) => id !== task.id);
      order.splice(position - 1, 0, task.id);
    }
    assertOrder(db, zone, order, owners, row.thread_id, task.id);
    applyOrder(db, change, order, owners, { taskId: task.id, action: "move", cause: null });
    return resultOf(change, task.id, row.thread_id, position);
  })();
}

export function queueRemove(db: Database, input: { taskId: string; actor: string }): QueueResult {
  return db.transaction((): QueueResult => {
    const task = taskFacts(db, input.taskId);
    const row = rowOf(db, task.id);
    if (!row) throw new Error(`${task.key} is not in a queue`);
    assertMayEdit(db, row.project_id, row.thread_id, input.actor);
    const change: Change = { changeId: randomUUID(), at: nowIso(), projectId: row.project_id, actor: input.actor };
    const rows = projectRows(db, row.project_id);
    applyOrder(db, change, rows.map((entry) => entry.task_id).filter((id) => id !== task.id), ownersOf(rows), { taskId: task.id, action: "remove", cause: null });
    return resultOf(change, task.id, row.thread_id, row.position);
  })();
}

/**
 * The card leaves its queue because of what happened to it (closed, review, archived, deleted, moved, scheduled, or an automatic
 * status change) and the cards behind it move up. Nobody is messaged: the manager is reminded when a lead's new first card can start (start-queue.ts).
 */
export function leaveQueue(db: Database, taskId: string, input: { cause: string; actor: string }): void {
  db.transaction(() => {
    const row = rowOf(db, taskId);
    if (!row) return;
    const change: Change = { changeId: randomUUID(), at: nowIso(), projectId: row.project_id, actor: input.actor };
    const rows = projectRows(db, row.project_id);
    applyOrder(db, change, rows.map((entry) => entry.task_id).filter((id) => id !== taskId), ownersOf(rows), { taskId, action: "remove", cause: input.cause });
  })();
}

/** Every card queued for an executor thread that is archived or deleted goes away; nobody is left to tell. */
export function dropThreadQueues(db: Database, threadId: string, cause: string): number {
  if (threadId === START_QUEUE) return 0;
  return db.transaction(() => {
    const tasks = db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_queue WHERE thread_id=? ORDER BY project_id, position DESC").all(threadId);
    for (const { task_id } of tasks) leaveQueue(db, task_id, { cause, actor: "Work Board" });
    return tasks.length;
  })();
}

/**
 * A status change of a queued card, inside the write's own transaction. Closing, or a lead's current card reaching the review
 * status, ends its place and promotes the lead's next card; a waiting card cannot enter work: a user path is refused, an
 * automatic path takes the card out of the queue with its cause.
 */
export function onStatusChange(db: Database, taskId: string, to: string, how: { automatic: boolean; by: string; cause?: string }): void {
  const row = rowOf(db, taskId);
  const projectId = row?.project_id ?? db.prepare<[string], { project_id: string }>("SELECT project_id FROM tasks WHERE id=?").get(taskId)?.project_id;
  // Any status change may unblock a lead's current card (a predecessor reaching Done): look again.
  if (projectId && db.prepare<[string], { one: number }>("SELECT 1 AS one FROM task_queue WHERE project_id=? LIMIT 1").get(projectId)) notifyQueueChanged(projectId);
  if (!row) return;
  const task = taskFacts(db, taskId);
  const zone = zoneOf(db, row.project_id);
  const phase = queuePhase(zone, to);
  if (row.thread_id === START_QUEUE) {
    // Work status is compatible with a successor waiting to launch.
    if (phase === "closed") leaveQueue(db, taskId, { cause: "closed", actor: how.by });
    return;
  }
  const review = to === getWorkflowPolicy(zone).reviewStatus;
  const place = lanePosition(db, row);
  if (phase === "closed") leaveQueue(db, taskId, { cause: "closed", actor: how.by });
  else if (place === 1 && review) leaveQueue(db, taskId, { cause: "review", actor: how.by });
  else if (phase === "work" && place >= 2) {
    if (!how.automatic) {
      const front = laneFront(db, row.project_id, row.thread_id)!;
      const frontKey = taskFacts(db, front.task_id).key;
      throw new Error(`${task.key} is queued behind ${frontKey} for ${ownerName(row.thread_id)} and cannot start yet. Bring it to the front of that lead's cards with bb work-board queue move ${task.key} --position ${front.position} (the card now first must leave work), or take it out with bb work-board queue remove ${task.key}.`);
    }
    leaveQueue(db, taskId, { cause: how.cause ?? "automatic", actor: how.by });
  }
}

type EntryRow = QueueRow & { key: string; title: string; status: string; route: TriageRoute | null };
const entryOf = (row: EntryRow): QueueEntry =>
  ({ taskId: row.task_id, key: row.key, title: row.title, status: row.status, position: row.position, addedBy: row.added_by, addedAt: row.added_at, ...(row.route ? { route: row.route } : {}) });
const ENTRY_SELECT = `SELECT q.*, p.prefix || '-' || t.number AS key, t.title, t.status, tr.route FROM task_queue q JOIN tasks t ON t.id=q.task_id JOIN projects p ON p.id=t.project_id
     LEFT JOIN task_triage tr ON tr.task_id=q.task_id AND p.triage_enabled=1`;

/** The legacy read: the cards grouped by destination (one group per lead, one for the leadless cards), each in the project's order with project-wide ranks. */
export function listQueue(db: Database, input: { threadId?: string | undefined; projectId?: string | undefined; start?: boolean | undefined }): ProjectQueue[] {
  if (!input.threadId && !input.projectId) throw new Error("threadId or projectId is required");
  if (input.threadId === START_QUEUE) throw new Error("threadId must be a lead thread; ask for the cards with no lead with start");
  if (input.start && !input.projectId) throw new Error("the cards with no lead belong to a project: give projectId");
  const rows = db.prepare<(string | null)[], EntryRow>(
    `${ENTRY_SELECT}
     WHERE (? IS NULL OR q.thread_id=?) AND (? IS NULL OR q.project_id=?) AND (${input.start ? "q.thread_id=?" : "? IS NULL"}) ORDER BY q.project_id, q.thread_id, q.position`).all(input.threadId ?? null, input.threadId ?? null, input.projectId ?? null, input.projectId ?? null, input.start ? START_QUEUE : null);
  const grouped = new Map<string, ProjectQueue>();
  for (const row of rows) {
    const groupKey = JSON.stringify([row.project_id, row.thread_id]);
    const queue = grouped.get(groupKey) ?? { projectId: row.project_id, ...publicOwner(row.thread_id), entries: [] };
    queue.entries.push(entryOf(row));
    grouped.set(groupKey, queue);
  }
  return [...grouped.values()];
}

/** The project's one queue: every card in order with the lead it is queued for (null: none). */
export function listProjectQueue(db: Database, projectId: string): ProjectQueueEntry[] {
  const rows = db.prepare<[string], EntryRow>(
    `${ENTRY_SELECT}
     WHERE q.project_id=? ORDER BY q.position, q.added_at, q.task_id`).all(projectId);
  return rows.map((row) => ({ ...entryOf(row), threadId: publicOwner(row.thread_id).threadId }));
}

/** The queue place of each card, for the card metadata and `show --json`: the project-wide rank, and the place among the same lead's cards (1 is the lead's current card). */
export function queuePlaces(db: Database, taskIds: readonly string[]): Map<string, { kind: QueueKind; threadId: string | null; position: number; lanePosition: number }> {
  const rows = db.prepare<[string], { task_id: string; thread_id: string; position: number; lane: number }>(
    `SELECT q.task_id, q.thread_id, q.position, ${lanePositionSql("q")} AS lane FROM task_queue q WHERE q.task_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(taskIds));
  return new Map(rows.map((row) => [row.task_id, { ...publicOwner(row.thread_id), position: row.position, lanePosition: row.lane }]));
}
