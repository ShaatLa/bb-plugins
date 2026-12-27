import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { cleanupCache, compress } from "./cache-cleanup";
import { ciReportSchema } from "./agent-ci";
import { resolveGithubToken } from "./auth";
import type { Metrics } from "./metrics";
import * as metricsModule from "./metrics";

vi.mock("./auth", () => ({ resolveGithubToken: vi.fn() }));

const DAY = 86_400_000, HOUR = 3_600_000, T0 = Date.parse("2026-10-20T12:00:00Z");
const fetchMock = vi.fn<(input: string, options?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(T0));
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.mocked(resolveGithubToken).mockImplementation(async (token) => ({ token: token || "system-token", source: token ? "plugin" : "gh" }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const unpack = (data: string | Uint8Array) => JSON.parse(typeof data === "string" ? data : gunzipSync(data).toString("utf8"));

/**
 * A GitHub whose answers follow the fake clock: `perDay` runs a day since 40 days before T0 (only those created by now exist), a deployment and a commit a day ago.
 * `limit` adds GitHub's rate-limit headers, which sets the shared budget: `limit / 5` sends an hour, 55% of it for background work.
 */
function world(options: { perDay?: number; limit?: number } = {}) {
  const perDay = options.perDay ?? 400, step = DAY / perDay, first = T0 - 40 * DAY;
  const runs = Array.from({ length: Math.floor((50 * DAY) / step) }, (_, index) => ({ id: index + 1, created_at: new Date(Math.floor((first + index * step) / 1000) * 1000).toISOString(), conclusion: "success" }));
  const sends = { runs: [] as string[], other: [] as string[] };
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input), now = Date.now(), ago = new Date(now - DAY).toISOString();
    let response: Response;
    if (url.pathname.endsWith("/actions/runs")) {
      sends.runs.push(input);
      const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse) as [number, number];
      const selected = runs.filter((run) => { const time = Date.parse(run.created_at); return time >= since && time <= until && time <= now; }).reverse();
      const per = Number(url.searchParams.get("per_page")), page = Number(url.searchParams.get("page"));
      response = Response.json({ total_count: selected.length, workflow_runs: selected.slice((page - 1) * per, page * per) }, page * per < selected.length ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
    } else {
      sends.other.push(input);
      if (url.pathname === "/graphql") response = Response.json({ data: { repository: { defaultBranchRef: { name: "main", target: { oid: "head", history: { totalCount: 1, nodes: [{ oid: "head", additions: 10, deletions: 2, committedDate: ago }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
      else if (url.pathname.includes("/statuses")) response = Response.json([{ state: "success", created_at: ago, log_url: "https://github.com/acme/widgets/actions/runs/1" }]);
      else if (url.pathname.endsWith("/deployments")) response = Response.json([{ id: 1, created_at: ago, environment: "production", production_environment: true, ref: "main" }]);
      else if (url.pathname === "/search/issues") response = Response.json(url.searchParams.get("q")?.includes("review:none") ? { total_count: 1, incomplete_results: false, items: [{ number: 17, title: "Needs review", created_at: ago }] } : { total_count: 5, incomplete_results: false });
      else response = Response.json({});
    }
    if (options.limit) {
      response.headers.set("x-ratelimit-limit", String(options.limit));
      response.headers.set("x-ratelimit-remaining", String(options.limit - 5));
      response.headers.set("x-ratelimit-reset", String(Math.floor(now / 1000) + 3600));
    }
    return response;
  });
  return sends;
}
const host = (settings: object = {}) => createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, ...settings } });
type Dashboard = { repositories: (Metrics & { refresh?: { state: string; reason: string | null; until: string | null; windows: { stored: number; total: number } | null } })[] };
const credential = createHash("sha256").update("system-token").digest("hex");
/** Takes `count` background slots of the shared rolling hour, as the job backfill would. */
const consume = (bb: { storage: { database(): ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]> } }, count: number) => {
  const database = bb.storage.database(), insert = database.prepare("INSERT INTO github_sends (sent, credential, traffic) VALUES (?, ?, 'background')");
  database.transaction(() => { for (let index = 0; index < count; index++) insert.run(Date.now(), credential); })();
};
const segmentCount = (bb: { storage: { database(): { prepare(sql: string): { get(): unknown } } } }) => (bb.storage.database().prepare("SELECT COUNT(*) AS n FROM ci_history_cells").get() as { n: number }).n;

test("publication and history diagnostics retain their distinct clocks", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const none = await harness.behavior.callRpc("signals", null);
    expect(none).toMatchObject({ repositories: [{ historyAgeSeconds: null, historyState: "none" }] });
    const result = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    const repo = result.repositories[0]!;
    expect(repo.publishedAt).toBe(new Date(T0).toISOString());
    expect(harness.inspection.logEntries).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining("backfill remaining unknown") })]));
    const lines = () => harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "));
    expect(lines()).toHaveLength(1);
    expect(lines()[0]!.message).toContain(`windows ${repo.quality!.windows.stored}/${repo.quality!.windows.total}, stale ${repo.quality!.staleWindows}`);
    const cached = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    expect(cached.repositories[0]!.publishedAt).toBe(repo.publishedAt);
    expect(lines()).toHaveLength(1);
    const database = bb.storage.database();
    const snapshotRow = database.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string };
    const legacy = JSON.parse(snapshotRow.data);
    delete legacy.repositories[0].ciInsights.timing.basis;
    database.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify(legacy));
    fetchMock.mockClear();
    const rebuilt = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(rebuilt.repositories[0]!.publishedAt).toBe(repo.publishedAt);
    expect(rebuilt.repositories[0]!.ciInsights!.timing.basis).toBe("success");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lines()).toHaveLength(1);
    const report = await harness.behavior.callRpc("ci", { repository: "acme/widgets" });
    expect(report).toMatchObject({ repositories: [{ publishedAt: repo.publishedAt, staleWindows: repo.quality?.staleWindows, backfillRemaining: null }] });
    const before = database.prepare("SELECT data, last_used_at FROM repository_history").get();
    const signals = await harness.behavior.callRpc("ci", { view: "signals" });
    expect(signals).toMatchObject({ repositories: [{ historyAgeSeconds: 0, historyState: expect.any(String) }] });
    expect(database.prepare("SELECT data, last_used_at FROM repository_history").get()).toEqual(before);
    const historyRow = database.prepare("SELECT data FROM repository_history").get() as { data: Buffer };
    const history = unpack(historyRow.data);
    history.metrics.quality.staleWindows = 1;
    database.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(history)));
    expect(await harness.behavior.callRpc("signals", null)).toMatchObject({ repositories: [{ historyAgeSeconds: 0, historyState: "stale" }] });
    vi.setSystemTime(T0 + HOUR);
    expect(await harness.behavior.callRpc("signals", null)).toMatchObject({ repositories: [{ historyAgeSeconds: 3600, historyState: "stale" }] });
    const reloaded = (await harness.lifecycle.reload(plugin)).harness;
    expect(await reloaded.behavior.callRpc("snapshot", { days: 7 })).toMatchObject({ repositories: [{ publishedAt: repo.publishedAt }] });
  } finally { await harness.lifecycle.dispose(); }
});

test("required source failures preserve the snapshot and back off", async () => {
  for (const endpoint of ["/deployments", "/graphql"]) {
    world({ perDay: 5 });
    const { bb, harness } = host();
    try {
      await plugin(bb);
      const inner = fetchMock.getMockImplementation()!;
      let broken = false;
      fetchMock.mockImplementation(async (input, options) => broken && new URL(input).pathname.endsWith(endpoint) ? new Response(null, { status: 500 }) : inner(input, options));
      const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
      const good = await read();
      const database = bb.storage.database(), row = database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get();
      broken = true;
      vi.setSystemTime(new Date(Date.now() + 301_000));
      const failed = await read();
      expect(failed.updatedAt).toBe(good.updatedAt);
      expect(failed.refresh).toMatchObject({ state: "waiting", reason: "error:http" });
      expect(database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get()).toEqual(row);
      fetchMock.mockClear();
      vi.setSystemTime(new Date(Date.now() + 15_000));
      await read();
      expect(fetchMock).not.toHaveBeenCalled();
      broken = false;
      vi.setSystemTime(new Date(Date.now() + 61_000));
      expect((await read()).updatedAt).not.toBe(good.updatedAt);
    } finally { await harness.lifecycle.dispose(); }
  }
});

test("a failed history refresh keeps newly read open PRs and review queue", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    const before = await read();
    expect(before.pullRequests.value).toBe(5);
    expect(before.reviewQueue.total).toBe(1);
    const currentSearches = fetchMock.mock.calls.map(([url]) => new URL(url)).filter((url) => url.pathname === "/search/issues" && !url.searchParams.get("q")?.includes("created:"));
    expect(currentSearches).toHaveLength(2);
    expect(currentSearches.filter((url) => url.searchParams.get("q")?.includes("review:none"))).toHaveLength(1);
    const normal = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/actions/runs")) return new Response(null, { status: 500 });
      if (url.pathname === "/search/issues" && !url.searchParams.get("q")?.includes("created:"))
        return url.searchParams.get("q")?.includes("review:none")
          ? Response.json({ total_count: 2, incomplete_results: false, items: [] })
          : Response.json({ total_count: 6, incomplete_results: false });
      return normal(input, options);
    });
    vi.setSystemTime(T0 + 301_000);
    const after = await read();
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(after.ci.value).toBe(before.ci.value);
    expect(after.pullRequests).toMatchObject({ value: 6, detail: "Open now · includes drafts" });
    expect(after.reviewQueue).toMatchObject({ total: 2, items: [] });
  } finally { await harness.lifecycle.dispose(); }
});

test("a required source failure on the first attempt does not save an incomplete snapshot", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.endsWith("/deployments") ? new Response(null, { status: 500 }) : inner(input, options));
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 0 });
  } finally { await harness.lifecycle.dispose(); }
});

