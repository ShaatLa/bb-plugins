import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { resolveGithubToken } from "./auth";
import { DAY, HOUR } from "./ci-history-support";
import type { Metrics } from "./metrics";

vi.mock("./auth", () => ({ resolveGithubToken: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: (ms: number, _value: unknown, options: { signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => { options.signal.removeEventListener("abort", abort); resolve(); }, ms);
  const abort = () => { clearTimeout(timer); reject(options.signal.reason); };
  options.signal.addEventListener("abort", abort, { once: true });
  if (options.signal.aborted) abort();
}) }));

/**
 * The production path over a simulated day: the real service tick (`metrics` with the background selection), the real GitHub quota and gate, the optional revalidation, a fake
 * GitHub that answers the Actions history from a traffic profile and also serves the other sources of a cycle, a five-minute cadence under fake time and a SQLite store.
 * It asserts at every cycle the instant the snapshot was saved. Sends are counted as attempted at the fetch, including those of cycles the gate then held back.
 */
const interval = 300_000, t0 = Date.parse("2026-10-20T00:00:00Z"), start = t0 - 8 * DAY;
const replayHours = Number(process.env.CI_REPLAY_HOURS ?? 24);
const fetchMock = vi.fn<(input: string, options?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(t0 - 12 * HOUR));
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.mocked(resolveGithubToken).mockImplementation(async () => ({ token: "system-token", source: "gh" }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

type Profile = { name: string; limit: number; steadyPerHour: number; burstPerHour: number };
const cap = (profile: Profile) => Math.floor(Math.min(1000, Math.floor(profile.limit / 5)) * 11 / 20);
const profiles: Profile[] = [
  { name: "light", limit: 5000, steadyPerHour: 0, burstPerHour: 0 },
  { name: "busy", limit: 5000, steadyPerHour: 240, burstPerHour: 0 },
  { name: "burst", limit: 5000, steadyPerHour: 240, burstPerHour: 600 },
  { name: "light", limit: 2500, steadyPerHour: 0, burstPerHour: 0 },
  { name: "busy", limit: 2500, steadyPerHour: 240, burstPerHour: 0 },
  { name: "burst", limit: 2500, steadyPerHour: 240, burstPerHour: 600 },
];
const label = (profile: Profile) => `${profile.name}-${cap(profile)}`;

function traffic(profile: Profile) {
  const times = Array.from({ length: 400 }, (_, index) => start + (index + 1) * 1_080_000);
  times.push(t0 - 61_000, t0 - 60_000, t0 - 59_000);
  if (profile.steadyPerHour) for (let at = t0 - 72 * HOUR; at <= t0 + replayHours * HOUR; at += HOUR / profile.steadyPerHour) times.push(at);
  if (profile.burstPerHour) for (let at = t0 + 8 * HOUR; at < t0 + 14 * HOUR; at += HOUR / profile.burstPerHour) times.push(at);
  return times.sort((a, b) => a - b).map((at, index) => ({ at, run: { id: index + 1, created_at: new Date(Math.floor(at / 1000) * 1000).toISOString(), conclusion: "success" } }));
}
const lowerBound = (events: { at: number }[], at: number) => { let lo = 0, hi = events.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid]!.at < at) lo = mid + 1; else hi = mid; } return lo; };

