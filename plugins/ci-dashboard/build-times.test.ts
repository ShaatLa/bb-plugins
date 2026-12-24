import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "vitest";
import { buildTimeMigrations, buildTimesInputSchema, createBuildTimes } from "./build-times";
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

test("refs are PR numbers or full commit SHAs, at most 200", () => {
  const parse = (refs: string[]) => buildTimesInputSchema.safeParse({ repository: REPO, refs }).success;
  expect(parse(["pr:1", `sha:${sha("a")}`])).toBe(true);
  for (const refs of [[], ["sha:abc1234"], ["pr:0"], ["run:1"], Array.from({ length: 201 }, () => "pr:1")]) expect(parse(refs)).toBe(false);
});