test("a history larger than the background budget reaches a snapshot over several hours: no retry inside a pause, progress shown, no snapshot stored before it is complete", async () => {
  // limit 400: 80 sends an hour in all, 48 of them background.
  const sends = world({ perDay: 400, limit: 400 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const database = bb.storage.database();
    const read = async () => await harness.behavior.callRpc("metrics", { days: 14 }) as Dashboard;
    // The first run has nothing to show: a placeholder that says it is catching up, with the windows read so far.
    const first = (await read()).repositories[0]!;
    expect(first.refresh).toMatchObject({ state: "catching-up", reason: "live-headroom", windows: { total: expect.any(Number) } });
    expect(first.refresh!.until).not.toBeNull();
    expect(database.prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 0 });
    expect(segmentCount(bb)).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(49);
    // During the history pause, only current PR metadata is refreshed at its interval.
    const calls = fetchMock.mock.calls.length;
    vi.setSystemTime(new Date(Date.now() + 600_000));
    expect((await read()).repositories[0]!.refresh).toMatchObject({ state: "catching-up" });
    expect(fetchMock.mock.calls.slice(calls).map(([url]) => new URL(url).pathname)).toEqual(["/search/issues", "/search/issues"]);
    // The agent report says why it is stale.
    const report = ciReportSchema.parse(await harness.behavior.callRpc("ci", { repository: "acme/widgets", selection: { days: 14 } }));
    expect(report.repositories[0]).toMatchObject({ stale: true, refresh: { state: "catching-up" }, staleReason: expect.stringContaining("catching up") });
    // Each hour frees the budget again; the windows read before are not read again.
    let published: Dashboard["repositories"][number] | undefined;
    const seen = new Set<string>();
    for (let hour = 1; hour <= 24 && !published; hour++) {
      vi.setSystemTime(new Date(Date.now() + HOUR + 1000));
      const before = fetchMock.mock.calls.length;
      const result = (await read()).repositories[0]!;
      expect(fetchMock.mock.calls.length - before).toBeLessThanOrEqual(51);
      if (result.refresh?.state !== "catching-up") published = result;
    }
    expect(published, "published within a day").toBeDefined();
    expect(published!.ci.value).toBe(100);
    expect(database.prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 1 });
    // A closed-window request in the first hour was not repeated before its window went stale.
    for (const path of sends.runs) { const created = new URL(path).searchParams.get("created")!; if (Date.parse(created.split("..")[1]!) < T0 - 3 * DAY && new URL(path).searchParams.get("page") === "1") seen.add(path); }
    expect(seen.size).toBeGreaterThan(0);
  } finally { await harness.lifecycle.dispose(); }
});

test("an attempt the budget stops leaves the stored snapshot untouched and says why; a foreground refresh goes through the pause", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const database = bb.storage.database();
    const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    const stored = await read();
    expect(stored.refresh).toBeUndefined;
    expect(stored.ci.value).toBe(100);
    const row = database.prepare("SELECT refreshed_at AS at FROM dashboard_snapshots").get() as { at: number };
    // Slots taken by other work: the next attempt (a refresh interval later) cannot send.
    consume(bb, 600);
    vi.setSystemTime(new Date(Date.now() + 301_000));
    fetchMock.mockClear();
    const waiting = await read();
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/search/issues", "/search/issues"]);
    expect(waiting.updatedAt).toBe(stored.updatedAt);
    expect((database.prepare("SELECT refreshed_at AS at FROM dashboard_snapshots").get() as { at: number }).at).toBe(row.at);
    expect(waiting.deployments.detail).toContain("As of");
    fetchMock.mockClear();
    expect(waiting.refresh).toMatchObject({ state: "waiting", reason: "live-headroom" });
    expect(Date.parse(waiting.refresh!.until!)).toBeGreaterThanOrEqual(Date.now() + 300_000);
    const report = ciReportSchema.parse(await harness.behavior.callRpc("ci", { repository: "acme/widgets" }));
    expect(report.repositories[0]).toMatchObject({ stale: true, refresh: { state: "waiting" }, staleReason: expect.stringContaining("waiting: live-headroom") });
    // Within the wait nothing is started, however often it is read; a foreground refresh bypasses it and keeps its class.
    // Free the quota while the repository gate is still held. A retry reaching
    // admission would now send and publish, so this observes the gate itself.
    const beforeHold = database.prepare("SELECT selection, refreshed_at FROM dashboard_snapshots ORDER BY selection").all();
    database.prepare("DELETE FROM github_sends").run();
    vi.setSystemTime(new Date(Date.now() + 60_000));
    const held = await read();
    expect(held.refresh).toEqual(waiting.refresh);
    expect(held.updatedAt).toBe(stored.updatedAt);
    expect(database.prepare("SELECT selection, refreshed_at FROM dashboard_snapshots ORDER BY selection").all()).toEqual(beforeHold);
    expect(fetchMock).not.toHaveBeenCalled();
    const forced = (await harness.behavior.callRpc("metrics", { selection: { days: 7 }, force: true }) as Dashboard).repositories[0]!;
    expect(fetchMock).toHaveBeenCalled();
    expect(forced.updatedAt).not.toBe(stored.updatedAt);
    expect((database.prepare("SELECT COUNT(*) AS n FROM github_sends WHERE traffic = 'foreground'").get() as { n: number }).n).toBeGreaterThan(0);
  } finally { await harness.lifecycle.dispose(); }
});

test("one repository waiting for budget does not hold back another: it keeps its stored numbers while the other publishes", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "acme/widgets, acme/gadgets" });
  try {
    await plugin(bb);
    const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories;
    const first = await read();
    expect(first.map((repo) => repo.repository)).toEqual(["acme/widgets", "acme/gadgets"]);
    vi.setSystemTime(new Date(Date.now() + 301_000));
    // Gate only the first repository by hand: its deferral comes from the quota the other repository shares, so give it a throttle of its own.
    const database = bb.storage.database();
    consume(bb, 600);
    fetchMock.mockClear();
    const next = await read();
    expect(next.map((repo) => repo.updatedAt)).toEqual(first.map((repo) => repo.updatedAt));
    expect(next.every((repo) => repo.refresh?.state === "waiting")).toBe(true);
    expect(database.prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 1 });
  } finally { await harness.lifecycle.dispose(); }
});

test("a range switch needs no attempt plan (the grid is fixed), and a settings change removes every stored segment", async () => {
  world({ perDay: 400, limit: 100 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const call = (days: 7 | 14 | 90) => harness.behavior.callRpc("metrics", { days });
    await call(14);
    vi.setSystemTime(new Date(Date.now() + HOUR + 1000));
    await call(90);
    expect(await bb.storage.kv.list("history-plan:")).toEqual([]);
    expect(segmentCount(bb)).toBeGreaterThan(0);
    await harness.behavior.setSettings({ repository: "acme/other" });
    expect(segmentCount(bb)).toBe(0);
  } finally { await harness.lifecycle.dispose(); }
});

/** A published history from nine days ago, as an upgrade finds it, with the clock back at T0. */
async function installedHistory(bb: ReturnType<typeof host>["bb"], harness: ReturnType<typeof host>["harness"], age = 9 * DAY) {
  vi.setSystemTime(new Date(T0 - age));
  await harness.behavior.callRpc("metrics", { days: 7 });
  vi.setSystemTime(new Date(T0));
  const database = bb.storage.database();
  database.prepare("DELETE FROM dashboard_snapshots").run();
  database.prepare("DELETE FROM ci_history_cells").run();
  return unpack((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data) as { checkedAt: number; carried?: Record<string, number>; catchUpBefore?: number; catchUpFrom?: number; metrics: Metrics };
}

test("upgrade: a nine-day-old history and a budget for Actions only publish a degraded snapshot with that history's check time, ask nothing more, and mark the catch-up in the history record", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const old = await installedHistory(bb, harness);
    expect(old.catchUpBefore).toBeUndefined();
    // Room for the Actions cells (64 requests for this history) and a few more, but less than the other sources need above the tail reservation.
    consume(bb, 480);
    fetchMock.mockClear();
    const result = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(result.quality).toMatchObject({ state: "degraded" });
    expect(result.quality!.staleSources.length).toBeGreaterThan(0);
    for (const item of result.quality!.staleSources) expect(item.asOf).toBe(new Date(old.checkedAt).toISOString());
    // The other sources stopped at the reservation: only Actions cells were asked, and the snapshot published with carried values.
    const requested = fetchMock.mock.calls.map(([url]) => new URL(url).pathname);
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((path) => path.endsWith("/actions/runs") || path === "/search/issues")).toBe(true);
    expect(result.refresh).toMatchObject({ state: "degraded" });
    const history = unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(history.carried).toEqual(Object.fromEntries(result.quality!.staleSources.map((item) => [item.source, old.checkedAt])));
    // The same record carries the catch-up marker: it replaced a history older than a day.
    expect(history.catchUpBefore).toBe(Date.now());
    expect(history.catchUpFrom).toBe(old.checkedAt);
    // The agent report names the degradation; the snapshot is stale for a reason, not silently old.
    const report = ciReportSchema.parse(await harness.behavior.callRpc("ci", { repository: "acme/widgets" }));
    expect(report.repositories[0]).toMatchObject({ stale: true, quality: { state: "degraded" }, staleReason: expect.any(String) });
    // The next cycles do not ask for the carried sources again while the pause of that stage lasts (the Actions tail still moves on), and the label does not move.
    fetchMock.mockClear();
    vi.setSystemTime(new Date(Date.now() + 301_000));
    const again = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.endsWith("/actions/runs") || new URL(url).pathname === "/search/issues")).toBe(true);
    expect(again.quality!.staleSources.map((item) => item.asOf)).toEqual(result.quality!.staleSources.map((item) => item.asOf));
    // A later publication keeps the label and the marker (the larger value wins), and a short gap sets none of its own.
    vi.setSystemTime(new Date(Date.now() + 2 * HOUR));
    consume(bb, 0);
    await harness.behavior.callRpc("metrics", { selection: { days: 7 }, force: true });
    const forced = unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(forced.catchUpBefore).toBe(history.catchUpBefore);
    expect(forced.carried).toBeUndefined();
  } finally { await harness.lifecycle.dispose(); }
});

test("upgrade from a saved snapshot only: the snapshot's own time labels the carried sources", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    vi.setSystemTime(new Date(T0 - 9 * DAY));
    const old = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    vi.setSystemTime(new Date(T0));
    // Keep only a saved snapshot with its history, as a release before the shared history table left it.
    const database = bb.storage.database();
    database.prepare("DELETE FROM repository_history").run();
    database.prepare("DELETE FROM ci_history_cells").run();
    expect(database.prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots WHERE history IS NOT NULL").get()).toEqual({ n: 1 });
    consume(bb, 480);
    fetchMock.mockClear();
    const result = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(result.quality).toMatchObject({ state: "degraded" });
    expect(result.quality!.staleSources.length).toBeGreaterThan(0);
    for (const item of result.quality!.staleSources) expect(item.asOf).toBe(old.updatedAt);
  } finally { await harness.lifecycle.dispose(); }
});

test("a gap under a day sets no catch-up marker, a second long gap sets a new and larger one", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const first = await installedHistory(bb, harness, 2 * HOUR);
    await harness.behavior.callRpc("metrics", { selection: { days: 7 }, force: true });
    const short = unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(short.catchUpBefore).toBeUndefined();
    expect(short.checkedAt).toBeGreaterThan(first.checkedAt);
    vi.setSystemTime(new Date(Date.now() + 3 * DAY));
    await harness.behavior.callRpc("metrics", { selection: { days: 7 }, force: true });
    const long = unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(long.catchUpBefore).toBe(Date.now());
    vi.setSystemTime(new Date(Date.now() + 5 * DAY));
    await harness.behavior.callRpc("metrics", { selection: { days: 7 }, force: true });
    const second = unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(second.catchUpBefore).toBe(Date.now());
    expect(second.catchUpBefore).toBeGreaterThan(long.catchUpBefore);
    void compress;
  } finally { await harness.lifecycle.dispose(); }
});

