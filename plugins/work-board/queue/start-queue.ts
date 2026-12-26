import { randomUUID } from "node:crypto";
import type { TasksApiStore } from "../api";
import { projectHold, queueHoldText, readFactsIfLimited, startsOnlyAt, type QueueHold } from "../active-limit/admission";
import { computeOccupancy, type WorkFacts } from "../active-limit/occupancy";
import { startCap } from "../active-limit/started";
import { getLimit, recordAudit, START_QUEUE_PATH } from "../active-limit/store";
import { dispatchOrder } from "../pause/returners";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isDoneIn } from "../db/status-sql";
import { createOnceNotices, liveManager, type NoticeRow } from "../notices/once";
import { resolveMode } from "../schedule/policy";
import { resolveParent, startArgsSetting } from "../schedule/service";
import { activeStart, resolveCommand, type StartState } from "../schedule/store";
import { formatStartTime, joinArgs, splitArgs } from "../schedule/when";
import { errorMessage } from "../shared/errors";
import { assertSessionDeliverable } from "../steer";
import { isClosedStatus } from "../shared/workflow-policy";
import { taskMarkdownLink } from "../shared/task-link";
import { hostCapacity, room, type Capacity } from "./capacity";
import { inspectStartEligibility, removeStartedStartQueueCard } from "./start-eligibility";
import { currentStay, managerOf, queuePhase, START_QUEUE, zoneOf } from "./store";
import { inFlightQueueStart, unsettledQueueDelivery, unsettledText } from "./queue-starts";
import { autoDispatchEnabled } from "./auto-settings";
import { autoCardBlock, unassignedCandidateSkip, unassignedHeadHold } from "./auto-eligibility";
import { prepareUnassignedBuilderArgs, resolveAutoPlacement, verifyAutoManager } from "./auto-unassigned";
import { repeatOn } from "./reminder-settings";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
/** The host facts read for a project with a limit (none without one, or without a store: then Work Board's own records stand in, counting what they cannot disprove). */
type Host = { facts?: WorkFacts; verified?: boolean };
const hostOf = (bb: BbPluginApi, store: TasksApiStore | undefined, projectId: string): Promise<Host> => (store ? readFactsIfLimited(bb, store, projectId) : Promise.resolve({}));


// --- The queue's cards, its head and why each waits ---

/** What to do about a skip that does not end by itself. */
const SKIP_ADVICE: Record<string, string> = {
  "the card is already in work": "; move it to a not-started or planning status, or start it by hand",
  "the card already has a lead": "; detach that lead, or start it by hand",
};

export interface StartQueueCard {
  taskId: string; key: string; title: string; status: string; position: number; stayId: string | null;
  blockedBy: { key: string; status: string }[]; startState: StartState | null;
}

/** The change that put the card into the queue (the start queue unless `owner` is an executor thread) now: a reorder keeps it, leaving and coming back makes a new one. */
export const stayOf = (db: Database, taskId: string, owner: string = START_QUEUE): string | null =>
  db.prepare<[string, string], { change_id: string }>("SELECT change_id FROM task_queue_log WHERE task_id=? AND thread_id=? AND action='add' ORDER BY id DESC LIMIT 1").get(taskId, owner)?.change_id ?? null;

/** The cards with no lead in dispatch order (urgent first, see `dispatchOrder`), so every choice of the head agrees; `position` stays the stored rank. */
export const startQueueCards = (db: Database, projectId: string): StartQueueCard[] => dispatchOrder(db, projectId, queueCards(db, projectId, START_QUEUE), (card) => card.taskId);

/** The cards of one destination in the project's order (the cards with no lead, or one lead's), with what blocks each; `position` is the project-wide rank. */
export function queueCards(db: Database, projectId: string, owner: string): StartQueueCard[] {
  const rows = db.prepare<[string, string], { task_id: string; position: number; key: string; title: string; status: string }>(
    "SELECT q.task_id, q.position, p.prefix || '-' || t.number AS key, t.title, t.status FROM task_queue q JOIN tasks t ON t.id=q.task_id JOIN projects p ON p.id=t.project_id WHERE q.project_id=? AND q.thread_id=? ORDER BY q.position").all(projectId, owner);
  const blockers = db.prepare<[string], { key: string; status: string }>(
    `SELECT p.prefix || '-' || t.number AS key, t.status FROM task_dependencies d JOIN tasks t ON t.id=d.blocking_task_id JOIN projects p ON p.id=t.project_id
     WHERE d.task_id=? AND NOT ${isDoneIn("t")} ORDER BY p.prefix, t.number`);
  return rows.map((row) => ({
    taskId: row.task_id, key: row.key, title: row.title, status: row.status, position: row.position, stayId: stayOf(db, row.task_id, owner),
    blockedBy: blockers.all(row.task_id), startState: activeStart(db, row.task_id)?.state ?? null,
  }));
}

