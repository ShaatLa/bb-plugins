import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Counts, HourlyCounts, RequestCategory } from "./pr-wait-metrics";

/**
 * Aggregates the `pr-wait-metrics` lines of the Work Board plugin log (JSON lines, older file first) over a window of whole UTC hours.
 * Usage: node git-sync/pr-wait-report.ts --from 2026-01-02T00:00:00Z [--hours 24] plugin.log.1 plugin.log
 *
 * Which numbers belong to the window:
 * - requests: by the UTC hour they were sent in (the hour keys of `poll` and `late` lines), so the window is hour-exact;
 * - polls: those that started inside the window;
 * - runs: every run whose span (its start to its end, or to its last poll when it was cut off) overlaps the window, plus any run that
 *   has requests inside it; sessions, projects, incomplete runs and request counts all come from that one set of runs;
 * - waiting time: the part of each complete run's span inside the window.
 * The numbers estimate what `pr wait` sent; they are not the measured remainder of the shared GitHub quota.
 */
const HOUR = 3_600_000, LIMIT = 5000, TAG = "pr-wait-metrics ";
type Total = { sent: number; authenticated: number; anonymous: number; notModified: number; unknown: number };
const zero = (): Total => ({ sent: 0, authenticated: 0, anonymous: 0, notModified: 0, unknown: 0 });
const addTo = (into: Total, counts: Counts) => { for (const key of Object.keys(into) as (keyof Total)[]) into[key] += counts[key]; };
const any = (counts: Total) => Object.values(counts).some(Boolean);
/** An estimate, not a confirmed debit: authenticated sends minus confirmed conditional 304s. Confirmed debits would need quota headers the log does not keep. */
const estimatedDebits = (counts: Total) => counts.authenticated - counts.notModified;

/** The one rule for a window, used by the command line and by `aggregatePrWaitLog`: whole UTC hours, a positive whole number of them. */
export function windowError(from: number, hours: number): string | null {
  if (!Number.isFinite(from)) return "--from must be a UTC time such as 2026-01-02T14:00:00Z";
  if (from % HOUR !== 0) return "--from must be a whole UTC hour such as 2026-01-02T14:00:00Z";
  if (!Number.isInteger(hours) || hours < 1) return "--hours must be a positive whole number";
  return null;
}

type Entry = { kind?: unknown; run?: unknown; at?: string; from?: string; to?: string; hours?: HourlyCounts; durationMs?: number; project?: string | null; thread?: string | null };
type Run = { start?: Entry; end?: Entry; polls: Entry[]; counters: Entry[] };