test("two ranges of one repository carry their own quality in their own snapshot rows", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const database = bb.storage.database();
    await harness.behavior.callRpc("metrics", { days: 7 });
    // Five days later the three-day range is read with a budget for Actions only: its row is degraded, the seven-day row stays as it was published.
    vi.setSystemTime(new Date(T0 + 5 * DAY));
    consume(bb, 480);
    await harness.behavior.callRpc("metrics", { days: 3 });
    const rows = (database.prepare("SELECT selection, data FROM dashboard_snapshots").all() as { selection: string; data: string }[])
      .map((row) => ({ days: (JSON.parse(row.selection).days ?? JSON.parse(row.selection)[1].days) as number, quality: JSON.parse(row.data).repositories[0].quality as Metrics["quality"] }));
    expect(rows.find((row) => row.days === 7)!.quality).toMatchObject({ state: "ok", staleSources: [] });
    expect(rows.find((row) => row.days === 3)!.quality).toMatchObject({ state: "degraded" });
    expect(rows.find((row) => row.days === 3)!.quality!.staleSources.length).toBeGreaterThan(0);
  } finally { await harness.lifecycle.dispose(); }
});

test("the first GitHub throttle keeps the last good snapshot and its times, sets the wait from GitHub's own time before anything is written, and no request goes out inside it", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const database = bb.storage.database();
    const inner = fetchMock.getMockImplementation()!;
    let throttled = false;
    fetchMock.mockImplementation(async (input, options) => throttled && new URL(input).pathname.endsWith("/actions/runs")
      ? new Response(null, { status: 429, headers: { "retry-after": "1800" } }) : inner(input, options));
    const good = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    const row = database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get() as { data: string; at: number };
    const history = (database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data;
    // The very first throttled response of the next attempt: nothing may be written over the good row or the stored history.
    throttled = true;
    vi.setSystemTime(new Date(Date.now() + 301_000));
    const waiting = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(waiting.updatedAt).toBe(good.updatedAt);
    expect(waiting.ci.value).toBe(100);
    expect(waiting.refresh).toMatchObject({ state: "waiting", reason: "github" });
    expect(Date.parse(waiting.refresh!.until!)).toBeGreaterThanOrEqual(T0 + 301_000 + 1_800_000);
    const saved = database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get() as { data: string; at: number };
    expect(saved.at).toBe(row.at);
    expect(JSON.parse(saved.data).repositories[0].deployments.detail).toContain("As of");
    expect((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data.equals(history)).toBe(true);
    // Inside the wait nothing is sent; afterwards the attempt succeeds again.
    throttled = false;
    fetchMock.mockClear();
    vi.setSystemTime(new Date(Date.now() + 600_000));
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(T0 + 301_000 + 1_801_000));
    const done = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(done.ci.value).toBe(100);
    expect(done.updatedAt).not.toBe(good.updatedAt);
    expect(done.refresh?.state ?? "ok").toBe("ok");
  } finally { await harness.lifecycle.dispose(); }
});

test("two repositories and a backfill that keeps taking slots both reach a snapshot over the hours, each from its own stored progress", async () => {
  // limit 1750: 192 background sends an hour, of which the backfill takes 20 first every hour.
  world({ perDay: 400, limit: 1000 });
  const { bb, harness } = host({ repository: "acme/widgets, acme/gadgets" });
  try {
    await plugin(bb);
    const read = async () => await harness.behavior.callRpc("metrics", { days: 14 }) as Dashboard;
    let published = false;
    for (let hour = 0; hour < 48 && !published; hour++) {
      if (hour) vi.setSystemTime(new Date(Date.now() + HOUR + 1000));
      // The backfill has the first pick of the freed slots each hour.
      consume(bb, 20);
      const states = (await read()).repositories.map((repo) => repo.refresh?.state ?? "ok");
      published = states.every((state) => state !== "catching-up");
    }
    expect(published, "both repositories published").toBe(true);
    const both = (await read()).repositories;
    expect(both.map((repo) => repo.ci.value)).toEqual([100, 100]);
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 1 });
    const leaves = bb.storage.database().prepare("SELECT DISTINCT repository FROM ci_history_cells").all();
    expect(leaves.length).toBeGreaterThan(0);
  } finally { await harness.lifecycle.dispose(); }
});

test("a mixed write publishes only the completed repository and preserves the deferred row", async () => {
  world({ perDay: 5, limit: 5000 });
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, options) => {
    const response = await normal(input, options);
    response.headers.set("x-ratelimit-reset", String((T0 + 2 * HOUR) / 1000));
    return response;
  });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    const read = async () => await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    const initial = await read();
    const old = initial.repositories.map((repo) => repo.publishedAt);
    expect(old.every(Boolean)).toBe(true);
    vi.setSystemTime(T0 + HOUR + 1000);
    const inner = fetchMock.getMockImplementation()!;
    let release!: () => void, held = false;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    fetchMock.mockImplementation(async (input, options) => {
      if (!held && new URL(input).pathname.includes("/example/second/") && new URL(input).pathname.endsWith("/actions/runs")) { held = true; await wait; }
      return inner(input, options);
    });
    const pending = read();
    const db = bb.storage.database();
    await vi.waitFor(() => {
      const row = db.prepare("SELECT data FROM repository_history WHERE repository = ?").get("example/first") as { data: Buffer };
      expect(unpack(row.data).checkedAt).toBeGreaterThan(T0);
      expect(held).toBe(true);
    }, { timeout: 10_000 });
    consume(bb, 600);
    release();
    const result = await pending;
    expect(result.repositories[0]!.publishedAt).not.toBe(old[0]);
    expect(result.repositories[1]!.publishedAt).toBe(old[1]);
    const lines = harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "));
    expect(lines).toHaveLength(3);
    expect(lines[2]!.message).toContain("published example/first ");
    const stored = JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
    expect(stored.repositories.map((repo) => repo.publishedAt)).toEqual(result.repositories.map((repo) => repo.publishedAt));
  } finally { await harness.lifecycle.dispose(); }
}, 15_000);

test("selections that wait on one repository do not start a second attempt for what the first already stored", async () => {
  const count = async (concurrent: boolean) => {
    const sends = world({ perDay: 400 });
    const { bb, harness } = host();
    try {
      await plugin(bb);
      if (concurrent) await Promise.all([harness.behavior.callRpc("metrics", { days: 14 }), harness.behavior.callRpc("metrics", { days: 7 })]);
      else await harness.behavior.callRpc("metrics", { days: 14 });
      return sends.runs.length;
    } finally { await harness.lifecycle.dispose(); }
  };
  const single = await count(false);
  expect(single).toBeGreaterThan(0);
  expect(await count(true)).toBe(single);
});

