/** The one rule of which queued cards wait, for the queue window and the card page. */
type Queued = { taskId: string; threadId: string | null; waiting?: { reason: string; cap?: boolean | undefined } | undefined };

/** A waiting card keeps its queue rank but has no number to start by; a card with no lead behind the head is ready. */
export function isWaiting(entry: Queued): boolean {
  const reason = entry.waiting?.reason;
  return Boolean(entry.waiting?.cap) || (reason === "behind_head" && entry.threadId !== null) || reason === "blocked" || reason === "auto_skipped" || reason === "start_unresolved" || reason === "delivery_held";
}

/** Reasons of a queue head that its own launch or refusal holds. */
const HELD_HEAD = new Set(["auto_launching", "auto_reconcile", "auto_retry_wait", "auto_refused"]);

/** Whether the card can be named as the one that takes the next free place: it does not wait, stands behind no head and no launch or refusal holds it. */
export function canTakePlace(entry: Queued): boolean {
  const reason = entry.waiting?.reason;
  return !isWaiting(entry) && reason !== "behind_head" && !HELD_HEAD.has(reason ?? "");
}

/**
 * A card's place among the ready cards: a ready card's number, or the one a waiting card takes if it gets free now.
 * `earlier` and `later` are the nearest ready cards, which a move passes to change that number.
 */
export function readyPlace<T extends Queued>(entries: readonly T[], taskId: string): { place: number; total: number; waiting: boolean; earlier: T | undefined; later: T | undefined } | undefined {
  const index = entries.findIndex((entry) => entry.taskId === taskId);
  if (index < 0) return undefined;
  const ready = (entry: T) => !isWaiting(entry);
  const before = entries.slice(0, index).filter(ready);
  return { place: before.length + 1, total: entries.filter(ready).length, waiting: isWaiting(entries[index]!), earlier: before.at(-1), later: entries.slice(index + 1).find(ready) };
}

/** Ready numbers for a complete project queue, computed in one pass. */
export function readyPlaces<T extends Queued>(entries: readonly T[]): Map<string, number> {
  const result = new Map<string, number>();
  let place = 0;
  for (const entry of entries) if (!isWaiting(entry)) result.set(entry.taskId, ++place);
  return result;
}
