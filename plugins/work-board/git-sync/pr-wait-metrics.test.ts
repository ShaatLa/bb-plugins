import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { CI_POLL_MS, waitForPrCi } from "./ci-wait";
import { createGithubClient, GithubDeferred, GithubError, type CiState } from "./github";
import { gitSyncService } from "./service";
import { createPrWaitLog, createRunMeter, requestCategory, type RequestObservation } from "./pr-wait-metrics";
import { gitSyncConfigSchema } from "../shared/git-sync";

const A = "a".repeat(40), B = "b".repeat(40);
const T0 = Date.parse("2026-11-11T12:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete process.env.GH_TOKEN; });

describe("requestCategory", () => {
  it("names the operation from the path template and keeps everything else out", () => {
    const base = "/repos/example/service";
    expect(requestCategory(`${base}/pulls/7`)).toBe("pull");
    expect(requestCategory(`${base}/commits/${A}/check-runs?filter=latest&per_page=100&page=2`)).toBe("check-runs");
    expect(requestCategory(`${base}/commits/${A}/statuses?per_page=100&page=1`)).toBe("statuses");
    expect(requestCategory(`${base}/actions/runs?head_sha=${A}&per_page=100`)).toBe("actions/runs");
    expect(requestCategory(`${base}/issues/7/events?per_page=100&page=1`)).toBe("issues/events");
    expect(requestCategory(`${base}/branches/main/protection/required_status_checks`)).toBe("branch-rules");
    expect(requestCategory(`${base}/rules/branches/main?per_page=100&page=1`)).toBe("branch-rules");
    expect(requestCategory("/graphql")).toBe("other");
    expect(requestCategory(`${base}/compare/a...b`)).toBe("other");
  });
});

describe("run meter", () => {
  it("counts by UTC hour of sending and category, and totals match the polls", () => {
    const meter = createRunMeter();
    const event = (kind: RequestObservation["kind"], at: number, path = "/repos/example/service/pulls/7", authenticated = true) => meter.observe({ kind, path, at, authenticated });
    event("sent", T0 + HOUR - 1);
    event("not-modified", T0 + HOUR - 1);
    event("sent", T0 + HOUR);
    event("unknown", T0 + HOUR);
    event("sent", T0 + HOUR, "/repos/example/service/rules/branches/main", false);
    const first = meter.takePoll();
    expect(first[iso(T0)]!.pull).toEqual({ sent: 1, authenticated: 1, anonymous: 0, notModified: 1, unknown: 0 });
    expect(first[iso(T0 + HOUR)]!.pull).toEqual({ sent: 1, authenticated: 1, anonymous: 0, notModified: 0, unknown: 1 });
    expect(first[iso(T0 + HOUR)]!["branch-rules"]).toMatchObject({ sent: 1, anonymous: 1 });
    expect(meter.takePoll()).toEqual({});
    expect(meter.totals()).toMatchObject({ sent: 3, authenticated: 2, anonymous: 1, notModified: 1, unknown: 1, byCategory: { pull: { sent: 2 }, "branch-rules": { sent: 1 } } });
  });
});

const REPO = "example/service";
function routes(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [`/repos/${REPO}/pulls/7`]: { number: 7, node_id: "PR_1", html_url: `https://github.com/${REPO}/pull/7`, title: "T", state: "open", draft: false, updated_at: iso(T0), mergeable_state: "clean", head: { sha: A }, base: { ref: "main", sha: B, repo: { full_name: REPO, id: 1 } } },
    [`/repos/${REPO}/commits/${A}/check-runs?filter=latest&per_page=100&page=1`]: { check_runs: [{ id: 1, name: "CI complete", head_sha: A, status: "completed", conclusion: "success", html_url: null, started_at: iso(T0 + 60_000), completed_at: iso(T0 + 90_000), app: { id: 15368, slug: "github-actions" } }] },
    [`/repos/${REPO}/commits/${A}/statuses?per_page=100&page=1`]: [],
    [`/repos/${REPO}/rules/branches/main?per_page=100&page=1`]: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI complete" }] } }],
    [`/repos/${REPO}/actions/runs?head_sha=${A}&per_page=100`]: { workflow_runs: [{ id: 3, workflow_id: 1, name: "CI", head_sha: A, head_branch: "x", event: "pull_request", status: "completed", conclusion: "success", html_url: `https://github.com/${REPO}/actions/runs/3`, created_at: iso(T0 + 10_000), head_repository: { id: 1 } }] },
    [`/repos/${REPO}/issues/7/events?per_page=100&page=1`]: [],
    ...extra,
  };
}
/** A GitHub that answers from a table, with ETags, and counts the requests it receives. */
function fakeGithub(table: Record<string, unknown>, onRequest?: (path: string) => void) {
  const calls: string[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    calls.push(path);
    onRequest?.(path);
    if (!(path in table)) return new Response("{}", { status: 404 });
    const etag = `"e-${path.length}-${path.slice(-8)}"`;
    if ((init?.headers as Record<string, string>)["If-None-Match"] === etag) return new Response(null, { status: 304 });
    return new Response(JSON.stringify(table[path]), { status: 200, headers: { "content-type": "application/json", etag } });
  }) as typeof fetch;
  return { calls, fetcher };
}
const signal = () => new AbortController().signal;