/** The first card with every predecessor Done, and no unfinished or unresolved start; the others keep their place and show why they wait. */
export const startQueueHead = (cards: readonly StartQueueCard[]) => cards.find((card) => !card.blockedBy.length && !card.startState);

export type WaitingReason = "blocked" | "start_unresolved" | "behind_head" | "project_limit" | "capacity_full" | "capacity_unknown" | "no_manager" | "no_live_manager" | "ready" | "reminding" | "reminder_failed" | "reminded" | "reminder_unconfirmed" | "reminder_on_card" | "auto_start" | "auto_launching" | "auto_retry_wait" | "auto_refused" | "auto_reconcile" | "auto_manager_wait" | "auto_gate_wait" | "auto_skipped" | "delivery_held";
/** `cap`: the started cap holds the card, not the active limit. */
export interface Waiting { reason: WaitingReason; detail: string; readAt?: string; blockers?: StartQueueCard["blockedBy"]; cap?: true }
/** `atLimit`: a look ahead at that limit, where `ready` means a manual start would go through only under it. Reminders are not read: a sent one proves nothing about now. */
export interface WaitingOptions { atLimit?: number }
function blockedWaiting(blockers: StartQueueCard["blockedBy"]): Waiting {
  return { reason: "blocked", detail: `blocked by ${blockers.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}`, blockers };
}

const limitWaiting = (hold: QueueHold): Waiting => ({ reason: "project_limit", detail: queueHoldText(hold), ...(hold.cap ? { cap: true as const } : {}) });

/** The line of each card the started cap holds back, from one count of the project; none with the limit off. */
function capLines(db: Database, projectId: string, host: Host): (taskId: string) => Waiting | undefined {
  if (getLimit(db, projectId).limit === null) return () => undefined;
  const { cap, started, datePaused, capped } = startCap(db, projectId, computeOccupancy(db, projectId, host.facts, host.verified).holders);
  const readAt = new Date().toISOString();
  return (taskId) => (capped(taskId) ? { ...limitWaiting({ occupied: started.size, limit: cap!, cap: { datePaused } }), readAt } : undefined);
}

function unresolvedWaiting(card: StartQueueCard): Waiting {
  return { reason: "start_unresolved", detail: card.startState === "unknown" ? `the outcome of its start is unknown; check the project's threads, then ${resolveCommand(card.key)}` : "a start of this card is in progress" };
}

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

/**
 * The live checks of a manual start beyond the queue's own: no delivery of the card is unsettled, and someone can take it: the lead it is queued for,
 * or for a card with no lead a live parent for the new session. A failed read proves nothing.
 */
async function canStartByHand(bb: BbPluginApi, projectId: string, taskId: string, leadThreadId?: string): Promise<boolean> {
  const db = bb.storage.database();
  if (unsettledQueueDelivery(db, taskId)) return false;
  try {
    if (!leadThreadId) return Boolean(await resolveParent(bb, db, "owner", projectId));
    const thread = await bb.sdk.threads.get({ threadId: leadThreadId });
    if (thread.deletedAt != null || thread.archivedAt != null || thread.status === "stopping") return false;
    await assertSessionDeliverable(bb, thread.id, thread);
    return true;
  } catch { return false; }
}