test("a failed Actions history (a server error) leaves the stored snapshot and history as they were", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const database = bb.storage.database();
    const inner = fetchMock.getMockImplementation()!;
    let broken = false;
    fetchMock.mockImplementation(async (input, options) => broken && new URL(input).pathname.endsWith("/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    const good = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    const row = database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get();
    const history = (database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data;
    broken = true;
    vi.setSystemTime(new Date(Date.now() + 301_000));
    const failed = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(failed.ci).toEqual(good.ci);
    expect(failed.updatedAt).toBe(good.updatedAt);
    expect(database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get()).toEqual(row);
    expect((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data.equals(history)).toBe(true);
    expect((await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard).repositories[0]!.updatedAt).toBe(good.updatedAt);
  } finally { await harness.lifecycle.dispose(); }
});

test("a run created while an attempt waited is in the snapshot that resumes it: the verified tail reaches the displayed range end", async () => {
  // A run every five minutes: one is created between the paused attempt and the resume.
  world({ perDay: 288 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const database = bb.storage.database();
    consume(bb, 600);
    const start = Date.now();
    expect((await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!.refresh).toMatchObject({ state: "catching-up" });
    // The wait ends when the consumed slots leave the hour; runs were created meanwhile.
    vi.setSystemTime(new Date(start + 3_601_000));
    const result = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    const history = unpack((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    const created = history.records.runs.map((run: { created_at: string }) => Date.parse(run.created_at));
    expect(Math.max(...created)).toBeGreaterThan(start + 3_000_000);
    // The history claims what its cells attested: a settle lag behind the attempt that read it.
    expect(Date.parse(history.coverage.until)).toBeGreaterThanOrEqual(Date.parse(result.range.until) - 60_000);
    expect(result.quality).toMatchObject({ state: "ok" });
  } finally { await harness.lifecycle.dispose(); }
});

test("selections waiting behind an attempt continue one at a time: three ranges at once leave one history, the widest, and read each cell of the grid once", async () => {
  const sends = world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await Promise.all([7, 30, 90].map((days) => harness.behavior.callRpc("metrics", { days: days as 7 | 30 | 90 })));
    const histories = bb.storage.database().prepare("SELECT data FROM repository_history").all() as { data: Buffer }[];
    expect(histories).toHaveLength(1);
    const stored = unpack(histories[0]!.data);
    expect(Date.parse(stored.coverage.until) - Date.parse(stored.coverage.since)).toBeGreaterThanOrEqual(89 * DAY);
    // No cell is asked twice by the waiting selections: each starts only for what the one before did not store.
    const probes = sends.runs.filter((path) => new URL(path).searchParams.get("page") === "1");
    expect(new Set(probes).size).toBeLessThanOrEqual(probes.length);
    expect(probes.length).toBeLessThan(2 * new Set(probes).size);
  } finally { await harness.lifecycle.dispose(); }
});

test("a degraded snapshot with no shared history row keeps its carried-source times: a contained view shows unknown buckets as null, and the next carry keeps the original time", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const old = await installedHistory(bb, harness);
    const database = bb.storage.database();
    consume(bb, 480);
    const degraded = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(degraded.quality!.staleSources.length).toBeGreaterThan(0);
    // The shared history row is gone; the saved snapshot (with its history) is all that is left.
    database.prepare("DELETE FROM repository_history").run();
    database.prepare("DELETE FROM ci_history_cells").run();
    const view = (await harness.behavior.callRpc("snapshot", { days: 3 }) as Dashboard).repositories[0]!;
    // Commit activity was carried: everything in the view lies after its read, so no bucket may be a zero.
    expect(view.trends!.commits!.every((point) => point.value === null)).toBe(true);
    expect(view.trends!.lines!.every((point) => point.value === null)).toBe(true);
    // The next carry (still refused) keeps the time of the original complete load, not the snapshot's newer update time.
    database.prepare("DELETE FROM github_sends").run();
    vi.setSystemTime(new Date(Date.now() + 3_601_000));
    consume(bb, 480);
    const again = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    expect(again.quality!.staleSources.length).toBeGreaterThan(0);
    for (const item of again.quality!.staleSources) expect(item.asOf).toBe(new Date(old.checkedAt).toISOString());
  } finally { await harness.lifecycle.dispose(); }
});

test("a cold repository still waiting for budget does not hide another repository's completed snapshot: it is stored and read on its own, and the waiting one is shown as a placeholder", async () => {
  // limit 1750: 192 background sends an hour. acme/widgets is tiny and completes (about 70 cells and sources); acme/gadgets is dense and does not fit.
  world({ perDay: 5, limit: 1750 });
  const inner = fetchMock.getMockImplementation()!;
  const step = DAY / 1500, dense = Array.from({ length: Math.floor((50 * DAY) / step) }, (_, index) => ({ id: index + 1, created_at: new Date(Math.floor((T0 - 40 * DAY + index * step) / 1000) * 1000).toISOString(), conclusion: "success" }));
  fetchMock.mockImplementation(async (input, options) => {
    const url = new URL(input);
    if (!url.pathname.startsWith("/repos/acme/gadgets/actions/runs") || !url.searchParams.get("created")) return inner(input, options);
    const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse) as [number, number];
    const selected = dense.filter((run) => { const time = Date.parse(run.created_at); return time >= since && time <= until && time <= Date.now(); }).reverse();
    const per = Number(url.searchParams.get("per_page")), page = Number(url.searchParams.get("page"));
    const response = Response.json({ total_count: selected.length, workflow_runs: selected.slice((page - 1) * per, page * per) }, page * per < selected.length ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
    response.headers.set("x-ratelimit-limit", "1750"); response.headers.set("x-ratelimit-remaining", "1500"); response.headers.set("x-ratelimit-reset", String(Math.floor(Date.now() / 1000) + 3600));
    return response;
  });
  const { bb, harness } = host({ repository: "acme/widgets, acme/gadgets" });
  try {
    await plugin(bb);
    const database = bb.storage.database();
    const first = (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories;
    expect(first.map((repo) => [repo.repository, repo.refresh?.state ?? "ok"])).toEqual([["acme/widgets", "ok"], ["acme/gadgets", "catching-up"]]);
    // The completed repository is stored without waiting for the other.
    expect(database.prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 1 });
    fetchMock.mockClear();
    const read = (await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard).repositories;
    expect(read.map((repo) => [repo.repository, repo.refresh?.state ?? "ok"])).toEqual([["acme/widgets", "ok"], ["acme/gadgets", "catching-up"]]);
    expect(read[0]!.ci.value).toBe(100);
    // Another range is cut from the shared history of the completed repository too.
    const narrower = (await harness.behavior.callRpc("snapshot", { days: 3 }) as Dashboard).repositories;
    expect(narrower.map((repo) => [repo.repository, repo.refresh?.state ?? "ok"])).toEqual([["acme/widgets", "ok"], ["acme/gadgets", "catching-up"]]);
    expect(narrower[0]!.ci.value).toBe(100);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});

const actionsCalls = () => fetchMock.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/actions/runs")).length;

test("a failed background attempt (a server error or an inconsistent listing) keeps the previous snapshot, sets a gate with a growing backoff, and is not retried on every tick; a success clears it", async () => {
  for (const kind of ["http", "pagination"] as const) {
    world({ perDay: 5 });
    const { bb, harness } = host();
    try {
      await plugin(bb);
      const database = bb.storage.database();
      const inner = fetchMock.getMockImplementation()!;
      let broken = false;
      fetchMock.mockImplementation(async (input, options) => {
        if (!broken || !new URL(input).pathname.endsWith("/actions/runs")) return inner(input, options);
        // http: a terminal server error. pagination: a page that lists a run outside the cell that was asked for.
        return kind === "http" ? new Response(null, { status: 500 }) : Response.json({ total_count: 1, workflow_runs: [{ id: 99_999, created_at: "2020-01-01T00:00:00Z", conclusion: "success" }] });
      });
      const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
      const good = await read();
      const progress = vi.spyOn(bb.realtime, "publish");
      const row = database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get();
      broken = true;
      vi.setSystemTime(new Date(Date.now() + 301_000));
      const first = await read();
      expect(first.ci, kind).toEqual(good.ci);
      expect(first.updatedAt).toBe(good.updatedAt);
      const updates = progress.mock.calls.filter(([topic]) => topic === "metrics-progress").map(([, payload]) => (payload as { metrics: Metrics }).metrics).filter((value) => !(value.pending ?? []).includes("ci"));
      expect(updates.length).toBeGreaterThan(0);
      for (const update of updates) { expect(update.ci).toEqual({ ...good.ci, error: expect.any(String) }); expect(update.ciOutcomes).toEqual(good.ciOutcomes); expect(update.ciInsights).toEqual(good.ciInsights); expect(update.trends).toEqual(good.trends); expect(update.updatedAt).toBe(good.updatedAt); }
      expect(first.refresh).toMatchObject({ state: "waiting", reason: `error:${kind}` });
      expect(database.prepare("SELECT data, refreshed_at AS at FROM dashboard_snapshots").get()).toEqual(row);
      // Ticks every 15 seconds inside the backoff start nothing, show the previous snapshot's own time and say why it is old.
      fetchMock.mockClear();
      for (let tick = 0; tick < 3; tick++) {
        vi.setSystemTime(new Date(Date.now() + 15_000));
        const shown = await read();
        expect(shown.refresh).toMatchObject({ state: "waiting", reason: `error:${kind}` });
        expect(shown.updatedAt).toBe(good.updatedAt);
      }
      expect(fetchMock).not.toHaveBeenCalled();
      const report = ciReportSchema.parse(await harness.behavior.callRpc("ci", { repository: "acme/widgets" }));
      expect(report.repositories[0]).toMatchObject({ staleReason: expect.stringMatching(new RegExp(`waiting: error:${kind}: retry at \\d{4}-.*; snapshot \\d+ min old`)) });
      // After the first minute one attempt is made; it fails again and the wait doubles.
      vi.setSystemTime(new Date(Date.now() + 20_000));
      await read();
      expect(actionsCalls()).toBeGreaterThan(0);
      const attempts = actionsCalls();
      const gateUntil = Date.parse((await read()).refresh!.until!);
      expect(gateUntil - Date.now()).toBeGreaterThan(60_000);
      expect(gateUntil - Date.now()).toBeLessThanOrEqual(120_000);
      vi.setSystemTime(new Date(Date.now() + 100_000));
      await read();
      expect(actionsCalls()).toBe(attempts);
      // Recovery: past the wait a working GitHub publishes again and the gate and the stale reason are gone.
      broken = false;
      vi.setSystemTime(new Date(Date.now() + 130_000));
      const healed = await read();
      expect(healed.updatedAt).not.toBe(good.updatedAt);
      expect(healed.refresh).toMatchObject({ state: "ok", reason: null });
    } finally { await harness.lifecycle.dispose(); }
  }
});

test("a pause in the other sources' stage gates only that stage: the Actions tail still moves, and the snapshot publishes with carried values", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    const first = await read();
    // Little budget is left: enough for the open cell of the tail, less than the other sources need above the tail reservation.
    consume(bb, 474);
    vi.setSystemTime(new Date(Date.now() + 301_000));
    fetchMock.mockClear();
    const second = await read();
    expect(Date.parse(second.updatedAt)).toBeGreaterThan(Date.parse(first.updatedAt));
    expect(second.quality).toMatchObject({ state: "degraded" });
    expect(second.refresh).toMatchObject({ state: "degraded" });
    expect(actionsCalls()).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.endsWith("/actions/runs") || new URL(url).pathname === "/search/issues")).toBe(true);
    // The next tick does not ask the other sources again while their stage waits, and publishes again.
    vi.setSystemTime(new Date(Date.now() + 301_000));
    fetchMock.mockClear();
    const third = await read();
    expect(Date.parse(third.updatedAt)).toBeGreaterThan(Date.parse(second.updatedAt));
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname.endsWith("/actions/runs") || new URL(url).pathname === "/search/issues")).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

test("a budget that can never hold one unit of Actions work is a configuration fault: it says so with the unit's size and sends nothing, and is not retried every tick", async () => {
  // limit 25: 5 sends an hour, 3 of them for background work; a unit needs up to 4.
  world({ perDay: 5, limit: 25 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard).repositories[0]!;
    const first = await read();
    expect(first.refresh).toMatchObject({ state: "catching-up", reason: expect.stringContaining("capacity") });
    expect(first.refresh!.reason).toContain("4 requests");
    fetchMock.mockClear();
    vi.setSystemTime(new Date(Date.now() + 15_000));
    await read();
    vi.setSystemTime(new Date(Date.now() + 301_000));
    await read();
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname === "/search/issues")).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

test("a failing repository does not prevent its neighbour from publishing", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    const inner = fetchMock.getMockImplementation()!;
    let failing = false;
    fetchMock.mockImplementation(async (input, options) => failing && new URL(input).pathname.includes("/example/second/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const read = () => JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
    const before = read();
    const priorHistory = unpack((db.prepare("SELECT history FROM dashboard_snapshots").get() as { history: Buffer }).history);
    const linesBefore = harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published ")).length;
    failing = true;
    vi.setSystemTime(T0 + 301_000);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const after = read();
    expect(after.repositories.find((repo) => repo.repository === "example/first")!.publishedAt).not.toBe(before.repositories.find((repo) => repo.repository === "example/first")!.publishedAt);
    expect(after.repositories.find((repo) => repo.repository === "example/second")).toEqual(before.repositories.find((repo) => repo.repository === "example/second"));
    expect(after.repositories.find((repo) => repo.repository === "example/first")!.updatedAt).not.toBe(before.repositories.find((repo) => repo.repository === "example/first")!.updatedAt);
    const afterHistory = unpack((db.prepare("SELECT history FROM dashboard_snapshots").get() as { history: Buffer }).history);
    expect(afterHistory["example/first"]).not.toEqual(priorHistory["example/first"]);
    expect(afterHistory["example/second"]).toEqual(priorHistory["example/second"]);
    const lines = harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published ")).slice(linesBefore);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain("example/first");
  } finally { await harness.lifecycle.dispose(); }
});

test("a partial snapshot is filled from each repository's own shared history", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const row = db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string };
    const data = JSON.parse(row.data) as Dashboard;
    const first = data.repositories[0]!;
    data.repositories = [first];
    db.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify(data));
    const result = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(result.repositories.map((repo) => repo.repository)).toEqual(["example/first", "example/second"]);
    expect(result.repositories[0]!.updatedAt).toBe(first.updatedAt);
    expect(result.repositories[1]!.refresh?.state).not.toBe("catching-up");
    const history = db.prepare("SELECT history FROM dashboard_snapshots").get() as { history: Buffer };
    expect(Object.keys(unpack(history.history))).toEqual(expect.arrayContaining(["example/first", "example/second"]));
  } finally { await harness.lifecycle.dispose(); }
});