describe("client observation", () => {
  it("sends exactly the same requests with and without the observer, and counts them by category", async () => {
    const run = async (observe?: (event: RequestObservation) => void) => {
      const github = fakeGithub(routes());
      const client = createGithubClient({ token: async () => "t", signal: signal(), fetcher: github.fetcher, observe });
      const first = await client.ciState(REPO, 7);
      const second = await client.ciState(REPO, 7);
      return { calls: github.calls, first, second };
    };
    const meter = createRunMeter();
    const plain = await run();
    const measured = await run(meter.observe);
    expect(measured.calls).toEqual(plain.calls);
    expect(measured.first).toEqual(plain.first);
    expect(measured.second).toEqual(plain.second);
    const totals = meter.totals();
    expect(totals.sent).toBe(measured.calls.length);
    // Branch rules are asked once (protection 404 and the ruleset); the second poll hits the 30 s cache and sends nothing for them.
    expect(totals.byCategory["branch-rules"]).toMatchObject({ sent: 2, notModified: 0 });
    for (const category of ["pull", "check-runs", "statuses", "actions/runs", "issues/events"] as const)
      expect(totals.byCategory[category]).toMatchObject({ sent: 2, notModified: 1 });
    expect(totals.notModified).toBe(5);
    const summed = Object.values(totals.byCategory).reduce((sum, counts) => sum + counts!.sent, 0);
    expect(summed).toBe(totals.sent);
    expect(totals.authenticated).toBe(totals.sent);
  });

  it("attributes a request to the UTC hour it was sent, also when pages of one poll straddle an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0 + HOUR - 1000);
    const page = (count: number) => ({ check_runs: Array.from({ length: count }, (_, index) => ({ id: index + 1, name: `check ${index}`, head_sha: A, status: "completed", conclusion: "success", html_url: null, started_at: iso(T0), completed_at: iso(T0), app: { id: 1, slug: "github-actions" } })) });
    const github = fakeGithub(routes({
      [`/repos/${REPO}/commits/${A}/check-runs?filter=latest&per_page=100&page=1`]: page(100),
      [`/repos/${REPO}/commits/${A}/check-runs?filter=latest&per_page=100&page=2`]: page(1),
    }), (path) => { if (path.includes("page=1") && path.includes("check-runs")) vi.setSystemTime(T0 + HOUR + 1000); });
    const meter = createRunMeter();
    const client = createGithubClient({ token: async () => "t", signal: signal(), fetcher: github.fetcher, observe: meter.observe });
    await client.ciState(REPO, 7);
    const hours = meter.takePoll();
    expect(Object.keys(hours).sort()).toEqual([iso(T0), iso(T0 + HOUR)]);
    expect(hours[iso(T0)]!["check-runs"]!.sent).toBe(1);
    expect(hours[iso(T0 + HOUR)]!["check-runs"]!.sent).toBe(1);
    expect(hours[iso(T0 + HOUR)]!.statuses!.sent).toBe(1);
  });

  it("keeps the category over a redirect and a retry, counts anonymous attempts, and never fails a request for the observer", async () => {
    const seen: RequestObservation[] = [];
    let hops = 0;
    const fetcher = (async (url: string) => {
      hops++;
      if (url.endsWith("/pulls/7")) return new Response(null, { status: 301, headers: { location: "https://api.github.com/repositories/1/pulls/7" } });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const client = createGithubClient({ token: async () => undefined, signal: signal(), fetcher, observe: (event) => { seen.push(event); throw new Error("observer broke"); } });
    await client.ciState(REPO, 7).catch(() => undefined);
    expect(hops).toBeGreaterThanOrEqual(2);
    expect(seen.slice(0, 2).map((event) => [event.kind, requestCategory(event.path), event.authenticated])).toEqual([["sent", "pull", false], ["sent", "pull", false]]);
  });

  it("records no attempt for a refused admission, and an unknown outcome for a network failure or cancellation", async () => {
    const seen: RequestObservation["kind"][] = [];
    const refusing = { acquire: async () => ({ ok: false as const, until: Date.now() + 1000, reason: "full" }), block() {}, stats: () => ({}) } as never;
    const fetcher = vi.fn(async () => new Response("{}"));
    const refused = createGithubClient({ token: async () => "t", signal: signal(), fetcher: fetcher as never, guard: refusing, observe: (event) => seen.push(event.kind) });
    await expect(refused.ciState(REPO, 7)).rejects.toBeInstanceOf(GithubDeferred);
    expect(seen).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();

    const down = createGithubClient({ token: async () => "t", signal: signal(), fetcher: (async () => { throw new TypeError("fetch failed"); }) as never, observe: (event) => seen.push(event.kind) });
    await expect(down.ciState(REPO, 7)).rejects.toThrow();
    expect(seen).toEqual(["sent", "unknown"]);

    seen.length = 0;
    const controller = new AbortController();
    const cancelled = createGithubClient({ token: async () => "t", signal: controller.signal, fetcher: ((_: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))) as never, observe: (event) => seen.push(event.kind) });
    const pending = cancelled.ciState(REPO, 7);
    await vi.waitFor(() => expect(seen).toEqual(["sent"]));
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(seen).toEqual(["sent", "unknown"]);
  });
});

