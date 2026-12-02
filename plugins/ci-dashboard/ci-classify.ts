import { annotationHit, buildFailureLine, type FlakeRule } from "./flake-signatures";
import type { ClassifiedJob, FailureClass, JobRecord, RerunSummary } from "./ci-jobs-types";

/** Conclusions of a job that did not succeed and was not skipped. */
export const BAD = new Set(["failure", "cancelled", "timed_out", "startup_failure"]);
const TRANSIENT = [/http_50[234]/i, / 50[234] /, /Bad Gateway/i, /Gateway Time-?out/i, /Service Unavailable/i, /ECONNRESET/, /ETIMEDOUT/, /EAI_AGAIN/,
  /TLS handshake timeout/i, /i\/o timeout/i, /connection reset/i, /429 Too Many Requests/i, /download\w*?[_ -](?:unavailable|timed[_ -]?out)/i,
  // An HTTP client's "<METHOD> <url>: <status>" error (Go net/http style; containerd/buildx: "<METHOD> request to <url>") answered with a server error.
  /\b(?:GET|HEAD|POST|PUT|PATCH|DELETE)(?: request to)? https?:\/\/\S+: 5\d\d\b/,
  // GitHub's own infrastructure: a GraphQL server error, a gh/Octokit 5xx from the API. A retried git ref update ("All attempts fail") counts only through such a cause.
  /Something went wrong while executing your query/i, /\bHTTP 5\d\d\b[^\n]*api\.github\.com|api\.github\.com[^\n]*\b(?:HTTP|status(?: code)?:?) 5\d\d\b/i];
const stripTimestamp = (line: string) => line.replace(/^\s*\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, "").trim();
const ms = (job: JobRecord) => job.startedAt && job.completedAt ? Math.max(0, Date.parse(job.completedAt) - Date.parse(job.startedAt)) : 0;
/** PR number of a merge queue run: head branch gh-readonly-queue/<base>/pr-<N>-<sha>; <base> may contain slashes. */
export const queuePullRequest = (headBranch: string | null): number | null => {
  const found = headBranch?.match(/^gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/i);
  return found ? Number(found[1]) : null;
};
const executed = (job: JobRecord) => !job.carried && job.conclusion !== "skipped";

