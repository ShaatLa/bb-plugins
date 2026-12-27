import { QuotaDeferred } from "./github-usage";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test, vi } from "vitest";
import { capOpenSignals } from "./cache-cleanup";
import { classifyJobs } from "./ci-classify";
import type { JobRecord, Signal } from "./ci-jobs-types";
import { queueRemovalEvents } from "./ci-observer";
import { createArtifactFetcher, createBackfill, createLogFetcher, createJobStore, fetchAttemptJobs, jobMigrations, logExcerpt } from "./ci-jobs";
import { buildTimeMigrations, createBuildTimes } from "./build-times";
import type { GitHubRequest } from "./metrics";
import { finishedRuns, poolQueueStates } from "./ci-live";
import { at, failed, fakeGithub, job, LOSS, REPO, runContext, syntheticRun, zip, SHA } from "./test-support";

function setup() {
  const data = syntheticRun(), db = createFakePluginHost().bb.storage.database();
  for (const sql of [...jobMigrations, ...buildTimeMigrations]) db.prepare(sql).run();
  return { data, ...fakeGithub(data), store: createJobStore(db), context: (attempt: number) => runContext(data, attempt) };
}
const signal = () => new AbortController().signal;
test("pagination, annotations and carried jobs across attempts", async () => {
  const { request, calls, store, context } = setup();
  for (let attempt = 1; attempt <= 3; attempt++) { const jobs = await fetchAttemptJobs(request, "o/r", context(attempt)); store.saveAttempt("o/r", context(attempt).id, attempt, jobs, true); }
  const jobs = store.listJobs({ repository: "o/r", since: "2020", until: "2030" });
  expect(jobs).toHaveLength(12);
  expect(jobs.find(j => j.attempt === 3 && j.jobName === "Unit tests")?.carried).toBe(true);
  expect(jobs.find(j => j.attempt === 3 && j.jobName === "Lint")?.carried).toBe(true);
  expect(jobs.find(j => j.attempt === 3 && j.jobName === "Integration tests")?.carried).toBe(false);
  expect(jobs.find(j => j.attempt === 1 && j.jobName === "Unit tests")?.carried).toBe(false);
  expect(calls.some(p => p.endsWith("page=2"))).toBe(true);
  for (const j of jobs) expect(calls.filter(p => p.includes(`/check-runs/${j.jobId}/annotations`)).length).toBe(["failure", "cancelled"].includes(j.conclusion ?? "") ? 1 : 0);
  expect(jobs.find(j => j.attempt === 1 && j.jobName === "Lint")?.annotations[0]?.message).toContain("shutdown signal");
});
test("fetches logs only for failures that could be transient", async () => {
  const { request, context } = setup(); const logs = vi.fn(async (_path: string) => "before\n##[error] broken");
  const jobs = await fetchAttemptJobs(request, "o/r", context(1), logs);
  const id = (name: string) => jobs.find(j => j.jobName === name)!.jobId;
  expect(logs.mock.calls.map(([path]) => path)).toEqual([`/repos/o/r/actions/jobs/${id("Integration tests")}/logs`]);
  expect(jobs.find(j => j.jobName === "Integration tests")?.logExcerpt).toBe("before\n##[error] broken");
  expect(jobs.find(j => j.jobName === "Lint")?.logExcerpt).toBeNull(); // runner loss: no log needed
});
test("backfill respects completed attempts, budget and rate limits", async () => {
  const { data, request, store } = setup(); const run = { ...data.run, status: "completed" };
  const limited = createBackfill({ store, request, budgetPerHour: 1 }); limited.enqueue("o/r", [run]);
  expect(await limited.step(signal())).toMatchObject({ processed: 0, remaining: 3 });
  const clock = () => 1000; const rate = createBackfill({ store, request: async () => { throw new Error("429"); }, now: clock }); rate.enqueue("o/r", [run]);
  expect(await rate.step(signal())).toMatchObject({ processed: 0, pausedUntil: 901000 });
  const full = createBackfill({ store, request }); full.enqueue("o/r", [run]); expect((await full.step(signal())).processed).toBe(3);
  full.enqueue("o/r", [run]); expect((await full.step(signal())).remaining).toBe(0);
});

test("a repeated enqueue asks for stored attempts in one query and never searches the queue", async () => {
  for (const count of [500, 1000, 2000]) {
    const { db, store } = fresh(), prepare = vi.spyOn(db, "prepare");
    const queries = () => prepare.mock.calls.filter(([sql]) => /^SELECT .*FROM ci_attempts\b/.test(sql)).length;
    const add = db.prepare("INSERT INTO ci_attempts (repository, run_id, attempt, completed, fetched_at) VALUES ('o/r', ?, 1, 1, 0)");
    for (let id = 1; id <= count; id += 2) add.run(id);
    add.run(count + 1); // stored, but not part of the input
    const runs = Array.from({ length: count }, (_, i) => ({ ...syntheticRun().run, id: i + 1, status: "completed", run_attempt: 1 }));
    const backfill = createBackfill({ store, request: async () => { throw new Error("offline"); } });
    prepare.mockClear(); backfill.enqueue("o/r", runs);
    expect(queries()).toBe(1);
    const find = vi.spyOn(Array.prototype, "find");
    try { backfill.enqueue("o/r", runs); expect(find).not.toHaveBeenCalled(); } finally { find.mockRestore(); }
    expect(queries()).toBe(2);
    expect((await backfill.step(AbortSignal.abort())).remaining).toBe(count / 2);
    expect(store.completedAttempts("o/r", runs.map((run) => ({ runId: run.id, attempt: 1 }))).size).toBe(count / 2); // not the stored one outside the input
  }
});

