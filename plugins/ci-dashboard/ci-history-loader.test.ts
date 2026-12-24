import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { classify, cover, createSegmentStore, gridCells, gridZones, LEAF_MAX, pruneSegments, reach, recheckBounds, segmentMigrations, SETTLE, splitPoint } from "./ci-history-segments";
import { createHistoryLoader, resetFutureEndFallback, type HistoryBudget } from "./ci-history-loader";
import { QuotaDeferred } from "./github-usage";
import { createGitHubQuota, quotaMigrations } from "./github-quota";
import { githubRequest, revalidateHistory } from "./metrics";
import { createHash } from "node:crypto";
import { createdOf, createListing, createMeter, DAY, HOUR, pageOf, runAt } from "./ci-history-support";
import type { Run } from "./ci-insights";

const T0 = Date.parse("2026-10-20T12:30:00Z");
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(T0)); resetFutureEndFallback(); });
afterEach(() => { vi.useRealTimers(); });

function fixture() {
  const { bb, harness } = createFakePluginHost();
  const database = bb.storage.database();
  bb.storage.migrate(database, segmentMigrations);
  return { database, harness, store: (repository = "acme/widgets", configuration = "c") => createSegmentStore(database, repository, configuration) };
}
type Fixture = ReturnType<typeof fixture>;
type Store = ReturnType<Fixture["store"]>;
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
/** `perDay` runs a day, evenly spaced, from `from` for `days` days. */
function steady(from: number, perDay: number, days: number, firstId = 1) {
  const runs: Run[] = [];
  for (let index = 0; index < perDay * days; index++) runs.push(runAt(firstId + index, from + index * DAY / perDay));
  return runs;
}
const startOf = (days: number) => Math.floor((T0 - days * DAY) / DAY) * DAY;

type Tick = { loader: ReturnType<typeof createHistoryLoader>; assembled?: ReturnType<ReturnType<typeof createHistoryLoader>["assemble"]> };
/** One attempt as the service makes it: cutoff a settle lag behind now; returns the loader and its assembly (undefined when the budget stopped it). */
async function tick(store: Store, world: { runs: Run[] }, options: { start: number; log?: string[]; meter?: ReturnType<typeof createMeter>; budget?: HistoryBudget; reservation?: number; published?: { rows: Run[]; since: number; until: number }; revalidate?: boolean }): Promise<Tick> {
  const loader = createHistoryLoader({
    repository: "acme/widgets", request: createListing(world, { log: options.log, meter: options.meter }), store, start: options.start, end: Date.now() - SETTLE,
    previous: options.published?.rows, coverage: options.published && { since: options.published.since, until: options.published.until }, budget: options.budget ?? options.meter?.budget, reservation: options.reservation,
  });
  try { await loader.run(); } catch (error) { if (error instanceof QuotaDeferred) return { loader }; throw error; }
  let assembled;
  try { assembled = loader.assemble(); } catch (error) {
    const leaves = store.list(options.start, Date.now()).leaves;
    const gaps = gridCells(options.start, Date.now() - SETTLE, Date.now()).filter(([from, to]) => !cover(leaves, from, Math.min(to, Date.now() - SETTLE)).covered).map(([from, to]) => `${new Date(from).toISOString()}..${new Date(to).toISOString()}`);
    throw new Error(`${(error as Error).message} at ${new Date().toISOString()}; uncovered ${gaps.join(", ")}`);
  }
  if (options.revalidate) await loader.revalidate();
  return { loader, assembled };
}
const cutoffNow = () => Date.now() - SETTLE;
const idsBefore = (runs: Run[], cutoff: number, start = 0) => runs.filter((run) => { const time = Date.parse(run.created_at); return time >= start && time <= cutoff; }).map((run) => run.id).sort((a, b) => a - b);
const sorted = (rows: Map<number, Run>) => [...rows.keys()].sort((a, b) => a - b);