export type ClassifyOptions = { aggregatorJobs?: string[]; policyJobs?: string[]; refusalSteps?: string[]; flakeRules?: FlakeRule[]; flakeHash?: string };
export const SIGNATURE_REASON = "matches a known flaky signature";
export const BUILD_REASON = "build or setup failed";
export const PASS_REASON = "same job passed at the same sha";
export const DEPLOY_REASON = "deploy step failed after build and checks passed at this sha (infrastructure or deploy path)";
export const DEPLOY_PATH_VERDICT = "unknown (deploy path failed)";
// Post-deploy tests and checks fail on code, so they never count as the deploy path.
const deployStep = (step: string) => /\b(?:deploy\w*|argo ?cd|gitops|helm|kubectl|rollout)\b/i.test(step) && !/test|verif|smoke|e2e|check/i.test(step);
/** Own failures a group run can inherit; runner losses, timeouts, transient and refused failures never are. */
export const INHERITABLE = new Set<FailureClass>(["real", "flake", "unknown"]);
/** A merge queue failure whose group may have been built on a failed group ahead. */
export const inheritable = (c: ClassifiedJob) => c.job.event === "merge_group" && c.job.headSha !== "" && INHERITABLE.has(c.class) && queuePullRequest(c.job.headBranch) !== null;
/** How long a removal line waits for an unfinished inherited-failure check (no budget) before it goes out untagged. */
export const INHERIT_WAIT_MS = 15 * 60_000;
export function classifyJobs(jobs: JobRecord[], opts: ClassifyOptions = {}): ClassifiedJob[] {
  // Same code, same job: a pass in any run or workflow at this sha means the failure was not deterministic.
  // Reusable workflows prefix callee jobs ("Caller / Job"), so the leaf name pairs a push run with its merge-queue run.
  // Indexed: 14 days of jobs makes a linear scan per failure quadratic.
  const key = (job: JobRecord) => `${job.headSha}\0${job.jobName.split(" / ").pop()}`;
  const passed = new Map<string, JobRecord>();
  for (const job of jobs) if (job.conclusion === "success" && !job.carried && !passed.has(key(job))) passed.set(key(job), job);
  // An unknown sha must never pair unrelated jobs into a false flake.
  const passedElsewhere = (job: JobRecord) => job.headSha ? passed.get(key(job)) ?? null : null;
  // A pass in another workflow cannot outweigh repeated failures of the same job in this run.
  const rerunKey = (job: JobRecord) => `${job.repository}\0${job.runId}\0${job.jobName}`;
  const failedAttempts = new Map<string, Set<number>>();
  for (const job of jobs) {
    if (job.status !== "completed" || job.conclusion !== "failure" || job.carried) continue;
    const id = rerunKey(job);
    if (!failedAttempts.has(id)) failedAttempts.set(id, new Set());
    failedAttempts.get(id)!.add(job.attempt);
  }
  // Failed or cancelled jobs per run attempt, aggregators aside: a job cancelled alone had nothing to be collateral to.
  const attemptOf = (job: JobRecord) => `${job.runId}:${job.attempt}`, troubled = new Map<string, number>();
  for (const job of jobs) if ((job.conclusion === "failure" || job.conclusion === "cancelled") && !(opts.aggregatorJobs ?? []).includes(job.jobName)) troubled.set(attemptOf(job), (troubled.get(attemptOf(job)) ?? 0) + 1);
  // A deploy job that alone failed at its sha while another run passed there: the code built and passed checks, so "never passed here" proves nothing.
  const leaf = (job: JobRecord) => job.jobName.split(" / ").pop();
  const greenRuns = new Map<string, Set<number>>(), failedAt = new Map<string, JobRecord[]>();
  for (const job of jobs) if (job.headSha && !job.carried) {
    if (job.conclusion === "success") greenRuns.set(job.headSha, (greenRuns.get(job.headSha) ?? new Set()).add(job.runId));
    else if (job.conclusion === "failure" && !(opts.aggregatorJobs ?? []).includes(job.jobName)) failedAt.set(job.headSha, [...failedAt.get(job.headSha) ?? [], job]);
  }
  const deployPath = (job: JobRecord) => job.headSha !== "" && job.failedSteps.every(deployStep) && [...greenRuns.get(job.headSha) ?? []].some((run) => run !== job.runId)
    && !(failedAt.get(job.headSha) ?? []).some((other) => leaf(other) !== leaf(job));
  const verdict = (job: JobRecord): Omit<ClassifiedJob, "job"> => {
    const messages = job.annotations.filter((a) => a.level === "failure").map((a) => a.message);
    const find = (re: RegExp) => messages.find((m) => re.test(m)) ?? null;
    const make = (cls: FailureClass, reason: string, evidence: string | null = null): Omit<ClassifiedJob, "job"> => ({ class: cls, reason, evidence });
    if ((opts.aggregatorJobs ?? []).includes(job.jobName)) return make("consequence", "aggregator failed because another job did");
    // The runner's shutdown notice can arrive only as a log error line, not as an annotation: it outranks every other label.
    let hit = find(/lost communication with the server|received a shutdown signal/i)
      ?? job.logExcerpt?.split("\n").filter((l) => l.includes("##[error]")).map(stripTimestamp).find((l) => /lost communication with the server|received a shutdown signal/i.test(l)) ?? null;
    if (hit) return make("runner_loss", "runner lost or shut down", hit);
    if (job.conclusion === "failure" && !job.failedSteps.length && !messages.length) return make("runner_loss", "no failed step");
    if ((hit = find(/exceeded the maximum execution time/i))) return make("timeout", "job exceeded maximum execution time", hit);
    // A runner going away can interrupt the step (SIGINT, exit 130) and leave a failure, not a cancel: without a test failure line or a build error it is the runner's.
    if (job.conclusion === "failure" && messages.length && messages.every((m) => /exit code 130\b/.test(m)) && !job.buildFailure?.match && !/--- FAIL|\bFAIL\b|panic:/.test(job.logExcerpt ?? ""))
      return make("runner_loss", "interrupted (exit 130) without a test failure", messages[0]!);
    if ((hit = find(/Canceling since a higher priority waiting request/i))) return make("superseded", "cancelled by concurrency group", hit);
    if ((hit = find(/was canceled by @/i))) return make("manual_cancel", "run cancelled by a user", hit);
    // A step interrupted (exit 130) while every other job of the attempt passed: the runner was evicted, nothing cancelled the run.
    if (job.conclusion === "cancelled" && messages.length && messages.every((m) => /exit code 130\b/.test(m)) && troubled.get(attemptOf(job)) === 1)
      return make("runner_loss", "interrupted (exit 130) with every other job passing", messages[0]!);
    // Never-started jobs (no annotations at all) are cancelled by the run, same as a fail-fast sibling.
    if (job.conclusion === "cancelled") return make("collateral_cancel", "cancelled without own failure", messages[0] ?? null);
    if (job.failedSteps.length) {
      const refusal = job.failedSteps.find((step) => (opts.refusalSteps ?? []).includes(step));
      if (refusal) return make("refused", "intentional refusal by a gate step", refusal);
      // Failure annotations count too: a tool may report its error only there.
      const line = [...job.logExcerpt?.split("\n") ?? [], ...messages.flatMap((m) => m.split("\n"))].find((l) => TRANSIENT.some((re) => re.test(l)));
      if (line) return make("transient", "tool or network failure in log", stripTimestamp(line));
      // Nothing ran: no signature label and no pass at the same sha makes this a flake.
      const build = job.buildFailure?.match ?? buildFailureLine(job.annotations.filter((a) => a.level === "failure").map((a) => `${a.title}\n${a.message}`).join("\n"));
      if (build) return make("real", BUILD_REASON, build);
    }
    if (job.conclusion === "failure" && (failedAttempts.get(rerunKey(job))?.size ?? 0) > 1)
      return make("real", "same job failed on multiple attempts of this run", job.failedSteps[0] ?? messages[0] ?? null);
    if (job.failedSteps.length) {
      const policy = (opts.policyJobs ?? []).includes(job.jobName);
      // Annotations need no network; a stored scan counts only for the rules version it was made with.
      const stored = job.signature && opts.flakeHash && job.signature.rules === opts.flakeHash && job.signature.label ? { label: job.signature.label, match: job.signature.match ?? "" } : null;
      const known = policy ? null : annotationHit(opts.flakeRules ?? [], job.annotations) ?? stored;
      if (known) return { ...make("flake", SIGNATURE_REASON, `${known.label}: ${known.match}`), flakeLabel: known.label };
      const pass = policy ? null : passedElsewhere(job);
      if (pass) return make("flake", PASS_REASON, `${pass.workflowName} run ${pass.runId}`);
      return deployPath(job) ? make("unknown", DEPLOY_REASON, job.failedSteps[0]!) : make("real", job.attempt === 1 ? "failed on the first attempt, no pass at this sha to compare" : "same job never passed at this sha");
    }
    return make("unknown", "no recognizable cause");
  };
  return jobs.filter((job) => job.status === "completed" && !job.carried && BAD.has(job.conclusion ?? "")).map((job) => {
    const v = verdict(job);
    return { job, ...v, ...(job.inheritedFrom && INHERITABLE.has(v.class) ? { reason: `${v.reason}, inherited from #${job.inheritedFrom.pullRequest}` } : {}) };
  });
}