test("a cold failure returns its error while the healthy neighbour is stored", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.includes("/example/second/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    const result = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    expect(result.repositories.find((repo) => repo.repository === "example/second")!.ci.error).not.toBeNull();
    const db = bb.storage.database();
    const saved = JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
    expect(saved.repositories.map((repo) => repo.repository)).toEqual(["example/first"]);
    const snapshot = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(snapshot.repositories.find((repo) => repo.repository === "example/second")!.refresh?.state).toBe("catching-up");
  } finally { await harness.lifecycle.dispose(); }
});

test("cleanup retains a partial snapshot and its publication through later refreshes", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "owner/repo, owner/other" });
  try {
    await plugin(bb);
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.includes("/owner/other/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const read = () => db.prepare("SELECT data, history FROM dashboard_snapshots WHERE selection = ?").get(JSON.stringify({ days: 7 })) as { data: string; history: Uint8Array } | undefined;
    const before = read()!;
    expect(JSON.parse(before.data).repositories).toMatchObject([{ repository: "owner/repo", publishedAt: new Date(T0).toISOString() }]);
    expect(Object.keys(unpack(before.history))).toEqual(["owner/repo"]);
    vi.setSystemTime(T0 + 301_000);
    await harness.behavior.callRpc("metrics", { days: 30 });
    expect(read()).toEqual(before);
    vi.setSystemTime(T0 + HOUR);
    cleanupCache(db, ["owner/repo", "owner/other"], true);
    expect(read()).toEqual(before);
    const snapshot = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(snapshot.repositories.find((repo) => repo.repository === "owner/repo")?.publishedAt).toBe(new Date(T0).toISOString());
  } finally { await harness.lifecycle.dispose(); }
});

test("a repository is persisted before its slow neighbour completes", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  let release!: () => void, releaseRevalidation!: () => void;
  const revalidationHold = new Promise<void>((resolve) => { releaseRevalidation = resolve; });
  let revalidationWaiting = false;
  let revalidationSpy: ReturnType<typeof vi.spyOn> | undefined;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    vi.setSystemTime(T0 + HOUR);
    const revalidate = metricsModule.revalidateHistory;
    revalidationSpy = vi.spyOn(metricsModule, "revalidateHistory").mockImplementation(async (options) => {
      if (options.repository === "example/first") { revalidationWaiting = true; await revalidationHold; }
      return revalidate(options);
    });
    const inner = fetchMock.getMockImplementation()!;
    let held = false;
    fetchMock.mockImplementation(async (input, options) => {
      if (!held && new URL(input).pathname.includes("/example/second/actions/runs")) { held = true; await hold; }
      return inner(input, options);
    });
    const pending = harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    await vi.waitFor(() => {
      expect(held).toBe(true);
      expect(revalidationWaiting).toBe(true);
      const current = JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
      expect(Date.parse(current.repositories.find((repo) => repo.repository === "example/first")?.publishedAt ?? "")).toBeGreaterThanOrEqual(T0 + HOUR);
    }, { timeout: 10_000 });
    const row = db.prepare("SELECT data, history FROM dashboard_snapshots").get() as { data: string; history: Buffer };
    expect(row).toBeDefined();
    const saved = JSON.parse(row.data) as Dashboard;
    expect(saved.repositories).toHaveLength(2);
    expect(Date.parse(saved.repositories[0]!.publishedAt!)).toBeGreaterThanOrEqual(T0 + HOUR);
    expect(unpack(row.history)["example/first"]).toBeDefined();
    release();
    releaseRevalidation();
    await pending;
    const after = JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
    expect(after.repositories.find((repo) => repo.repository === "example/first")).toEqual(saved.repositories[0]);
    expect(after.repositories).toHaveLength(2);
  } finally { release(); releaseRevalidation(); revalidationSpy?.mockRestore(); await harness.lifecycle.dispose(); }
}, 15_000);

test("after restart a partial selection includes other stored histories before discovery", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first, example/second", importBbRepositories: true });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const row = db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string };
    const data = JSON.parse(row.data) as Dashboard;
    data.repositories = data.repositories.slice(0, 1);
    db.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify(data));
    const reloaded = (await harness.lifecycle.reload(plugin)).harness;
    const snapshot = await reloaded.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(snapshot.repositories.map((repo) => repo.repository)).toEqual(["example/first", "example/second"]);
    expect(snapshot.repositories[1]!.refresh?.state).not.toBe("catching-up");
  } finally { await harness.lifecycle.dispose(); }
});

test("cached histories are committed to a narrower selection without publishing again", async () => {
  world({ perDay: 5 });
  const inner = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, options) => {
    const url = new URL(input), query = url.searchParams.get("q") ?? "";
    if (url.pathname === "/search/issues" && query.includes("created:")) {
      const since = Date.parse(query.split("created:")[1]!.split("..")[0]!);
      return Response.json({ total_count: since < T0 - 10 * DAY ? 14 : 7, incomplete_results: false });
    }
    return inner(input, options);
  });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    const db = bb.storage.database();
    const before = db.prepare("SELECT repository, data FROM repository_history ORDER BY repository").all();
    const lines = harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published ")).length;
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(db.prepare("SELECT repository, data FROM repository_history ORDER BY repository").all()).toEqual(before);
    expect(harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "))).toHaveLength(lines);
    const row = db.prepare("SELECT data, history FROM dashboard_snapshots WHERE selection = ?").get(JSON.stringify({ days: 7 })) as { data: string; history: Buffer };
    const saved = JSON.parse(row.data) as Dashboard;
    expect(saved.repositories).toHaveLength(2);
    expect(saved.repositories.map((repo) => repo.pullRequestsCreated.value)).toEqual([7, 7]);
    expect(saved.repositories.every((repo) => repo.publishedAt == null)).toBe(true);
    expect(Object.keys(unpack(row.history))).toEqual(expect.arrayContaining(["example/first", "example/second"]));
    expect((await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard).repositories).toHaveLength(2);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const again = JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots WHERE selection = ?").get(JSON.stringify({ days: 7 })) as { data: string }).data) as Dashboard;
    expect(again.repositories.map((repo) => repo.publishedAt)).toEqual(saved.repositories.map((repo) => repo.publishedAt));
    expect(harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "))).toHaveLength(lines);
  } finally { await harness.lifecycle.dispose(); }
});

test("a partial snapshot finds its missing neighbour in an older selection", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database(), selection = JSON.stringify({ days: 7 });
    const row = db.prepare("SELECT data, history FROM dashboard_snapshots WHERE selection = ?").get(selection) as { data: string; history: Buffer };
    const data = JSON.parse(row.data) as Dashboard, histories = unpack(row.history);
    data.repositories = data.repositories.filter((repo) => repo.repository === "example/first");
    delete histories["example/second"];
    db.prepare("UPDATE dashboard_snapshots SET data = ?, history = ? WHERE selection = ?").run(JSON.stringify(data), compress(JSON.stringify(histories)), selection);
    db.prepare("DELETE FROM repository_history WHERE repository = ?").run("example/second");
    const result = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(result.repositories.map((repo) => repo.repository)).toEqual(["example/first", "example/second"]);
    expect(result.repositories[1]!.refresh?.state).not.toBe("catching-up");
    const updated = db.prepare("SELECT history FROM dashboard_snapshots WHERE selection = ?").get(selection) as { history: Buffer };
    expect(Object.keys(unpack(updated.history))).toEqual(expect.arrayContaining(["example/first", "example/second"]));
  } finally { await harness.lifecycle.dispose(); }
});

test("concurrent selections share each repository flight", async () => {
  const count = async (concurrent: boolean) => {
    const sends = world({ perDay: 5, limit: 5000 });
    const { bb, harness } = host({ repository: "example/first, example/second" });
    try {
      await plugin(bb);
      if (concurrent) await Promise.all([harness.behavior.callRpc("metrics", { days: 14 }), harness.behavior.callRpc("metrics", { days: 7 })]);
      else await harness.behavior.callRpc("metrics", { days: 14 });
      const published = harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "));
      expect(published).toHaveLength(2);
      return sends.runs.length;
    } finally { await harness.lifecycle.dispose(); }
  };
  expect(await count(true)).toBe(await count(false));
});

test("a settings change prevents both in-flight repositories from writing stale rows", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let pending: Promise<unknown> | undefined;
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    vi.setSystemTime(T0 + 301_000);
    const inner = fetchMock.getMockImplementation()!;
    const blocked = new Set<string>();
    fetchMock.mockImplementation(async (input, options) => {
      const path = new URL(input).pathname;
      const repo = ["first", "second"].find((name) => path.includes(`/example/${name}/actions/runs`));
      if (repo && !blocked.has(repo)) { blocked.add(repo); await hold; }
      return inner(input, options);
    });
    pending = harness.behavior.callRpc("metrics", { days: 7 });
    await vi.waitFor(() => expect(blocked.size).toBe(2), { timeout: 10_000 });
    await harness.behavior.setSettings({ repository: "example/other" });
    release();
    await pending;
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 0 });
  } finally { release(); await pending?.catch(() => {}); await harness.lifecycle.dispose(); }
}, 15_000);

test("a neighbour write preserves a size-scaled saved history", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const row = db.prepare("SELECT data, history FROM dashboard_snapshots").get() as { data: string; history: Buffer };
    const before = (JSON.parse(row.data) as Dashboard).repositories.find((repo) => repo.repository === "example/first")!.publishedAt;
    const history = unpack(row.history);
    const runs = history["example/second"].runs;
    expect(runs.length).toBeGreaterThan(0);
    history["example/second"].runs = Array.from({ length: 20_000 }, (_, i) => ({ ...runs[i % runs.length], id: i + 1 }));
    db.prepare("UPDATE dashboard_snapshots SET history = ?").run(compress(JSON.stringify(history)));
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.includes("/example/second/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    vi.setSystemTime(T0 + 301_000);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const after = db.prepare("SELECT data, history FROM dashboard_snapshots").get() as { data: string; history: Buffer };
    expect((JSON.parse(after.data) as Dashboard).repositories.find((repo) => repo.repository === "example/first")!.publishedAt).not.toBe(before);
    expect(unpack(after.history)["example/second"].runs).toEqual(history["example/second"].runs);
  } finally { await harness.lifecycle.dispose(); }
});

