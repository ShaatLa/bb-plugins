import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { compress, decompress } from "./cache-cleanup";
import type { Run } from "./ci-insights";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Verified pieces of the Actions run history, so a refresh that does not fit the background budget keeps what it loaded.
 * A row is keyed by the bounds of its cell, so a re-read replaces it in place.
 * `leaf`: an interval of at most LEAF_MAX runs (more only when compacted from smaller cells) whose pages were all read in one attempt; `data` holds its runs until a published history covers them (then NULL).
 *   `attested_end` is the last instant the read vouches for: a read that began at T attests up to T - SETTLE, because GitHub lists some runs late.
 * `split`: an interval found above LEAF_MAX runs, no rows; the cut is a pure function of the bounds, so the marker stays valid and a split never moves.
 */
export const segmentMigrations = [
  "CREATE TABLE ci_history_cells (repository TEXT NOT NULL, configuration TEXT NOT NULL, kind TEXT NOT NULL, start INTEGER NOT NULL, finish INTEGER NOT NULL, total INTEGER NOT NULL, checked_at INTEGER NOT NULL, attested_end INTEGER NOT NULL, data BLOB, PRIMARY KEY (repository, configuration, kind, start, finish))",
  "CREATE INDEX ci_history_cells_range ON ci_history_cells(repository, configuration, finish)",
];

const hour = 3_600_000, day = 86_400_000, week = 7 * day;
/** Most runs one leaf may hold: three full pages, so a unit costs at most four sends. */
export const LEAF_MAX = 300;
/** Created times have second resolution, so two neighbouring intervals may leave a gap of up to one second. */
export const GAP = 1000;
/** Sends one unit (probe, up to two more pages and one retry) can cost; the wake time of a paused attempt is computed for this many slots. */
export const UNIT_SENDS = 4;
/** A read that began at T vouches for runs created up to T minus this: GitHub lists some runs late. */
export const SETTLE = 60_000;

/** Where an interval is cut in two; null when it is too short to cut. The pieces are [start, middle] and [middle + 1000, finish]. */
export function splitPoint(start: number, finish: number): number | null {
  const middle = Math.floor((start + finish) / 2000) * 1000;
  return middle < start || middle + 1000 > finish ? null : middle;
}

export type Cell = [number, number];
/** Where the grid changes grain: weeks before `weeks`, days before `hours`, hours from `hours`. They move only by a whole day or week as time passes. */
export function gridZones(now: number) {
  const hours = Math.floor((now - 48 * hour) / day) * day;
  return { hours, weeks: Math.floor(hours / week) * week };
}

/**
 * The fixed grid of cells that tile [begin, cutoff]: weeks, days of the open week, hours from the last two to three days.
 * A cell's bounds depend on the calendar only (a cell may end after `cutoff`, even in the future), so a cell read on one cycle is the same cell on the next.
 */
export function gridCells(begin: number, cutoff: number, now: number): Cell[] {
  const { hours, weeks } = gridZones(now);
  const unitAt = (time: number) => time < weeks ? week : time < hours ? day : hour;
  const cells: Cell[] = [];
  for (let start = Math.floor(begin / unitAt(begin)) * unitAt(begin); start <= cutoff;) {
    const unit = unitAt(start);
    cells.push([start, start + unit - 1]);
    start += unit;
  }
  return cells;
}

export type LeafMeta = { start: number; finish: number; checkedAt: number; attestedEnd?: number; total?: number };
/** A leaf that contributes to a window, with the parts of the window where it is the freshest leaf. */
export type UsedLeaf = LeafMeta & { visible: [number, number][] };
/** The last instant a leaf vouches for. */
export const reach = (leaf: LeafMeta) => Math.min(leaf.finish, leaf.attestedEnd ?? leaf.finish);

/** The parts of [from, to] that are not inside the (sorted, disjoint) claimed intervals. */
function unclaimed(from: number, to: number, claimed: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let cursor = from;
  for (const [a, b] of claimed) {
    if (b < cursor) continue;
    if (a > to) break;
    if (a > cursor) out.push([cursor, a - 1]);
    cursor = Math.max(cursor, b + 1);
    if (cursor > to) break;
  }
  if (cursor <= to) out.push([cursor, to]);
  return out;
}
function claim(claimed: [number, number][], pieces: [number, number][]) {
  claimed.push(...pieces);
  claimed.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const piece of claimed) {
    const last = merged[merged.length - 1];
    if (last && piece[0] <= last[1] + 1) last[1] = Math.max(last[1], piece[1]); else merged.push([piece[0], piece[1]]);
  }
  claimed.splice(0, claimed.length, ...merged);
}

/** Whether the intervals (with a second of slack between neighbours) reach continuously from `start` to `finish`. */
function continuous(intervals: [number, number][], start: number, finish: number) {
  let end = start - 1, chained = false;
  for (const [from, to] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (from > end + (chained ? GAP : 1)) break;
    if (to > end) { end = to; chained = true; }
    if (end >= finish) break;
  }
  return end >= finish && chained;
}

