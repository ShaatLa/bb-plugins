import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createSegmentStore, pruneSegments, segmentMigrations, SETTLE, UNIT_SENDS } from "./ci-history-segments";
import { createHistoryLoader } from "./ci-history-loader";
import { createMeter, DAY, HOUR } from "./ci-history-support";
import { QuotaDeferred } from "./github-usage";
import type { Run } from "./ci-insights";
import type { GitHubRequest } from "./metrics";

/**
 * A 24 hour replay of the history loader at the service's five-minute cadence against a fake GitHub that answers from a traffic profile, a rolling hour of sends (the
 * background budget), the real segment store and the service's own rules around it (gate until the next unit fits, tail reservation, publication, optional revalidation).
 * The production path (the real service tick, quota and gate) is replayed in server-sim.test.ts.
 */
const interval = 300_000, t0 = Date.parse("2026-10-20T00:00:00Z"), start = t0 - 8 * DAY, repository = "acme/widgets";
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(t0)); });
afterEach(() => { vi.useRealTimers(); });

type Profile = { name: string; cap: number; steadyPerHour: number; burstPerHour: number };
const profiles: Profile[] = [
  { name: "light", cap: 600, steadyPerHour: 0, burstPerHour: 0 },
  { name: "busy", cap: 600, steadyPerHour: 240, burstPerHour: 0 },
  { name: "burst", cap: 600, steadyPerHour: 240, burstPerHour: 600 },
  { name: "light", cap: 300, steadyPerHour: 0, burstPerHour: 0 },
  { name: "busy", cap: 300, steadyPerHour: 240, burstPerHour: 0 },
  { name: "burst", cap: 300, steadyPerHour: 240, burstPerHour: 600 },
];

/** 400 runs over the first eight days, `steady` an hour from eighteen hours before the first recorded cycle (so the service has run at that traffic for twelve hours), and a burst of extra runs from 08:00 to 14:00. */
function traffic(profile: Profile) {
  const times = Array.from({ length: 400 }, (_, index) => start + (index + 1) * 1_080_000);
  if (profile.steadyPerHour) for (let at = t0 - 18 * HOUR; at <= t0 + DAY; at += HOUR / profile.steadyPerHour) times.push(at);
  if (profile.burstPerHour) for (let at = t0 + 8 * HOUR; at < t0 + 14 * HOUR; at += HOUR / profile.burstPerHour) times.push(at);
  return times.sort((a, b) => a - b).map((at, index) => ({ at, run: { id: index + 1, conclusion: "success", created_at: new Date(Math.floor(at / 1000) * 1000).toISOString() } as Run }));
}
const lowerBound = (events: { at: number }[], at: number) => { let lo = 0, hi = events.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid]!.at < at) lo = mid + 1; else hi = mid; } return lo; };

export type Cycle = { at: number; outcome: "published" | "deferred" | "gated" | "failed"; sends: number };
export async function replay(profile: Profile, options: { warm?: boolean; preroll?: number } = {}) {
  const { bb, harness } = createFakePluginHost();
  const database = bb.storage.database();
  bb.storage.migrate(database, segmentMigrations);
  const store = createSegmentStore(database, repository, "c");
  const events = traffic(profile);
  const meter = createMeter(profile.cap, Date.now);
  const cycles: Cycle[] = [];
  let previous: Run[] | undefined, coverage: { since: number; until: number } | undefined, gateUntil = 0, lastTail = 0;
  const answer: GitHubRequest = async (path) => {
    const query = new URL(path, "https://api.github.com").searchParams;
    const [from, to] = query.get("created")!.split("..").map(Date.parse) as [number, number], page = Number(query.get("page")), observed = Date.now();
    const first = lowerBound(events, from), last = lowerBound(events, Math.min(to, observed) + 1);
    return { body: { total_count: Math.max(0, last - first), workflow_runs: events.slice(first + (page - 1) * 100, Math.min(first + page * 100, last)).map(({ run }) => run).reverse() }, hasNext: first + page * 100 < last };
  };
  const listing: GitHubRequest = async (path, init, requestOptions) => { meter.charge(); return answer(path, init, requestOptions); };
  const preroll = options.preroll ?? 0;
  try {
    for (let index = -preroll; index < 289; index++) {
      const at = t0 + index * interval;
      vi.setSystemTime(new Date(at));
      let outcome: Cycle["outcome"] = "published";
      if (index === -preroll && options.warm) {
        // Starting state of the warm comparison: the store already holds the complete history, as after a day of service.
        const warm = createHistoryLoader({ repository, request: answer, store, start, end: at - SETTLE });
        await warm.run();
        previous = [...warm.assemble().rows.values()];
        coverage = { since: start, until: at - SETTLE };
        store.published(start, at - SETTLE);
      }
      const sentBefore = meter.total();
      if (at < gateUntil) outcome = "gated";
      else {
        pruneSegments(database, { now: at });
        const reservation = Math.min(Math.max(lastTail, 12), Math.floor(profile.cap / 2));
        const cutoff = at - SETTLE;
        const loader = createHistoryLoader({ repository, request: listing, store, start, end: cutoff, previous, coverage, budget: meter.budget, reservation });
        try {
          await loader.run();
          const assembled = loader.assemble();
          // The snapshot has every run of the history through the cutoff.
          const expected = lowerBound(events, cutoff + 1) - lowerBound(events, start);
          expect(assembled.rows.size, `${new Date(at).toISOString()}`).toBe(expected);
          previous = [...assembled.rows.values()];
          coverage = { since: start, until: cutoff };
          store.published(start, cutoff);
          lastTail = loader.stats().tailSends;
          try { await createHistoryLoader({ repository, request: listing, store, start, end: cutoff, previous, coverage, budget: meter.budget, reservation }).revalidate(); } catch (error) { if (!(error instanceof QuotaDeferred)) throw error; }
        } catch (error) {
          if (!(error instanceof QuotaDeferred)) throw error;
          outcome = "deferred";
          lastTail = Math.max(lastTail, loader.stats().tailSends);
          // The gate of the service: not before the next unit fits, never sooner than one refresh interval.
          const free = meter.freeAt(UNIT_SENDS);
          gateUntil = Math.max(at + interval, Number.isFinite(free) ? free : at + HOUR);
        }
      }
      // The cycles before the first recorded one bring the store and the schedule of rechecks to the steady state of the profile.
      if (index >= 0) cycles.push({ at, outcome, sends: meter.total() - sentBefore });
    }
  } finally { await harness.lifecycle.dispose(); }
  return { profile, cycles, published: cycles.filter((cycle) => cycle.outcome === "published").length, sends: cycles.reduce((sum, cycle) => sum + cycle.sends, 0) };
}