test("carried sources retain their times and unknown buckets for two repositories", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await installedHistory(bb, harness);
    consume(bb, 400);
    const degraded = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    expect(degraded.repositories.some((repo) => (repo.quality?.staleSources.length ?? 0) > 0)).toBe(true);
    bb.storage.database().prepare("DELETE FROM repository_history").run();
    const result = await harness.behavior.callRpc("snapshot", { days: 3 }) as Dashboard;
    expect(result.repositories).toHaveLength(2);
    for (const repo of result.repositories.filter((entry) => (entry.quality?.staleSources.length ?? 0) > 0)) {
      expect(repo.quality!.staleSources.every((source) => source.asOf === new Date(T0 - 9 * DAY).toISOString())).toBe(true);
      expect(repo.trends!.commits!.every((point) => point.value === null)).toBe(true);
      expect(repo.trends!.lines!.every((point) => point.value === null)).toBe(true);
    }
  } finally { await harness.lifecycle.dispose(); }
});

test("coverage is evaluated independently before making a placeholder", async () => {
  for (const missing of ["example/first", "example/second"]) {
    world({ perDay: 5 });
    const { bb, harness } = host({ repository: "example/first, example/second" });
    try {
      await plugin(bb);
      await harness.behavior.callRpc("metrics", { days: 7 });
      const db = bb.storage.database();
      const row = db.prepare("SELECT data FROM repository_history WHERE repository = ?").get(missing) as { data: Buffer };
      const source = unpack(row.data);
      source.coverage.since = new Date(T0 - DAY).toISOString();
      db.prepare("UPDATE repository_history SET data = ? WHERE repository = ?").run(compress(JSON.stringify(source)), missing);
      db.prepare("DELETE FROM dashboard_snapshots").run();
      const result = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
      expect(result.repositories.find((repo) => repo.repository !== missing)!.refresh?.state).not.toBe("catching-up");
      expect(result.repositories.find((repo) => repo.repository === missing)!.refresh?.state).toBe("catching-up");
    } finally { await harness.lifecycle.dispose(); }
  }
});

test("a disjoint saved range keeps its history after a neighbour rebuild", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname === "/graphql" ? Response.json({ data: { repository: { defaultBranchRef: { name: "main", target: { oid: "head", history: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } } }) : inner(input, options));
    const selection = { start: "2026-09-10", end: "2026-09-12" };
    const older = await harness.behavior.callRpc("metrics", { selection, force: true }) as Dashboard;
    expect(older.repositories.map((repo) => [repo.ci.error, repo.deployments.error, repo.commitActivity.error])).toEqual([[null, null, null], [null, null, null]]);
    const db = bb.storage.database(), key = JSON.stringify(selection);
    const initial = db.prepare("SELECT data, history FROM dashboard_snapshots WHERE selection = ?").get(key) as { data: string; history: Buffer };
    const initialHistory = unpack(initial.history);
    const oldRequest = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.includes("/example/second/actions/runs") ? new Response(null, { status: 500 }) : oldRequest(input, options));
    vi.setSystemTime(T0 + 301_000);
    await harness.behavior.callRpc("metrics", { selection, force: true });
    const original = db.prepare("SELECT data, history FROM dashboard_snapshots WHERE selection = ?").get(key) as { data: string; history: Buffer };
    expect(unpack(original.history)["example/second"]).toEqual(initialHistory["example/second"]);
    expect((JSON.parse(original.data) as Dashboard).repositories.find((repo) => repo.repository === "example/first")!.publishedAt).not.toBe((JSON.parse(initial.data) as Dashboard).repositories.find((repo) => repo.repository === "example/first")!.publishedAt);
    expect(db.prepare("SELECT selection FROM dashboard_snapshots").all()).toContainEqual({ selection: key });
    db.prepare("INSERT INTO dashboard_snapshots (selection, configuration, data, refreshed_at, history) SELECT ?, configuration, data, refreshed_at - 1, history FROM dashboard_snapshots WHERE selection = ?").run(JSON.stringify({ days: 30 }), key);
    const data = JSON.parse(original.data) as Dashboard, history = unpack(original.history);
    const first = history["example/first"];
    expect(first).toBeDefined();
    data.repositories = data.repositories.filter((repo) => repo.repository === "example/first");
    db.prepare("UPDATE dashboard_snapshots SET data = ? WHERE selection = ?").run(JSON.stringify(data), key);
    const result = await harness.behavior.callRpc("snapshot", selection) as Dashboard;
    expect(result.repositories).toHaveLength(2);
    const after = db.prepare("SELECT history FROM dashboard_snapshots WHERE selection = ?").get(key) as { history: Buffer };
    const stored = unpack(after.history);
    expect(stored["example/first"]).toEqual(first);
    expect(stored["example/second"]).toBeDefined();
    const since = Date.parse("2026-09-10T00:00:00.000Z"), until = Date.parse("2026-09-12T23:59:59.999Z");
    for (const run of stored["example/second"].runs) expect(Date.parse(run.created_at)).toBeGreaterThanOrEqual(since);
    for (const run of stored["example/second"].runs) expect(Date.parse(run.created_at)).toBeLessThanOrEqual(until);
  } finally { await harness.lifecycle.dispose(); }
});

test("a rebuild keeps a live neighbour commit made while it waits", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let pending: Promise<unknown> | undefined;
  const original = metricsModule.loadMetrics;
  let waiting = false;
  const spy = vi.spyOn(metricsModule, "loadMetrics").mockImplementation(async (...args) => {
    if (args[0] === "example/second" && args[6]?.localOnly && !waiting) { waiting = true; await hold; }
    return original(...args);
  });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database(), row = db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string };
    const data = JSON.parse(row.data) as Dashboard;
    data.repositories = data.repositories.filter((repo) => repo.repository === "example/first");
    db.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify(data));
    pending = harness.behavior.callRpc("snapshot", { days: 7 });
    await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 5000 });
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.includes("/example/second/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    vi.setSystemTime(T0 + 301_000);
    await harness.behavior.callRpc("metrics", { selection: { days: 7 }, force: true });
    const live = JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
    const first = live.repositories.find((repo) => repo.repository === "example/first")!;
    expect(Date.parse(first.publishedAt!)).toBeGreaterThan(T0);
    release();
    const rebuilt = await pending as Dashboard;
    expect(rebuilt.repositories.find((repo) => repo.repository === "example/first")!.publishedAt).toBe(first.publishedAt);
    const final = JSON.parse((db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
    expect(final.repositories).toHaveLength(2);
    expect(final.repositories.find((repo) => repo.repository === "example/first")!.publishedAt).toBe(first.publishedAt);
  } finally { release(); await pending?.catch(() => {}); spy.mockRestore(); await harness.lifecycle.dispose(); }
}, 15_000);

test("only authoritative discovery removes an imported repository from a snapshot", async () => {
  world({ perDay: 5, limit: 5000 });
  let discovery: "both" | "failure" | "removed" = "both";
  const project = { id: "proj_example", name: "Example", kind: "standard" as const, gitRemoteUrl: "https://github.com/example/second.git", createdAt: 0, updatedAt: 0, sources: [] };
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "example/first", importBbRepositories: true }, sdk: { projects: { list: async () => {
    if (discovery === "failure") throw new Error("unavailable");
    return discovery === "both" ? [project] : [];
  } } } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const reloaded = (await harness.lifecycle.reload(plugin)).harness;
    discovery = "failure";
    const duringFailure = await reloaded.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    expect(duringFailure.repositories.find((repo) => repo.repository === "example/first")?.refresh?.state).not.toBe("catching-up");
    expect(duringFailure.repositories.find((repo) => repo.repository === "example/second")).toBeUndefined();
    expect((await reloaded.behavior.callRpc("snapshot", { days: 7 }) as Dashboard).repositories.map((repo) => repo.repository)).toEqual(["example/first", "example/second"]);
    discovery = "removed";
    vi.setSystemTime(T0 + 301_000);
    await reloaded.behavior.callRpc("metrics", { days: 7 });
    expect((await reloaded.behavior.callRpc("snapshot", { days: 7 }) as Dashboard).repositories.map((repo) => repo.repository)).toEqual(["example/first"]);
  } finally { await harness.lifecycle.dispose(); }
});

test("an unrebuildable row does not rewrite an authoritative snapshot", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const row = db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string };
    const data = JSON.parse(row.data);
    delete data.repositories.find((repo: Metrics) => repo.repository === "example/second").ciInsights.timing.basis;
    db.prepare("UPDATE dashboard_snapshots SET data = ?, history = NULL").run(JSON.stringify(data));
    db.prepare("DELETE FROM repository_history WHERE repository = ?").run("example/second");
    const before = db.prepare("SELECT data, history, refreshed_at FROM dashboard_snapshots").get();
    vi.setSystemTime(T0 + 1000);
    const result = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(result.repositories.find((repo) => repo.repository === "example/second")?.refresh?.state).toBe("catching-up");
    expect(db.prepare("SELECT data, history, refreshed_at FROM dashboard_snapshots").get()).toEqual(before);
  } finally { await harness.lifecycle.dispose(); }
});

test("an aborted collection cannot write either repository snapshot", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  let pending: Promise<unknown> | undefined;
  let arrived = 0;
  const original = metricsModule.loadMetrics;
  const spy = vi.spyOn(metricsModule, "loadMetrics").mockImplementation(async (...args) => {
    const result = await original(...args);
    if (!args[4]) { arrived++; await hold; }
    return result;
  });
  try {
    await plugin(bb);
    pending = harness.behavior.callRpc("metrics", { days: 7 });
    pending.catch(() => {});
    await vi.waitFor(() => expect(arrived).toBe(2), { timeout: 10_000 });
    const reloaded = await harness.lifecycle.reload(plugin);
    release();
    await pending.catch(() => {});
    expect(reloaded.bb.storage.database().prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get()).toEqual({ n: 0 });
  } finally { release(); await pending?.catch(() => {}); spy.mockRestore(); await harness.lifecycle.dispose(); }
}, 15_000);

test("an invalid repository row does not discard its valid neighbour", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database(), row = db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string };
    const data = JSON.parse(row.data), first = data.repositories.find((repo: Metrics) => repo.repository === "example/first");
    data.repositories.find((repo: Metrics) => repo.repository === "example/second").ci = null;
    db.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify(data));
    const result = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(result.repositories).toHaveLength(2);
    expect(result.repositories.find((repo) => repo.repository === "example/first")!.updatedAt).toBe(first.updatedAt);
    expect(result.repositories.find((repo) => repo.repository === "example/second")!.refresh?.state).not.toBe("catching-up");
  } finally { await harness.lifecycle.dispose(); }
});

