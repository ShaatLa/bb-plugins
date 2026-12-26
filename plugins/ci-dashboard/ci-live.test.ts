import { describe, expect, it } from "vitest";
import type { JobRecord, Signal } from "./ci-jobs-types";
import { createIncidentTracker, detectStalls, fetchCompletedRuns, fetchLiveJobs, fetchRunsByConclusion, poolQueueStates } from "./ci-live";

const base = (pool: string, runId: number, status: string, createdAt = "2026-11-05T09:50:00Z", startedAt: string | null = null): JobRecord => ({
  repository: "acme/widgets", runId, attempt: 1, jobId: runId, workflowName: "CI", jobName: "test", event: "push",
  headBranch: "main", headSha: "sha", pullRequests: [], status, conclusion: null, labels: [], pool, runnerName: null,
  runnerGroup: null, createdAt, startedAt, completedAt: null, failedSteps: [], annotations: [], logExcerpt: null, carried: false,
});

describe("live runner pools", () => {
  it("reproduces the 10:02Z stall while leaving the healthy pool alone", () => {
    const jobs = Array.from({ length: 10 }, (_, i) => base("self-hosted", i + 1, "queued", "2026-11-05T07:30:00Z"))
      .concat([base("other-pool", 20, "in_progress", "2026-11-05T09:55:00Z", "2026-11-05T09:55:00Z")]);
    const states = poolQueueStates(jobs, [{ pool: "self-hosted", startedAt: "2026-11-05T07:38:00Z" }], Date.parse("2026-11-05T10:02:00Z"));
    const signals = detectStalls(states, {}, Date.parse("2026-11-05T10:02:00Z"));
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ kind: "pool_stall", severity: "critical", since: "2026-11-05T07:38:00.000Z", where: { pool: "self-hosted" } });
  });

  it("uses the threshold boundary and keeps the incident id stable as the queue grows", () => {
    const now = Date.parse("2026-11-05T10:02:00Z");
    const state = (minutes: number, queued: number) => ({ pool: "self-hosted", queued, inProgress: 0, oldestQueuedAt: new Date(now - minutes * 60000).toISOString(), lastStartedAt: null, queuedRunIds: [1] });
    expect(detectStalls([state(9, 1)], {}, now)).toHaveLength(0);
    expect(detectStalls([state(10, 1)], {}, now)).toHaveLength(1);
    expect(detectStalls([state(10, 1)], {}, now)[0].id).toBe(detectStalls([state(10, 8)], {}, now)[0].id);
    // Oldest queued job cancelled mid-stall: same incident.
    expect(detectStalls([state(10, 1)], {}, now)[0].id).toBe(detectStalls([state(25, 3)], {}, now)[0].id);
  });

  it("opens once across reload, then resolves into recent history", () => {
    let persisted: any;
    const signal = { id: "pool_stall:p:time", kind: "pool_stall", severity: "critical", title: "stall", what: "stall", where: { pool: "p" }, since: "2026-11-05T07:38:00Z", until: null, impact: "impact", actor: "owner_sre", open: true } as Signal;
    const tracker = () => createIncidentTracker(() => persisted, (value) => { persisted = value; });
    expect(tracker().update([signal], Date.parse("2026-11-05T10:02:00Z")).opened).toEqual([signal]);
    expect(tracker().update([signal], Date.parse("2026-11-05T10:03:00Z")).opened).toEqual([]);
    const drained = tracker().update([], Date.parse("2026-11-05T10:04:00Z"));
    expect(drained.resolved[0]).toMatchObject({ id: signal.id, open: false, until: "2026-11-05T10:04:00.000Z" });
    expect(drained.open).toContainEqual(expect.objectContaining({ id: signal.id, open: false }));
  });

  const poll = async (lists: Record<"queued" | "in_progress", Array<{ id: number; run_attempt?: number }>>, more: (path: string) => boolean = () => false) => {
    const paths: string[] = [];
    const request = async (path: string) => {
      paths.push(path);
      const run = path.match(/runs\/(\d+)\/jobs/)?.[1];
      return { body: run ? { jobs: [{ id: Number(run) * 10 }] } : { workflow_runs: lists[path.includes("status=queued") ? "queued" : "in_progress"] }, hasNext: more(path) };
    };
    const normalize = (raw: any, ctx: any) => ({ ...base("pool", ctx.run.id, "in_progress"), jobId: raw.id, attempt: ctx.attempt });
    return { paths, ...await fetchLiveJobs(request as any, "acme/widgets", normalize) };
  };
  const rows = (...ids: number[]) => ids.map((id) => ({ id, run_attempt: 1 }));

  it("requests the jobs of a run listed as queued and in progress once, after both listings", async () => {
    const result = await poll({ queued: rows(1, 2, 3, 4, 5), in_progress: rows(4, 5, 6, 7, 8) });
    expect(result.paths).toHaveLength(10);
    expect(new Set(result.paths).size).toBe(10);
    expect(result.paths.slice(0, 2)).toEqual(["queued", "in_progress"].map((status) => `/repos/acme/widgets/actions/runs?status=${status}&per_page=100`));
    expect(result.paths).toContain("/repos/acme/widgets/actions/runs/4/jobs?filter=latest&per_page=100");
    expect(result.runIds).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.runs).toHaveLength(8);
    expect(poolQueueStates(result.jobs, [], Date.parse("2026-11-05T10:02:00Z"))[0].inProgress).toBe(8);
    expect(result).toMatchObject({ truncated: false, runsTruncated: false });
  });

  it("keeps every run of disjoint listings and the newer attempt of a run in both", async () => {
    expect((await poll({ queued: rows(1), in_progress: rows(2) })).jobs.map((j) => j.runId)).toEqual([1, 2]);
    const older = { id: 7, run_attempt: 1 }, newer = { id: 7, run_attempt: 2 };
    for (const lists of [{ queued: [older], in_progress: [newer] }, { queued: [newer], in_progress: [older] }]) {
      const result = await poll(lists);
      expect(result.jobs.map((j) => j.attempt)).toEqual([2]);
      expect(result.runs).toEqual([newer]);
    }
  });

  it("marks a truncated run listing apart from a truncated job listing", async () => {
    const lists = { queued: rows(7), in_progress: rows(7) };
    expect(await poll(lists, (path) => path.includes("status=queued"))).toMatchObject({ truncated: true, runsTruncated: true });
    expect(await poll(lists, (path) => path.includes("/jobs?"))).toMatchObject({ truncated: true, runsTruncated: false });
  });
});

it("the listing readers take only rows that say they are completed", async () => {
  const row = (id: number, status: string) => ({ id, status, conclusion: "failure", created_at: "2026-10-20T12:00:00Z" });
  const request = async () => ({ body: { workflow_runs: [row(1, "completed"), row(2, "in_progress")] }, hasNext: false });
  expect((await fetchCompletedRuns(request as never, "acme/widgets", 0, 1)).map((run) => run.id)).toEqual([1]);
  expect([...(await fetchRunsByConclusion(request as never, "acme/widgets", "failure")).runs.keys()]).toEqual([1]);
});