/** Why each card of the project's start queue is not started yet. Capacity belongs to the machine, so only the head carries it. */
export async function startQueueWaiting(bb: BbPluginApi, projectId: string, store?: TasksApiStore, options: WaitingOptions = {}): Promise<Map<string, Waiting>> {
  const db = bb.storage.database();
  const cards = startQueueCards(db, projectId);
  const result = new Map<string, Waiting>();
  const auto = autoDispatchEnabled(db, projectId);

  if (!auto) {
    // Even when automatic dispatch is disabled, surface any still-unresolved automatic attempt on its card.
    for (const card of cards) {
      const autoActive = activeStart(db, card.taskId);
      if (autoActive?.origin === "auto_unassigned") {
        const hold = unassignedHeadHold(db, card.taskId, card.stayId);
        if (hold?.kind === "launching") { result.set(card.taskId, { reason: "auto_launching", detail: `launching a new ${autoActive.step ?? "lead"} session` }); continue; }
        if (hold?.kind === "reconcile") { result.set(card.taskId, { reason: "auto_reconcile", detail: hold.detail }); continue; }
      }
    }
    const head = startQueueHead(cards);
    const hostFacts = await hostOf(bb, store, projectId);
    const capped = capLines(db, projectId, hostFacts);
    for (const card of cards) {
      if (result.has(card.taskId)) continue;
      const atCap = card.blockedBy.length || card.startState ? undefined : capped(card.taskId);
      if (atCap) result.set(card.taskId, atCap);
      else if (card.blockedBy.length) result.set(card.taskId, blockedWaiting(card.blockedBy));
      else if (card.startState) result.set(card.taskId, unresolvedWaiting(card));
      else if (head && card.taskId !== head.taskId) result.set(card.taskId, { reason: "behind_head", detail: `waiting behind ${head.key}` });
    }
    if (!head || result.has(head.taskId)) return result;
    const proof = await inspectStartEligibility(bb, head.taskId);
    const stillQueued = () => {
      const stay = currentStay(db, head.taskId);
      return stay?.threadId === START_QUEUE && stay.stay === head.stayId;
    };
    if (!stillQueued()) return result;
    const row = options.atLimit === undefined ? reminderOf(db, head.taskId, head.stayId) : undefined;
    if (proof.kind !== "waiting" || !proof.current()) {
      if (proof.kind === "started" && proof.current()) return result;
      if (row) {
        const previous = reminderLine(row);
        result.set(head.taskId, { reason: previous.reason, detail: `${previous.detail.replace(/^ready — /, "")}; checking the attached sessions` });
      }
      return result;
    }
    // The project's active-card limit comes before the machine's thread capacity: they are different limits, and the head that needs a new slot waits for the project first,
    // reminded or not.
    const projectLimit = projectHold(db, head.taskId, hostFacts.facts, hostFacts.verified, options.atLimit);
    if (projectLimit) {
      if (proof.current() && stillQueued()) result.set(head.taskId, { ...limitWaiting(projectLimit), readAt: new Date().toISOString() });
      return result;
    }
    const capacity = await hostCapacity(bb, projectId);
    const host = capacity.hostName ?? capacity.hostId ?? "the host";
    const capacityText = capacity.state === "unknown" ? `machine capacity unknown: ${capacity.reason}` : capacity.state === "full" ? `machine capacity full on ${host} (${room(capacity)} threads)` : `machine capacity: ${host} has room (${room(capacity)} threads)`;
    let waiting: Waiting;
    if (row) { const line = reminderLine(row); waiting = { reason: line.reason, detail: `${line.detail}; ${capacityText}` }; }
    else if (capacity.state !== "free") waiting = { reason: capacity.state === "full" ? "capacity_full" : "capacity_unknown", detail: capacityText };
    else if (options.atLimit !== undefined) {
      if (!(await canStartByHand(bb, projectId, head.taskId)) || !startsOnlyAt(db, head.taskId, hostFacts.facts, hostFacts.verified, options.atLimit)) return result;
      waiting = { reason: "ready", detail: `ready — ${capacityText}` };
    } else {
      // Liveness is read as the reminder's delivery reads it: the manager thread itself, never an ancestor; a failed read says nothing.
      const manager = await liveManager(bb, db, projectId).catch(() => ({ state: "live" as const }));
      waiting = manager.state === "none" ? { reason: "no_manager", detail: "No manager to remind" }
        : manager.state === "gone" ? { reason: "no_live_manager", detail: "ready — no live manager: the reminder will be written on the card" }
        : { reason: "ready", detail: `ready — ${capacityText}` };
    }
    if (proof.current() && stillQueued())
      result.set(head.taskId, { ...waiting, readAt: capacity.readAt });
    return result;
  }

  // Automatic mode: same candidate rules as selectAndStart (skipping closed/work/assigned/blocked/paused/question/scheduled).
  const nowMs = Date.now();
  let head: StartQueueCard | undefined;
  const candidateProofs = new Map<string, Extract<Awaited<ReturnType<typeof inspectStartEligibility>>, { kind: "waiting" }>>();
  const hostFacts = await hostOf(bb, store, projectId);
  const capped = capLines(db, projectId, hostFacts);
  for (const card of cards) {
    const skip = unassignedCandidateSkip(db, card.taskId, { nowMs });
    if (skip) {
      if (card.blockedBy.length) result.set(card.taskId, blockedWaiting(card.blockedBy));
      else if (card.startState) result.set(card.taskId, unresolvedWaiting(card));
      else result.set(card.taskId, { reason: "auto_skipped", detail: `not started automatically: ${skip}${SKIP_ADVICE[skip] ?? ""}` });
      // Even if a skipped card has an unresolved auto attempt (e.g., it was closed/paused during reconciliation), keep the reconciliation hold visible.
      const hold = unassignedHeadHold(db, card.taskId, card.stayId, nowMs);
      if (hold?.kind === "launching") result.set(card.taskId, { reason: "auto_launching", detail: "launching a new lead session" });
      else if (hold?.kind === "reconcile") result.set(card.taskId, { reason: "auto_reconcile", detail: hold.detail });
      continue;
    }
    // A capped card is never the head: the dispatcher passes it over.
    const atCap = capped(card.taskId);
    if (atCap) { result.set(card.taskId, atCap); continue; }
    if (!head) {
      const hold = unassignedHeadHold(db, card.taskId, card.stayId, nowMs);
      if (hold) {
        head = card;
        continue;
      }
      const proof = await inspectStartEligibility(bb, card.taskId);
      if (proof.kind === "started") continue;
      head = card;
      if (proof.kind === "waiting" && proof.current()) candidateProofs.set(card.taskId, proof);
    } else {
      result.set(card.taskId, { reason: "behind_head", detail: `waiting behind ${head.key}` });
    }
  }
  if (!head) return result;
  const stillQueued = () => {
    const stay = currentStay(db, head.taskId);
    return stay?.threadId === START_QUEUE && stay.stay === head.stayId;
  };
  if (!stillQueued()) return result;

  const hold = unassignedHeadHold(db, head.taskId, head.stayId, nowMs);
  if (hold) {
    if (hold.kind === "launching") result.set(head.taskId, { reason: "auto_launching", detail: "launching a new lead session" });
    else if (hold.kind === "reconcile") result.set(head.taskId, { reason: "auto_reconcile", detail: hold.detail });
    else if (hold.kind === "retry_wait") result.set(head.taskId, { reason: "auto_retry_wait", detail: `retrying automatic start at ${formatStartTime(hold.retryAfter)}: ${hold.reason}` });
    else result.set(head.taskId, { reason: "auto_refused", detail: `automatic start refused: ${hold.reason}` });
    return result;
  }

  const proof = candidateProofs.get(head.taskId);
  if (!proof || !proof.current()) {
    result.set(head.taskId, { reason: "auto_gate_wait", detail: "checking attached sessions before automatic start" });
    return result;
  }

  const projectLimit = projectHold(db, head.taskId, hostFacts.facts, hostFacts.verified, options.atLimit);
  if (projectLimit) {
    if (proof.current() && stillQueued()) result.set(head.taskId, { ...limitWaiting(projectLimit), readAt: new Date().toISOString() });
    return result;
  }

  const bbProjectId = db.prepare<[string], { id: string | null }>("SELECT linked_bb_project_id AS id FROM projects WHERE id=?").get(projectId)?.id ?? null;
  const manager = await verifyAutoManager(bb, db, projectId, bbProjectId);
  if (!manager.ok) {
    if (proof.current() && stillQueued()) result.set(head.taskId, { reason: "auto_manager_wait", detail: `waiting for project manager: ${manager.reason}` });
    return result;
  }

  const argsResult = prepareUnassignedBuilderArgs(db, projectId, head.key);
  if (!argsResult.ok) {
    if (proof.current() && stillQueued()) result.set(head.taskId, { reason: "auto_gate_wait", detail: argsResult.reason });
    return result;
  }

  const placement = await resolveAutoPlacement(bb, db, projectId, { fresh: false, nowMs });
  if (!proof.current() || !stillQueued()) return result;
  if (placement.kind === "gate_wait") {
    result.set(head.taskId, { reason: "auto_gate_wait", detail: placement.reason });
  } else if (placement.kind === "capacity_full") {
    result.set(head.taskId, { reason: "capacity_full", detail: `machine capacity full on ${placement.hostName} (${room(placement.capacity)} threads)`, readAt: placement.capacity.readAt });
  } else if (placement.kind === "capacity_unknown") {
    result.set(head.taskId, { reason: "capacity_unknown", detail: `machine capacity unknown: ${placement.reason}`, ...(placement.capacity?.readAt ? { readAt: placement.capacity.readAt } : {}) });
  } else {
    result.set(head.taskId, { reason: "auto_start", detail: `ready — starts automatically in a new lead session on ${placement.hostName} (${room(placement.capacity)} threads)`, readAt: placement.capacity.readAt });
  }
  return result;
}