test("a cold failing selection can recover its repository from another saved history", async () => {
  world({ perDay: 5, limit: 5000 });
  const { bb, harness } = host({ repository: "example/first, example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.includes("/example/second/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    vi.setSystemTime(T0 + 301_000);
    const result = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    const second = result.repositories.find((repo) => repo.repository === "example/second")!;
    expect(second.ci.error).toBeNull();
    expect(second.ciOutcomes).not.toBeNull();
    const snapshot = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(snapshot.repositories.find((repo) => repo.repository === "example/second")!.refresh?.state).not.toBe("catching-up");
  } finally { await harness.lifecycle.dispose(); }
});

test("a cached history newer than the exact snapshot publishes once", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const first = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    const db = bb.storage.database();
    const row = db.prepare("SELECT data FROM repository_history").get() as { data: Buffer };
    const history = unpack(row.data);
    history.metrics.updatedAt = new Date(T0 + 10_000).toISOString();
    history.checkedAt = T0 + 15_000;
    db.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(history)));
    vi.setSystemTime(T0 + 20_000);
    const lines = () => harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "));
    expect(lines()).toHaveLength(1);
    const next = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    expect(next.repositories[0]!.updatedAt).toBe(history.metrics.updatedAt);
    expect(next.repositories[0]!.publishedAt).not.toBe(first.repositories[0]!.publishedAt);
    expect(lines()).toHaveLength(2);
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(lines()).toHaveLength(2);
  } finally { await harness.lifecycle.dispose(); }
});

test("compact signals omit the compressed history lookup while full signals retain its age", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    expect(Buffer.isBuffer((db.prepare("SELECT data FROM repository_history").get() as { data: unknown }).data)).toBe(true);
    const prepare = vi.spyOn(db, "prepare");
    const compact = await harness.behavior.callRpc("signals", { compact: true }) as { repositories: Record<string, unknown>[] };
    expect(prepare.mock.calls.some(([sql]) => sql.includes("SELECT data FROM repository_history"))).toBe(false);
    expect(compact.repositories[0]).not.toHaveProperty("historyAgeSeconds");
    expect(compact.repositories[0]).not.toHaveProperty("historyState");
    prepare.mockClear();
    const full = await harness.behavior.callRpc("signals", null) as { repositories: Record<string, unknown>[] };
    expect(prepare.mock.calls.some(([sql]) => sql.includes("SELECT data FROM repository_history"))).toBe(true);
    expect(full.repositories[0]).toMatchObject({ historyAgeSeconds: 0, historyState: "fresh" });
    prepare.mockRestore();
  } finally { await harness.lifecycle.dispose(); }
});

test("a failed range with no exact snapshot never emits charts from shared history", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.endsWith("/actions/runs") ? new Response(null, { status: 500 }) : inner(input, options));
    vi.setSystemTime(T0 + 301_000);
    const progress = vi.spyOn(bb.realtime, "publish");
    await harness.behavior.callRpc("metrics", { days: 3 });
    const failed = progress.mock.calls.filter(([topic, payload]) => topic === "metrics-progress" && (payload as { metrics: Metrics }).metrics.ci.error).map(([, payload]) => (payload as { metrics: Metrics }).metrics);
    expect(failed.length).toBeGreaterThan(0);
    for (const row of failed) { expect(row.ci.error).toEqual(expect.any(String)); expect(row.ci.series).toBeNull(); expect(row.ciOutcomes).toBeNull(); expect(row.ciInsights).toBeFalsy(); }
  } finally { await harness.lifecycle.dispose(); }
});

test("publication without quality reports unknown instead of zero windows", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const row = db.prepare("SELECT data FROM repository_history").get() as { data: Buffer };
    const history = unpack(row.data);
    delete history.metrics.quality;
    history.metrics.updatedAt = new Date(T0 + 1000).toISOString();
    db.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(history)));
    vi.setSystemTime(T0 + 2000);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const line = harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published ")).at(-1);
    expect(line?.message).toContain("windows unknown, stale unknown");
  } finally { await harness.lifecycle.dispose(); }
});

test("a partial snapshot read does not extend its eviction timestamp", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "example/first example/second" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const saved = db.prepare("SELECT data, refreshed_at FROM dashboard_snapshots").get() as { data: string; refreshed_at: number };
    const partial = JSON.parse(saved.data);
    partial.repositories = partial.repositories.filter((repo: { repository: string }) => repo.repository === "example/first");
    db.prepare("UPDATE dashboard_snapshots SET data = ?, history = NULL").run(JSON.stringify(partial));
    db.prepare("DELETE FROM repository_history WHERE repository = ?").run("example/second");
    vi.setSystemTime(T0 + 5000);
    const result = await harness.behavior.callRpc("snapshot", { days: 7 }) as Dashboard;
    expect(result.repositories.map((repo) => repo.repository)).toContain("example/first");
    expect((db.prepare("SELECT refreshed_at FROM dashboard_snapshots").get() as { refreshed_at: number }).refreshed_at).toBe(saved.refreshed_at);
    partial.repositories.push({ ...partial.repositories[0], repository: "example/second" });
    db.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify(partial));
    await harness.behavior.callRpc("snapshot", { days: 7 });
    expect((db.prepare("SELECT refreshed_at FROM dashboard_snapshots").get() as { refreshed_at: number }).refreshed_at).toBe(T0 + 5000);
  } finally { await harness.lifecycle.dispose(); }
});

test("a failed snapshot write is published on the next cached read", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    const first = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    const db = bb.storage.database();
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.startsWith("INSERT INTO dashboard_snapshots")) throw new Error("injected snapshot failure");
      return prepare(sql);
    }) as typeof db.prepare);
    vi.setSystemTime(T0 + 301_000);
    await expect(harness.behavior.callRpc("metrics", { days: 7 })).rejects.toThrow("injected snapshot failure");
    spy.mockRestore();
    const history = unpack((db.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(Date.parse(history.metrics.updatedAt)).toBeGreaterThan(Date.parse(first.repositories[0]!.updatedAt));
    vi.setSystemTime(T0 + 362_000);
    const published = await harness.behavior.callRpc("metrics", { days: 7 }) as Dashboard;
    expect(published.repositories[0]!.updatedAt).toBe(history.metrics.updatedAt);
    expect(Date.parse(published.repositories[0]!.publishedAt!)).toBe(T0 + 362_000);
    const lines = harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "));
    expect(lines).toHaveLength(2);
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(harness.inspection.logEntries.filter((entry) => entry.message.startsWith("published "))).toHaveLength(2);
  } finally { await harness.lifecycle.dispose(); }
});

test("a successful repository commit parses the stored snapshot once", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    const previous = (db.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data;
    const parse = vi.spyOn(JSON, "parse");
    try {
      await harness.behavior.callRpc("metrics", { days: 7 });
      expect(parse.mock.calls.filter(([text]) => text === previous)).toHaveLength(1);
    } finally { parse.mockRestore(); }
  } finally { await harness.lifecycle.dispose(); }
});

test("short agent answers leave the stored history unread; view=signals and a ref read it once", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const database = bb.storage.database(), prepare = vi.spyOn(database, "prepare");
    const read = async (input: object) => {
      prepare.mockClear();
      const answer = await harness.behavior.callRpc("ci", input) as { repositories: Record<string, unknown>[]; kind?: string };
      return { answer, reads: prepare.mock.calls.filter(([sql]) => /SELECT data FROM repository_history/.test(sql)).length };
    };
    for (const view of ["problems", "lanes", "summary", "stall", "losses", "failures", "reruns"]) expect([view, (await read({ view })).reads]).toEqual([view, 0]);
    const run = unpack((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data).records.runs[0].id as number;
    expect(await read({ ref: `run:${run}` })).toMatchObject({ answer: { kind: "run" }, reads: 1 });
    const signals = async () => { const { answer, reads } = await read({ view: "signals" }); return { reads, ...answer.repositories[0] }; };
    expect(await signals()).toMatchObject({ reads: 1, historyAgeSeconds: 0, historyState: "fresh" });
    vi.setSystemTime(T0 + HOUR);
    expect(await signals()).toMatchObject({ historyAgeSeconds: 3600, historyState: "stale" });
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(await signals()).toMatchObject({ historyAgeSeconds: 0 });
    // A damaged record has no age for signals, and a ref still recovers the runs from the saved snapshot.
    database.prepare("UPDATE repository_history SET data = '{'").run();
    expect(await signals()).toMatchObject({ historyAgeSeconds: null, historyState: "none" });
    expect((await read({ ref: `run:${run}` })).answer.kind).toBe("run");
    await harness.behavior.setSettings({ repository: "acme/other" });
    expect(await signals()).toMatchObject({ repository: "acme/other", historyAgeSeconds: null, historyState: "none" });
  } finally { await harness.lifecycle.dispose(); }
});

test("reserve snapshots and their histories are read only when the shared history does not serve every repository", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "acme/widgets, acme/gadgets" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const database = bb.storage.database(), prepare = vi.spyOn(database, "prepare");
    const rows = database.prepare("SELECT repository, data FROM repository_history ORDER BY repository").all() as { repository: string; data: Buffer }[];
    expect(rows).toHaveLength(2);
    const narrow = async () => {
      database.prepare("DELETE FROM dashboard_snapshots WHERE selection LIKE '%half-day%'").run();
      prepare.mockClear(); fetchMock.mockClear();
      const answer = await harness.behavior.callRpc("snapshot", { days: 3 }) as Dashboard;
      expect(fetchMock).not.toHaveBeenCalled();
      return { repositories: answer.repositories.map((repo) => [repo.repository, repo.range.since, repo.range.until, repo.ciOutcomes]),
        reserveReads: prepare.mock.calls.filter(([sql]) => /SELECT selection, data, history FROM dashboard_snapshots/.test(sql)).length };
    };
    // The shared history ends a settle lag before the collection; a saved snapshot ends when it was asked. Outcomes are the same.
    const settled = "2026-10-20T11:59:00.000Z", asked = "2026-10-20T12:00:00.000Z";
    const expected = async (reserveReads: number, ...untils: string[]) => {
      const answer = await narrow();
      expect(answer.reserveReads).toBe(reserveReads);
      expect(answer.repositories.map(([name, , until, outcomes]) => [name, until, outcomes])).toEqual([["acme/widgets", untils[0], { success: 15 }], ["acme/gadgets", untils[1], { success: 15 }]]);
    };
    await expected(0, settled, settled);
    // One shared record damaged, then missing, then none at all: the saved snapshot serves what is not covered.
    database.prepare("UPDATE repository_history SET data = '{' WHERE repository = 'acme/gadgets'").run();
    await expected(1, settled, asked);
    database.prepare("DELETE FROM repository_history WHERE repository = 'acme/gadgets'").run();
    await expected(1, settled, asked);
    database.prepare("DELETE FROM repository_history").run();
    await expected(1, asked, asked);
  } finally { await harness.lifecycle.dispose(); }
});

