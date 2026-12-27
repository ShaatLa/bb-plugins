// One small row per run attempt, kept with no term: build and machine-queue time for lists of PRs and commits (buildTimes.v1).
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { queuePullRequest } from "./ci-classify";
import type { JobRecord } from "./ci-jobs-types";

export const buildTimeMigrations = [
  // `queue` holds merged [startMs, endMs] waits for a machine; `measured` = 0: the attempt is known but has no usable times.
  // `excluded` = 1: a draft deferral. Its times only tell the jobs a later rerun repeats; answers leave it out.
  "CREATE TABLE IF NOT EXISTS ci_attempt_times (repository TEXT NOT NULL, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL, head_sha TEXT NOT NULL, pull_requests TEXT NOT NULL, started_at INTEGER, completed_at INTEGER, queue TEXT NOT NULL, measured INTEGER NOT NULL, excluded INTEGER NOT NULL, PRIMARY KEY (repository, run_id, attempt))",
  // The continuous span of run history that has been noted in ci_attempt_times.
  "CREATE TABLE IF NOT EXISTS ci_attempt_coverage (repository TEXT PRIMARY KEY, since TEXT NOT NULL, until TEXT NOT NULL, stale_windows INTEGER NOT NULL)",
  // buildTimes.v1 looks a commit or a PR up through an index, not through every attempt of the repository.
  "CREATE INDEX IF NOT EXISTS ci_attempt_times_sha ON ci_attempt_times (repository, head_sha)",
  // One row per PR of an attempt. The triggers keep it in step with ci_attempt_times.pull_requests, also under an older plugin version.
  "CREATE TABLE IF NOT EXISTS ci_attempt_pulls (repository TEXT NOT NULL, number INTEGER NOT NULL, run_id INTEGER NOT NULL, attempt INTEGER NOT NULL, PRIMARY KEY (repository, number, run_id, attempt)) WITHOUT ROWID",
  "INSERT OR IGNORE INTO ci_attempt_pulls SELECT t.repository, linked.value, t.run_id, t.attempt FROM ci_attempt_times AS t, json_each(t.pull_requests) AS linked",
  "CREATE TRIGGER IF NOT EXISTS ci_attempt_pulls_inserted AFTER INSERT ON ci_attempt_times BEGIN INSERT OR IGNORE INTO ci_attempt_pulls SELECT NEW.repository, value, NEW.run_id, NEW.attempt FROM json_each(NEW.pull_requests); END",
  "CREATE TRIGGER IF NOT EXISTS ci_attempt_pulls_updated AFTER UPDATE OF pull_requests ON ci_attempt_times WHEN NEW.pull_requests IS NOT OLD.pull_requests BEGIN INSERT OR IGNORE INTO ci_attempt_pulls SELECT NEW.repository, value, NEW.run_id, NEW.attempt FROM json_each(NEW.pull_requests); END",
  "CREATE TRIGGER IF NOT EXISTS ci_attempt_pulls_deleted AFTER DELETE ON ci_attempt_times BEGIN DELETE FROM ci_attempt_pulls WHERE repository = OLD.repository AND number IN (SELECT value FROM json_each(OLD.pull_requests)) AND run_id = OLD.run_id AND attempt = OLD.attempt; END",
];

export const buildTimesInputSchema = z.object({
  repository: z.string().trim().min(1).max(200),
  refs: z.array(z.string().regex(/^(pr:[1-9]\d{0,9}|sha:[0-9a-fA-F]{40})$/, "Use pr:<number> or sha:<40 hex characters>")).min(1).max(200),
}).strict();
const count = z.number().int().nonnegative();
export const buildTimesOutputSchema = z.object({
  repository: z.string(), checkedAt: z.string().nullable(), stale: z.boolean(), coveredSince: z.string().nullable(),
  items: z.array(z.object({ ref: z.string(), status: z.enum(["complete", "partial", "none"]), buildMs: count.nullable(), queueMs: count.nullable(), reruns: count.nullable(), measuredAttempts: count, missingAttempts: count })),
});
export type BuildTimes = z.infer<typeof buildTimesOutputSchema>;