export function aggregatePrWaitLog(lines: Iterable<string>, window: { from: number; hours: number }) {
  const bad = windowError(window.from, window.hours);
  if (bad) throw new Error(bad);
  const to = window.from + window.hours * HOUR;
  const runs = new Map<string, Run>();
  let firstTs = Infinity, lastTs = 0;
  for (const line of lines) {
    let entry: { ts?: number; message?: string };
    try { entry = JSON.parse(line); } catch { continue; }
    if (typeof entry.ts === "number") { firstTs = Math.min(firstTs, entry.ts); lastTs = Math.max(lastTs, entry.ts); }
    if (typeof entry.message !== "string" || !entry.message.startsWith(TAG)) continue;
    let record: Entry;
    try { record = JSON.parse(entry.message.slice(TAG.length)); } catch { continue; }
    // Only the four kinds the writer produces (start, poll, late, end) count; anything else (a newer format, a damaged line) is ignored.
    if (typeof record?.run !== "string" || !["start", "poll", "late", "end"].includes(record.kind as string)) continue;
    const run = runs.get(record.run) ?? runs.set(record.run, { polls: [], counters: [] }).get(record.run)!;
    if (record.kind === "start") run.start = record;
    else if (record.kind === "end") run.end = record;
    else { run.counters.push(record); if (record.kind === "poll") run.polls.push(record); }
  }
  const total = zero(), byHour = new Map<string, Total>(), byCategory = new Map<RequestCategory, Total>();
  type Row = { runs: number; polls: number; waitedMs: number; counts: Total };
  const byProject = new Map<string, Row>(), bySession = new Map<string, Row>(), sessions = new Set<string>();
  let included = 0, incomplete = 0, noThread = 0, polls = 0, waitedMs = 0, incompleteWaitedMs = 0;
  for (const run of runs.values()) {
    const mine = zero();
    for (const record of run.counters) for (const [hour, categories] of Object.entries(record.hours ?? {})) {
      const at = Date.parse(hour);
      if (!(at >= window.from && at < to)) continue;
      for (const [category, counts] of Object.entries(categories) as [RequestCategory, Counts][]) {
        addTo(byHour.get(hour) ?? byHour.set(hour, zero()).get(hour)!, counts);
        addTo(byCategory.get(category) ?? byCategory.set(category, zero()).get(category)!, counts);
        addTo(total, counts); addTo(mine, counts);
      }
    }
    const pollFroms = run.polls.map((poll) => Date.parse(poll.from ?? "")).filter(Number.isFinite), pollTos = run.polls.map((poll) => Date.parse(poll.to ?? "")).filter(Number.isFinite);
    const startAt = Date.parse(run.start?.at ?? ""), endAt = Date.parse(run.end?.at ?? "");
    const start = startAt || Math.min(...pollFroms), end = endAt || Math.max(...pollTos);
    const lo = Math.max(start, window.from), hi = Math.min(end, to);
    const overlaps = lo < hi || (start === end && start >= window.from && start < to);
    // A run seen only by its start line or only by its end line (its polls rotated away or never written) is still known to have been
    // there at that moment: it counts, as an incomplete run, when that moment is inside the window.
    const endpointInside = [startAt, endAt].some((at) => at >= window.from && at < to);
    if (!overlaps && !endpointInside && !any(mine)) continue;
    const clipped = Number.isFinite(hi - lo) ? Math.max(0, hi - lo) : 0;
    const inWindow = run.polls.filter((poll) => Date.parse(poll.from ?? "") >= window.from && Date.parse(poll.from ?? "") < to).length;
    included++; polls += inWindow;
    // A run with no start or no end was cut off (hard stop, rotation): its requests count, its waiting time is only a lower bound.
    const complete = Boolean(run.start && run.end);
    if (complete) waitedMs += clipped; else { incomplete++; incompleteWaitedMs += clipped; }
    const thread = run.start?.thread ?? null;
    if (thread) sessions.add(thread); else noThread++;
    for (const [map, key] of [[byProject, run.start?.project ?? "undetermined"], [bySession, thread ?? "no thread id"]] as const) {
      const row = map.get(key) ?? map.set(key, { runs: 0, polls: 0, waitedMs: 0, counts: zero() }).get(key)!;
      row.runs++; row.polls += inWindow; if (complete) row.waitedMs += clipped;
      addTo(row.counts, mine);
    }
  }
  const view = (counts: Total) => ({ ...counts, estimatedDebits: estimatedDebits(counts), notModifiedShare: counts.authenticated ? counts.notModified / counts.authenticated : 0 });
  // The hourly share of the typical 5000 limit exists only for one hour; sums over longer spans carry none.
  const hourly = (hour: string, counts: Total) => ({ hour, ...view(counts), estimatedShareOfLimit: estimatedDebits(counts) / LIMIT });
  const hours = [...byHour.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([hour, counts]) => hourly(hour, counts));
  const coversWindow = firstTs <= window.from && lastTs >= to;
  const rows = (map: Map<string, Row>) => Object.fromEntries([...map].map(([key, row]) => [key, { runs: row.runs, polls: row.polls, waitedMs: row.waitedMs, ...view(row.counts) }]));
  return {
    window: { from: new Date(window.from).toISOString(), to: new Date(to).toISOString(), hours: window.hours },
    // Complete only when the log reaches both ends of the window and every run in it has both its start and its end.
    logCoverage: { first: Number.isFinite(firstTs) ? new Date(firstTs).toISOString() : null, last: lastTs ? new Date(lastTs).toISOString() : null, coversWindow },
    windowComplete: coversWindow && incomplete === 0,
    runs: included, incompleteRuns: incomplete, incompleteWaitedMsLowerBound: incompleteWaitedMs, runsWithoutThread: noThread, uniqueSessions: sessions.size, polls, waitedMs,
    total: view(total), hours, peakHour: hours.reduce<(typeof hours)[number] | null>((peak, row) => (!peak || row.estimatedDebits > peak.estimatedDebits ? row : peak), null),
    byCategory: Object.fromEntries([...byCategory].map(([category, counts]) => [category, view(counts)])),
    byProject: rows(byProject),
    bySession: rows(bySession),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), files: string[] = [];
  let from = "", hours = 24;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--from") from = args[++i] ?? "";
    else if (args[i] === "--hours") hours = Number(args[++i]);
    else files.push(args[i]!);
  }
  // Only an explicit UTC time: Date.parse reads a bare local time in the machine's zone.
  const at = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/.test(from) ? Date.parse(from) : NaN;
  const bad = windowError(at, hours) ?? (files.length ? null : "pass at least one log file");
  if (bad) { console.error(`${bad}\nusage: pr-wait-report.ts --from <whole UTC hour> [--hours 24] <plugin.log>...`); process.exit(2); }
  console.log(JSON.stringify(aggregatePrWaitLog(files.flatMap((file) => readFileSync(file, "utf8").split("\n")), { from: at, hours }), null, 2));
}
