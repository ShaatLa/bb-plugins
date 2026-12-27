// The one-call agent reads (view=failureGroups, sha: detail=failures, slow_ci: comparison) on the synthetic control sets in testdata/.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { ciFailureGroupsReport, failureGroups } from "./agent-ci";
import { resolveGithubToken } from "./auth";
import { compress } from "./cache-cleanup";
import { createJobStore } from "./ci-jobs";
import type { JobRecord } from "./ci-jobs-types";
import { runnerLosses } from "./ci-classify";
import { summarizeAnalysis } from "./ci-signals";
import { classify, failed, failure, job } from "./test-support";

vi.mock("./auth", () => ({ resolveGithubToken: vi.fn() }));

type Json = any;
const fixture = (name: string): Json => JSON.parse(readFileSync(new URL(`./testdata/${name}.json`, import.meta.url), "utf8"));
const REPOSITORY = "acme/widgets";
const bytes = (text: string) => Buffer.byteLength(text);

let fetchMock: ReturnType<typeof vi.fn<(input: string) => Promise<Response>>>;
let jobsFail = false;
beforeEach(() => {
  jobsFail = false;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
  vi.mocked(resolveGithubToken).mockResolvedValue({ token: "test-token", source: "plugin" });
  fetchMock = vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.pathname === "/graphql") return Response.json({ data: { repository: { defaultBranchRef: null } } });
    if (url.pathname.endsWith("/deployments")) return Response.json([]);
    if (jobsFail && url.pathname.endsWith("/jobs")) return Response.json({ message: "boom" }, { status: 500 });
    return Response.json({ total_count: 0, workflow_runs: [], items: [], incomplete_results: false });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const run = (row: Json) => {
  const created = row.created_at ?? "2026-01-14T20:00:00Z";
  return { workflow_id: ["Checks", "Build", "Verify", "Publish"].indexOf(row.name) + 1, head_branch: "main", pull_requests: [], created_at: created, ...row };
};
const record = (row: Json): JobRecord => {
  const completed = row.completedAt, started = row.startedAt ?? new Date(Date.parse(completed) - 60_000).toISOString();
  return job({ conclusion: "failure", annotations: [failure("Process completed with exit code 1.")], createdAt: started, startedAt: started, ...row, completedAt: completed });
};
const readJob = (row: Json) => { const { classification: _c, reason: _r, ...rest } = row; return record(rest); };

/** A host whose stored history and job rows are exactly the given ones, after one signals pass (the classification). */
async function host({ runs, jobs, settings = {}, pass = true, completeAll = true }: { runs: Json[]; jobs: JobRecord[]; settings?: Json; pass?: boolean; completeAll?: boolean }) {
  const send = vi.fn(async (_args: unknown) => ({})), spawn = vi.fn(async () => ({ id: "thr_new" }));
  const created = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: REPOSITORY, importBbRepositories: false, ...settings },
    sdk: { threads: { send, spawn, get: async ({ threadId }: { threadId: string }) => ({ id: threadId, projectId: "proj_widgets", archivedAt: null }) } as never,
      projects: { get: async () => ({ id: "proj_widgets", gitRemoteUrl: `https://github.com/${REPOSITORY}.git` }) } as never, plugins: { callRpc: (async () => ({ ok: true })) as never } } });
  const { bb, harness } = created;
  await plugin(bb);
  await harness.behavior.callRpc("metrics", { days: 14 });
  const database = bb.storage.database();
  const raw = (database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data;
  const stored = JSON.parse(gunzipSync(raw).toString("utf8"));
  stored.records.runs = runs.map(run);
  stored.checkedAt = Date.now() - 3_600_000;
  database.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(stored)));
  database.prepare("DELETE FROM dashboard_snapshots").run();
  const store = createJobStore(database);
  const attempts = new Map<string, JobRecord[]>();
  for (const item of jobs) attempts.set(`${item.runId}:${item.attempt}`, [...attempts.get(`${item.runId}:${item.attempt}`) ?? [], item]);
  if (completeAll) for (const item of runs) for (let attempt = 1; attempt <= (item.run_attempt ?? 1); attempt++) if (!attempts.has(`${item.id}:${attempt}`)) attempts.set(`${item.id}:${attempt}`, []);
  for (const [key, rows] of attempts) { const [runId, attempt] = key.split(":").map(Number); store.saveAttempt(REPOSITORY, runId!, attempt!, rows, true); }

  const tool = async (input: Json) => await harness.behavior.callAgentTool("ci_dashboard_metrics", input) as string;
  const rpc = async (input: Json) => await harness.behavior.callRpc("ci", input) as Json;
  /** The same read through both interfaces. */
  const read = async (input: Json) => { const text = await tool(input), parsed = JSON.parse(text); expect(await rpc(input)).toEqual(parsed); return { text, parsed }; };
  const updatedAt = async () => ((await harness.behavior.callRpc("signals", null)) as Json).repositories[0].updatedAt;
  const signalsPass = async (advance = 0) => {
    const before = await updatedAt();
    vi.setSystemTime(new Date(Date.now() + advance));
    const service = harness.behavior.runService("ci-signals");
    await vi.waitFor(async () => expect(await updatedAt()).not.toBe(before), { timeout: 5000 });
    service.controller.abort(); await service.done;
  };
  if (pass) await signalsPass();
  /** Runs `body` and reports what it did to GitHub, the database and other sessions. */
  const observed = async <T>(body: () => Promise<T>) => {
    const changes = () => (database.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes(), kv = vi.spyOn(bb.storage.kv, "set");
    fetchMock.mockClear(); send.mockClear(); spawn.mockClear();
    const statements: string[] = [], jobRows: number[] = [], prepare = database.prepare.bind(database);
    const spy = vi.spyOn(database, "prepare").mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      statements.push(sql);
      if (sql.includes("FROM ci_jobs")) { const all = statement.all.bind(statement); statement.all = (...args: unknown[]) => { const rows = all(...args) as { job_id?: number }[]; jobRows.push(...rows.flatMap((row) => row.job_id ?? [])); return rows; }; }
      return statement;
    }) as never);
    try {
      const value = await body();
      expect(fetchMock).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled(); expect(kv).not.toHaveBeenCalled();
      spy.mockRestore();
      expect(changes()).toBe(before);
      return { value, statements, jobRows };
    } finally { spy.mockRestore(); kv.mockRestore(); }
  };
  return { ...created, database, send, spawn, tool, rpc, read, signalsPass, observed };
}

