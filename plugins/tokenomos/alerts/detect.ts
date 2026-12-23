/**
 * The pure decision of the long-running session alert: which latches (a criterion that holds now)
 * and which episode (the stretch in which a session holds any latch) change in one check.
 */
export const CRITERIA = ['duration', 'context'] as const;
export type Criterion = (typeof CRITERIA)[number];

/** A thread with a call this recent can open a context latch even when it is not active. */
export const RECENT_CALL_MS = 15 * 60_000;

export type Latch = { openedAt: number; runSeq: number };
/** Time a run spent waiting for the owner; `since` is 0 while no wait is in progress. */
export type Wait = { runSeq: number; waitedMs: number; since: number };
/** The open turn of an active thread: its `turn/started` event. */
export type Turn = { seq: number; startedAt: number };

/** A thread as one check sees it; `null` in place of it means the thread is gone. */
export type ThreadFacts = {
  active: boolean;
  /** Waits for the owner now. */
  waiting: boolean;
  /** Null when the thread is not active, or its latest turn event does not leave a turn open. */
  turn: Turn | null;
  lastCallAt: number | null;
  /** Null when unknown. */
  contextTokens: number | null;
  /** The latest clear, or compaction that left the context below the threshold. */
  resetAt: number | null;
};

export type Limits = { activeMinutes: number; contextTokens: number };
export type Held = Partial<Record<Criterion, Latch>>;
export type Reading = { criterion: Criterion; value: number | null; threshold: number };

export type Decision = {
  released: Criterion[];
  opened: { criterion: Criterion; value: number; threshold: number; runSeq: number }[];
  /** Every latch held after the check; `value` is null when it cannot be read now. */
  held: Reading[];
  /** `keep` leaves the stored row as it is. */
  wait: Wait | 'keep' | 'delete';
  /** `replace` closes the open episode and starts another one in the same check. */
  episode: 'none' | 'open' | 'join' | 'close' | 'replace';
};

const nextWait = (previous: Wait | null, facts: ThreadFacts, now: number): Wait => {
  const wait = previous && previous.runSeq === facts.turn!.seq ? { ...previous } : { runSeq: facts.turn!.seq, waitedMs: 0, since: 0 };
  if (facts.waiting) wait.since ||= now;
  else if (wait.since) { wait.waitedMs += Math.max(0, now - wait.since); wait.since = 0; }
  return wait;
};

export function detect(input: {
  now: number;
  limits: Limits;
  facts: ThreadFacts | null;
  latches: Held;
  wait: Wait | null;
  openEpisode: boolean;
}): Decision {
  const { now, limits, facts, latches, openEpisode } = input;
  const released: Criterion[] = [], opened: Decision['opened'] = [], held: Reading[] = [];

  let wait: Decision['wait'] = 'keep';
  const turn = facts?.active ? facts.turn : null;
  if (!facts) wait = 'delete';
  else if (turn) wait = nextWait(input.wait, facts, now);
  // A finished run needs no wait record; a thread that only waits keeps it.
  else if (!facts.active && !facts.waiting) wait = 'delete';

  // Duration of the current run, owner waits excluded.
  const minutes = turn && typeof wait === 'object'
    ? Math.floor(Math.max(0, now - turn.startedAt - wait.waitedMs - (wait.since ? now - wait.since : 0)) / 60_000)
    : null;
  let duration = latches.duration;
  if (duration && (!limits.activeMinutes || !turn || turn.seq !== duration.runSeq)) { released.push('duration'); duration = undefined; }
  if (!duration && limits.activeMinutes && turn && !facts!.waiting && minutes !== null && minutes >= limits.activeMinutes) {
    opened.push({ criterion: 'duration', value: minutes, threshold: limits.activeMinutes, runSeq: turn.seq });
    held.push({ criterion: 'duration', value: minutes, threshold: limits.activeMinutes });
  } else if (duration) held.push({ criterion: 'duration', value: minutes, threshold: limits.activeMinutes });

  // Context: a clear or compaction releases first, so a high reading after it latches again.
  const tokens = facts?.contextTokens ?? null, high = tokens !== null && tokens >= limits.contextTokens;
  let context = latches.context;
  if (context && (!facts || !limits.contextTokens || (facts.resetAt !== null && facts.resetAt > context.openedAt) || (tokens !== null && !high))) {
    released.push('context'); context = undefined;
  }
  const recent = !!facts && facts.lastCallAt !== null && facts.lastCallAt >= now - RECENT_CALL_MS;
  if (!context && limits.contextTokens && high && (facts!.active || recent)) {
    opened.push({ criterion: 'context', value: tokens, threshold: limits.contextTokens, runSeq: 0 });
    held.push({ criterion: 'context', value: tokens, threshold: limits.contextTokens });
  } else if (context) held.push({ criterion: 'context', value: tokens, threshold: limits.contextTokens });

  const had = CRITERIA.filter(c => latches[c]);
  let episode: Decision['episode'] = 'none';
  if (!held.length) episode = openEpisode ? 'close' : 'none';
  else if (!openEpisode) episode = opened.length ? 'open' : 'none';
  // Every old latch gave way and one of them latched anew (a new run, or a clear and a high reading).
  else if (had.length && had.every(c => released.includes(c)) && opened.some(o => had.includes(o.criterion))) episode = 'replace';
  else if (opened.length) episode = 'join';
  return { released, opened, held, wait, episode };
}
