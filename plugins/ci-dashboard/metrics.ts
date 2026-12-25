import type { GitHubQuota, GitHubTraffic } from "./github-quota";
import { QuotaDeferred } from "./github-usage";
import { classifyDraft, draftCandidate, type DraftRules } from "./draft-deferrals";
import { z } from "zod";
import { AsyncLocalStorage } from "node:async_hooks";
import { ciRunSchema, summarizeCi, summarizeTrends } from "./ci-insights";
import { rangeSchema, resolveRange, type DateRange } from "./date-range";
import { commitRowSchema, loadCommitActivity, summarizeCommitActivity } from "./commit-activity";
import { createHistoryLoader, type HistoryBudget, type HistoryLoaderOptions } from "./ci-history-loader";
import type { SegmentStore } from "./ci-history-segments";

import { repositorySchema, secureUrlSchema, metricsSchema } from "./metrics-contract";
export { repositorySchema, secureUrlSchema, qualitySchema, refreshSchema, metricsSchema, metricsProgressSchema } from "./metrics-contract";
export type { Quality, Refresh, Metrics } from "./metrics-contract";
import type { Quality, Refresh, Metrics } from "./metrics-contract";
const timestampSchema = z.iso.datetime({ offset: true });

const countSchema = z.object({ total_count: z.number().int().nonnegative() });
const searchSchema = countSchema.extend({ incomplete_results: z.boolean() });
const deploymentsSchema = z.array(z.object({ created_at: timestampSchema, environment: z.string().optional(), ref: z.string().optional(), sha: z.string().optional() }));
const runSchema = ciRunSchema;
const runsSchema = z.object({ workflow_runs: z.array(runSchema) });
const productionRowsSchema = z.array(z.object({ id: z.number().int().positive(), environment: z.string(), production_environment: z.boolean(), ref: z.string(), created_at: timestampSchema }));
const statusesSchema = z.array(z.object({ state: z.string(), created_at: timestampSchema, log_url: z.string().nullable().optional() }));
const reviewSearchSchema = searchSchema.extend({ items: z.array(z.object({ number: z.number().int().positive(), title: z.string(), created_at: timestampSchema })).max(5) });

export const historicalRecordsSchema = z.object({
  deployments: deploymentsSchema,
  runs: z.array(runSchema),
  commits: z.array(commitRowSchema),
  branch: z.string().nullable(),
  head: z.string().nullable().optional(),
});
export type HistoricalRecords = z.infer<typeof historicalRecordsSchema>;

// Share the budget across repositories and interval/background refreshes.
let activeRequests = 0;
const waitingRequests: { resolve: () => void; interactive: boolean }[] = [];
async function limitedRequest<T>(operation: () => Promise<T>, interactive = false): Promise<T> {
  if (activeRequests >= 4) await new Promise<void>((resolve) => {
    const index = interactive ? waitingRequests.findIndex((waiter) => !waiter.interactive) : -1;
    if (index < 0) waitingRequests.push({ resolve, interactive });
    else waitingRequests.splice(index, 0, { resolve, interactive });
  });
  else activeRequests++;
  try { return await operation(); }
  finally {
    const next = waitingRequests.shift();
    if (next) next.resolve();
    else activeRequests--;
  }
}