// ---- Part 1: view=failureGroups

const groupsRequest = { repository: REPOSITORY, view: "failureGroups" };

test("failureGroups: the control set gives five groups in one read, each with its latest example, instead of 14 reads", async () => {
  const data = fixture("failure-groups"), app = await host({ runs: data.runs, jobs: data.jobs.map(readJob) });
  try {
    const { value: { text, parsed }, statements } = await app.observed(() => app.read(groupsRequest));
    // Tool and RPC, one history load each.
    expect(statements.filter((sql) => sql.startsWith("SELECT data FROM repository_history"))).toHaveLength(2);
    const [row] = parsed.repositories;
    expect(row.groups.every((g: Json) => typeof g.workflowId === "number")).toBe(true);
    expect(row.groups.map((g: Json) => ({ key: [g.workflow, g.event, g.name, g.class, g.step], jobs: g.jobs, distinctRuns: g.runs, sample: g.ref })))
      .toEqual(expect.arrayContaining(data.expectedGroupsIgnoringTies));
    expect(row.groups.map((g: Json) => [g.jobs, g.runs])).toEqual([[6, 6], [4, 3], [1, 1], [1, 1], [1, 1]]);
    expect(row).toMatchObject({ historyState: "stale", backfill: { observed: true, remaining: 0, failed: 0 } });
    expect(row.limitation).toBeUndefined();
    expect(row.window.until).toMatch(/^2026-01-15T12:00:0/);
    expect(Date.parse(row.window.until) - Date.parse(row.window.since)).toBe(14 * 86_400_000);
    let drillDown = 0;
    for (const group of row.groups) {
      const opened = JSON.parse(await app.tool({ repository: REPOSITORY, ref: group.ref }));
      drillDown += bytes(JSON.stringify(opened));
      expect(opened).toMatchObject({ kind: "job", facts: { name: group.name, class: group.class } });
      expect(opened.facts.failedSteps[0]).toBe(group.step);
      expect(opened.facts.completedAt ?? "").toBe(group.last);
    }
    // Before: the failures view and one job: read per failure.
    const failures = await app.tool({ repository: REPOSITORY, view: "failures" });
    let before = bytes(failures);
    const listed = JSON.parse(failures).repositories[0].failures;
    for (const item of listed) before += bytes(await app.tool({ repository: REPOSITORY, ref: item.ref }));
    expect(listed).toHaveLength(13);
    expect(bytes(text)).toBeLessThan(before);
    console.log(`part 1: before ${1 + listed.length} reads / ${before} B; after 1 read / ${bytes(text)} B (+${row.groups.length} optional example reads / ${drillDown} B)`);
    // A later poll that does not recompute the analysis does not move the window.
    await app.signalsPass(61_000);
    expect(JSON.parse(await app.tool(groupsRequest)).repositories[0].window).toEqual(row.window);
  } finally { await app.harness.lifecycle.dispose(); }
});

