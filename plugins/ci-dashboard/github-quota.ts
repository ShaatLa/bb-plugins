import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { GitHubThrottled, QuotaDeferred, type githubUsageSchema, type GitHubPause as Pause } from "./github-usage";

const hour = 3_600_000;
const share = (limit: number) => Math.min(1000, Math.floor(limit / 5));
/** The part of the shared ceiling background traffic may fill; the rest stays free for live polling and completion reads. */
const backgroundShare = (cap: number) => Math.floor(cap * 11 / 20);
type Traffic = "foreground" | "live" | "background";
type Window = { limit: number; remaining: number; reset: number };
const resourceFor = (path: string) => path === "/graphql" ? "graphql" : path.startsWith("/search/") ? "search" : "core";
const credentialKey = (token?: string) => token ? createHash("sha256").update(token).digest("hex") : "anonymous";

export const quotaMigrations = [
  "CREATE TABLE github_sends (id INTEGER PRIMARY KEY, sent INTEGER NOT NULL, credential TEXT NOT NULL, traffic TEXT NOT NULL, remaining INTEGER, observed INTEGER)",
  "CREATE INDEX github_sends_time ON github_sends(sent)",
  "CREATE TABLE github_core_quota (credential TEXT PRIMARY KEY, quota_limit INTEGER NOT NULL, remaining INTEGER NOT NULL, reset INTEGER NOT NULL)",
];