/** Run metadata, as the history holds it or as GitHub lists it. */
export type NotedRun = { id: number; run_attempt?: number; head_sha?: string; head_branch?: string | null; event?: string; pull_requests?: (number | { number: number })[]; conclusion?: string | null; draftDeferred?: boolean };
type History = { records: { runs: NotedRun[] }; coverage: { since: string; until: string }; metrics: { quality?: { staleWindows: number } } };
type Interval = [number, number];
type Row = { head_sha: string; pull_requests: string; attempt: number; started_at: number | null; completed_at: number | null; queue: string; measured: number; excluded: number };
type Coverage = { since: string; until: string; stale_windows: number };

function merge(intervals: Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
const length = (intervals: Interval[]) => merge(intervals).reduce((sum, [start, end]) => sum + end - start, 0);
const time = (value: string | null) => value ? Date.parse(value) : NaN;

/**
 * Times of the jobs an attempt ran itself, or null when one of them lacks a usable time.
 * GitHub starts a rerun only after the run has completed, so jobs up to `after` (the latest earlier end) are repeats.
 */
function measure(jobs: JobRecord[], after: number): { start: number | null; end: number | null; queue: Interval[] } | null {
  const waits: Interval[] = [];
  let start = Infinity, end = -Infinity;
  for (const job of jobs) {
    if (job.conclusion === "skipped" || job.carried) continue;
    const created = time(job.createdAt), started = time(job.startedAt), ended = time(job.completedAt);
    if ((job.startedAt ? started : ended) <= after) continue;
    const ran = ended >= started, cancelledInQueue = job.conclusion === "cancelled" && !job.startedAt && !Number.isNaN(ended);
    if (Number.isNaN(created) || ended < created || (!ran && !cancelledInQueue)) return null;
    const left = ran ? started : ended;
    if (left > created) waits.push([created, left]);
    start = Math.min(start, created);
    end = Math.max(end, ended);
  }
  return start === Infinity ? { start: null, end: null, queue: [] } : { start, end, queue: merge(waits) };
}

const pullRequestsOf = (event: string | undefined, headBranch: string | null | undefined, linked: (number | { number: number })[]) => {
  const numbers = linked.map((pr) => typeof pr === "number" ? pr : pr.number);
  const queued = event === "merge_group" ? queuePullRequest(headBranch ?? null) : null;
  return queued === null ? numbers : [...numbers, queued];
};
/** The stored PR numbers with `added`, or null when it holds them all. */
function union(stored: string, added: number[]): string | null {
  const numbers = new Set<number>(JSON.parse(stored)), before = numbers.size;
  for (const number of added) numbers.add(number);
  return numbers.size === before ? null : JSON.stringify([...numbers]);
}

export function createBuildTimes(database: ReturnType<BbPluginApi["storage"]["database"]>) {
  // Repository names are case-insensitive on GitHub and these rows outlive a change of spelling in the settings.
  const select = database.prepare("SELECT * FROM ci_attempt_times WHERE repository = ? AND run_id = ? AND attempt = ?");
  const get = (repository: string, runId: number, attempt: number) => select.get(repository, runId, attempt) as Row | undefined;
  const insert = (repository: string, runId: number, attempt: number, headSha: string, pullRequests: string) =>
    database.prepare("INSERT INTO ci_attempt_times VALUES (?, ?, ?, ?, ?, NULL, NULL, '[]', 0, 0)").run(repository, runId, attempt, headSha, pullRequests);
  // Plain arrays: a publication reads tens of thousands of rows, and objects for them cost as much as the point reads they replace.
  const storedRuns = database.prepare("SELECT run_id, attempt, head_sha, pull_requests, measured, excluded FROM ci_attempt_times WHERE repository = ? AND run_id IN (SELECT value FROM json_each(?))").raw();
  const coverage = (repository: string) => database.prepare("SELECT since, until, stale_windows FROM ci_attempt_coverage WHERE repository = ?").get(repository.toLowerCase()) as Coverage | undefined;

  /** Records which attempts exist. Never changes times. */
  const note = database.transaction((repository: string, runs: NotedRun[]) => {
    const repo = repository.toLowerCase();
    // One read for the whole call: a publication notes the whole history, and nearly all of it is stored already.
    type Known = Pick<Row, "head_sha" | "pull_requests" | "measured" | "excluded">;
    const rows = new Map<string, Known>((storedRuns.all(repo, JSON.stringify(runs.map((run) => run.id))) as [number, number, string, string, number, number][])
      .map(([runId, attempt, head_sha, pull_requests, measured, excluded]) => [`${runId}/${attempt}`, { head_sha, pull_requests, measured, excluded }]));
    for (const run of runs) {
      const last = run.run_attempt ?? 1, sha = run.head_sha ?? "";
      const pullRequests = pullRequestsOf(run.event, run.head_branch, run.pull_requests ?? []);
      for (let attempt = 1; attempt <= last; attempt++) {
        const key = `${run.id}/${attempt}`;
        let row = rows.get(key);
        // A skipped or draft-deferred verdict is about the latest attempt only; earlier ones stay known.
        if (attempt === last && run.conclusion === "skipped" && !row?.measured) {
          if (row) database.prepare("DELETE FROM ci_attempt_times WHERE repository = ? AND run_id = ? AND attempt = ?").run(repo, run.id, attempt);
          rows.delete(key);
          continue;
        }
        if (!row) {
          row = { head_sha: sha, pull_requests: JSON.stringify([...new Set(pullRequests)]), measured: 0, excluded: 0 };
          insert(repo, run.id, attempt, row.head_sha, row.pull_requests);
          rows.set(key, row);
        } else {
          const added = union(row.pull_requests, pullRequests);
          if (added || (!row.head_sha && sha)) {
            row.pull_requests = added ?? row.pull_requests;
            row.head_sha ||= sha;
            database.prepare("UPDATE ci_attempt_times SET pull_requests = ?, head_sha = ? WHERE repository = ? AND run_id = ? AND attempt = ?").run(row.pull_requests, row.head_sha, repo, run.id, attempt);
          }
        }
        // A confirmed deferral stays one: later listings and draft settings never return the attempt.
        if (attempt === last && run.draftDeferred && !row.excluded) {
          row.excluded = 1;
          database.prepare("UPDATE ci_attempt_times SET excluded = 1 WHERE repository = ? AND run_id = ? AND attempt = ?").run(repo, run.id, attempt);
        }
      }
    }
  });

  const ingest = database.transaction((repository: string, history: History) => {
    note(repository, history.records.runs);
    const stored = coverage(repository), { since, until } = history.coverage;
    const touches = stored && Date.parse(since) <= Date.parse(stored.until) && Date.parse(until) >= Date.parse(stored.since);
    database.prepare("INSERT OR REPLACE INTO ci_attempt_coverage VALUES (?, ?, ?, ?)")
      .run(repository.toLowerCase(), touches && Date.parse(stored.since) < Date.parse(since) ? stored.since : since, until, history.metrics.quality?.staleWindows ?? 0);
  });

  return {
    note, ingest,
    /** For a history published before this table existed, or by a run of the plugin that did not reach it. */
    ingestIfNewer(repository: string, history: History) {
      const stored = coverage(repository);
      if (!stored || Date.parse(history.coverage.until) > Date.parse(stored.until)) ingest(repository, history);
    },
    /**
     * Stores the totals of one completed attempt from all jobs GitHub lists for it; a measured row is final.
     * Returns true when the attempt became measured by this call.
     */
    save(repository: string, runId: number, attempt: number, jobs: JobRecord[]): boolean {
      const repo = repository.toLowerCase(), row = get(repo, runId, attempt);
      if (row?.measured) return false;
      const earlier = database.prepare("SELECT count(*) AS n, max(completed_at) AS ended FROM ci_attempt_times WHERE repository = ? AND run_id = ? AND attempt < ? AND measured = 1").get(repo, runId, attempt) as { n: number; ended: number | null };
      // Without every earlier attempt the repeated jobs cannot be told apart.
      const times = earlier.n === attempt - 1 ? measure(jobs, earlier.ended ?? -Infinity) : null;
      const sha = jobs[0]?.headSha ?? "";
      const pullRequests = jobs.flatMap((job) => pullRequestsOf(job.event, job.headBranch, job.pullRequests));
      if (!row) insert(repo, runId, attempt, sha, "[]");
      const linked = row?.pull_requests ?? "[]";
      database.prepare("UPDATE ci_attempt_times SET pull_requests = ?, head_sha = ?, started_at = ?, completed_at = ?, queue = ?, measured = ? WHERE repository = ? AND run_id = ? AND attempt = ?")
        .run(union(linked, pullRequests) ?? linked, row?.head_sha || sha, times?.start ?? null, times?.end ?? null, JSON.stringify(times?.queue ?? []), times ? 1 : 0, repo, runId, attempt);
      return !!times;
    },
    /** The answer of buildTimes.v1, from stored rows only. `live` is the last live poll of the repository. */
    report(repository: string, refs: string[], live: { polledAt: string | null; truncated: boolean }, refreshSeconds: number, now: number): BuildTimes {
      const shas = refs.flatMap((ref) => ref.startsWith("sha:") ? [ref.slice(4).toLowerCase()] : []);
      const numbers = refs.flatMap((ref) => ref.startsWith("pr:") ? [Number(ref.slice(3))] : []);
      // Each kind of ref has its own index; `rowid IN` returns an attempt found by both once.
      const repo = repository.toLowerCase();
      const rows = database.prepare("SELECT * FROM ci_attempt_times WHERE excluded = 0 AND rowid IN (SELECT rowid FROM ci_attempt_times WHERE repository = ? AND head_sha IN (SELECT value FROM json_each(?)) UNION ALL SELECT t.rowid FROM ci_attempt_pulls AS p CROSS JOIN ci_attempt_times AS t ON t.repository = p.repository AND t.run_id = p.run_id AND t.attempt = p.attempt WHERE p.repository = ? AND p.number IN (SELECT value FROM json_each(?)))")
        .all(repo, JSON.stringify(shas), repo, JSON.stringify(numbers)) as Row[];
      const byRef = new Map<string, Row[]>();
      const add = (ref: string, row: Row) => { const list = byRef.get(ref); if (list) list.push(row); else byRef.set(ref, [row]); };
      for (const row of rows) {
        add(`sha:${row.head_sha}`, row);
        for (const number of JSON.parse(row.pull_requests) as number[]) add(`pr:${number}`, row);
      }
      const items = refs.map((ref): BuildTimes["items"][number] => {
        const known = byRef.get(ref.toLowerCase()) ?? [], measured = known.filter((row) => row.measured);
        const counts = { measuredAttempts: measured.length, missingAttempts: known.length - measured.length };
        if (!measured.length) return { ref, status: "none", buildMs: null, queueMs: null, reruns: null, ...counts };
        return { ref, status: measured.length === known.length ? "complete" : "partial",
          buildMs: length(measured.flatMap((row): Interval[] => row.started_at === null ? [] : [[row.started_at, row.completed_at!]])),
          queueMs: length(measured.flatMap((row) => JSON.parse(row.queue) as Interval[])),
          reruns: known.filter((row) => row.attempt > 1).length, ...counts };
      });
      const covered = coverage(repository);
      const checkedAt = covered && live.polledAt ? Math.min(Date.parse(covered.until), Date.parse(live.polledAt)) : null;
      return { repository, checkedAt: checkedAt === null ? null : new Date(checkedAt).toISOString(),
        stale: checkedAt === null || now - checkedAt > 2 * Math.max(refreshSeconds, 300) * 1000 || covered!.stale_windows > 0 || live.truncated,
        coveredSince: covered?.since ?? null, items };
    },
  };
}