test("failureGroups counts every failure before the answer is cut, unlike the 50-row failures list", async () => {
  const data = fixture("failure-groups"), base = data.jobs.map(readJob);
  const same = Array.from({ length: 51 }, (_, i) => ({ ...base[0], jobId: 2000 + i }));
  const app = await host({ runs: data.runs, jobs: [...base, ...same] });
  try {
    const [row] = (await app.read(groupsRequest)).parsed.repositories;
    expect(row.groups.reduce((sum: number, g: Json) => sum + g.jobs, 0)).toBe(64);
    expect(row.groups[0]).toMatchObject({ jobs: 57, runs: 6 });
    const listed = (await app.read({ repository: REPOSITORY, view: "failures" })).parsed.repositories[0];
    expect(listed.failures.length + (listed.moreFailures ?? 0)).toBe(50);
  } finally { await app.harness.lifecycle.dispose(); }
});

test("failureGroups leaves hidden classes out, names a missing step and sorts by frequency", () => {
  const groups = failureGroups([
    classify(failed({ jobId: 1, failedSteps: [] }, 1), "unknown"),
    classify(failed({ jobId: 2, runId: 2 }, 2), "real"), classify(failed({ jobId: 3, runId: 3 }, 3), "real"),
    ...(["consequence", "refused", "superseded", "manual_cancel"] as const).map((cls, i) => classify(failed({ jobId: 10 + i }, 9), cls)),
  ]);
  expect(groups.map((g) => [g.class, g.step, g.jobs, g.runs, g.ref])).toEqual([["real", "Run tests", 2, 2, "job:3"], ["unknown", "unknown", 1, 1, "job:1"]]);
  // A step that is really called "unknown" is not the missing one.
  const named = failureGroups([classify(failed({ jobId: 1, failedSteps: [] }, 1), "unknown"), classify(failed({ jobId: 2, runId: 2, failedSteps: ["unknown"] }, 2), "unknown")]);
  expect(named.map((g) => [g.step, g.jobs])).toEqual([["unknown", 1], ["unknown", 1]]);
});

test("failureGroups keeps the whole response of several busy repositories within budget and shows every remainder", () => {
  const row = (repository: string) => ({ repository, updatedAt: null, error: null, window: { since: "2026-01-01T00:00:00Z", until: "2026-01-15T00:00:00Z" }, signals: [], problems: [], projectId: null,
    live: { pools: [], truncated: false, polledAt: null }, backfill: { observed: true as const, remaining: 8, failed: 2, pausedUntil: null, coveredSince: null }, ...summarizeAnalysis({ classified: [], reruns: [], massCancels: [], losses: runnerLosses([]), repository }),
    analysis: { since: "2026-01-01T00:00:00Z", until: "2026-01-15T00:00:00Z", classified: Array.from({ length: 100 }, (_, i) => classify(failed({ repository, jobId: i + 1, jobName: `Shard ${i}` }), "real")) } });
  const report = ciFailureGroupsReport({ repositories: ["acme/widgets", "acme/gadgets", "acme/gizmos"].map(row) }) as Json;
  expect(JSON.stringify(report).length).toBeLessThanOrEqual(8000);
  expect(report.repositories.map((item: Json) => item.repository)).toEqual(["acme/widgets", "acme/gadgets", "acme/gizmos"]);
  for (const item of report.repositories) {
    expect(item.groups.length).toBeGreaterThan(3);
    expect(item.groups.length + item.moreGroups).toBe(100);
    expect(item.limitation).toBe("8 run attempts still to load: counts may be incomplete; 2 run attempts failed to load");
  }
});

test("failureGroups says when there is no classification yet and when the job history is unfinished or failed", async () => {
  const data = fixture("failure-groups"), app = await host({ runs: data.runs, jobs: data.jobs.map(readJob), pass: false, completeAll: false });
  try {
    const [cold] = (await app.read(groupsRequest)).parsed.repositories;
    expect(cold.groups).toBeUndefined();
    expect(cold.limitation).toContain("no failure classification yet");
    expect(cold.limitation).toContain("backfill has not run yet");
    jobsFail = true;
    await app.signalsPass();
    const [row] = (await app.read(groupsRequest)).parsed.repositories;
    expect(row.backfill.remaining + row.backfill.failed).toBeGreaterThan(0);
    expect(row.limitation).toMatch(/still to load|failed to load/);
  } finally { await app.harness.lifecycle.dispose(); }
});