function world(profile: Profile) {
  const events = traffic(profile);
  const sent = { actions: 0, other: 0 };
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input), now = Date.now(), ago = new Date(now - DAY).toISOString();
    let response: Response;
    if (url.pathname.endsWith("/actions/runs")) {
      sent.actions++;
      const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse) as [number, number];
      const page = Number(url.searchParams.get("page")), first = lowerBound(events, since), last = lowerBound(events, Math.min(until, now) + 1);
      response = Response.json({ total_count: Math.max(0, last - first), workflow_runs: events.slice(first + (page - 1) * 100, Math.min(first + page * 100, last)).map(({ run }) => run).reverse() },
        first + page * 100 < last ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
    } else {
      // The other sources of a cycle: commit activity, deployments, the production status, the open and created PR counts, the review queue.
      sent.other++;
      if (url.pathname === "/graphql") response = Response.json({ data: { repository: { defaultBranchRef: { name: "main", target: { oid: "head", history: { totalCount: 1, nodes: [{ oid: "head", additions: 10, deletions: 2, committedDate: ago }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
      else if (url.pathname.includes("/statuses")) response = Response.json([{ state: "success", created_at: ago, log_url: "https://github.com/acme/widgets/actions/runs/1" }]);
      else if (url.pathname.endsWith("/deployments")) response = Response.json([{ id: 1, created_at: ago, environment: "production", production_environment: true, ref: "main" }]);
      else if (url.pathname === "/search/issues") response = Response.json(url.searchParams.get("q")?.includes("review:none") ? { total_count: 1, incomplete_results: false, items: [{ number: 17, title: "Needs review", created_at: ago }] } : { total_count: 5, incomplete_results: false });
      else response = Response.json({});
    }
    response.headers.set("x-ratelimit-limit", String(profile.limit));
    response.headers.set("x-ratelimit-remaining", String(profile.limit - 5));
    response.headers.set("x-ratelimit-reset", String(Math.floor(now / 1000) + 3600));
    return response;
  });
  return { events, sent };
}

type Cycle = { at: number; published: boolean; sends: number; gated: boolean; expected: number };
async function replay(profile: Profile) {
  const { events } = world(profile);
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } });
  const cycles: Cycle[] = [];
  let gateUntil = 0;
  try {
    await plugin(bb);
    const database = bb.storage.database();
    const savedAt = () => (database.prepare("SELECT refreshed_at AS at FROM dashboard_snapshots").get() as { at: number } | undefined)?.at ?? 0;
    // Twelve hours at the profile's traffic bring the store and the schedule of rechecks to the steady state the comparison starts from (a quarter-hourly cadence there).
    const service = harness.behavior.runService("snapshot-refresh");
    await vi.advanceTimersByTimeAsync(0);
    for (let at = t0 - 12 * HOUR; at < t0 - interval; at += interval) await vi.advanceTimersByTimeAsync(interval);
    for (let index = 0; index <= replayHours * 12; index++) {
      const at = t0 + index * interval;
      const before = fetchMock.mock.calls.length, saved = savedAt();
      await vi.advanceTimersByTimeAsync(interval);
      const row = database.prepare("SELECT data FROM dashboard_snapshots").get() as { data: string } | undefined;
      expect(row).toBeDefined();
      const result = (JSON.parse(row!.data) as { repositories: Metrics[] }).repositories[0]!;
      // A cycle publishes when the snapshot was saved at this very instant; one the gate held back shows the previous snapshot with its own time.
      const published = savedAt() === at && saved !== at;
      const sends = fetchMock.mock.calls.length - before;
      if (gateUntil > at) expect(sends, `gate at ${new Date(at).toISOString()}`).toBe(0);
      const wait = harness.inspection.logEntries.filter((entry) => entry.message.includes("waits for the GitHub budget")).at(-1)?.message;
      gateUntil = wait ? Date.parse(/until (\S+)\./.exec(wait)?.[1] ?? "") : 0;
      if (published) {
        const cutoff = at - 60_000;
        const expected = lowerBound(events, cutoff + 1) - lowerBound(events, Date.parse(result.range.since));
        expect(result.ciOutcomes?.success ?? 0, new Date(at).toISOString()).toBe(expected);
        expect(result.updatedAt).toBe(new Date(at).toISOString());
      } else expect(Date.parse(result.updatedAt)).toBeLessThan(at);
      cycles.push({ at, published, sends, gated: gateUntil > at, expected: 0 });
      fetchMock.mockClear();
    }
    service.controller.abort();
    await service.done;
  } finally { await harness.lifecycle.dispose(); }
  return { profile, cycles, published: cycles.filter((cycle) => cycle.published).length, sends: cycles.reduce((sum, cycle) => sum + cycle.sends, 0) };
}

const mean = (list: number[]) => list.reduce((sum, value) => sum + value, 0) / Math.max(1, list.length);
const windows = (cycles: Cycle[]) => Array.from({ length: replayHours / 4 }, (_, index) => mean(cycles.slice(index * 48, index * 48 + 48).map((cycle) => cycle.sends)));

test("the scheduled service holds a tick during a pause and resumes at the first eligible tick", async () => {
  world(profiles[0]!);
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    vi.setSystemTime(t0);
    const service = harness.behavior.runService("snapshot-refresh");
    await vi.advanceTimersByTimeAsync(0);
    const db = bb.storage.database(), credential = createHash("sha256").update("system-token").digest("hex");
    const saved = () => (db.prepare("SELECT refreshed_at AS at FROM dashboard_snapshots").get() as { at: number }).at;
    expect(saved()).toBe(t0);
    const insert = db.prepare("INSERT INTO github_sends (sent, credential, traffic) VALUES (?, ?, 'background')");
    db.transaction(() => { for (let i = 0; i < 600; i++) insert.run(Date.now(), credential); })();
    await vi.advanceTimersByTimeAsync(interval);
    expect(saved()).toBe(t0);
    const wait = harness.inspection.logEntries.find((entry) => entry.message.includes("waits for the GitHub budget"));
    const until = Date.parse(/until (\S+)\./.exec(wait!.message)![1]!);
    db.prepare("DELETE FROM github_sends").run();
    fetchMock.mockClear();
    const expectOnlyCurrentSearches = () => {
      for (const [input] of fetchMock.mock.calls) {
        const url = new URL(input);
        expect(url.pathname).toBe("/search/issues");
        expect(["repo:acme/widgets is:pr is:open", "repo:acme/widgets is:pr is:open draft:false review:none"]).toContain(url.searchParams.get("q"));
      }
    };
    await vi.advanceTimersByTimeAsync(interval);
    expectOnlyCurrentSearches();
    expect(saved()).toBe(t0);
    while (Date.now() + interval < until) await vi.advanceTimersByTimeAsync(interval);
    expectOnlyCurrentSearches();
    await vi.advanceTimersByTimeAsync(interval);
    expect(saved()).toBeGreaterThan(t0);
    expect(fetchMock).toHaveBeenCalled();
    service.controller.abort();
    await service.done;
  } finally { await harness.lifecycle.dispose(); }
});

for (const profile of profiles) {
  test(`production path ${label(profile)}: the summary is saved at every cycle it should be, and the cost per cycle does not grow`, async () => {
    const result = await replay(profile);
    const { cycles } = result, misses = cycles.filter((cycle) => !cycle.published);
    process.stderr.write(`\nPROD ${label(profile)}: saved ${result.published}/${cycles.length}, misses ${misses.length}${misses.length ? ` (first ${new Date(misses[0]!.at).toISOString()}, last ${new Date(misses.at(-1)!.at).toISOString()}, gated ${cycles.filter((cycle) => cycle.gated).length})` : ""}, sends ${result.sends}, max per cycle ${Math.max(...cycles.map((cycle) => cycle.sends))}, per 4 h window ${windows(cycles).map((value) => value.toFixed(1)).join(" ")}, per hour ${Array.from({ length: replayHours }, (_, i) => mean(cycles.slice(i * 12, i * 12 + 12).map((c) => c.sends)).toFixed(2)).join(" ")}\n`);
    expect(cycles).toHaveLength(replayHours * 12 + 1);
    if (profile.burstPerHour === 0) expect(result.published).toBe(cycles.length);
    // After the burst, and at the smaller budget, saving recovers and does not stop until the end of the run.
    const late = cycles.filter((cycle) => cycle.at >= t0 + 16 * HOUR);
    expect(late.filter((cycle) => !cycle.published)).toHaveLength(0);
    expect(cycles.at(-1)!.published).toBe(true);
    const per = windows(cycles), first = per[0]!, last = per.at(-1)!;
    expect(last).toBeLessThanOrEqual(first);
    expect(Math.max(...cycles.map((cycle) => cycle.sends))).toBeLessThanOrEqual(cap(profile) / 2);
  }, 900_000);
}