/**
 * Whether stored leaves attest [start, finish] whatever bounds they were stored under (a gap of a second is no gap: created times have second resolution),
 * and which leaves provide it: a leaf only counts up to the instant its read vouches for, and where leaves overlap the freshest one wins, so a superseded leaf
 * is not used, aged or read again. `oldest` is the oldest check among those used.
 */
export function cover(leaves: LeafMeta[], start: number, finish: number): { covered: boolean; oldest: number; used: UsedLeaf[] } {
  const inside = leaves.filter((leaf) => reach(leaf) >= start && leaf.start <= finish);
  if (!continuous(inside.map((leaf) => [leaf.start, reach(leaf)]), start, finish)) return { covered: false, oldest: Infinity, used: [] };
  const claimed: [number, number][] = [], used: UsedLeaf[] = [];
  for (const leaf of [...inside].sort((a, b) => b.checkedAt - a.checkedAt || reach(b) - reach(a))) {
    const visible = unclaimed(Math.max(leaf.start, start), Math.min(reach(leaf), finish), claimed);
    if (!visible.length) continue;
    used.push({ ...leaf, visible });
    claim(claimed, visible);
  }
  return { covered: true, oldest: Math.min(...used.map((leaf) => leaf.checkedAt)), used };
}

export type WindowClass = "fresh" | "stale-ok" | "must-load";
/** How long a read of a piece that ended `age` ago may stand: past `due` it is read again when requests are to spare, past `mandatory` it blocks a publication. */
export function recheckBounds(age: number): { due: number; mandatory: number } {
  if (age < 6 * hour) return { due: hour, mandatory: 4 * hour };
  if (age < 2 * day) return { due: 6 * hour, mandatory: 12 * hour };
  if (age < 7 * day) return { due: 12 * hour, mandatory: 36 * hour };
  return { due: 24 * hour, mandatory: 72 * hour };
}
/** Fresh until its recheck is due, stale-ok until the mandatory bound, then must-load. The bounds follow the age of the piece's end: recent pieces are read again often, old ones rarely. */
export function classify(now: number, finish: number, checkedAt: number): WindowClass {
  const { due, mandatory } = recheckBounds(Math.max(0, now - finish));
  const age = now - checkedAt;
  return age < due ? "fresh" : age < mandatory ? "stale-ok" : "must-load";
}

