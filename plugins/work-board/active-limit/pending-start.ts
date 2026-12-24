import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { deliveredTexts } from "../shared/delivered-texts";

/**
 * Turns the dispatch gate let through on threads with paused cards, which the host has not started yet. A `proceed` answer is not a started turn (another hook may still hold the message), so the
 * pause ends only when the host records the input as a turn request. Memory only: a plugin reload loses it, and the pause then stays until the next turn.
 */
type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export interface StartMessage { texts: readonly string[]; originPluginId: string | null; senderThreadId: string | null }
export interface StartAttempt {
  threadId: string;
  /** The queued rows of the dispatch; null for an inline one. */
  rowIds: ReadonlySet<string> | null;
  messages: readonly StartMessage[];
}
export interface PendingStart extends StartAttempt {
  /** The gate answered `proceed`: only such an attempt holds a slot and can end a pause. */
  proceed: boolean;
  /** A hook pass queued the message again, so this attempt holds no slot; it stays as evidence of a start. */
  deferred: boolean;
  /** The paused cards this attempt claimed. */
  taskIds: string[];
  /** The newest turn request of the thread before the answer: only a later one is this input. */
  after: number;
  note: string;
}

const starts = new WeakMap<Database, Map<string, PendingStart[]>>();
const byThread = (db: Database) => {
  let map = starts.get(db);
  if (!map) starts.set(db, map = new Map());
  return map;
};

/** The envelope the host puts before an agent's message when it sends it to a turn; the hook and the queued row have the text without it. */
const AGENT_ENVELOPE = /^\[bb message from thread:[^\]]*\]\n\n/;

const sameMessage = (a: StartMessage, b: StartMessage) => a.originPluginId === b.originPluginId && a.senderThreadId === b.senderThreadId && a.texts.length === b.texts.length && a.texts.every((text, index) => text === b.texts[index]);

/**
 * A new pass of the gate. It replaces the thread's deferred attempts and the earlier attempts for the same messages (the same rows, or an inline one that is now a row); `next` is kept when the
 * thread has a paused card.
 */
export function recordStart(db: Database, attempt: StartAttempt, next: PendingStart | null): void {
  replaceStarts(db, attempt.threadId, (start) => start.deferred || carries(attempt, start), next);
}

/** Whether a pass carries the messages of an earlier attempt: the same rows, or an inline one that is now a row. */
const carries = (attempt: StartAttempt, start: PendingStart) => attempt.rowIds !== null && (start.rowIds
  ? [...start.rowIds].some((id) => attempt.rowIds!.has(id))
  : attempt.messages.some((message) => sameMessage(message, start.messages[0]!)));

function replaceStarts(db: Database, threadId: string, replaced: (start: PendingStart) => boolean, next: PendingStart | null): void {
  const map = byThread(db);
  const kept = (map.get(threadId) ?? []).filter((start) => !replaced(start));
  if (next) kept.push(next);
  if (kept.length) map.set(threadId, kept);
  else map.delete(threadId);
}

/** A pass that lets messages through without an attempt of its own (a reminder, a steer) ends the refusal of those messages. */
export function dropRefused(db: Database, attempt: StartAttempt): void {
  replaceStarts(db, attempt.threadId, (start) => !start.proceed && carries(attempt, start), null);
}

/**
 * A queued row the gate refused was dispatched anyway, as by the user's "Send now": it goes alone, so it waits for its turn as an attempt of its own, like a let-through one, under `note`.
 * It names no cards, so it holds no slot. The other rows of the refused attempt stay refused.
 */
export function passRefused(db: Database, threadId: string, rowId: string, message: StartMessage, note: string): void {
  const list = byThread(db).get(threadId);
  if (list?.some((start) => !start.proceed && (start.rowIds ? start.rowIds.has(rowId) : start.deferred && sameMessage(start.messages[0]!, message))))
    list.push({ threadId, rowIds: new Set([rowId]), messages: [message], proceed: true, deferred: false, taskIds: [], after: 0, note });
}

/** A hook pass queued this row: exactly one matching attempt stops holding a slot, one that was answered `wait` first. */
export function deferStart(db: Database, threadId: string, rowId: string, message: StartMessage): void {
  const list = byThread(db).get(threadId) ?? [];
  const byRow = list.filter((start) => start.rowIds?.has(rowId));
  const matching = (byRow.length ? byRow : list.filter((start) => start.rowIds === null && sameMessage(start.messages[0]!, message))).filter((start) => !start.deferred);
  const resolved = matching.find((start) => !start.proceed) ?? matching.at(-1);
  if (resolved) resolved.deferred = true;
}

/** The cards an attempt holds a slot for while they are still paused. */
export const pendingCards = (db: Database): Set<string> => new Set([...(starts.get(db)?.values() ?? [])].flat().filter((start) => start.proceed && !start.deferred).flatMap((start) => start.taskIds));

export const startsOf = (db: Database, threadId: string): PendingStart[] => (starts.get(db)?.get(threadId) ?? []).filter((start) => start.proceed);

/** Whether a `client/turn/requested` event carries the input of this attempt. */
export function requestStarts(start: PendingStart, request: { seq: number; data: unknown }): boolean {
  if (request.seq <= start.after) return false;
  const texts = new Set(deliveredTexts(request.data).flatMap((text) => [text, text.replace(AGENT_ENVELOPE, "")]));
  if (!start.messages.every((message) => message.texts.every((text) => texts.has(text)))) return false;
  if (start.messages.length > 1) return true;
  const { originPluginId, senderThreadId } = (request.data ?? {}) as { originPluginId?: string | null; senderThreadId?: string | null };
  return (originPluginId ?? null) === start.messages[0]!.originPluginId && (senderThreadId ?? null) === start.messages[0]!.senderThreadId;
}

/** The thread's turn started and these cards' pauses end: nothing is left to start on the thread, and no other attempt holds those cards. */
export function clearStarts(db: Database, threadId: string, taskIds: readonly string[]): void {
  const map = starts.get(db);
  if (!map) return;
  map.delete(threadId);
  for (const list of map.values()) for (const start of list) start.taskIds = start.taskIds.filter((id) => !taskIds.includes(id));
}