/** With automatic dispatch off: whether a queue head could be started by hand only if the project's limit were `atLimit`. */
export async function hasReadyHead(bb: BbPluginApi, projectId: string, store: TasksApiStore, atLimit: number): Promise<boolean> {
  const options = { atLimit };
  const lines = [...(await startQueueWaiting(bb, projectId, store, options)).values(), ...(await executorQueueWaiting(bb, projectId, store, options)).values()];
  return lines.some((line) => line.reason === "ready");
}

/** The waiting reasons of those of `taskIds` that sit in a queue; a start queue's capacity is read once per project (through the cache). */
export async function queueWaitingFor(bb: BbPluginApi, taskIds: readonly string[], store?: TasksApiStore): Promise<Map<string, Waiting>> {
  const rows = bb.storage.database().prepare<[string], { project_id: string }>("SELECT DISTINCT project_id FROM task_queue WHERE task_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(taskIds));
  const result = new Map<string, Waiting>();
  for (const { project_id } of rows) {
    for (const [taskId, waiting] of await executorQueueWaiting(bb, project_id, store)) result.set(taskId, waiting);
    for (const [taskId, waiting] of await startQueueWaiting(bb, project_id, store)) result.set(taskId, waiting);
  }
  return result;
}

// --- Executor queues: the first card, when it can start, and why each waits ---

/**
 * The first card of an executor queue when it can start: not started, every predecessor Done, no unresolved start, and no start to a session
 * sent or in flight in this stay. Only the first card may be in work, so no other card is ever the head.
 */
export function executorHead(db: Database, projectId: string, threadId: string): StartQueueCard | undefined {
  const first = queueCards(db, projectId, threadId)[0];
  if (!first || first.blockedBy.length || first.startState || queuePhase(zoneOf(db, projectId), first.status) !== "pre") return undefined;
  return startedInStay(db, first) ? undefined : first;
}
const startedInStay = (db: Database, card: StartQueueCard) =>
  Boolean(inFlightQueueStart(db, card.taskId)) || Boolean(db.prepare<[string, string | null], { one: number }>("SELECT 1 AS one FROM queue_starts WHERE task_id=? AND stay=? AND state='sent'").get(card.taskId, card.stayId));

/** The first card of every executor queue of the project, with its thread. */
export const executorQueues = (db: Database, projectId: string) =>
  db.prepare<[string, string], { thread_id: string }>("SELECT DISTINCT thread_id FROM task_queue WHERE project_id=? AND thread_id<>? ORDER BY thread_id").all(projectId, START_QUEUE).map((row) => row.thread_id);

/** Why each card of the project's executor queues is not started yet: the current card has no line, the first card waiting to start says what became of its reminder. */
export async function executorQueueWaiting(bb: BbPluginApi, projectId: string, store?: TasksApiStore, options: WaitingOptions = {}): Promise<Map<string, Waiting>> {
  const db = bb.storage.database();
  const result = new Map<string, Waiting>();
  const host = await hostOf(bb, store, projectId);
  for (const threadId of executorQueues(db, projectId)) {
    const cards = queueCards(db, projectId, threadId), first = cards[0]!;
    // The lead's current card is the first of its own cards, whatever its project-wide rank.
    for (const [index, card] of cards.entries()) {
      if (index === 0 && queuePhase(zoneOf(db, projectId), card.status) !== "pre") continue;
      if (card.blockedBy.length) result.set(card.taskId, blockedWaiting(card.blockedBy));
      else if (card.startState) result.set(card.taskId, unresolvedWaiting(card));
      else if (index > 0) result.set(card.taskId, { reason: "behind_head", detail: `waiting behind ${first.key}` });
    }
    const held = cards.map((card) => unsettledQueueDelivery(db, card.taskId)).find((delivery) => delivery?.state === "sent" && delivery.hold === "open");
    if (held) { const card = cards.find((entry) => entry.taskId === held.task_id); if (card) result.set(card.taskId, { reason: "delivery_held", detail: unsettledText(held, card.key) }); }
    const head = executorHead(db, projectId, threadId);
    if (!head) continue;
    if (autoDispatchEnabled(db, projectId) && store) {
      const block = autoCardBlock(db, head.taskId);
      if (!block) {
        // The card's own reason comes before the limit: the dispatcher would not send it even with a free slot.
        const proof = await inspectStartEligibility(bb, head.taskId);
        if (proof.kind !== "waiting") {
          result.set(head.taskId, { reason: "auto_skipped", detail: `not started automatically: ${proof.kind === "started" ? "a session attached to the card already counts as its executor" : "the sessions attached to the card could not be verified"}` });
          continue;
        }
      }
      const limited = block ? null : projectHold(db, head.taskId, host.facts, host.verified, options.atLimit);
      if (limited) result.set(head.taskId, limitWaiting(limited));
      else if (!block) result.set(head.taskId, { reason: "auto_start", detail: "starts automatically when a slot is free and the lead has no other active card" });
      else result.set(head.taskId, { reason: "ready", detail: block });
      continue;
    }
    const projectLimit = projectHold(db, head.taskId, host.facts, host.verified, options.atLimit);
    if (projectLimit) { result.set(head.taskId, limitWaiting(projectLimit)); continue; }
    if (options.atLimit !== undefined) {
      if (await canStartByHand(bb, projectId, head.taskId, threadId) && startsOnlyAt(db, head.taskId, host.facts, host.verified, options.atLimit)) result.set(head.taskId, { reason: "ready", detail: "ready" });
      continue;
    }
    const row = reminderOf(db, head.taskId, head.stayId);
    if (row) { result.set(head.taskId, reminderLine(row)); continue; }
    const manager = await liveManager(bb, db, projectId).catch(() => ({ state: "live" as const }));
    result.set(head.taskId, manager.state === "none" ? { reason: "no_manager", detail: "No manager to remind" }
      : manager.state === "gone" ? { reason: "no_live_manager", detail: "ready — no live manager: the reminder will be written on the card" }
      : { reason: "ready", detail: `ready — start it with bb work-board start ${head.key}` });
  }
  return result;
}

// --- The one-time reminder to the project's manager ---

/** Capacity that stays unreadable this long sends the reminder anyway, so a broken read cannot stall the queue silently. */
export const UNKNOWN_REMINDER_MS = 15 * 60_000;

type ReminderRow = NoticeRow & { reminder_id: string; stay_id: string; kind: string; detail: string; created_at: string };
type ReminderDetail = { title: string; host: string; running?: number; limit?: number; reason?: string; command: string; gate: boolean; executor?: string; session?: string; previous?: { key: string; how: string } };
const detailOf = (row: ReminderRow) => JSON.parse(row.detail) as ReminderDetail;

function reminderText(_db: Database, row: ReminderRow): string {
  const detail = detailOf(row), link = taskMarkdownLink(row.task_key);
  if (detail.executor) {
    const why = detail.previous ? `${detail.previous.key} ${detail.previous.how} and its predecessors are Done` : "its predecessors are Done";
    return `${link} · ${detail.title} is next in ${detail.session ?? detail.executor}'s queue and can start: ${why}. Start it with: \`${detail.command}\`, or from the card.`;
  }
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
export async function startCommand(bb: BbPluginApi, projectId: string, key: string): Promise<{ command: string; gate: boolean }> {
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
  // A project that repeats its reminders is told by one digest: a per-stay reminder not yet read by the manager is withdrawn.
  if (repeatOn(db, row.project_id)) return true;
  // When automatic dispatch is active (`auto` + queue on), both lead and start-queue reminders are obsolete.
  if (autoDispatchEnabled(db, row.project_id)) return true;
  const card = row.task_id, executor = detailOf(row).executor;
  if (executor) {
    // A lead's reminder is true while the card is still that lead's first card, in the same stay, and still can start.
    const place = db.prepare<[string, string], { project_id: string }>("SELECT project_id FROM task_queue WHERE task_id=? AND thread_id=?").get(card, executor);
    return !place || stayOf(db, card, executor) !== row.stay_id || executorHead(db, place.project_id, executor)?.taskId !== card;
  }
  const queued = db.prepare<[string, string], { project_id: string }>("SELECT project_id FROM task_queue WHERE task_id=? AND thread_id=?").get(card, START_QUEUE);
  if (!queued || stayOf(db, card) !== row.stay_id) return true;
  const head = startQueueHead(startQueueCards(db, queued.project_id));
  if (head?.taskId !== card) return true;
  return isClosedStatus(zoneOf(db, queued.project_id), head.status);
}

const startReminderMarker = "<!-- work-board-start-reminder:";
const startReminderId = /<!-- work-board-start-reminder:([^\s]+) -->/;
export const isStartReminder = (text: string) => text.includes(startReminderMarker);

async function checkProjectReminder(bb: BbPluginApi, row: ReminderRow) {
  const db = bb.storage.database();
  if (reminderIsStale(db, row)) return { state: "stale" } as const;
  const proof = await inspectStartEligibility(bb, row.task_id);
  removeStartedStartQueueCard(db, row.task_id, row.stay_id, proof);
  if (reminderIsStale(db, row)) return { state: "stale" } as const;
  if (proof.kind !== "waiting" || !proof.current()) return { state: "unknown" } as const;
  return { state: "valid", current: proof.current } as const;
}

/** Revalidate only project start reminders; executor-queue markers share the same ledger. */
export async function inspectQueuedStartReminder(bb: BbPluginApi, text: string) {
  const db = bb.storage.database();
  const id = startReminderId.exec(text)?.[1];
  const row = id ? db.prepare<[string], ReminderRow>("SELECT * FROM task_start_reminders WHERE reminder_id=?").get(id) : undefined;
  if (!id) return null;
  if (!row) return { state: "stale", key: "" } as const;
  if (detailOf(row).executor) return null;
  const checked = await checkProjectReminder(bb, row);
  if (checked.state !== "valid") return { state: checked.state, key: row.task_key };
  return { state: checked.state, key: row.task_key, current: () => !reminderIsStale(db, row) && checked.current() };
}

export const drainStartReminders = createOnceNotices<ReminderRow>({
  table: "task_start_reminders", key: "reminder_id", order: "created_at", label: "Start-queue reminder",
  marker: (row) => `${startReminderMarker}${row.reminder_id} -->`, text: reminderText, stale: reminderIsStale, managerOnly: true,
  async ready(bb, row) {
    if (detailOf(row).executor) return null;
    const checked = await checkProjectReminder(bb, row);
    return checked.state === "valid" ? checked.current : undefined;
  },
});

/** Writes the head's reminder row unless the card already has one in this stay; false when it was written before or the card stopped being the head. */
function claimReminder(db: Database, projectId: string, card: StartQueueCard, kind: "ready" | "capacity_unknown", capacity: Capacity, how: { command: string; gate: boolean }, host: Host = {}): boolean {
  return db.transaction(() => {
    // Read again in the write: a slot taken since the head was judged ready holds the reminder back.
    if (projectHold(db, card.taskId, host.facts, host.verified)) return false;
    const now = startQueueHead(startQueueCards(db, projectId));
    if (!now || now.taskId !== card.taskId || !now.stayId || now.stayId !== card.stayId) return false;
    if (isClosedStatus(zoneOf(db, projectId), now.status)) return false;
    if (reminderOf(db, card.taskId, now.stayId)) return false;
    db.prepare<(string | null)[]>("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state) VALUES (?,?,?,?,?,?,?,'owner',?,'pending')")
      .run(randomUUID(), projectId, card.taskId, card.key, now.stayId, kind,
        JSON.stringify({ title: card.title, host: capacity.hostName ?? capacity.hostId ?? "the host", running: capacity.running, limit: capacity.limit, reason: capacity.reason, ...how }), new Date().toISOString());
    return true;
  })();
}

/** An automated hold at the project's limit or started cap is written once while its cause stays the same. */
export function recordHeld(db: Database, projectId: string, card: Pick<StartQueueCard, "taskId" | "key">, hold: QueueHold): void {
  const cause = hold.cap ? `started cap reached: ${hold.occupied} of ${hold.limit} started (2× limit; ${hold.cap.datePaused} on date pause excluded); urgent exempt` : `${queueHoldText(hold)}; the reminder waits for a free slot`;
  recordAudit(db, { projectId, taskId: card.taskId, taskKey: card.key, path: START_QUEUE_PATH, actor: "Work Board", outcome: "held", occupancy: hold.occupied, limit: hold.limit, cause, dedupe: hold.cap ? `cap:${hold.limit}` : hold.unproven ? `proof:${hold.limit}:${hold.occupied}` : `${hold.limit}` });
}
/** The first reminder after a hold is the automatic resume. */
function recordResumed(db: Database, projectId: string, card: StartQueueCard): void {
  const last = db.prepare<[string], { outcome: string }>("SELECT outcome FROM active_card_audit WHERE task_id=? ORDER BY id DESC LIMIT 1").get(card.taskId);
  if (last?.outcome === "held") recordAudit(db, { projectId, taskId: card.taskId, taskKey: card.key, path: START_QUEUE_PATH, actor: "Work Board", outcome: "resumed", occupancy: null, limit: null, cause: "a slot freed: the queue head is reminded" });
}

/** The card that left the first place among the lead's cards just before this card's stay, when it reached review or was closed: it is why the card can start now. */
function previousCard(db: Database, projectId: string, threadId: string, taskId: string): { key: string; how: string } | undefined {
  const row = db.prepare<[string, string, string, string, string], { key: string; cause: string }>(
    `SELECT p.prefix || '-' || t.number AS key, l.cause FROM task_queue_log l JOIN tasks t ON t.id=l.task_id JOIN projects p ON p.id=t.project_id
     WHERE l.project_id=? AND l.thread_id=? AND l.action='remove' AND (l.lane_head_departure=1 OR (l.lane_head_departure IS NULL AND l.old_position=1)) AND l.cause IN ('review','closed')
       AND l.id > COALESCE((SELECT MAX(id) FROM task_queue_log WHERE task_id=? AND thread_id=? AND action='add'), 0) AND l.task_id<>? ORDER BY l.id DESC LIMIT 1`).get(projectId, threadId, taskId, threadId, taskId);
  return row ? { key: row.key, how: row.cause === "review" ? "reached review" : "was closed" } : undefined;
}

/** Writes the reminder row of an executor queue's first card unless the stay has one; the session cannot be asked for its title inside the transaction, so it is read first. */
async function claimExecutorReminder(bb: BbPluginApi, projectId: string, threadId: string, host: Host = {}): Promise<string | undefined> {
  const db = bb.storage.database();
  const head = executorHead(db, projectId, threadId);
  if (!head?.stayId || reminderOf(db, head.taskId, head.stayId)) return undefined;
  // Held at the project's limit: no reminder yet (recorded once); it comes with the first free slot.
  const hold = projectHold(db, head.taskId, host.facts, host.verified);
  if (hold) { recordHeld(db, projectId, head, hold); return undefined; }
  const session = await bb.sdk.threads.get({ threadId }).then((thread) => thread.title ?? thread.titleFallback ?? threadId).catch(() => threadId);
  const claimed = db.transaction(() => {
    const now = executorHead(db, projectId, threadId);
    if (!now || now.taskId !== head.taskId || now.stayId !== head.stayId || reminderOf(db, now.taskId, now.stayId) || projectHold(db, now.taskId, host.facts, host.verified)) return undefined;
    const detail: ReminderDetail = { title: head.title, host: "", executor: threadId, session, command: `bb work-board start ${head.key}`, gate: false, ...(previousCard(db, projectId, threadId, head.taskId) ? { previous: previousCard(db, projectId, threadId, head.taskId)! } : {}) };
    db.prepare<(string | null)[]>("INSERT INTO task_start_reminders(reminder_id, project_id, task_id, task_key, stay_id, kind, detail, setter, created_at, state) VALUES (?,?,?,?,?,'ready',?,'owner',?,'pending')")
      .run(randomUUID(), projectId, head.taskId, head.key, head.stayId!, JSON.stringify(detail), new Date().toISOString());
    return head.taskId;
  })();
  if (claimed) recordResumed(db, projectId, head);
  return claimed;
}

const unknownSince = new Map<string, number>();
export const resetUnknownWindows = () => unknownSince.clear();
const chains = new WeakMap<BbPluginApi, Promise<unknown>>();

/**
 * Looks at every queue: the first card of an executor queue that can start, and the head of a project's start queue when the machine has room, remind the manager once. Capacity
 * `unknown` waits and sends only after 15 minutes in a row. One pass at a time; failures are logged, never thrown.
 */
export function sweepStartQueues(bb: BbPluginApi, onChanged: (projectId: string, taskId: string) => void = () => {}, nowMs: () => number = Date.now, store?: TasksApiStore): Promise<void> {
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    // Each lead's current card: no capacity condition (the session exists and bb holds its turn), so one that can start reminds the manager at once.
    for (const { project_id: projectId, thread_id: threadId } of db.prepare<[string], { project_id: string; thread_id: string }>("SELECT DISTINCT project_id, thread_id FROM task_queue WHERE thread_id<>?").all(START_QUEUE)) {
      try {
        if (!managerOf(db, projectId) || repeatOn(db, projectId) || autoDispatchEnabled(db, projectId)) continue;
        const taskId = await claimExecutorReminder(bb, projectId, threadId, await hostOf(bb, store, projectId));
        if (taskId) onChanged(projectId, taskId);
      } catch (error) { bb.log.warn(`Queue of ${threadId} could not be checked: ${errorMessage(error)}`); }
    }
    const projects = db.prepare<[string], { project_id: string }>("SELECT DISTINCT project_id FROM task_queue WHERE thread_id=?").all(START_QUEUE).map((row) => row.project_id);
    for (const projectId of [...unknownSince.keys()]) if (!projects.includes(projectId)) unknownSince.delete(projectId);
    for (const projectId of projects) {
      try {
        for (const card of startQueueCards(db, projectId)) {
          const proof = await inspectStartEligibility(bb, card.taskId);
          if (removeStartedStartQueueCard(db, card.taskId, card.stayId, proof)) onChanged(projectId, card.taskId);
        }
        const head = startQueueHead(startQueueCards(db, projectId));
        if (!head || !managerOf(db, projectId) || repeatOn(db, projectId) || autoDispatchEnabled(db, projectId)) { unknownSince.delete(projectId); continue; }
        const proof = await inspectStartEligibility(bb, head.taskId);
        if (proof.kind !== "waiting" || !proof.current()) continue;
        const host = await hostOf(bb, store, projectId);
        const hold = reminderOf(db, head.taskId, head.stayId) ? null : projectHold(db, head.taskId, host.facts, host.verified);
        if (hold) { recordHeld(db, projectId, head, hold); unknownSince.delete(projectId); continue; }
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
        if (kind) {
          const command = await startCommand(bb, projectId, head.key);
          if (proof.current() && claimReminder(db, projectId, head, kind, capacity, command, host)) { recordResumed(db, projectId, head); onChanged(projectId, head.taskId); }
        }
      } catch (error) { bb.log.warn(`Start queue of ${projectId} could not be checked: ${errorMessage(error)}`); }
    }
    await drainStartReminders(bb);
  }).catch((error: unknown) => bb.log.warn(`Start queue sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}