test("an inconsistent optional read does not spend the tail reservation on its retry", async () => {
  const f = fixture(), store = f.store(), start = Math.floor(T0 / HOUR) * HOUR - 4 * HOUR, finish = start + HOUR - 1;
  const world = { runs: Array.from({ length: 300 }, (_, i) => runAt(i + 1, start + i * 1000)) };
  const meter = createMeter(7, Date.now), listing = createListing(world, { meter });
  let calls = 0;
  try {
    store.putLeaf(start, finish, T0 - 2 * HOUR, finish, world.runs);
    const loader = createHistoryLoader({ repository: "acme/widgets", store, start, end: finish, budget: meter.budget, reservation: 3,
      request: async (path, ...args) => { const result = await listing(path, ...args); calls++; if (pageOf(path) === 2) return { ...result, body: { ...result.body as object, total_count: 301 } }; return result; } });
    await loader.revalidate();
    expect(calls).toBe(3);
    expect(meter.budget.fits(3)).toBe(true);
    expect(store.rows(start, finish)).toHaveLength(300);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("forced refresh reads a recent closed cell again before assembly", async () => {
  const f = fixture(), store = f.store(), start = T0 - 4 * HOUR;
  const world = { runs: [runAt(1, T0 - 2 * HOUR)] };
  try {
    const initial = createHistoryLoader({ repository: "acme/widgets", request: createListing(world), store, start, end: T0 - SETTLE });
    await initial.run();
    expect(initial.assemble().rows.get(1)?.conclusion).toBe("success");
    world.runs[0] = runAt(1, T0 - 2 * HOUR, "failure");
    advance(300_000);
    const forced = createHistoryLoader({ repository: "acme/widgets", request: createListing(world), store, start, end: Date.now() - SETTLE, forceRecent: true });
    await forced.run();
    expect(forced.assemble().rows.get(1)?.conclusion).toBe("failure");
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a finished run joins the history without a read of its cell, and never replaces a later attempt the listing holds", async () => {
  const f = fixture(), store = f.store(), start = T0 - 4 * HOUR;
  const world = { runs: [{ ...runAt(1, T0 - 2 * HOUR), run_attempt: 2 }] }, log: string[] = [];
  const finished = new Map([
    [1, { ...runAt(1, T0 - 2 * HOUR, "failure"), run_attempt: 1 }],
    [2, runAt(2, T0 - 2 * HOUR, "failure")],
    [3, runAt(3, start - HOUR)],
  ]);
  try {
    const loader = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log }), store, start, end: T0 - SETTLE, finished });
    // The poll saw them finish after the cells were read.
    const seen = [...finished];
    finished.clear();
    await loader.run();
    for (const [id, row] of seen) finished.set(id, row);
    const sends = log.length, rows = loader.assemble().rows;
    expect(sorted(rows)).toEqual([1, 2]);
    expect(rows.get(1)?.conclusion).toBe("success");
    expect(log).toHaveLength(sends);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("the grid never depends on now: cells of one cycle are the cells of the next, and zones move by whole days only", () => {
  expect(splitPoint(0, 5000)).toBe(2000);
  expect(splitPoint(500, 1500)).toBeNull();
  const start = startOf(20);
  const first = gridCells(start, T0 - SETTLE, T0), later = gridCells(start, T0 + 17 * 60_000 - SETTLE, T0 + 17 * 60_000);
  expect(later.slice(0, first.length)).toEqual(first);
  for (let index = 1; index < first.length; index++) expect(first[index]![0]).toBe(first[index - 1]![1] + 1);
  const { hours, weeks } = gridZones(T0);
  expect(hours % DAY).toBe(0);
  expect(weeks % (7 * DAY)).toBe(0);
  expect(hours).toBeLessThanOrEqual(T0 - 48 * HOUR);
  expect(hours).toBeGreaterThan(T0 - 72 * HOUR - 1);
  // The last two to three days are hours, the open week days, older weeks.
  expect(first.filter(([from, to]) => to - from + 1 === HOUR).length).toBeGreaterThanOrEqual(48);
  expect(first.at(-1)).toEqual([Math.floor(T0 / HOUR) * HOUR, Math.floor(T0 / HOUR) * HOUR + HOUR - 1]);
  expect(first.some(([from, to]) => to - from + 1 === DAY)).toBe(true);
  // A day later the same instants are the same cells, only the oldest hours have rolled into a day.
  const next = gridCells(start, T0 + DAY - SETTLE, T0 + DAY);
  for (const cell of first.filter(([from]) => from >= hours + DAY)) expect(next).toContainEqual(cell);
});

test("coverage is what the reads attest, bounded by the settle lag, and the freshest read wins where they overlap", () => {
  const meta = (start: number, finish: number, checkedAt: number, attestedEnd?: number) => ({ start, finish, checkedAt, attestedEnd });
  // A leaf only vouches for what its read attested: the open cell attested to 5999 does not cover 6000.
  expect(cover([meta(0, 9999, 1, 5999)], 0, 5999).covered).toBe(true);
  expect(cover([meta(0, 9999, 1, 5999)], 0, 6000).covered).toBe(false);
  const leaves = [meta(0, 999, 10), meta(1999, 4999, 5), meta(5000, 8999, 7)];
  expect(cover(leaves, 0, 8999)).toMatchObject({ covered: true, oldest: 5 });
  expect(cover(leaves, 0, 9000).covered).toBe(false);
  // A gap wider than a second (created times have second resolution) is not covered.
  expect(cover([meta(0, 999, 1), meta(3000, 5000, 1)], 0, 5000).covered).toBe(false);
  expect(cover([meta(500, 999, 1)], 0, 999).covered).toBe(false);
  expect(cover([meta(0, 100_000, 3)], 1000, 2000)).toMatchObject({ covered: true, oldest: 3 });
  // A fresher partial read claims only what it attests: the older read serves the rest, and an older leaf's run a fresher read no longer lists is gone where the fresher one looked.
  const old = meta(0, 9999, 1), fresh = meta(0, 9999, 9, 4999);
  expect(cover([old, fresh], 0, 4999)).toMatchObject({ used: [{ checkedAt: 9, visible: [[0, 4999]] }] });
  expect(cover([old, fresh], 0, 9999)).toMatchObject({ oldest: 1, used: [{ checkedAt: 9, visible: [[0, 4999]] }, { checkedAt: 1, visible: [[5000, 9999]] }] });
  expect(reach(fresh)).toBe(4999);
});

test("the recheck bound follows the age of the cell end: recent cells are read again often, old ones rarely", () => {
  const now = T0;
  expect(recheckBounds(2 * HOUR)).toEqual({ due: HOUR, mandatory: 4 * HOUR });
  expect(recheckBounds(10 * HOUR).due).toBe(6 * HOUR);
  expect(recheckBounds(3 * DAY).due).toBeGreaterThan(recheckBounds(10 * HOUR).due - 1);
  expect(recheckBounds(30 * DAY).due).toBe(24 * HOUR);
  // Monotone: an older cell never has a shorter bound than a younger one.
  let before = recheckBounds(0);
  for (const age of [HOUR, 5 * HOUR, 7 * HOUR, DAY, 3 * DAY, 6 * DAY, 8 * DAY, 90 * DAY]) { const bounds = recheckBounds(age); expect(bounds.due).toBeGreaterThanOrEqual(before.due); expect(bounds.mandatory).toBeGreaterThanOrEqual(before.mandatory); before = bounds; }
  expect(classify(now, now - 2 * HOUR, now - 30 * 60_000)).toBe("fresh");
  expect(classify(now, now - 2 * HOUR, now - 2 * HOUR)).toBe("stale-ok");
  expect(classify(now, now - 2 * HOUR, now - 5 * HOUR)).toBe("must-load");
  expect(classify(now, now - 20 * HOUR, now - 5 * HOUR)).toBe("fresh");
  expect(classify(now, now - 20 * HOUR, now - 7 * HOUR)).toBe("stale-ok");
});

test("an open cell is requested under its fixed end (even in the future), attests only to the read instant minus the settle lag, and runs created after the read are not returned", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(3), log: string[] = [];
    // A run created 10 minutes after the read instant exists in the world but not at the read.
    const world = { runs: [...steady(T0 - 3 * DAY, 48, 3), runAt(900_001, T0 + 10 * 60_000)] };
    const result = await tick(store, world, { start, log });
    const hourEnd = Math.floor(T0 / HOUR) * HOUR + HOUR - 1;
    expect(log.some((path) => createdOf(path)[1] === hourEnd && createdOf(path)[1] > Date.now())).toBe(true);
    expect(result.assembled!.rows.has(900_001)).toBe(false);
    const open = store.list(start, T0).leaves.find((leaf) => leaf.finish === hourEnd)!;
    expect(open.attestedEnd).toBe(T0 - SETTLE);
    expect(sorted(result.assembled!.rows)).toEqual(idsBefore(world.runs, T0 - SETTLE, start).filter((id) => id <= 900_000));
    // A cell whose end the read has passed (by the settle lag) attests its end.
    const closed = store.list(start, T0).leaves.filter((leaf) => leaf.finish < Date.now() - SETTLE);
    expect(closed.length).toBeGreaterThan(0);
    for (const leaf of closed) expect(leaf.attestedEnd).toBe(leaf.finish);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a re-read replaces the cell's row in place: one row per cell however many cycles, and bounds that repeat", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(3), world = { runs: steady(T0 - 3 * DAY, 96, 3) };
    const bounds = new Set<string>();
    for (let cycle = 0; cycle < 8; cycle++) {
      if (cycle) advance(5 * 60_000);
      const log: string[] = [];
      const result = await tick(store, world, { start, log });
      expect(result.assembled).toBeDefined();
      for (const leaf of store.list(start, Date.now()).leaves) bounds.add(`${leaf.start}-${leaf.finish}`);
      const rows = store.list(start, Date.now()).leaves.map((leaf) => `${leaf.start}-${leaf.finish}`);
      expect(new Set(rows).size).toBe(rows.length);
    }
    // 40 minutes passed inside two hours: at most the open hour, the next one and the hours before them were ever keyed.
    const openHours = [...bounds].filter((id) => Number(id.split("-")[1]) >= T0 - HOUR);
    expect(openHours.length).toBeLessThanOrEqual(3);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a dense cell is cut at the grid midpoint on every cycle: ranges requested on different cycles never overlap partially, and a closed half is not read again", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(2);
    // 800 runs inside the open hour (the hour of T0 is 12:00-13:00; the first of them are before now).
    const hourStart = Math.floor(T0 / HOUR) * HOUR;
    const world = { runs: [...steady(T0 - 2 * DAY, 24, 2), ...Array.from({ length: 800 }, (_, index) => runAt(10_000 + index, hourStart + index * 4_500))] };
    const ranges: [number, number][] = [], perCycle: string[][] = [];
    for (let cycle = 0; cycle < 6; cycle++) {
      if (cycle) advance(5 * 60_000);
      const log: string[] = [];
      const result = await tick(store, world, { start, log });
      expect(result.assembled, `cycle ${cycle}`).toBeDefined();
      expect(sorted(result.assembled!.rows)).toEqual(idsBefore(world.runs, cutoffNow(), start));
      perCycle.push(log);
      for (const path of log) ranges.push(createdOf(path));
    }
    // Laminar: any two requested ranges are disjoint, equal or nested, so a cut never moves.
    for (const a of ranges) for (const b of ranges) {
      const disjoint = a[1] < b[0] || b[1] < a[0], nested = (a[0] <= b[0] && b[1] <= a[1]) || (b[0] <= a[0] && a[1] <= b[1]);
      expect(disjoint || nested, `${a} vs ${b}`).toBe(true);
    }
    // Once a left half is complete (closed) it is not probed again.
    const closedProbes = perCycle.flat().filter((path) => pageOf(path) === 1).map((path) => createdOf(path)).filter(([from, to]) => to <= T0 - SETTLE - 1 && to - from < HOUR);
    expect(new Set(closedProbes.map((range) => range.join())).size).toBe(closedProbes.length);
    for (const cycle of perCycle.slice(1)) expect(cycle.length).toBeLessThanOrEqual(12);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a history larger than one cycle's budget reaches a complete snapshot over several cycles without asking for a loaded cell again", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(21), world = { runs: steady(T0 - 25 * DAY, 400, 26) };
    const first = new Map<string, number>();
    let assembled: Awaited<ReturnType<typeof tick>>["assembled"], cycles = 0;
    const tailFrom = gridZones(T0).hours;
    for (; cycles < 80 && !assembled; cycles++) {
      if (cycles) advance(5 * 60_000);
      const left = { n: 24 };
      const budget: HistoryBudget = { fits: (sends) => left.n >= sends, freeAt: () => Date.now() + HOUR };
      const log: string[] = [];
      const listing = createListing(world, { log, onSend: () => { left.n--; } });
      const loader = createHistoryLoader({ repository: "acme/widgets", request: listing, store, start, end: Date.now() - SETTLE, budget });
      try { await loader.run(); assembled = loader.assemble(); } catch (error) { if (!(error instanceof QuotaDeferred)) throw error; }
      for (const path of log) first.set(path, (first.get(path) ?? 0) + 1);
    }
    expect(assembled).toBeDefined();
    expect(cycles).toBeGreaterThan(2);
    expect(cycles).toBeLessThan(40);
    // Only cells of the open tail (the open hour, read on every cycle by design) are ever asked twice; a closed cell was loaded once.
    for (const [path, count] of first) if (count > 1) expect(createdOf(path)[1], path).toBeGreaterThan(Date.now() - 6 * HOUR);
    expect(sorted(assembled!.rows)).toEqual(idsBefore(world.runs, cutoffNow(), start));
    void tailFrom;
  } finally { await f.harness.lifecycle.dispose(); }
});

test("the cycle that starts on the top of the hour includes a run created just before it: the closing read comes first and attests through the cutoff", async () => {
  for (const dense of [false, true]) {
    const f = fixture();
    try {
      // 00:55 -> 01:00 -> 01:05 -> 01:10
      const day = Math.floor(T0 / DAY) * DAY, midnight = day + DAY;
      const hourStart = midnight, base = steady(day - 2 * DAY, 24, 3);
      const filler = dense ? Array.from({ length: 400 }, (_, index) => runAt(50_000 + index, hourStart - HOUR + index * 8_500)) : [];
      const late = runAt(777_777, hourStart - 3 * 60_000);
      const world = { runs: [...base.filter((run) => Date.parse(run.created_at) < midnight), ...filler, late] };
      const store = f.store(), start = day - 2 * DAY;
      vi.setSystemTime(hourStart - 5 * 60_000);
      const lateAt = Date.parse(late.created_at);
      await tick(store, world, { start });
      vi.setSystemTime(hourStart);
      const log: string[] = [];
      const result = await tick(store, world, { start, log });
      // The cutoff of this cycle is 23:59; the run at 23:57 is in the snapshot, found by the closing read of the hour cell that just ended.
      expect(lateAt).toBeLessThanOrEqual(Date.now() - SETTLE);
      expect(result.assembled!.rows.has(777_777), `dense ${dense}`).toBe(true);
      // The new hour starts after the cutoff: nothing of it is requested yet.
      expect(log.every((path) => createdOf(path)[0] < hourStart)).toBe(true);
      // The closing hour is read again first among the tail reads, and that read attests only to the cutoff, not its end.
      const closing = store.list(start, hourStart).leaves.filter((leaf) => leaf.finish >= hourStart - 1 && leaf.start >= hourStart - HOUR);
      expect(closing.length).toBeGreaterThan(0);
      for (const leaf of closing) expect(leaf.attestedEnd).toBeLessThan(leaf.finish);
      // 5 minutes later the cell is read once more and attests its end; the cycle after that does not read it again.
      advance(5 * 60_000);
      const again: string[] = [];
      await tick(store, world, { start, log: again });
      expect(again.some((path) => createdOf(path)[1] === hourStart - 1)).toBe(true);
      for (const leaf of store.list(start, hourStart).leaves.filter((item) => item.finish === hourStart - 1 || (item.start >= hourStart - HOUR && item.finish < hourStart))) expect(leaf.attestedEnd).toBe(leaf.finish);
      advance(5 * 60_000);
      const settled: string[] = [];
      await tick(store, world, { start, log: settled });
      expect(settled.some((path) => createdOf(path)[1] < hourStart && createdOf(path)[0] >= hourStart - HOUR)).toBe(false);
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

test("a split across a quota pause leaves no gap and no duplicate rows: halves already read are reused when the pause ends", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(2);
    const hourStart = Math.floor(T0 / HOUR) * HOUR - HOUR;   // a closed, dense hour
    const dense = Array.from({ length: 1200 }, (_, index) => runAt(10_000 + index, hourStart + index * 2_900));
    const world = { runs: [...steady(T0 - 2 * DAY, 24, 2), ...dense] };
    const seen = new Map<string, number>();
    let assembled: Awaited<ReturnType<typeof tick>>["assembled"];
    // Four sends a cycle: one unit per cycle, the hour is cut over several pauses.
    for (let cycle = 0; cycle < 120 && !assembled; cycle++) {
      advance(60_000);
      const left = { n: 4 }, log: string[] = [];
      const loader = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log, onSend: () => { left.n--; } }), store, start, end: Date.now() - SETTLE, budget: { fits: (n) => left.n >= n, freeAt: () => Date.now() + HOUR } });
      try { await loader.run(); assembled = loader.assemble(); } catch (error) { if (!(error instanceof QuotaDeferred)) throw error; }
      for (const path of log) seen.set(path, (seen.get(path) ?? 0) + 1);
      const rows = store.list(start, Date.now()).leaves.map((leaf) => `${leaf.start}-${leaf.finish}`);
      expect(new Set(rows).size).toBe(rows.length);
    }
    expect(assembled).toBeDefined();
    expect(sorted(assembled!.rows)).toEqual(idsBefore(world.runs, cutoffNow(), start));
    // A marker the loader wrote is never probed again, and only open-tail cells repeat.
    for (const [path, count] of seen) if (count > 1) expect(createdOf(path)[1], path).toBeGreaterThan(Date.now() - 6 * HOUR);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("an open dense cell cut by a pause that lasts past the end of its hour leaves no gap and no duplicate rows: the halves read before are reused, the rest is read once the pause ends", async () => {
  const f = fixture();
  try {
    const store = f.store(), day = Math.floor(T0 / DAY) * DAY, midnight = day + DAY, start = day - 2 * DAY;
    const hourStart = midnight - HOUR;
    // 900 runs in the hour that ends at midnight, read at 23:50 with room for one unit only, and again after the hour ended.
    const dense = Array.from({ length: 900 }, (_, index) => runAt(10_000 + index, hourStart + index * 3_900));
    const world = { runs: [...steady(day - 2 * DAY, 24, 3).filter((run) => Date.parse(run.created_at) < hourStart), ...dense] };
    vi.setSystemTime(hourStart - 5 * 60_000);
    await tick(store, world, { start });
    vi.setSystemTime(midnight - 10 * 60_000);
    const left = { n: 5 };
    const cut = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { onSend: () => { left.n--; } }), store, start, end: Date.now() - SETTLE, budget: { fits: (n) => left.n >= n, freeAt: () => Date.now() + HOUR } });
    await expect(cut.run()).rejects.toBeInstanceOf(QuotaDeferred);
    const split = store.list(start, midnight).splits;
    expect(split.size).toBeGreaterThan(0);
    // The pause lasts past the cell boundary: the first cycle after it is at 00:20, the hour is closed and the next one has runs.
    const after = [...world.runs, ...Array.from({ length: 40 }, (_, index) => runAt(50_000 + index, midnight + index * 20_000))];
    world.runs = after;
    vi.setSystemTime(midnight + 20 * 60_000);
    const log: string[] = [];
    const result = await tick(store, world, { start, log });
    expect(result.assembled).toBeDefined();
    expect(sorted(result.assembled!.rows)).toEqual(idsBefore(world.runs, cutoffNow(), start));
    const rows = store.list(start, Date.now()).leaves.map((leaf) => `${leaf.start}-${leaf.finish}`);
    expect(new Set(rows).size).toBe(rows.length);
    // No leaf of the dense hour is stored twice under different bounds that overlap: the leaves of the hour tile it.
    const tiles = store.list(hourStart, midnight - 1).leaves.filter((leaf) => leaf.start >= hourStart && leaf.finish <= midnight - 1).sort((a, b) => a.start - b.start);
    for (let index = 1; index < tiles.length; index++) expect(tiles[index]!.start).toBeGreaterThan(tiles[index - 1]!.finish);
    // A marker found before the pause is not probed again, and a half that was complete is not read again.
    for (const id of split) expect(log.some((path) => { const [from, to] = createdOf(path); return `${from}-${to}` === id; })).toBe(false);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("hours roll into a day and days into a week locally: no request, no gap, rows stay bounded over eight weeks, and the runs stay the same", async () => {
  const f = fixture();
  try {
    const store = f.store(), world = { runs: [] as Run[] };
    const first = Math.floor(T0 / DAY) * DAY - 10 * DAY, last = first + 56 * DAY;
    // ~40 runs a day, ids increasing with time; the world grows as the clock advances (runs created after the read are never returned).
    world.runs = steady(first, 40, 70);
    vi.setSystemTime(first + 10 * DAY);
    let peak = 0, compactedTicks = 0;
    for (let at = first + 10 * DAY; at < last; at += 6 * HOUR) {
      vi.setSystemTime(at);
      const start = Math.floor((at - 30 * DAY) / DAY) * DAY;
      const log: string[] = [];
      const before = store.list(0, at).leaves.length;
      const result = await tick(store, world, { start, log, revalidate: false });
      expect(result.assembled, new Date(at).toISOString()).toBeDefined();
      expect(sorted(result.assembled!.rows)).toEqual(idsBefore(world.runs, at - SETTLE, start));
      const after = store.list(0, at).leaves.length;
      peak = Math.max(peak, after);
      // A tick that only rolled cells over reads only what is missing or past its bound: compaction itself sends nothing.
      if (after < before) { compactedTicks++; expect(log.every((path) => createdOf(path)[1] > at - 3 * DAY || createdOf(path)[1] - createdOf(path)[0] >= HOUR)).toBe(true); }
      pruneSegments(f.database, { now: at });
    }
    expect(compactedTicks).toBeGreaterThan(5);
    // 30 days of history: about five week cells, a week of days and three days of hours, plus the open ones: far below one row per hour.
    expect(peak).toBeLessThan(110);
  } finally { await f.harness.lifecycle.dispose(); }
}, 30_000);

/** Day cell with 480 runs compacted from its hours, ready for a recheck that must read it in leaves. */
async function compactedDay(f: Fixture) {
  const store = f.store(), day0 = Math.floor(T0 / DAY) * DAY - 3 * DAY;
  const world = { runs: steady(day0 - 2 * DAY, 480, 9) }, start = day0 - 2 * DAY;
  for (let at = day0 - 2 * DAY + 6 * HOUR; at <= T0; at += 6 * HOUR) { vi.setSystemTime(at); await tick(store, world, { start }); }
  const parent = store.list(start, T0).leaves.find((leaf) => leaf.start === day0 && leaf.finish === day0 + DAY - 1);
  return { store, world, start, day0, parent };
}

test("a compacted cell above the leaf size is read again in leaves beside its own row: an interrupted recheck keeps coverage, and what was loaded is reused", async () => {
  const f = fixture();
  try {
    const { store, world, start, day0, parent } = await compactedDay(f);
    expect(parent, "the day was compacted").toBeDefined();
    expect(parent!.total).toBeGreaterThan(LEAF_MAX);
    // Make it due (past 12 hours since its check, inside its 36-hour bound): everything mandatory is read first, then only the rechecks remain.
    advance(14 * HOUR);
    await tick(store, world, { start });
    let halfDone = false;
    for (let cycle = 0; cycle < 40; cycle++) {
      const left = { n: 9 }, log: string[] = [];
      const loader = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log, onSend: () => { left.n--; } }), store, start, end: Date.now() - SETTLE, budget: { fits: (n) => left.n >= n, freeAt: () => Date.now() + HOUR }, revalidateUnits: 1 });
      await loader.run();
      await loader.revalidate();
      // Whatever was interrupted, the history is still assembled from what is stored.
      const reloaded = createHistoryLoader({ repository: "acme/widgets", request: createListing(world), store, start, end: Date.now() - SETTLE });
      const assembled = reloaded.assemble();
      expect(sorted(assembled.rows)).toEqual(idsBefore(world.runs, Date.now() - SETTLE, start));
      const rows = store.list(start, Date.now()).leaves.filter((leaf) => leaf.start >= day0 && leaf.finish < day0 + DAY);
      if (rows.some((leaf) => leaf.finish < day0 + DAY - 1)) halfDone = true;
      if (!store.list(start, Date.now()).leaves.some((leaf) => leaf.start === day0 && leaf.finish === day0 + DAY - 1) && halfDone) break;
      advance(60_000);
    }
    expect(halfDone).toBe(true);
    // Replaced: the old row went once the new leaves attested its whole range.
    expect(store.list(start, Date.now()).leaves.some((leaf) => leaf.start === day0 && leaf.finish === day0 + DAY - 1)).toBe(false);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a cell backed by the published history is read again beside its row, and the published rows keep serving until its leaves attest it", async () => {
  const f = fixture();
  try {
    const { store, world, start, day0 } = await compactedDay(f);
    const loader = createHistoryLoader({ repository: "acme/widgets", request: createListing(world), store, start, end: Date.now() - SETTLE });
    const rows = [...loader.assemble().rows.values()];
    store.published(start, Date.now() - SETTLE);
    expect(store.list(start, Date.now()).leaves.every((leaf) => !leaf.stored || leaf.start < start)).toBe(true);
    advance(14 * HOUR);
    const coverage = { since: start, until: Date.now() - 14 * HOUR - SETTLE };
    await tick(store, world, { start, published: { rows, since: coverage.since, until: coverage.until } });
    let done = false;
    for (let cycle = 0; cycle < 40 && !done; cycle++) {
      const left = { n: 9 }, log: string[] = [];
      const loader2 = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log, onSend: () => { left.n--; } }), store, start, end: Date.now() - SETTLE, previous: rows, coverage, budget: { fits: (n) => left.n >= n, freeAt: () => Date.now() + HOUR }, revalidateUnits: 1 });
      await loader2.run(); await loader2.revalidate();
      const assembled = createHistoryLoader({ repository: "acme/widgets", request: createListing(world), store, start, end: Date.now() - SETTLE, previous: rows, coverage }).assemble();
      expect(sorted(assembled.rows).filter((id) => world.runs[id - 1] && Date.parse(world.runs[id - 1]!.created_at) < Date.now() - 2 * DAY)).toEqual(idsBefore(world.runs, Date.now() - 2 * DAY - 1, start));
      done = !store.list(start, Date.now()).leaves.some((leaf) => leaf.start === day0 && leaf.finish === day0 + DAY - 1);
      advance(60_000);
    }
    void day0;
    expect(done).toBe(true);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a due full read sees what a first-page check cannot: a changed conclusion on a later page, and a late completion cancelled by a deletion", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(2);
    const hourStart = Math.floor(T0 / HOUR) * HOUR - 3 * HOUR;   // closed 2 h ago: due after an hour
    const inHour = Array.from({ length: 250 }, (_, index) => runAt(1_000 + index, hourStart + 30_000 + index * 13_000));
    const world = { runs: [...steady(T0 - 2 * DAY, 24, 2).filter((run) => Date.parse(run.created_at) < hourStart || Date.parse(run.created_at) >= hourStart + HOUR), ...inHour] };
    advance(0);
    await tick(store, world, { start });
    // An hour later the page-1 listing and the count are unchanged: a run on page 3 changed its conclusion, another completed while a different one was deleted.
    advance(70 * 60_000);
    const byId = new Map(world.runs.map((run) => [run.id, run]));
    byId.set(1_000, { ...byId.get(1_000)!, conclusion: "failure" });   // oldest run: last page (listing is newest first)
    const gone = world.runs.splice(world.runs.findIndex((run) => run.id === 1_100), 1)[0]!;
    world.runs = world.runs.map((run) => byId.get(run.id) ?? run);
    world.runs.push(runAt(1_900, hourStart + 40 * 60_000));   // completed later: same total_count as before
    const log: string[] = [];
    const loader = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log }), store, start, end: Date.now() - SETTLE });
    await loader.run();
    expect(loader.assemble().rows.get(1_000)?.conclusion).toBe("success");   // not read yet: inside its bound, fresh enough to publish
    await loader.revalidate();
    const after = loader.assemble();
    expect(after.rows.get(1_000)?.conclusion).toBe("failure");
    expect(after.rows.has(gone.id)).toBe(false);
    expect(after.rows.has(1_900)).toBe(true);
    // All three pages of the cell were read, not only the first.
    expect(log.filter((path) => createdOf(path)[0] === hourStart).map(pageOf).sort()).toEqual([1, 2, 3]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("deferrable rechecks stop at the reservation and at the per-cycle cap, oldest due first; mandatory work is not held back by either", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(3), world = { runs: steady(T0 - 3 * DAY, 96, 3) };
    await tick(store, world, { start });
    advance(3 * HOUR);
    // Everything in the last hours is past its one-hour bound now: lots of due cells.
    const meter = createMeter(40, Date.now);
    const log: string[] = [];
    const reserved = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log, meter }), store, start, end: Date.now() - SETTLE, budget: meter.budget, reservation: 38, revalidateUnits: 100 });
    await reserved.run();
    const mandatory = log.length;
    expect(mandatory).toBeGreaterThan(0);
    await reserved.revalidate();
    // Room for 40 sends, 38 reserved: nothing deferrable fits after the mandatory reads.
    expect(log.length).toBe(mandatory);
    const free = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log, meter: createMeter(400, Date.now) }), store, start, end: Date.now() - SETTLE, budget: createMeter(400, Date.now).budget, reservation: 0, revalidateUnits: 2 });
    const before = log.length;
    await free.revalidate();
    // Two units at most, each of one leaf here.
    expect(log.length - before).toBeLessThanOrEqual(2 * 3);
    expect(log.length - before).toBeGreaterThan(0);
    // The oldest due read first.
    const reads = log.slice(before).filter((path) => pageOf(path) === 1).map((path) => createdOf(path)[0]);
    expect(reads).toEqual([...reads].sort((a, b) => a - b));
  } finally { await f.harness.lifecycle.dispose(); }
});

