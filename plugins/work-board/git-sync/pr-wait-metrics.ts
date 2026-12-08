import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Request accounting for `bb work-board pr wait`: what the CLI-local GitHub client sends, by UTC hour of sending and by
 * the kind of operation, written as structured log lines. Only counters, categories, times and opaque ids are kept;
 * repositories, numbers, branches, SHAs, tokens and GitHub error text never reach a record.
 */
export const PR_WAIT_METRICS_VERSION = 1;
export const PR_WAIT_METRICS_TAG = "pr-wait-metrics";
export const REQUEST_CATEGORIES = ["pull", "check-runs", "statuses", "actions/runs", "issues/events", "branch-rules", "other"] as const;
export type RequestCategory = (typeof REQUEST_CATEGORIES)[number];
/** What the client reports for one attempt: sent before `fetch`, then maybe a conditional 304, or no known outcome. */
export type RequestObservation = { kind: "sent" | "not-modified" | "unknown"; path: string; at: number; authenticated: boolean };
export type Counts = { sent: number; authenticated: number; anonymous: number; notModified: number; unknown: number };
export type HourlyCounts = Record<string, Partial<Record<RequestCategory, Counts>>>;

const ROUTES: [RegExp, RequestCategory][] = [
  [/^\/repos\/[^/]+\/[^/]+\/pulls(\/|$)/, "pull"],
  [/^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/check-runs$/, "check-runs"],
  [/^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/statuses$/, "statuses"],
  [/^\/repos\/[^/]+\/[^/]+\/actions\/runs(\/|$)/, "actions/runs"],
  [/^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/events$/, "issues/events"],
  [/^\/repos\/[^/]+\/[^/]+\/(branches\/[^/]+\/protection(\/|$)|rules\/branches\/[^/]+$)/, "branch-rules"],
];
/** The fixed category of a request path, decided in memory; the path itself is never stored. */
export function requestCategory(path: string): RequestCategory {
  const clean = path.split("?")[0]!;
  return ROUTES.find(([pattern]) => pattern.test(clean))?.[1] ?? "other";
}

const HOUR = 3_600_000;
const empty = (): Counts => ({ sent: 0, authenticated: 0, anonymous: 0, notModified: 0, unknown: 0 });
function add(target: Counts, event: RequestObservation) {
  if (event.kind === "sent") { target.sent++; target[event.authenticated ? "authenticated" : "anonymous"]++; }
  else if (event.kind === "not-modified") target.notModified++;
  else target.unknown++;
}

type PollScope = { seq: number; hours: HourlyCounts; closed: boolean };
/** The poll a request was started in; async continuations keep it, so a late outcome or page still belongs to its own poll. */
const pollScope = new AsyncLocalStorage<PollScope>();

/**
 * Counters of one `pr wait` run. A request is counted in the poll that started it, under the UTC hour it was sent in. Events that
 * reach a poll already reported (a sibling request outliving a failed poll) go to `onLate`, never into another poll.
 */
export function createRunMeter() {
  // Events outside any `scope` (a client used on its own) fill one open bucket that `takePoll()` hands out.
  let loose: PollScope = { seq: 0, hours: {}, closed: false };
  const scopes = new Map<number, PollScope>();
  const byCategory: Partial<Record<RequestCategory, Counts>> = {};
  let late = new Map<number, HourlyCounts>();
  const meter = {
    /** Called with the counters a closed poll received afterwards; set by the log writer. */
    onLate: undefined as ((seq: number, hours: HourlyCounts) => void) | undefined,
    /** Runs one poll's reads so that every request they start, however late, is bound to poll `seq`. */
    scope<T>(seq: number, run: () => T): T {
      const value: PollScope = { seq, hours: {}, closed: false };
      scopes.set(seq, value);
      return pollScope.run(value, run);
    },
    observe(event: RequestObservation) {
      const category = requestCategory(event.path);
      const hour = new Date(Math.floor(event.at / HOUR) * HOUR).toISOString();
      const target = pollScope.getStore() ?? loose;
      add(byCategory[category] ??= empty(), event);
      if (!target.closed) { add((target.hours[hour] ??= {})[category] ??= empty(), event); return; }
      const first = late.size === 0;
      add(((late.get(target.seq) ?? late.set(target.seq, {}).get(target.seq)!)[hour] ??= {})[category] ??= empty(), event);
      if (!first) return;
      queueMicrotask(() => {
        const batch = late;
        late = new Map();
        for (const [seq, hours] of batch) try { meter.onLate?.(seq, hours); } catch { /* Measuring must not change the command. */ }
      });
    },
    /** Closes poll `seq` (or, when that poll was not scoped, the unscoped bucket) and returns what it counted. */
    takePoll(seq?: number): HourlyCounts {
      const value = seq === undefined ? undefined : scopes.get(seq);
      if (!value) { const unscoped = loose.hours; loose = { seq: 0, hours: {}, closed: false }; return unscoped; }
      scopes.delete(seq!);
      value.closed = true;
      return value.hours;
    },
    totals() {
      const sum = empty();
      for (const counts of Object.values(byCategory)) for (const key of Object.keys(sum) as (keyof Counts)[]) sum[key] += counts[key];
      return { ...sum, byCategory: { ...byCategory } };
    },
  };
  return meter;
}

export type PrWaitAttribution = { project: string | null; projectSource: "context" | "repository" | "undetermined"; thread: string | null; bbProject: string | null };
export type PrWaitPollRecord = { seq: number; from: number; to: number; outcome: "ok" | "error" | "interrupted" };

/** Writes the start, poll and end lines of one run. A failing log never reaches the caller. */
export function createPrWaitLog(info: (message: string) => unknown, attribution: PrWaitAttribution, meter: ReturnType<typeof createRunMeter>, now: () => number = Date.now) {
  const run = randomUUID();
  const startedAt = now();
  let polls = 0;
  const iso = (ms: number) => new Date(ms).toISOString();
  function emit(record: Record<string, unknown>) {
    try {
      const pending = info(`${PR_WAIT_METRICS_TAG} ${JSON.stringify({ v: PR_WAIT_METRICS_VERSION, run, ...record })}`);
      if (pending instanceof Promise) pending.catch(() => undefined);
    } catch { /* Measuring must not change the command. */ }
  }
  meter.onLate = (seq, hours) => emit({ kind: "late", seq, hours });
  return {
    start() { emit({ kind: "start", at: iso(startedAt), ...attribution }); },
    scope: <T>(seq: number, run: () => T) => meter.scope(seq, run),
    poll(value: PrWaitPollRecord) { polls++; emit({ kind: "poll", seq: value.seq, from: iso(value.from), to: iso(value.to), outcome: value.outcome, hours: meter.takePoll(value.seq) }); },
    end(outcome: string) { emit({ kind: "end", at: iso(now()), durationMs: now() - startedAt, polls, outcome, totals: meter.totals() }); },
  };
}