const QUEUE_ONLY_CLASSES = new Set<FailureClass>(["real", "flake", "transient", "timeout", "unknown"]);
/** Job ids of merge_group failures whose newest completed pull_request job (same PR, workflow, job name) succeeded: passes on the PR, fails in the queue. */
export function queueOnlyJobs(jobs: JobRecord[], classified: ClassifiedJob[]): Set<number> {
  const key = (pr: number, job: JobRecord) => `${pr}\0${job.workflowName}\0${job.jobName}`;
  const newest = new Map<string, JobRecord>();
  for (const job of jobs) {
    if (job.event !== "pull_request" || job.status !== "completed" || job.carried || job.conclusion === "skipped") continue;
    for (const pr of job.pullRequests) {
      const known = newest.get(key(pr, job));
      if (!known || job.runId > known.runId || (job.runId === known.runId && job.attempt > known.attempt)) newest.set(key(pr, job), job);
    }
  }
  const out = new Set<number>();
  for (const { job, class: cls } of classified) {
    const pr = job.event === "merge_group" ? queuePullRequest(job.headBranch) : null;
    if (pr !== null && QUEUE_ONLY_CLASSES.has(cls) && newest.get(key(pr, job))?.conclusion === "success") out.add(job.jobId);
  }
  return out;
}