describe("waitForPrCi polls", () => {
  const input = { repository: REPO, number: 7, timeoutMs: 45 * 60_000 };
  const state = (): CiState => ({ url: `https://github.com/${REPO}/pull/7`, headSha: A, state: "open", dirty: false, readyAt: null, required: [{ context: "CI complete", appId: null }], checks: [{ name: "CI complete", app: "github-actions", appId: 1, state: "passed", url: null, startedAt: iso(T0 + 60_000) }], runs: [{ id: 2, workflowId: 1, name: "CI", status: "completed", conclusion: "success", url: "u", createdAt: iso(T0 + 10_000) }] });
  const clock = () => { let now = T0; return { now: () => now, sleep: async (ms: number) => { now += ms; } }; };

  it("reports every poll in order, failed and cancelled ones too, and a failing report changes nothing", async () => {
    const polls: unknown[] = [];
    let calls = 0;
    const pending = { ...state(), runs: [{ ...state().runs[0]!, status: "in_progress", conclusion: null }] };
    const client = { ciState: async () => { calls++; if (calls === 2) throw new GithubError(502, "bad gateway"); return calls === 3 ? state() : pending; } };
    const result = await waitForPrCi(client, { ...input, onPoll: (poll) => { polls.push(poll); throw new Error("report broke"); } }, signal(), clock());
    expect(result).toMatchObject({ exitCode: 0, waitedMs: 2 * CI_POLL_MS });
    expect(polls).toEqual([
      { seq: 1, from: T0, to: T0, outcome: "ok" },
      { seq: 2, from: T0 + CI_POLL_MS, to: T0 + CI_POLL_MS, outcome: "error" },
      { seq: 3, from: T0 + 2 * CI_POLL_MS, to: T0 + 2 * CI_POLL_MS, outcome: "ok" },
    ]);
    const controller = new AbortController();
    const seen: string[] = [];
    await expect(waitForPrCi({ ciState: async () => { controller.abort(); throw new Error("aborted"); } }, { ...input, onPoll: (poll) => seen.push(poll.outcome) }, controller.signal, clock())).rejects.toThrow();
    expect(seen).toEqual(["interrupted"]);
  });
});

