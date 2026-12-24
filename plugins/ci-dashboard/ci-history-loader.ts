import { z } from "zod";
import { ciRunSchema, type Run } from "./ci-insights";
import { classify, cover, gridCells, gridZones, LEAF_MAX, reach, SETTLE, splitPoint, UNIT_SENDS, type LeafMeta, type SegmentStore, type UsedLeaf, type WindowClass } from "./ci-history-segments";
import { QuotaDeferred } from "./github-usage";
import type { GitHubRequest } from "./metrics";

const countSchema = z.object({ total_count: z.number().int().nonnegative() });
const runsSchema = z.object({ workflow_runs: z.array(ciRunSchema) });

/** What the loader may ask of the GitHub budget (the part of it that background work shares). */
export type HistoryBudget = {
  /** Whether `sends` requests in a row are admitted now. */
  fits(sends: number): boolean;
  /** The instant `sends` requests in a row are admitted; Infinity when the budget can never hold them. */
  freeAt(sends: number): number;
  capacity?(): number;
};

export type HistoryLoaderOptions = {
  repository: string; request: GitHubRequest; store: SegmentStore;
  /** First instant of the history, and the publication cutoff: the last instant a snapshot made from it claims. */
  start: number; end: number;
  /** Runs of the published history and the interval it covers: leaves whose rows live there are read from it. */
  previous?: Run[]; coverage?: { since: number; until: number };
  /** Completed runs the live poll saw finish, by id: part of the history without reading their cells again. A verified read made later drops the entry. */
  finished?: Map<number, Run>;
  clock?: () => number;
  /** Without a budget every unit is admitted (the request itself still may be refused by the quota). */
  budget?: HistoryBudget;
  /** Sends kept free for the next cycle's tail reads: only deferrable work (rechecks inside their bound) stops at it. */
  reservation?: number;
  /** Most units one revalidation reads. */
  revalidateUnits?: number;
  forceRecent?: boolean;
  onProgress?: (state: { stored: number; total: number; runs: number }) => void;
};

/** Completed runs confirmed outside a listing join its rows by id: one it does not hold, or a newer attempt of it. Returns how many joined. */
export function joinFinished(rows: Map<number, Run>, finished: Iterable<Run>, start: number, end: number): number {
  let joined = 0;
  for (const row of finished) {
    const time = Date.parse(row.created_at), held = rows.get(row.id);
    if (time >= start && time <= end && (!held || (held.run_attempt ?? 1) < (row.run_attempt ?? 1))) { rows.set(row.id, { ...row }); joined++; }
  }
  return joined;
}

/** Failures that mean "the response is inconsistent, read the unit again once". */
const inconsistent = new Set(["Run counts changed during pagination", "Incomplete run history"]);
/** Set once GitHub rejects a `created=` range that ends in the future: open cells are then requested up to the read instant. */
let clampFutureEnds = false;
export const resetFutureEndFallback = () => { clampFutureEnds = false; };

type Level = "mandatory" | "due" | "force";

/**
 * Reads the Actions run history in verified pieces over a fixed calendar grid. A cell is an interval whose bounds never move; its first page is its probe:
 * above LEAF_MAX runs it is cut in two at the grid midpoint (a split marker), otherwise its remaining pages are read together and stored as one leaf.
 * A read that began at T vouches for the cell up to T - SETTLE. A history is complete when the cells attest every instant through `end`.
 * Everything a failed attempt stored is found again by the next one.
 */