test("a rolling quota below the reservation and above one unit still catches up: each cycle loads what fits, loaded leaves are not asked again, and a unit larger than the budget is reported", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(9), world = { runs: steady(T0 - 12 * DAY, 250, 12) };
    expect((await tick(store, world, { start })).assembled).toBeDefined();
    // Several closed cells go missing (a pause, a pruned store): the catch-up has to load them with a budget that holds one unit at a time.
    const gone = (f.database.prepare("SELECT start, finish FROM ci_history_cells WHERE kind = 'leaf' AND finish < ? ORDER BY start DESC LIMIT 4").all(T0 - 4 * DAY) as { start: number; finish: number }[]);
    for (const row of gone) f.database.prepare("DELETE FROM ci_history_cells WHERE start = ? AND finish = ?").run(row.start, row.finish);
    expect(gone.length).toBe(4);
    // Capacity 7: one unit (up to 4 sends) fits when 3 or fewer were sent in the last hour; the reservation (12, capped at 3) must not hold mandatory units back.
    const meter = createMeter(7, Date.now), seen = new Map<string, number>();
    let assembled: Awaited<ReturnType<typeof tick>>["assembled"], cycles = 0;
    for (; cycles < 400 && !assembled; cycles++) {
      advance(5 * 60_000);
      const log: string[] = [];
      const result = await tick(store, world, { start, log, meter, reservation: Math.min(12, Math.floor(7 / 2)) });
      assembled = result.assembled;
      for (const path of log) seen.set(path, (seen.get(path) ?? 0) + 1);
    }
    expect(assembled, `after ${cycles} cycles`).toBeDefined();
    for (const [path, count] of seen) if (count > 1) expect(createdOf(path)[1], path).toBeGreaterThan(Date.now() - 6 * HOUR);
    expect(sorted(assembled!.rows)).toEqual(idsBefore(world.runs, cutoffNow(), start));
    // A budget that can never hold one unit says so with an unbounded wait and sends nothing.
    const none = createMeter(3, Date.now), log: string[] = [];
    const empty = fixture();
    try {
      const loader = createHistoryLoader({ repository: "acme/widgets", request: createListing(world, { log, meter: none }), store: empty.store(), start, end: Date.now() - SETTLE, budget: none.budget });
      await expect(loader.run()).rejects.toSatisfy((error: QuotaDeferred) => error instanceof QuotaDeferred && error.pause.until > Date.now() + 365 * DAY);
      expect(log).toEqual([]);
    } finally { await empty.harness.lifecycle.dispose(); }
  } finally { await f.harness.lifecycle.dispose(); }
});

