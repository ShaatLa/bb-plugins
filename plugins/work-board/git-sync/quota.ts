/**
 * Admission of GitHub requests per credential and rate-limit resource, so background polling leaves capacity for foreground work.
 * Foreground requests are always sent (they are counted); a background request is refused, never queued, when it would eat into the
 * reserve, exceed the rolling hourly budget, or run before the quota is known. Only a hash of the credential ever reaches this module.
 */
export type Priority = "foreground" | "background";
export type Admission = { ok: true; done: (response?: { status: number; headers: Headers }, authenticatedConditional?: boolean) => void } | { ok: false; until: number; reason: string };
export type QuotaStats = {
  /** HTTP attempts dispatched, redirect hops included. */
  requests: { foreground: number; background: number };
  /** Responses that were not an authenticated conditional 304, plus attempts that never got a response. */
  debits: number;
  /** Background requests refused by the guard. */
  deferred: number;
  /** The lowest remaining quota seen, or null. */
  lowWater: number | null;
};
type Bucket = {
  limit: number | null; remaining: number | null; reset: number; inflight: number; backgroundInFlight: number; debits: number[];
  probing: boolean; waiters: Set<() => void>; blindUntil: number; blockedUntil: number;
};

const HOUR = 3_600_000;
/** A background request is refused while the remaining quota is within this many requests (or 20% of the limit, if lower) of zero. */
export const RESERVE = 1000;
/** After a response without quota headers, background requests wait this long before probing again. */
const BLIND_MS = 60_000;

export function createQuotaGuard(clock: () => number = Date.now) {
  const buckets = new Map<string, Bucket>();
  const stats: QuotaStats = { requests: { foreground: 0, background: 0 }, debits: 0, deferred: 0, lowWater: null };
  const bucket = (key: string) => {
    let value = buckets.get(key);
    if (!value) buckets.set(key, value = { limit: null, remaining: null, reset: 0, inflight: 0, backgroundInFlight: 0, debits: [], probing: false, waiters: new Set(), blindUntil: 0, blockedUntil: 0 });
    return value;
  };
  const budget = (value: Bucket) => Math.min(RESERVE, Math.floor((value.limit ?? 5000) / 5));
  const number = (headers: Headers, name: string) => {
    const text = headers.get(name);
    const parsed = text === null || text.trim() === "" ? NaN : Number(text);
    return Number.isFinite(parsed) ? parsed : null;
  };

  function observe(value: Bucket, headers: Headers) {
    const limit = number(headers, "x-ratelimit-limit"), remaining = number(headers, "x-ratelimit-remaining"), reset = number(headers, "x-ratelimit-reset");
    if (remaining === null || reset === null) return false;
    const resetAt = reset * 1000;
    if (resetAt > value.reset || value.remaining === null) {
      Object.assign(value, { limit: limit ?? value.limit, remaining, reset: resetAt });
    } else if (resetAt === value.reset) {
      // Within one window the quota only goes down; responses can arrive out of order.
      value.remaining = Math.min(value.remaining, remaining);
      value.limit = limit ?? value.limit;
    } else return true;
    stats.lowWater = Math.min(stats.lowWater ?? remaining, remaining);
    return true;
  }

  function waitForChange(value: Bucket, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        value.waiters.delete(wake);
        reject(signal?.reason);
      };
      value.waiters.add(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  function wakeWaiters(value: Bucket) {
    for (const wake of value.waiters) wake();
    value.waiters.clear();
  }

  function dispatch(value: Bucket, priority: Priority, probing: boolean): Admission {
    const sentAt = clock(), background = priority === "background";
    value.inflight++;
    if (background) value.backgroundInFlight++;
    stats.requests[priority]++;
    let finished = false;
    return {
      ok: true,
      done(response, authenticatedConditional = false) {
        if (finished) return;
        finished = true;
        value.inflight--;
        const charged = response?.status !== 304 || !authenticatedConditional;
        if (charged) stats.debits++;
        if (background) {
          value.backgroundInFlight--;
          if (charged && sentAt > clock() - HOUR) value.debits.push(sentAt);
        }
        const known = response ? observe(value, response.headers) : false;
        // A debit we cannot read from headers is assumed, so a blind run never looks cheaper than it was.
        if (!known && value.remaining !== null && charged) value.remaining = Math.max(0, value.remaining - 1);
        if (probing) {
          if (!known) value.blindUntil = clock() + BLIND_MS;
          value.probing = false;
        }
        if (background) wakeWaiters(value);
      },
    };
  }

  return {
    /** Ask to send one HTTP request; every attempt, redirect hops included, asks first. */
    async acquire(key: string, priority: Priority, signal?: AbortSignal): Promise<Admission> {
      const value = bucket(key);
      if (priority === "foreground") return dispatch(value, priority, false);
      const refuse = (until: number, reason: string): Admission => { stats.deferred++; return { ok: false, until, reason }; };
      for (;;) {
        signal?.throwIfAborted();
        const now = clock();
        if (value.blockedUntil > now) return refuse(value.blockedUntil, "GitHub asked clients to wait");
        value.debits = value.debits.filter((at) => at > now - HOUR);
        const cap = budget(value);
        if (value.debits.length >= cap) {
          const until = value.debits.length ? Math.min(...value.debits) + HOUR : Math.max(value.reset, now + BLIND_MS);
          return refuse(until, "hourly background budget used");
        }
        if (value.debits.length + value.backgroundInFlight >= cap) {
          await waitForChange(value, signal);
          continue;
        }
        if (value.remaining !== null && value.reset > now) {
          if (value.remaining - value.inflight <= cap) return refuse(value.reset, "quota reserve reached");
          return dispatch(value, priority, false);
        }
        // No reading of the current window yet: one request goes first and the others wait for its headers.
        if (value.blindUntil > now) return refuse(value.blindUntil, "no rate-limit headers seen yet");
        if (!value.probing) {
          value.probing = true;
          return dispatch(value, priority, true);
        }
        await waitForChange(value, signal);
      }
    },
    /** The server said to wait: background requests of this credential stop until then. */
    block(key: string, until: number) {
      const value = bucket(key);
      value.blockedUntil = Math.max(value.blockedUntil, until);
      wakeWaiters(value);
    },
    /** Counters since the last call (or the start); `lowWater` restarts from the quota seen next. */
    take(): QuotaStats {
      const taken = structuredClone(stats);
      stats.requests = { foreground: 0, background: 0 };
      stats.debits = 0;
      stats.deferred = 0;
      stats.lowWater = null;
      return taken;
    },
  };
}
export type QuotaGuard = ReturnType<typeof createQuotaGuard>;