describe("log lines", () => {
  it("writes versioned start, poll and end lines of one run with counters only", () => {
    const lines: string[] = [];
    const meter = createRunMeter();
    const log = createPrWaitLog((message) => lines.push(message), { project: "proj_example", projectSource: "context", thread: "thr_example", bbProject: "proj_bb_example" }, meter, () => T0);
    log.start();
    meter.observe({ kind: "sent", path: `/repos/${REPO}/commits/${A}/statuses?per_page=100&page=1`, at: T0, authenticated: true });
    log.poll({ seq: 1, from: T0, to: T0 + 500, outcome: "ok" });
    log.end("green");
    const records = lines.map((line) => { expect(line.startsWith("pr-wait-metrics ")).toBe(true); return JSON.parse(line.slice("pr-wait-metrics ".length)); });
    expect(records.map((record) => record.kind)).toEqual(["start", "poll", "end"]);
    expect(new Set(records.map((record) => record.run)).size).toBe(1);
    expect(records.every((record) => record.v === 1)).toBe(true);
    expect(records[1]).toMatchObject({ seq: 1, hours: { [iso(T0)]: { statuses: { sent: 1 } } } });
    expect(records[2]).toMatchObject({ polls: 1, outcome: "green", durationMs: 0, totals: { sent: 1, byCategory: { statuses: { sent: 1 } } } });
    const text = lines.join("\n");
    for (const raw of [REPO, A, "github.com", "Bearer", "per_page"]) expect(text).not.toContain(raw);
  });

  it("survives a log that throws or rejects", async () => {
    const meter = createRunMeter();
    for (const info of [() => { throw new Error("disk full"); }, () => Promise.reject(new Error("disk full"))]) {
      const log = createPrWaitLog(info, { project: null, projectSource: "undetermined", thread: null, bbProject: null }, meter);
      expect(() => { log.start(); log.poll({ seq: 1, from: T0, to: T0, outcome: "ok" }); log.end("error"); }).not.toThrow();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

describe("bb work-board pr wait accounting", () => {
  async function setup(projects: { prefix: string; linked?: string; repositories: string[] }[]) {
    const host = createFakePluginHost({ pluginId: "work-board" });
    const store = createStore(host.bb);
    const service = gitSyncService(host.bb, store, { discover: async () => [], referenceText: async () => "", snapshot: async () => { throw new Error("not used"); } } as never);
    registerTasksApi(host.bb, store);
    for (const entry of projects) {
      const project = store.tasks.createProject({ name: entry.prefix, prefix: entry.prefix, color: "blue", ...(entry.linked ? { linkedBbProjectId: entry.linked } : {}) });
      await service.handlers.setGitSyncConfig({ projectId: project.id, config: gitSyncConfigSchema.parse({ repositories: entry.repositories, titleDiscovery: false }) });
    }
    registerTasksCli(host.bb, store, { status: "ok" } as never);
    const ids = new Map(store.tasks.listProjects().map((project: { prefix: string; id: string }) => [project.prefix, project.id]));
    return { host, ids };
  }
  const records = (host: ReturnType<typeof createFakePluginHost>) => host.harness.logEntries.filter((entry) => entry.message.startsWith("pr-wait-metrics ")).map((entry) => JSON.parse(entry.message.slice("pr-wait-metrics ".length)));
  const wait = (host: ReturnType<typeof createFakePluginHost>, ctx: Record<string, string> = {}, ...extra: string[]) => host.harness.runCli(["pr", "wait", "--url", `https://github.com/${REPO}/pull/7`, ...extra], ctx);

  function stubGithub() {
    process.env.GH_TOKEN = "token-example";
    const github = fakeGithub(routes());
    vi.stubGlobal("fetch", github.fetcher);
    return github;
  }

  it("keeps the output and exit code, and logs a run attributed to the session's linked tracker project", async () => {
    const { host, ids } = await setup([{ prefix: "ONE", linked: "proj_bb_one", repositories: [REPO] }, { prefix: "TWO", repositories: [REPO] }]);
    const github = stubGithub();
    const result = await wait(host, { threadId: "thr_example", projectId: "proj_bb_one" });
    expect(result).toMatchObject({ exitCode: 0 });
    expect(result.stdout).toBe(`${REPO}#7 at ${A} (from the PR head), waited 0 min\ngreen: 1 required check passed (CI complete)`);
    const lines = records(host);
    expect(lines.map((record) => record.kind)).toEqual(["start", "poll", "end"]);
    expect(lines[0]).toMatchObject({ project: ids.get("ONE"), projectSource: "context", thread: "thr_example", bbProject: "proj_bb_one" });
    expect(lines[2]).toMatchObject({ outcome: "green", polls: 1, totals: { sent: github.calls.length, authenticated: github.calls.length, anonymous: 0 } });
    expect(JSON.stringify(lines)).not.toMatch(/token-example|example\/service|github\.com/);
    await host.harness.dispose();
  });

  it("falls back to the one project that owns the repository, else says undetermined", async () => {
    const single = await setup([{ prefix: "ONE", repositories: [REPO] }, { prefix: "TWO", repositories: ["example/other"] }]);
    stubGithub();
    await wait(single.host, { threadId: "thr_example" });
    expect(records(single.host)[0]).toMatchObject({ project: single.ids.get("ONE"), projectSource: "repository", thread: "thr_example", bbProject: null });
    await single.host.harness.dispose();
    const both = await setup([{ prefix: "ONE", repositories: [REPO] }, { prefix: "TWO", repositories: [REPO] }]);
    stubGithub();
    await wait(both.host);
    expect(records(both.host)[0]).toMatchObject({ project: null, projectSource: "undetermined", thread: null });
    await both.host.harness.dispose();
  });

  it("answers the same when the log fails, and ends the run with an error outcome when GitHub cannot be read", async () => {
    const { host } = await setup([{ prefix: "ONE", repositories: [REPO] }]);
    stubGithub();
    const expected = await wait(host);
    vi.spyOn(host.bb.log, "info").mockImplementation(() => { throw new Error("log unavailable"); });
    const again = await wait(host);
    expect(again).toEqual(expected);
    vi.restoreAllMocks();
    process.env.GH_TOKEN = "token-example";
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
    const missing = await wait(host);
    expect(missing).toMatchObject({ exitCode: 3 });
    expect(records(host).at(-1)).toMatchObject({ kind: "end", outcome: "no-verdict" });
    await host.harness.dispose();
  });
});

describe("pr-wait-report", () => {
  it("sums a window by hour, category, project and session, and flags a run that never ended", async () => {
    const { aggregatePrWaitLog } = await import("./pr-wait-report");
    const lines: string[] = [];
    let now = T0 + 10 * 60_000;
    const run = (thread: string | null, finish: boolean) => {
      const meter = createRunMeter();
      const log = createPrWaitLog((message) => lines.push(JSON.stringify({ ts: now, level: "info", message })), { project: "proj_example", projectSource: "context", thread, bbProject: null }, meter, () => now);
      log.start();
      for (const kind of ["sent", "sent", "not-modified"] as const) meter.observe({ kind, path: `/repos/${REPO}/pulls/7`, at: now, authenticated: true });
      log.poll({ seq: 1, from: now, to: now + 1000, outcome: "ok" });
      now += 20_000;
      if (finish) log.end("green");
    };
    run("thr_example_1", true); run("thr_example_2", false); run(null, true);
    lines.push(JSON.stringify({ ts: T0, level: "info", message: "unrelated" }), JSON.stringify({ ts: T0 + 24 * HOUR, level: "info", message: "unrelated" }), "not json");
    const report = aggregatePrWaitLog(lines, { from: T0, hours: 24 });
    expect(report).toMatchObject({ runs: 3, incompleteRuns: 1, runsWithoutThread: 1, uniqueSessions: 2, polls: 3, waitedMs: 40_000, logCoverage: { coversWindow: true } });
    expect(report.total).toMatchObject({ sent: 6, authenticated: 6, notModified: 3, estimatedDebits: 3, notModifiedShare: 0.5 });
    expect(report.total).not.toHaveProperty("estimatedShareOfLimit");
    expect(report.peakHour).toMatchObject({ hour: iso(T0), sent: 6, estimatedShareOfLimit: 3 / 5000 });
    expect(report.byProject.proj_example).toMatchObject({ runs: 3, sent: 6 });
    expect(Object.keys(report.bySession).sort()).toEqual(["no thread id", "thr_example_1", "thr_example_2"]);
    expect(report.byCategory.pull).toMatchObject({ sent: 6 });
    expect(aggregatePrWaitLog(lines, { from: T0 - 48 * HOUR, hours: 24 })).toMatchObject({ runs: 0, logCoverage: { coversWindow: false } });
  });
});

describe("what the emitted lines can contain", () => {
  // Synthetic sentinels: none of them may appear anywhere in a line, and every key and string value must be on the allowed list.
  const S = { repo: "sentinel-owner/sentinel-repo", number: 424242, branch: "sentinel-branch", sha: "5e17".repeat(10), token: "sentinel-token-value", error: "sentinel-error-text", check: "sentinel-check" };
  const fingerprint = createHash("sha256").update(S.token).digest("hex");
  const KEYS = new Set(["v", "run", "kind", "at", "project", "projectSource", "thread", "bbProject", "seq", "from", "to", "outcome", "hours", "durationMs", "polls", "totals", "sent", "authenticated", "anonymous", "notModified", "unknown", "byCategory"]);
  const CATEGORIES = new Set(["pull", "check-runs", "statuses", "actions/runs", "issues/events", "branch-rules", "other"]);
  const WORDS = new Set(["start", "poll", "late", "end", "context", "repository", "undetermined", "ok", "error", "interrupted", "green", "red", "cancelled", "no-verdict", "aborted"]);
  const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, ID = /^(proj|thr)_sentinel$|^[0-9A-Z]{26}$/;
  function assertAllowed(value: unknown, path = "") {
    if (value === null || typeof value === "number") return;
    if (typeof value === "string") { expect(WORDS.has(value) || ISO.test(value) || UUID.test(value) || ID.test(value), `${path} = ${value}`).toBe(true); return; }
    expect(typeof value, path).toBe("object");
    for (const [key, inner] of Object.entries(value as object))
      { expect(KEYS.has(key) || ISO.test(key) || CATEGORIES.has(key), `${path}.${key}`).toBe(true); assertAllowed(inner, `${path}.${key}`); }
  }
  const noSentinels = (text: string) => { for (const raw of [S.repo, "sentinel-owner", "sentinel-repo", String(S.number), S.branch, S.sha, S.sha.slice(0, 7), S.token, fingerprint, fingerprint.slice(0, 12), S.error, S.check, "github.com", "Bearer", "/repos/", "per_page"]) expect(text).not.toContain(raw); };
  const parse = (lines: string[]) => lines.map((line) => JSON.parse(line.slice("pr-wait-metrics ".length)));

  function sentinelRoutes() {
    const repo = S.repo, head = S.sha;
    return {
      [`/repos/${repo}/pulls/${S.number}`]: { number: S.number, node_id: "PR_1", html_url: `https://github.com/${repo}/pull/${S.number}`, title: "T", state: "open", draft: false, updated_at: iso(T0), mergeable_state: "clean", head: { sha: head }, base: { ref: S.branch, sha: B, repo: { full_name: repo, id: 1 } } },
      [`/repos/${repo}/commits/${head}/check-runs?filter=latest&per_page=100&page=1`]: { check_runs: [{ id: 1, name: S.check, head_sha: head, status: "completed", conclusion: "success", html_url: null, started_at: iso(T0 + 60_000), completed_at: iso(T0 + 90_000), app: { id: 1, slug: "github-actions" } }] },
      [`/repos/${repo}/commits/${head}/statuses?per_page=100&page=1`]: [],
      [`/repos/${repo}/rules/branches/${S.branch}?per_page=100&page=1`]: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: S.check }] } }],
      [`/repos/${repo}/actions/runs?head_sha=${head}&per_page=100`]: { workflow_runs: [] },
      [`/repos/${repo}/issues/${S.number}/events?per_page=100&page=1`]: [],
    } as Record<string, unknown>;
  }

  it("holds only counters, categories, times and opaque ids, on a green run and on a failed read of the PR", async () => {
    for (const missing of [false, true]) {
      const host = createFakePluginHost({ pluginId: "work-board" });
      const store = createStore(host.bb);
      const service = gitSyncService(host.bb, store, { discover: async () => [], referenceText: async () => "", snapshot: async () => { throw new Error("not used"); } } as never);
      registerTasksApi(host.bb, store);
      const project = store.tasks.createProject({ name: "One", prefix: "ONE", color: "blue", linkedBbProjectId: "proj_sentinel" });
      await service.handlers.setGitSyncConfig({ projectId: project.id, config: gitSyncConfigSchema.parse({ repositories: [S.repo], titleDiscovery: false }) });
      registerTasksCli(host.bb, store, { status: "ok" } as never);
      process.env.GH_TOKEN = S.token;
      const table = sentinelRoutes();
      vi.stubGlobal("fetch", async (url: string) => { const path = url.replace("https://api.github.com", ""); return !missing && path in table ? new Response(JSON.stringify(table[path]), { status: 200 }) : new Response(JSON.stringify({ message: S.error }), { status: 404 }); });
      const result = await host.harness.runCli(["pr", "wait", "--url", `https://github.com/${S.repo}/pull/${S.number}`, "--head", S.sha], { threadId: "thr_sentinel", projectId: "proj_sentinel" });
      expect(result.exitCode).toBe(missing ? 3 : 0);
      const lines = host.harness.logEntries.filter((entry) => entry.message.startsWith("pr-wait-metrics ")).map((entry) => entry.message);
      expect(lines.length).toBeGreaterThanOrEqual(3);
      noSentinels(lines.join("\n"));
      for (const record of parse(lines)) assertAllowed(record);
      await host.harness.dispose();
    }
  });

  it("holds none of them either when the network fails with a revealing message or the poll is cancelled", async () => {
    const lines: string[] = [];
    const meter = createRunMeter();
    const log = createPrWaitLog((message) => lines.push(message), { project: "proj_sentinel", projectSource: "context", thread: "thr_sentinel", bbProject: null }, meter);
    const controller = new AbortController();
    const client = createGithubClient({ token: async () => S.token, signal: controller.signal, observe: meter.observe, fetcher: (async (url: string) => { throw new TypeError(`${S.error} ${url} ${S.token}`); }) as never });
    log.start();
    const clock = { now: () => T0, sleep: async (_: number, s: AbortSignal) => { if (lines.length > 6) controller.abort(); s.throwIfAborted(); } };
    await waitForPrCi(client, { repository: S.repo, number: S.number, head: S.sha, timeoutMs: 45 * 60_000, onPoll: log.poll }, controller.signal, clock).catch(() => undefined);
    log.end("error");
    expect(parse(lines).filter((record) => record.kind === "poll").length).toBeGreaterThan(1);
    noSentinels(lines.join("\n"));
    for (const record of parse(lines)) assertAllowed(record);
  });

  it("holds none of them in a real late record either, written after a failed poll and after the run ended", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0 + HOUR - 1000);
    const lines: string[] = [];
    const meter = createRunMeter();
    const log = createPrWaitLog((message) => lines.push(message), { project: "proj_sentinel", projectSource: "context", thread: "thr_sentinel", bbProject: "proj_sentinel" }, meter);
    const table = sentinelRoutes();
    const rulesPath = (page: number) => `/repos/${S.repo}/rules/branches/${S.branch}?per_page=100&page=${page}`;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const seen: string[] = [];
    const fetcher = (async (url: string) => {
      const path = url.replace("https://api.github.com", "");
      seen.push(path);
      if (path === `/repos/${S.repo}/branches/${S.branch}/protection/required_status_checks`) return new Response(JSON.stringify({ message: S.error }), { status: 500 });
      if (path === rulesPath(1)) { await gate; return new Response(JSON.stringify(Array.from({ length: 100 }, () => ({ type: S.check }))), { status: 200 }); }
      if (path === rulesPath(2)) return new Response("[]", { status: 200 });
      return path in table ? new Response(JSON.stringify(table[path]), { status: 200 }) : new Response("{}", { status: 404 });
    }) as typeof fetch;
    const client = createGithubClient({ token: async () => S.token, signal: signal(), fetcher, observe: meter.observe });
    log.start();
    const result = await waitForPrCi(client, { repository: S.repo, number: S.number, head: S.sha, timeoutMs: 1000, onPoll: log.poll, scope: log.scope }, signal(), { now: () => T0, sleep: async () => undefined });
    log.end(result.verdict);
    vi.setSystemTime(T0 + HOUR + 1000);
    release();
    await vi.waitFor(() => expect(seen).toContain(rulesPath(2)));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const records = parse(lines);
    expect(records.map((record) => record.kind)).toEqual(["start", "poll", "end", "late"]);
    noSentinels(lines.join("\n"));
    for (const record of records) assertAllowed(record);
  });
});