test("failureGroups keeps two workflows of the same name apart, and a run without a stored record joins the one known by its name", async () => {
  const unit = (runId: number, minute: number) => ({ ...record({ runId, jobId: runId * 10, workflowName: "CI", jobName: "unit", event: "push", headSha: "1".repeat(40), failedSteps: ["Run tests"], completedAt: `2026-01-14T10:0${minute}:00Z` }) });
  const runs = [{ id: 1, workflow_id: 11, name: "CI", event: "push", head_sha: "1".repeat(40), conclusion: "failure" }, { id: 2, workflow_id: 12, name: "CI", event: "push", head_sha: "1".repeat(40), conclusion: "failure" }];
  const app = await host({ runs, jobs: [unit(1, 1), unit(2, 2)] });
  try {
    const [row] = (await app.read(groupsRequest)).parsed.repositories;
    expect(row.groups.map((g: Json) => [g.workflow, g.workflowId, g.jobs, g.ref])).toEqual([["CI", 12, 1, "job:20"], ["CI", 11, 1, "job:10"]]);
  } finally { await app.harness.lifecycle.dispose(); }
  const ids = new Map([[1, 11]]);
  expect(failureGroups([classify(unit(1, 1), "real"), classify(unit(3, 3), "real")], ids).map((g) => g.jobs)).toEqual([2]);
  // A renamed workflow is one group under the name of its latest example.
  const renamed = failureGroups([classify(unit(2, 2), "real"), classify({ ...unit(1, 1), workflowName: "Old CI" }, "real")], new Map([[1, 11], [2, 11]]));
  expect(renamed.map((g) => [g.workflow, g.workflowId, g.jobs])).toEqual([["CI", 11, 2]]);
});

test("failureGroups stays within 8000 UTF-8 bytes: repository rows first, then groups, the rest of the repositories are counted and named", () => {
  const row = (repository: string, jobNames: string[] = [], error: string | null = null) => ({ repository, updatedAt: null, error, window: { since: "2026-01-01T00:00:00Z", until: "2026-01-15T00:00:00Z" }, signals: [], problems: [], projectId: null,
    live: { pools: [], truncated: false, polledAt: null }, backfill: { remaining: 0, failed: 0, pausedUntil: null, coveredSince: null }, ...summarizeAnalysis({ classified: [], reruns: [], massCancels: [], losses: runnerLosses([]), repository }),
    analysis: { since: "2026-01-01T00:00:00Z", until: "2026-01-15T00:00:00Z", classified: jobNames.map((jobName, i) => classify(failed({ repository, jobId: i + 1, jobName }), "real")) } });
  const read = (rows: ReturnType<typeof row>[]) => {
    const report = ciFailureGroupsReport({ repositories: rows }) as Json;
    expect(bytes(JSON.stringify(report))).toBeLessThanOrEqual(8000);
    const shown = report.repositories.map((item: Json) => item.repository), left = rows.map((item) => item.repository).filter((name) => !shown.includes(name));
    expect(report.moreRepositories ?? 0).toBe(left.length);
    expect(left.slice(0, report.readWithRepository?.length ?? 0)).toEqual(report.readWithRepository ?? []);
    return report;
  };
  const names = (count: number) => Array.from({ length: count }, (_, i) => `acme/service-${i}`);
  // Several dozen busy repositories with one short group each: groups are shown, and a row without its group counts it.
  for (const count of [24, 70]) {
    const report = read(names(count).map((name) => row(name, ["unit"])));
    expect(report.repositories.length).toBeGreaterThan(8);
    expect(report.repositories.flatMap((item: Json) => item.groups).length).toBeGreaterThan(0);
    if (count === 24) expect(report.moreRepositories).toBeUndefined();
    for (const item of report.repositories) expect(item.groups.length + (item.moreGroups ?? 0)).toBe(1);
  }
  // A busy repository does not push out the row of an unclassified one.
  const { analysis: _none, ...unclassified } = row("acme/gadgets");
  const pair = read([row("acme/widgets", Array.from({ length: 100 }, (_, i) => `unit ${i}`)), unclassified as ReturnType<typeof row>]);
  expect(pair.repositories[0].groups.length).toBeGreaterThan(20);
  expect(pair.repositories[1]).toMatchObject({ repository: "acme/gadgets", limitation: expect.stringContaining("no failure classification yet") });
  expect(pair.moreRepositories).toBeUndefined();
  // All rows fit, but not beside the most frequent group: every row stays and a smaller group of another repository is shown.
  const big = "単体テスト".repeat(16);
  const tight = read([row("acme/widgets", [big, big]), row("acme/gadgets", ["unit"]), ...names(18).map((name) => row(name, [], "x".repeat(95)))]);
  expect(tight.repositories).toHaveLength(20);
  expect(tight.repositories[0]).toMatchObject({ groups: [], moreGroups: 1 });
  expect(tight.repositories[1].groups).toHaveLength(1);
  // Many repositories without failures, with long errors: rows while they fit.
  for (const count of [24, 400]) {
    const report = read(names(count).map((name) => row(name, [], "x".repeat(5000))));
    expect(report.repositories.length).toBeGreaterThan(5);
    expect(report.moreRepositories).toBeGreaterThan(0);
  }
  // A busy repository behind many empty ones still shows its group.
  const last = read([...names(70).map((name) => row(name)), row("acme/widgets", ["unit"])]);
  expect(last.repositories.at(-1)).toMatchObject({ repository: "acme/widgets", groups: [{ name: "unit" }] });
  // Long non-ASCII names are counted in bytes.
  const [item] = read([row("acme/widgets", Array.from({ length: 100 }, (_, i) => `${"単体テスト".repeat(8)} ${i}`))]).repositories;
  expect(item.groups.length).toBeGreaterThan(3);
  expect(item.groups.length + item.moreGroups).toBe(100);
});