export type TimingSample = { event: string; pool: string; completedAt: string; queueWaitMs: number; durationMs: number };
const stat = (values: number[]) => ({ p50: percentile(values, 50), p90: percentile(values, 90) });
/** Nearest-rank percentile of an ascending-sorted list (empty list: 0). */
export const percentile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p / 100 * sorted.length) - 1))]! : 0;
type LaneStat = { p50: number; p90: number; n: number; days: { date: string; p50: number; p90: number; n: number }[] };
export type LaneTimings = { pipelines: { workflow: string; event: string; runs: number; wall: LaneStat; lanes: ({ name: string } & LaneStat)[] }[] };
export function laneTimings(jobs: JobRecord[], now: number): LaneTimings {
  type Sample = { date: string; value: number };
  type Group = { workflow: string; event: string; attempts: Map<string, { valid: boolean; start: number; end: number }>; lanes: Map<string, Sample[]> };
  const groups = new Map<string, Group>(), startDay = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) - 6 * 86400000;
  for (const j of jobs) {
    const key = JSON.stringify([j.workflowName, j.event]);
    let g = groups.get(key);
    if (!g) groups.set(key, g = { workflow: j.workflowName, event: j.event, attempts: new Map(), lanes: new Map() });
    const id = JSON.stringify([j.runId, j.attempt]);
    let a = g.attempts.get(id);
    if (!a) g.attempts.set(id, a = { valid: true, start: Infinity, end: -Infinity });
    if (j.carried) { a.valid = false; continue; }
    if (j.conclusion === "skipped") continue;
    const start = Date.parse(j.startedAt ?? ""), end = Date.parse(j.completedAt ?? "");
    if (j.conclusion !== "success" || !Number.isFinite(start) || !Number.isFinite(end) || end < start) { a.valid = false; continue; }
    a.start = Math.min(a.start, start); a.end = Math.max(a.end, end);
    if (end >= startDay && end <= now) {
      let lane = g.lanes.get(j.jobName);
      if (!lane) g.lanes.set(j.jobName, lane = []);
      lane.push({ date: new Date(end).toISOString().slice(0, 10), value: end - start });
    }
  }
  const stats = (samples: Sample[]): LaneStat => {
    const values = samples.map((s) => s.value).sort((a, b) => a - b), days = new Map<string, number[]>();
    for (const s of samples) { let day = days.get(s.date); if (!day) days.set(s.date, day = []); day.push(s.value); }
    return { ...stat(values), n: values.length, days: [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, values]) => ({ date, ...stat(values.sort((a, b) => a - b)), n: values.length })) };
  };
  const pipelines = [...groups.values()].map((g) => {
    const walls: Sample[] = [];
    for (const a of g.attempts.values()) if (a.valid && a.end >= startDay && a.end <= now && Number.isFinite(a.start)) walls.push({ date: new Date(a.end).toISOString().slice(0, 10), value: a.end - a.start });
    return { workflow: g.workflow, event: g.event, runs: walls.length, wall: stats(walls), lanes: [...g.lanes].map(([name, samples]) => ({ name, ...stats(samples) })).sort((a, b) => b.p90 - a.p90 || a.name.localeCompare(b.name)) };
  }).filter((p) => p.runs || p.lanes.length);
  const total = pipelines.reduce((n, p) => n + p.runs, 0);
  pipelines.sort((a, b) => Number(b.runs >= total / 10 && b.runs > 0) - Number(a.runs >= total / 10 && a.runs > 0) || b.wall.p50 - a.wall.p50 || a.workflow.localeCompare(b.workflow) || a.event.localeCompare(b.event));
  return { pipelines };
}
export function timingSamples(jobs: JobRecord[]): TimingSample[] {
  const out: TimingSample[] = [];
  for (const job of jobs) {
    if (job.status !== "completed" || !executed(job) || !job.startedAt || !job.completedAt) continue;
    const created = Date.parse(job.createdAt), started = Date.parse(job.startedAt), completed = Date.parse(job.completedAt);
    if (Number.isNaN(created) || Number.isNaN(started) || Number.isNaN(completed)) continue;
    out.push({ event: job.event, pool: job.pool ?? "unknown", completedAt: job.completedAt, queueWaitMs: Math.max(0, started - created), durationMs: Math.max(0, completed - started) });
  }
  return out;
}
export type PoolTiming = { jobs: number; queueWaitMs: { p50: number; p90: number }; durationMs: { p50: number; p90: number } };
export function summarizeTimings(samples: TimingSample[]): { poolTimings: Record<string, PoolTiming>; poolTimingsByEvent: Record<string, Record<string, PoolTiming>> } {
  const groups = (pick: (s: TimingSample) => string, list: TimingSample[]) => {
    const by = new Map<string, TimingSample[]>();
    for (const s of list) { const g = by.get(pick(s)); if (g) g.push(s); else by.set(pick(s), [s]); }
    return Object.fromEntries([...by].map(([name, group]) => [name, { jobs: group.length,
      queueWaitMs: stat(group.map((s) => s.queueWaitMs).sort((a, b) => a - b)), durationMs: stat(group.map((s) => s.durationMs).sort((a, b) => a - b)) }])) as Record<string, PoolTiming>;
  };
  const byEvent = new Map<string, TimingSample[]>();
  for (const s of samples) { const g = byEvent.get(s.event); if (g) g.push(s); else byEvent.set(s.event, [s]); }
  return { poolTimings: groups((s) => s.pool, samples), poolTimingsByEvent: Object.fromEntries([...byEvent].map(([event, list]) => [event, groups((s) => s.pool, list)])) };
}