test("batch enqueue keeps one item per attempt, skips completed ones and fetches a finished failure first", async () => {
  const { store } = fresh(), paths: string[] = [];
  const backfill = createBackfill({ store, request: async (path) => { paths.push(path); return { body: { total_count: 0, jobs: [] }, hasNext: false }; } });
  const run = (id: number, run_attempt = 1) => ({ ...syntheticRun().run, id, run_attempt, status: "completed", conclusion: "failure", created_at: `2026-10-0${id}T00:00:00Z` });
  for (const attempt of [1, 3]) store.saveAttempt("o/r", 4, attempt, [], true); // the middle attempt of run 4 is missing
  store.saveAttempt("o/r", 3, 1, [], false); // stored, but not complete
  backfill.enqueue("o/r", [run(2), run(1)]); // already queued when the batch arrives
  const batch = [run(1), run(2), run(3), run(4, 3), run(4, 3)];
  backfill.enqueue("o/r", batch); backfill.enqueue("o/r", batch);
  backfill.enqueueFinished("o/r", [run(1)]);
  expect((await backfill.step(AbortSignal.abort())).remaining).toBe(4);
  await backfill.step(signal());
  expect(paths.map((path) => path.match(/runs\/(\d+)\/attempts\/(\d+)/)!.slice(1).join(":"))).toEqual(["1:1", "4:2", "3:1", "2:1"]);
});

test("runs enqueued later but created later are fetched before an older backlog", async () => {
  const { data, request, store } = setup(); const paths: string[] = [];
  const backfill = createBackfill({ store, request: async (path, init) => { paths.push(path); return request(path, init); }, maxPerStep: 1 });
  backfill.enqueue("o/r", [{ ...data.run, status: "completed", run_attempt: 1, created_at: "2020-01-01T00:00:00Z" }]);
  backfill.enqueue("o/r", [{ ...data.run, id: 999, status: "completed", run_attempt: 1, created_at: "2030-01-01T00:00:00Z" }]);
  await backfill.step(signal());
  expect(paths[0]).toContain("/runs/999/");
});

test("a failing attempt is skipped instead of blocking the backfill queue", async () => {
  const { data, request, store } = setup(); const run = { ...data.run, status: "completed" };
  const broken = createBackfill({ store, request: async (path, init) => { if (path.includes("/attempts/1/")) throw new Error("GitHub returned 404."); return request(path, init); } });
  broken.enqueue("o/r", [run]);
  expect(await broken.step(signal())).toMatchObject({ processed: 2, remaining: 0, failed: 1 });
  broken.enqueue("o/r", [run]); expect((await broken.step(signal())).remaining).toBe(0);
});

test("one step spends at most its per-step share of the hourly budget", async () => {
  const { data, request, calls, store } = setup(); const run = { ...data.run, status: "completed" };
  const backfill = createBackfill({ store, request, maxPerStep: 3 }); backfill.enqueue("o/r", [run]);
  const first = await backfill.step(signal());
  expect(calls.length).toBeLessThanOrEqual(3); expect(first.remaining).toBeGreaterThan(0);
});

/** Run 7 has 45 jobs, 31 of them cancelled: 32 requests. Run 8, older, has one job. */
function bigRun() {
  const calls: string[] = [];
  const raw = (id: number, conclusion: string) => ({ id, name: `Job ${id}`, status: "completed", conclusion, created_at: at(0), started_at: at(1), completed_at: at(2), labels: ["self-hosted"], runner_name: "runner-a", runner_group_name: "default", steps: [] });
  const big = Array.from({ length: 45 }, (_, i) => raw(100 + i, i < 31 ? "cancelled" : "success"));
  const request: GitHubRequest = async (path) => {
    calls.push(path);
    return { body: path.includes("/annotations?") ? [] : { jobs: path.includes("/runs/7/") ? big : [raw(200, "success")] }, hasNext: false };
  };
  const run = (id: number, day: number) => ({ ...syntheticRun().run, id, run_attempt: 1, status: "completed", conclusion: "cancelled", created_at: `2026-10-0${day}T00:00:00Z` });
  return { calls, request, runs: [run(7, 2), run(8, 1)] };
}
const storedCounts = (store: ReturnType<typeof createJobStore>) => [7, 8].map((id) => store.listAttemptJobs("o/r", [{ runId: id, attempt: 1 }]).length);

test("an attempt that needs more than one step is finished by the next one, and the queue behind it moves on", async () => {
  const { calls, request, runs } = bigRun(), { store } = fresh();
  const backfill = createBackfill({ store, request });
  backfill.enqueue("o/r", runs);
  expect(await backfill.step(signal())).toMatchObject({ processed: 0, remaining: 2, failed: 0 });
  expect(calls).toHaveLength(25);
  expect(storedCounts(store)).toEqual([0, 0]);
  expect(await backfill.step(signal())).toMatchObject({ processed: 2, remaining: 0, failed: 0 });
  expect(calls).toHaveLength(33); // 32 for run 7, each asked once, and 1 for run 8
  expect(new Set(calls).size).toBe(33);
  expect(storedCounts(store)).toEqual([45, 1]);
});

test("the hourly budget bounds an attempt spread over steps", async () => {
  const { calls, request, runs } = bigRun(), { store } = fresh();
  let now = 0;
  const backfill = createBackfill({ store, request, budgetPerHour: 20, maxPerStep: 25, now: () => now });
  backfill.enqueue("o/r", runs);
  await backfill.step(signal()); await backfill.step(signal());
  expect(calls).toHaveLength(20);
  now = 3_600_000;
  expect(await backfill.step(signal())).toMatchObject({ processed: 2, remaining: 0 });
  expect(calls).toHaveLength(33);
});

test.each([
  ["a rate limit", () => new Error("GitHub returned 403."), 900_000],
  ["a quota deferral", () => new QuotaDeferred({ reason: "reserve", until: 60_000 }), 60_000],
  ["a GitHub error", () => new Error("GitHub returned 500."), 1_800_000],
])("%s in the middle of an attempt keeps what was read and stores the attempt once, whole", async (_name, error, wait) => {
  const { calls, request, runs } = bigRun(), { store } = fresh(), save = vi.spyOn(store, "saveAttempt");
  let now = 0, sent = 0;
  const backfill = createBackfill({ store, now: () => now, request: async (path) => { if (++sent === 10) throw error(); return request(path); } });
  backfill.enqueue("o/r", runs.slice(0, 1));
  expect(await backfill.step(signal())).toMatchObject({ processed: 0, remaining: 1, failed: 0 });
  expect(storedCounts(store)).toEqual([0, 0]);
  now = wait;
  for (let i = 0; i < 2; i++) await backfill.step(signal());
  expect(sent).toBe(33); // the failed request is the only one sent twice
  expect(new Set(calls).size).toBe(32);
  expect(save).toHaveBeenCalledTimes(1);
  expect(storedCounts(store)).toEqual([45, 0]);
});