export function createHistoryLoader(o: HistoryLoaderOptions) {
  const clock = o.clock ?? Date.now;
  const started = clock();
  const listed = o.store.list(o.start, o.end);
  const splits = listed.splits;
  type Held = LeafMeta & { stored: boolean };
  const inside = (leaf: LeafMeta) => !!o.coverage && o.coverage.since <= leaf.start && reach(leaf) <= o.coverage.until;
  // A leaf whose rows live in the published history is only usable while that history still covers it.
  const stored = new Map<string, boolean>(listed.leaves.map((leaf) => [`${leaf.start}-${leaf.finish}`, leaf.stored]));
  let leaves: Held[] = listed.leaves.filter((leaf) => leaf.stored || inside(leaf));
  const key = (start: number, finish: number) => `${start}-${finish}`;
  // The first cell starts where the history does (a week or day cell that began before it is not read for what nobody asked); every other bound is the calendar's.
  const cells = () => gridCells(o.start, o.end, clock()).map(([start, finish]): [number, number] => [Math.max(start, o.start), finish]);
  /** The part of a cell the snapshot needs: nothing after the cutoff. */
  const target = ([start, finish]: [number, number]): [number, number] => [start, Math.min(finish, o.end)];
  let runs = 0, sends = 0, tailSends = 0, stopped = false, unitsLeft = Infinity;

  const classOf = (leaf: LeafMeta): WindowClass => classify(clock(), leaf.finish, leaf.checkedAt);
  const worse = (a: WindowClass, b: WindowClass): WindowClass => a === "must-load" || b === "must-load" ? "must-load" : a === "stale-ok" || b === "stale-ok" ? "stale-ok" : "fresh";
  function state(cell: [number, number]) {
    const [from, to] = target(cell);
    const found = cover(leaves, from, to);
    const cls = found.covered ? found.used.reduce<WindowClass>((total, leaf) => worse(total, classOf(leaf)), "fresh") : "must-load";
    return { ...found, cls };
  }
  const summary = () => {
    const states = cells().map(state);
    return { stored: states.filter((item) => item.cls !== "must-load").length, total: states.length, runs };
  };
  const report = () => o.onProgress?.(summary());

  async function page(start: number, finish: number, began: number, number: number, level: Level) {
    // The cell's own end (even in the future) keeps the request, and so the cell, the same on every cycle.
    const end = clampFutureEnds && finish > began ? Math.floor(began / 1000) * 1000 : finish;
    const path = `/repos/${o.repository}/actions/runs?created=${encodeURIComponent(`${new Date(start).toISOString()}..${new Date(end).toISOString()}`)}&status=completed&per_page=100&page=${number}`;
    sends++;
    return o.request(path, undefined, { volatile: finish >= began - 2 * SETTLE, ...(level === "due" && o.budget ? { check: () => {
      const required = 1 + (o.reservation ?? 0);
      if (!o.budget!.fits(required)) { const until = o.budget!.freeAt(required); throw new QuotaDeferred({ reason: "live-headroom", until: Number.isFinite(until) ? until : clock() + 3_600_000 }); }
    } } : {}) });
  }
  /** Whether a cell piece needs a read: not attested through the cutoff, or (when asked) a leaf past its recheck bound. */
  function needsRead(start: number, finish: number, level: Level) {
    const [from, to] = [start, Math.min(finish, o.end)];
    if (from > to) return false;
    const found = cover(leaves, from, to);
    if (!found.covered) return true;
    return found.used.some((leaf) => { const cls = classOf(leaf); return cls === "must-load" || (level === "due" && cls === "stale-ok") || (level === "force" && leaf.checkedAt < started); });
  }
  const isSplit = (start: number, finish: number) => splitPoint(start, finish) !== null
    && (splits.has(key(start, finish)) || leaves.some((leaf) => leaf.start === start && leaf.finish === finish && (leaf.total ?? 0) > LEAF_MAX));

  /** Whether one more unit may start: mandatory work needs the unit to fit now (else the attempt pauses until it does), deferrable work also needs the reservation to stay free. */
  function admit(level: Level) {
    if (level === "due") {
      if (unitsLeft > 0 && (o.budget?.fits(UNIT_SENDS + (o.reservation ?? 0)) ?? true)) { unitsLeft--; return true; }
      stopped = true;
      return false;
    }
    if (!o.budget || o.budget.fits(UNIT_SENDS)) return true;
    // A unit the budget can never hold waits "for ever" (the largest instant a Date takes); the caller reads the size of the budget to say why.
    const free = o.budget.freeAt(UNIT_SENDS);
    throw new QuotaDeferred({ reason: "live-headroom", until: Number.isFinite(free) ? free : 8.64e15 });
  }

  /** Reads [start, finish]: a leaf when it holds at most LEAF_MAX runs, otherwise a split marker and both halves. */
  async function load(start: number, finish: number, level: Level, retried = false): Promise<void> {
    if (!retried && !admit(level)) return;
    // A retry is a new full read and must leave the same tail reservation intact.
    if (retried && level === "due" && o.budget && !o.budget.fits(UNIT_SENDS + (o.reservation ?? 0))) { stopped = true; return; }
    const cost = listed.costs.get(key(start, finish));
    if (level !== "force" && cost && clock() - cost.checkedAt < 86_400_000 && o.budget) {
      const needed = Math.ceil(cost.total / 100), capacity = o.budget.capacity?.() ?? Infinity;
      if (needed > capacity) throw new QuotaDeferred({ reason: "capacity", until: clock() + 3_600_000 }, needed);
      if (!o.budget.fits(needed)) { const until = o.budget.freeAt(needed); throw new QuotaDeferred({ reason: "live-headroom", until: Number.isFinite(until) ? until : clock() + 3_600_000 }, needed); }
    }
    const began = clock();
    const captured = [...o.finished ?? []];
    let first;
    try { first = await page(start, finish, began, 1, level); }
    catch (error) {
      // GitHub may refuse a range that ends in the future: ask again up to the read instant, here and from now on.
      if (!clampFutureEnds && finish > began && error instanceof Error && /\b422\b|unprocessable|validation failed/i.test(error.message)) { clampFutureEnds = true; return load(start, finish, level, true); }
      throw error;
    }
    const total = countSchema.parse(first.body).total_count;
    if (total > LEAF_MAX) {
      const middle = splitPoint(start, finish);
      if (middle === null) {
        if (total > 1000) throw new Error("GitHub returned more than 1,000 runs in one second; complete CI history is unavailable.");
      } else {
        o.store.putSplit(start, finish, total, began);
        splits.add(key(start, finish));
        await bring(start, middle, level);
        await bring(middle + 1000, finish, level);
        return;
      }
    }
    const needed = Math.ceil(total / 100);
    if (needed > 1 && splitPoint(start, finish) === null && o.budget) {
      const capacity = o.budget.capacity?.() ?? Infinity;
      if (needed > capacity || !o.budget.fits(needed - 1)) {
        o.store.putCost(start, finish, total, began);
        const free = o.budget.freeAt(needed - 1);
        throw new QuotaDeferred({ reason: needed > capacity ? "capacity" : "live-headroom", until: needed > capacity || !Number.isFinite(free) ? clock() + 3_600_000 : free }, needed);
      }
    }
    const pages = [first, ...await Promise.all(Array.from({ length: Math.max(0, Math.ceil(total / 100) - 1) }, (_, index) => page(start, finish, began, index + 2, level)))];
    const rows = new Map<number, Run>();
    try {
      for (const item of pages) {
        if (countSchema.parse(item.body).total_count !== total) throw new Error("Run counts changed during pagination");
        for (const row of runsSchema.parse(item.body).workflow_runs) {
          const time = Date.parse(row.created_at);
          if (time < start || time > finish) throw new Error("GitHub returned a run outside the time window");
          rows.set(row.id, row);
        }
      }
      if (pages[pages.length - 1]!.hasNext || rows.size !== total) throw new Error("Incomplete run history");
    } catch (error) {
      if (!retried && error instanceof Error && inconsistent.has(error.message)) return load(start, finish, level, true);
      throw error;
    }
    const attestedEnd = Math.min(finish, began - SETTLE);
    o.store.putLeaf(start, finish, began, attestedEnd, [...rows.values()]);
    // The listing now speaks for the rows captured before this read, also when it omits one (a deleted run). One captured during the read stays.
    for (const [id, row] of captured) {
      const time = Date.parse(row.created_at);
      if (time >= start && time <= attestedEnd && o.finished!.get(id) === row) o.finished!.delete(id);
    }
    if (rows.size <= LEAF_MAX) { splits.delete(key(start, finish)); for (const id of [...splits]) { const [from, to] = id.split("-").map(Number) as [number, number]; if (from >= start && to <= finish) splits.delete(id); } }
    stored.set(key(start, finish), true);
    // The store dropped what the new leaf made redundant: read the rows back so the state is exactly the store's.
    leaves = o.store.list(o.start, o.end).leaves.filter((leaf) => leaf.stored || inside(leaf));
    for (const leaf of leaves) if (leaf.stored) stored.set(key(leaf.start, leaf.finish), true);
    runs += rows.size;
    report();
  }

  // A cell can be asked for twice at the same time: it is read once.
  const reading = new Map<string, Promise<void>>();
  function loadOnce(start: number, finish: number, level: Level) {
    const id = key(start, finish);
    if (!reading.has(id)) reading.set(id, load(start, finish, level).finally(() => reading.delete(id)));
    return reading.get(id)!;
  }

  /** Makes [start, finish] satisfy `level`, reading only the pieces that need it: the halves of a split cell are separate pieces, a closed half is not read again with an open one. */
  async function bring(start: number, finish: number, level: Level): Promise<void> {
    if (stopped || !needsRead(start, finish, level)) return;
    const middle = splitPoint(start, finish);
    if (middle !== null && isSplit(start, finish)) {
      await bring(start, middle, level);
      await bring(middle + 1000, finish, level);
      return;
    }
    await loadOnce(start, finish, level);
  }

  /** The runs of a cell piece from the leaves that attest it (or from the published history), only where each is the freshest. */
  function rowsOf(used: UsedLeaf[], from: number, to: number) {
    const rows = new Map<number, Run>();
    const previous = o.previous ?? [];
    for (const leaf of used) {
      const own = stored.get(key(leaf.start, leaf.finish)) ? o.store.rows(leaf.start, leaf.finish) : null;
      // Only the parts where this leaf is the freshest: an older leaf's run that a fresher read no longer lists is gone.
      for (const row of own ?? previous.filter((run) => { const time = Date.parse(run.created_at); return time >= leaf.start && time <= leaf.finish; })) {
        const time = Date.parse(row.created_at);
        if (time >= from && time <= to && leaf.visible.some(([a, b]) => time >= a && time <= b)) rows.set(row.id, row);
      }
    }
    return rows;
  }

  /** Cells older than the hour zone become one leaf made of the complete smaller leaves inside them (hours into a day, days into a week): local, in one transaction, no request. */
  function compact() {
    const { hours } = gridZones(clock());
    let changed = false;
    for (const cell of cells()) {
      const [start, finish] = cell;
      // A cell marked split is represented by its halves (that is what a recheck of an oversized cell leaves behind): compacting it would only be undone.
      if (start >= hours || finish > o.end || splits.has(key(start, finish)) || leaves.some((leaf) => leaf.start === start && leaf.finish === finish)) continue;
      const found = cover(leaves, start, finish);
      if (!found.covered || found.used.length < 2 || !found.used.every((leaf) => leaf.start >= start && leaf.finish <= finish && reach(leaf) >= leaf.finish)) continue;
      // Any child that is not complete (its attestation stops short of its end) keeps the cell as it is.
      const rows = rowsOf(found.used, start, finish);
      o.store.compact(start, finish, found.oldest, [...rows.values()]);
      stored.set(key(start, finish), true);
      changed = true;
      for (const leaf of found.used) stored.delete(key(leaf.start, leaf.finish));
      leaves = o.store.list(o.start, o.end).leaves.filter((leaf) => leaf.stored || inside(leaf));
      for (const id of [...splits]) { const [from, to] = id.split("-").map(Number) as [number, number]; if (from >= start && to <= finish && !(from === start && to === finish)) splits.delete(id); }
    }
    return changed;
  }

  const isTail = ([start]: [number, number]) => start >= gridZones(clock()).hours;
  return {
    cells,
    summary,
    /** Requests sent so far, and how many of them for the tail (the open and recent hour cells). */
    stats: () => ({ sends, tailSends }),
    /**
     * Mandatory work. While the history has gaps nothing can be published, so the closed cells with nothing stored come first and what a small budget loads stays loaded;
     * then the tail (the closing cell before the open one, so a run created just before the cutoff is in the snapshot), then the closed cells past their mandatory bound.
     * Rechecks of complete cells inside their bound are not part of it (see `revalidate`).
     */
    async run() {
      report();
      compact();
      const todo = cells().filter((cell) => state(cell).cls === "must-load");
      const missing = todo.filter((cell) => !isTail(cell) && !state(cell).covered), stale = todo.filter((cell) => !isTail(cell) && state(cell).covered);
      for (const cell of missing) await bring(cell[0], cell[1], "mandatory");
      const before = sends;
      for (const cell of todo.filter(isTail)) await bring(cell[0], cell[1], "mandatory");
      tailSends = sends - before;
      for (const cell of stale) await bring(cell[0], cell[1], "mandatory");
      if (o.forceRecent) for (const cell of cells().filter(isTail)) await bring(cell[0], cell[1], "force");
    },
    /** Complete cells past their recheck bound but inside the mandatory one: read again oldest-due first, a few per cycle, and only with requests to spare (the reservation stays free). */
    async revalidate() {
      unitsLeft = o.revalidateUnits ?? 6;
      const due = cells().map((cell) => ({ cell, found: state(cell) })).filter((item) => item.found.cls === "stale-ok").sort((a, b) => a.found.oldest - b.found.oldest);
      for (const { cell } of due) { if (stopped) break; await bring(cell[0], cell[1], "due"); }
    },
    /** Every run of the history through the cutoff, from the leaves that attest each cell (or from the published history), and what the snapshot should say about their age. */
    assemble() {
      const combined = new Map<number, Run>();
      let staleWindows = 0, oldest = Infinity;
      const all = cells();
      for (const cell of all) {
        const item = state(cell);
        if (!item.covered) throw new Error("GitHub run history is incomplete; retry on the next refresh.");
        if (item.cls === "must-load") throw new Error("GitHub run history is too old; retry on the next refresh.");
        if (item.cls === "stale-ok") staleWindows++;
        for (const leaf of item.used) oldest = Math.min(oldest, leaf.checkedAt);
        const [from, to] = target(cell);
        for (const [id, row] of rowsOf(item.used, Math.max(from, o.start), to)) {
          if (combined.has(id)) throw new Error("GitHub returned overlapping CI search results.");
          combined.set(id, row);
        }
      }
      // A cell read while a run was still going does not list it until its recheck: the row the live poll fetched stands in, unless the listing holds that attempt.
      joinFinished(combined, o.finished?.values() ?? [], o.start, o.end);
      return { rows: combined, staleWindows, oldestDataAt: Number.isFinite(oldest) ? oldest : null, windows: { stored: all.length, total: all.length } };
    },
  };
}