export type GitHubResponse = { body: unknown; hasNext: boolean; etag?: string };
/** `options.check` runs inside the request slot and throws to drop a request whose load already failed. */
export type GitHubRequest = (path: string, init?: Pick<RequestInit, "method" | "body">, options?: { check?: () => void; volatile?: boolean; /** The response cache answers from a copy at most this old, without asking GitHub. */ freshMs?: number }) => Promise<GitHubResponse>;
let blockedUntil = 0;
const transportFailure = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || (error instanceof TypeError && error.message === "fetch failed") || /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket/i.test(String(error.cause ?? ""));
};
const hardFailure = (error: unknown) => transportFailure(error) || (error instanceof Error && /^GitHub (returned 5\d\d|rate limit reached)/.test(error.message));
const retryAfter = (value: string | null) => {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : (Date.parse(value) || 0) - Date.now());
};
export async function githubRequest(path: string, token: string | undefined, signal: AbortSignal, init?: Pick<RequestInit, "method" | "body">, previous?: GitHubResponse, options?: { interactive?: boolean; check?: () => void; quota?: GitHubQuota; traffic?: GitHubTraffic }): Promise<GitHubResponse> {
  const idempotent = !init?.method || init.method.toUpperCase() === "GET" || (init.method.toUpperCase() === "POST" && path === "/graphql");
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (!options?.quota && Date.now() < blockedUntil) throw new Error(`GitHub rate limit reached; requests resume at ${new Date(blockedUntil).toISOString().slice(11, 16)} UTC.`);
    let delay = 0;
    try {
      return await limitedRequest(async () => {
        signal.throwIfAborted();
        options?.check?.();
        if (!options?.quota && Date.now() < blockedUntil) throw new Error(`GitHub rate limit reached; requests resume at ${new Date(blockedUntil).toISOString().slice(11, 16)} UTC.`);
        const send = () => fetch(`https://api.github.com${path}`, {
          ...init,
          headers: {
            Accept: "application/vnd.github+json", "Content-Type": "application/json", "X-GitHub-Api-Version": "2026-03-10",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(previous?.etag ? { "If-None-Match": previous.etag } : {}),
          },
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), redirect: "error",
        });
        const response = options?.quota ? await options.quota.request(path, token, options.traffic ?? "background", signal, send, options.check) : await send();
        if (response.status === 304 && previous?.etag) return { ...previous, ...(response.headers.has("link") ? { hasNext: /rel="next"/.test(response.headers.get("link")!) } : {}) };
        if (!response.ok) {
          const retry = response.headers.get("retry-after");
          const reset = response.headers.get("x-ratelimit-reset");
          // GitHub sends x-ratelimit-reset on every response: only an exhausted quota, a 429 or a Retry-After (secondary limit) blocks, never a permission 403.
          const exhausted = response.headers.get("x-ratelimit-remaining") === "0";
          if ((response.status === 403 || response.status === 429) && (exhausted || retry || response.status === 429)) {
            const until = Math.max(Date.now() + 60_000, Date.now() + retryAfter(retry), exhausted ? (Number(reset) || 0) * 1000 : 0);
            if (!options?.quota) blockedUntil = Math.max(blockedUntil, until);
            await response.body?.cancel();
            // Background and live traffic that meets a throttle waits for GitHub's own time from the very first response: a deferral, not a failure to publish.
            if (options?.quota && (options.traffic ?? "background") !== "foreground") throw new QuotaDeferred({ reason: "github", until });
            throw new Error(`GitHub rate limit reached; requests resume at ${new Date(until).toISOString().slice(11, 16)} UTC.`);
          }
          delay = Math.min(10_000, retryAfter(retry));
          const hint = response.status === 401 ? "Check the access token."
            : response.status === 404 ? "Check the repository and token permissions."
            : response.status === 403 || response.status === 429 ? "Check token permissions or the GitHub rate limit."
            : "Try again at the next refresh.";
          await response.body?.cancel();
          const error = new Error(`GitHub returned ${response.status}. ${hint}`);
          if ([502, 503, 504].includes(response.status)) Object.assign(error, { retryable: true });
          throw error;
        }
        return { body: await response.json(), hasNext: /rel="next"/.test(response.headers.get("link") ?? ""), ...(response.headers.get("etag") ? { etag: response.headers.get("etag")! } : {}) };
      }, options?.interactive);
    } catch (error) {
      signal.throwIfAborted();
      if (!idempotent || attempt >= 2 || !(transportFailure(error) || (error as { retryable?: boolean })?.retryable)) throw error;
      delay = Math.max(delay, (attempt === 0 ? 500 : 2000) * (0.8 + Math.random() * 0.4));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, delay);
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
  }
}

/** Refresh current PR metadata independently of historical collection. */
export async function currentPullRequests(repository: string, request: GitHubRequest, freshMs?: number) {
  const query = encodeURIComponent(`repo:${repository} is:pr is:open`);
  const { body } = await request(`/search/issues?q=${query}&per_page=1`, undefined, { freshMs });
  const result = searchSchema.parse(body);
  if (result.incomplete_results) throw new Error("GitHub returned an incomplete PR count; try again.");
  return { value: result.total_count, detail: "Open now · includes drafts", error: null, series: null, seriesError: null };
}
export async function currentReviewQueue(repository: string, request: GitHubRequest, freshMs?: number) {
  const query = encodeURIComponent(`repo:${repository} is:pr is:open draft:false review:none`);
  const { body } = await request(`/search/issues?q=${query}&sort=created&order=asc&per_page=5`, undefined, { freshMs });
  const result = reviewSearchSchema.parse(body);
  if (result.incomplete_results) throw new Error("GitHub returned an incomplete review queue; try again.");
  return { total: result.total_count, error: null, items: result.items.map((item) => ({
    number: item.number, title: item.title, createdAt: item.created_at, url: `https://github.com/${repository}/pull/${item.number}`,
  })) };
}
/** Keep the original load time across repeated carry operations, including older stored labels, in local time (date omitted when today). */
export function carriedDetail(detail: string, asOf: number, current = false): string {
  const clean = detail.replace(/ · As of [^·]+/g, "").replace(/ · carried from \d{4}-\d{2}-\d{2}/g, "").replace(/^As of [^·]+(?: · |$)/, "");
  const date = new Date(asOf), today = new Date();
  const hm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  const time = sameDay ? hm : `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) })}, ${hm}`;
  return current ? `As of ${time} · ${clean.replace(/^Open now · /, "")}` : `${clean} · As of ${time}`;
}

