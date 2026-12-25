import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createSegmentStore, segmentMigrations } from "./ci-history-segments";
import { QuotaDeferred } from "./github-usage";
import { carriedDetail, loadMetrics, type GitHubRequest, type HistoricalRecords, type LoadOptions, type Metrics } from "./metrics";
import { resolveRange, type DateRange } from "./date-range";
import type { Run } from "./ci-insights";

const DAY = 86_400_000, HOUR = 3_600_000, T0 = Date.parse("2026-10-20T12:00:00Z"), REPO = "acme/widgets";
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); });
afterEach(() => { vi.useRealTimers(); });

type Spy = { sent: string[]; deferred: string[]; afterDeferral: string[] };
/**
 * A fake GitHub for one repository. `defer(path)` makes a request answer with a budget pause instead of data; a request that still succeeds after the first
 * pause is recorded in `afterDeferral` (the attempt must stop asking).
 */
function github(options: { runs?: Run[]; deployments?: { created_at: string }[]; defer?: (path: string) => boolean; spy?: Spy } = {}): GitHubRequest {
  const spy = options.spy ?? { sent: [], deferred: [], afterDeferral: [] };
  return async (path) => {
    if (options.defer?.(path)) { spy.deferred.push(path); throw new QuotaDeferred({ reason: "live-headroom", until: Date.now() + HOUR }); }
    spy.sent.push(path);
    if (spy.deferred.length) spy.afterDeferral.push(path);
    const url = new URL(path, "https://api.github.com");
    if (url.pathname.endsWith("/actions/runs")) {
      const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse) as [number, number];
      const page = Number(url.searchParams.get("page")), per = Number(url.searchParams.get("per_page"));
      const selected = (options.runs ?? []).filter((run) => { const time = Date.parse(run.created_at); return time >= since && time <= until; });
      return { body: { total_count: selected.length, workflow_runs: selected.slice((page - 1) * per, page * per) }, hasNext: page * per < selected.length };
    }
    if (url.pathname.endsWith("/deployments")) return { body: options.deployments ?? [], hasNext: false };
    if (url.pathname === "/graphql") return { body: { data: { repository: { defaultBranchRef: { name: "main", target: { oid: "head", history: { totalCount: 1, nodes: [{ oid: "head", additions: 10, deletions: 2, committedDate: new Date(Date.now() - DAY).toISOString() }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } }, hasNext: false };
    if (url.pathname === "/search/issues") return { body: { total_count: 4, incomplete_results: false, items: [] }, hasNext: false };
    throw new Error(`unexpected ${path}`);
  };
}
const run = (id: number, at: number, extra: Partial<Run> = {}): Run => ({ id, created_at: new Date(at).toISOString(), conclusion: "success", ...extra });
function fixture() {
  const { bb, harness } = createFakePluginHost();
  const database = bb.storage.database();
  bb.storage.migrate(database, segmentMigrations);
  return { harness, store: createSegmentStore(database, REPO, "c") };
}
const historyOf = (now: number, days = 7): DateRange => ({ since: new Date(Math.floor((now - days * DAY) / DAY) * DAY).toISOString(), until: new Date(now - 60_000).toISOString(), label: "repository history", bucketMs: DAY });
type Published = { records: HistoricalRecords; metrics: Metrics; carried: Record<string, number>; checkedAt: number; coverage: DateRange };
/** One attempt at the current fake time; `previous` is what the last publication left behind. */
async function attempt(store: ReturnType<typeof fixture>["store"], request: GitHubRequest, previous?: Published, range: DateRange = resolveRange({ days: 7 }), extra: Partial<LoadOptions> = {}, token: string | null = "token") {
  let records: HistoricalRecords | undefined, carried: Record<string, number> = {};
  const history = historyOf(Date.now());
  const coverage = { since: Date.parse(history.since), until: Date.parse(history.until) };
  const metrics = await loadMetrics(REPO, token ?? undefined, new AbortController().signal, range, undefined, (value, info) => { records = value; carried = info.carried; }, {
    request, historyRange: history, partitionCi: true, previous: previous?.records,
    segments: { store, coverage: previous ? { since: Date.parse(previous.coverage.since), until: Date.parse(previous.coverage.until) } : undefined },
    carry: previous ? { records: previous.records, metrics: previous.metrics, asOf: previous.checkedAt, carried: previous.carried, coverage: { since: Date.parse(previous.coverage.since), until: Date.parse(previous.coverage.until) } } : undefined,
    ...extra,
  });
  const published: Published | undefined = records ? { records, metrics, carried, checkedAt: Date.now(), coverage: history } : undefined;
  if (published) store.published(coverage.since, coverage.until);
  return { metrics, published };
}
const sources = { deployments: (path: string) => path.includes("/deployments?"), commits: (path: string) => path === "/graphql", counts: (path: string) => path.startsWith("/search/issues") };

/** A first complete load nine days before T0: the history an upgrade finds installed. */
async function installed(f: ReturnType<typeof fixture>, runs: Run[] = []) {
  vi.setSystemTime(new Date(T0 - 9 * DAY));
  const first = await attempt(f.store, github({ runs, deployments: [{ created_at: new Date(T0 - 9 * DAY - HOUR).toISOString() }] }));
  expect(first.published).toBeDefined();
  vi.setSystemTime(new Date(T0));
  return first.published!;
}

test("a source the budget cannot reload after the Actions history is carried with the time of its last complete load, and nothing keeps requesting after the pause", async () => {
  const f = fixture();
  try {
    const stored = await installed(f);
    const spy: Spy = { sent: [], deferred: [], afterDeferral: [] };
    const deferred: QuotaDeferred[] = [];
    const { metrics, published } = await attempt(f.store, github({ defer: sources.deployments, spy }), stored, undefined, { onDeferred: (error) => deferred.push(error) });
    expect(published).toBeDefined();
    // The production lookup reads the same deployment pages, so it is carried with them.
    const asOf = new Date(T0 - 9 * DAY).toISOString();
    expect(metrics.quality).toMatchObject({ state: "degraded", staleSources: [{ source: "deployments", asOf }, { source: "production", asOf }] });
    expect(published!.carried).toEqual({ deployments: T0 - 9 * DAY, production: T0 - 9 * DAY });
    // Every bucket of the current range starts after the load the numbers came from: null, never zero.
    expect(metrics.deployments.series!.every((point) => point.value === null)).toBe(true);
    expect(metrics.deployments.detail).toBe(carriedDetail("0 deployments · all environments", T0 - 9 * DAY));
    expect(metrics.deployments.detail).not.toContain("UTC");
    expect(metrics.pullRequests.value).toBe(stored.metrics.pullRequests.value);
    expect(deferred).toHaveLength(1);
    // The pause stops the attempt: the sources that were still waiting to start never sent a request.
    expect(spy.afterDeferral.filter((path) => !path.includes("/actions/runs"))).toEqual(expect.not.arrayContaining([expect.stringContaining("/deployments")]));
    expect(spy.deferred.length).toBeGreaterThan(0);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("the carried time survives any number of publications; a real load of the source clears it", async () => {
  const f = fixture();
  try {
    let stored = await installed(f);
    const asOf = T0 - 9 * DAY;
    for (let cycle = 0; cycle < 5; cycle++) {
      vi.setSystemTime(new Date(T0 + cycle * 300_000));
      const { metrics, published } = await attempt(f.store, github({ defer: sources.deployments }), stored);
      expect(metrics.quality!.staleSources).toEqual([{ source: "deployments", asOf: new Date(asOf).toISOString() }, { source: "production", asOf: new Date(asOf).toISOString() }]);
      expect(published!.carried).toEqual({ deployments: asOf, production: asOf });
      expect(metrics.deployments.detail.match(/As of/g)).toHaveLength(1);
      stored = published!;
    }
    vi.setSystemTime(new Date(T0 + 3_600_000));
    const { metrics, published } = await attempt(f.store, github({}), stored);
    expect(metrics.quality).toMatchObject({ staleSources: [] });
    expect(published!.carried).toEqual({});
    expect(metrics.deployments.detail).not.toContain("carried");
  } finally { await f.harness.lifecycle.dispose(); }
});

test("cached views preserve the carried deployment load time", async () => {
  const f = fixture();
  try {
    const stored = await installed(f);
    const { metrics, published } = await attempt(f.store, github({ defer: sources.deployments }), stored);
    const cached = { metrics, records: published!.records };
    for (const days of [7, 3] as const) {
      const reread = await loadMetrics(REPO, "token", new AbortController().signal, resolveRange({ days }), cached, undefined, {
        request: github(), localOnly: true, carriedSources: published!.carried,
      });
      expect(reread.deployments.detail).toBe(carriedDetail("0 deployments · all environments", T0 - 9 * DAY));
      expect(reread.deployments.detail.match(/As of/g)).toHaveLength(1);
      expect(reread.deployments.series!.every((point) => point.value === null)).toBe(true);
    }
    const fresh = await loadMetrics(REPO, "token", new AbortController().signal, resolveRange({ days: 7 }), cached, undefined, { request: github(), localOnly: true });
    expect(fresh.deployments.detail).not.toContain("As of");
  } finally { await f.harness.lifecycle.dispose(); }
});

test("commit activity, the open PR count and the created PR count are carried the same way; a created count read for another range is unavailable", async () => {
  const f = fixture();
  try {
    const stored = await installed(f);
    const { metrics, published } = await attempt(f.store, github({ defer: (path) => sources.commits(path) || sources.counts(path) }), stored);
    expect(published!.carried).toMatchObject({ commitActivity: T0 - 9 * DAY, pullRequests: T0 - 9 * DAY, reviewQueue: T0 - 9 * DAY, pullRequestsCreated: T0 - 9 * DAY });
    expect(metrics.commitActivity).toMatchObject({ commits: expect.any(Number), error: null });
    expect(metrics.trends?.commits?.every((point) => point.value === null)).toBe(true);
    expect(metrics.trends?.lines?.every((point) => point.value === null)).toBe(true);
    expect(metrics.pullRequests.value).toBe(4);
    expect(metrics.pullRequestsCreated).toMatchObject({ value: null, detail: expect.stringContaining("unavailable") });
    expect(metrics.quality!.staleSources.map((item) => item.source).sort()).toEqual(["commitActivity", "pullRequests", "pullRequestsCreated", "reviewQueue"]);
    // The same range as the stored one keeps its created count.
    const range = stored.metrics.range;
    const same = await attempt(f.store, github({ defer: sources.counts }), stored, range);
    expect(same.metrics.pullRequestsCreated.value).toBe(stored.metrics.pullRequestsCreated.value);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a PR count carried five times keeps one original timestamp without Open now", async () => {
  const f = fixture();
  try {
    let stored = await installed(f);
    for (let cycle = 0; cycle < 5; cycle++) {
      vi.setSystemTime(new Date(T0 + cycle * 300_000));
      const { metrics, published } = await attempt(f.store, github({ defer: sources.counts }), stored);
      expect(metrics.pullRequests.detail).toBe(carriedDetail("Open now · includes drafts", T0 - 9 * DAY, true));
      stored = published!;
    }
  } finally { await f.harness.lifecycle.dispose(); }
});

test("with enough budget every source loads fresh and the snapshot is ok", async () => {
  const f = fixture();
  try {
    const stored = await installed(f);
    const { metrics, published } = await attempt(f.store, github({}), stored);
    expect(metrics.quality).toMatchObject({ state: "ok", staleSources: [], staleWindows: 0 });
    expect(published!.carried).toEqual({});
  } finally { await f.harness.lifecycle.dispose(); }
});

test("beyond thirty days the source must load: the attempt publishes nothing, and without a token commit activity keeps its error and no history is stored", async () => {
  const f = fixture();
  try {
    const stored = await installed(f);
    await expect(attempt(f.store, github({ defer: sources.deployments }), { ...stored, checkedAt: T0 - 31 * DAY })).rejects.toBeInstanceOf(QuotaDeferred);
    const seen: unknown[] = [];
    const { metrics, published } = await attempt(f.store, github({}), stored, undefined, { onWarning: (message) => seen.push(message) }, null);
    expect(published).toBeUndefined();
    expect(metrics.commitActivity.error).toContain("GitHub");
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a pause in the Actions history publishes nothing and starts none of the other sources", async () => {
  const f = fixture();
  try {
    const stored = await installed(f);
    const spy: Spy = { sent: [], deferred: [], afterDeferral: [] };
    await expect(attempt(f.store, github({ defer: (path) => path.includes("/actions/runs"), spy }), stored)).rejects.toBeInstanceOf(QuotaDeferred);
    expect(spy.sent).toEqual([]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("an Actions admission pause with one to three slots left never starts other sources", async () => {
  for (const free of [1, 2, 3]) {
    const f = fixture();
    try {
      const spy: Spy = { sent: [], deferred: [], afterDeferral: [] };
      await expect(attempt(f.store, github({ spy }), undefined, undefined, {
        segments: { store: f.store, budget: { fits: (n) => n <= free, freeAt: () => T0 + HOUR } },
      })).rejects.toBeInstanceOf(QuotaDeferred);
      expect(spy.sent).toEqual([]);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test("concurrent carried sources and pagination stop at the tail reservation", async () => {
  const f = fixture();
  try {
    const stored = await installed(f), base = github({});
    let remaining = 13;
    const sent: string[] = [];
    const request: GitHubRequest = async (path, init, options) => {
      options?.check?.();
      if (!path.includes("/actions/runs")) {
        remaining--;
        sent.push(path);
        if (path.includes("/deployments?")) return { body: [{ created_at: new Date(T0 - HOUR).toISOString() }], hasNext: true };
      }
      return base(path, init, options);
    };
    const { published } = await attempt(f.store, request, stored, undefined, {
      otherStage: { fits: (n) => remaining >= n, reservation: 12, held: () => null, pause: () => new QuotaDeferred({ reason: "live-headroom", until: Date.now() + HOUR }) },
    });
    expect(published).toBeDefined();
    expect(sent).toHaveLength(1);
    expect(remaining).toBe(12);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a required production lookup can retry a shared page deferred for deployments", async () => {
  const f = fixture();
  try {
    const stored = await installed(f), base = github({});
    stored.carried.production = T0 - 31 * DAY;
    let remaining = 13;
    const sent: string[] = [];
    const request: GitHubRequest = async (path, init, options) => {
      options?.check?.();
      if (path.includes('/deployments?')) {
        remaining--; sent.push(path);
        const page = Number(new URL(path, 'https://api.github.com').searchParams.get('page'));
        return { body: [{ id: page, environment: 'staging', production_environment: false, ref: 'main', created_at: new Date(T0 - HOUR).toISOString() }], hasNext: page === 1 };
      }
      if (!path.includes('/actions/runs')) { remaining--; sent.push(path); }
      return base(path, init, options);
    };
    const { published, metrics } = await attempt(f.store, request, stored, undefined, {
      otherStage: { fits: (n) => remaining >= n, reservation: 12, held: () => null, pause: () => new QuotaDeferred({ reason: 'live-headroom', until: Date.now() + HOUR }) },
    });
    expect(published).toBeDefined();
    expect(metrics.production.error).toBeNull();
    expect(sent.filter((path) => path.includes('/deployments?'))).toHaveLength(2);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a rare workflow whose last run sits in a stale-ok leaf still raises its alert in a degraded snapshot", async () => {
  const f = fixture();
  try {
    const failure = run(500, T0 - 4 * DAY - 6 * HOUR, { workflow_id: 7, name: "Release", head_branch: "main", event: "push", conclusion: "failure" });
    // A busy repository (more than 300 runs a window) so the history is read in calendar windows, not as one unit.
    const busy = Array.from({ length: 12 * 400 }, (_, index) => run(1000 + index, T0 - 12 * DAY + index * (DAY / 400)));
    // The window was read three hours ago: past its fresh hour, inside its six-hour stale bound.
    vi.setSystemTime(new Date(T0 - 3 * HOUR));
    const first = await attempt(f.store, github({ runs: [failure, ...busy] }));
    expect(first.published).toBeDefined();
    vi.setSystemTime(new Date(T0));
    const spy: Spy = { sent: [], deferred: [], afterDeferral: [] };
    const { metrics } = await attempt(f.store, github({ runs: [failure, ...busy], spy }), first.published, resolveRange({ days: 14 }));
    expect(spy.sent.filter((path) => path.includes("/actions/runs")).every((path) => Date.parse(new URL(path, "https://api.github.com").searchParams.get("created")!.split("..")[1]!) >= T0 - 2 * DAY - 1)).toBe(true);
    expect(metrics.quality).toMatchObject({ state: "degraded" });
    expect(metrics.quality!.staleWindows).toBeGreaterThan(0);
    expect(metrics.ciInsights!.alerts).toEqual([expect.objectContaining({ kind: "main", workflowId: 7, runId: 500 })]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a source that delays publication does not make the snapshot claim more than its cells attested: the history keeps its own cutoff and publishes", async () => {
  const f = fixture();
  try {
    const stored = await installed(f);
    // The deployments request takes twenty minutes (the fake clock jumps): the history was read before and its attestation does not age.
    const slow = github({});
    const request: GitHubRequest = async (path, init) => {
      const response = await slow(path, init);
      if (path.includes("/deployments?")) vi.setSystemTime(new Date(Date.now() + 20 * 60_000));
      return response;
    };
    const started = Date.now();
    const { metrics, published } = await attempt(f.store, request, stored);
    expect(published).toBeDefined();
    expect(metrics.ciOutcomes).not.toBeNull();
    expect(Date.parse(published!.coverage.until)).toBe(started - 60_000);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("carriedDetail uses local HH:MM when today, adds the date when not today, and replaces prior As of labels", () => {
  vi.setSystemTime(new Date(2026, 9, 20, 15, 0));
  const sameDay = new Date(2026, 9, 20, 9, 5).getTime();
  expect(carriedDetail("Open now · includes drafts", sameDay, true)).toBe("As of 09:05 · includes drafts");
  expect(carriedDetail("All environments and outcomes", sameDay)).toBe("All environments and outcomes · As of 09:05");
  expect(carriedDetail("As of 2026-10-20 07:00 UTC · includes drafts", sameDay, true)).toBe("As of 09:05 · includes drafts");
  const earlierDay = new Date(2026, 9, 11, 9, 5).getTime();
  expect(carriedDetail("As of 09:05 · includes drafts", earlierDay, true)).toBe("As of 11 Oct, 09:05 · includes drafts");
  expect(carriedDetail("All environments and outcomes · As of 09:05", earlierDay)).toBe("All environments and outcomes · As of 11 Oct, 09:05");
  const priorYear = new Date(2025, 11, 31, 23, 45).getTime();
  expect(carriedDetail("Open now · includes drafts", priorYear, true)).toBe("As of 31 Dec 2025, 23:45 · includes drafts");
});