test("when GitHub refuses a range that ends in the future, the open cell is requested up to the read instant with the same identity and attestation", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(2), world = { runs: steady(T0 - 2 * DAY, 48, 2) }, log: string[] = [];
    const inner = createListing(world, { log });
    const hourEnd = Math.floor(T0 / HOUR) * HOUR + HOUR - 1;
    const request: typeof inner = async (path, init, options) => {
      if (createdOf(path)[1] > Date.now()) throw new Error("GitHub returned 422. Try again at the next refresh.");
      return inner(path, init, options);
    };
    const loader = createHistoryLoader({ repository: "acme/widgets", request, store, start, end: Date.now() - SETTLE });
    await loader.run();
    const result = loader.assemble();
    expect(sorted(result.rows)).toEqual(idsBefore(world.runs, cutoffNow(), start));
    const open = store.list(start, T0).leaves.find((leaf) => leaf.finish === hourEnd)!;
    expect(open).toBeDefined();
    expect(open.attestedEnd).toBe(T0 - SETTLE);
    expect(log.some((path) => createdOf(path)[1] === Math.floor(T0 / 1000) * 1000)).toBe(true);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("leaves of different repositories and configurations do not take each other's coverage; housekeeping prunes unconfigured repositories and unusable pieces", async () => {
  const f = fixture();
  try {
    const store = f.store(), start = startOf(5), world = { runs: steady(T0 - 8 * DAY, 100, 8) };
    expect((await tick(store, world, { start })).assembled).toBeDefined();
    expect(f.store("acme/other").list(start, Date.now()).leaves).toEqual([]);
    expect(f.store("acme/widgets", "other").list(start, Date.now()).leaves).toEqual([]);
    const all = store.list(start, Date.now()).leaves.length;
    // Publishing nulls only what the published history holds; coverage that no longer holds a piece drops it.
    store.published(start, Date.now() - SETTLE);
    expect(store.list(start, Date.now()).leaves.length).toBe(all);
    store.dropUncovered({ since: Date.now() - DAY, until: Date.now() });
    expect(store.list(start, Date.now()).leaves.filter((leaf) => !leaf.stored).every((leaf) => leaf.start >= Date.now() - DAY)).toBe(true);
    pruneSegments(f.database, { active: ["acme/other"] });
    expect(store.list(start, Date.now()).leaves).toEqual([]);
  } finally { await f.harness.lifecycle.dispose(); }
});

test("an unsplittable dense cell records its true cost and does not waste probes", async () => {
  const f = fixture(), store = f.store();
  const second = Math.floor((T0 - 4 * HOUR) / HOUR) * HOUR;
  const world = { runs: Array.from({ length: 701 }, (_, i) => runAt(i + 1, second)) };
  let finish = second + HOUR - 1;
  while (splitPoint(second, finish) !== null) {
    store.putSplit(second, finish, 701, T0);
    finish = splitPoint(second, finish)!;
  }
  let sent = 0, capacity = 7, free = 7;
  const listing = createListing(world);
  const request: typeof listing = async (...args) => { sent++; free--; return listing(...args); };
  const budget: HistoryBudget = { capacity: () => capacity, fits: (n) => n <= free, freeAt: (n) => n <= free ? Date.now() : Date.now() + HOUR };
  const loader = (forced = false) => createHistoryLoader({ repository: "acme/widgets", store, start: second, end: second, request, budget: forced ? undefined : budget });
  try {
    await expect(loader().run()).rejects.toMatchObject({ pause: { reason: "capacity" } });
    expect(sent).toBe(1);
    free = 7;
    await expect(loader().run()).rejects.toMatchObject({ pause: { reason: "capacity" } });
    expect(sent).toBe(1);
    capacity = 8; free = 4;
    await expect(loader().run()).rejects.toMatchObject({ pause: { reason: "live-headroom" } });
    expect(sent).toBe(1);
    free = 8;
    await loader().run();
    expect(sent).toBe(9);
    expect(store.list(second, second).costs.size).toBe(0);
    f.database.prepare("DELETE FROM ci_history_cells WHERE kind = 'leaf'").run();
    store.putCost(second, finish, 701, T0);
    free = 0;
    await loader(true).run();
    expect(sent).toBe(17);
    expect(store.list(second, second).costs.size).toBe(0);
    store.putCost(second, finish, 701, T0);
    store.clear();
    expect(store.list(second, second).costs.size).toBe(0);
  } finally { await f.harness.lifecycle.dispose(); }
});


test("optional HTTP retries keep the next tail reservation free on every send", async () => {
  vi.useFakeTimers(); vi.setSystemTime(T0);
  const f = fixture(), store = f.store(), start = Math.floor(T0 / HOUR) * HOUR - 4 * HOUR, finish = start + HOUR - 1;
  const rows = Array.from({ length: 250 }, (_, i) => runAt(i + 1, start + i * 1000));
  const token = "example-token", credential = createHash("sha256").update(token).digest("hex");
  f.database.exec(quotaMigrations.join(";"));
  f.database.prepare("INSERT INTO github_core_quota VALUES (?, ?, ?, ?)").run(credential, 165, 165, T0 + HOUR);
  f.database.prepare("INSERT INTO github_sends (sent, credential, traffic) VALUES (?, ?, 'background'), (?, ?, 'background')").run(T0, credential, T0, credential);
  const quota = createGitHubQuota(f.database), budget: HistoryBudget = { fits: (n) => quota.slotsFreeAt(n, "background", token) <= Date.now(), freeAt: (n) => quota.slotsFreeAt(n, "background", token) };
  const fetcher = vi.fn(async (url: string) => {
    if (fetcher.mock.calls.length <= 2) return new Response(null, { status: 503 });
    const page = Number(new URL(url).searchParams.get("page"));
    return Response.json({ total_count: rows.length, workflow_runs: rows.slice((page - 1) * 100, page * 100) }, page < 3 ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  vi.stubGlobal("fetch", fetcher);
  const request = (path: string, init?: Pick<RequestInit, "method" | "body">, options?: { check?: () => void }) => githubRequest(path, token, new AbortController().signal, init, undefined, { ...options, quota });
  try {
    store.putLeaf(start, finish, T0 - 2 * HOUR, finish, rows);
    const attempt = revalidateHistory({ repository: "acme/widgets", request, store, start, end: finish, budget, reservation: 12 });
    const result = attempt.catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(budget.fits(12)).toBe(true);
    store.clear();
    await createHistoryLoader({ repository: "acme/widgets", request, store, start, end: finish, budget }).run();
    expect(fetcher).toHaveBeenCalledTimes(7);
  } finally { vi.unstubAllGlobals(); await f.harness.lifecycle.dispose(); }
});