export type LoadOptions = {
  draftRules?: DraftRules; request?: GitHubRequest; historyRange?: DateRange; previous?: HistoricalRecords;
  localOnly?: boolean; partitionCi?: boolean; onProgress?: (metrics: Metrics) => void;
  onWarning?: (message: string) => void;
  /**
   * Reads the Actions history from stored verified segments (see ci-history-segments.ts) instead of all-or-nothing, and loads the other sources after it.
   * `coverage` is the interval of `previous` (leaves whose rows were published are read from it); the history is complete when its cells attest every instant through `historyRange.until`.
   * `budget` and `reservation` admit units of work against the background budget; `onStats` reports the sends of the tail stage for the next reservation.
   */
  segments?: { store: SegmentStore; coverage?: { since: number; until: number }; budget?: HistoryBudget; reservation?: number; forceRecent?: boolean; finished?: HistoryLoaderOptions["finished"]; onStats?: (stats: { sends: number; tailSends: number }) => void; onWindows?: (state: { stored: number; total: number; runs: number }) => void };
  /** While the history of a repository is stored, the other sources stop at the reservation (and at a gate of their own) and are carried: this asks the budget. */
  otherStage?: { fits(sends: number): boolean; reservation: number; held(): QuotaDeferred | null; pause(): QuotaDeferred };
  /** The failure that made the Actions history unavailable (anything but a budget pause), before it becomes a message. */
  onFailure?: (error: unknown) => void;
  /** The last published history: a source the budget cannot reload is carried from it (up to 30 days after `asOf`) instead of blocking the snapshot. `carried` keeps the original `asOf` of sources carried before. */
  carry?: { records: HistoricalRecords; metrics: Metrics; asOf: number; carried: Record<string, number>; coverage: { since: number; until: number } };
  /** A contained view of a history that carries sources: their series after `asOf` are null, never zero. */
  carriedSources?: Record<string, number>;
  /** A request was deferred by the quota but the snapshot was still published with carried sources. */
  onDeferred?: (error: QuotaDeferred, stage: "actions" | "other") => void;
};
const day = 86_400_000;
/** A carried source stays usable this long after the complete load it came from (a temporary measure until sources get their own progress). */
export const carryMaxAge = 30 * day;
export type CarriedSource = "deployments" | "pullRequests" | "reviewQueue" | "production" | "pullRequestsCreated" | "commitActivity";
/** Revalidates stale-ok windows after a publication; a budget pause is absorbed because nothing depends on it. */
export async function revalidateHistory(options: { repository: string; request: GitHubRequest; store: SegmentStore; start: number; end: number; coverage?: { since: number; until: number }; budget?: HistoryBudget; reservation?: number; finished?: HistoryLoaderOptions["finished"] }) {
  try { await createHistoryLoader(options).revalidate(); }
  catch (error) { if (!(error instanceof QuotaDeferred)) throw error; }
}
export async function loadMetrics(repository: string, token: string | undefined, signal: AbortSignal, range: DateRange = resolveRange(null), cached?: { metrics: Metrics; records: HistoricalRecords }, onHistory?: (records: HistoricalRecords, info: { carried: Record<string, number> }) => void, options: LoadOptions = {}): Promise<Metrics> {
  repositorySchema.parse(repository);
  const now = new Date();
  const historyData: Partial<HistoricalRecords> = {};
  rangeSchema.parse(range);
  const cutoff = Date.parse(range.since);
  const end = Date.parse(range.until);
  const since = range.since;
  const historyRange = options.historyRange ?? range;
  const historyStart = Date.parse(historyRange.since), historyEnd = Date.parse(historyRange.until);
  const calendarDay = range.label === "today";
  const days = calendarDay ? 1 : Math.max(1, end - cutoff) / 86_400_000;
  // Buckets that tile a day (or are whole days) start at UTC midnight, so a "6 Nov" bar is that calendar day; the first and last may be partial.
  const anchor = (range.bucketMs <= day ? day % range.bucketMs : range.bucketMs % day) === 0 ? cutoff - (cutoff - Math.floor(cutoff / day) * day) % range.bucketMs : cutoff;
  const bucketCount = calendarDay ? 6 : Math.ceil(Math.max(1, end - anchor) / range.bucketMs);
  const emptySeries = () => Array.from({ length: bucketCount }, (_, i) => ({
    date: new Date(calendarDay ? cutoff + (i + 1) * range.bucketMs : Math.min(end, anchor + (i + 1) * range.bucketMs)).toISOString(), value: 0,
  }));
  const bucket = (timestamp: string) => {
    const time = Date.parse(timestamp);
    return time < cutoff || time > end ? -1 : Math.min(bucketCount - 1, Math.floor((time - anchor) / range.bucketMs));
  };
  let failure: unknown;
  let deferred: QuotaDeferred | undefined;
  const discretionary = new AsyncLocalStorage<boolean>();
  // One controller per attempt: the first deferral or hard failure ends every sibling request instead of leaving it to find out at its next call.
  const attempt = new AbortController();
  const attemptSignal = AbortSignal.any([signal, attempt.signal]);
  const check = () => {
    if (failure) throw failure;
    const stage = options.otherStage;
    if (discretionary.getStore() && stage) {
      const held = stage.held();
      if (held || !stage.fits(1 + stage.reservation)) throw held ?? stage.pause();
    }
  };
  const baseRequest: GitHubRequest = options.request ?? ((path, init) => githubRequest(path, token, attemptSignal, init, undefined, { check }));
  const request: GitHubRequest = async (path, init, options) => {
    try { check(); return await baseRequest(path, init, { ...options, check }); }
    catch (error) {
      if (error instanceof QuotaDeferred) deferred ??= error;
      if (hardFailure(error) || (error instanceof QuotaDeferred && !discretionary.getStore())) { failure ??= error; attempt.abort(failure); }
      throw error;
    }
  };
  const deploymentPages = new Map<number, ReturnType<typeof request>>();
  const optionalDeploymentPages = new Set<number>();
  const deploymentFingerprints = new Set<string>();
  async function deploymentPage(page: number): ReturnType<typeof request> {
    if (!deploymentPages.has(page) && discretionary.getStore()) optionalDeploymentPages.add(page);
    if (!deploymentPages.has(page)) deploymentPages.set(page, request(`/repos/${repository}/deployments?per_page=100&page=${page}`).then((result) => {
      const fingerprint = JSON.stringify(result.body);
      if (deploymentFingerprints.has(fingerprint) || (result.hasNext && deploymentsSchema.parse(result.body).length === 0)) {
        throw new Error("GitHub returned a repeated or empty deployment page; retry on the next refresh.");
      }
      deploymentFingerprints.add(fingerprint);
      // A full cached final page can acquire a successor without changing its body.
      if (!result.hasNext && Array.isArray(result.body) && result.body.length === 100) return { ...result, hasNext: true };
      return result;
    }));
    const pendingPage = deploymentPages.get(page)!;
    try { return await pendingPage; }
    catch (error) {
      // A mandatory consumer may have joined a discretionary request that hit
      // the reservation. Retry under the mandatory consumer's budget policy.
      if (error instanceof QuotaDeferred && !discretionary.getStore() && optionalDeploymentPages.has(page)) {
        if (deploymentPages.get(page) === pendingPage) { deploymentPages.delete(page); optionalDeploymentPages.delete(page); }
        return deploymentPage(page);
      }
      throw error;
    }
  }
  async function deployments(stored?: HistoricalRecords["deployments"]) {
    let count = 0;
    const series = emptySeries();
    const selected: HistoricalRecords["deployments"] = [];
    for (let page = 1; ; page++) {
      const { body, hasNext } = stored ?? cached ? { body: stored ?? cached!.records.deployments, hasNext: false } : await deploymentPage(page);
      const rows = deploymentsSchema.parse(body);
      for (const row of rows) {
        const index = bucket(row.created_at);
        if (index >= 0) { count++; series[index].value++; }
        if (Date.parse(row.created_at) >= historyStart && Date.parse(row.created_at) <= historyEnd) selected.push(row);
      }
      // GitHub lists deployments newest first; stop once the page crosses the window.
      if (!hasNext || rows.some((row) => Date.parse(row.created_at) < historyStart)) {
        historyData.deployments = selected;
        return {
          value: count / days,
          detail: `${count} deployments · all environments`,
          error: null, series, seriesError: null,
        };
      }
    }
  }
  async function pullRequests(created = false) {
    if (!created) return cached ? cached.metrics.pullRequests : currentPullRequests(repository, request);
    if (cached && options.localOnly) return cached.metrics.range.since === since && cached.metrics.range.until === range.until
      ? cached.metrics.pullRequestsCreated : { value: null, detail: "Loading created PR count…", error: null, series: null, seriesError: null };
    const query = encodeURIComponent(`repo:${repository} is:pr created:${since}..${range.until}`);
    const { body } = await request(`/search/issues?q=${query}&per_page=1`, undefined, { volatile: true });
    const result = searchSchema.parse(body);
    if (result.incomplete_results) throw new Error("GitHub returned an incomplete PR count; try again.");
    return { value: result.total_count, detail: `Created · ${range.label} · all states, includes drafts`, error: null, series: null, seriesError: null };
  }
  async function reviews() {
    return cached ? cached.metrics.reviewQueue : currentReviewQueue(repository, request);
  }
  async function production() {
    if (cached) return cached.metrics.production;
    for (let page = 1; ; page++) {
      const { body, hasNext } = await deploymentPage(page);
      const latest = productionRowsSchema.parse(body).find((row) => row.production_environment || row.environment.toLowerCase() === "production");
      if (latest) {
        const { body } = await request(`/repos/${repository}/deployments/${latest.id}/statuses?per_page=1`);
        const status = statusesSchema.parse(body)[0];
        const link = secureUrlSchema.safeParse(status?.log_url);
        return { error: null, deployment: {
          environment: latest.environment, ref: latest.ref, createdAt: latest.created_at,
          updatedAt: status?.created_at ?? latest.created_at, state: status?.state ?? "unknown",
          url: link.success ? link.data : `https://github.com/${repository}/deployments`,
        } };
      }
      if (!hasNext) return { deployment: null, error: null };
    }
  }
  let historyQuality: { staleWindows: number; oldestDataAt: number | null; windows: { stored: number; total: number } } | undefined;
  let uncheckedDrafts = 0;
  // A budget pause while classifying drafts must not discard the history that was just read: those runs stay counted as failures until the next attempt.
  const draftRequest: GitHubRequest = !options.segments ? request : async (path, init, opts) => {
    check();
    try { return await baseRequest(path, init, { ...opts, check }); }
    catch (error) { if (!(error instanceof QuotaDeferred) && hardFailure(error)) { failure ??= error; attempt.abort(failure); } throw error; }
  };
  async function ci() {
    const path = `/repos/${repository}/actions/runs?created=${encodeURIComponent(`${historyRange.since}..${historyRange.until}`)}`;
    const completedPath = `${path}&status=completed&per_page=100`;
    // A segmented load reads verified pieces of the history itself and needs no whole-range probe; otherwise page 1 supplies total_count.
    const segmented = !cached && Boolean(options.partitionCi && options.segments);
    const first = cached || segmented ? null : await request(`${completedPath}&page=1`, undefined, { volatile: historyEnd >= now.getTime() - 60_000 });
    const completed = cached ? cached.records.runs.length : segmented ? 0 : countSchema.parse(first!.body).total_count;
    function summary(total: number, successful: number) {
      if (total < 0 || successful > total) throw new Error("GitHub run counts changed during refresh; try again.");
      return {
        value: total === 0 ? null : successful / total * 100,
        detail: total === 0 ? "No completed runs" : `${successful} of ${total} runs passed`, error: null,
      };
    }
    async function incomplete(message: string) {
      const [success, cancelled, skipped] = await Promise.all([
        request(`${path}&status=success&per_page=1`), request(`${path}&status=cancelled&per_page=1`),
        request(`${path}&status=skipped&per_page=1`),
      ]);
      const successful = countSchema.parse(success.body).total_count;
      const total = completed - countSchema.parse(cancelled.body).total_count - countSchema.parse(skipped.body).total_count;
      return { metric: { ...summary(total, successful), series: null, seriesError: message }, outcomes: null };
    }
    async function history(start: number, finish: number, response?: Awaited<ReturnType<typeof request>>, parallel = true, retried = false): Promise<Map<number, z.infer<typeof runSchema>>> {
      const filteredPath = `/repos/${repository}/actions/runs?created=${encodeURIComponent(`${new Date(start).toISOString()}..${new Date(finish).toISOString()}`)}&status=completed&per_page=100`;
      const initial = response ?? await request(`${filteredPath}&page=1`, undefined, { volatile: finish === historyEnd && historyEnd >= now.getTime() - 60_000 });
      const total = countSchema.parse(initial.body).total_count;
      if (total > 1000) {
        // GitHub caps each filtered search at 1,000 and may truncate total_count at 2,500.
        const middle = Math.floor((start + finish) / 2000) * 1000;
        if (middle < start || middle + 1000 > finish) throw new Error("GitHub returned more than 1,000 runs in one second; complete CI history is unavailable.");
        // Parallelize the first split; deeper sequential splits bound work on inconsistent counts.
        const [rows, right] = parallel
          ? await Promise.all([history(start, middle, undefined, false), history(middle + 1000, finish, undefined, false)])
          : [await history(start, middle, undefined, false), await history(middle + 1000, finish, undefined, false)];
        for (const [id, row] of right) {
          if (rows.has(id)) throw new Error("GitHub returned overlapping CI search results.");
          rows.set(id, row);
        }
        return rows;
      }
      const rows = new Map<number, z.infer<typeof runSchema>>();
      const pages = [initial, ...await Promise.all(Array.from(
        { length: Math.max(0, Math.ceil(total / 100) - 1) },
        (_, index) => request(`${response ? completedPath : filteredPath}&page=${index + 2}`, undefined, { volatile: finish === historyEnd && historyEnd >= now.getTime() - 60_000 }),
      ))];
      try {
        for (const page of pages) {
          if (countSchema.parse(page.body).total_count !== total) throw new Error("Run counts changed during pagination");
          for (const row of runsSchema.parse(page.body).workflow_runs) {
            const time = Date.parse(row.created_at);
            if (time < start || time > finish) throw new Error("GitHub returned a run outside the time window");
            rows.set(row.id, row);
          }
        }
        if (pages[pages.length - 1].hasNext || rows.size !== total) throw new Error("Incomplete run history");
        return rows;
      } catch (error) {
        if (!retried && error instanceof Error && ["Run counts changed during pagination", "Incomplete run history"].includes(error.message)) return history(start, finish, undefined, parallel, true);
        throw error;
      }
    }
    try {
      async function completeHistory() {
        if (!segmented) return history(historyStart, historyEnd, first!);
        const { segments } = options;
        const loader = createHistoryLoader({
          repository, request, store: segments!.store, start: historyStart, end: historyEnd, previous: options.previous?.runs, coverage: segments!.coverage,
          budget: segments!.budget, reservation: segments!.reservation, forceRecent: segments!.forceRecent, finished: segments!.finished,
          onProgress: (state) => {
            segments!.onWindows?.(state);
            result.loading = { runs: state.runs, done: state.stored, total: state.total };
            options.onProgress?.({ ...result });
          },
        });
        try { await loader.run(); }
        finally { segments!.onStats?.(loader.stats()); }
        const assembled = loader.assemble();
        historyQuality = { staleWindows: assembled.staleWindows, oldestDataAt: assembled.oldestDataAt, windows: loader.summary() };
        return assembled.rows;
      }
      const rows = cached
        ? new Map(cached.records.runs.filter((row) => bucket(row.created_at) >= 0).map((row) => [row.id, row]))
        : await completeHistory();
      const previous = new Map(options.previous?.runs.map((run) => [run.id, run]));
      let unchecked = 0, scheduled = 0;
      await Promise.all([...rows.values()].filter((run) => draftCandidate(run, options.draftRules)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).map(async (run) => {
        const old = previous.get(run.id);
        if (run.draftDeferred === undefined && old?.updated_at === run.updated_at && old?.run_attempt === run.run_attempt) run.draftDeferred = old?.draftDeferred;
        if (run.draftDeferred !== undefined) return;
        if (options.localOnly || scheduled >= 60) { unchecked++; return; }
        scheduled++;
        try { run.draftDeferred = await classifyDraft(run, repository, draftRequest, options.draftRules); }
        catch { signal.throwIfAborted(); unchecked++; }
      }));
      historyData.runs = [...rows.values()];
      const totals = emptySeries();
      const passed = Array<number>(bucketCount).fill(0);
      const outcomes: Record<string, number> = Object.create(null);
      for (const row of rows.values()) {
        const index = bucket(row.created_at);
        if (index < 0) continue;
        const state = row.draftDeferred ? "deferred_draft" : row.conclusion ?? "unknown";
        outcomes[state] = (outcomes[state] ?? 0) + 1;
        if (["cancelled", "skipped", "deferred_draft"].includes(state)) continue;
        totals[index].value++;
        if (state === "success") passed[index]++;
      }
      uncheckedDrafts = unchecked;
      if (unchecked) options.onWarning?.(`${unchecked} draft-rejection candidates could not be verified; retained as failures.`);
      return { metric: { ...summary(Object.values(outcomes).reduce((sum, count) => sum + count, 0) - (outcomes.cancelled ?? 0) - (outcomes.skipped ?? 0) - (outcomes.deferred_draft ?? 0), outcomes.success ?? 0), series: totals.map((point, index) => ({
        date: point.date, value: point.value === 0 ? null : passed[index] / point.value * 100,
      })), seriesError: null, ...(unchecked ? { detail: `${summary(totals.reduce((sum, point) => sum + point.value, 0), outcomes.success ?? 0).detail} · ${unchecked} draft candidates unverified (counted as failures)` } : {}) }, outcomes };
    } catch (error) {
      signal.throwIfAborted();
      // A budget pause is not a failure: the caller keeps what was stored and waits, and reports it once.
      if (!(error instanceof QuotaDeferred)) { options.onFailure?.(error); options.onWarning?.(error instanceof Error && error.name !== "ZodError" ? error.message : "Invalid GitHub CI response"); }
      // Large fallback counts can be truncated; never turn them into a precise pass rate.
      if (segmented || completed > 1000 || historyRange.since !== since || historyRange.until !== range.until) throw error instanceof QuotaDeferred || (segmented && error instanceof Error && error.name !== "ZodError" && error.message.startsWith("GitHub")) ? error : new Error("GitHub complete CI history could not be loaded. Retry on the next refresh.");
      return incomplete("Unable to load complete CI history and outcome breakdown. Retry on the next refresh.");
    }
  }
  function errorMessage(reason: unknown) {
    const message = reason instanceof Error ? reason.message : "";
    if (message.startsWith("GitHub") || message.startsWith("More than")) return message;
    // A slow GitHub or a dropped connection is transient: say so instead of blaming the user's connectivity.
    if (reason instanceof Error && (reason.name === "TimeoutError" || /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket/i.test(`${message} ${String(reason.cause ?? "")}`)))
      return "GitHub did not respond in time or the connection dropped. The next refresh retries.";
    return "Unable to load this data. Check connectivity and try again.";
  }
  function failedMetric(field: string, reason: unknown) {
    // The card only shows a summary; the log keeps the actual cause.
    if (!signal.aborted && !(reason instanceof QuotaDeferred)) options.onWarning?.(`${field}: ${reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason)}`);
    return { value: null, detail: "Unavailable", series: null, seriesError: null, error: errorMessage(reason) };
  }
  const empty = { value: null, detail: "Loading…", error: null, series: null, seriesError: null };
  const pending = ["deployments", "pullRequests", "ci", "reviewQueue", "production", "pullRequestsCreated", "commitActivity"];
  const result: Metrics = {
    repository, updatedAt: cached?.metrics.updatedAt ?? now.toISOString(), range,
    deployments: empty, pullRequests: empty, ci: empty, pullRequestsCreated: empty, ciOutcomes: null,
    commitActivity: { commits: null, additions: null, deletions: null, branch: null, error: null },
    reviewQueue: { total: null, items: [], error: null }, production: { deployment: null, error: null }, pending: [...pending],
  };
  async function settle(key: string, operation: Promise<Partial<Metrics>>, failure: (reason: unknown) => Partial<Metrics> | Promise<Partial<Metrics>>) {
    try { Object.assign(result, await operation); }
    catch (reason) { Object.assign(result, await failure(reason)); }
    pending.splice(pending.indexOf(key), 1);
    result.pending = [...pending];
    if (!pending.includes("ci")) delete result.loading;
    const runs = cached?.records.runs ?? historyData.runs;
    if ((key === "ci" || key === "commitActivity") && !pending.includes("ci") && result.ciOutcomes && runs) result.ciInsights = summarizeCi(runs.filter((row) => bucket(row.created_at) >= 0), cached?.records.branch ?? historyData.branch ?? null);
    if (key === "ci" || key === "commitActivity") {
      const ready = !pending.includes("ci") && result.ciOutcomes && runs;
      const rows = commitsComplete ? cached?.records.commits ?? historyData.commits : undefined;
      const trends = summarizeTrends(ready ? runs.filter((row) => bucket(row.created_at) >= 0) : null, rows ?? null, bucket, emptySeries);
      if (Object.keys(trends).length) result.trends = trends;
    }
    if (!deferred) options.onProgress?.({ ...result });
  }
  let commitsComplete = false;
  const startCommits = () => cached ? Promise.resolve(summarizeCommitActivity(cached.records.commits.filter((row) => {
    const time = Date.parse(row.committedDate);
    return time >= cutoff && time <= end;
  }), cached.records.branch)) : loadCommitActivity(repository, token, historyRange.since, historyRange.until, request, (rows, branch, head) => {
    historyData.commits = rows;
    historyData.branch = branch;
    historyData.head = head;
  }, options.previous).then(() => summarizeCommitActivity(historyData.commits!.filter((row) => Date.parse(row.committedDate) >= cutoff && Date.parse(row.committedDate) <= end), historyData.branch!));
  // Sources the budget cannot reload are carried from the last published history, labelled with the time of the complete load they came from.
  const carry = options.carry;
  const carriedNow: Record<string, number> = {};
  let blocked = false;
  const carryAsOf = (source: CarriedSource) => {
    // The stored history must reach back to the start of this history (a day of slack: histories rebuilt from a saved snapshot start mid-day).
    if (!carry || carry.coverage.since - historyStart >= day) return null;
    const asOf = carry.carried[source] ?? carry.asOf;
    return now.getTime() - asOf <= carryMaxAge ? asOf : null;
  };
  const bucketStart = (index: number) => (calendarDay ? cutoff : anchor) + index * range.bucketMs;
  /** Buckets that start after `asOf` hold no data of that source: null, never zero. */
  const nullAfter = <T extends { date: string; value: number | null }>(series: T[] | null | undefined, asOf: number) => series?.map((point, index) => bucketStart(index) >= asOf ? { date: point.date, value: null } : point) ?? null;
  const carriedMetric = <T extends { detail: string; series: { date: string; value: number | null }[] | null }>(metric: T, asOf: number, current = false): T => ({ ...metric, detail: carriedDetail(metric.detail, asOf, current), series: nullAfter(metric.series, asOf) });
  /** The failure handler of one source: carried from the last published history when the quota deferred it and the carry is allowed, otherwise `fallback`. */
  function carrying(source: CarriedSource, build: (asOf: number) => Partial<Metrics> | Promise<Partial<Metrics>>, fallback: (reason: unknown) => Partial<Metrics>) {
    return async (reason: unknown) => {
      const asOf = reason instanceof QuotaDeferred ? carryAsOf(source) : null;
      if (asOf === null) {
        if (reason instanceof QuotaDeferred) blocked = true;
        else if (options.segments && !cached && (source === "deployments" || source === "commitActivity")) options.onFailure?.(reason);
        return fallback(reason);
      }
      carriedNow[source] = asOf;
      return build(asOf);
    };
  }
  const unavailableCreated = { value: null, detail: "Created PR count unavailable until the GitHub budget allows a reload", error: null, series: null, seriesError: null };
  /** The other sources spend only what the tail reservation leaves (and nothing inside a gate of their own) while a carried value exists; the Actions history never waits for them. */
  const guarded = <T,>(source: CarriedSource, work: () => Promise<T>): Promise<T> => {
    const stage = options.otherStage;
    if (stage && carryAsOf(source) !== null) {
      const held = stage.held();
      if (held || !stage.fits(1 + stage.reservation)) { const error = held ?? stage.pause(); deferred ??= error; return Promise.reject(error); }
    }
    return discretionary.run(!!stage && carryAsOf(source) !== null, work);
  };
  const others = () => [
    settle("deployments", guarded("deployments", () => deployments()).then((deployments) => ({ deployments })), carrying("deployments", async (asOf) => ({ deployments: carriedMetric(await deployments(carry!.records.deployments), asOf) }), (reason) => ({ deployments: failedMetric("deployments", reason) }))),
    settle("pullRequests", guarded("pullRequests", () => pullRequests()).then((pullRequests) => ({ pullRequests })), carrying("pullRequests", (asOf) => ({ pullRequests: carriedMetric(carry!.metrics.pullRequests, asOf, true) }), (reason) => ({ pullRequests: failedMetric("pullRequests", reason) }))),
    settle("reviewQueue", guarded("reviewQueue", () => reviews()).then((reviewQueue) => ({ reviewQueue })), carrying("reviewQueue", () => ({ reviewQueue: carry!.metrics.reviewQueue }), (reason) => ({ reviewQueue: { total: null, items: [], error: errorMessage(reason) } }))),
    settle("production", guarded("production", () => production()).then((production) => ({ production })), carrying("production", () => ({ production: carry!.metrics.production }), (reason) => ({ production: { deployment: null, error: errorMessage(reason) } }))),
    settle("pullRequestsCreated", guarded("pullRequestsCreated", () => pullRequests(true)).then((pullRequestsCreated) => ({ pullRequestsCreated })), carrying("pullRequestsCreated", () => ({
      pullRequestsCreated: carry!.metrics.range.since === range.since && carry!.metrics.range.until === range.until ? carry!.metrics.pullRequestsCreated : unavailableCreated,
    }), (reason) => ({ pullRequestsCreated: failedMetric("pullRequestsCreated", reason) }))),
    settle("commitActivity", guarded("commitActivity", () => startCommits()).then((commitActivity) => { commitsComplete = true; return { commitActivity }; }), carrying("commitActivity", () => {
      const records = carry!.records;
      Object.assign(historyData, { commits: records.commits, branch: records.branch, head: records.head });
      commitsComplete = true;
      return { commitActivity: summarizeCommitActivity(records.commits.filter((row) => Date.parse(row.committedDate) >= cutoff && Date.parse(row.committedDate) <= end), records.branch) };
    }, (reason) => ({ commitActivity: { commits: null, additions: null, deletions: null, branch: null, error: errorMessage(reason) } }))),
  ];
  const ciStage = () => settle("ci", ci().then(({ metric: ci, outcomes: ciOutcomes }) => ({ ci, ciOutcomes })), (reason) => { if (reason instanceof QuotaDeferred) { blocked = true; deferred ??= reason; } return { ci: failedMetric("ci", reason), ciOutcomes: null }; });
  if (options.segments && !cached) {
    // Actions history first, so the other sources can never spend the requests it needs; a deferral there publishes nothing.
    await ciStage();
    if (deferred) throw deferred;
    await Promise.all(others());
  } else await Promise.all([...others(), ciStage()]);
  if (deferred && (blocked || !carry)) throw deferred;
  if (deferred) options.onDeferred?.(deferred, "other");
  const nullSources = (sources: Record<string, number>) => {
    if (sources.deployments !== undefined) result.deployments = carriedMetric(result.deployments, sources.deployments);
    if (sources.commitActivity !== undefined && result.trends) result.trends = { ...result.trends, commits: nullAfter(result.trends.commits, sources.commitActivity) ?? undefined, lines: nullAfter(result.trends.lines, sources.commitActivity) ?? undefined };
  };
  if (cached) { if (options.carriedSources) nullSources(options.carriedSources); if (cached.metrics.quality) result.quality = cached.metrics.quality; }
  else nullSources(carriedNow);
  if (options.localOnly && cached?.records.runs.some((run) => draftCandidate(run, options.draftRules) && run.draftDeferred === undefined)) result.pending = [...(result.pending ?? []), "ci"];
  if (options.localOnly && result.pullRequestsCreated.value === null && !result.pullRequestsCreated.error) result.pending = [...(result.pending ?? []), "pullRequestsCreated"];
  if (options.segments && !cached && historyQuality) {
    const staleSources = Object.entries(carriedNow).map(([source, asOf]) => ({ source, asOf: new Date(asOf).toISOString() }));
    const degraded = historyQuality.staleWindows > 0 || staleSources.length > 0 || uncheckedDrafts > 0;
    result.quality = { state: degraded ? "degraded" : "ok", staleWindows: historyQuality.staleWindows, staleSources, oldestDataAt: historyQuality.oldestDataAt === null ? null : new Date(historyQuality.oldestDataAt).toISOString(),
      windows: { stored: historyQuality.windows.stored, total: historyQuality.windows.total }, ...(uncheckedDrafts ? { uncheckedDrafts } : {}) };
  }
  // Only a complete load (or one whose missing sources are carried from a complete one) is stored: a stored coverage claims deployments and commits for its whole span.
  if (!cached && result.deployments.error === null && result.ciOutcomes !== null && commitsComplete) onHistory?.(historicalRecordsSchema.parse(historyData), { carried: carriedNow });
  return result;
}
