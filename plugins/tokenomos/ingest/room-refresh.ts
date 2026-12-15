import type { Need } from './quota-room.js';
import type { LimitAccount, Source } from './usage-limits.js';

/** Least time between two out-of-turn reads of one resource, and between two for a reading that is merely too old. */
const MIN_GAP = 60_000, AGE_GAP = 5 * 60_000;

/**
 * Out-of-turn reads of one source's resource, for a room query whose answer waits on a newer observation.
 * One attempt per resource and reset boundary, even when it fails; a reading too old with no reset behind it is
 * retried after five minutes; at most one read a minute per resource. A read already running is joined, not repeated.
 * shortcut: two resets of one resource under a minute apart leave the second waiting for the next turn.
 */
export function createForcedReads(read: (account: LimitAccount, source: Source) => Promise<void>) {
  const flying = new Map<string, Promise<void>>(), marks = new Map<string, number>(), last = new Map<string, number>();
  /** `from` is the exact resource whose reading is wanted; the account's selected source when it is left out. */
  return (account: LimitAccount, need: Need, now: number, from?: Source): Promise<void> | undefined => {
    const source = from ?? account.source;
    if (need.kind === 'stale' || !source) return undefined;
    const resource = `${source.pluginId}\0${source.resourceId}`;
    const running = flying.get(resource);
    if (running) return running;
    for (const [key, until] of marks) if (until <= now) marks.delete(key);
    for (const [key, at] of last) if (now - at >= MIN_GAP) last.delete(key);
    // A mark lives as long as the window it answers (one length after its reset), and at least five minutes.
    const keys = need.kind === 'reset' ? need.windows.map(w => [`${resource}\0${w.resetsAt}`, w.resetsAt + w.lengthMs] as const) : [[`${resource}\0age`, now + AGE_GAP] as const];
    if (keys.every(([key]) => marks.has(key)) || last.has(resource)) return undefined;
    for (const [key, until] of keys) marks.set(key, Math.max(until, now + AGE_GAP));
    last.set(resource, now);
    const started = read(account, source).catch(() => undefined).finally(() => flying.delete(resource));
    flying.set(resource, started);
    return started;
  };
}