test("a malformed answer is not kept: the retry asks again", async () => {
  const { calls, request, runs } = bigRun(), { store } = fresh();
  let now = 0, broken = true;
  const backfill = createBackfill({ store, now: () => now, request: async (path) => {
    if (broken && path.includes("/annotations?")) { broken = false; return { body: { message: "unexpected" }, hasNext: false }; }
    return request(path);
  } });
  backfill.enqueue("o/r", runs.slice(0, 1));
  expect(await backfill.step(signal())).toMatchObject({ processed: 0, remaining: 1 });
  now = 1_800_000;
  await backfill.step(signal());
  expect(await backfill.step(signal())).toMatchObject({ processed: 1, remaining: 0, failed: 0 });
  expect(calls).toHaveLength(1 + 32); // the job page before the malformed answer, then the attempt afresh
  expect(storedCounts(store)).toEqual([45, 0]);
});

test("after a restart an unfinished attempt is read again and stored once, whole", async () => {
  const { calls, request, runs } = bigRun(), { db, store } = fresh();
  const before = createBackfill({ store, request });
  before.enqueue("o/r", runs);
  await before.step(signal());
  expect(storedCounts(store)).toEqual([0, 0]);
  const after = createBackfill({ store: createJobStore(db), request });
  after.enqueue("o/r", runs);
  await after.step(signal());
  expect(await after.step(signal())).toMatchObject({ processed: 2, remaining: 0 });
  expect(calls).toHaveLength(25 + 33);
  expect(storedCounts(store)).toEqual([45, 1]);
  expect(db.prepare("SELECT count(*) AS attempts FROM ci_attempts").get()).toEqual({ attempts: 2 });
});

test("a quota deferral retains the queued attempt and resumes at reset", async () => {
  const { data, request, store } = setup();
  let now = 0;
  const until = 60_000;
  const backfill = createBackfill({ store, now: () => now, request: async (path, init) => {
    if (now < until) throw new QuotaDeferred({ reason: "reserve", until });
    return request(path, init);
  } });
  backfill.enqueue("o/r", [{ ...data.run, status: "completed", run_attempt: 1 }]);
  expect(await backfill.step(signal())).toMatchObject({ remaining: 1, failed: 0, pausedUntil: until });
  now = until;
  expect(await backfill.step(signal())).toMatchObject({ remaining: 0, failed: 0, processed: 1 });
});

test("retries failures after 30 minutes and two hours before giving up", async () => {
  const { data, store } = setup(); let now = 0; const request = vi.fn(async () => { throw new Error("500"); });
  const backfill = createBackfill({ store, request, now: () => now }); backfill.enqueue("o/r", [{ ...data.run, run_attempt: 1 }]);
  const step = () => backfill.step(signal());
  expect(await step()).toMatchObject({ remaining: 1, failed: 0 });
  now = 1_799_999; await step(); expect(request).toHaveBeenCalledTimes(1);
  now++; await step(); expect(request).toHaveBeenCalledTimes(2);
  now += 7_200_000; expect(await step()).toMatchObject({ remaining: 0, failed: 1 }); expect(request).toHaveBeenCalledTimes(3);
});

test("log streaming stops at the first error and keeps 30 lines", async () => {
  let cancelled = false, reads = 0;
  const body = new ReadableStream<Uint8Array>({ pull(controller) { reads++; controller.enqueue(new TextEncoder().encode(reads === 1 ? Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("") + "##[error] broken\n" : "extra\n")); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, body }));
  try { const result = await createLogFetcher("token", new AbortController().signal)("/logs"); expect(result.split("\n")).toHaveLength(30); expect(result).toContain("line 11"); expect(result).toContain("##[error] broken"); expect(reads).toBe(2); /* one more read to see that the line after the error is not another error */ expect(cancelled).toBe(true); } finally { vi.unstubAllGlobals(); }
});

// --- storage: slim rows, no skipped jobs, retention ---
const fresh = () => { const db = createFakePluginHost().bb.storage.database(); for (const sql of [...jobMigrations, ...buildTimeMigrations]) db.prepare(sql).run(); return { db, store: createJobStore(db) }; };
const rows = (db: ReturnType<typeof fresh>["db"]) => db.prepare("SELECT job_id, length(data) AS bytes FROM ci_jobs ORDER BY job_id").all() as { job_id: number; bytes: number }[];

