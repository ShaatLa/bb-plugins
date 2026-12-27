import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";
import { buildTimeMigrations, buildTimesInputSchema, createBuildTimes, type NotedRun } from "./build-times";
import { at, job, REPO } from "./test-support";

const sha = (c: string) => c.repeat(40);
const minutes = (n: number) => n * 60_000;
function setup() {
  const db = createFakePluginHost().bb.storage.database();
  for (const sql of buildTimeMigrations) db.prepare(sql).run();
  const times = createBuildTimes(db);
  const read = (...refs: string[]) => times.report(REPO, refs, { polledAt: null, truncated: false }, 300, 0).items;
  return { times, read };
}
/** A job of pull request 7 that waited from `created` to `started` and ended at `ended` (minutes after 10:00). */
const ran = (created: number, started: number, ended: number, over = {}) => job({ event: "pull_request", pullRequests: [7], headSha: sha("a"), createdAt: at(created), startedAt: at(started), completedAt: at(ended), ...over });

test("one call for several PRs and commits: overlaps count once, a rerun adds only its own jobs, a merge queue run is found by its PR", () => {
  const { times, read } = setup();
  expect(times.save(REPO, 1, 1, [ran(0, 2, 10), ran(1, 3, 8)])).toBe(true);
  expect(times.save(REPO, 2, 1, [ran(0, 4, 12)])).toBe(true);
  // Attempt 2 lists the job of attempt 1 again; no job rows are left to mark it carried.
  expect(times.save(REPO, 1, 2, [ran(0, 2, 10), ran(20, 21, 25)])).toBe(true);
  const queued = { event: "merge_group", headBranch: "gh-readonly-queue/main/pr-7-abc", pullRequests: [], headSha: sha("b") };
  expect(times.save(REPO, 3, 1, [ran(30, 31, 40, queued)])).toBe(true);
  expect(read("pr:7", `sha:${sha("B")}`, `sha:${sha("a")}`)).toEqual([
    { ref: "pr:7", status: "complete", buildMs: minutes(27), queueMs: minutes(6), reruns: 1, measuredAttempts: 4, missingAttempts: 0 },
    { ref: `sha:${sha("B")}`, status: "complete", buildMs: minutes(10), queueMs: minutes(1), reruns: 0, measuredAttempts: 1, missingAttempts: 0 },
    { ref: `sha:${sha("a")}`, status: "complete", buildMs: minutes(17), queueMs: minutes(5), reruns: 1, measuredAttempts: 3, missingAttempts: 0 },
  ]);
});

test("missing data is marked and never shown as zero", () => {
  const { times, read } = setup();
  expect(read("pr:1")).toEqual([{ ref: "pr:1", status: "none", buildMs: null, queueMs: null, reruns: null, measuredAttempts: 0, missingAttempts: 0 }]);
  times.note(REPO, [{ id: 1, run_attempt: 2, head_sha: sha("a"), pull_requests: [7] }]);
  expect(times.save(REPO, 1, 1, [ran(0, 1, 5)])).toBe(true);
  expect(read("pr:7")).toEqual([{ ref: "pr:7", status: "partial", buildMs: minutes(5), queueMs: minutes(1), reruns: 1, measuredAttempts: 1, missingAttempts: 1 }]);
  expect(times.save(REPO, 2, 1, [ran(0, 1, 5, { pullRequests: [], headSha: sha("c"), completedAt: null })])).toBe(false);
  expect(read(`sha:${sha("c")}`)).toMatchObject([{ status: "none", buildMs: null, queueMs: null, reruns: null, missingAttempts: 1 }]);
  // Cancelled while still waiting for a machine: the whole span is a wait.
  expect(times.save(REPO, 3, 1, [ran(0, 0, 7, { pullRequests: [], headSha: sha("d"), conclusion: "cancelled", startedAt: null })])).toBe(true);
  expect(read(`sha:${sha("d")}`)).toMatchObject([{ status: "complete", buildMs: minutes(7), queueMs: minutes(7) }]);
  // Only skipped jobs: GitHub's complete listing says nothing ran.
  expect(times.save(REPO, 4, 1, [ran(0, 1, 5, { pullRequests: [], headSha: sha("e"), conclusion: "skipped" })])).toBe(true);
  expect(read(`sha:${sha("e")}`)).toMatchObject([{ status: "complete", buildMs: 0, queueMs: 0, reruns: 0 }]);
  times.note(REPO, [{ id: 3, head_sha: sha("d"), pull_requests: [{ number: 3 }] }]);
  expect(read("pr:3")).toMatchObject([{ status: "complete", buildMs: minutes(7), queueMs: minutes(7) }]);
  // Completed before it was created: no time, not zero. A start before the creation is only no wait.
  const own = (c: string) => ({ pullRequests: [], headSha: sha(c) });
  expect(times.save(REPO, 5, 1, [ran(5, 1, 3, own("f"))])).toBe(false);
  expect(times.save(REPO, 6, 1, [ran(5, 5, 3, { ...own("f"), conclusion: "cancelled", startedAt: null })])).toBe(false);
  expect(read(`sha:${sha("f")}`)).toMatchObject([{ status: "none", buildMs: null, queueMs: null, missingAttempts: 2 }]);
  expect(times.save(REPO, 7, 1, [ran(5, 1, 8, own("9"))])).toBe(true);
  expect(read(`sha:${sha("9")}`)).toMatchObject([{ status: "complete", buildMs: minutes(3), queueMs: 0 }]);
});