// ---- Part 2: ref=sha:… detail=failures

const commit = (n: string) => `0000000${n}${"a".repeat(32)}`;
const detailOf = (ref: string, more: Json = {}) => ({ repository: REPOSITORY, ref, detail: "failures", ...more });
/** Follows `next` to the end; every page is read through both interfaces. */
async function pages(app: Awaited<ReturnType<typeof host>>, ref: string) {
  const found: Json[] = [];
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const page = await app.read(detailOf(ref, offset ? { offset } : {}));
    found.push(page);
    const next: string | undefined = page.parsed.next?.[0].match(/offset=(\d+)$/)[1];
    offset = next === undefined ? undefined : Number(next);
  }
  return found;
}

test("sha detail: 12 reads tie all 13 failures to their run and attempt, with the class, reason and steps of the job: read", async () => {
  const data = fixture("sha-diagnosis"), app = await host({ runs: data.runs, jobs: data.jobs.map(readJob) });
  try {
    let after = 0, before = 0, beforeReads = 0, failures = 0, plain = 0;
    for (const expected of data.expectedPerCommit) {
      const { value: { text, parsed }, statements } = await app.observed(() => app.read(expected.request));
      after += bytes(text);
      // Two reads (tool and RPC), one history load each.
      expect(statements.filter((sql) => sql.startsWith("SELECT data FROM repository_history"))).toHaveLength(2);
      expect(parsed.next).toBeUndefined();
      expect(parsed.facts.runs.map((item: Json) => item.ref).sort()).toEqual(expected.runs.map((id: number) => `run:${id}`).sort());
      expect(parsed.facts.failures.map((item: Json) => ({ job: item.ref, run: item.run })).sort((a: Json, b: Json) => a.job.localeCompare(b.job))).toEqual(expected.failures);
      // A successful neighbour comes after the failed run and does not hide it.
      expect(parsed.facts.runs[0].conclusion).toBe("failure");
      expect(parsed.facts.data).toMatchObject({ analysisAt: expect.stringMatching(/^2026-01-15T12:00:0/), backfill: { remaining: 0, failed: 0 }, historyState: "stale" });
      const compact = await app.tool({ repository: REPOSITORY, ref: expected.request.ref });
      expect(JSON.parse(compact).facts).not.toHaveProperty("failures");
      before += bytes(compact); plain += bytes(compact); beforeReads++;
      for (const item of parsed.facts.failures) {
        const opened = await app.tool({ repository: REPOSITORY, ref: item.ref }), single = JSON.parse(opened).facts;
        before += bytes(opened); beforeReads++; failures++;
        expect([item.class, item.reason, item.failedSteps]).toEqual([single.class, single.reason, single.failedSteps]);
      }
    }
    expect(failures).toBe(13);
    expect(beforeReads).toBe(25);
    expect(after).toBeLessThan(before);
    console.log(`part 2: before ${beforeReads} reads / ${before} B; after ${data.expectedPerCommit.length} reads / ${after} B; compact sha: reads ${data.expectedPerCommit.length} / ${plain} B`);
  } finally { await app.harness.lifecycle.dispose(); }
});