function headerNumber(headers: Headers, name: string) {
  const value = headers.get(name);
  if (!value?.trim()) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export function createGitHubQuota(db: ReturnType<BbPluginApi["storage"]["database"]>, now = Date.now) {
  const send = db.prepare("INSERT INTO github_sends (sent, credential, traffic) VALUES (?, ?, ?)");
  const prune = db.prepare("DELETE FROM github_sends WHERE sent <= ? AND (observed IS NULL OR observed <= ?)");
  // Admission needs the rolling hour only as counts and single send times: the sends themselves stay in the database.
  const groups = db.prepare("SELECT credential, traffic, COUNT(*) AS count FROM github_sends WHERE sent > ? AND traffic <> 'foreground' GROUP BY credential, traffic");
  const nthSend = db.prepare("SELECT sent FROM github_sends WHERE sent > ? AND traffic <> 'foreground' ORDER BY sent LIMIT 1 OFFSET ?");
  const nthBackground = db.prepare("SELECT sent FROM github_sends WHERE sent > ? AND traffic = 'background' ORDER BY sent LIMIT 1 OFFSET ?");
  const latest = db.prepare("SELECT credential FROM github_sends ORDER BY id DESC LIMIT 1");
  const totals = db.prepare("SELECT (SELECT COUNT(*) FROM github_sends WHERE sent > ?) AS requests, MIN(remaining) AS lowest FROM github_sends WHERE observed > ?");
  const kinds = db.prepare("SELECT traffic, COUNT(*) AS count FROM github_sends WHERE sent > ? GROUP BY traffic");
  const sample = db.prepare("UPDATE github_sends SET remaining = ?, observed = ? WHERE id = ?");
  const readCore = db.prepare("SELECT quota_limit AS 'limit', remaining, reset FROM github_core_quota WHERE credential = ?");
  const saveCore = db.prepare(`INSERT INTO github_core_quota VALUES (?, ?, ?, ?) ON CONFLICT(credential) DO UPDATE SET
    quota_limit = excluded.quota_limit, remaining = CASE WHEN excluded.reset = reset THEN MIN(excluded.remaining, remaining) ELSE excluded.remaining END,
    reset = excluded.reset WHERE excluded.reset >= reset`);
  const inflight = new Map<string, number>();
  const probes = new Map<string, Promise<void>>();
  const throttles = new Map<string, number>();
  const core = (key: string) => readCore.get(key) as Window | undefined;
  const limitFor = (key: string) => core(key)?.limit ?? (key === "anonymous" ? 60 : 5000);

  function reserveUntil(key: string, at: number) {
    const quota = core(key);
    return quota && quota.reset > at && quota.remaining - (inflight.get(key) ?? 0) <= share(quota.limit) ? quota.reset : null;
  }

  /** The non-foreground sends of the rolling hour, and the shared cap the lowest limit among their credentials and `key` allows. */
  function hourOf(key: string, at: number) {
    const rows = groups.all(at - hour) as { credential: string; traffic: Traffic; count: number }[];
    let sends = 0, background = 0;
    for (const row of rows) { sends += row.count; if (row.traffic === "background") background += row.count; }
    return { sends, background, cap: share(Math.min(...Array.from(new Set([key, ...rows.map((row) => row.credential)]), limitFor))) };
  }
  /** When the send at `index` (oldest first) of the rolling hour was made; undefined past the last one. */
  const sentAt = (statement: typeof nthSend, at: number, index: number) => (statement.get(at - hour, index) as { sent: number } | undefined)?.sent;

  function pause(key: string, traffic: Traffic, at: number): Pause | null {
    if (traffic === "foreground") return null;
    const reserve = reserveUntil(key, at);
    const { sends, background, cap } = hourOf(key, at);
    const pauses: Pause[] = [];
    if (reserve) pauses.push({ reason: "reserve", until: reserve });
    // The limit may shrink while this window still contains sends admitted under the old limit.
    if (sends >= cap) pauses.push({ reason: "hourly-cap", until: (sentAt(nthSend, at, Math.max(0, sends - cap)) ?? at) + hour });
    const nonLiveCap = backgroundShare(cap);
    if (traffic === "background" && background >= nonLiveCap) pauses.push({ reason: "live-headroom", until: (sentAt(nthBackground, at, Math.max(0, background - nonLiveCap)) ?? at) + hour });
    return pauses.reduce<Pause | null>((latest, item) => !latest || item.until > latest.until ? item : latest, null);
  }

  async function request(path: string, token: string | undefined, traffic: Traffic, signal: AbortSignal, fetchResponse: () => Promise<Response>, check?: () => void) {
    const key = credentialKey(token), resource = resourceFor(path);
    const quotaKey = `${key}:${resource}`;
    for (;;) {
      signal.throwIfAborted();
      const at = now();
      const throttle = Math.max(throttles.get(quotaKey) ?? 0, throttles.get(key) ?? 0);
      if (throttle > at) {
        if (traffic !== "foreground") throw new QuotaDeferred({ reason: "github", until: throttle });
        throw new GitHubThrottled(throttle);
      }
      const paused = pause(key, traffic, at);
      if (paused) throw new QuotaDeferred(paused);
      const quota = core(key);
      const probing = traffic !== "foreground" && resource === "core" && (!quota || quota.reset <= at);
      const priorProbe = probing ? probes.get(key) : undefined;
      if (priorProbe) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          void priorProbe.then(() => { signal.removeEventListener("abort", abort); resolve(); });
        });
        continue;
      }

      check?.();
      prune.run(at - hour, at - hour);
      const id = send.run(at, key, traffic).lastInsertRowid;
      if (resource === "core") inflight.set(key, (inflight.get(key) ?? 0) + 1);
      let endProbe: (() => void) | undefined;
      if (probing) probes.set(key, new Promise<void>((resolve) => { endProbe = resolve; }));
      let response: Response | undefined;
      try {
        response = await fetchResponse();
        return response;
      } finally {
        if (resource === "core") inflight.set(key, inflight.get(key)! - 1);
        if (endProbe) { probes.delete(key); endProbe(); }
        const headers = response?.headers;
        const remaining = headers && headerNumber(headers, "x-ratelimit-remaining");
        const reset = (headers && headerNumber(headers, "x-ratelimit-reset") || 0) * 1000;
        const actualResource = headers?.get("x-ratelimit-resource") ?? resource;
        if (actualResource === "core" && remaining != null) {
          sample.run(remaining, now(), id);
          if (reset > now()) saveCore.run(key, headerNumber(headers!, "x-ratelimit-limit") || limitFor(key), remaining, reset);
        } else if (resource === "core" && response?.status !== 304) {
          const known = core(key);
          if (known && known.reset > now()) saveCore.run(key, known.limit, Math.max(0, known.remaining - 1), known.reset);
        }
        const retryAfter = headers?.get("retry-after");
        if ((response?.status === 403 || response?.status === 429) && (remaining === 0 || retryAfter || response.status === 429)) {
          const seconds = Number(retryAfter);
          const retryAt = retryAfter && (Number.isFinite(seconds) ? now() + seconds * 1000 : Date.parse(retryAfter));
          const bucket = remaining === 0 ? quotaKey : key;
          throttles.set(bucket, Math.max(throttles.get(bucket) ?? 0, now() + 60_000, retryAt || 0, remaining === 0 ? reset : 0));
        }
      }
    }
  }

  function usage(): z.infer<typeof githubUsageSchema> {
    const at = now(), key = (latest.get() as { credential: string } | undefined)?.credential;
    const { requests, lowest } = totals.get(at - hour, at - hour) as { requests: number; lowest: number | null };
    const byKind = { background: 0, live: 0, foreground: 0 };
    for (const row of kinds.all(at - hour) as { traffic: Traffic; count: number }[]) byKind[row.traffic] = row.count;
    const reserve = key ? reserveUntil(key, at) : null;
    const throttled = Math.max((key && throttles.get(key)) || 0, throttles.get(`${key}:core`) ?? 0);
    const paused = key ? pause(key, "background", at) : null;
    const effective: Pause | null = throttled > Math.max(at, paused?.until ?? 0) ? { reason: "github", until: throttled } : paused;
    return {
      requestsLastHour: requests, lowestCoreRemaining: lowest, byKind, backgroundCap: backgroundCapacity(),
      backgroundPause: effective && { reason: effective.reason, until: new Date(effective.until).toISOString() },
      reserveUntil: reserve === null ? null : new Date(reserve).toISOString(),
    };
  }
  /**
   * When `n` sends in a row (a unit of work) can be admitted for this class of traffic, read from the actual send times of the rolling hour.
   * Returns `at` when they fit now and Infinity when the unit is larger than the class could ever hold.
   */
  function slotsFreeAt(n: number, traffic: Exclude<Traffic, "foreground"> = "background", token?: string): number {
    const at = now();
    const key = token !== undefined ? credentialKey(token) : (latest.get() as { credential: string } | undefined)?.credential ?? credentialKey(token);
    const { sends, background, cap } = hourOf(key, at);
    // R rows must shrink to capacity - n so that the n-th send still sees fewer than the capacity; row i leaves the window at sent + hour.
    const room = (count: number, statement: typeof nthSend, capacity: number) => {
      if (capacity - n < 0) return Infinity;
      const excess = count - (capacity - n);
      return excess <= 0 ? at : sentAt(statement, at, excess - 1)! + hour;
    };
    const waits = [at, reserveUntil(key, at) ?? at, Math.max(throttles.get(key) ?? 0, throttles.get(`${key}:core`) ?? 0), room(sends, nthSend, cap)];
    if (traffic === "background") waits.push(room(background, nthBackground, backgroundShare(cap)));
    return Math.max(...waits);
  }
  /** The largest unit (in sends) background traffic can ever admit, so a unit above it can never be scheduled. */
  function backgroundCapacity(token?: string): number {
    const at = now();
    const key = token !== undefined ? credentialKey(token) : (latest.get() as { credential: string } | undefined)?.credential ?? credentialKey(token);
    return backgroundShare(hourOf(key, at).cap);
  }
  return { request, usage, slotsFreeAt, backgroundCapacity };
}

export type GitHubQuota = ReturnType<typeof createGitHubQuota>;
export type GitHubTraffic = Parameters<GitHubQuota["request"]>[2];