test("coverage is continuous while loads touch, restarts after a gap and makes the answer stale with old windows", () => {
  const { times } = setup();
  const load = (since: number, until: number, staleWindows = 0) => times.ingest(REPO, { records: { runs: [] }, coverage: { since: at(since), until: at(until) }, metrics: { quality: { staleWindows } } });
  const answer = (now: number, truncated = false) => times.report(REPO, ["pr:1"], { polledAt: at(now), truncated }, 30, Date.parse(at(now)));
  load(0, 10);
  load(5, 20);
  expect(answer(21)).toMatchObject({ coveredSince: at(0), checkedAt: new Date(at(20)).toISOString(), stale: false });
  expect(answer(31).stale).toBe(true);
  expect(answer(21, true).stale).toBe(true);
  load(5, 20, 2);
  expect(answer(21).stale).toBe(true);
  load(30, 40);
  expect(answer(41)).toMatchObject({ coveredSince: at(30), stale: false });
});

test("a repeated publication reads the stored attempts once and writes only what changed, atomically", () => {
  const db = createFakePluginHost().bb.storage.database();
  for (const sql of buildTimeMigrations) db.prepare(sql).run();
  const executed: string[] = [];
  const tracked = { transaction: db.transaction.bind(db), prepare: (sql: string) => {
    const statement = db.prepare(sql);
    const counted = { raw: () => { statement.raw(); return counted; }, ...Object.fromEntries((["run", "get", "all"] as const).map((method) => [method, (...args: unknown[]) => { executed.push(sql); return statement[method](...args); }])) };
    return counted;
  } } as unknown as typeof db;
  const times = createBuildTimes(tracked);
  const publish = (runs: NotedRun[], until: number, metrics = {}) => {
    executed.length = 0;
    times.ingest(REPO, { records: { runs }, coverage: { since: at(0), until: at(until) }, metrics });
    return { reads: executed.filter((sql) => /^SELECT .* FROM ci_attempt_times/.test(sql)).length, writes: executed.filter((sql) => /^(INSERT INTO|UPDATE|DELETE FROM) ci_attempt_times/.test(sql)).length };
  };
  const rows = () => db.prepare("SELECT run_id, attempt, head_sha, pull_requests, excluded FROM ci_attempt_times ORDER BY run_id, attempt").raw().all();
  const runs: NotedRun[] = [
    { id: 1, run_attempt: 2, head_sha: sha("a"), pull_requests: [7, 7] },
    { id: 2 },
    { id: 3, head_sha: sha("c"), pull_requests: [], draftDeferred: true },
    { id: 4, run_attempt: 2, head_sha: sha("d"), pull_requests: [], conclusion: "skipped" },
  ];
  expect(publish(runs, 10)).toEqual({ reads: 1, writes: 6 });
  expect(publish(runs, 15)).toEqual({ reads: 1, writes: 0 });
  expect(db.prepare("SELECT until FROM ci_attempt_coverage").pluck().get()).toBe(at(15));
  expect(publish([...runs, { id: 5, head_sha: sha("e"), pull_requests: [] }], 20)).toEqual({ reads: 1, writes: 1 });
  // A PR and a SHA that arrive late, a new attempt and a late deferral; a run listed twice sees its own write.
  const later: NotedRun[] = [{ id: 2, head_sha: sha("b"), pull_requests: [8] }, { id: 2, head_sha: sha("b"), pull_requests: [8] }, { id: 1, run_attempt: 3, head_sha: sha("a"), pull_requests: [7], draftDeferred: true }];
  const before = rows();
  expect(() => publish(later, 25, { get quality(): never { throw new Error("stopped"); } })).toThrow("stopped");
  expect(rows()).toEqual(before);
  expect(publish(later, 25)).toEqual({ reads: 1, writes: 3 });
  expect(rows()).toEqual([
    [1, 1, sha("a"), "[7]", 0], [1, 2, sha("a"), "[7]", 0], [1, 3, sha("a"), "[7]", 1],
    [2, 1, sha("b"), "[8]", 0], [3, 1, sha("c"), "[]", 1], [4, 1, sha("d"), "[]", 0], [5, 1, sha("e"), "[]", 0],
  ]);
  const report = () => times.report(REPO, ["pr:8", `sha:${sha("b")}`, "pr:7"], { polledAt: null, truncated: false }, 300, 0).items.map((item) => item.missingAttempts);
  expect(report()).toEqual([1, 1, 2]);
});