test("sha detail: a green third attempt keeps both failures; ambiguous, unknown, green, missing-job and misused parameters", async () => {
  const data = fixture("sha-diagnosis");
  const runs = [...data.runs.map((item: Json) => item.id === 109 ? { ...item, run_attempt: 3, conclusion: "success" } : item),
    { id: 300, head_sha: commit("d"), name: "Checks", event: "push", conclusion: "success", run_attempt: 2 },
    { id: 301, head_sha: commit("e"), name: "Checks", event: "push", conclusion: "failure", run_attempt: 1 }];
  // Run 302: only one of two failed jobs was rerun in attempt 2; the other failure is carried over.
  const part = (jobId: number, attempt: number, jobName: string, conclusion: string, minute: number) => record({ runId: 302, jobId, attempt, jobName, conclusion, workflowName: "Checks", event: "push", headSha: commit("f"), completedAt: `2026-01-14T10:0${minute}:00Z` });
  runs.push({ id: 302, head_sha: commit("f"), name: "Checks", event: "push", conclusion: "success", run_attempt: 3 });
  const app = await host({ runs, jobs: [...data.jobs.map(readJob), part(9001, 1, "a", "failure", 1), part(9002, 1, "b", "failure", 2), part(9003, 2, "a", "success", 3), part(9004, 2, "b", "failure", 2)] });
  try {
    const retried = (await app.read(detailOf(`sha:${commit("9")}`))).parsed.facts;
    expect(retried.runs.find((item: Json) => item.ref === "run:109")).toMatchObject({ attempt: 3, conclusion: "success" });
    expect(retried.failures.map((item: Json) => item.run)).toEqual(["run:109:2", "run:109:1"]);
    // Each link reports the result of its own attempt, not of the green third one.
    const opened = async (ref: string) => JSON.parse(await app.tool({ repository: REPOSITORY, ref }));
    for (const [attempt, item] of [[2, retried.failures[0]], [1, retried.failures[1]]] as const)
      expect(await opened(item.run)).toMatchObject({ kind: "run", facts: { attempt, attempts: 3, conclusion: "failure", nonSuccessJobs: [{ ref: item.ref }] } });
    expect((await opened("run:109")).facts).toMatchObject({ attempt: 3, conclusion: "success", nonSuccessJobs: [] });
    // Nothing is stored about attempt 1 of run 300.
    expect((await opened("run:300:1")).facts.conclusion).toBe("unknown");
    expect((await opened("run:300")).facts.conclusion).toBe("success");
    // Attempt 2 of run 302 ran one passing job, which does not make the attempt successful.
    expect((await opened("run:302:2")).facts.conclusion).toBe("unknown");
    expect((await opened("run:302:1")).facts.conclusion).toBe("failure");
    expect((await app.read(detailOf(`sha:${commit("d")}`))).parsed.facts).toMatchObject({ runs: [{ conclusion: "success" }], failures: [] });
    expect((await app.read(detailOf(`sha:${commit("e")}`))).parsed.facts).toMatchObject({ runs: [{ conclusion: "failure", jobs: "none stored" }], failures: [] });
    await expect(app.tool(detailOf("sha:0000000"))).rejects.toThrow("ambiguous");
    await expect(app.tool(detailOf("sha:fffffff"))).rejects.toThrow("No stored run or job");
    await expect(app.tool(detailOf("job:1001"))).rejects.toThrow("only to a sha: ref");
    await expect(app.tool({ repository: REPOSITORY, detail: "failures" })).rejects.toThrow("only to a sha: ref");
    await expect(app.rpc({ repository: REPOSITORY, ref: `sha:${commit("d")}`, offset: 1 })).rejects.toThrow("only together with detail");
  } finally { await app.harness.lifecycle.dispose(); }
});

test("sha detail: an oversize commit is paged, every page stays within budget and the continuation reaches every job", async () => {
  const data = fixture("sha-diagnosis"), base = data.jobs.map(readJob);
  const many = Array.from({ length: 60 }, (_, i) => ({ ...base.find((item: JobRecord) => item.jobId === 1010)!, jobId: 3000 + i, jobName: `Shard ${i} ${"x".repeat(70)}`, failedSteps: ["Build", "Collect reports"] }));
  const app = await host({ runs: data.runs, jobs: [...base, ...many], completeAll: false });
  try {
    const all = await pages(app, `sha:${commit("9")}`);
    expect(all.length).toBeGreaterThan(2);
    for (const page of all) expect(bytes(page.text)).toBeLessThanOrEqual(6000);
    const jobs = all.flatMap((page) => page.parsed.facts.failures.map((item: Json) => item.ref));
    expect(new Set(jobs).size).toBe(62);
    expect(jobs).toHaveLength(62);
    expect(all.flatMap((page) => page.parsed.facts.runs)).toHaveLength(2);
    expect(all[0].parsed.facts.moreFailures).toBe(62 - all[0].parsed.facts.failures.length);
    // The runs without stored jobs are not loaded yet: the answer says so.
    expect(all[0].parsed.facts.data.backfill).not.toEqual({ remaining: 0, failed: 0 });
  } finally { await app.harness.lifecycle.dispose(); }
});