describe("late outcomes and the hour of a request", () => {
  const protection = `/repos/${REPO}/branches/main/protection/required_status_checks`;
  const rulesPage = (page: number) => `/repos/${REPO}/rules/branches/main?per_page=100&page=${page}`;
  const wiring = () => {
    const lines: string[] = [];
    const meter = createRunMeter();
    const log = createPrWaitLog((message) => lines.push(message), { project: null, projectSource: "undetermined", thread: null, bbProject: null }, meter);
    const records = () => lines.map((line) => JSON.parse(line.slice("pr-wait-metrics ".length)));
    return { lines, meter, log, records };
  };

  it("keeps a request that outlives its failed poll in that poll and its own send hour, without a change to the traffic", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const run = async (measure: boolean) => {
      vi.setSystemTime(T0 + HOUR - 1000);
      const { meter, log, records } = wiring();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const calls: string[] = [];
      const table = routes();
      const fetcher = (async (url: string) => {
        const path = url.replace("https://api.github.com", "");
        calls.push(path);
        if (path === protection) return new Response("{}", { status: 500 });
        if (path === rulesPage(1)) { await gate; return new Response(JSON.stringify(Array.from({ length: 100 }, () => ({ type: "other" }))), { status: 200 }); }
        if (path === rulesPage(2)) return new Response("[]", { status: 200 });
        return path in table ? new Response(JSON.stringify(table[path]), { status: 200 }) : new Response("{}", { status: 404 });
      }) as typeof fetch;
      const client = createGithubClient({ token: async () => "t", signal: signal(), fetcher, ...(measure ? { observe: meter.observe } : {}) });
      const clock = { now: () => T0, sleep: async () => undefined };
      log.start();
      const result = await waitForPrCi(client, { repository: REPO, number: 7, timeoutMs: 1000, ...(measure ? { onPoll: log.poll, scope: log.scope } : {}) }, signal(), clock);
      log.end(result.verdict);
      // The sibling request answers only now, after the poll and the run were reported, and in the next UTC hour.
      vi.setSystemTime(T0 + HOUR + 1000);
      release();
      await vi.waitFor(() => expect(calls).toContain(rulesPage(2)));
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { calls, result, records: records() };
    };
    const plain = await run(false);
    const measured = await run(true);
    expect(measured.calls).toEqual(plain.calls);
    expect(measured.result).toEqual(plain.result);
    const [start, poll, end, late] = measured.records;
    expect([start.kind, poll.kind, end.kind, late.kind]).toEqual(["start", "poll", "end", "late"]);
    expect(measured.records).toHaveLength(4);
    // Poll 1 holds what it sent before it failed, all in the first hour; the page it started later is a late line of poll 1 in the next hour.
    expect(poll).toMatchObject({ seq: 1, outcome: "error", hours: { [iso(T0)]: { pull: { sent: 1 }, "check-runs": { sent: 1 }, statuses: { sent: 1 }, "branch-rules": { sent: 2 } } } });
    expect(Object.keys(poll.hours)).toEqual([iso(T0)]);
    expect(late).toMatchObject({ seq: 1, hours: { [iso(T0 + HOUR)]: { "branch-rules": { sent: 1, authenticated: 1 } } } });
    expect(Object.keys(late.hours)).toEqual([iso(T0 + HOUR)]);
  });

  it("counts a retry as its own send, and a response that crosses the UTC hour stays in the hour of its send", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0 + HOUR - 1000);
    const { meter } = wiring();
    const table = routes();
    let pulls = 0;
    const calls: string[] = [];
    const base = fakeGithub(table, (path) => { calls.push(path); });
    const pullPath = `/repos/${REPO}/pulls/7`;
    // Poll 1: GitHub answers 304 to a request that carried no validator: the client asks again once, in the next hour.
    // Poll 2: the conditional pull request is sent before the hour changes and answered 304 after it.
    const fetcher = (async (url: string, init?: RequestInit) => {
      const path = url.replace("https://api.github.com", "");
      if (path === pullPath) {
        pulls++;
        if (pulls === 1) { vi.setSystemTime(T0 + HOUR + 1000); return new Response(null, { status: 304 }); }
        if (pulls === 3) { vi.setSystemTime(T0 + 2 * HOUR + 1000); }
      }
      return base.fetcher(url, init);
    }) as typeof fetch;
    const client = createGithubClient({ token: async () => "t", signal: signal(), fetcher, observe: meter.observe });
    await client.ciState(REPO, 7);
    const first = meter.takePoll();
    expect(first[iso(T0)]!.pull).toEqual({ sent: 1, authenticated: 1, anonymous: 0, notModified: 0, unknown: 0 });
    expect(first[iso(T0 + HOUR)]!.pull).toEqual({ sent: 1, authenticated: 1, anonymous: 0, notModified: 0, unknown: 0 });
    vi.setSystemTime(T0 + HOUR + 5000);
    await client.ciState(REPO, 7);
    const second = meter.takePoll();
    expect(second[iso(T0 + HOUR)]!.pull).toEqual({ sent: 1, authenticated: 1, anonymous: 0, notModified: 1, unknown: 0 });
    expect(second[iso(T0 + 2 * HOUR)]!.pull).toBeUndefined();
    expect(second[iso(T0 + 2 * HOUR)]!["check-runs"]).toMatchObject({ sent: 1, notModified: 1 });
  });
});