type Row = { start: number; finish: number; kind: string; total: number; checked_at: number; attested_end: number; stored: number };
export type SegmentStore = ReturnType<typeof createSegmentStore>;
export function createSegmentStore(database: Database, repository: string, configuration: string) {
  const overlapping = database.prepare("SELECT start, finish, kind, total, checked_at, attested_end, data IS NOT NULL AS stored FROM ci_history_cells WHERE repository = ? AND configuration = ? AND finish >= ? AND start <= ?");
  const read = database.prepare("SELECT data FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND start = ? AND finish = ?");
  const write = database.prepare("INSERT INTO ci_history_cells (repository, configuration, kind, start, finish, total, checked_at, attested_end, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(repository, configuration, kind, start, finish) DO UPDATE SET total = excluded.total, checked_at = excluded.checked_at, attested_end = excluded.attested_end, data = excluded.data");
  const supersede = database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND start >= ? AND finish <= ? AND NOT (start = ? AND finish = ?) AND checked_at <= ? AND MIN(finish, attested_end) <= ?");
  const dropMarkers = database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind IN ('split', 'cost') AND start >= ? AND finish <= ?");
  const parentsOf = database.prepare("SELECT start, finish, checked_at, attested_end FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND start <= ? AND finish >= ? AND NOT (start = ? AND finish = ?)");
  const kidsOf = database.prepare("SELECT start, finish, attested_end FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND start >= ? AND finish <= ? AND NOT (start = ? AND finish = ?) AND checked_at > ?");
  const remove = database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND start = ? AND finish = ?");
  const clearInside = database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ? AND start >= ? AND finish <= ? AND NOT (kind = 'leaf' AND start = ? AND finish = ?)");
  return {
    /** Leaves and split markers overlapping [since, until]. `stored` is false once a published history holds the runs. */
    list(since: number, until: number) {
      const rows = overlapping.all(repository, configuration, since, until) as Row[];
      return {
        leaves: rows.filter((row) => row.kind === "leaf").map((row) => ({ start: row.start, finish: row.finish, checkedAt: row.checked_at, attestedEnd: row.attested_end, total: row.total, stored: !!row.stored })),
        splits: new Set(rows.filter((row) => row.kind === "split").map((row) => `${row.start}-${row.finish}`)),
        costs: new Map(rows.filter((row) => row.kind === "cost").map((row) => [`${row.start}-${row.finish}`, { total: row.total, checkedAt: row.checked_at }])),
      };
    },
    rows(start: number, finish: number): Run[] | null {
      const row = read.get(repository, configuration, start, finish) as { data: string | Uint8Array | null } | undefined;
      return row?.data ? JSON.parse(decompress(row.data)) as Run[] : null;
    },
    /**
     * Stores a read of [start, finish] in place. Rows the new read makes redundant go in the same transaction: the smaller rows inside it that it attests as far as they
     * reach, the markers it no longer needs, and larger rows that the newer leaves now attest between them (an older, denser structure is dropped only once its whole range is replaced).
     */
    putLeaf(start: number, finish: number, checkedAt: number, attestedEnd: number, rows: Run[]) {
      const end = Math.min(finish, attestedEnd), data = compress(JSON.stringify(rows));
      database.transaction(() => {
        write.run(repository, configuration, "leaf", start, finish, rows.length, checkedAt, attestedEnd, data);
        supersede.run(repository, configuration, start, finish, start, finish, checkedAt, end);
        if (rows.length <= LEAF_MAX) dropMarkers.run(repository, configuration, start, finish);
        else database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'cost' AND start = ? AND finish = ?").run(repository, configuration, start, finish);
        for (const parent of parentsOf.all(repository, configuration, start, finish, start, finish) as { start: number; finish: number; checked_at: number; attested_end: number }[]) {
          const kids = kidsOf.all(repository, configuration, parent.start, parent.finish, parent.start, parent.finish, parent.checked_at) as { start: number; finish: number; attested_end: number }[];
          if (continuous(kids.map((kid) => [kid.start, Math.min(kid.finish, kid.attested_end)]), parent.start, Math.min(parent.finish, parent.attested_end))) remove.run(repository, configuration, parent.start, parent.finish);
        }
      })();
    },
    /** Written beside whatever leaf is stored at the same bounds: that leaf keeps serving every stretch the halves do not attest yet. */
    putSplit(start: number, finish: number, total: number, checkedAt: number) { write.run(repository, configuration, "split", start, finish, total, checkedAt, finish, null); },
    putCost(start: number, finish: number, total: number, checkedAt: number) { write.run(repository, configuration, "cost", start, finish, total, checkedAt, finish, null); },
    /** One leaf for a closed cell, made of the (complete) smaller rows inside it, which go in the same transaction. No request is involved. */
    compact(start: number, finish: number, checkedAt: number, rows: Run[]) {
      database.transaction(() => {
        write.run(repository, configuration, "leaf", start, finish, rows.length, checkedAt, finish, compress(JSON.stringify(rows)));
        clearInside.run(repository, configuration, start, finish, start, finish);
      })();
    },
    /** A published history now holds the runs of every leaf whose attested interval lies inside [since, until]; they are read from it from here on. */
    published(since: number, until: number) {
      database.prepare("UPDATE ci_history_cells SET data = NULL WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND start >= ? AND MIN(finish, attested_end) <= ?").run(repository, configuration, since, until);
    },
    /** Leaves whose rows live only in the published history are useless once it no longer covers them. */
    dropUncovered(coverage: { since: number; until: number } | null) {
      if (!coverage) database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND data IS NULL").run(repository, configuration);
      else database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ? AND kind = 'leaf' AND data IS NULL AND (start < ? OR MIN(finish, attested_end) > ?)").run(repository, configuration, coverage.since, coverage.until);
    },
    clear() { database.prepare("DELETE FROM ci_history_cells WHERE repository = ? AND configuration = ?").run(repository, configuration); },
  };
}

/** Housekeeping for every repository: unconfigured repositories, history older than the retention floor and pieces too old to be used again. */
export function pruneSegments(database: Database, options: { active?: string[]; floor?: number; now?: number }) {
  const now = options.now ?? Date.now();
  if (options.active) {
    const active = new Set(options.active.map((name) => name.toLowerCase()));
    for (const row of database.prepare("SELECT DISTINCT repository FROM ci_history_cells").all() as { repository: string }[]) {
      if (!active.has(row.repository.toLowerCase())) database.prepare("DELETE FROM ci_history_cells WHERE repository = ?").run(row.repository);
    }
  }
  if (options.floor !== undefined) database.prepare("DELETE FROM ci_history_cells WHERE finish < ?").run(options.floor);
  // A leaf older than the widest mandatory bound (72 h) must be loaded again whatever its rows; split markers are tiny and only pile up as cells age out.
  database.prepare("DELETE FROM ci_history_cells WHERE kind = 'leaf' AND checked_at < ?").run(now - 5 * day);
  database.prepare("DELETE FROM ci_history_cells WHERE kind = 'split' AND checked_at < ?").run(now - 14 * day);
  database.prepare("DELETE FROM ci_history_cells WHERE kind = 'cost' AND checked_at < ?").run(now - day);
}

export function clearSegments(database: Database) { database.prepare("DELETE FROM ci_history_cells").run(); }
export function clearRepositorySegments(database: Database, repository: string) { database.prepare("DELETE FROM ci_history_cells WHERE repository = ?").run(repository); }