// ---- Part 3: ref=slow_ci:…

const pair = { repository: REPOSITORY, workflowId: 7, event: "push" };
async function slow(mutate: (data: Json) => void = () => {}, metric = "median") {
  const data = fixture("slow-ci");
  mutate(data);
  const app = await host({ runs: data.runs, jobs: data.jobs.map((row: Json) => job(row)), pass: false, settings: { observerThreads: "thr_observer" } });
  await app.harness.behavior.callRpc("config.set", { ...pair, key: "metric", value: metric });
  await app.harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: data.setting.minutes });
  const id = ((await app.harness.behavior.callRpc("signals", null)) as Json).repositories[0].problems[0].id as string;
  const request = { repository: REPOSITORY, ref: id };
  const sections = async () => (await app.read(request)).parsed.facts.sections as { title: string; lines: string[] }[];
  const comparison = async () => (await sections()).find((section) => section.title === "Timing comparison")!.lines;
  return { ...app, data, id, request, sections, comparison };
}
const sent = (send: { mock: { calls: unknown[][] } }, has: string) => (send.mock.calls.map(([args]) => (args as Json).input[0].text) as string[]).find((text) => text.includes(has))!;

test("slow_ci: one read carries the comparison, from the 40 selected attempts only and without any side effect", async () => {
  const app = await slow();
  try {
    // Rows the read must not touch: another run of another workflow.
    createJobStore(app.database).saveAttempt(REPOSITORY, 900, 1, [job({ runId: 900, jobId: 9000, createdAt: "2026-01-15T11:00:00Z" })], true);
    const before = (app.database.prepare("SELECT * FROM ci_timing_limits").all());
    const { value: found, statements, jobRows } = await app.observed(() => app.sections());
    expect(found.filter((section) => section.title === "Timing comparison")).toHaveLength(1);
    expect(found.find((section) => section.title === "Timing comparison")!.lines).toEqual([
      "Median: 12.0 min; limit 10 min; one week ago: 8.0 min.",
      "Largest job increases: unit: 6.0 min → 9.0 min. Job coverage: 20/20 current runs, 20/20 previous runs.",
      "Median runner wait: 1.0 min current; 0.5 min previous.",
    ]);
    // Tool and RPC each: 40 job rows, one history load, no query over all jobs of the repository.
    expect(jobRows).toHaveLength(80);
    expect(new Set(jobRows)).toEqual(new Set(app.data.jobs.map((row: Json) => row.jobId)));
    expect(statements.filter((sql) => sql.startsWith("SELECT data FROM repository_history"))).toHaveLength(2);
    expect(statements.some((sql) => sql.includes("FROM ci_jobs") && sql.includes("created_at >="))).toBe(false);
    expect(app.database.prepare("SELECT * FROM ci_timing_limits").all()).toEqual(before);
    console.log(`part 3: after 1 read / ${bytes(await app.tool(app.request))} B with 1 comparison section`);
    // Other refs get nothing new.
    expect(await app.tool({ repository: REPOSITORY, ref: "job:1200" }).catch((error: Error) => error.message)).not.toContain("Timing comparison");
  } finally { await app.harness.lifecycle.dispose(); }
});

test.each(["median", "average", "p95"])("slow_ci %s: the read equals the notice and Investigate", async (metric) => {
  const app = await slow((data) => {
    // Two slow current runs keep the three metrics apart; five jobs grow by different amounts, the three largest are named.
    for (const item of data.runs.filter((item: Json) => item.id === 200 || item.id === 201)) item.updated_at = new Date(Date.parse(item.run_started_at) + 40 * 60_000).toISOString();
    for (const unit of [...data.jobs]) for (const [index, name] of ["lint", "e2e", "docs"].entries()) {
      const current = unit.runId >= 200, start = Date.parse(unit.startedAt);
      data.jobs.push({ ...unit, jobId: unit.jobId + 10_000 * (index + 1), jobName: name, completedAt: new Date(start + (1 + (current ? index + 1 : 0)) * 60_000).toISOString() });
    }
  }, metric);
  try {
    const lines = await app.comparison();
    expect(lines[0]).toContain({ median: "Median: 12.0 min", average: "Average: 14.8 min", p95: "P95: 40.0 min" }[metric as "median"]);
    expect(lines[1]).toContain("docs: 1.0 min → 4.0 min; unit: 6.0 min → 9.0 min; e2e: 1.0 min → 3.0 min.");
    expect(lines[1]).not.toContain("lint");
    await app.signalsPass();
    const notice = sent(app.send, "CI timing limit exceeded");
    await app.harness.behavior.callRpc("investigate", { repository: REPOSITORY, id: app.id, threadId: "thr_observer" });
    const prompt = sent(app.send, "## Timing comparison");
    for (const line of lines) { expect(notice.split("\n")).toContain(line); expect(prompt).toContain(line); }
  } finally { await app.harness.lifecycle.dispose(); }
});