const mean = (list: number[]) => list.reduce((sum, value) => sum + value, 0) / Math.max(1, list.length);
const label = (profile: Profile) => `${profile.name}-${profile.cap}`;
const windows = (cycles: Cycle[]) => Array.from({ length: 6 }, (_, index) => mean(cycles.slice(index * 48, index * 48 + 48).map((cycle) => cycle.sends)));
const summarize = (result: Awaited<ReturnType<typeof replay>>) => {
  const { cycles } = result;
  const misses = cycles.filter((cycle) => cycle.outcome !== "published");
  return `${label(result.profile)}: published ${result.published}/289, misses ${misses.length}${misses.length ? ` (first ${new Date(misses[0]!.at).toISOString().slice(11, 16)}, last ${new Date(misses.at(-1)!.at).toISOString().slice(11, 16)})` : ""}, sends ${result.sends}, max per cycle ${Math.max(...cycles.map((cycle) => cycle.sends))}, first 4 h ${mean(cycles.slice(0, 48).map((cycle) => cycle.sends)).toFixed(1)}/cycle, last 4 h ${mean(cycles.slice(-48).map((cycle) => cycle.sends)).toFixed(1)}/cycle; per 4 h window ${windows(cycles).map((value) => value.toFixed(1)).join(" ")}`;
};

for (const profile of profiles) {
  test(`replay ${label(profile)}: the summary refreshes, the cost per cycle does not grow, and a stopped stretch ends`, async () => {
    const result = await replay(profile, { warm: true, preroll: 144 });
    process.stderr.write(`\nSIM ${summarize(result)}\n`);
    const { cycles } = result;
    expect(cycles).toHaveLength(289);
    // The listing the loader assembled had every run of the history through its cutoff at every publication (checked inside the replay).
    if (profile.burstPerHour === 0) expect(result.published).toBe(289);
    // After the burst, and at 300 an hour, publication recovers and does not stop until the end of the run.
    const after = cycles.filter((cycle) => cycle.at >= t0 + 14 * HOUR + 2 * HOUR);
    expect(after.filter((cycle) => cycle.outcome !== "published").length).toBeLessThanOrEqual(Math.floor(after.length * 0.05));
    expect(cycles.at(-1)!.outcome).toBe("published");
    // The cost of a cycle does not grow: at steady traffic the last four hours cost what the first four did (a little slack for where the rechecks fall);
    // after a burst the dense cells it left are rechecked for two days, so each window after the peak costs no more than the one before and the last stays near the first.
    const first = mean(cycles.slice(0, 48).map((cycle) => cycle.sends)), last = mean(cycles.slice(-48).map((cycle) => cycle.sends)), per = windows(cycles);
    if (profile.burstPerHour === 0) expect(last).toBeLessThanOrEqual(first * 1.05 + 0.1);
    else {
      for (let index = 4; index < per.length; index++) expect(per[index]!, `window ${index}`).toBeLessThanOrEqual(per[index - 1]! + 0.1);
      expect(last).toBeLessThanOrEqual(first * 1.25);
    }
    expect(Math.max(...cycles.map((cycle) => cycle.sends))).toBeLessThanOrEqual(30);
    if (profile.burstPerHour === 0 && profile.steadyPerHour === 0) expect(result.published).toBe(289);
  }, 300_000);
}