test("rows stored before the lookup indexes are found through them, and no lookup walks every attempt", () => {
  const db = createFakePluginHost().bb.storage.database();
  const [table, coverage, ...indexes] = buildTimeMigrations;
  for (const sql of [table!, coverage!]) db.prepare(sql).run();
  const add = db.prepare("INSERT INTO ci_attempt_times VALUES (?, ?, 1, ?, ?, 1, 10, '[[1,2]]', 1, 0)");
  for (let id = 1; id <= 200; id++) add.run(REPO, id, id.toString(16).padStart(40, "0"), JSON.stringify([id, 500]));
  for (const sql of indexes) db.prepare(sql).run();
  const prepared: string[] = [];
  const times = createBuildTimes({ transaction: db.transaction.bind(db), prepare: (sql: string) => { prepared.push(sql); return db.prepare(sql); } } as unknown as typeof db);
  const read = (refs: string[]) => times.report(REPO, refs, { polledAt: null, truncated: false }, 300, 0).items.map((item) => item.measuredAttempts);
  expect(read(Array.from({ length: 200 }, (_, index) => `pr:${index + 1}`))).toEqual(Array(200).fill(1));
  // The same attempt asked for by PR and by commit, and twice, counts once in each answer.
  expect(read(["pr:42", "pr:42", `sha:${"2A".padStart(40, "0")}`, "pr:500", "pr:501"])).toEqual([1, 1, 1, 200, 0]);
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${prepared.find((sql) => sql.includes("UNION ALL"))}`).all(REPO, "[]", REPO, "[]").map((row) => (row as { detail: string }).detail);
  expect(plan.filter((detail) => /^(SEARCH|SCAN) (ci_attempt_times|p|t)\b/.test(detail)).sort()).toEqual([
    "SEARCH ci_attempt_times USING COVERING INDEX ci_attempt_times_sha (repository=? AND head_sha=?)",
    "SEARCH ci_attempt_times USING INTEGER PRIMARY KEY (rowid=?)",
    "SEARCH p USING PRIMARY KEY (repository=? AND number=?)",
    "SEARCH t USING COVERING INDEX sqlite_autoindex_ci_attempt_times_1 (repository=? AND run_id=? AND attempt=?)",
  ]);
  // A skipped verdict removes an unmeasured attempt and its links.
  times.note(REPO, [{ id: 900, pull_requests: [9, 10] }]);
  times.note(REPO, [{ id: 900, pull_requests: [9, 10], conclusion: "skipped" }]);
  expect(db.prepare("SELECT count(*) FROM ci_attempt_pulls WHERE run_id = 900").pluck().get()).toBe(0);
});

test("refs are PR numbers or full commit SHAs, at most 200", () => {
  const parse = (refs: string[]) => buildTimesInputSchema.safeParse({ repository: REPO, refs }).success;
  expect(parse(["pr:1", `sha:${sha("a")}`])).toBe(true);
  for (const refs of [[], ["sha:abc1234"], ["pr:0"], ["run:1"], Array.from({ length: 201 }, () => "pr:1")]) expect(parse(refs)).toBe(false);
});