test("slow_ci: other events, other workflows, carried jobs and failed runs are ignored", async () => {
  const app = await slow((data) => {
    const current = data.runs.find((item: Json) => item.id === 200), unit = data.jobs.find((item: Json) => item.runId === 200);
    for (const [index, over] of [{ event: "pull_request" }, { workflow_id: 8 }, { conclusion: "failure" }].entries()) {
      data.runs.push({ ...current, id: 800 + index, updated_at: "2026-01-15T11:59:00Z", ...over });
      data.jobs.push({ ...unit, runId: 800 + index, jobId: 8000 + index, completedAt: "2026-01-15T11:58:00Z" });
    }
    // Attempt 2 of run 205 only carries the job of attempt 1 over (the store tells by the equal times): counted, it would complete the coverage.
    data.runs.find((item: Json) => item.id === 205).run_attempt = 2;
    data.jobs.push({ ...data.jobs.find((item: Json) => item.runId === 205), jobId: 8100, attempt: 2 });
  });
  try {
    const lines = await app.comparison();
    expect(lines[0]).toBe("Median: 12.0 min; limit 10 min; one week ago: 8.0 min.");
    expect(lines[1]).toBe("Largest job increases: unit: 6.0 min → 9.0 min. Job coverage: 19/20 current runs, 20/20 previous runs (partial).");
  } finally { await app.harness.lifecycle.dispose(); }
});

test("slow_ci: over-long matrix job names lose their middle, so all three increases and the partial coverage survive", async () => {
  const name = (shard: number) => `integration / ${"very-long-reusable-workflow-segment ".repeat(4)}(ubuntu-latest, node 22, shard ${shard}/3)`;
  const app = await slow((data) => {
    data.jobs = data.jobs.filter((item: Json) => item.runId !== 205);
    for (const unit of [...data.jobs]) for (const shard of [1, 2, 3]) data.jobs.push({ ...unit, jobId: unit.jobId + 10_000 * shard, jobName: name(shard), completedAt: new Date(Date.parse(unit.startedAt) + (unit.runId >= 200 ? 20 : 1) * 60_000).toISOString() });
  });
  try {
    const line = (await app.comparison())[1]!;
    expect(name(1).length).toBeGreaterThan(170);
    for (const shard of [1, 2, 3]) expect(line).toContain(`(ubuntu-latest, node 22, shard ${shard}/3): 1.0 min → 20.0 min`);
    expect(line).toContain("Job coverage: 19/20 current runs, 20/20 previous runs (partial).");
    await app.signalsPass();
    expect(sent(app.send, "CI timing limit exceeded").split("\n")).toContain(line);
  } finally { await app.harness.lifecycle.dispose(); }
});

test("slow_ci: 19 earlier runs, a missing job, missing history and a closed episode give no invented values", async () => {
  const short = await slow((data) => { data.runs = data.runs.filter((item: Json) => item.id !== 119); data.jobs = data.jobs.filter((item: Json) => item.runId !== 119); });
  try {
    expect((await short.comparison())[0]).toBe("Median: 12.0 min; limit 10 min; one week ago: unavailable (insufficient history).");
  } finally { await short.harness.lifecycle.dispose(); }
  const partial = await slow((data) => { data.jobs = data.jobs.filter((item: Json) => item.runId !== 205); });
  try {
    expect((await partial.comparison())[1]).toContain("19/20 current runs, 20/20 previous runs (partial)");
    partial.database.prepare("DELETE FROM repository_history").run();
    partial.database.prepare("DELETE FROM dashboard_snapshots").run();
    expect(await partial.comparison()).toEqual(["Timing comparison unavailable (stored history is missing)."]);
    await partial.harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: null });
    await expect(partial.tool(partial.request)).rejects.toThrow("not an open problem");
  } finally { await partial.harness.lifecycle.dispose(); }
});