test("commit lookups use the (repository, head_sha) index", () => {
  const { db } = fresh();
  for (const sql of ["SELECT 1 FROM ci_jobs WHERE repository = ? AND head_sha = ? AND json_extract(data, '$.event') = 'push' LIMIT 1", "SELECT DISTINCT json_extract(data, '$.jobName') FROM ci_jobs WHERE repository = ? AND head_sha = ? AND conclusion = 'success'"])
    expect(JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("acme/widgets", "x"))).toContain("ci_jobs_head");
});
test("skipped jobs are not stored, yet an executed job repeated from the previous attempt is still carried", () => {
  const { db, store } = fresh();
  store.saveAttempt("acme/widgets", 1, 1, [job({ jobId: 1 }), job({ jobId: 2, jobName: "Lint", conclusion: "skipped", pool: null, labels: [] })], true);
  store.saveAttempt("acme/widgets", 1, 2, [job({ jobId: 3, attempt: 2 }), job({ jobId: 4, attempt: 2, jobName: "Lint", conclusion: "skipped", pool: null, labels: [] })], true);
  expect(rows(db).map(r => r.job_id)).toEqual([1, 3]);
  expect(store.listJobs({ repository: "acme/widgets", since: "2020", until: "2030" }).map(j => [j.jobId, j.carried])).toEqual([[1, false], [3, true]]);
  expect(store.hasCompletedAttempt("acme/widgets", 1, 2)).toBe(true);
});
test("slim rows round-trip every JobRecord shape and are at most half the size of the old format", () => {
  const { db, store } = fresh();
  const shapes = [job({ jobId: 1 }), job({ jobId: 2, conclusion: "failure", failedSteps: ["Run tests"], annotations: [{ level: "failure", title: "t", message: "m" }], logExcerpt: "log", pullRequests: [7], carried: true }),
    job({ jobId: 3, conclusion: "cancelled", labels: ["self-hosted", "linux"], pool: "self-hosted", runnerName: null, runnerGroup: null, startedAt: null, completedAt: null, headBranch: null, workflowName: "" }),
    job({ jobId: 4, labels: [], pool: null }), job({ jobId: 5, status: "in_progress", conclusion: null })];
  store.saveAttempt("acme/widgets", 1, 1, shapes, true);
  expect(store.listJobs({ repository: "acme/widgets", since: "2020", until: "2030" }).sort((a, b) => a.jobId - b.jobId)).toEqual(shapes);
  const [success] = rows(db), before = JSON.stringify(shapes[0]).length;
  expect(success.bytes).toBeLessThanOrEqual(before / 2);
});
test("rows written by earlier versions (full JobRecord JSON) are still read", () => {
  const { db, store } = fresh(), legacy = job({ jobId: 9, headBranch: null });
  db.prepare("INSERT INTO ci_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(legacy.repository, 1, 1, 9, legacy.createdAt, legacy.pool, legacy.conclusion, legacy.headSha, JSON.stringify(legacy));
  store.saveAttempt("acme/widgets", 2, 1, [job({ jobId: 10, runId: 2 })], true);
  expect(store.listJobs({ repository: "acme/widgets", since: "2020", until: "2030" }).map(j => j.jobId)).toEqual([9, 10]);
  expect(store.listJobs({ repository: "acme/widgets", since: "2020", until: "2030" })[0]).toEqual(legacy);
  // A re-run after a legacy attempt still detects carried jobs against the old format.
  store.saveAttempt("acme/widgets", 1, 2, [job({ jobId: 11, attempt: 2 })], true);
  expect(store.listJobs({ repository: "acme/widgets", since: "2020", until: "2030" }).find(j => j.jobId === 11)?.carried).toBe(true);
});
test("startup drops skipped rows stored by earlier versions", () => {
  const { db } = fresh();
  db.prepare("INSERT INTO ci_jobs VALUES ('acme/widgets', 1, 1, 1, '2026-10-20T10:00:00Z', NULL, 'skipped', 'x', '{}')").run();
  createJobStore(db);
  expect(rows(db)).toEqual([]);
});
test("attempts are pruned together with their jobs by the run's age, not by when they were fetched", () => {
  const { db, store } = fresh();
  store.saveAttempt("acme/widgets", 1, 1, [job({ jobId: 1, createdAt: "2026-09-01T10:00:00Z" })], true); // old run, fetched just now
  store.saveAttempt("acme/widgets", 2, 1, [job({ jobId: 2, runId: 2, conclusion: "skipped" })], true); // recent run without stored jobs
  db.prepare("INSERT INTO ci_attempts (repository, run_id, attempt, completed, fetched_at) VALUES ('acme/widgets', 3, 1, 1, ?)").run(Date.parse("2026-09-01T00:00:00Z")); // legacy row
  store.prune("2026-10-01T00:00:00Z");
  expect(db.prepare("SELECT run_id FROM ci_attempts").all()).toEqual([{ run_id: 2 }]);
  expect(rows(db)).toEqual([]);
});
test("jobs and attempts of repositories that are no longer configured are deleted", () => {
  const { db, store } = fresh();
  store.saveAttempt("Acme/Widgets", 1, 1, [job({ jobId: 1, repository: "Acme/Widgets" })], true);
  store.saveAttempt("gone/repo", 1, 1, [job({ jobId: 2, repository: "gone/repo" })], true);
  expect(store.pruneRepositories(["acme/widgets"])).toBe(2);
  expect(db.prepare("SELECT repository FROM ci_jobs").all()).toEqual([{ repository: "Acme/Widgets" }]);
  expect(db.prepare("SELECT repository FROM ci_attempts").all()).toEqual([{ repository: "Acme/Widgets" }]);
});
test("the hard cap drops whole oldest days until the job data fits", () => {
  const { db, store } = fresh();
  for (const [i, day] of ["2026-10-18", "2026-10-19", "2026-10-20"].entries()) for (const k of [0, 1]) store.saveAttempt("acme/widgets", i * 10 + k, 1, [job({ jobId: i * 10 + k, runId: i * 10 + k, createdAt: `${day}T1${k}:00:00Z` })], true);
  const one = rows(db)[0].bytes;
  expect(store.capBytes(10 * one)).toEqual({ removedDays: 0, bytes: 6 * one });
  expect(store.capBytes(4 * one + 1)).toEqual({ removedDays: 1, bytes: 4 * one });
  expect(store.capBytes(one)).toEqual({ removedDays: 2, bytes: 0 });
  expect(store.bytes()).toBe(0);
});
test("open signals are capped at 200, most severe and newest first", () => {
  const signal = (i: number, severity: Signal["severity"]): Signal => ({ id: `s${i}`, kind: "flake", severity, title: "", what: "", where: {}, since: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(), until: null, impact: "", actor: "owner_sre", open: true });
  const all = [...Array.from({ length: 250 }, (_, i) => signal(i, "info")), signal(300, "critical"), signal(301, "warning")];
  const capped = capOpenSignals(all);
  expect(capped).toHaveLength(200);
  expect(capped.slice(0, 2).map(s => s.id)).toEqual(["s300", "s301"]);
  expect(capped.map(s => s.id)).not.toContain("s0");
  expect(capOpenSignals(all.slice(0, 5))).toHaveLength(5);
});

test("fast path: a run that left the live poll is fetched ahead of the backlog and its jobs are stored by the following step", async () => {
  const { data, request, calls, store } = setup();
  const finishedRun = { id: 1001, status: "completed", conclusion: "failure", run_attempt: 1, name: "CI", event: "merge_group", head_branch: "gh-readonly-queue/main/pr-7-abc", head_sha: SHA, pull_requests: [], created_at: "2026-11-05T10:00:00Z" };
  const api: GitHubRequest = async (path, init) => path === "/repos/o/r/actions/runs/1001" ? { body: finishedRun, hasNext: false } : request(path, init);
  // maxPerStep 5 is exactly one attempt of the fixture: only the run that is fetched first gets stored.
  const backfill = createBackfill({ store, request: api, maxPerStep: 5 });
  backfill.enqueue("o/r", [{ ...data.run, id: 999, status: "completed", run_attempt: 1, created_at: "2030-01-01T00:00:00Z" }]);
  // Poll N lists the run as in progress, poll N+1 no longer does.
  const finished = new Set<number>(); let known: Set<number> | undefined;
  for (const poll of [{ runIds: [1001, 5], truncated: false }, { runIds: [5], truncated: false }]) { for (const id of finishedRuns(known, poll)) finished.add(id); known = new Set(poll.runIds); }
  expect([...finished]).toEqual([1001]);
  expect(store.hasCompletedAttempt("o/r", 1001, 1)).toBe(false);
  expect(await backfill.resolveFinished("o/r", finished, signal())).toBe(1);
  expect(finished.size).toBe(0);
  expect(await backfill.step(signal())).toMatchObject({ processed: 1, remaining: 1, storedFailures: 1 });
  expect(calls[0]).toContain("/runs/1001/attempts/1/jobs");
  expect(store.hasCompletedAttempt("o/r", 1001, 1)).toBe(true);
  expect(store.hasCompletedAttempt("o/r", 999, 1)).toBe(false);
});

test("fast path: green and missing runs are dropped, in-progress ones are not enqueued, a rate limit keeps the rest for the next call", async () => {
  const { store } = setup();
  const row = (id: number, status: string, conclusion: string | null) => ({ id, status, conclusion, run_attempt: 1, created_at: "2026-11-05T10:00:00Z" });
  const request: GitHubRequest = async (path) => {
    const id = Number(path.match(/runs\/(\d+)$/)![1]);
    if (id === 2) throw new Error("GitHub returned 404.");
    return { body: id === 1 ? row(1, "completed", "success") : id === 3 ? row(3, "in_progress", null) : row(id, "completed", "skipped"), hasNext: false };
  };
  const backfill = createBackfill({ store, request });
  const ids = new Set([1, 2, 3, 4]), completed: number[] = [];
  expect(await backfill.resolveFinished("o/r", ids, signal(), (run) => completed.push(run.id))).toBe(0);
  expect(ids.size).toBe(0);
  // Every completed run goes to the history, the passed and skipped ones too; a run still going does not.
  expect(completed).toEqual([1, 4]);
  const limited = createBackfill({ store, request: async () => { throw new Error("GitHub returned 403."); } });
  const rest = new Set([10, 11]);
  expect(await limited.resolveFinished("o/r", rest, signal())).toBe(0);
  expect([...rest]).toEqual([10, 11]);
  expect(await limited.step(signal())).toMatchObject({ processed: 0, pausedUntil: expect.any(Number) });
  // One call handles at most a step's share of requests; the rest waits for the next call.
  const bounded = createBackfill({ store, request, maxPerStep: 2 }), many = new Set([4, 5, 6, 7, 8]);
  await bounded.resolveFinished("o/r", many, signal());
  expect([...many]).toEqual([6, 7, 8]);
  // A truncated listing proves nothing about missing runs.
  expect(finishedRuns(new Set([1]), { runIds: [], truncated: true })).toEqual([]);
  expect(finishedRuns(new Set([1]), { runIds: [], truncated: false }, true)).toEqual([]);
  expect(finishedRuns(undefined, { runIds: [], truncated: false })).toEqual([]);
});

test("failed test names come from the matching artifacts only, FAILED entries only, cached per attempt and bounded by the budget", async () => {
  const { store } = setup();
  const junit = '<testsuite><testcase classname="pkg.A" name="passes"/><testcase classname="pkg.A" name="breaks"><failure message="boom">env: SECRET=hunter2</failure></testcase></testsuite>';
  const paths: string[] = [], downloads: string[] = [];
  const request: GitHubRequest = async (path) => { paths.push(path); return { body: { artifacts: [
    { id: 7, name: "test-results-unit", size_in_bytes: 10, created_at: "2026-10-20T10:03:30Z" }, { id: 8, name: "coverage", size_in_bytes: 10, created_at: "2026-10-20T10:03:30Z" }, { id: 9, name: "test-results-old", size_in_bytes: 10, created_at: "2026-10-19T10:03:30Z" }] }, hasNext: false }; };
  const fetchArtifact = async (path: string) => { downloads.push(path); return zip([{ name: "report.xml", data: junit }]); };
  const backfill = createBackfill({ store, request, fetchArtifact });
  const jobs = [job({ conclusion: "failure" })], globs = [/^test-results-/];
  expect(await backfill.failedTests("o/r", { id: 1, attempt: 1 }, jobs, globs, signal())).toEqual(["pkg.A.breaks"]);
  expect(downloads).toEqual(["/repos/o/r/actions/artifacts/7/zip"]);
  expect(backfill.cachedFailureMessages("o/r", { id: 1, attempt: 1 }, globs)).toEqual({ "pkg.A.breaks": "boom | env: SECRET=…" });
  await backfill.failedTests("o/r", { id: 1, attempt: 1 }, jobs, globs, signal());
  expect(paths).toHaveLength(1);
  expect(await backfill.failedTests("o/r", { id: 2, attempt: 1 }, jobs, [], signal())).toBeNull();
  expect(await createBackfill({ store, request, fetchArtifact, budgetPerHour: 1 }).failedTests("o/r", { id: 3, attempt: 1 }, jobs, globs, signal())).toBeNull();
});

test("a failed log or artifact response is cancelled, not left open", async () => {
  let cancelled = 0;
  const body = () => new ReadableStream<Uint8Array>({ cancel() { cancelled++; } });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 500, headers: new Headers(), body: body() })));
  try {
    await expect(createLogFetcher("token", signal())("/logs")).rejects.toThrow("Log fetch 500");
    await expect(createArtifactFetcher("token", signal())("/zip", 10)).rejects.toThrow("Artifact fetch 500");
    expect(cancelled).toBe(2);
  } finally { vi.unstubAllGlobals(); }
});