describe("pr-wait-report windows", () => {
  const lineFor = (ts: number, message: string) => JSON.stringify({ ts, level: "info", message });
  const record = (value: Record<string, unknown>) => `pr-wait-metrics ${JSON.stringify({ v: 1, ...value })}`;
  const hoursOf = (hour: number, sent: number) => ({ [iso(hour)]: { pull: { sent, authenticated: sent, anonymous: 0, notModified: 0, unknown: 0 } } });
  const from = T0, to = T0 + 24 * HOUR;
  const run = (name: string, thread: string | null, start: number, end: number | null, polls: [number, number, number][], project = "proj_example") => [
    lineFor(start, record({ kind: "start", run: name, at: iso(start), project, projectSource: "context", thread, bbProject: null })),
    ...polls.map(([at, hour, sent], index) => lineFor(at, record({ kind: "poll", run: name, seq: index + 1, from: iso(at), to: iso(at + 1000), outcome: "ok", hours: hoursOf(hour, sent) }))),
    ...(end === null ? [] : [lineFor(end, record({ kind: "end", run: name, at: iso(end), durationMs: end - start, polls: polls.length, outcome: "green", totals: {} }))]),
  ];

  it("includes every run that overlaps the window once, in every count, and clips the waiting time to it", async () => {
    const { aggregatePrWaitLog } = await import("./pr-wait-report");
    const lines = [
      lineFor(from - HOUR, "before"), lineFor(to + HOUR, "after"),
      // Starts 30 min before the window, polls on both sides of its start, ends 30 min after it began.
      ...run("early", "thr_a", from - 30 * 60_000, from + 30 * 60_000, [[from - 10 * 60_000, from - HOUR, 3], [from + 10 * 60_000, from, 4]]),
      // Starts 30 min before the end of the window and runs 90 min: 30 min inside.
      ...run("late", "thr_b", to - 30 * 60_000, to + 60 * 60_000, [[to - 10 * 60_000, to - HOUR, 5], [to + 10 * 60_000, to, 6]], "proj_other"),
      // Entirely outside on both sides.
      ...run("outside-before", "thr_c", from - 3 * HOUR, from - 2 * HOUR, [[from - 3 * HOUR, from - 3 * HOUR, 7]]),
      ...run("outside-after", "thr_d", to + HOUR, to + 2 * HOUR, [[to + HOUR, to + HOUR, 8]]),
      // Cut off inside the window: no end line.
      ...run("cut", "thr_a", from + 5 * HOUR, null, [[from + 5 * HOUR, from + 5 * HOUR, 2]]),
    ];
    const report = aggregatePrWaitLog(lines, { from, hours: 24 });
    expect(report).toMatchObject({ runs: 3, polls: 3, uniqueSessions: 2, incompleteRuns: 1, waitedMs: 30 * 60_000 + 30 * 60_000, windowComplete: false });
    // Requests are those sent in window hours: 4 (early, hour 0), 5 (late, last hour) and 2 (cut).
    expect(report.total).toMatchObject({ sent: 11 });
    expect(Object.values(report.byProject).reduce((sum, row) => sum + row.sent, 0)).toBe(report.total.sent);
    expect(Object.values(report.bySession).reduce((sum, row) => sum + row.sent, 0)).toBe(report.total.sent);
    expect(Object.values(report.byProject).reduce((sum, row) => sum + row.runs, 0)).toBe(report.runs);
    expect(Object.values(report.bySession).reduce((sum, row) => sum + row.runs, 0)).toBe(report.runs);
    expect(Object.values(report.byProject).reduce((sum, row) => sum + row.polls, 0)).toBe(report.polls);
    expect(Object.values(report.byProject).reduce((sum, row) => sum + row.waitedMs, 0)).toBe(report.waitedMs);
    expect(report.bySession.thr_a).toMatchObject({ runs: 2, sent: 6 });
    expect(report.logCoverage.coversWindow).toBe(true);
    // The cut-off run still reports how long it was seen waiting, as a lower bound.
    expect(report.incompleteWaitedMsLowerBound).toBe(1000);
    expect(report.hours.map((row) => row.hour)).toEqual([iso(from), iso(from + 5 * HOUR), iso(to - HOUR)]);
  });

  it("puts the hourly share on hours only, and refuses a window that is not whole UTC hours or a positive whole number of them", async () => {
    const { aggregatePrWaitLog, windowError } = await import("./pr-wait-report");
    const report = aggregatePrWaitLog(run("a", "thr_a", from, from + 1000, [[from, from, 100]]), { from, hours: 2 });
    expect(report.hours[0]).toHaveProperty("estimatedShareOfLimit", 100 / 5000);
    expect(report.peakHour).toHaveProperty("estimatedShareOfLimit", 100 / 5000);
    for (const view of [report.total, report.byCategory.pull!, report.byProject.proj_example!, report.bySession.thr_a!]) expect(view).not.toHaveProperty("estimatedShareOfLimit");
    for (const [badFrom, badHours] of [[from + 30 * 60_000, 24], [from + 1, 24], [Number.NaN, 24], [from, 0], [from, -1], [from, 1.5], [from, Number.NaN], [from, Infinity]] as const) {
      expect(windowError(badFrom, badHours), `${badFrom} ${badHours}`).not.toBeNull();
      expect(() => aggregatePrWaitLog([], { from: badFrom, hours: badHours })).toThrow();
    }
    expect(windowError(from, 1)).toBeNull();
  });

  it("ignores unknown kinds, lines without a run id and damaged lines, and counts only polls as polls", async () => {
    const { aggregatePrWaitLog } = await import("./pr-wait-report");
    const lines = [
      ...run("a", "thr_a", from, from + 1000, [[from, from, 1]]),
      lineFor(from, record({ kind: "summary", run: "a", seq: 9, hours: hoursOf(from, 50) })),
      lineFor(from, record({ kind: "poll", hours: hoursOf(from, 60) })),
      lineFor(from, record({ kind: "future", run: "z", at: iso(from) })),
      lineFor(from, "pr-wait-metrics {broken"), "not json at all",
    ];
    const report = aggregatePrWaitLog(lines, { from, hours: 1 });
    expect(report).toMatchObject({ runs: 1, polls: 1, uniqueSessions: 1 });
    expect(report.total.sent).toBe(1);
  });

  it("counts a run known only by its start line or only by its end line as incomplete, when that endpoint is inside the window", async () => {
    const { aggregatePrWaitLog } = await import("./pr-wait-report");
    const frame = [lineFor(from - HOUR, "before"), lineFor(to + HOUR, "after")];
    const startOnly = (name: string, at: number) => lineFor(at, record({ kind: "start", run: name, at: iso(at), project: "proj_example", projectSource: "context", thread: "thr_a", bbProject: null }));
    const endOnly = (name: string, at: number) => lineFor(at, record({ kind: "end", run: name, at: iso(at), durationMs: 5000, polls: 0, outcome: "green", totals: {} }));
    const covered = (...extra: string[]) => aggregatePrWaitLog([...frame, ...extra], { from, hours: 24 });
    // Without the run the log covers the window and nothing is missing.
    expect(covered()).toMatchObject({ runs: 0, windowComplete: true });
    for (const [label, line] of [["start only", startOnly("s", from + 3 * HOUR)], ["end only", endOnly("e", from + 3 * HOUR)]] as const) {
      const report = covered(line);
      expect(report, label).toMatchObject({ runs: 1, incompleteRuns: 1, polls: 0, waitedMs: 0, uniqueSessions: label === "start only" ? 1 : 0, logCoverage: { coversWindow: true }, windowComplete: false });
      expect(Object.values(report.byProject).reduce((sum, row) => sum + row.runs, 0), label).toBe(1);
      expect(Object.values(report.bySession).reduce((sum, row) => sum + row.runs, 0), label).toBe(1);
    }
    // The endpoint exactly on the first hour counts, exactly on the end of the window does not, and one outside either side does not.
    expect(covered(startOnly("a", from))).toMatchObject({ runs: 1, windowComplete: false });
    expect(covered(endOnly("b", to - 1))).toMatchObject({ runs: 1, windowComplete: false });
    for (const line of [startOnly("c", to), endOnly("d", to), startOnly("e", from - 1), endOnly("f", from - 1)]) expect(covered(line)).toMatchObject({ runs: 0, incompleteRuns: 0, windowComplete: true });
    // A whole run with its polls and both lines is unchanged.
    expect(covered(...run("whole", "thr_a", from + HOUR, from + HOUR + 1000, [[from + HOUR, from + HOUR, 2]]))).toMatchObject({ runs: 1, incompleteRuns: 0, polls: 1, waitedMs: 1000, windowComplete: true });
  });

  it("adds a late line to the poll's hour and the command line refuses a bad window with exit 2", async () => {
    const { aggregatePrWaitLog } = await import("./pr-wait-report");
    const lines = [...run("a", "thr_a", from, from + 1000, [[from, from, 1]]), lineFor(from + 2000, record({ kind: "late", run: "a", seq: 1, hours: hoursOf(from + HOUR, 3) }))];
    expect(aggregatePrWaitLog(lines, { from, hours: 2 })).toMatchObject({ runs: 1, polls: 1, total: { sent: 4 } });
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const file = `${mkdtempSync(`${tmpdir()}/pr-wait-report-`)}/plugin.log`;
    writeFileSync(file, lines.join("\n"));
    const script = new URL("./pr-wait-report.ts", import.meta.url).pathname;
    const attempt = (...args: string[]) => { try { return { code: 0, out: execFileSync(process.execPath, [script, ...args, file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }; } catch (error) { return { code: (error as { status: number }).status, out: String((error as { stderr: string }).stderr) }; } };
    expect(attempt("--from", iso(from), "--hours", "2").code).toBe(0);
    for (const args of [["--from", "2026-11-11T12:30:00Z"], ["--from", "2026-11-11T12:00:00"], ["--from", iso(from), "--hours", "0"], ["--from", iso(from), "--hours", "1.5"], ["--from", iso(from), "--hours", "x"], []]) {
      const failed = attempt(...args);
      expect(failed.code, args.join(" ")).toBe(2);
      expect(failed.out).toContain("usage");
    }
  });
});