const RANK: Record<string, number> = { success: 0, cancelled: 1, timed_out: 2, startup_failure: 3, failure: 3 };
export function summarizeReruns(jobs: JobRecord[]): RerunSummary[] {
  const runs = new Map<string, JobRecord[]>();
  for (const job of jobs) runs.set(`${job.repository}#${job.runId}`, [...(runs.get(`${job.repository}#${job.runId}`) ?? []), job]);
  return [...runs.values()].flatMap((list) => {
    const attempts = Math.max(...list.map((job) => job.attempt));
    if (attempts < 2) return [];
    const outcomes = Array.from({ length: attempts }, (_, i) => {
      const own = list.filter((job) => job.attempt === i + 1 && executed(job));
      if (!own.length || own.some((job) => job.status !== "completed")) return null;
      return own.reduce<string>((worst, job) => (RANK[job.conclusion ?? ""] ?? 0) > (RANK[worst] ?? 0) ? job.conclusion! : worst, "success");
    });
    const first = list[0]!;
    return [{ runId: first.runId, event: first.event, workflowName: first.workflowName, headSha: first.headSha, headBranch: first.headBranch, attempts, outcomes,
      finalConclusion: outcomes[attempts - 1] ?? null,
      repeatedRunnerMs: list.filter((job) => job.attempt >= 2 && executed(job)).reduce((sum, job) => sum + ms(job), 0) }];
  });
}

export type LossTally = { count: number; runnerMs: number };
export function runnerLosses(classified: ClassifiedJob[]): { byPool: Record<string, LossTally>; byJob: Record<string, LossTally>; byDay: Record<string, LossTally> } {
  const out = { byPool: {} as Record<string, LossTally>, byJob: {} as Record<string, LossTally>, byDay: {} as Record<string, LossTally> };
  const add = (table: Record<string, LossTally>, key: string, runnerMs: number) => {
    const entry = (table[key] ??= { count: 0, runnerMs: 0 });
    entry.count++; entry.runnerMs += runnerMs;
  };
  for (const { job, class: cls } of classified) {
    if (cls !== "runner_loss") continue;
    const lost = ms(job);
    add(out.byPool, job.pool ?? "unknown", lost); add(out.byJob, job.jobName, lost);
    if (job.completedAt) add(out.byDay, new Date(job.completedAt).toISOString().slice(0, 10), lost);
  }
  return out;
}

export type MassCancel = { since: string; until: string; runners: string[]; runIds: number[]; jobs: ClassifiedJob[] };
export function detectMassCancel(classified: ClassifiedJob[], { windowMs = 120_000, minRunners = 3 } = {}): MassCancel[] {
  // A merge queue rebuild cancels every in-flight job of the groups behind a change: that is queue invalidation, not lost runners.
  const hits = classified.filter((c) => ["runner_loss", "collateral_cancel", "timeout"].includes(c.class) && c.job.completedAt
    && !(c.class === "collateral_cancel" && c.job.event === "merge_group"))
    .sort((a, b) => Date.parse(a.job.completedAt!) - Date.parse(b.job.completedAt!));
  const found: MassCancel[] = [];
  for (let i = 0; i < hits.length;) {
    const start = Date.parse(hits[i]!.job.completedAt!);
    let end = i;
    while (end + 1 < hits.length && Date.parse(hits[end + 1]!.job.completedAt!) - start <= windowMs) end++;
    const jobs = hits.slice(i, end + 1);
    const runners = [...new Set(jobs.map((c) => c.job.runnerName).filter((r): r is string => !!r))];
    if (runners.length >= minRunners) {
      found.push({ since: jobs[0]!.job.completedAt!, until: jobs.at(-1)!.job.completedAt!, runners, runIds: [...new Set(jobs.map((c) => c.job.runId))], jobs });
      i = end + 1;
    } else i++;
  }
  return found;
}