test("logExcerpt keeps up to 30 lines before the first error and the error lines right after it", () => {
    const lines = [...Array.from({ length: 40 }, (_, i) => `l${i}`), "##[error]exit 130", "##[error]shutdown signal", "after"];
    const text = logExcerpt(lines.join("\n"))!.split("\n");
    expect(text).toHaveLength(31);
    expect(text.slice(-2)).toEqual(["##[error]exit 130", "##[error]shutdown signal"]);
    expect(logExcerpt("no errors")).toBeNull();
});

// --- inherited merge queue failures ---
const BUILD = { match: "pkg/core: build failed" };
const sha = (c: string) => c.repeat(40);
/** A failed group run attempt of PR `pr`: its head branch names the PR, its head commit is `head`. */
const group = (pr: number, runId: number, head: string, over: Partial<JobRecord> = {}, minute = 5) => failed({ event: "merge_group", headBranch: `gh-readonly-queue/main/pr-${pr}-${head.slice(0, 7)}`, runId, jobId: runId * 10, headSha: head, buildFailure: BUILD, ...over }, minute);
function inheritance(jobs: JobRecord[], parents: Record<string, string>, options: { budgetPerHour?: number; now?: () => number } = {}) {
  const db = createFakePluginHost().bb.storage.database();
  for (const sql of [...jobMigrations, ...buildTimeMigrations]) db.prepare(sql).run();
  const store = createJobStore(db), calls: string[] = [];
  for (const j of jobs) store.saveAttempt(REPO, j.runId, j.attempt, [j], true);
  // The default branch commit the queue starts from has its own push run, which ends the walk.
  store.saveAttempt(REPO, 1, 1, [job({ runId: 1, jobId: 1, event: "push", headBranch: "main", headSha: sha("1") })], true);
  const request: GitHubRequest = async (path) => { calls.push(path); const parent = parents[path.split("/").pop()!]; return { body: { parents: parent ? [{ sha: parent }] : [] }, hasNext: false }; };
  const backfill = createBackfill({ store, request, ...options });
  const stored = () => classifyJobs(store.listJobs({ repository: REPO, since: "2020", until: "2030" }));
  return { calls, stored, add: (j: JobRecord) => store.saveAttempt(REPO, j.runId, j.attempt, [j], true), resolve: () => backfill.resolveInherited(REPO, stored(), signal()), of: (runId: number) => stored().find((c) => c.job.runId === runId)! };
}
test("a group built on the failed group ahead inherits its failure, and the line says so", async () => {
  const { resolve, of, calls, stored } = inheritance([group(7, 50, sha("a")), group(8, 51, sha("b"))], { [sha("a")]: sha("1"), [sha("b")]: sha("a") });
  expect(await resolve()).toBe(2);
  expect(of(51).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
  expect(of(50).job.inheritedFrom).toBeNull();
  expect(of(51)).toMatchObject({ class: "real", reason: "build or setup failed, inherited from #7", evidence: BUILD.match });
  expect(of(50).reason).toBe("build or setup failed");
  expect(calls).toEqual(expect.arrayContaining([`/repos/${REPO}/git/commits/${sha("a")}`, `/repos/${REPO}/git/commits/${sha("b")}`]));
  expect(calls).toHaveLength(2);
  const lines = queueRemovalEvents(REPO, stored()).map((event) => event.render());
  expect(lines.find((line) => line.startsWith("PR #8"))).toContain("PR #8 removed (inherited from #7) · Unit tests: real (build or setup failed) inherited from #7");
  expect(lines.find((line) => line.startsWith("PR #7"))).toContain("PR #7 removed from merge queue · Unit tests: real (build or setup failed) ·");
});
test("a group checked before the group ahead was stored is re-checked from the cached parent and then inherits", async () => {
  const { resolve, of, calls, add } = inheritance([group(8, 51, sha("b"))], { [sha("a")]: sha("1"), [sha("b")]: sha("a") }, { now: () => Date.parse(at(10)) });
  await resolve();
  expect(of(51).job.inheritedFrom).toBeNull();
  add(group(7, 50, sha("a")));
  await resolve();
  expect(of(51).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
  // B's parent came from the cache; only A's own parent was asked for.
  expect(calls.filter((path) => path.endsWith(sha("b")))).toHaveLength(1);
});
test("a group in between that did not run the job passes the base through; one that ran and passed it stops the walk", async () => {
  const docsOnly = group(9, 52, sha("x"), { jobName: "Docs", conclusion: "success", failedSteps: [], annotations: [] });
  const through = inheritance([group(7, 50, sha("a")), docsOnly, group(8, 51, sha("b"))], { [sha("a")]: sha("1"), [sha("x")]: sha("a"), [sha("b")]: sha("x") });
  await through.resolve();
  expect(through.of(51).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
  const passed = group(9, 52, sha("x"), { conclusion: "success", failedSteps: [], annotations: [] });
  const stopped = inheritance([group(7, 50, sha("a")), passed, group(8, 51, sha("b"))], { [sha("a")]: sha("1"), [sha("x")]: sha("a"), [sha("b")]: sha("x") });
  await stopped.resolve();
  expect(stopped.of(51).job.inheritedFrom).toBeNull();
});
test("a group in between that is not stored at all (cancelled by a rebuild) passes the base through", async () => {
  const gap = inheritance([group(7, 50, sha("a")), group(8, 51, sha("b"))], { [sha("a")]: sha("1"), [sha("x")]: sha("a"), [sha("b")]: sha("x") });
  await gap.resolve();
  expect(gap.of(51).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
});
test("another job or another signature is not inherited", async () => {
  const other = inheritance([group(7, 50, sha("a")), group(8, 51, sha("b"), { jobName: "Integration" })], { [sha("b")]: sha("a") });
  await other.resolve();
  expect(other.of(51).job.inheritedFrom).toBeNull();
  const different = inheritance([group(7, 50, sha("a")), group(8, 51, sha("b"), { buildFailure: { match: "pkg/other: build failed" } })], { [sha("b")]: sha("a") });
  await different.resolve();
  expect(different.of(51)).toMatchObject({ reason: "build or setup failed", job: { inheritedFrom: null } });
  // No signal on either side: the same job failing the same class on the failed group's commit is inherited.
  const plain = inheritance([group(7, 50, sha("a"), { buildFailure: null }), group(8, 51, sha("b"), { buildFailure: null })], { [sha("b")]: sha("a") });
  await plain.resolve();
  expect(plain.of(51).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
  // A signal on one side only is not the same failure.
  const oneSided = inheritance([group(7, 50, sha("a")), group(8, 51, sha("b"), { buildFailure: null })], { [sha("b")]: sha("a") });
  await oneSided.resolve();
  expect(oneSided.of(51).job.inheritedFrom).toBeNull();
});
test("a base that is no group head is not inherited; the answer is cached and never asked again", async () => {
  const { resolve, of, calls } = inheritance([group(7, 50, sha("a")), group(7, 50, sha("a"), { attempt: 2, jobId: 501 }, 8)], { [sha("a")]: sha("1") });
  expect(await resolve()).toBe(2);
  expect(of(50).job.inheritedFrom).toBeNull();
  expect(calls).toHaveLength(1); // two attempts of one head: one request
  expect(await resolve()).toBe(0);
  expect(calls).toHaveLength(1);
});
test("a chain A, B, C with the same failure traces C back to A; runner losses are never checked", async () => {
  const { resolve, of, calls } = inheritance([group(7, 50, sha("a")), group(8, 51, sha("b")), group(9, 52, sha("c")), group(10, 53, sha("d"), { buildFailure: null, annotations: [{ level: "failure", title: "", message: LOSS }] })],
    { [sha("a")]: sha("1"), [sha("b")]: sha("a"), [sha("c")]: sha("b"), [sha("d")]: sha("c") });
  await resolve();
  expect(of(52).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
  expect(of(51).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
  expect(of(50).job.inheritedFrom).toBeNull();
  expect(of(53).class).toBe("runner_loss");
  expect(of(53).job.inheritedFrom).toBeUndefined();
  expect(calls).toHaveLength(3); // c, b and a, each asked once
});
test("the lookup is charged to the budget; without budget the job stays unchecked and is retried after the refill", async () => {
  let time = 0;
  const { resolve, of, calls, stored } = inheritance([group(7, 50, sha("a")), group(8, 51, sha("b"), {}, 9)], { [sha("a")]: sha("1"), [sha("b")]: sha("a") }, { budgetPerHour: 1, now: () => time });
  expect(await resolve()).toBe(0);
  expect(calls).toHaveLength(1); // the one token went to B's base; A's base found no budget
  expect(of(51).job.inheritedFrom).toBeUndefined();
  const [held] = queueRemovalEvents(REPO, stored().filter((c) => c.job.runId === 51), 0, Date.parse(at(9)) + 60_000);
  expect(held).toBeUndefined(); // waiting for the check instead of charging PR #8
  expect(queueRemovalEvents(REPO, stored().filter((c) => c.job.runId === 51), 0, Date.parse(at(9)) + 16 * 60_000)[0]!.render()).toContain("PR #8 removed from merge queue");
  time = 3_600_000;
  expect(await resolve()).toBe(2);
  expect(of(51).job.inheritedFrom).toEqual({ pullRequest: 7, runId: 50 });
  expect(calls).toHaveLength(2);
});

test("deployment lookup identifies a PR from its merge group", () => {
  const { store } = setup(), repository = "owner/repo";
  store.saveAttempt(repository, 1, 1, [job({ repository, runId: 1, event: "merge_group", headBranch: "gh-readonly-queue/main/pr-12-abc", headSha: "landing" })], true);
  expect(store.landedPullRequest(repository, "landing")).toBe(12);
  expect(store.landedPullRequest(repository, "unknown")).toBeNull();

});

// --- per-attempt build times outlive the job rows ---
const buildTimes = (db: ReturnType<typeof fresh>["db"], refs: string[] = [`sha:${SHA}`]) => createBuildTimes(db).report(REPO, refs, { polledAt: null, truncated: false }, 300, 0).items;
/** Attempt 1 ran 10:00–10:05; attempt 2 repeats its job and reruns one 11:00–11:03, a minute of each waiting. */
const first = () => [job({ jobId: 1, createdAt: at(0), startedAt: at(1), completedAt: at(5) })];
const second = () => [job({ jobId: 2, attempt: 2, createdAt: at(0), startedAt: at(1), completedAt: at(5) }), job({ jobId: 3, attempt: 2, jobName: "Integration", createdAt: at(60), startedAt: at(61), completedAt: at(63) })];
const both = { ref: `sha:${SHA}`, status: "complete", buildMs: 8 * 60_000, queueMs: 2 * 60_000, reruns: 1, measuredAttempts: 2, missingAttempts: 0 };

test("build times are the same after prune and after the size cap deleted the job rows", () => {
  for (const drop of [(store: ReturnType<typeof fresh>["store"]) => store.prune("2030"), (store: ReturnType<typeof fresh>["store"]) => { store.capBytes(0); }]) {
    const { db, store } = fresh();
    store.saveAttempt(REPO, 1, 1, first(), true);
    store.saveAttempt(REPO, 1, 2, second(), true);
    const before = buildTimes(db);
    expect(before).toEqual([both]);
    drop(store);
    expect(store.listJobs({ repository: REPO, since: "2020", until: "2030" })).toEqual([]);
    expect(buildTimes(db)).toEqual(before);
  }
});

test("attempts stored before the update get totals, unless the size cap already took part of their jobs, whatever was backfilled since", () => {
  const { db, store } = fresh();
  const day = (d: number, minute: number) => `2026-10-0${d}T10:0${minute}:00Z`;
  const on = (d: number, jobId: number, headSha: string) => job({ jobId, headSha, createdAt: day(d, 0), startedAt: day(d, 1), completedAt: day(d, 2) });
  store.saveAttempt(REPO, 1, 1, [on(1, 1, "a".repeat(40)), on(2, 2, "a".repeat(40))], true);
  store.saveAttempt(REPO, 2, 1, [on(3, 3, "b".repeat(40))], true);
  db.prepare("DELETE FROM ci_attempt_times").run();
  expect(store.capBytes(store.bytes() - 1)).toMatchObject({ removedDays: 1 });
  // A backfill then stores a job older than everything the cut attempt has left.
  store.saveAttempt(REPO, 3, 1, [on(1, 4, "c".repeat(40))], true);
  createJobStore(db);
  expect(buildTimes(db, [`sha:${"a".repeat(40)}`, `sha:${"b".repeat(40)}`, `sha:${"c".repeat(40)}`]).map((item) => item.status)).toEqual(["none", "complete", "complete"]);
});

test("a rerun stored after its predecessor's rows were pruned counts only its own jobs, and totals are final", () => {
  const { db, store } = fresh();
  store.saveAttempt(REPO, 1, 1, first(), true);
  store.prune("2030");
  store.saveAttempt(REPO, 1, 2, second(), true);
  expect(buildTimes(db)).toEqual([both]);
  store.saveAttempt(REPO, 1, 1, [job({ jobId: 1, createdAt: at(0), startedAt: at(30), completedAt: at(50) })], true);
  expect(buildTimes(db)).toEqual([both]);
  store.saveAttempt(REPO, 2, 1, [job({ jobId: 4, runId: 2, headSha: "c".repeat(40), completedAt: null })], true);
  store.saveAttempt(REPO, 2, 2, [job({ jobId: 5, runId: 2, attempt: 2, headSha: "c".repeat(40) })], true);
  expect(buildTimes(db, [`sha:${"c".repeat(40)}`])).toMatchObject([{ status: "none", measuredAttempts: 0, missingAttempts: 2 }]);
});

test("a rerun stored before its predecessor gets its totals as soon as the predecessor arrives", () => {
  const { db, store } = fresh();
  store.saveAttempt(REPO, 1, 2, second(), true);
  expect(buildTimes(db)).toMatchObject([{ status: "none" }]);
  store.saveAttempt(REPO, 1, 1, first(), true);
  const before = buildTimes(db);
  expect(before).toEqual([both]);
  store.prune("2030");
  expect(store.listJobs({ repository: REPO, since: "2020", until: "2030" })).toEqual([]);
  expect(buildTimes(db)).toEqual(before);
});

test("recentStarts gives one latest start per pool, the same pool states as reading the job records", () => {
  const db = createFakePluginHost().bb.storage.database();
  for (const sql of [...jobMigrations, ...buildTimeMigrations]) db.prepare(sql).run();
  const store = createJobStore(db);
  const row = (jobId: number, pool: string | null, createdAt: string, startedAt: string | null) => job({ jobId, pool, labels: pool === null ? [] : [pool], createdAt, startedAt });
  store.saveAttempt(REPO, 1, 1, [
    row(1, "linux", "2026-10-20T09:00:00Z", "2026-10-20T09:00:05Z"),
    row(2, "linux", "2026-10-20T10:00:00Z", "2026-10-20T12:30:00+02:00"), // 10:30Z: an offset is not compared as text
    row(3, "linux", "2026-10-20T10:01:00Z", "2026-10-20T10:20:00.250Z"),
    row(4, "mac", "2026-10-20T11:59:59Z", "2026-10-20T11:59:59.500Z"),
    row(5, "never-started", "2026-10-20T11:00:00Z", null),
    row(6, null, "2026-10-20T11:00:00Z", "2026-10-20T11:00:05Z"),
    row(7, "before", "2026-10-20T08:59:59Z", "2026-10-20T11:59:00Z"),
    row(8, "after", "2026-10-20T12:00:01Z", "2026-10-20T12:00:02Z"),
    // Forms Date.parse takes that SQLite's date functions round up or refuse.
    row(10, "fraction", "2026-10-20T10:02:00Z", "2026-10-20T10:20:00.2509Z"),
    row(11, "compact-offset", "2026-10-20T10:03:00Z", "2026-10-20T10:20:00+0200"),
  ], true);
  // A row of the earlier format holds the whole record in `data`.
  const legacy = row(9, "windows", "2026-10-20T09:30:00Z", "2026-10-20T09:31:00Z");
  db.prepare("INSERT INTO ci_jobs VALUES (?, 2, 1, 9, ?, ?, ?, ?, ?)").run(REPO, legacy.createdAt, legacy.pool, legacy.conclusion, legacy.headSha, JSON.stringify({ ...legacy, runId: 2 }));
  const window = { repository: REPO, since: "2026-10-20T09:00:00.000Z", until: "2026-10-20T12:00:00.000Z" };
  // What the query hands to JS: one number per pool, never the stored starts or a list of them.
  const prepare = db.prepare.bind(db), returned: unknown[] = [];
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const statement = prepare(sql), all = statement.all.bind(statement);
    statement.all = (...args: unknown[]) => { const rows = all(...args); returned.push(...rows); return rows; };
    return statement;
  });
  const starts = store.recentStarts(window);
  spy.mockRestore();
  expect(returned).toEqual(starts.map(({ pool, startedAt }) => ({ pool, latest: Date.parse(startedAt) })));
  expect(starts).toEqual([
    { pool: "linux", startedAt: "2026-10-20T10:30:00.000Z" },
    { pool: "windows", startedAt: "2026-10-20T09:31:00.000Z" },
    { pool: "fraction", startedAt: "2026-10-20T10:20:00.250Z" },
    { pool: "compact-offset", startedAt: "2026-10-20T08:20:00.000Z" },
    { pool: "mac", startedAt: "2026-10-20T11:59:59.500Z" },
  ]);
  const records = store.listJobs(window).flatMap((item) => item.startedAt ? [{ pool: item.pool, startedAt: item.startedAt }] : []);
  const live = [row(20, "linux", "2026-10-20T11:00:00Z", null), row(21, "mac", "2026-10-20T11:59:00Z", "2026-10-20T12:00:30Z")];
  live[0]!.status = "queued"; live[1]!.status = "in_progress";
  const now = Date.parse("2026-10-20T12:01:00Z");
  for (const jobs of [[], live]) expect(poolQueueStates(jobs, starts, now)).toEqual(poolQueueStates(jobs, records, now));
});