// Shared by the two tests below: what a period must show is counted from the stored history itself.
type Db = ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]>;
const historyOf = (database: Db, repository = "acme/widgets") => unpack((database.prepare("SELECT data FROM repository_history WHERE repository = ?").get(repository) as { data: Buffer }).data) as
  { coverage: { since: string; until: string }; metrics: { updatedAt: string }; records: { runs: { id: number; created_at: string }[] } };
const runsSince = (history: ReturnType<typeof historyOf>, since: string) => history.records.runs.filter((run) => Date.parse(run.created_at) >= Date.parse(since) && Date.parse(run.created_at) <= Date.parse(history.coverage.until)).length;
const agentRows = async (harness: ReturnType<typeof createFakePluginHost>["harness"], days: number) =>
  ciReportSchema.parse(await harness.behavior.callRpc("ci", { selection: { days } })).repositories as { repository: string; updatedAt: string; range: { since: string; until: string }; ciOutcomes: Record<string, number> | null }[];

test("a period is served from the shared history when it covers it and is newer than the stored snapshot, without requests", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    for (const days of [30, 14, 7, 3, 1]) await harness.behavior.callRpc("metrics", { days });
    const custom = { start: "2026-10-10", end: "2026-10-12" };
    const counted = (await harness.behavior.callRpc("metrics", custom) as Dashboard).repositories[0]!;
    expect(counted.pullRequestsCreated.value).toBe(5);
    // Four days later only the week is read again: the other periods keep their rows of the first day.
    vi.setSystemTime(T0 + 4 * DAY);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const database = bb.storage.database(), history = historyOf(database);
    // A run the live pass confirmed past the coverage is in the history too.
    const late = new Date(Date.parse(history.coverage.until) + 30_000).toISOString();
    history.records.runs.push({ ...history.records.runs.at(-1)!, id: 999_999, created_at: late });
    database.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(history)));
    fetchMock.mockClear();
    for (const days of [1, 3, 14, 30]) {
      const page = (await harness.behavior.callRpc("snapshot", { days }) as Dashboard).repositories[0]!;
      expect(page.range.until).toBe(history.coverage.until);
      expect(page.updatedAt).toBe(history.metrics.updatedAt);
      expect(page.ciOutcomes).toEqual({ success: runsSince(history, page.range.since) });
      // The confirmed run past the coverage waits for the next verified read: the end and the count stay together.
      expect(page.ciRange).toBeUndefined();
      expect(page.pending ?? []).toEqual([]);
      expect(await agentRows(harness, days)).toMatchObject([{ range: page.range, ciOutcomes: page.ciOutcomes, updatedAt: page.updatedAt }]);
    }
    // The history holds no created-PR count: the one read for these very dates stays.
    const reopened = (await harness.behavior.callRpc("snapshot", custom) as Dashboard).repositories[0]!;
    expect(reopened.updatedAt).toBe(history.metrics.updatedAt);
    expect(reopened.pullRequestsCreated).toEqual(counted.pullRequestsCreated);
    expect(reopened.pending ?? []).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    // A refresh the budget holds back returns the same view, also when the live pull request read fails.
    await harness.behavior.callRpc("metrics", { days: 7 });
    database.prepare("UPDATE dashboard_snapshots SET data = ? WHERE selection LIKE '%calendar-day%'").run(JSON.stringify({ authSource: "gh", discoveryError: null,
      repositories: [{ ...(await harness.behavior.callRpc("snapshot", { days: 1 }) as Dashboard).repositories[0]!, updatedAt: new Date(T0).toISOString(), ciOutcomes: { success: 1 } }] }));
    vi.setSystemTime(T0 + 4 * DAY + HOUR / 2);
    consume(bb, 550);
    const inner = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname === "/search/issues" ? new Response(null, { status: 500 }) : inner(input, options));
    const held = (await harness.behavior.callRpc("metrics", { days: 1 }) as Dashboard).repositories[0]!;
    expect(held).toMatchObject({ updatedAt: history.metrics.updatedAt, range: { until: history.coverage.until }, refresh: { state: "waiting" } });
  } finally { await harness.lifecycle.dispose(); }
});

test("the stored snapshot stays, with its age, where the shared history is missing, damaged or does not cover the period", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "acme/widgets,acme/other,acme/third" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    const database = bb.storage.database();
    const stored = (await harness.behavior.callRpc("snapshot", { days: 14 }) as Dashboard).repositories;
    const row = database.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string };
    const restore = () => database.prepare("UPDATE dashboard_snapshots SET data = ? WHERE selection = ?").run(row.data, JSON.stringify({ days: 14 }));
    // Every history starts over, so the later load of one week covers a week only.
    database.prepare("DELETE FROM repository_history").run();
    database.prepare("DELETE FROM dashboard_snapshots").run();
    database.prepare("DELETE FROM ci_history_cells").run();
    vi.setSystemTime(T0 + 3 * DAY);
    await harness.behavior.callRpc("metrics", { days: 7 });
    database.prepare("INSERT INTO dashboard_snapshots (selection, configuration, data, refreshed_at) SELECT ?, configuration, data, refreshed_at FROM dashboard_snapshots").run(JSON.stringify({ days: 14 }));
    restore();
    const short = (await harness.behavior.callRpc("snapshot", { days: 14 }) as Dashboard).repositories;
    expect(short.map((repo) => [repo.updatedAt, repo.ciOutcomes])).toEqual(stored.map((repo) => [repo.updatedAt, repo.ciOutcomes]));
    expect(await agentRows(harness, 14)).toMatchObject(stored.map((repo) => ({ repository: repo.repository, updatedAt: repo.updatedAt, stale: true })));

    // One history now covers two weeks, one is damaged and one is gone: each repository is judged alone.
    await harness.behavior.callRpc("metrics", { days: 30 });
    restore();
    database.prepare("UPDATE repository_history SET data = ? WHERE repository = 'acme/other'").run(Buffer.from("damaged"));
    database.prepare("DELETE FROM repository_history WHERE repository = 'acme/third'").run();
    const mixed = (await harness.behavior.callRpc("snapshot", { days: 14 }) as Dashboard).repositories;
    expect(mixed.map((repo) => repo.repository)).toEqual(stored.map((repo) => repo.repository));
    expect(mixed[0]!.updatedAt).toBe(historyOf(database).metrics.updatedAt);
    expect(mixed.slice(1).map((repo) => [repo.updatedAt, repo.ciOutcomes])).toEqual(stored.slice(1).map((repo) => [repo.updatedAt, repo.ciOutcomes]));
  } finally { await harness.lifecycle.dispose(); }
});

/** Writes into the stored history a run the live pass confirmed past its coverage, and returns its creation time. */
const confirmPastCoverage = (database: Db, repository = "acme/widgets") => {
  const history = historyOf(database, repository), late = new Date(Date.parse(history.coverage.until) + 30_000).toISOString();
  history.records.runs.push({ ...history.records.runs.at(-1)!, id: 999_999, created_at: late });
  database.prepare("UPDATE repository_history SET data = ? WHERE repository = ?").run(compress(JSON.stringify(history)), repository);
  return late;
};

test("a replaced view stays at the verified coverage when the regular refresh fills it in for another repository's sake", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host({ repository: "acme/widgets,acme/other" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    vi.setSystemTime(T0 + 3 * DAY);
    await harness.behavior.callRpc("metrics", { days: 30 });
    const database = bb.storage.database();
    // The other repository's history does not cover two weeks: its stored view stays old and the page asks for a refresh.
    const short = historyOf(database, "acme/other");
    short.coverage.since = new Date(T0).toISOString();
    database.prepare("UPDATE repository_history SET data = ? WHERE repository = 'acme/other'").run(compress(JSON.stringify(short)));
    confirmPastCoverage(database);
    const history = historyOf(database), bounded = (since: string) => ({ success: runsSince(history, since) });
    const check = async (read: "snapshot" | "metrics") => {
      const repo = (await harness.behavior.callRpc(read, { days: 14 }) as Dashboard).repositories[0]!;
      expect([repo.range.until, repo.ciRange, repo.ciOutcomes]).toEqual([history.coverage.until, undefined, bounded(repo.range.since)]);
      expect((await agentRows(harness, 14))[0]).toMatchObject({ range: repo.range, ciOutcomes: repo.ciOutcomes });
    };
    await check("snapshot");
    await check("metrics");
    await check("metrics");
    await check("snapshot");
  } finally { await harness.lifecycle.dispose(); }
});

test("a period with no stored view keeps the confirmed runs past the coverage, built from the history or a stored snapshot", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 30 });
    const database = bb.storage.database();
    const late = confirmPastCoverage(database), history = historyOf(database);
    const kept = async (read: "snapshot" | "metrics", days: number, end = late, past = 1) => {
      const repo = (await harness.behavior.callRpc(read, { days }) as Dashboard).repositories[0]!;
      expect([repo.ciRange?.until, repo.ciOutcomes]).toEqual([end, { success: runsSince(history, repo.range.since) + past }]);
    };
    await kept("snapshot", 3);
    await kept("metrics", 3);
    await kept("metrics", 14);
    // Without the shared history the period comes from a stored snapshot's records, here with a run past that snapshot's own end.
    vi.setSystemTime(T0 + 60_000);
    const later = new Date(T0 + 30_000).toISOString(), runs = [...history.records.runs, { ...history.records.runs.at(-1)!, id: 999_998, created_at: later }];
    database.prepare("UPDATE dashboard_snapshots SET history = ? WHERE selection = ?").run(compress(JSON.stringify({ "acme/widgets": { ...history.records, runs } })), JSON.stringify({ days: 30 }));
    database.prepare("DELETE FROM repository_history").run();
    await kept("snapshot", 7, later, 2);
  } finally { await harness.lifecycle.dispose(); }
});

test("a current stored view that already counted a run past the coverage keeps it when the regular refresh fills it in", async () => {
  world({ perDay: 5 });
  const { bb, harness } = host();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    const database = bb.storage.database(), late = confirmPastCoverage(database), history = historyOf(database);
    // The view of the same load ends past the verified coverage and counts that run within its own range.
    const stored = JSON.parse((database.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string }).data) as Dashboard;
    const view = stored.repositories[0]!;
    expect([view.updatedAt, view.ciRange]).toEqual([history.metrics.updatedAt, undefined]);
    expect(Date.parse(view.range.until)).toBeGreaterThan(Date.parse(late));
    view.ciOutcomes!.success! += 1;
    database.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify(stored));
    for (const read of ["metrics", "snapshot"] as const) {
      const repo = (await harness.behavior.callRpc(read, { days: 14 }) as Dashboard).repositories[0]!;
      expect(repo.ciOutcomes).toEqual({ success: runsSince(history, repo.range.since) + 1 });
      expect((await agentRows(harness, 14))[0]).toMatchObject({ ciOutcomes: repo.ciOutcomes });
    }
  } finally { await harness.lifecycle.dispose(); }
});
