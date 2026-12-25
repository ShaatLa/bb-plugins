import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakePluginHost, experimental_scanPublicSdkOnly, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { compress } from "./cache-cleanup";
import { ciReportSchema } from "./agent-ci";
import { carriedDetail, loadMetrics, type HistoricalRecords, type LoadOptions, type Metrics } from "./metrics";
import { createSegmentStore, segmentMigrations, type SegmentStore } from "./ci-history-segments";
import { resolveGithubToken } from "./auth";
import { githubRepository, repositoriesSettingSchema } from "./repositories";
import { resolveRange } from "./date-range";
import { createJobStore } from "./ci-jobs";
import { buildProblems } from "./ci-problems";
import { cleanupCache } from "./cache-cleanup";
import { zip, job } from "./test-support";

vi.mock("./auth", () => ({ resolveGithubToken: vi.fn() }));
// Pass-through spies: the real code runs, the tests only count calls.
vi.mock("./ci-problems", async (original) => { const actual = await original<typeof import("./ci-problems")>(); return { ...actual, buildProblems: vi.fn(actual.buildProblems) }; });
vi.mock("./cache-cleanup", async (original) => { const actual = await original<typeof import("./cache-cleanup")>(); return { ...actual, cleanupCache: vi.fn(actual.cleanupCache) }; });

const recent = "2026-10-19T12:00:00Z";
let fetchMock = vi.fn<(input: string, options?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-20T12:00:00Z"));
  fetchMock = vi.fn(async (input: string, options?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/graphql") return Response.json({ data: { repository: { defaultBranchRef: { name: "main", target: {
      oid: "head", history: { totalCount: 2, nodes: [
        { oid: "head", additions: 100, deletions: 10, committedDate: recent },
        { oid: "previous", additions: 20, deletions: 5, committedDate: recent },
      ], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } } });
    if (url.pathname === "/search/issues" && url.searchParams.get("q")?.includes("created:")) return Response.json({ total_count: 9, incomplete_results: false });
    if (url.pathname.includes("/statuses")) return Response.json([{ state: "success", created_at: recent, log_url: "https://github.com/acme/widgets/actions/runs/1" }]);
    if (url.pathname.endsWith("/deployments")) return Response.json([{ id: 1, created_at: recent, environment: "production", production_environment: true, ref: "main" }]);
    if (url.pathname === "/search/issues") return url.searchParams.get("q")?.includes("review:none")
      ? Response.json({ total_count: 1, incomplete_results: false, items: [{ number: 17, title: "Needs review", created_at: "2026-10-17T06:00:00Z" }] })
      : Response.json({ total_count: 42, incomplete_results: false });
    // The listing honours the created range and the observation time, like GitHub: every cell of the history grid is asked on its own.
    const [since, until] = url.searchParams.get("created")?.split("..").map(Date.parse) ?? [-Infinity, Infinity];
    const listed = Array.from({ length: 10 }, (_, index) => ({ id: index + 1, created_at: recent, conclusion: index < 8 ? "success" : "failure" }))
      .filter((run) => Date.parse(run.created_at) >= since && Date.parse(run.created_at) <= until && Date.parse(run.created_at) <= Date.now());
    const status = url.searchParams.get("status");
    return Response.json({ total_count: status === "success" ? listed.filter((run) => run.conclusion === "success").length : ["cancelled", "skipped"].includes(status!) ? 0 : listed.length, workflow_runs: listed });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(resolveGithubToken).mockImplementation(async (token) => ({ token: token || "system-token", source: token ? "plugin" : "gh" }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
// History rows are stored gzip-compressed; legacy rows are plain JSON text.
const unpack = (data: string | Uint8Array) => JSON.parse(typeof data === "string" ? data : gunzipSync(data).toString("utf8"));
const load = () => loadMetrics("acme/widgets", "private-token", new AbortController().signal);

test("today aggregates cached records into six midnight-aligned four-hour buckets", async () => {
  const source = await load();
  vi.setSystemTime(new Date("2026-10-20T10:17:38Z"));
  const dates = ["2026-10-19T23:59:59Z", "2026-10-20T00:00:00Z", "2026-10-20T03:59:59Z", "2026-10-20T04:00:00Z", "2026-10-20T08:12:00Z", "2026-10-20T12:00:00Z"];
  const result = await loadMetrics("acme/widgets", "token", new AbortController().signal, resolveRange({ days: 1 }), {
    metrics: source, records: {
      deployments: dates.map((created_at) => ({ created_at })),
      runs: dates.map((created_at, id) => ({ id, created_at, conclusion: id === 4 ? "failure" : "success" })),
      commits: dates.map((committedDate, id) => ({ oid: String(id), committedDate, additions: 10, deletions: 2 })), branch: "main",
    },
  });
  expect(result.deployments.value).toBe(4);
  expect(result.deployments.series?.map((point) => point.value)).toEqual([2, 1, 1, 0, 0, 0]);
  expect(result.deployments.series?.map((point) => point.date)).toEqual([4, 8, 12, 16, 20, 24].map((hour) => new Date(Date.parse(result.range.since) + hour * 3_600_000).toISOString()));
  expect(result.ci.value).toBe(75);
  expect(result.ci.series?.map((point) => point.value)).toEqual([100, 100, 0, null, null, null]);
  expect(result.commitActivity).toMatchObject({ commits: 4, additions: 40, deletions: 8 });
  expect(new URL(fetchMock.mock.calls.at(-1)![0]).searchParams.get("q")).toContain("created:2026-10-20T00:00:00.000Z..2026-10-20T10:17:38.000Z");
});

test("workflow metadata survives persistence and powers contained ranges without more history requests", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    const response = await normal(input);
    if (!new URL(input).pathname.endsWith("/actions/runs")) return response;
    const body = await response.json();
    return Response.json({ ...body, workflow_runs: body.workflow_runs.map((run: Record<string, unknown>) => ({ ...run,
      workflow_id: 42, name: "Tests", head_branch: "main", event: "push", run_started_at: recent, updated_at: "2026-10-19T12:02:00Z",
    })) });
  });
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const result = await harness.behavior.callRpc("metrics", { days: 7 }) as { repositories: Metrics[] };
    expect(result).toMatchObject({ repositories: [{ ciInsights: { identified: 10, defaultBranch: "main", timing: { basis: "success", count: 8, totalMs: 960_000 } } }] });
    fetchMock.mockClear();
    const legacy = structuredClone(result);
    delete legacy.repositories[0].ciInsights!.timing.basis;
    Object.assign(legacy.repositories[0].ciInsights!.timing, { count: 10, totalMs: 1_200_000 });
    const database = bb.storage.database();
    database.prepare("UPDATE dashboard_snapshots SET data = ?").run(JSON.stringify({ ...legacy, authSource: "gh", discoveryError: null }));
    const previous = unpack((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    previous.metrics.ciInsights = legacy.repositories[0].ciInsights;
    database.prepare("UPDATE repository_history SET data = ?").run(JSON.stringify(previous));
    const rebuilt = await harness.behavior.callRpc("snapshot", { days: 7 });
    expect(rebuilt).toMatchObject({ repositories: [{ updatedAt: result.repositories[0].updatedAt, ciInsights: { timing: { basis: "success", count: 8, totalMs: 960_000 } } }] });
    const saved = JSON.parse((database.prepare("SELECT data FROM dashboard_snapshots WHERE selection = ?").get(JSON.stringify({ days: 7 })) as { data: string }).data);
    expect(saved.repositories[0].ciInsights.timing.basis).toBe("success");
    expect(fetchMock).not.toHaveBeenCalled();
    const local = await harness.behavior.callRpc("snapshot", { days: 3 });
    expect(local).toMatchObject({ repositories: [{ ciInsights: result.repositories[0].ciInsights }] });
    expect(fetchMock).not.toHaveBeenCalled();
    const stored = unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(stored.records.runs[0]).toMatchObject({ workflow_id: 42, run_started_at: recent });
  } finally { await harness.lifecycle.dispose(); }
});

test("agent CI access is read-only, uses the local cache, marks stale data and supports explicit refresh", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", token: "private-token", importBbRepositories: false } });
  try {
    await plugin(bb);
    const cold = ciReportSchema.parse(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", {}) as string));
    expect(cold).toMatchObject({ source: "collection", repositories: [{ repository: "acme/widgets", stale: false, ageSeconds: 0, passRate: { value: 80 }, ciOutcomes: { success: 8, failure: 2 } }] });
    fetchMock.mockClear();
    vi.mocked(resolveGithubToken).mockClear();
    vi.setSystemTime(new Date("2026-10-20T12:10:00Z"));
    const cached = ciReportSchema.parse(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { repository: "ACME/WIDGETS" }) as string));
    expect(cached).toMatchObject({ source: "cache", repositories: [{ stale: true, ageSeconds: 600, updatedAt: "2026-10-20T12:00:00.000Z" }] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolveGithubToken).not.toHaveBeenCalled();
    expect(await harness.behavior.callRpc("ci", { repository: "acme/widgets" })).toEqual(cached);
    expect(JSON.stringify(cached)).not.toContain("private-token");
    expect(JSON.stringify(cached)).not.toContain("authSource");
    expect(JSON.stringify(cached)).not.toContain("commitActivity");
    for (const input of [{ repository: "acme/unknown" }, { selection: { start: "2025-10-19", end: "2026-10-20" } }, { selection: { days: 365 } }, { refresh: "true" }]) {
      await expect(harness.behavior.callAgentTool("ci_dashboard_metrics", input)).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(harness.behavior.callAgentTool("ci_dashboard_metrics", {}, { signal: AbortSignal.abort() })).rejects.toThrow();
    const fresh = ciReportSchema.parse(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { refresh: true }) as string));
    expect(fresh).toMatchObject({ source: "collection", repositories: [{ stale: false, updatedAt: "2026-10-20T12:10:00.000Z" }] });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    expect(fetchMock.mock.calls.some(([url]) => url.includes("/dispatches"))).toBe(false);
  } finally { await harness.lifecycle.dispose(); }
});

test("a GitHub timeout or dropped connection is named as transient and logged with its cause", async () => {
  const normal = fetchMock.getMockImplementation()!;
  for (const failure of [new DOMException("The operation was aborted due to timeout", "TimeoutError"), new TypeError("fetch failed")]) {
    fetchMock.mockImplementation(async (input: string) => { if (input.includes("/deployments")) throw failure; return normal(input); });
    const warnings: string[] = [];
    const result = await loadMetrics("acme/widgets", "private-token", new AbortController().signal, undefined, undefined, undefined, { onWarning: (message) => warnings.push(message) });
    expect(result.deployments.error).toBe("GitHub did not respond in time or the connection dropped. The next refresh retries.");
    expect(warnings).toContain(`deployments: ${failure.name}: ${failure.message}`);
  }
}, 20000);

test("counts paginated deployments inside the seven-day window and calculates all metrics", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/deployments")) return normal(input);
    if (url.searchParams.get("page") === "1") return Response.json(
      Array.from({ length: 14 }, () => ({ created_at: recent })),
      { headers: { link: '<https://api.github.com/repos/acme/widgets/deployments?page=2>; rel="next"' } },
    );
    return Response.json([{ created_at: recent }, { created_at: "2026-10-01T00:00:00Z" }, { created_at: "2026-10-21T00:00:00Z" }]);
  });
  const result = await load();
  expect(result.deployments.value).toBe(15 / 7);
  expect(result.pullRequests.value).toBe(42);
  expect(result.ci.value).toBe(80);
  expect(result.deployments.series?.map((point) => point.value)).toEqual([0, 0, 0, 0, 0, 0, 15, 0]);
  expect(result.ci.series?.map((point) => point.value)).toEqual([null, null, null, null, null, null, 80, null]);
  expect(JSON.stringify(result)).not.toContain("private-token");
  expect(fetchMock.mock.calls.some(([url]) => url.includes("page=2"))).toBe(true);
});

test("zero deployments and no completed runs do not manufacture a CI rate", async () => {
  fetchMock.mockImplementation(async (url: string) => url.includes("actions/runs")
    ? Response.json({ total_count: 0, workflow_runs: [] }) : url.includes("search/issues")
      ? Response.json({ total_count: 0, incomplete_results: false }) : Response.json([]));
  const result = await load();
  expect(result.deployments.value).toBe(0);
  expect(result.pullRequests.value).toBe(0);
  expect(result.ci.value).toBeNull();
  expect(result.ci.error).toBeNull();
  expect(result.ci.series?.every((point) => point.value === null)).toBe(true);
  expect(result.deployments.series?.every((point) => point.value === 0)).toBe(true);
});

test("API failures remain local to a metric and never expose response bodies", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string) => url.includes("deployments")
    ? new Response("private-token", { status: 403 }) : normal(url));
  const result = await load();
  expect(result.deployments.error).toContain("rate limit");
  expect(result.pullRequests.value).toBe(42);
  expect(result.ci.value).toBe(80);
  expect(JSON.stringify(result)).not.toContain("private-token");
});

test("incomplete searches and malformed responses are unavailable, not zero", async () => {
  fetchMock.mockImplementation(async (url: string) => url.includes("search/issues")
    ? Response.json({ total_count: 5, incomplete_results: true }) : Response.json({ unexpected: true }));
  const result = await load();
  expect(result.pullRequests.error).toContain("incomplete");
  expect(result.deployments.value).toBeNull();
  expect(result.ci.error).toBeTruthy();
});

test("repeated deployment pages report an error instead of looping or understating the rate", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string) => url.includes("deployments")
    ? Response.json(Array.from({ length: 100 }, () => ({ created_at: recent })), { headers: { link: '<https://api.github.com/next>; rel="next"' } })
    : normal(url));
  const result = await load();
  expect(result.deployments.value).toBeNull();
  expect(result.deployments.error).toContain("repeated");
});

test("real SDK validates settings and RPC, re-reads settings, and aborts on disposal", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "ci-dashboard", settings: { repository: "acme/widgets", token: "private-token", importBbRepositories: false },
  });
  try {
    await plugin(bb);
    await expect(harness.behavior.setSettings({ refreshSeconds: 1 })).rejects.toThrow();
    await expect(harness.behavior.setSettings({ repository: "https://evil.example/repo" })).rejects.toThrow();
    const result = await harness.behavior.callRpc("metrics", null);
    expect(result).toMatchObject({ repositories: [{ pullRequests: { value: 42 } }] });
    await harness.behavior.setSettings({ repository: "acme/other" });
    expect(await harness.behavior.callRpc("metrics", null)).toMatchObject({ repositories: [{ repository: "acme/other" }] });
    const options = (fetchMock.mock.calls as unknown as [string, RequestInit][])[0][1];
    expect(options.headers).toHaveProperty("Authorization", "Bearer private-token");
    expect(options.signal?.aborted).toBe(false);
    await harness.lifecycle.dispose();
    expect(options.signal?.aborted).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

test("plugin only imports public SDK surfaces", async () => {
  const result = await experimental_scanPublicSdkOnly(process.cwd(), { allow: [/^(react|react-dom|@radix-ui\/react-slot|@radix-ui\/react-tabs|@radix-ui\/react-select|class-variance-authority|clsx|tailwind-merge|vitest|typescript|@testing-library\/react)$/] });
  expect(result.violations).toEqual([]);
  expect(result.privateDependencies).toEqual([]);
});


test("imports GitHub remotes from BB, merges manual repos, and de-duplicates case-insensitively", async () => {
  const project = (id: string, remote: string | null) => ({
    id, name: id, kind: "standard" as const, gitRemoteUrl: remote, createdAt: 0, updatedAt: 0, sources: [],
  });
  const projects = [project("p1", "git@github.com:acme/widgets.git"), project("p2", "https://github.com/Acme/Other.git"),
    project("p3", "https://gitlab.com/acme/ignored.git"), project("p4", null)];
  const { bb, harness } = createFakePluginHost({
    pluginId: "ci-dashboard", settings: { repository: "acme/WIDGETS, acme/manual\nacme/manual" },
    sdk: { projects: { list: async () => projects } },
  });
  try {
    await plugin(bb);
    const result = await harness.behavior.callRpc("metrics", null);
    expect(result).toMatchObject({ authSource: "gh", discoveryError: null, repositories: [
      { repository: "acme/widgets", projectName: "p1" }, { repository: "acme/manual", projectName: null }, { repository: "Acme/Other", projectName: "p2" },
    ] });
    expect(harness.inspection.sdk.callsTo("projects.list")).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("system-token");
    expect(fetchMock.mock.calls[0][1]?.headers).toHaveProperty("Authorization", "Bearer system-token");
    await harness.behavior.setSettings({ importBbRepositories: false });
    expect(await harness.behavior.callRpc("metrics", null)).toMatchObject({ repositories: [
      { repository: "acme/WIDGETS", projectName: null }, { repository: "acme/manual", projectName: null },
    ] });
    expect(harness.inspection.sdk.callsTo("projects.list")).toHaveLength(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("agent tools reach only projects whose GitHub repository the dashboard shows", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/Widgets", importBbRepositories: true } });
  try {
    await plugin(bb);
    const resolve = (gitRemoteUrl: string | null) => harness.registrations.agentConfigurationProvider!(makePluginAgentConfigurationContext({ project: { id: "proj_example", name: "Example", kind: "standard", gitRemoteUrl } }));
    const tools = ["ci_dashboard_metrics", "ci_dashboard_manage"];
    expect(resolve("https://github.com/acme/app.git")).toEqual({ tools, skills: ["ci-dashboard"] });
    expect(resolve(null)).toEqual({ tools: [], skills: ["ci-dashboard"] });
    expect(resolve("https://gitlab.example/acme/app.git").tools).toEqual([]);
    await harness.behavior.setSettings({ importBbRepositories: false });
    expect(resolve("https://github.com/acme/app.git").tools).toEqual([]);
    expect(resolve("git@github.com:ACME/widgets.git").tools).toEqual(tools);
    // Names must come from the real manifest's skill roots and the registered tools, or bb rejects the whole selection.
    const roots: string[] = JSON.parse(readFileSync("package.json", "utf8")).bb.skills;
    const skills = roots.flatMap((root) => readdirSync(root).map((dir) => /^name: (.+)$/m.exec(readFileSync(join(root, dir, "SKILL.md"), "utf8"))![1]));
    const selection = resolve("git@github.com:ACME/widgets.git");
    expect(skills).toEqual(expect.arrayContaining(selection.skills));
    expect(harness.registrations.agentTools.map((tool) => tool.name)).toEqual(expect.arrayContaining(selection.tools as string[]));
  } finally { await harness.lifecycle.dispose(); }
});

test("discovery errors are visible and do not block manually configured repositories", async () => {
  const { bb, harness } = createFakePluginHost({
    settings: { repository: "acme/manual" },
    sdk: { projects: { list: async () => { throw new Error("offline"); } } },
  });
  try {
    await plugin(bb);
    expect(await harness.behavior.callRpc("metrics", null)).toMatchObject({
      discoveryError: expect.stringContaining("Unable to discover"), repositories: [{ repository: "acme/manual" }],
    });
  } finally { await harness.lifecycle.dispose(); }
});

test("accepts supported GitHub URL formats and rejects other hosts and invalid lists", () => {
  for (const remote of ["git@github.com:acme/widgets.git", "https://github.com/acme/widgets/", "ssh://git@github.com/acme/widgets.git", "git://github.com/acme/widgets.git"]) {
    expect(githubRepository(remote)).toBe("acme/widgets");
  }
  for (const remote of ["https://github.com.evil.test/acme/widgets", "https://github.com/acme/widgets?foo=1", "file:///acme/widgets", null]) {
    expect(githubRepository(remote)).toBeNull();
  }
  expect(repositoriesSettingSchema.safeParse("acme/widgets, acme/other\nacme/third").success).toBe(true);
  expect(repositoriesSettingSchema.safeParse("acme/widgets, invalid").success).toBe(false);
});


test("groups boundary timestamps into UTC calendar days, the first and last partial", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => input.includes("/deployments")
    ? Response.json([
      { created_at: "2026-10-20T12:00:00Z" }, { created_at: "2026-10-19T11:59:59Z" },
      { created_at: "2026-10-14T12:00:00Z" }, { created_at: "2026-10-13T12:00:00Z" },
      { created_at: "2026-10-13T11:59:59Z" },
    ]) : normal(input));
  const result = await load();
  expect(result.deployments.series?.map((point) => point.value)).toEqual([1, 1, 0, 0, 0, 0, 1, 1]);
  expect(result.deployments.series?.[0].date).toBe("2026-10-14T00:00:00.000Z");
  expect(result.deployments.series?.[7].date).toBe("2026-10-20T12:00:00.000Z");
  expect(result.deployments.value).toBe(4 / 7);
});

test("paginates completed CI history and calculates each day's success percentage", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/actions/runs")) return normal(input);
    if (url.searchParams.get("status") === "success") return Response.json({ total_count: 2 });
    const first = url.searchParams.get("page") === "1";
    return Response.json({ total_count: 101, workflow_runs: first
      ? Array.from({ length: 100 }, (_, index) => ({ id: index + 1, created_at: recent, conclusion: index < 50 ? "success" : "failure" }))
      : [{ id: 101, created_at: "2026-10-14T12:00:00Z", conclusion: "success" }],
    }, first ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  const result = await load();
  expect(result.ci.value).toBeCloseTo(5100 / 101);
  expect(result.ci.series?.map((point) => point.value)).toEqual([null, 100, null, null, null, null, 50, null]);
  expect(result.ci.seriesError).toBeNull();
});

test("splits large CI searches and ignores GitHub's truncated 2,500 total", async () => {
  const normal = fetchMock.getMockImplementation()!;
  const start = Date.parse("2026-10-13T12:00:00Z");
  const runs = Array.from({ length: 5001 }, (_, index) => ({
    id: index + 1, created_at: new Date(start + index * 100_000).toISOString(),
    conclusion: index % 2 === 0 ? "success" : "failure",
  }));
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/actions/runs")) return normal(input);
    expect(url.searchParams.get("status")).toBe("completed");
    const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse);
    const selected = runs.filter((row) => Date.parse(row.created_at) >= since && Date.parse(row.created_at) <= until);
    const page = Number(url.searchParams.get("page"));
    expect(page).toBeLessThanOrEqual(10);
    return Response.json({ total_count: Math.min(2500, selected.length), workflow_runs: selected.slice((page - 1) * 100, page * 100) },
      page * 100 < selected.length ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  const result = await load();
  expect(result.ci.value).toBeCloseTo(2501 / 5001 * 100);
  expect(result.ci.detail).toContain("2501 of 5001");
  expect(result.ciOutcomes).toEqual({ success: 2501, failure: 2500 });
  expect(result.ci.seriesError).toBeNull();
  expect(result.ci.series?.filter((point) => point.value !== null).length).toBeGreaterThan(1);
});

test("large CI sibling windows start together within the shared request budget", async () => {
  const normal = fetchMock.getMockImplementation()!;
  const start = Date.parse("2026-10-13T12:00:00Z");
  const runs = Array.from({ length: 2000 }, (_, id) => ({ id: id + 1, created_at: new Date(start + id * 300_000).toISOString(), conclusion: "success" }));
  let children = 0, first = true, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fetchMock.mockImplementation(async (input, options) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/actions/runs")) return normal(input, options);
    const page = Number(url.searchParams.get("page"));
    const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse);
    if (first) first = false;
    else if (page === 1 && children < 2) {
      if (++children === 2) release();
      await gate;
    }
    const selected = runs.filter((run) => Date.parse(run.created_at) >= since && Date.parse(run.created_at) <= until);
    return Response.json({ total_count: selected.length, workflow_runs: selected.slice((page - 1) * 100, page * 100) }, page * 100 < selected.length ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  try {
    const result = await load();
    expect(children).toBe(2);
    expect(result.ciOutcomes).toEqual({ success: 2000 });
    expect(result.ci.value).toBe(100);
  } finally { release(); }
});

test("a CI count change during pagination retries only that window once", async () => {
  const normal = fetchMock.getMockImplementation()!;
  let changed = false;
  fetchMock.mockImplementation(async (input, options) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/actions/runs")) return normal(input, options);
    const page = Number(url.searchParams.get("page"));
    if (page === 2) changed = true;
    const count = changed ? 102 : 101;
    return Response.json({ total_count: count, workflow_runs: Array.from({ length: page === 1 ? 100 : 2 }, (_, index) => ({ id: (page - 1) * 100 + index + 1, created_at: recent, conclusion: "success" })) }, page === 1 ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  const result = await load();
  expect(result.ciOutcomes).toEqual({ success: 102 });
  expect(result.ci.error).toBeNull();
  expect(result.ci.seriesError).toBeNull();
  expect(fetchMock.mock.calls.filter(([url]) => url.includes("/actions/runs?"))).toHaveLength(4);
});

test("failed large CI searches never report a pass rate from capped counts", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => input.includes("actions/runs")
    ? Response.json({ total_count: 2500, workflow_runs: [] }) : normal(input));
  const result = await load();
  expect(result.ci.value).toBeNull();
  expect(result.ciOutcomes).toBeNull();
  expect(result.ci.error).toContain("complete CI history");
  expect(fetchMock.mock.calls.filter(([url]) => url.includes("status=success"))).toHaveLength(0);
});

test("loads over 1,000 deployments and discovers older production without a scan cap", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/deployments")) return normal(input);
    const page = Number(url.searchParams.get("page"));
    return Response.json(Array.from({ length: page < 12 ? 100 : 1 }, (_, index) => ({
      id: (page - 1) * 100 + index + 1, created_at: recent, environment: page < 12 ? "preview" : "production",
      production_environment: page === 12, ref: "main",
    })), page < 12 ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  const result = await load();
  expect(result.deployments.value).toBe(1101 / 7);
  expect(result.deployments.error).toBeNull();
  expect(result.production.deployment?.environment).toBe("production");
  expect(fetchMock.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/deployments"))).toHaveLength(12);
});

test("shares at most four concurrent GitHub requests across repositories", async () => {
  const normal = fetchMock.getMockImplementation()!;
  let active = 0, peak = 0;
  fetchMock.mockImplementation(async (input, options) => {
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await normal(input, options);
    } finally { active--; }
  });
  await Promise.all([load(), loadMetrics("acme/other", "private-token", new AbortController().signal)]);
  expect(peak).toBe(4);
});

test("does not render an incomplete CI history when counts change during pagination", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => input.includes("actions/runs")
    ? Response.json({ total_count: new URL(input).searchParams.get("status") === "success" ? 2 : ["cancelled", "skipped"].includes(new URL(input).searchParams.get("status")!) ? 1 : 5,
      workflow_runs: [{ id: 1, created_at: recent, conclusion: "success" }] }) : normal(input));
  const result = await load();
  expect(result.ci.value).toBeCloseTo(200 / 3);
  expect(result.ci.series).toBeNull();
  expect(result.ci.seriesError).toBeTruthy();
});


test("CI summary, chart, and breakdown use the same runs instead of racing a second success query", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    if (!input.includes("actions/runs")) return normal(input);
    if (new URL(input).searchParams.get("status") === "success") throw new Error("Independent success count must not be fetched");
    return Response.json({ total_count: 6, workflow_runs: ["success", "failure", "cancelled", "skipped", "timed_out", null].map((conclusion, i) => ({ id: i + 1, created_at: conclusion === "cancelled" ? "2026-10-14T12:00:00Z" : recent, conclusion })) });
  });
  const result = await load();
  expect(result.ci.value).toBe(25);
  expect(result.ci.detail).toContain("1 of 4 runs passed");
  expect(result.ci.series?.map((point) => point.value)).toEqual([null, null, null, null, null, null, 25, null]);
  expect(result.ciOutcomes).toEqual({ success: 1, failure: 1, cancelled: 1, skipped: 1, timed_out: 1, unknown: 1 });
  expect(result.ci.seriesError).toBeNull();
});

test("review queue returns the oldest PRs with canonical links and incomplete results stay unavailable", async () => {
  const result = await load();
  expect(result.reviewQueue).toMatchObject({ total: 1, error: null, items: [{ number: 17, title: "Needs review", createdAt: "2026-10-17T06:00:00Z", url: "https://github.com/acme/widgets/pull/17" }] });
  const url = new URL(fetchMock.mock.calls.find(([url]) => new URL(url).searchParams.get("q")?.includes("review:none"))![0]);
  expect(url.searchParams.get("q")).toBe("repo:acme/widgets is:pr is:open draft:false review:none");
  expect(url.searchParams.get("sort")).toBe("created");
  expect(url.searchParams.get("order")).toBe("asc");
  expect(url.searchParams.get("per_page")).toBe("5");
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => input.includes("search/issues") && new URL(input).searchParams.get("q")?.includes("review:none")
    ? Response.json({ total_count: 1, incomplete_results: true, items: [] }) : normal(input));
  expect((await load()).reviewQueue).toMatchObject({ total: null, items: [], error: expect.stringContaining("incomplete") });
});

test("latest production deployment uses its newest status, including production-named unflagged environments", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    if (new URL(input).pathname.endsWith("/deployments")) return Response.json([
      { id: 3, created_at: recent, environment: "preview", production_environment: false, ref: "feature" },
      { id: 2, created_at: recent, environment: "production", production_environment: false, ref: "v2" },
    ]);
    if (input.includes("/2/statuses")) return Response.json([{ state: "failure", created_at: recent, log_url: "https://example.com/deploy/2" }]);
    return normal(input);
  });
  const result = await load();
  expect(result.production).toMatchObject({ error: null, deployment: { environment: "production", state: "failure", ref: "v2", url: "https://example.com/deploy/2" } });
  expect(fetchMock.mock.calls.filter(([url]) => new URL(url).pathname.endsWith("/deployments"))).toHaveLength(1);
});

test("production discovery paginates beyond the seven-day metric window and accepts production flags", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/deployments")) return normal(input);
    const first = url.searchParams.get("page") === "1";
    return Response.json([{ id: first ? 2 : 1, created_at: "2026-10-01T00:00:00Z", environment: first ? "preview" : "release", production_environment: !first, ref: "v1" }],
      first ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : {});
  });
  const result = await load();
  expect(result.deployments.value).toBe(0);
  expect(result.production.deployment).toMatchObject({ environment: "release", ref: "v1" });
});

test("production statuses never expose unsafe URLs and missing status remains unknown", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => input.includes("/statuses")
    ? Response.json([{ state: "success", created_at: recent, log_url: "javascript:alert(1)" }]) : normal(input));
  expect((await load()).production.deployment?.url).toBe("https://github.com/acme/widgets/deployments");
  fetchMock.mockImplementation(async (input: string) => input.includes("/statuses") ? Response.json([]) : normal(input));
  expect((await load()).production.deployment?.state).toBe("unknown");
});

test("no production or pending reviews is distinct from an API error", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/deployments")) return Response.json([]);
    if (url.pathname === "/search/issues" && url.searchParams.get("q")?.includes("review:none")) return Response.json({ total_count: 0, incomplete_results: false, items: [] });
    return normal(input);
  });
  const result = await load();
  expect(result.production).toEqual({ deployment: null, error: null });
  expect(result.reviewQueue).toEqual({ total: 0, items: [], error: null });
});


test("counts PRs created in the seven-day window independently of current open PRs", async () => {
  const result = await load();
  expect(result.pullRequestsCreated.value).toBe(9);
  expect(result.pullRequests.value).toBe(42);
  const query = fetchMock.mock.calls.map(([url]) => new URL(url).searchParams.get("q")).find((q) => q?.includes("created:"));
  expect(query).toContain("created:2026-10-13T12:00:00.000Z..2026-10-20T12:00:00.000Z");
  expect(query).not.toContain("is:open");
  expect(result.commitActivity).toEqual({ commits: 2, additions: 120, deletions: 15, branch: "main", error: null });
});

test("commit API errors cannot turn valid PR and CI counts into zero or leak response details", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string, options?: RequestInit) => url.endsWith("/graphql")
    ? Response.json({ errors: [{ message: "private-token" }], data: { repository: null } }) : normal(url, options));
  const result = await load();
  expect(result.commitActivity.commits).toBeNull();
  expect(result.commitActivity.additions).toBeNull();
  expect(result.commitActivity.error).toContain("GitHub could not load");
  expect(result.pullRequestsCreated.value).toBe(9);
  expect(result.ci.value).toBe(80);
  expect(JSON.stringify(result)).not.toContain("private-token");
});

test("custom range scopes deployment frequency, CI, created PRs, and commit statistics consistently", async () => {
  const { resolveRange } = await import("./date-range");
  const range = resolveRange({ start: "2026-10-19", end: "2026-10-19" });
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, options) => {
    if (new URL(input).pathname.endsWith("/deployments")) return Response.json([
      { id: 3, created_at: "2026-10-20T00:00:00Z", environment: "production", production_environment: true, ref: "latest" },
      ...["2026-10-19T23:59:59Z", "2026-10-19T00:00:00Z", "2026-10-18T23:59:59Z"].map((created_at, i) => ({ id: i + 4, created_at, environment: "preview", production_environment: false, ref: "main" })),
    ]);
    return normal(input, options);
  });
  const result = await loadMetrics("acme/widgets", "token", new AbortController().signal, range);
  expect(result.range).toEqual(range);
  expect(result.deployments.value).toBeCloseTo(2);
  expect(result.deployments.series?.reduce((sum, p) => sum + (p.value ?? 0), 0)).toBe(2);
  expect(result.production.deployment?.ref).toBe("latest");
  expect(result.pullRequests.value).toBe(42);
  const urls = fetchMock.mock.calls.map(([url]) => new URL(url));
  expect(urls.find((url) => url.pathname.endsWith("/actions/runs"))?.searchParams.get("created")).toBe(`${range.since}..${range.until}`);
  expect(urls.find((url) => url.searchParams.get("q")?.includes("created:"))?.searchParams.get("q")).toContain(`created:${range.since}..${range.until}`);
  const graphql = fetchMock.mock.calls.find(([url]) => url.endsWith("/graphql"));
  expect(JSON.parse(graphql![1]!.body as string).variables).toMatchObject({ since: range.since, until: range.until });
  expect(result.commitActivity.commits).toBe(2);
});

test("RPC accepts presets and rejects invalid custom dates before making GitHub requests", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const result = await harness.behavior.callRpc("metrics", { days: 90 });
    expect(result).toMatchObject({ repositories: [{ range: { since: "2026-07-22T12:00:00.000Z", until: "2026-10-20T12:00:00.000Z" } }] });
    fetchMock.mockClear();
    for (const input of [{ days: 2 }, { start: "2026-10-21", end: "2026-10-20" }, { start: "2025-02-29", end: "2025-03-01" }, { start: "2025-10-19", end: "2026-10-20" }]) {
      await expect(harness.behavior.callRpc("metrics", input)).rejects.toThrow();
      await expect(harness.behavior.callRpc("snapshot", input)).rejects.toThrow();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});

test("bar interval RPC validates endpoints and requests statistics for just the selected repository", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { token: "private-token" } });
  const input = { repository: "acme/widgets", since: "2026-10-19T00:00:00.000Z", until: "2026-10-19T23:59:59.999Z" };
  try {
    await plugin(bb);
    const result = await harness.behavior.callRpc("interval", input);
    expect(result).toMatchObject({ repository: input.repository, range: { since: input.since, until: input.until }, commitActivity: { commits: 2 }, ci: { value: 80 } });
    expect(JSON.stringify(result)).not.toContain("private-token");
    const urls = fetchMock.mock.calls.map(([url]) => new URL(url));
    expect(urls.find((url) => url.pathname.endsWith("/actions/runs"))?.searchParams.get("created")).toBe(`${input.since}..${input.until}`);
    expect(urls.find((url) => url.searchParams.get("q")?.includes("created:"))?.searchParams.get("q")).toContain(`created:${input.since}..${input.until}`);
    const graphql = fetchMock.mock.calls.find(([url]) => url.endsWith("/graphql"));
    expect(JSON.parse(graphql![1]!.body as string).variables).toMatchObject({ since: input.since, until: input.until });
    fetchMock.mockClear();
    for (const change of [
      { repository: "../../secret" }, { since: "invalid" }, { since: "2026-10-20T00:00:00.000Z" },
      { until: "2026-10-21T00:00:00.000Z" }, { since: "2025-10-19T23:59:59.999Z" },
    ]) await expect(harness.behavior.callRpc("interval", { ...input, ...change })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});


test("loads CI pages in parallel with independent request deadlines", async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), delay);
    return controller.signal;
  });
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, options) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/actions/runs")) return normal(input, options);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    options?.signal?.throwIfAborted();
    const page = Number(url.searchParams.get("page"));
    return Response.json({ total_count: 201, workflow_runs: Array.from({ length: page < 3 ? 100 : 1 }, (_, index) => ({ id: (page - 1) * 100 + index + 1, created_at: recent, conclusion: "success" })) },
      page < 3 ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  try {
    let result: Awaited<ReturnType<typeof load>> | undefined;
    const pending = load().then((value) => { result = value; });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(result?.ci.value).toBe(100);
    await pending;
    expect(result!.ciOutcomes).toEqual({ success: 201 });
    expect(result!.ci.error).toBeNull();
    expect(result!.ci.seriesError).toBeNull();
  } finally { vi.restoreAllMocks(); }
});


test("reads persisted snapshots without GitHub and invalidates them on settings changes", async () => {
  let { bb, harness } = createFakePluginHost({
    pluginId: "ci-dashboard", settings: { repository: "acme/widgets", token: "private-token", importBbRepositories: false },
  });
  try {
    await plugin(bb);
    expect(await harness.behavior.callRpc("snapshot", null)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    const result = await harness.behavior.callRpc("metrics", null);
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    fetchMock.mockClear();
    vi.mocked(resolveGithubToken).mockClear();
    expect(await harness.behavior.callRpc("snapshot", { days: 7 })).toEqual(result);
    expect(await harness.behavior.callRpc("snapshot", { days: 90 })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolveGithubToken).not.toHaveBeenCalled();
    const rows = bb.storage.database().prepare("SELECT * FROM dashboard_snapshots").all();
    expect(JSON.stringify(rows)).not.toContain("private-token");
    await harness.behavior.setSettings({ token: "different-token" });
    expect(await harness.behavior.callRpc("snapshot", null)).toBeNull();
  } finally { await harness.lifecycle.dispose(); }
});

test("coalesces simultaneous refreshes of the same range", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const [first, second] = await Promise.all([
      harness.behavior.callRpc("metrics", null), harness.behavior.callRpc("metrics", { days: 7 }),
    ]);
    expect(first).toEqual(second);
    // One collection: every cell of the history grid is asked once (a second collection would repeat them).
    const listed = fetchMock.mock.calls.filter(([url]) => url.includes("actions/runs")).map(([url]) => url);
    expect(listed.length).toBeGreaterThan(0);
    expect(new Set(listed).size).toBe(listed.length);
  } finally { await harness.lifecycle.dispose(); }
});

test("an old in-flight refresh cannot replace a snapshot after settings change", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, options) => {
    if (new URL(input).pathname === "/graphql") await gate;
    return normal(input, options);
  });
  try {
    await plugin(bb);
    const old = harness.behavior.callRpc("metrics", null);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    fetchMock.mockImplementation(normal);
    await harness.behavior.setSettings({ repository: "acme/other" });
    const latest = await harness.behavior.callRpc("metrics", null);
    release();
    await old;
    expect(await harness.behavior.callRpc("snapshot", null)).toEqual(latest);
  } finally { release(); await harness.lifecycle.dispose(); }
});

test("the background service warms the default snapshot and stops on disposal", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const old = Date.now() - 8 * 86_400_000;
    bb.storage.database().prepare("INSERT INTO github_responses (cache_key, data, checked_at, last_used_at) VALUES (?, ?, ?, ?)").run("expired", "{}", old, old);
    vi.setSystemTime(new Date(Date.now() + 3_600_001));
    const service = harness.behavior.runService("snapshot-refresh");
    await vi.waitFor(async () => expect(await harness.behavior.callRpc("snapshot", null)).not.toBeNull());
    expect(bb.storage.database().prepare("SELECT cache_key FROM github_responses WHERE cache_key = 'expired'").get()).toBeUndefined();
    service.controller.abort();
    await service.done;
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

test("repository history survives range-snapshot eviction and is shared by concurrent periods", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets acme/other", importBbRepositories: false } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 90 });
    bb.storage.database().prepare("DELETE FROM dashboard_snapshots").run();
    fetchMock.mockClear();
    expect(await harness.behavior.callRpc("snapshot", { days: 30 })).toMatchObject({ authSource: "gh", repositories: ["acme/widgets", "acme/other"].map((repository) => ({ repository, ci: { value: 80 }, pending: ["pullRequestsCreated"] })) });
    expect(fetchMock).not.toHaveBeenCalled();
    await Promise.all([harness.behavior.callRpc("metrics", { days: 7 }), harness.behavior.callRpc("metrics", { days: 30 })]);
    expect(fetchMock.mock.calls.every(([url]) => new URL(url).pathname === "/search/issues")).toBe(true);
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS count FROM repository_history").get()).toEqual({ count: 2 });
    bb.storage.database().prepare("DELETE FROM repository_history WHERE repository = ?").run("acme/other");
    bb.storage.database().prepare("DELETE FROM dashboard_snapshots").run();
    fetchMock.mockClear();
    // The repository whose history is gone shows as a placeholder; the other one is still read from its own history, without GitHub.
    expect(await harness.behavior.callRpc("snapshot", { days: 30 })).toMatchObject({ repositories: [{ repository: "acme/widgets", ci: { value: 80 } }, { repository: "acme/other", ci: { value: null }, refresh: { state: "catching-up" } }] });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});

test("legacy history is promoted before refresh so a failed CI update cannot erase usable records", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 90 });
    bb.storage.database().prepare("DELETE FROM repository_history").run();
    const normal = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => new URL(input).pathname.endsWith("/actions/runs") ? new Response("private error", { status: 403 }) : normal(input, options));
    vi.setSystemTime(Date.now() + 61_000); // a forced refresh within a minute of a full collection is answered from it
    expect(await harness.behavior.callRpc("metrics", { selection: { days: 90 }, force: true })).toMatchObject({ repositories: [{ ci: { value: null, error: expect.stringContaining("403") } }] });
    fetchMock.mockClear();
    expect(await harness.behavior.callRpc("snapshot", { days: 30 })).toMatchObject({ repositories: [{ ci: { value: 80, error: null } }] });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});

test("ready metrics publish while commits are blocked and settings invalidate all repository caches", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  const normal = fetchMock.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fetchMock.mockImplementation(async (input, options) => {
    if (new URL(input).pathname === "/graphql") await gate;
    return normal(input, options);
  });
  try {
    await plugin(bb);
    const result = harness.behavior.callRpc("metrics", { days: 7 });
    await vi.waitFor(() => expect(harness.inspection.realtimeSignals).toEqual(expect.arrayContaining([expect.objectContaining({ channel: "metrics-progress", payload: expect.objectContaining({ metrics: expect.objectContaining({ ci: expect.objectContaining({ value: 80 }), pending: expect.arrayContaining(["commitActivity"]) }) }) })])));
    release();
    await result;
    await harness.behavior.setSettings({ repository: "acme/other" });
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS count FROM repository_history").get()).toEqual({ count: 0 });
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS count FROM github_responses").get()).toEqual({ count: 0 });
  } finally { release(); await harness.lifecycle.dispose(); }
});


const production = { productionRepository: "acme/widgets", productionWorkflow: "deploy.yaml" };
test("production dispatch refuses until a target is configured and requires it in the dashboard repositories", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/gadgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    await expect(harness.behavior.callRpc("deployProduction", { repository: "evil/repo", ref: "feature", workflow: "other.yaml" })).rejects.toThrow();
    await expect(harness.behavior.callRpc("deployProduction", null)).rejects.toThrow("not configured");
    await harness.behavior.setSettings({ productionRepository: "acme/widgets" });
    await expect(harness.behavior.callRpc("deployProduction", null)).rejects.toThrow("not configured");
    await harness.behavior.setSettings({ ...production });
    await expect(harness.behavior.callRpc("deployProduction", null)).rejects.toThrow("must be included");
    expect(fetchMock).not.toHaveBeenCalled();
    await harness.behavior.setSettings({ repository: "acme/widgets" });
    fetchMock.mockResolvedValueOnce(Response.json({ workflow_run_id: 123 }));
    expect(await harness.behavior.callRpc("deployProduction", null)).toEqual({ url: "https://github.com/acme/widgets/actions/runs/123" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("production dispatch accepts the target repository discovered from a BB project", async () => {
  const { bb, harness } = createFakePluginHost({
    settings: production,
    sdk: { projects: { list: async () => [{ id: "widgets", name: "Widgets", kind: "standard", gitRemoteUrl: "git@github.com:acme/widgets.git", createdAt: 0, updatedAt: 0, sources: [] }] } },
  });
  try {
    await plugin(bb);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await harness.behavior.callRpc("deployProduction", null)).toMatchObject({ url: expect.stringContaining("deploy.yaml") });
  } finally { await harness.lifecycle.dispose(); }
});

test("overlapping production dispatches send only one request", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false, ...production } });
  let finish!: (response: Response) => void;
  fetchMock.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  try {
    await plugin(bb);
    const first = harness.behavior.callRpc("deployProduction", null);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await expect(harness.behavior.callRpc("deployProduction", null)).rejects.toThrow("already in progress");
    finish(new Response(null, { status: 204 }));
    await first;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally { await harness.lifecycle.dispose(); }
});


test.each([
  ["cancelled", "cancelled"],
  ["skipped", "skipped"],
  ["cancelled", "skipped"],
])("histories containing only omitted outcomes have no pass rate (%s, %s)", async (first, second) => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string) => input.includes("actions/runs")
    ? Response.json({ total_count: 2, workflow_runs: [first, second].map((conclusion, index) => ({ id: index + 1, created_at: recent, conclusion })) }) : normal(input));
  const result = await load();
  expect(result.ci.value).toBeNull();
  expect(result.ci.error).toBeNull();
  expect(result.ci.seriesError).toBeNull();
  expect(result.ci.series?.every((point) => point.value === null)).toBe(true);
  expect(result.ci.detail).toContain("No completed runs");
  expect(result.ciOutcomes).toEqual(first === second ? { [first]: 2 } : { [first]: 1, [second]: 1 });
});


test("derives narrower and custom ranges from persisted raw history without downloading history again", async () => {
  let { bb, harness } = createFakePluginHost({
    pluginId: "ci-dashboard", settings: { repository: "acme/widgets", token: "private-token", importBbRepositories: false },
  });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 90 });
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    fetchMock.mockClear();
    const narrower = await harness.behavior.callRpc("snapshot", { days: 30 });
    expect(narrower).toMatchObject({ repositories: [{
      // A view derived from the stored history ends where that history's attested coverage ends: a minute behind the attempt that wrote it.
      range: { label: "last 30 days", since: "2026-09-20T11:59:00.000Z", until: "2026-10-20T11:59:00.000Z" },
      deployments: { value: 1 / 30 }, commitActivity: { commits: 2, additions: 120, deletions: 15 },
      ci: { value: 80 }, ciOutcomes: { success: 8, failure: 2 },
    }] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(narrower).toMatchObject({ repositories: [{ pending: ["pullRequestsCreated"], pullRequestsCreated: { value: null, error: null } }] });
    expect(await harness.behavior.callRpc("metrics", { days: 30 })).toMatchObject({ repositories: [{ pullRequestsCreated: { value: 9 }, pending: [] }] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get("q")).toContain("created:2026-09-20T11:59:00.000Z..2026-10-20T11:59:00.000Z");
    fetchMock.mockClear();
    expect(await harness.behavior.callRpc("snapshot", { days: 30 })).toMatchObject({ repositories: [{ pullRequestsCreated: { value: 9 } }] });
    expect(fetchMock).not.toHaveBeenCalled();
    const threeDays = await harness.behavior.callRpc("snapshot", { days: 3 });
    expect(threeDays).toMatchObject({ repositories: [{
      range: { bucketMs: 43_200_000, since: "2026-10-17T11:59:00.000Z", until: "2026-10-20T11:59:00.000Z" },
      // The view ends a minute before the half-day boundary (the stored history's coverage), so the last bucket is a partial one.
      deployments: { value: 1 / 3, series: [0, 0, 0, 0, 0, 1, 0].map((value) => ({ value })) },
      ci: { value: 80, series: [null, null, null, null, null, 80, null].map((value) => ({ value })) },
    }] });
    const custom = await harness.behavior.callRpc("snapshot", { start: "2026-10-19", end: "2026-10-19" });
    expect(custom).toMatchObject({ repositories: [{ deployments: { value: expect.closeTo(1) }, commitActivity: { commits: 2 }, ci: { value: 80 } }] });
    const empty = await harness.behavior.callRpc("snapshot", { start: "2026-10-18", end: "2026-10-18" });
    expect(empty).toMatchObject({ repositories: [{ deployments: { value: 0 }, commitActivity: { commits: 0, additions: 0, deletions: 0 }, ci: { value: null }, ciOutcomes: {} }] });
    fetchMock.mockClear();
    expect(await harness.behavior.callRpc("snapshot", { start: "2026-07-01", end: "2026-07-02" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});


test("confirmed deferred drafts are separate outcomes and never depress pass rates or chart buckets", async () => {
  const baseline = await loadMetrics("acme/widgets", "token", new AbortController().signal);
  const rows = [
    { id: 1, created_at: recent, conclusion: "success", name: "CI", event: "pull_request", workflow_id: 1, head_branch: "main" },
    { id: 2, created_at: recent, conclusion: "failure", name: "CI", event: "pull_request", workflow_id: 1, head_branch: "draft", run_attempt: 1 },
    { id: 3, created_at: recent, conclusion: "failure", name: "CI", event: "pull_request", workflow_id: 1, head_branch: "real", run_attempt: 1 },
  ];
  const request = vi.fn(async (path: string) => ({ hasNext: false, body: { total_count: 1, jobs: [{ id: 1, name: "CI summary", conclusion: "failure", steps: [{ name: path.includes("/2/") ? "Draft gate" : "Build", conclusion: "failure" }] }] } }));
  const records = { deployments: [], commits: [], branch: "main", runs: rows };
  const result = await loadMetrics("acme/widgets", "token", new AbortController().signal, baseline.range, { metrics: baseline, records }, undefined, { request, draftRules: { workflow: "CI", job: "CI summary", step: "Draft gate" } });
  expect(result.ciOutcomes).toEqual({ success: 1, deferred_draft: 1, failure: 1 });
  expect(result.ci.value).toBe(50);
  expect(result.ci.series?.find((point) => point.value !== null)?.value).toBe(50);
  expect(request.mock.calls.filter(([path]) => path.includes("/jobs?"))).toHaveLength(2);
  request.mockClear();
  await loadMetrics("acme/widgets", "token", new AbortController().signal, baseline.range, { metrics: baseline, records }, undefined, { request });
  expect(request.mock.calls.filter(([path]) => path.includes("/jobs?"))).toHaveLength(0);
});


test("custom draft recognition settings replace defaults and invalidate old counting results", async () => {
  const original = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, options) => {
    const url = new URL(input);
    const [since = -Infinity, until = Infinity] = url.searchParams.get("created")?.split("..").map(Date.parse) ?? [];
    if (url.pathname.endsWith("/actions/runs") && !(Date.parse(recent) >= since && Date.parse(recent) <= until)) return Response.json({ total_count: 0, workflow_runs: [] });
    if (url.pathname.endsWith("/actions/runs")) return Response.json({ total_count: 1, workflow_runs: [{
      id: 77, created_at: recent, conclusion: "failure", name: "Verification", event: "pull_request", workflow_id: 1, head_branch: "feature", run_attempt: 1,
    }] });
    if (url.pathname.includes("/jobs")) return Response.json({ total_count: 1, jobs: [{ id: 1, name: "Gate", conclusion: "failure", steps: [{ name: "Draft guard", conclusion: "failure" }] }] });
    return original(input, options);
  });
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const before = await harness.behavior.callRpc("metrics", null);
    expect(before).toMatchObject({ repositories: [{ ci: { value: 0 }, ciOutcomes: { failure: 1 } }] });
    await expect(harness.behavior.setSettings({ draftStep: "  " })).rejects.toThrow();
    await harness.behavior.setSettings({ draftWorkflow: "Verification", draftJob: "Gate", draftStep: "Draft guard" });
    expect(await harness.behavior.callRpc("snapshot", null)).toBeNull();
    expect(await harness.behavior.callRpc("metrics", null)).toMatchObject({ repositories: [{ ci: { value: null }, ciOutcomes: { deferred_draft: 1 } }] });
    expect(await harness.behavior.callRpc("interval", { repository: "acme/widgets", since: "2026-10-19T00:00:00Z", until: "2026-10-20T00:00:00Z" })).toMatchObject({ ciOutcomes: { deferred_draft: 1 } });
    expect(await harness.behavior.callRpc("cardDetails", { kind: "ci", repository: "acme/widgets", since: "2026-10-19T00:00:00Z", until: "2026-10-20T00:00:00Z" })).toMatchObject({ items: [] });
  } finally { await harness.lifecycle.dispose(); }
});

// --- job-level signals (ci-signals background service) ---
const live = (queuedJobs: object[], handlers: Record<string, (url: URL) => object> = {}) => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(input);
    const status = url.searchParams.get("status");
    if (url.pathname === "/repos/acme/widgets/actions/runs" && (status === "queued" || status === "in_progress")) return Response.json({ workflow_runs: status === "queued" && queuedJobs.length ? [{ id: 900, name: "CI", event: "push", head_branch: "main", head_sha: "abc", run_attempt: 1, pull_requests: [] }] : [] });
    if (url.pathname === "/repos/acme/widgets/actions/runs/900/jobs") return Response.json({ jobs: queuedJobs });
    for (const [path, handler] of Object.entries(handlers)) if (url.pathname === path) return Response.json(handler(url));
    return normal(input, options);
  });
};
const queuedJob = { id: 9001, name: "Unit tests", status: "queued", conclusion: null, created_at: "2026-10-20T11:40:00Z", started_at: null, completed_at: null, labels: ["self-hosted"], runner_name: null, runner_group_name: null, steps: [] };
const signalsHost = (push: (...args: never[]) => unknown = async () => ({ ok: true })) => createFakePluginHost({
  pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false },
  sdk: { plugins: { callRpc: push as never } },
});
type SignalsResult = { actors: Record<string, string>; repositories: { updatedAt: string | null; error: string | null; signals: { id: string; severity: string; open: boolean }[]; live: { pools: { pool: string; queued: number }[] }; failures: unknown[]; failureCounts: Record<string, number>; backfill: { remaining: number; coveredSince: string | null } }[] };
const updatedAt = async (harness: { behavior: { callRpc(method: string, input?: unknown): Promise<unknown> } }) => ((await harness.behavior.callRpc("signals", null)) as SignalsResult).repositories[0]?.updatedAt ?? null;

test("a stalled pool opens one critical signal, pushes once and is readable through RPC, badge and the stall view", async () => {
  live([queuedJob]);
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    expect(await harness.behavior.callRpc("signals", null)).toMatchObject({ repositories: [{ repository: "acme/widgets", updatedAt: null, signals: [], backfill: { remaining: 0, coveredSince: null } }] });
    let service = harness.behavior.runService("ci-signals");
    await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBeNull());
    service.controller.abort(); await service.done;
    const result = await harness.behavior.callRpc("signals", null) as SignalsResult;
    expect(result.repositories[0].backfill).toMatchObject({ observed: true, remaining: 0 });
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(harness.inspection.logEntries).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/^published acme\/widgets .*backfill remaining 0$/) })]));
    expect(result.actors).toEqual({ owner_sre: "Runner owner / SRE", pr_author: "PR author", lead: "Lead", manager: "Manager" });
    expect(result.repositories[0]).toMatchObject({ error: null, live: { pools: [{ pool: "self-hosted", queued: 1 }] },
      signals: [{ id: "pool_stall:self-hosted", severity: "critical", open: true, kind: "pool_stall", actor: "owner_sre", since: "2026-10-20T11:40:00.000Z" }], failures: [] });
    expect(Object.keys(result.repositories[0].failureCounts)).toHaveLength(11);
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 1, critical: 1 });
    expect(harness.inspection.realtimeSignals).toEqual(expect.arrayContaining([expect.objectContaining({ channel: "signals-changed" })]));
    const pushes = () => harness.inspection.sdk.callsTo("plugins.callRpc");
    expect(pushes()).toHaveLength(1);
    expect(pushes()[0][0]).toMatchObject({ pluginId: "push-notifications", method: "notifications.send", input: { title: "Runner pool stalled: self-hosted", body: expect.stringContaining(" · Runner owner / SRE") } });

    const stall = await harness.behavior.callRpc("ci", { view: "stall" }) as { repositories: Record<string, unknown>[] };
    expect(stall.repositories[0]).toMatchObject({ repository: "acme/widgets", live: { pools: [{ pool: "self-hosted", queued: 1, queuedRunIds: [900] }] }, signals: [{ id: "pool_stall:self-hosted" }] });
    expect(Object.keys(stall.repositories[0]).sort()).toEqual(["backfill", "error", "live", "poolTimings", "poolTimingsByEvent", "repository", "signals", "updatedAt", "window"]);
    expect(stall.repositories[0]).toMatchObject({ poolTimings: {}, poolTimingsByEvent: {} });
    // The pools view is gone.
    await expect(harness.behavior.callRpc("ci", { view: "pools" })).rejects.toThrow();
    expect((await harness.behavior.callRpc("ci", { view: "failures" }) as { repositories: Record<string, unknown>[] }).repositories[0]).toMatchObject({ failures: [], failureCounts: expect.any(Object) });

    // The next loop sees the same stall: the incident is already open, so no second push.
    const first = await updatedAt(harness);
    vi.setSystemTime(new Date(Date.now() + 61_000));
    service = harness.behavior.runService("ci-signals");
    await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBe(first));
    service.controller.abort(); await service.done;
    expect(pushes()).toHaveLength(1);
    expect((await harness.behavior.callRpc("signals", null) as SignalsResult).repositories[0].signals).toHaveLength(1);
    // Open incidents survive a reload because they live in kv.
    const reloaded = (await harness.lifecycle.reload(plugin)).harness;
    expect((await reloaded.behavior.callRpc("signals", null) as SignalsResult).repositories[0].signals).toMatchObject([{ id: "pool_stall:self-hosted", open: true }]);
    expect(await reloaded.behavior.callRpc("ci", { repository: "acme/widgets" })).toMatchObject({ repositories: [{ backfillRemaining: null }] });
  } finally { await harness.lifecycle.dispose(); }
});

test("the refusalSteps setting classifies gate refusals as refused and drops the run-level alert", async () => {
  const job = (id: number) => ({ id, name: "Release gate", status: "completed", conclusion: "failure", created_at: "2026-10-19T12:00:00Z", started_at: "2026-10-19T12:01:00Z", completed_at: "2026-10-19T12:05:00Z", labels: ["self-hosted"], runner_name: "runner-1", runner_group_name: null,
    steps: [{ name: "Admit release candidate", conclusion: "failure" }] });
  const base = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const response = await base(input, options);
    if (!new URL(input).pathname.endsWith("/actions/runs")) return response;
    const body = await response.json();
    return Response.json({ ...body, workflow_runs: body.workflow_runs.map((run: Record<string, unknown>) => ({ ...run, workflow_id: 42, name: "CI", event: "push", head_branch: "main", head_sha: `sha${run.id}`, run_attempt: 1, pull_requests: [], conclusion: "failure" })) });
  });
  live([], Object.fromEntries(Array.from({ length: 10 }, (_, index) => [[`/repos/acme/widgets/actions/runs/${index + 1}/attempts/1/jobs`, () => ({ jobs: [job((index + 1) * 10)] })], [`/repos/acme/widgets/check-runs/${(index + 1) * 10}/annotations`, () => []]]).flat()));
  const run = async (settings: object) => {
    const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, ...settings } });
    try {
      await plugin(bb);
      await harness.behavior.callRpc("metrics", { days: 7 });
      // Each loop stores a batch of jobs and re-analyses at most every five minutes, so run three loops.
      for (let loop = 0; loop < 3; loop++) {
        const before = await updatedAt(harness);
        vi.setSystemTime(new Date(Date.now() + 301_000));
        const service = harness.behavior.runService("ci-signals");
        await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBe(before));
        service.controller.abort(); await service.done;
      }
      expect(bb.storage.database().prepare("SELECT COUNT(*) AS n FROM ci_jobs").get()).toEqual({ n: 10 });
      return { counts: ((await harness.behavior.callRpc("signals", null)) as SignalsResult).repositories[0].failureCounts, badge: await harness.behavior.callRpc("navigationBadge", null) };
    } finally { await harness.lifecycle.dispose(); }
  };
  expect(await run({ refusalSteps: "Admit release candidate" })).toMatchObject({ counts: { refused: 10, real: 0 }, badge: { count: 0, critical: 0 } });
  fetchMock.mockClear();
  expect(await run({})).toMatchObject({ counts: { refused: 0 }, badge: { count: 1, critical: 1 } });
});

test("a failing push is logged and does not stop the loop", async () => {
  live([queuedJob]);
  const { bb, harness } = signalsHost(async () => { throw new Error("push offline"); });
  try {
    await plugin(bb);
    const service = harness.behavior.runService("ci-signals");
    await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBeNull());
    service.controller.abort(); await service.done;
    expect(harness.inspection.logEntries).toEqual(expect.arrayContaining([expect.objectContaining({ level: "warn", message: expect.stringContaining("push offline") })]));
    expect((await harness.behavior.callRpc("signals", null) as SignalsResult).repositories[0]).toMatchObject({ error: null, signals: [{ severity: "critical" }] });
  } finally { await harness.lifecycle.dispose(); }
});

test("the budgeted backfill stores job rows from run metadata and classifies them without pushing stale incidents", async () => {
  const job = (id: number, conclusion: string) => ({ id, name: "Unit tests", status: "completed", conclusion, created_at: "2026-10-19T12:00:00Z", started_at: "2026-10-19T12:01:00Z", completed_at: "2026-10-19T12:05:00Z", labels: ["self-hosted"], runner_name: "runner-1", runner_group_name: null, steps: [] });
  const base = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const response = await base(input, options);
    if (!new URL(input).pathname.endsWith("/actions/runs")) return response;
    const body = await response.json();
    return Response.json({ ...body, workflow_runs: body.workflow_runs.map((run: Record<string, unknown>) => ({ ...run, workflow_id: 42, name: "CI", event: "push", head_branch: "main", head_sha: `sha${run.id}`, run_attempt: 1, pull_requests: [{ id: 5, number: 7 }] })) });
  });
  live([], {
    ...Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`/repos/acme/widgets/actions/runs/${index + 1}/attempts/1/jobs`, () => ({ jobs: [job((index + 1) * 10, index >= 8 ? "failure" : "success")] })])),
    ...Object.fromEntries([90, 100].map((id) => [`/repos/acme/widgets/check-runs/${id}/annotations`, () => [{ annotation_level: "failure", title: null, message: "The runner has received a shutdown signal." }]])),
  });
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const database = bb.storage.database();
    const stored = unpack((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    expect(stored.records.runs[0]).toMatchObject({ head_sha: expect.stringMatching(/^sha/), pull_requests: [7] });
    const service = harness.behavior.runService("ci-signals");
    await vi.waitFor(async () => expect(((await harness.behavior.callRpc("signals", null)) as SignalsResult).repositories[0].failures).toHaveLength(2));
    service.controller.abort(); await service.done;
    const repository = (await harness.behavior.callRpc("signals", null) as SignalsResult).repositories[0];
    expect(repository).toMatchObject({ error: null, failureCounts: { runner_loss: 2, real: 0 }, backfill: { remaining: 0, failed: 0, coveredSince: "2026-10-19T12:00:00Z" },
      signals: expect.arrayContaining([expect.objectContaining({ id: "runner_loss:90", severity: "warning", where: expect.objectContaining({ pullRequests: [7], branch: "main", url: "https://github.com/acme/widgets/actions/runs/9/job/90" }) })]) });
    expect(database.prepare("SELECT COUNT(*) AS n FROM ci_jobs").get()).toEqual({ n: 10 });
    // Warnings on main are only pushed while fresh; these completed a day ago.
    expect(harness.inspection.sdk.callsTo("plugins.callRpc")).toHaveLength(0);
    // The runner losses completed a day ago, past the event window; only the run-level alert of the red default branch remains.
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 1, critical: 1 });
    const problems = (await harness.behavior.callRpc("signals", null) as { repositories: { problems: { id: string; severity: string; title: string; handled: unknown }[] }[] }).repositories[0].problems;
    expect(problems.map((problem) => problem.id)).toEqual([expect.stringMatching(/^run:main:\d+$/)]);
    expect(problems[0]).toMatchObject({ severity: "critical", title: "CI · main: latest run failed", handled: null });
    const summary = await harness.behavior.callRpc("ci", { repository: "acme/widgets" }) as { repositories: { signals: { open: { id: string }[]; pools: unknown[]; backfill: { remaining: number } } }[] };
    expect(summary.repositories[0]).toMatchObject({ backfillRemaining: 0 });
    expect(summary.repositories[0]).toMatchObject({ ciInsights: expect.anything(), signals: { open: expect.arrayContaining([expect.objectContaining({ id: "runner_loss:90" })]), pools: [], backfill: { remaining: 0 } } });
    expect(ciReportSchema.safeParse(summary).success).toBe(true);
    // Run-level alerts are problems too, and the summary view shows who handles each one.
    await harness.behavior.callRpc("problemAction", { repository: "acme/widgets", id: problems[0].id, action: "dismiss" });
    const handledSummary = await harness.behavior.callRpc("ci", { repository: "acme/widgets" }) as { repositories: { signals: { problems: { id: string; handled: { state: string } | null }[] } }[] };
    expect(handledSummary.repositories[0].signals.problems).toMatchObject([{ id: problems[0].id, handled: { state: "dismissed" } }]);
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 0, critical: 0 });
    await expect(harness.behavior.callRpc("signals", { repository: "acme/unknown" })).rejects.toThrow("not configured");
    // A range cuts the job-level numbers from memory (no GitHub calls), keeps open signals and reports the history coverage.
    const calls = fetchMock.mock.calls.length;
    const ranged = async (range: object) => (await harness.behavior.callRpc("signals", { repository: "acme/widgets", ...range }) as SignalsResult).repositories[0] as SignalsResult["repositories"][number] & { coverage?: string | null };
    const inside = await ranged({ since: "2026-10-19T00:00:00Z", until: "2026-10-20T00:00:00Z" });
    expect(inside).toMatchObject({ failureCounts: { runner_loss: 2 }, coverage: "2026-10-19T12:00:00Z" });
    const outside = await ranged({ since: "2026-10-20T00:00:00Z", until: "2026-10-21T00:00:00Z" });
    expect(outside).toMatchObject({ failureCounts: { runner_loss: 0 }, failures: [], coverage: "2026-10-19T12:00:00Z" });
    expect(outside.signals.filter((item) => item.open)).toHaveLength(2);
    expect(fetchMock.mock.calls.length).toBe(calls);
  } finally { await harness.lifecycle.dispose(); }
});

test("signals settings keep job data and caches while dashboard settings still clear cached GitHub data", async () => {
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    const database = bb.storage.database();
    database.prepare("INSERT INTO ci_jobs VALUES ('acme/widgets', 1, 1, 1, '2026-10-19T12:00:00Z', NULL, 'failure', 'sha', '{}')").run();
    database.prepare("INSERT INTO github_responses (cache_key, data, checked_at, last_used_at) VALUES ('k', '{}', 1, 1)").run();
    await harness.behavior.setSettings({ stallMinutes: 20, actorLead: "Tech lead" });
    expect(database.prepare("SELECT COUNT(*) AS n FROM github_responses WHERE cache_key = 'k'").get()).toEqual({ n: 1 });
    expect((await harness.behavior.callRpc("signals", null) as SignalsResult).actors.lead).toBe("Tech lead");
    await harness.behavior.setSettings({ draftWorkflow: "Draft check" });
    expect(database.prepare("SELECT COUNT(*) AS n FROM github_responses").get()).toEqual({ n: 0 });
    expect(database.prepare("SELECT COUNT(*) AS n FROM ci_jobs").get()).toEqual({ n: 1 });
  } finally { await harness.lifecycle.dispose(); }
});

// --- performance: stable history keys, rare revalidation, cheap probes, compressed writes ---
const DAY = 86_400_000;
const historyHost = (from = "2026-10-01T00:00:00.000Z") => {
  const normal = fetchMock.getMockImplementation()!;
  const step = DAY / 400, start = Date.parse(from);
  const runs = Array.from({ length: Math.floor((Date.parse("2026-10-20T12:00:00Z") - start) / step) }, (_, index) => ({ id: index + 1, created_at: new Date(start + index * step).toISOString(), conclusion: "success" }));
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(input);
    if (!url.pathname.endsWith("/actions/runs")) return normal(input, options);
    const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse);
    const selected = runs.filter((run) => Date.parse(run.created_at) >= since && Date.parse(run.created_at) <= until).reverse();
    const per = Number(url.searchParams.get("per_page")), page = Number(url.searchParams.get("page"));
    return Response.json({ total_count: Math.min(2500, selected.length), workflow_runs: selected.slice((page - 1) * per, page * per) },
      page * per < selected.length ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  return { runs, from };
};
// A real segment store over the fake host database, standing in for the repository's stored progress; `publish` plays the server's publication.
function segmentFixture() {
  const { bb, harness } = createFakePluginHost();
  const database = bb.storage.database();
  bb.storage.migrate(database, segmentMigrations);
  return { database, harness, store: createSegmentStore(database, "acme/widgets", "config") };
}
type CycleState = { records?: HistoricalRecords; store: SegmentStore; coverage?: { since: number; until: number } };
async function historyCycle(from: string, state: CycleState, extra: Partial<LoadOptions> = {}) {
  // The snapshot claims the history a settle lag behind the start of the attempt, as the service does.
  const until = new Date(Date.now() - 60_000).toISOString();
  let records: HistoricalRecords | undefined;
  fetchMock.mockClear();
  await loadMetrics("acme/widgets", "token", new AbortController().signal, resolveRange(null), undefined, (value) => { records = value; }, {
    partitionCi: true, previous: state.records, historyRange: { since: from, until, label: "repository history", bucketMs: DAY },
    segments: { store: state.store, coverage: state.coverage }, ...extra,
  });
  const urls = fetchMock.mock.calls.map(([url]) => new URL(url)).filter((url) => url.pathname.endsWith("/actions/runs"));
  Object.assign(state, { records: records!, coverage: { since: Date.parse(from), until: Date.parse(until) } });
  state.store.published(Date.parse(from), Date.parse(until));
  return { records: records!, until, urls, keys: new Set(urls.map((url) => url.search)), ends: urls.map((url) => url.searchParams.get("created")!.split("..")[1]) };
}

test("a cycle asks only for the cells that changed: the open and the closing hour, whose bounds are the calendar's and never move with now", async () => {
  const { runs, from } = historyHost();
  const fixture = segmentFixture();
  try {
    const state: CycleState = { store: fixture.store };
    const first = await historyCycle(from, state);
    expect(first.records.runs).toHaveLength(runs.filter((run) => Date.parse(run.created_at) <= Date.parse(first.until)).length);
    vi.setSystemTime(Date.now() + 300_000);
    const second = await historyCycle(from, state);
    expect(second.records.runs.length).toBeGreaterThanOrEqual(first.records.runs.length);
    // Every bound a cycle asks for is a bound of the grid (an hour, a day or a week boundary, or a split of one), so the next cycle asks the same.
    const wholeSeconds = [...first.urls, ...second.urls].flatMap((url) => url.searchParams.get("created")!.split("..").map(Date.parse));
    expect(wholeSeconds.every((time) => time % 1000 === 0 || time % 1000 === 999)).toBe(true);
    const openHour = Date.parse("2026-10-20T12:00:00.000Z");
    // Only the open and the closing hour were read again: nothing that ended before them.
    expect(second.urls.length).toBeGreaterThan(0);
    expect(second.urls.every((url) => Date.parse(url.searchParams.get("created")!.split("..")[0]!) >= openHour - 3_600_000)).toBe(true);
    // The hour that starts after the cutoff is not read yet; the one that ended just before it is.
    expect(first.ends).not.toContain("2026-10-20T12:59:59.999Z");
    expect(first.ends).toContain("2026-10-20T11:59:59.999Z");
    expect(second.urls.some((url) => url.searchParams.get("created")!.endsWith("..2026-10-20T12:59:59.999Z"))).toBe(true);
  } finally { await fixture.harness.lifecycle.dispose(); }
});

test("closed windows stay fresh for an hour or more by age, are published as they are while usable, and are read again past their mandatory bound; recent ones are read every cycle, without losing runs", async () => {
  const { runs, from } = historyHost();
  const fixture = segmentFixture();
  try {
    const state: CycleState = { store: fixture.store };
    await historyCycle(from, state);
    const old = (cycle: { urls: URL[]; until: string }) => cycle.urls.filter((url) => Date.parse(url.searchParams.get("created")!.split("..")[1]!) < Date.parse(cycle.until) - 2 * DAY);
    vi.setSystemTime(Date.now() + 300_000);
    const second = await historyCycle(from, state);
    expect(old(second)).toHaveLength(0);
    expect(second.ends.length).toBeGreaterThan(0);
    const count = (until: string) => runs.filter((run) => Date.parse(run.created_at) <= Date.parse(until)).length;
    expect(second.records.runs).toHaveLength(count(second.until));
    // Past their recheck bound closed windows are stale-ok: published as they are (and reported), read again only by the optional revalidation; past the mandatory bound they must be read.
    vi.setSystemTime(Date.now() + 3_600_000);
    const third = await historyCycle(from, state);
    expect(old(third)).toHaveLength(0);
    expect(third.records.runs).toHaveLength(count(third.until));
    vi.setSystemTime(Date.now() + 40 * 3_600_000);
    const fourth = await historyCycle(from, state);
    expect(old(fourth).length).toBeGreaterThan(0);
    expect(fourth.records.runs).toHaveLength(count(fourth.until));
  } finally { await fixture.harness.lifecycle.dispose(); }
});

test("the history is never read as one unit: no request spans it, every request is a cell of the grid or a split of one", async () => {
  const { from } = historyHost();
  const fixture = segmentFixture();
  try {
    const state: CycleState = { store: fixture.store };
    const cold = await historyCycle(from, state);
    expect(cold.urls.length).toBeGreaterThan(0);
    for (const url of cold.urls) { const [since, until] = url.searchParams.get("created")!.split("..").map(Date.parse) as [number, number]; expect(until - since).toBeLessThanOrEqual(7 * DAY); }
    vi.setSystemTime(Date.now() + 300_000);
    const warm = await historyCycle(from, state);
    expect(warm.urls.filter((url) => url.searchParams.get("created") === `${from}..${warm.until}`)).toEqual([]);
  } finally { await fixture.harness.lifecycle.dispose(); }
});

test("history rows are stored compressed, legacy JSON text stays readable, and repeated cycles write far fewer bytes", async () => {
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    if (!new URL(input).pathname.endsWith("/actions/runs")) return normal(input, options);
    const page = Number(new URL(input).searchParams.get("page"));
    const [since, until] = new URL(input).searchParams.get("created")!.split("..").map(Date.parse);
    if (Date.parse(recent) < since! || Date.parse(recent) > until!) return Response.json({ total_count: 0, workflow_runs: [] });
    return Response.json({ total_count: 800, workflow_runs: Array.from({ length: 100 }, (_, index) => {
      const id = (page - 1) * 100 + index + 1;
      return { id, created_at: recent, conclusion: id % 9 ? "success" : "failure", workflow_id: 42, name: "CI", head_branch: "main", event: "push", run_started_at: recent, updated_at: recent, run_attempt: 1, head_sha: `sha${id}`, pull_requests: [] };
    }) }, page < 8 ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
  });
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const database = bb.storage.database();
    let plain = 0, stored = 0;
    const prepare = database.prepare.bind(database);
    vi.spyOn(database, "prepare").mockImplementation(((text: string) => {
      const statement = prepare(text), run = statement.run.bind(statement);
      if (/^(INSERT INTO (repository_history|dashboard_snapshots)|UPDATE repository_history SET data)/.test(text)) statement.run = ((...args: unknown[]) => {
        for (const arg of args) {
          if (arg instanceof Uint8Array) { stored += arg.length; plain += gunzipSync(arg).length; }
          else if (typeof arg === "string") { stored += Buffer.byteLength(arg); plain += Buffer.byteLength(arg); }
        }
        return run(...args);
      }) as typeof statement.run;
      return statement;
    }) as typeof database.prepare);
    for (let cycle = 0; cycle < 3; cycle++) {
      vi.setSystemTime(Date.now() + 301_000);
      await harness.behavior.callRpc("metrics", null);
    }
    expect(stored * 4).toBeLessThan(plain);
    const row = database.prepare("SELECT typeof(data) AS data FROM repository_history").get();
    expect(row).toEqual({ data: "blob" });
    expect(database.prepare("SELECT typeof(history) AS history FROM dashboard_snapshots").get()).toEqual({ history: "blob" });
    // A legacy plain-JSON row is still read: the range snapshot is rebuilt from it without GitHub.
    const legacy = unpack((database.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    database.prepare("UPDATE repository_history SET data = ?").run(JSON.stringify(legacy));
    database.prepare("UPDATE dashboard_snapshots SET history = ?").run(JSON.stringify({ "acme/widgets": legacy.records }));
    database.prepare("DELETE FROM dashboard_snapshots").run();
    fetchMock.mockClear();
    expect(await harness.behavior.callRpc("snapshot", { days: 3 })).toMatchObject({ repositories: [{ repository: "acme/widgets" }] });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});

test("a contained range served from fresh history does not rewrite the stored history", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const database = bb.storage.database();
    const sql: string[] = [];
    const prepare = database.prepare.bind(database);
    vi.spyOn(database, "prepare").mockImplementation(((text: string) => (sql.push(text), prepare(text))) as typeof database.prepare);
    await harness.behavior.callRpc("metrics", { days: 90 });
    expect(sql.filter((text) => text.startsWith("INSERT INTO repository_history"))).toHaveLength(1);
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(sql.filter((text) => text.startsWith("UPDATE repository_history SET data"))).toHaveLength(0);
  } finally { await harness.lifecycle.dispose(); }
});

test("the interval popup is answered from stored history inside its coverage and only falls back to GitHub outside it", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } });
  const input = { repository: "acme/widgets", since: "2026-10-19T00:00:00.000Z", until: "2026-10-19T23:59:59.999Z" };
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 90 });
    fetchMock.mockClear();
    expect(await harness.behavior.callRpc("interval", input)).toMatchObject({ repository: "acme/widgets", range: { since: input.since, until: input.until }, ci: { value: 80 }, commitActivity: { commits: 2 }, pullRequestsCreated: { value: 9 } });
    // Only the interval-specific created-PR count needs GitHub.
    expect(fetchMock.mock.calls.map(([url]) => new URL(url)).map((url) => `${url.pathname}${url.searchParams.get("q")?.includes("created:") ? "?created" : ""}`)).toEqual(["/search/issues?created"]);
    fetchMock.mockClear();
    await harness.behavior.callRpc("interval", { ...input, since: "2026-07-01T00:00:00.000Z" });
    expect(fetchMock.mock.calls.some(([url]) => new URL(url).pathname.endsWith("/actions/runs"))).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

test("a forced refresh right after a full collection returns it instead of collecting again", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const force = { selection: { days: 7 }, force: true } as const;
    const first = await harness.behavior.callRpc("metrics", force);
    const requests = fetchMock.mock.calls.length;
    expect(await harness.behavior.callRpc("metrics", force)).toEqual(first);
    expect(fetchMock.mock.calls).toHaveLength(requests);
    vi.setSystemTime(Date.now() + 61_000);
    await harness.behavior.callRpc("metrics", force);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(requests);
  } finally { await harness.lifecycle.dispose(); }
});

test("startup removes cache rows that can never be read again and logs the count", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const path = "/repos/acme/widgets/actions/runs?created=2026-10-01T00%3A00%3A00.000Z..2026-10-20T11%3A47%3A23.412Z&status=completed&per_page=100&page=1";
    const insert = (scope: string, checked: number) => bb.storage.database().prepare("INSERT INTO github_responses (cache_key, data, checked_at, last_used_at) VALUES (?, '{}', ?, ?)").run(JSON.stringify([scope, path]), checked, checked);
    insert("config:ci-metadata-v2", Date.now());
    insert("config:ci-metadata-v3", Date.now() - 2 * 3_600_000);
    insert("other:ci-metadata-v3", Date.now());
    const reloaded = await harness.lifecycle.reload(plugin);
    expect(reloaded.bb.storage.database().prepare("SELECT cache_key FROM github_responses").all().map((row) => (JSON.parse((row as { cache_key: string }).cache_key) as string[])[0])).toEqual(["other:ci-metadata-v3"]);
    // Routine maintenance writes nothing to the log.
    expect(reloaded.harness.inspection.logEntries.filter((entry) => /Purged|Cache cleanup/.test(entry.message))).toEqual([]);
  } finally { await harness.lifecycle.dispose(); }
});

// --- ci-signals: analysis cadence, persisted view, badge payload ---
const resultWrites = (kv: { set: unknown }) => vi.mocked(kv.set as (key: string, value: unknown) => Promise<void>).mock.calls.filter(([key]) => key === "result:acme/widgets").length;
async function signalsPass(harness: ReturnType<typeof signalsHost>["harness"], advance = 61_000) {
  const before = await updatedAt(harness);
  vi.setSystemTime(new Date(Date.now() + advance));
  const service = harness.behavior.runService("ci-signals");
  await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBe(before));
  service.controller.abort(); await service.done;
}

test("the analysis is recomputed every five minutes even while the backfill keeps storing rows", async () => {
  const job = (id: number) => ({ id, name: "Unit tests", status: "completed", conclusion: "success", created_at: "2026-10-19T12:00:00Z", started_at: "2026-10-19T12:01:00Z", completed_at: "2026-10-19T12:05:00Z", labels: ["self-hosted"], runner_name: "runner-1", runner_group_name: null, steps: [] });
  live([], Object.fromEntries(Array.from({ length: 10 }, (_, index) => [[`/repos/acme/widgets/actions/runs/${index + 1}/attempts/1/jobs`, () => ({ jobs: [job((index + 1) * 10)] })], [`/repos/acme/widgets/check-runs/${(index + 1) * 10}/annotations`, () => []]]).flat()));
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, jobBudgetPerHour: 100 } });
  const set = vi.spyOn(bb.storage.kv, "set");
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await signalsPass(harness, 0);
    expect(resultWrites(bb.storage.kv)).toBe(1);
    const database = bb.storage.database();
    const stored = () => (database.prepare("SELECT COUNT(*) AS n FROM ci_jobs").get() as { n: number }).n;
    const afterFirst = stored();
    await signalsPass(harness);
    expect(stored()).toBeGreaterThan(afterFirst);
    // Rows were stored again, but the minute-old analysis is reused and the stored view is untouched.
    expect(resultWrites(bb.storage.kv)).toBe(1);
    await signalsPass(harness, 301_000);
    expect(resultWrites(bb.storage.kv)).toBe(2);
    expect(set).toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});

test("pool-only changes publish the badge numbers but do not rewrite the stored view", async () => {
  live([queuedJob]);
  const { bb, harness } = signalsHost();
  vi.spyOn(bb.storage.kv, "set");
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    expect(resultWrites(bb.storage.kv)).toBe(1);
    live([queuedJob, { ...queuedJob, id: 9002 }]);
    await signalsPass(harness);
    const pools = ((await harness.behavior.callRpc("signals", null)) as SignalsResult).repositories[0].live.pools;
    expect(pools[0].queued).toBe(2);
    expect(resultWrites(bb.storage.kv)).toBe(1);
    const published = harness.inspection.realtimeSignals.filter((signal) => signal.channel === "signals-changed");
    expect(published.length).toBeGreaterThanOrEqual(2);
    for (const signal of published) expect(signal.payload).toEqual({ count: 1, critical: 1, repository: "acme/widgets" });
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 1, critical: 1 });
  } finally { await harness.lifecycle.dispose(); }
});

// --- problems: handled state, badge, hand-off to BB sessions ---
const linkedProject = { id: "proj-1", name: "Widgets", kind: "standard", gitRemoteUrl: "git@github.com:acme/widgets.git", createdAt: 0, updatedAt: 0, sources: [] };
function problemsHost(linked = true) {
  const spawn = vi.fn(async (_args: unknown) => ({ id: "thr_new" })), send = vi.fn(async (_args: unknown) => ({}));
  const host = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: linked },
    sdk: { projects: { list: async () => [linkedProject] }, threads: { spawn, send } as never, plugins: { callRpc: (async () => ({ ok: true })) as never } } });
  return { ...host, spawn, send };
}
type ProblemsResult = { repositories: { projectId: string | null; problems: { id: string; severity: string; title: string; handled: { state: string; threadId?: string } | null }[] }[] };
const problemsOf = async (harness: { behavior: { callRpc(method: string, input?: unknown): Promise<unknown> } }) => (await harness.behavior.callRpc("signals", null) as ProblemsResult).repositories[0];
async function stalledPass(harness: ReturnType<typeof problemsHost>["harness"]) {
  const service = harness.behavior.runService("ci-signals");
  await vi.waitFor(async () => expect((await problemsOf(harness)).problems).toHaveLength(1));
  service.controller.abort(); await service.done;
}
const stallId = "pool_stall:self-hosted";

test("dismissing and restoring a problem moves the badge, publishes the new counts and survives a reload", async () => {
  live([queuedJob]);
  const { bb, harness } = problemsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    expect(await problemsOf(harness)).toMatchObject({ projectId: "proj-1", problems: [{ id: stallId, severity: "critical", title: "Runner pool stalled: self-hosted", handled: null }] });
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 1, critical: 1 });
    await expect(harness.behavior.callRpc("problemAction", { repository: "acme/widgets", id: "flake:nothing", action: "dismiss" })).rejects.toThrow("no longer open");
    await expect(harness.behavior.callRpc("problemAction", { repository: "acme/unknown", id: stallId, action: "dismiss" })).rejects.toThrow("not configured");
    await harness.behavior.callRpc("problemAction", { repository: "acme/widgets", id: stallId, action: "dismiss" });
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "dismissed" });
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 0, critical: 0 });
    expect(harness.inspection.realtimeSignals.filter((signal) => signal.channel === "signals-changed").at(-1)?.payload).toEqual({ count: 0, critical: 0, repository: "acme/widgets" });
    // The handled state is read from storage after a restart.
    const reloaded = (await harness.lifecycle.reload(plugin)).harness;
    expect(await reloaded.behavior.callRpc("navigationBadge", null)).toEqual({ count: 0, critical: 0 });
    await reloaded.behavior.callRpc("problemAction", { repository: "acme/widgets", id: stallId, action: "restore" });
    expect((await problemsOf(reloaded)).problems[0].handled).toBeNull();
    expect(await reloaded.behavior.callRpc("navigationBadge", null)).toEqual({ count: 1, critical: 1 });
    expect(reloaded.inspection.realtimeSignals.filter((signal) => signal.channel === "signals-changed").at(-1)?.payload).toEqual({ count: 1, critical: 1, repository: "acme/widgets" });
  } finally { await harness.lifecycle.dispose(); }
});

test("investigate without a thread spawns a session in the linked project with a seed prompt and marks the problem investigating", async () => {
  live([queuedJob]);
  const { bb, harness, spawn, send } = problemsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    expect(await harness.behavior.callRpc("investigate", { repository: "acme/widgets", id: stallId })).toEqual({ threadId: "thr_new" });
    expect(send).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    const args = spawn.mock.calls[0][0] as { projectId: string; title: string; prompt: string; providerId?: string; model?: string };
    expect(args).toMatchObject({ projectId: "proj-1", title: "Investigate: Runner pool stalled: self-hosted" });
    expect(args.providerId).toBeUndefined(); expect(args.model).toBeUndefined();
    for (const fact of ["Problem: Runner pool stalled: self-hosted (critical)", "What happened:", "Impact:", "- Repository: acme/widgets", "- Pool: self-hosted", "Since: 2026-10-20T11:40:00.000Z",
      "ci_dashboard_metrics tool (view: signals | stall | losses | failures | reruns, or ref=<ref>", "## Refs", "drill down with ci_dashboard_metrics ref=<ref>: pool:self-hosted", "bb plugin rpc call ci-dashboard ci", "## Pool stall", "Queued runs:", "Find the root cause and report back.",
      "You must not re-run workflows, cancel runs or change CI configuration unless the owner asks."]) expect(args.prompt).toContain(fact);
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "investigating", threadId: "thr_new" });
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 0, critical: 0 });
    const agent = await harness.behavior.callRpc("ci", { view: "signals" }) as { repositories: { problems: { id: string; handled: unknown }[] }[] };
    expect(agent.repositories[0].problems).toMatchObject([{ id: stallId, handled: { state: "investigating", threadId: "thr_new" } }]);
  } finally { await harness.lifecycle.dispose(); }
});

test("investigate on a job problem sends the stored job evidence and makes no GitHub request", async () => {
  live([], Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`/repos/acme/widgets/actions/runs/${index + 1}/attempts/1/jobs`, () => ({ jobs: [] })])));
  const { bb, harness, spawn } = problemsHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const synthetic = (jobId: number, completedAt: string, over: object = {}) => ({ repository: "acme/widgets", runId: 500 + jobId, attempt: 1, jobId, workflowName: "CI", jobName: "Build", event: "push", headBranch: "main", headSha: "abc123", pullRequests: [7],
      status: "completed", conclusion: "failure", labels: ["self-hosted"], pool: "self-hosted", runnerName: "runner-a", runnerGroup: "default", createdAt: "2026-10-20T10:50:00Z", startedAt: "2026-10-20T10:51:00Z", completedAt,
      failedSteps: [], annotations: [{ level: "failure" as const, title: "", message: "The runner has received a shutdown signal: synthetic detail" }], logExcerpt: "log line alpha\nlog line beta", carried: false, ...over });
    const store = createJobStore(bb.storage.database());
    store.saveAttempt("acme/widgets", 501, 1, [synthetic(1, "2026-10-20T11:30:00Z")], true);
    store.saveAttempt("acme/widgets", 502, 1, [synthetic(2, "2026-10-20T11:00:00Z")], true);
    const service = harness.behavior.runService("ci-signals");
    await vi.waitFor(async () => expect((await problemsOf(harness)).problems.map((problem) => problem.id)).toContain("runner_loss:1"));
    service.controller.abort(); await service.done;
    await harness.behavior.setSettings({ investigateNotes: "Rerun limit: once per commit.\nIncident log: https://example.invalid/incidents" });
    const requests = fetchMock.mock.calls.length;
    await harness.behavior.callRpc("investigate", { repository: "acme/widgets", id: "runner_loss:1" });
    expect(fetchMock.mock.calls.length).toBe(requests);
    const { prompt } = spawn.mock.calls[0][0] as { prompt: string };
    for (const fact of ["Problem id: runner_loss:1", "Job URL: https://github.com/acme/widgets/actions/runs/501/job/1", "synthetic detail", "| log line alpha", "| log line beta", "Classification: runner_loss",
      'Runner losses on runner runner-a: 2', "Live pool poll", "gh run view <runId> --repo acme/widgets --log-failed",
      "Code looks broken: no", "- runner_loss: let the next run supersede it", "/day)", "- production: ref main", "## Team notes\nRerun limit: once per commit.\nIncident log: https://example.invalid/incidents"]) expect(prompt).toContain(fact);
    expect(prompt.indexOf("## Verdict")).toBeLessThan(prompt.indexOf("## Problem"));
    expect(prompt.length).toBeLessThanOrEqual(12_000);
  } finally { await harness.lifecycle.dispose(); }
});

test("investigate with a thread sends the seed prompt to it, queueing when it is busy", async () => {
  live([queuedJob]);
  const { bb, harness, spawn, send } = problemsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    expect(await harness.behavior.callRpc("investigate", { repository: "acme/widgets", id: stallId, threadId: "thr_existing" })).toEqual({ threadId: "thr_existing" });
    expect(spawn).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({ threadId: "thr_existing", originPluginId: "ci-dashboard", mode: "queue-if-active", input: [{ type: "text", text: expect.stringContaining("Problem: Runner pool stalled: self-hosted"), mentions: [] }] });
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "investigating", threadId: "thr_existing" });
    // A failed send leaves the problem unhandled.
    await harness.behavior.callRpc("problemAction", { repository: "acme/widgets", id: stallId, action: "restore" });
    send.mockRejectedValueOnce(new Error("thread is gone"));
    await expect(harness.behavior.callRpc("investigate", { repository: "acme/widgets", id: stallId, threadId: "thr_gone" })).rejects.toThrow("thread is gone");
    expect((await problemsOf(harness)).problems[0].handled).toBeNull();
  } finally { await harness.lifecycle.dispose(); }
});

test("a repository without a linked BB project cannot start a new session but can use an existing one", async () => {
  live([queuedJob]);
  const { bb, harness, spawn, send } = problemsHost(false);
  try {
    await plugin(bb);
    await stalledPass(harness);
    expect((await problemsOf(harness)).projectId).toBeNull();
    await expect(harness.behavior.callRpc("investigate", { repository: "acme/widgets", id: stallId })).rejects.toThrow("No BB project is linked to acme/widgets");
    expect(spawn).not.toHaveBeenCalled();
    expect((await problemsOf(harness)).problems[0].handled).toBeNull();
    await harness.behavior.callRpc("investigate", { repository: "acme/widgets", id: stallId, threadId: "thr_existing" });
    expect(send).toHaveBeenCalledTimes(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("handled entries are pruned once their problem closes, and the stored map is capped at 200", async () => {
  live([queuedJob]);
  const { bb, harness } = problemsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    const stored = Object.fromEntries(Array.from({ length: 205 }, (_, index) => [`old:${index}`, { state: "dismissed", at: new Date(Date.UTC(2026, 9, 1, 0, index)).toISOString() }]));
    await bb.storage.kv.set("handled:acme/widgets", stored);
    const reloaded = await harness.lifecycle.reload(plugin);
    await reloaded.harness.behavior.callRpc("problemAction", { repository: "acme/widgets", id: stallId, action: "dismiss" });
    const kept = (await reloaded.bb.storage.kv.get<Record<string, unknown>>("handled:acme/widgets"))!;
    expect(Object.keys(kept)).toHaveLength(200);
    expect(kept[stallId]).toBeDefined(); expect(kept["old:0"]).toBeUndefined();
    // The pool recovers: the next pass closes the incident and drops every entry whose problem is no longer open.
    live([]);
    const before = await updatedAt(reloaded.harness);
    vi.setSystemTime(new Date(Date.now() + 61_000));
    const service = reloaded.harness.behavior.runService("ci-signals");
    await vi.waitFor(async () => expect(await updatedAt(reloaded.harness)).not.toBe(before));
    service.controller.abort(); await service.done;
    expect((await problemsOf(reloaded.harness)).problems).toEqual([]);
    expect(await reloaded.bb.storage.kv.get("handled:acme/widgets")).toEqual({});
  } finally { await harness.lifecycle.dispose(); }
});

// --- agent claims: ci_dashboard_manage, automatic releases, observer echo ---
// Observers receive only their own project's repository: threads live in proj_widgets (acme/widgets) unless a test moves them.
function projectsOf(projectOf: Record<string, string> = {}, remotes: Record<string, string | null> = {}) {
  const remote: Record<string, string | null> = { proj_widgets: "https://github.com/acme/widgets.git", ...remotes };
  const projects = { get: vi.fn(async ({ projectId }: { projectId: string }) => ({ id: projectId, gitRemoteUrl: remote[projectId] ?? null })) };
  return { projects, remote, projectOf: (threadId: string) => projectOf[threadId] ?? "proj_widgets" };
}
function claimsHost(settings: object = {}, { projects, projectOf } = projectsOf()) {
  const send = vi.fn(async (_args: unknown) => ({}));
  const get = vi.fn(async ({ threadId }: { threadId: string }): Promise<{ id: string; projectId: string; archivedAt: number | null }> => {
    if (threadId === "thr_missing") throw new Error("404 thread not found");
    return { id: threadId, projectId: projectOf(threadId), archivedAt: threadId === "thr_archived" ? 1 : null };
  });
  const host = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, observerThreads: "thr_observer", ...settings },
    sdk: { threads: { send, get } as never, projects: projects as never, plugins: { callRpc: (async () => ({ ok: true })) as never } } });
  return { ...host, send, get };
}
const STALL_TITLE = "Runner pool stalled: self-hosted";
const claimTool = async (harness: { behavior: { callAgentTool(name: string, input: unknown, context?: { threadId: string }): Promise<unknown> } }, input: object, threadId = "thr_manager") =>
  JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_manage", { id: stallId, ...input }, { threadId }) as string) as { repository: string; id: string; previous: Record<string, unknown> | null; handled: Record<string, unknown> | null };
const observerLines = (send: { mock: { calls: unknown[][] } }) => sentTo(send, "thr_observer");

test("ci_dashboard_manage problem actions: take (default and delegated thread), fix_pending, release and dismiss change the status and are not echoed to observers", async () => {
  live([queuedJob]);
  const { bb, harness, send } = claimsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    // The observer line for the stall names the problem id the agent can claim.
    const lines = observerLines(send);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(new RegExp(`^Pool self-hosted stalled · 1 queued, no job start for \\d+ min · problem \`${stallId}\` · inspect \`pool:self-hosted\`$`));
    expect(lines[1].length).toBeLessThanOrEqual(400);
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 1, critical: 1 });
    // take defaults to the calling thread ...
    expect(await claimTool(harness, { action: "take" })).toEqual({ repository: "acme/widgets", id: stallId, previous: null, handled: { state: "investigating", threadId: "thr_manager", by: "agent", at: expect.any(String) } });
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 0, critical: 0 });
    // ... or the worker the caller delegates to.
    expect((await claimTool(harness, { action: "take", threadId: "thr_worker" })).handled).toMatchObject({ state: "investigating", threadId: "thr_worker", by: "agent" });
    // fix_pending needs a ref and keeps the worker thread when none is passed.
    await expect(claimTool(harness, { action: "fix_pending" })).rejects.toThrow("needs ref");
    await expect(claimTool(harness, { action: "fix_pending", ref: "x".repeat(81) })).rejects.toThrow();
    expect((await claimTool(harness, { action: "fix_pending", ref: "#12" })).handled).toMatchObject({ state: "fix_pending", ref: "#12", threadId: "thr_worker", by: "agent" });
    expect((await claimTool(harness, { action: "fix_pending", ref: "FIX-1", threadId: "thr_other" })).handled).toMatchObject({ ref: "FIX-1", threadId: "thr_other" });
    // The agent read path carries the new state and ref.
    const agent = await harness.behavior.callRpc("ci", { view: "signals" }) as { repositories: { problems: { id: string; handled: unknown }[] }[] };
    expect(agent.repositories[0].problems).toMatchObject([{ id: stallId, handled: { state: "fix_pending", ref: "FIX-1" } }]);
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "fix_pending", ref: "FIX-1" });
    expect((await claimTool(harness, { action: "release" })).handled).toBeNull();
    expect((await problemsOf(harness)).problems[0].handled).toBeNull();
    expect((await claimTool(harness, { action: "dismiss" })).handled).toMatchObject({ state: "dismissed", by: "agent" });
    // Refusals: archived or unknown threads, a bad id, an unknown or closed problem, an unknown repository.
    await expect(claimTool(harness, { action: "take", threadId: "thr_archived" })).rejects.toThrow("archived");
    await expect(claimTool(harness, { action: "take", threadId: "thr_missing" })).rejects.toThrow("does not exist");
    await expect(claimTool(harness, { action: "take", threadId: "not-a-thread" })).rejects.toThrow("not a BB thread id");
    await expect(claimTool(harness, { action: "take", id: "flake:nothing" })).rejects.toThrow("flake:nothing is not open");
    await expect(claimTool(harness, { action: "release", id: "flake:nothing" })).rejects.toThrow("is not open");
    await expect(claimTool(harness, { action: "take", repository: "acme/unknown" })).rejects.toThrow("not configured");
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "dismissed" });
    // Nothing the agent did reached the observer.
    expect(observerLines(send)).toHaveLength(2);
  } finally { await harness.lifecycle.dispose(); }
});

test("ci_dashboard_manage problem actions need a repository only when several are configured", async () => {
  live([queuedJob]);
  const { bb, harness } = claimsHost({ repository: "acme/widgets, acme/gadgets" });
  try {
    await plugin(bb);
    await expect(claimTool(harness, { action: "take" })).rejects.toThrow("Several repositories are configured; pass repository");
  } finally { await harness.lifecycle.dispose(); }
});

test("ci_dashboard_metrics ref=...: drills down from the local store, ignores view, and rejects unknown refs and ambiguous repositories", async () => {
  live([queuedJob]);
  const { bb, harness } = claimsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    const ref = async (value: string, extra: object = {}) => JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: value, ...extra }) as string);
    const problem = await ref(stallId, { view: "failures" });
    expect(problem).toMatchObject({ ref: stallId, kind: "problem", next: [`ci_dashboard_manage action=take id=${stallId}`], related: expect.arrayContaining(["pool:self-hosted"]) });
    expect(JSON.stringify(problem).length).toBeLessThanOrEqual(4096);
    expect(await ref("pool:self-hosted")).toMatchObject({ kind: "pool", facts: { queued: 1, openStall: true } });
    expect(await harness.behavior.callRpc("ci", { ref: "pool:self-hosted" })).toMatchObject({ kind: "pool" });
    await expect(ref("job:1")).rejects.toThrow("Job 1 is not known");
    await expect(ref("whatever")).rejects.toThrow(/Accepted forms: job:<jobId>/);
    // The index view hands out the same refs the drill-down accepts.
    expect((JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { view: "problems" }) as string).repositories[0].problems[0])).toMatchObject({ id: stallId, refs: ["pool:self-hosted"] });
  } finally { await harness.lifecycle.dispose(); }
  const several = claimsHost({ repository: "acme/widgets, acme/gadgets" });
  try {
    await plugin(several.bb);
    await expect(several.harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: "pool:self-hosted" })).rejects.toThrow("Several repositories are configured; pass repository");
  } finally { await several.harness.lifecycle.dispose(); }
});

test("ci_dashboard_manage is the only write tool: problem actions need an id, and the old tool names are gone", async () => {
  live([queuedJob]);
  const { bb, harness } = claimsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    await expect(harness.behavior.callAgentTool("ci_dashboard_manage", { action: "take" }, { threadId: "thr_manager" })).rejects.toThrow("action=take needs id");
    await expect(harness.behavior.callAgentTool("ci_dashboard_manage", { action: "bogus" }, { threadId: "thr_manager" })).rejects.toThrow();
    expect(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "list" }, { threadId: "thr_manager" }) as string)).toMatchObject({ observerThreads: ["thr_observer"] });
    for (const old of ["ci_dashboard_problem", "ci_dashboard_observe"]) await expect(harness.behavior.callAgentTool(old, { action: "list" })).rejects.toThrow();
  } finally { await harness.lifecycle.dispose(); }
});

test("an archived or deleted investigating thread releases its claim with exactly one echo; fix_pending claims and other threads are untouched", async () => {
  live([queuedJob]);
  const { bb, harness, send } = claimsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    const echoes = () => observerLines(send).filter((line) => line.includes("Claim dropped"));
    await claimTool(harness, { action: "take", threadId: "thr_worker" });
    expect((await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_unrelated" }) })).errors).toEqual([]);
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "investigating" });
    expect(echoes()).toEqual([]);
    expect((await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_worker" }) })).errors).toEqual([]);
    expect((await problemsOf(harness)).problems[0].handled).toBeNull();
    expect(echoes()).toEqual([`Claim dropped · ${STALL_TITLE} · problem \`${stallId}\` · thread archived`]);
    // Archiving it again changes nothing and repeats nothing.
    await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_worker" }) });
    expect(echoes()).toHaveLength(1);
    // A fix_pending claim outlives the worker thread that opened the PR.
    await claimTool(harness, { action: "fix_pending", ref: "#12", threadId: "thr_worker" });
    await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_worker" }) });
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "fix_pending", ref: "#12" });
    // A deleted thread releases too; the badge counts the problem again.
    await claimTool(harness, { action: "take", threadId: "thr_gone" });
    await harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: "thr_gone" }) });
    expect(echoes()).toEqual([expect.stringContaining("thread archived"), `Claim dropped · ${STALL_TITLE} · problem \`${stallId}\` · thread deleted`]);
    expect(await harness.behavior.callRpc("navigationBadge", null)).toEqual({ count: 1, critical: 1 });
  } finally { await harness.lifecycle.dispose(); }
});

test("Claim dropped goes only to observers of the problem's repository: after a restart before any pass, after a remote change, and never on a failed lookup", async () => {
  live([queuedJob]);
  const scope = projectsOf({ thr_one: "proj_one", thr_two: "proj_two" }, { proj_one: "https://github.com/acme/widgets.git", proj_two: "https://github.com/acme/gadgets.git" });
  let { bb, harness, send } = claimsHost({ observerThreads: "thr_one, thr_two" }, scope);
  try {
    await plugin(bb);
    await stalledPass(harness);
    const echoes = (threadId: string) => sentTo(send, threadId).filter((line) => line.includes("Claim dropped"));
    const drop = async () => {
      await claimTool(harness, { action: "take", threadId: "thr_worker" });
      await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_worker" }) });
    };
    // A restart, then a release before the first pass of the new process.
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    await drop();
    expect(echoes("thr_one")).toHaveLength(1);
    expect(echoes("thr_two")).toEqual([]);
    // thr_one's project now points at acme/gadgets: acme/widgets lines stop at once.
    scope.remote.proj_one = "https://github.com/acme/gadgets.git";
    await drop();
    expect(echoes("thr_one")).toHaveLength(1);
    // Back on acme/widgets, but the project lookup fails: nothing is sent (fail closed, owner decision; no last known repository).
    scope.remote.proj_one = "https://github.com/acme/widgets.git";
    scope.projects.get.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    await drop();
    expect(echoes("thr_one")).toHaveLength(1);
    // The lookup works again: delivery resumes.
    await drop();
    expect(echoes("thr_one")).toHaveLength(2);
    expect(echoes("thr_two")).toEqual([]);
  } finally { await harness.lifecycle.dispose(); }
});

test("a claim older than claimTimeoutHours is released with one echo; 0 means never", async () => {
  live([queuedJob]);
  const { bb, harness, send } = claimsHost();
  const echoes = () => observerLines(send).filter((line) => line.includes("Claim dropped"));
  try {
    await plugin(bb);
    await stalledPass(harness);
    await claimTool(harness, { action: "take", threadId: "thr_worker" });
    await signalsPass(harness, 23 * 3_600_000);
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "investigating" });
    expect(echoes()).toEqual([]);
    await signalsPass(harness, 2 * 3_600_000);
    expect((await problemsOf(harness)).problems[0].handled).toBeNull();
    expect(echoes()).toEqual([`Claim dropped · ${STALL_TITLE} · problem \`${stallId}\` · no resolution within 24 h`]);
    await signalsPass(harness);
    expect(echoes()).toHaveLength(1);
    // fix_pending expires the same way, counted from its own time.
    await claimTool(harness, { action: "fix_pending", ref: "#12" });
    await signalsPass(harness, 25 * 3_600_000);
    expect((await problemsOf(harness)).problems[0].handled).toBeNull();
    expect(echoes()).toHaveLength(2);
    // 0 = never.
    await harness.behavior.setSettings({ claimTimeoutHours: 0 });
    await claimTool(harness, { action: "take", threadId: "thr_worker" });
    await signalsPass(harness, 100 * 3_600_000);
    expect((await problemsOf(harness)).problems[0].handled).toMatchObject({ state: "investigating" });
    expect(echoes()).toHaveLength(2);
    await expect(harness.behavior.setSettings({ claimTimeoutHours: -1 })).rejects.toThrow();
  } finally { await harness.lifecycle.dispose(); }
});

test("a problem that resolves closes its claim silently", async () => {
  live([queuedJob]);
  const { bb, harness, send } = claimsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    await claimTool(harness, { action: "fix_pending", ref: "FIX-1" });
    const before = observerLines(send).length;
    live([]);
    await signalsPass(harness);
    expect((await problemsOf(harness)).problems).toEqual([]);
    expect(await bb.storage.kv.get("handled:acme/widgets")).toEqual({});
    expect(observerLines(send)).toHaveLength(before);
  } finally { await harness.lifecycle.dispose(); }
});

// --- retention ---
const storedHistory = (bb: { storage: { database(): ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]> } }) => {
  const row = bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Uint8Array };
  return JSON.parse(gunzipSync(row.data).toString("utf8")) as { coverage: { since: string }; records: { runs: { id: number; created_at: string }[] } };
};
async function deepHistory(deepAgoDays: number | null) {
  // A long refresh interval keeps the second request on the cached path while time moves past the cleanup throttle.
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false, refreshSeconds: 3600 } });
  if (deepAgoDays !== null) await bb.storage.kv.set("deep-range-at", Date.now() - deepAgoDays * 86_400_000);
  await plugin(bb);
  await harness.behavior.callRpc("metrics", { days: 90 });
  const db = bb.storage.database(), row = db.prepare("SELECT data FROM repository_history").get() as { data: Uint8Array };
  const history = JSON.parse(gunzipSync(row.data).toString("utf8"));
  history.coverage.since = "2026-01-05T00:00:00.000Z";
  history.records.runs.push({ ...history.records.runs[0], id: 999_999, created_at: "2026-02-01T00:00:00Z" });
  db.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(history)));
  // The throttled cleanup (5 min) must be due again for the trim to run.
  vi.setSystemTime(Date.now() + 301_000);
  await harness.behavior.callRpc("metrics", { days: 7 });
  return { bb, harness };
}
test("history deeper than 90 days is trimmed back once no deep range was requested for a week", async () => {
  const { bb, harness } = await deepHistory(8);
  try {
    expect(storedHistory(bb).coverage.since).toBe("2026-07-22T00:00:00.000Z");
    expect(storedHistory(bb).records.runs.some((run) => run.id === 999_999)).toBe(false);
  } finally { await harness.lifecycle.dispose(); }
});
test("deep history is kept while a deep range was requested within the week, and a fresh install gets a full grace period", async () => {
  for (const ago of [2, null]) {
    const { bb, harness } = await deepHistory(ago);
    try {
      expect(storedHistory(bb).coverage.since).toBe("2026-01-05T00:00:00.000Z");
      expect(storedHistory(bb).records.runs.some((run) => run.id === 999_999)).toBe(true);
    } finally { await harness.lifecycle.dispose(); }
  }
});
test("requesting a range older than 90 days renews the deep-history clock, a 90-day preset does not", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const stored = async () => bb.storage.kv.get<number>("deep-range-at");
    await vi.waitFor(async () => expect(await stored()).toBeDefined());
    const first = (await stored())!;
    vi.setSystemTime(new Date(first + 2 * 3_600_000));
    await harness.behavior.callRpc("metrics", { days: 90 });
    expect(await stored()).toBe(first);
    await harness.behavior.callRpc("metrics", { start: "2026-01-10", end: "2026-01-20" });
    expect(await stored()).toBe(first + 2 * 3_600_000);
  } finally { await harness.lifecycle.dispose(); }
});
test("hourly retention deletes jobs and kv state of repositories that are no longer configured, caps job data and logs disk use", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database();
    for (const repo of ["acme/widgets", "gone/repo"]) {
      db.prepare("INSERT INTO ci_jobs VALUES (?, 1, 1, 1, '2026-10-19T10:00:00Z', NULL, 'success', 'x', '{}')").run(repo);
      db.prepare("INSERT INTO ci_attempts (repository, run_id, attempt, completed, fetched_at, created_at) VALUES (?, 1, 1, 1, 0, '2026-10-19T10:00:00Z')").run(repo);
      await bb.storage.kv.set(`result:${repo}`, {}); await bb.storage.kv.set(`incidents:${repo}`, { open: [], recent: [] });
    }
    const service = harness.behavior.runService("snapshot-refresh");
    await vi.waitFor(async () => expect(await bb.storage.kv.list("incidents:")).toEqual(["incidents:acme/widgets"]));
    service.controller.abort(); await service.done;
    expect(await bb.storage.kv.list("result:")).toEqual(["result:acme/widgets"]);
    expect(db.prepare("SELECT repository FROM ci_jobs").all()).toEqual([{ repository: "acme/widgets" }]);
    expect(db.prepare("SELECT repository FROM ci_attempts").all()).toEqual([{ repository: "acme/widgets" }]);
    expect(harness.inspection.logEntries).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/^Storage: total [\d.]+ MB \(jobs [\d.]+, history [\d.]+, http cache [\d.]+, snapshots [\d.]+, free pages [\d.]+\)$/) })]));
  } finally { await harness.lifecycle.dispose(); }
});

test("metrics progress reports CI listing progress while ci is pending and drops it once ci settles", async () => {
  const { runs, from } = historyHost();
  const events: Metrics[] = [];
  const fixture = segmentFixture();
  const final = await loadMetrics("acme/widgets", "token", new AbortController().signal, resolveRange(null), undefined, undefined, {
    partitionCi: true, historyRange: { since: from, until: new Date(Date.now() - 60_000).toISOString(), label: "repository history", bucketMs: DAY }, onProgress: (metrics) => events.push(structuredClone(metrics)),
    segments: { store: fixture.store },
  });
  await fixture.harness.lifecycle.dispose();
  const loading = events.filter((metrics) => metrics.loading);
  expect(loading.length).toBeGreaterThan(2);
  expect(loading.every((metrics) => metrics.pending?.includes("ci"))).toBe(true);
  const last = loading[loading.length - 1].loading!;
  expect(last).toEqual({ runs: expect.any(Number), done: last.total, total: last.total });
  expect(last.runs).toBeLessThanOrEqual(runs.length);
  expect(loading[0].loading).toMatchObject({ runs: 0, done: 0 });
  expect(events.filter((metrics) => !metrics.pending?.includes("ci")).every((metrics) => !("loading" in metrics))).toBe(true);
  expect("loading" in final).toBe(false);
});

test("the server publishes at most one listing-progress event per 2 s and keeps pending changes", async () => {
  historyHost("2026-10-10T00:00:00.000Z");
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    const published = harness.inspection.realtimeSignals.filter((signal) => signal.channel === "metrics-progress").map((signal) => (signal.payload as { metrics: Metrics }).metrics);
    const ticks = published.filter((metrics) => metrics.loading && metrics.pending?.includes("ci"));
    // The fake clock is frozen, so every tick after the first with the same pending set must be dropped.
    const keys = new Set(ticks.map((metrics) => metrics.pending!.join()));
    expect(ticks.length).toBeGreaterThanOrEqual(1);
    expect(ticks.length).toBe(keys.size);
    expect(published.some((metrics) => !metrics.pending?.includes("ci") && !metrics.loading)).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

// --- observer threads: classified CI events pushed to subscribed BB threads ---
const prOf = (id: number) => id - 894;
const runMeta = (id: number) => ({ id, name: "CI", event: "merge_group", head_branch: `gh-readonly-queue/main/pr-${prOf(id)}-abc`, head_sha: `sha${id}`, run_attempt: 1, pull_requests: [], status: "in_progress", conclusion: null, created_at: "2026-10-20T11:50:00Z" });
const liveRow = (id: number) => ({ id: id * 10 + 1, name: "Unit tests", status: "in_progress", conclusion: null, created_at: "2026-10-20T11:50:00Z", started_at: "2026-10-20T11:51:00Z", completed_at: null, labels: ["self-hosted"], runner_name: "runner-1", runner_group_name: null, steps: [] });
const doneRow = (id: number, name: string, conclusion: string, over: object = {}) => ({ id, name, status: "completed", conclusion, created_at: "2026-10-20T11:50:00Z", started_at: "2026-10-20T11:51:00Z", completed_at: "2026-10-20T12:00:40Z", labels: ["self-hosted"], runner_name: "runner-1", runner_group_name: null,
  steps: conclusion === "failure" && !("noSteps" in over) ? [{ name: "Run tests", conclusion: "failure" }] : [], ...over });
// 901: real failure, 902: runner lost, 903: green. All three leave the live poll after the first pass.
const finishedJobs: Record<number, object[]> = { 901: [doneRow(9011, "Unit tests", "failure")], 902: [doneRow(9021, "Integration", "failure", { noSteps: true, runner_name: "runner-lost-1" })], 903: [doneRow(9031, "Unit tests", "success")] };
const finishedNotes: Record<number, object[]> = { 9011: [{ annotation_level: "failure", title: null, message: "Process completed with exit code 1.\nenv:\n  API_TOKEN: hunter2-secret" }], 9021: [{ annotation_level: "failure", title: null, message: "The runner has received a shutdown signal to terminate." }] };
function ciScenario() {
  // `removals`: PR number -> createdAt of its RemovedFromMergeQueueEvent (null: none); `lookupFails` answers the timeline query with a GraphQL error. `lookups` lists the PRs asked about.
  const state = { running: [901, 902, 903], deployments: [] as object[], deploymentStatus: [] as object[], reports: [] as { name: string; data: string }[],
    removals: { 7: "2026-10-20T12:00:30Z", 8: "2026-10-20T12:00:30Z" } as Record<number, string | null>, reasons: {} as Record<number, string>, states: {} as Record<number, string>, lookupFails: false, lookups: [] as number[] };
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(input), path = url.pathname.replace(/^\/repos\/acme\/(?:widgets|gadgets)/, ""), status = url.searchParams.get("status");
    let found: RegExpMatchArray | null;
    if (url.pathname === "/graphql" && String(options?.body).includes("REMOVED_FROM_MERGE_QUEUE_EVENT")) {
      const number = JSON.parse(String(options!.body)).variables.number as number;
      state.lookups.push(number);
      if (state.lookupFails) return Response.json({ errors: [{ message: "boom" }] });
      const createdAt = state.removals[number];
      return Response.json({ data: { repository: { pullRequest: { state: state.states[number] ?? "OPEN", timelineItems: { nodes: createdAt ? [{ createdAt, reason: state.reasons[number] ?? "FAILED_CHECKS" }] : [] } } } } });
    }
    if (path === "/actions/runs" && (status === "queued" || status === "in_progress")) return Response.json({ workflow_runs: status === "in_progress" ? state.running.map(runMeta) : [] });
    if ((found = path.match(/^\/actions\/runs\/(\d+)\/jobs$/))) return Response.json({ jobs: [liveRow(Number(found[1]))] });
    if ((found = path.match(/^\/actions\/runs\/(\d+)\/attempts\/1\/jobs$/))) return Response.json({ jobs: finishedJobs[Number(found[1])] ?? [] });
    if ((found = path.match(/^\/actions\/runs\/(\d+)$/))) return Response.json({ ...runMeta(Number(found[1])), status: "completed", conclusion: found[1] === "903" ? "success" : "failure" });
    if ((found = path.match(/^\/check-runs\/(\d+)\/annotations$/))) return Response.json(finishedNotes[Number(found[1])] ?? []);
    if (path === "/actions/runs/901/artifacts") return Response.json({ artifacts: state.reports.map((report, index) => ({ id: 70 + index, name: report.name, size_in_bytes: 300, created_at: "2026-10-20T12:00:50Z" })) });
    if ((found = url.pathname.match(/^\/repos\/acme\/widgets\/actions\/artifacts\/(\d+)\/zip$/))) return new Response(new Uint8Array(zip([{ name: "report.xml", data: state.reports[Number(found[1]) - 70]!.data }])));
    if (state.deployments.length && path === "/deployments") return Response.json(state.deployments);
    if (state.deployments.length && path.match(/^\/deployments\/\d+\/statuses$/)) return Response.json(state.deploymentStatus);
    return normal(input, options);
  });
  return state;
}
function observerHost(settings: object = {}, threadsOverride: object = {}, scope = projectsOf(), callRpc: (...args: any[]) => Promise<any> = async () => ({ ok: true })) {
  const send = vi.fn(async (_args: unknown) => ({}));
  const get = vi.fn(async ({ threadId }: { threadId: string }): Promise<{ id: string; projectId: string; archivedAt: number | null }> => ({ id: threadId, projectId: scope.projectOf(threadId), archivedAt: null }));
  const host = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, observerThreads: "thr_observer", ...settings },
    sdk: { threads: { send, get, ...threadsOverride } as never, projects: scope.projects as never, plugins: { callRpc: callRpc as never } } });
  return { ...host, send, get, projects: scope.projects, remote: scope.remote };
}
const sentTo = (send: { mock: { calls: unknown[][] } }, threadId?: string) => send.mock.calls.map(([args]) => args as { threadId: string; mode: string; originPluginId: string; input: { text: string }[] }).filter((call) => !threadId || call.threadId === threadId).map((call) => {
  const head = "[bb message from plugin:ci-dashboard]\n\n";
  if (!call.input[0].text.startsWith(head)) throw new Error("missing plugin message header");
  return call.input[0].text.slice(head.length);
});
const RUNS = "https://github.com/acme/widgets/actions/runs";

test("observer: a merge queue removal and a runner loss reach the thread one loop after the runs finish; green runs and repeats send nothing", async () => {
  const scenario = ciScenario();
  let { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    // Poll N: the three runs are in progress. The thread subscribes and gets its confirmation, no history.
    await signalsPass(harness, 0);
    expect(sentTo(send)).toEqual([expect.stringMatching(/^Subscribed to CI events for acme\/widgets: merge queue removals, runner losses, default-branch red, pool stalls, mass cancels, deployments; quiet window 30 min$/)]);
    expect(send.mock.calls[0][0]).toMatchObject({ threadId: "thr_observer", mode: "queue-if-active", originPluginId: "ci-dashboard", input: [{ type: "text", mentions: [] }] });
    // Poll N+1: they are gone from the live list; the very same loop fetches them, stores their jobs and announces the failures.
    scenario.running = [];
    fetchMock.mockClear();
    await signalsPass(harness);
    const paths = fetchMock.mock.calls.map(([url]) => new URL(url).pathname.replace("/repos/acme/widgets", ""));
    for (const id of [901, 902, 903]) expect(paths.filter((path) => path === `/actions/runs/${id}`)).toHaveLength(1);
    expect(paths).toContain("/actions/runs/901/attempts/1/jobs");
    expect(paths).toContain("/actions/runs/902/attempts/1/jobs");
    expect(paths).not.toContain("/actions/runs/903/attempts/1/jobs");
    const lines = sentTo(send).slice(1);
    expect(lines.sort()).toEqual([
      `PR #7 removed from merge queue · Unit tests: real · inspect \`queue:901:1\` · [run 901](${RUNS}/901)`,
      `PR #8 removed from merge queue · Integration: runner_loss (1 on this head) · inspect \`queue:902:1\` · [run 902](${RUNS}/902)`,
    ].sort());
    // The removals were confirmed against each PR's merge queue timeline, once per PR; the queue runner loss rides inside PR #8's line.
    expect([...new Set(scenario.lookups)].sort()).toEqual([7, 8]);
    const asked = scenario.lookups.length;
    for (const line of sentTo(send)) { expect(line).not.toContain("hunter2"); expect(line).not.toContain("env:"); expect(line).not.toContain("API_TOKEN"); expect(line.length).toBeLessThanOrEqual(400); }
    const count = sentTo(send).length;
    // Nothing repeats on the next loops ...
    await signalsPass(harness);
    await signalsPass(harness, 301_000);
    expect(sentTo(send)).toHaveLength(count);
    // Sent keys are not looked up again.
    expect(scenario.lookups).toHaveLength(asked);
    // ... nor after a restart (sent keys are persisted; the analysis is rebuilt from the stored jobs) ...
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    await signalsPass(harness, 301_000);
    expect(sentTo(send)).toHaveLength(count);
    // ... and a thread that subscribes now gets its confirmation but none of the earlier events.
    const call = async (input: object, threadId = "thr_caller") => JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_manage", input, { threadId }) as string);
    expect(await call({ action: "subscribe", threadId: "thr_late" })).toMatchObject({ observerThreads: ["thr_observer", "thr_late"] });
    await signalsPass(harness, 301_000);
    expect(sentTo(send, "thr_late")).toEqual([expect.stringContaining("Subscribed to CI events")]);
    expect(sentTo(send, "thr_observer")).toHaveLength(count);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: two observers in two projects each get only their own repository's events; a project without a remote gets none", async () => {
  const scenario = ciScenario();
  const scope = projectsOf({ thr_one: "proj_widgets", thr_two: "proj_gadgets", thr_none: "proj_none" }, { proj_gadgets: "git@github.com:ACME/gadgets.git", proj_none: null });
  const { bb, harness, send } = observerHost({ repository: "acme/widgets, acme/gadgets", observerThreads: "thr_one, thr_two, thr_none" }, {}, scope);
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    expect(sentTo(send, "thr_one")).toEqual([expect.stringMatching(/^Subscribed to CI events for acme\/widgets: /)]);
    expect(sentTo(send, "thr_two")).toEqual([expect.stringMatching(/^Subscribed to CI events for acme\/gadgets: /)]);
    expect(sentTo(send, "thr_none")).toEqual([expect.stringMatching(/^Subscribed to CI events for no repositories: /)]);
    scenario.running = [];
    await signalsPass(harness);
    const one = sentTo(send, "thr_one").slice(1), two = sentTo(send, "thr_two").slice(1);
    expect(one).toHaveLength(2);
    expect(two).toHaveLength(2);
    for (const line of one) expect(line).toContain("https://github.com/acme/widgets/actions/runs/");
    for (const line of two) expect(line).toContain("https://github.com/acme/gadgets/actions/runs/");
    expect(sentTo(send, "thr_none")).toHaveLength(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: subscribing before any pass confirms only the thread's own repository at once", async () => {
  const scope = projectsOf({ thr_two: "proj_gadgets" }, { proj_gadgets: "https://github.com/acme/gadgets" });
  const { bb, harness, send } = observerHost({ repository: "acme/widgets, acme/gadgets", observerThreads: "" }, {}, scope);
  try {
    await plugin(bb);
    await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "subscribe" }, { threadId: "thr_two" });
    expect(sentTo(send, "thr_two")).toEqual([expect.stringMatching(/^Subscribed to CI events for acme\/gadgets: /)]);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: threads whose lookup returns 404 are dropped and get no message, also two at once after a restart", async () => {
  let { bb, harness, send, get } = observerHost({ observerThreads: "thr_observer, thr_gone, thr_gone2, thr_gone3" });
  const gone = new Set(["thr_gone"]);
  get.mockImplementation(async ({ threadId }: { threadId: string }) => {
    if (gone.has(threadId)) throw new Error("404 thread not found");
    return { id: threadId, projectId: "proj_widgets", archivedAt: null };
  });
  const listed = async () => JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "list" }, { threadId: "thr_observer" }) as string).observerThreads;
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    expect(sentTo(send, "thr_gone")).toEqual([]);
    expect(sentTo(send, "thr_observer")).toEqual([expect.stringContaining("Subscribed to CI events for acme/widgets")]);
    expect(await listed()).toEqual(["thr_observer", "thr_gone2", "thr_gone3"]);
    // After a restart nothing is cached: two subscribed threads found gone in the same pass are both dropped.
    gone.add("thr_gone2").add("thr_gone3");
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    await signalsPass(harness);
    expect(await listed()).toEqual(["thr_observer"]);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: with removals switched off nothing is sent for a confirmed removal, its runner loss included", async () => {
  const scenario = ciScenario();
  const { bb, harness, send } = observerHost({ observeQueueRemoval: false, runnerLossLimit: 3 });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send).slice(1)).toEqual([]);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: a removal GitHub does not confirm is held, then given up with no standalone runner loss line", async () => {
  const scenario = ciScenario();
  scenario.removals[8] = null; // PR #8 never left the queue
  const { bb, harness, send } = observerHost({ runnerLossLimit: 3 });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    // PR #7 is confirmed at once; PR #8 and its loss are held, nothing is said about the queued PR yet.
    expect(sentTo(send).slice(1)).toEqual([`PR #7 removed from merge queue · Unit tests: real · inspect \`queue:901:1\` · [run 901](${RUNS}/901)`]);
    // Within the grace period the lookup is repeated.
    scenario.lookups.length = 0;
    await signalsPass(harness, 301_000);
    expect(scenario.lookups).toEqual([8]);
    expect(sentTo(send)).toHaveLength(2);
    // After 15 minutes the removal is given up; a merge queue loss never stands alone.
    await signalsPass(harness, 16 * 60_000);
    expect(sentTo(send)).toHaveLength(2);
    // The lookup does not repeat.
    scenario.lookups.length = 0;
    await signalsPass(harness, 301_000);
    await signalsPass(harness, 301_000);
    expect(sentTo(send)).toHaveLength(2);
    expect(scenario.lookups).toEqual([]);
  } finally { await harness.lifecycle.dispose(); }
});

for (const merged of ["reason", "state"] as const) test(`observer: a PR that merged is not announced as removed (merged ${merged})`, async () => {
  const scenario = ciScenario();
  // GitHub records a RemovedFromMergeQueueEvent when the PR merges, too.
  if (merged === "reason") scenario.reasons[7] = "MERGED"; else scenario.states[7] = "MERGED";
  const { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send).slice(1).map((line) => line.slice(0, 7))).toEqual(["PR #8 r"]);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: a removal confirmed by a removal event from before the group started is not a removal", async () => {
  const scenario = ciScenario();
  scenario.removals[7] = "2026-10-20T11:30:00Z"; // an older removal of the same PR; the group started at 11:51
  const { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send).slice(1).map((line) => line.slice(0, 7))).toEqual(["PR #8 r"]);
  } finally { await harness.lifecycle.dispose(); }
});

// PR #8 stayed queued: its last removal event predates the group run (the group was rebuilt after the entry ahead left), so the runner loss in run 902 is no removal.
for (const cancelled of [false, true]) test(`observer: a queue runner loss whose PR was last removed before the group started stays quiet, with no standalone loss line ${cancelled ? "(group cancelled)" : "(group not cancelled)"}`, async () => {
  const scenario = ciScenario();
  scenario.removals[8] = "2026-10-20T11:30:00Z"; // the group started at 11:51
  const original = finishedJobs[902]!;
  if (cancelled) finishedJobs[902] = [...original, doneRow(9022, "E2E", "cancelled", { noSteps: true })];
  const { bb, harness, send } = observerHost({ runnerLossLimit: 3 });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    await signalsPass(harness, 301_000);
    // PR #7 only, neither a removal nor a loss for PR #8, within the grace period and after it.
    expect(sentTo(send).slice(1)).toEqual([`PR #7 removed from merge queue · Unit tests: real · inspect \`queue:901:1\` · [run 901](${RUNS}/901)`]);
    await signalsPass(harness, 16 * 60_000);
    await signalsPass(harness, 301_000);
    expect(sentTo(send).slice(2)).toEqual([]);
    expect(sentTo(send).some((line) => line.includes("PR #8"))).toBe(false);
  } finally { finishedJobs[902] = original; await harness.lifecycle.dispose(); }
});

test("observer: a failed timeline lookup sends no removal", async () => {
  const scenario = ciScenario();
  scenario.lookupFails = true;
  const { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(scenario.lookups.length).toBeGreaterThan(0);
    // No confirmation, no removal: only the subscription notice went out.
    expect(sentTo(send).slice(1)).toEqual([]);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: failed test names come from the configured artifacts, FAILED entries only", async () => {
  const scenario = ciScenario();
  scenario.reports = [{ name: "test-results-unit", data: '<testsuite><testcase classname="cart.Spec" name="passes"/><testcase classname="cart.Spec" name="removes item"><failure message="boom">env:\n  API_TOKEN: hunter2-secret</failure></testcase></testsuite>' }, { name: "coverage", data: "<html>hunter2-secret</html>" }];
  const { bb, harness, send } = observerHost({ flakeArtifacts: "test-results-*" });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    const queue = sentTo(send).find((line) => line.includes("PR #7"))!;
    expect(queue).toBe(`PR #7 removed from merge queue · Unit tests: real · failed tests: cart.Spec.removes item · inspect \`queue:901:1\` · [run 901](${RUNS}/901)\n  - cart.Spec.removes item: boom | env: | API_TOKEN: …`);
    // The runner loss has no test report to read.
    expect(sentTo(send).find((line) => line.includes("PR #8"))).not.toContain("failed tests");
    for (const line of sentTo(send)) expect(line).not.toContain("hunter2");
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: batching holds events and sends one digest after the interval", async () => {
  const scenario = ciScenario();
  const { bb, harness, send } = observerHost({ observerBatchMinutes: 5 });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send)).toHaveLength(1);
    await signalsPass(harness, 301_000);
    const digest = sentTo(send)[1]!.split("\n");
    expect(digest[0]).toBe(`2 CI events`);
    expect(digest.slice(1).every((line) => line.startsWith("- "))).toBe(true);
    expect(sentTo(send)).toHaveLength(2);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: a held digest goes only to observers that belonged to the repository when its events were accepted; a failed lookup there sends nothing later", async () => {
  const scenario = ciScenario();
  // thr_one: acme/widgets, but its lookup fails in the pass that accepts the events. thr_two: acme/gadgets, moved to acme/widgets before the digest. thr_three: acme/widgets throughout.
  const scope = projectsOf({ thr_one: "proj_one", thr_two: "proj_two", thr_three: "proj_widgets" }, { proj_one: "https://github.com/acme/widgets.git", proj_two: "https://github.com/acme/gadgets.git" });
  let failing = false;
  const read = scope.projects.get.getMockImplementation()!;
  scope.projects.get.mockImplementation(async (args: { projectId: string }) => { if (failing && args.projectId === "proj_one") throw new Error("offline"); return read(args); });
  const { bb, harness, send } = observerHost({ observerBatchMinutes: 5, observerThreads: "thr_one, thr_two, thr_three" }, {}, scope);
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    failing = true;
    await signalsPass(harness);
    failing = false;
    scope.remote.proj_two = "https://github.com/acme/widgets.git";
    await signalsPass(harness, 301_000);
    expect(sentTo(send, "thr_three")[1]).toMatch(/^2 CI events\n/);
    expect(sentTo(send, "thr_one")).toEqual([expect.stringContaining("Subscribed to CI events for acme/widgets")]);
    expect(sentTo(send, "thr_two")).toEqual([expect.stringContaining("Subscribed to CI events for no repositories")]);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: a deployment is announced once, when its status becomes final after the type was switched on", async () => {
  const scenario = ciScenario();
  scenario.running = [];
  scenario.deployments = [{ id: 31, environment: "staging", sha: "deadbeefcafe", created_at: "2026-10-20T11:59:00Z" }];
  scenario.deploymentStatus = [{ state: "in_progress", created_at: "2026-10-20T11:59:30Z" }];
  const { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.deploymentStatus = [{ state: "success", created_at: "2026-10-20T12:00:30Z", log_url: `${RUNS}/55` }];
    await signalsPass(harness);
    expect(sentTo(send).slice(1)).toEqual([`Deploy staging success · \`deadbee\` · deployment 31 · [run 55](${RUNS}/55)`]);
    await signalsPass(harness);
    expect(sentTo(send)).toHaveLength(2);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer: a deployment that finished before the type was switched on is history", async () => {
  const scenario = ciScenario();
  scenario.running = [];
  scenario.deployments = [{ id: 32, environment: "staging", sha: "deadbeefcafe", created_at: "2026-10-20T11:00:00Z" }];
  scenario.deploymentStatus = [{ state: "success", created_at: "2026-10-20T11:30:00Z" }];
  const { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    await signalsPass(harness);
    expect(sentTo(send)).toHaveLength(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("ci_dashboard_manage observer actions subscribe, replaces, unsubscribes and lists, defaulting to the calling thread, and refuses archived or unknown threads", async () => {
  const { bb, harness, send, get } = observerHost({ observerThreads: "" });
  get.mockImplementation(async ({ threadId }: { threadId: string }) => {
    if (threadId === "thr_missing") throw new Error("404 thread not found");
    return { id: threadId, projectId: "proj_widgets", archivedAt: threadId === "thr_archived" ? 1 : null };
  });
  try {
    await plugin(bb);
    const call = async (input: object, threadId = "thr_caller") => JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_manage", input, { threadId }) as string);
    expect(await call({ action: "list" })).toEqual({ observerThreads: [], events: ["merge queue removals", "runner losses", "default-branch red", "pool stalls", "mass cancels", "deployments"], quietMinutes: 30, batchMinutes: 0 });
    expect(await call({ action: "subscribe" })).toMatchObject({ observerThreads: ["thr_caller"] });
    expect(sentTo(send, "thr_caller")).toEqual([expect.stringContaining("Subscribed to CI events for acme/widgets")]);
    // Subscribing again changes nothing and repeats nothing.
    await call({ action: "subscribe" });
    expect(sentTo(send)).toHaveLength(1);
    expect(await call({ action: "subscribe", threadId: "thr_other" })).toMatchObject({ observerThreads: ["thr_caller", "thr_other"] });
    expect(await call({ action: "replace" }, "thr_manager")).toMatchObject({ observerThreads: ["thr_manager"], removed: ["thr_caller", "thr_other"] });
    expect(await call({ action: "replace" }, "thr_manager")).toMatchObject({ removed: [] });
    expect(sentTo(send, "thr_manager")).toHaveLength(1);
    expect(await call({ action: "unsubscribe" }, "thr_manager")).toMatchObject({ observerThreads: [] });
    expect(await call({ action: "unsubscribe", threadId: "thr_nobody" })).toMatchObject({ observerThreads: [] });
    // Subscribing again after leaving is a new subscription with its own confirmation.
    await call({ action: "subscribe" }, "thr_manager");
    expect(sentTo(send, "thr_manager")).toHaveLength(2);
    await expect(call({ action: "subscribe", threadId: "thr_archived" })).rejects.toThrow("archived");
    await expect(call({ action: "replace", threadId: "thr_missing" })).rejects.toThrow("does not exist");
    await expect(call({ action: "subscribe", threadId: "not-a-thread" })).rejects.toThrow("not a BB thread id");
    await expect(call({ action: "bogus" })).rejects.toThrow();
    expect(await call({ action: "list" })).toMatchObject({ observerThreads: ["thr_manager"] });
    // The tool writes the same setting the settings UI shows, and the setting is validated.
    await expect(harness.behavior.setSettings({ observerThreads: "nonsense" })).rejects.toThrow();
  } finally { await harness.lifecycle.dispose(); }
});

test("a changed observerThreads setting takes effect without a reload: confirmation at once, events from the next loop only to the new list", async () => {
  const scenario = ciScenario();
  const { bb, harness, send } = observerHost({ observerThreads: "thr_old" });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    expect(sentTo(send, "thr_old")).toHaveLength(1);
    await harness.behavior.setSettings({ observerThreads: "thr_new" });
    await vi.waitFor(() => expect(sentTo(send, "thr_new")).toEqual([expect.stringContaining("Subscribed to CI events")]));
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send, "thr_new")).toHaveLength(1 + 2);
    expect(sentTo(send, "thr_old")).toHaveLength(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("an archived or deleted thread is removed from the observers", async () => {
  const { bb, harness } = observerHost({ observerThreads: "thr_a, thr_b, thr_c" });
  try {
    await plugin(bb);
    const list = async () => JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "list" }, { threadId: "thr_x" }) as string).observerThreads;
    expect(await list()).toEqual(["thr_a", "thr_b", "thr_c"]);
    expect((await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_b" }) })).errors).toEqual([]);
    expect(await list()).toEqual(["thr_a", "thr_c"]);
    await harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: "thr_a" }) });
    expect(await list()).toEqual(["thr_c"]);
    await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: "thr_unrelated" }) });
    expect(await list()).toEqual(["thr_c"]);
    expect(harness.inspection.logEntries.filter((entry) => entry.message.includes("thr_b removed"))).toHaveLength(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("a failing send is logged once per thread and never retried; a vanished thread is dropped", async () => {
  const scenario = ciScenario();
  const offline = vi.fn(async (_args: unknown) => { throw new Error("bridge offline"); });
  const failing = observerHost({}, { send: offline });
  try {
    await plugin(failing.bb);
    await signalsPass(failing.harness, 0);
    scenario.running = [];
    await signalsPass(failing.harness);
    await signalsPass(failing.harness, 301_000);
    // One confirmation plus two events, each tried exactly once, one log line for the thread.
    expect(offline).toHaveBeenCalledTimes(3);
    expect(failing.harness.inspection.logEntries.filter((entry) => entry.level === "warn" && entry.message.includes("thr_observer failed: bridge offline"))).toHaveLength(1);
  } finally { await failing.harness.lifecycle.dispose(); }
  const vanished = observerHost({}, { send: vi.fn(async () => { throw new Error("GitHub-free 404: thread not found"); }) });
  try {
    await plugin(vanished.bb);
    await signalsPass(vanished.harness, 0);
    expect(JSON.parse(await vanished.harness.behavior.callAgentTool("ci_dashboard_manage", { action: "list" }, { threadId: "thr_x" }) as string).observerThreads).toEqual([]);
    expect(vanished.harness.inspection.logEntries.filter((entry) => entry.message.includes("thr_observer removed from observer threads"))).toHaveLength(1);
  } finally { await vanished.harness.lifecycle.dispose(); }
});

test("with no observer thread nothing is sent and the fast path still stores the finished runs", async () => {
  const scenario = ciScenario();
  const { bb, harness, send } = observerHost({ observerThreads: "" });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(send).not.toHaveBeenCalled();
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS n FROM ci_jobs").get()).toEqual({ n: 2 });
    expect(bb.storage.database().prepare("SELECT COUNT(*) AS n FROM ci_jobs WHERE run_id = 903").get()).toEqual({ n: 0 });
  } finally { await harness.lifecycle.dispose(); }
});

test("draft checks are capped newest first and saved when an unrelated card fails", async () => {
  const normal = fetchMock.getMockImplementation()!;
  const runs = Array.from({ length: 65 }, (_, index) => ({ id: index + 1, created_at: new Date(Date.parse(recent) + index * 1000).toISOString(), updated_at: recent, conclusion: "failure", name: "CI", event: "pull_request", run_attempt: 1 }));
  const checked: number[] = [];
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/actions/runs")) return Response.json({ total_count: runs.length, workflow_runs: runs });
    if (url.pathname.endsWith("/jobs")) { checked.push(Number(url.pathname.split("/")[6])); return Response.json({ total_count: 0, jobs: [] }); }
    if (url.pathname === "/search/issues" && url.searchParams.get("q")?.includes("created:")) return Response.json({ invalid: true });
    return normal(input, options);
  });
  let records: HistoricalRecords | undefined;
  const result = await loadMetrics("acme/widgets", "token", new AbortController().signal, resolveRange(null), undefined, (value) => { records = value; }, { draftRules: { workflow: "CI", job: "Tests", step: "Gate" } });
  expect(checked).toEqual(Array.from({ length: 60 }, (_, i) => 65 - i));
  expect(records?.runs.filter((run) => run.draftDeferred !== undefined)).toHaveLength(60);
  expect(result.ci.detail).toContain("5 draft candidates unverified");
  expect(result.pullRequestsCreated.error).not.toBeNull();
});

// --- packet D: server wiring ---
test("the compact signals projection drops the bulky aggregates while the default (agent) rows stay full", async () => {
  live([queuedJob]);
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    const full = (await harness.behavior.callRpc("signals", null) as SignalsResult).repositories[0] as Record<string, unknown>;
    const compact = (await harness.behavior.callRpc("signals", { compact: true }) as SignalsResult).repositories[0] as Record<string, unknown>;
    for (const key of ["failures", "poolTimings", "poolTimingsByEvent", "failureCountsByEvent"]) { expect(full).toHaveProperty(key); expect(compact).not.toHaveProperty(key); }
    expect(compact.signals).toEqual(full.signals);
    expect(compact.problems).toEqual(full.problems);
    // The agent tool reads through the same handler without the compact flag.
    expect(await harness.behavior.callRpc("signals", { repository: "acme/widgets" })).toEqual({ actors: expect.anything(), repositories: [full] });
  } finally { await harness.lifecycle.dispose(); }
});

test("changing the refresh interval keeps the cached GitHub data and history", async () => {
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const database = bb.storage.database(), count = (table: string) => (database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const before = { snapshots: count("dashboard_snapshots"), history: count("repository_history"), responses: count("github_responses") };
    expect(before.history).toBe(1);
    await harness.behavior.setSettings({ refreshSeconds: 60 });
    expect({ snapshots: count("dashboard_snapshots"), history: count("repository_history"), responses: count("github_responses") }).toEqual(before);
    expect(harness.inspection.realtimeSignals.some((signal) => signal.channel === "configuration-changed")).toBe(false);
  } finally { await harness.lifecycle.dispose(); }
});

test("a custom range outside the stored coverage does not replace the stored repository history", async () => {
  const normal = fetchMock.getMockImplementation()!;
  // Runs, deployments and commits are stamped inside whatever range is asked for, so the history of any range loads completely.
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(input), created = url.searchParams.get("created");
    if (url.pathname.endsWith("/actions/runs") && created) {
      const from = Date.parse(created.split("..")[0]!), to = Date.parse(created.split("..")[1]!);
      // Ten runs a cell, inside it and with ids of their own, whatever the cell is (the history is read in the cells of its grid).
      const at = new Date(Math.min(from + 3_600_000, Math.floor((from + to) / 2))).toISOString();
      return Response.json({ total_count: 10, workflow_runs: Array.from({ length: 10 }, (_, index) => ({ id: Math.floor(from / 1000) * 10 + index, created_at: at, conclusion: index < 8 ? "success" : "failure" })) });
    }
    if (url.pathname === "/graphql" && typeof options?.body === "string" && JSON.parse(options.body).variables?.since) {
      const committedDate = new Date(Date.parse(JSON.parse(options.body).variables.since) + 3_600_000).toISOString();
      return Response.json({ data: { repository: { defaultBranchRef: { name: "main", target: { oid: "head", history: { totalCount: 1, nodes: [{ oid: "head", additions: 1, deletions: 1, committedDate }], pageInfo: { hasNextPage: false, endCursor: null } } } } } } });
    }
    return normal(input, options);
  });
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const database = bb.storage.database(), stored = () => (database.prepare("SELECT data FROM repository_history").get() as { data: Uint8Array }).data;
    const before = unpack(stored()).coverage;
    await harness.behavior.callRpc("metrics", { start: "2026-08-01", end: "2026-08-03" });
    expect(unpack(stored()).coverage).toEqual(before);
    expect((database.prepare("SELECT COUNT(*) AS n FROM dashboard_snapshots").get() as { n: number }).n).toBe(2);
  } finally { await harness.lifecycle.dispose(); }
});

test("the problem list is built once per repository pass", async () => {
  live([queuedJob]);
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    vi.mocked(buildProblems).mockClear();
    // Not signalsPass: its polling reads the signals RPC, which builds problems itself.
    const service = harness.behavior.runService("ci-signals");
    await vi.waitFor(() => expect(harness.inspection.realtimeSignals.some((signal) => signal.channel === "signals-changed")).toBe(true));
    service.controller.abort(); await service.done;
    expect(vi.mocked(buildProblems)).toHaveBeenCalledTimes(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("cache cleanup on the metrics paths runs at most once per five minutes", async () => {
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    const calls = () => vi.mocked(cleanupCache).mock.calls.length, atStart = calls();
    await harness.behavior.callRpc("metrics", { days: 7 });
    await harness.behavior.callRpc("metrics", { days: 30 });
    expect(calls()).toBe(atStart);
    vi.setSystemTime(new Date(Date.now() + 301_000));
    await harness.behavior.callRpc("metrics", { days: 7 });
    await harness.behavior.callRpc("metrics", { days: 30 });
    expect(calls()).toBe(atStart + 1);
  } finally { await harness.lifecycle.dispose(); }
});

test.each(["subscribe_pr", "unsubscribe_pr"])("manage refuses removed action %s over tool and RPC", async action => {
  const { bb, harness } = observerHost();
  try {
    await plugin(bb);
    const text = `${action} was removed in 0.8.0: PR events are no longer delivered by CI Dashboard. Remove this call.`;
    for (const input of [{ action }, { action, number: 12, threadId: "thr_example" }]) {
      await expect(harness.behavior.callAgentTool("ci_dashboard_manage", input)).rejects.toThrow(text);
      await expect(harness.behavior.callRpc("manage", input)).rejects.toThrow(text);
    }
  } finally { await harness.lifecycle.dispose(); }
});

for (const mode of ["all", "failures", "off"]) for (const state of ["success", "failure", "error"]) {
  test(`PR deployment to observers mode=${mode} state=${state}`, async () => {
    const scenario = ciScenario();
    scenario.running = [];
    scenario.deployments = [{ id: 31, environment: "staging", sha: "deadbeefcafe", created_at: "2026-10-20T11:59:00Z" }];
    scenario.deploymentStatus = [{ state, created_at: "2026-10-20T12:00:30Z" }];
    const { bb, harness, send } = observerHost({ observeDeployments: mode });
    try {
      await plugin(bb);
      const repository = "acme/widgets";
      createJobStore(bb.storage.database()).saveAttempt(repository, 700, 1, [job({ repository, event: "merge_group", headBranch: "gh-readonly-queue/main/pr-12-abc", headSha: "deadbeefcafe", runId: 700 })], true);
      await signalsPass(harness, 0);
      await signalsPass(harness);
      const observer = sentTo(send, "thr_observer").filter((line) => line.includes("Deploy "));
      expect(observer).toHaveLength(mode === "all" || (mode === "failures" && state !== "success") ? 1 : 0);
      if (observer.length) expect(observer[0]).toContain("#12");
      expect(await harness.behavior.callRpc("manage", { action: "list" })).not.toHaveProperty("prSubscriptions");
      if (mode === "off") expect(fetchMock.mock.calls.some(([input]) => new URL(input).pathname.endsWith("/deployments"))).toBe(false);
    } finally { await harness.lifecycle.dispose(); }
  });
}

test("manage rejects unused action fields over both tool and RPC before side effects", async () => {
  const { bb, harness, send, get } = claimsHost();
  const accepted: Record<string, string[]> = {
    take: ["id", "repository", "threadId"], fix_pending: ["id", "repository", "threadId", "ref"],
    release: ["id", "repository"], dismiss: ["id", "repository"],
    subscribe: ["threadId"], unsubscribe: ["threadId"], replace: ["threadId"], list: [],
  };
  const fields = { id: stallId, repository: "acme/widgets", threadId: "thr_example", ref: "#12" };
  try {
    await plugin(bb);
    for (const [action, allowed] of Object.entries(accepted)) {
      const valid = Object.fromEntries(Object.entries(fields).filter(([key]) => allowed.includes(key)));
      for (const [key, value] of Object.entries(fields).filter(([key]) => !allowed.includes(key))) {
        const input = { action, ...valid, [key]: value };
        for (const call of [() => harness.behavior.callAgentTool("ci_dashboard_manage", input), () => harness.behavior.callRpc("manage", input)]) {
          await expect(call()).rejects.toThrow(`action=${action} does not use ${key}; pass only action`);
        }
      }
    }
    await expect(harness.behavior.callRpc("manage", { action: "list", extra: true })).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(await bb.storage.kv.get("handled:acme/widgets")).toBeUndefined();
  } finally { await harness.lifecycle.dispose(); }
});

test("claim changes expose previous state and validate fix refs and explicit workers", async () => {
  live([queuedJob]);
  const { bb, harness } = claimsHost();
  try {
    await plugin(bb);
    await stalledPass(harness);
    let state = (await claimTool(harness, { action: "take", threadId: "thr_example" })).handled;
    for (const ref of ["job:123", "run:456", "pr:12", "sha:abc1234", "queue:1:1", "pool:self-hosted", "run:main:1", "runner_loss:1", "flake:1", "transient:1", "timeout:1", "rerun_failed:1:1", "pool_stall:self-hosted", "mass_cancel:2026-10-20T12:00:00Z"]) {
      for (const call of [() => claimTool(harness, { action: "fix_pending", ref }), () => harness.behavior.callRpc("manage", { action: "fix_pending", id: stallId, ref })]) {
        await expect(call()).rejects.toThrow("pass #12, FIX-1 or a URL instead");
      }
    }
    for (const threadId of ["thr_archived", "thr_missing", "invalid"]) {
      await expect(claimTool(harness, { action: "fix_pending", ref: "#12", threadId })).rejects.toThrow(threadId === "invalid" ? "Pass an existing BB thread id" : "Pass an active worker threadId");
    }
    expect((await problemsOf(harness)).problems[0].handled).toEqual(state);
    for (const input of [{ action: "take", threadId: "thr_other" }, { action: "fix_pending", ref: "#12" }, { action: "fix_pending", ref: "FIX-1" }, { action: "fix_pending", ref: "https://example.com/fix/12" }, { action: "dismiss" }, { action: "release" }]) {
      const result = await claimTool(harness, input);
      expect(result.previous).toEqual(state);
      if (input.action === "fix_pending") expect(result.handled?.threadId).toBe("thr_other");
      state = result.handled;
    }
    expect(state).toBeNull();
    await expect(claimTool(harness, { action: "take", id: "flake:unknown" })).rejects.toThrow("Re-read ci_dashboard_metrics view=problems");
  } finally { await harness.lifecycle.dispose(); }
});


test.each([["ci-dashboard", true], ["someone-else", false]])("observer: a notice extends the last queued row when it is ours: %s", async (origin, merges) => {
  ciScenario();
  const row = { id: "q1", content: [{ type: "text", text: "Earlier notice", mentions: [] }], originPluginId: origin, state: "queued", editable: true, updatedAt: 42 };
  const list = vi.fn(async (_args: unknown) => [row]), update = vi.fn(async (_args: unknown) => row);
  const { bb, harness, send } = observerHost({}, { queuedMessages: { list, update } });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    expect(send).toHaveBeenCalledTimes(merges ? 0 : 1);
    expect(update).toHaveBeenCalledTimes(merges ? 1 : 0);
    if (merges) {
      const [args] = update.mock.calls[0] as [{ threadId: string; queuedMessageId: string; expectedUpdatedAt: number; input: { text: string }[] }];
      expect(args).toMatchObject({ threadId: "thr_observer", queuedMessageId: "q1", expectedUpdatedAt: 42 });
      expect(args.input[0].text).toMatch(/^Earlier notice\n\n---\n\nSubscribed to CI events for acme\/widgets/);
    }
  } finally { await harness.lifecycle.dispose(); }
});

test("startup deletes obsolete PR subscriptions once", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard" });
  try {
    await bb.storage.kv.set("prSubscriptions", [{ repository: "owner/repo", number: 7 }]);
    const deleted = vi.spyOn(bb.storage.kv, "delete");
    await plugin(bb);
    expect(await bb.storage.kv.get("prSubscriptions")).toBeUndefined();
    expect(deleted.mock.calls.filter(([key]) => key === "prSubscriptions")).toHaveLength(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("the summary reports the shared reserve and an explicit refresh still sends requests", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  const normal = fetchMock.getMockImplementation()!;
  const reset = Date.parse("2026-10-20T12:20:00Z");
  fetchMock.mockImplementation(async (input, options) => {
    const response = await normal(input, options);
    if (new URL(input).pathname.startsWith("/repos/")) {
      response.headers.set("x-ratelimit-limit", "5000");
      response.headers.set("x-ratelimit-remaining", "1000");
      response.headers.set("x-ratelimit-reset", String(reset / 1000));
    }
    return response;
  });
  try {
    await plugin(bb);
    const read = async (refresh: boolean) => JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { refresh }) as string);
    expect(await read(false)).toMatchObject({ githubUsage: {
      requestsLastHour: fetchMock.mock.calls.length, lowestCoreRemaining: 1000,
      backgroundPause: { reason: "reserve", until: new Date(reset).toISOString() },
    } });
    const before = fetchMock.mock.calls.length;
    expect(await read(false)).toMatchObject({ githubUsage: { requestsLastHour: before } });
    expect(fetchMock).toHaveBeenCalledTimes(before);
    expect(await read(true)).toMatchObject({ repositories: [{ passRate: { value: 80 } }], githubUsage: { lowestCoreRemaining: 1000 } });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    expect(await harness.behavior.callRpc("githubUsage", null)).toMatchObject({ requestsLastHour: fetchMock.mock.calls.length });
  } finally { await harness.lifecycle.dispose(); }
});

// --- observer catch-up guard: the recovered history carries a marker; events of the runs before it are not announced one by one ---
const MARKER = Date.parse("2026-10-20T12:30:00Z");
async function setCatchUp(bb: ReturnType<typeof observerHost>["bb"], marker: number, from = Date.parse("2026-10-11T12:00:00Z")) {
  const database = bb.storage.database();
  const row = database.prepare("SELECT data FROM repository_history").get() as { data: string | Uint8Array };
  database.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify({ ...unpack(row.data), catchUpBefore: marker, catchUpFrom: from })));
}
const resumeLine = (day: string, days = 9) => `CI history resumed after ${days} days; events for runs before ${day} are not sent individually`;
const observedState = async (bb: ReturnType<typeof observerHost>["bb"]) => await bb.storage.kv.get("observer:acme/widgets") as { sent: Record<string, number>; resumed?: number };

test("observer catch-up: runs before the marker send no red, loss or queue lines and write no sent keys; one resume line per marker across passes and a restart", async () => {
  const scenario = ciScenario();
  let { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await setCatchUp(bb, MARKER);
    await signalsPass(harness, 0);
    scenario.running = [];
    scenario.lookups.length = 0;
    await signalsPass(harness);
    // The three runs finished at 12:00:40, before the marker: the removals, the runner loss and the red run are history, not news.
    expect(sentTo(send)).toEqual([expect.stringMatching(/^Subscribed to CI events/), resumeLine("2026-10-20")]);
    const state = await observedState(bb);
    expect(state.sent).toEqual({});
    expect(state.resumed).toBe(MARKER);
    // Not even looked up in the merge queue: an unconfirmed removal never becomes a "confirmed" key.
    expect(scenario.lookups).toEqual([]);
    // Pure comparison: it repeats harmlessly on every loop, and the line is not sent again, not after a restart either.
    await signalsPass(harness);
    await signalsPass(harness, 301_000);
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    await signalsPass(harness, 301_000);
    expect(sentTo(send)).toHaveLength(2);
    expect((await observedState(bb)).sent).toEqual({});
    // A second long gap sets a new marker: one more line, and the guard now covers the later runs too.
    await setCatchUp(bb, MARKER + 900_000, Date.parse("2026-10-18T12:00:00Z"));
    await signalsPass(harness, 301_000);
    expect(sentTo(send)).toEqual([expect.stringMatching(/^Subscribed/), resumeLine("2026-10-20"), resumeLine("2026-10-20", 2)]);
    for (const line of sentTo(send)) expect(line).not.toMatch(/\d+ (events|runs) /);
  } finally { await harness.lifecycle.dispose(); }
});

test("observer catch-up: events at or after the marker flow as they do without one, and a thread that subscribed after the marker gets no resume line", async () => {
  const scenario = ciScenario();
  const { bb, harness, send } = observerHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    // The marker lies before the runs' completion (12:00:40): they are new.
    await setCatchUp(bb, Date.parse("2026-10-20T12:00:30Z"));
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send).slice(2).sort()).toEqual([
      `PR #7 removed from merge queue · Unit tests: real · inspect \`queue:901:1\` · [run 901](${RUNS}/901)`,
      `PR #8 removed from merge queue · Integration: runner_loss (1 on this head) · inspect \`queue:902:1\` · [run 902](${RUNS}/902)`,
    ].sort());
    expect(sentTo(send)[1]).toBe(resumeLine("2026-10-20"));
  } finally { await harness.lifecycle.dispose(); }
});

test("observer catch-up: a pool stall is live data and still reaches the observer while the marker is ahead of it", async () => {
  live([queuedJob]);
  const { bb, harness, send } = claimsHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await setCatchUp(bb as never, Date.now() + 3_600_000);
    await stalledPass(harness);
    const lines = observerLines(send);
    expect(lines[0]).toMatch(/^Subscribed/);
    expect(lines.some((line) => /^Pool self-hosted stalled/.test(line))).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

// --- a finished run enters the history at the next refresh, not at the recheck of its hour ---
/** GitHub as it is around an hour boundary: the listing holds completed runs only, the live poll the rest; every run is on main. */
function hourBoundary() {
  type Row = { id: number; created_at: string; status: string; conclusion: string | null; workflow_id?: number; name?: string; run_attempt?: number };
  const world = { runs: [] as Row[], jobsHeld: null as Promise<void> | null, jobsAsked: 0, listingHeld: null as Promise<void> | null, listingsHeld: 0, denied: false, manyJobs: new Set<number>() };
  const row = (run: Row) => ({ workflow_id: 7, name: "CI", ...run, event: "push", head_branch: "main", head_sha: `sha${run.id}`, run_attempt: run.run_attempt ?? 1, pull_requests: [], run_started_at: run.created_at, updated_at: run.created_at });
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(input), path = url.pathname.replace("/repos/acme/widgets", ""), status = url.searchParams.get("status");
    const found = path.match(/^\/actions\/runs\/(\d+)(\/.*)?$/), run = found && world.runs.find((item) => item.id === Number(found[1]));
    if (world.denied && url.pathname.startsWith("/repos/")) return Response.json({ message: "Not Found" }, { status: 404 });
    if (url.pathname === "/repos/acme/widgets") return Response.json({ default_branch: "main" });
    if (path === "/actions/runs") {
      const [since, until] = url.searchParams.get("created")?.split("..").map(Date.parse) ?? [-Infinity, Infinity];
      const listed = world.runs.filter((item) => status === "queued" || status === "in_progress" ? item.status === status : item.status === "completed" && (status === "completed" || item.conclusion === status) && Date.parse(item.created_at) >= since && Date.parse(item.created_at) <= until).map(row);
      if (status === "completed" && world.listingHeld) { world.listingsHeld++; await world.listingHeld; }
      // With the rate limit headers the quota knows its budget and does not hold other requests behind the one in flight.
      // A listing by conclusion answers with one page, newest first.
      const paged = !url.searchParams.has("created") && listed.length > 100;
      return Response.json({ total_count: listed.length, workflow_runs: paged ? listed.sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 100) : listed }, { headers: { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(Date.parse("2026-10-20T18:00:00Z") / 1000), ...paged ? { link: '<https://api.github.com/runs?page=2>; rel="next"' } : {} } });
    }
    if (run && !found![2]) return Response.json(row(run));
    if (run && found![2] === "/jobs") return Response.json({ jobs: [] }, world.manyJobs.has(run.id) ? { headers: { link: '<https://api.github.com/jobs?page=2>; rel="next"' } } : undefined);
    if (run && found![2] === "/attempts/1/jobs") {
      world.jobsAsked++;
      await world.jobsHeld;
      return Response.json({ jobs: [doneRow(run.id * 10, "Unit tests", run.conclusion!, { completed_at: "2026-10-20T14:57:00Z" })] });
    }
    if (path.startsWith("/check-runs/")) return Response.json([]);
    return normal(input, options);
  });
  const add = (id: number, time: string) => world.runs.push({ id, created_at: onTestDay(time), status: "in_progress", conclusion: null });
  const finish = (id: number, conclusion: string) => Object.assign(world.runs.find((item) => item.id === id)!, { status: "completed", conclusion });
  return { world, add, finish };
}
/** A time of the test day, or a full instant for another day. */
const onTestDay = (time: string) => time.includes("T") ? `${time}Z` : `2026-10-20T${time}Z`;
const at = (time: string) => vi.setSystemTime(new Date(onTestDay(time)));
const storedRuns = (bb: { storage: { database(): ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]> } }) =>
  (unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data).records.runs as { id: number; conclusion: string }[]).map((run) => [run.id, run.conclusion]).sort();
/** Listing reads of completed runs whose range touches the hour 14:00-15:00. */
const hourReads = () => fetchMock.mock.calls.filter(([input]) => {
  const url = new URL(input), created = url.searchParams.get("created");
  if (url.searchParams.get("status") !== "completed" || !created) return false;
  const [since, until] = created.split("..").map(Date.parse) as [number, number];
  return since < Date.parse("2026-10-20T15:00:00Z") && until >= Date.parse("2026-10-20T14:00:00Z");
}).length;
async function onePass(harness: ReturnType<typeof signalsHost>["harness"]) {
  const before = await updatedAt(harness), service = harness.behavior.runService("ci-signals");
  await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBe(before));
  service.controller.abort(); await service.done;
}

test("runs that finish after their hour was read are in the history at the next refresh, without another read of that hour", async () => {
  const { add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  try {
    at("15:05:00");
    add(1, "14:53:00"); add(2, "14:54:00"); add(3, "14:55:00");
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(storedRuns(bb)).toEqual([]);
    expect(hourReads()).toBeGreaterThan(0);
    await onePass(harness);
    at("15:08:00");
    finish(1, "success"); finish(2, "failure");
    await onePass(harness);
    at("15:10:30");
    fetchMock.mockClear();
    await harness.behavior.callRpc("metrics", { days: 7 });
    // Run 3 is still going; the hour of all three is not read again (it is fresh until 16:05).
    expect(storedRuns(bb)).toEqual([[1, "success"], [2, "failure"]]);
    expect(hourReads()).toBe(0);
    for (const [id, conclusion] of [[1, "success"], [2, "failure"]] as const) {
      expect(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: `run:${id}` }) as string)).toMatchObject({ ref: `run:${id}`, facts: { conclusion } });
    }
    // The published history keeps them on the refreshes that follow.
    at("15:16:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(storedRuns(bb)).toEqual([[1, "success"], [2, "failure"]]);
  } finally { await harness.lifecycle.dispose(); }
});

test("a passed run closes the failed default branch alert in the live pass that sees it, and the red message is not sent after it", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness, send } = observerHost();
  type Problems = { repositories: { problems: { id: string }[] }[] };
  const problems = async () => ((await harness.behavior.callRpc("signals", null)) as Problems).repositories[0]!.problems.map((problem) => problem.id);
  try {
    at("14:55:00");
    add(1, "14:50:00"); add(2, "14:53:00");
    await plugin(bb);
    await onePass(harness);
    at("14:57:00");
    finish(1, "failure");
    at("15:05:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    at("15:06:00");
    finish(2, "success");
    expect(await problems()).toContain("run:main:1");
    // This pass sees run 2 finished, writes it into the history and then waits for the jobs of run 1; the refresh lands meanwhile.
    let release!: () => void;
    world.jobsHeld = new Promise<void>((resolve) => { release = resolve; });
    const service = harness.behavior.runService("ci-signals");
    await vi.waitFor(() => expect(world.jobsAsked).toBeGreaterThan(0));
    expect(await problems()).not.toContain("run:main:1");
    at("15:10:10");
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(await problems()).not.toContain("run:main:1");
    const before = await updatedAt(harness);
    release();
    await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBe(before));
    service.controller.abort(); await service.done;
    at("15:11:30");
    await onePass(harness);
    expect(sentTo(send).filter((line) => /red on main/.test(line))).toEqual([]);
  } finally { await harness.lifecycle.dispose(); }
});

test("a run deleted on GitHub leaves the history once its hour is read again, although the live poll row was published", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  try {
    at("15:05:00");
    add(1, "14:53:00"); add(2, "14:54:00");
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    at("15:08:00");
    finish(1, "success"); finish(2, "failure");
    await onePass(harness);
    at("15:10:30");
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(storedRuns(bb)).toEqual([[1, "success"], [2, "failure"]]);
    world.runs.splice(1, 1);
    // The hour is due for its recheck: it is read again right after this publication, and the next one follows the listing.
    at("16:10:00");
    fetchMock.mockClear();
    await harness.behavior.callRpc("metrics", { days: 7 });
    await vi.waitFor(() => expect(hourReads()).toBeGreaterThan(0));
    at("16:16:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(storedRuns(bb)).toEqual([[1, "success"]]);
    at("16:22:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(storedRuns(bb)).toEqual([[1, "success"]]);
  } finally { await harness.lifecycle.dispose(); }
});

test("a red default branch line held for the digest is not sent once the branch is green; the other lines are", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness, send } = observerHost({ observerBatchMinutes: 30 });
  try {
    at("14:55:00");
    add(1, "14:50:00"); add(2, "14:53:00"); add(3, "14:51:00");
    Object.assign(world.runs[2]!, { workflow_id: 8, name: "Lint" });
    await plugin(bb);
    await onePass(harness);
    at("14:57:00");
    finish(1, "failure"); finish(3, "failure");
    at("15:05:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    at("15:06:00");
    await onePass(harness);
    expect(sentTo(send).filter((line) => /red on main/.test(line))).toEqual([]);
    at("15:08:00");
    finish(2, "success");
    await onePass(harness);
    at("15:10:10");
    await harness.behavior.callRpc("metrics", { days: 7 });
    at("15:40:00");
    await onePass(harness);
    const lines = sentTo(send).filter((line) => /red on main/.test(line));
    expect(lines).toEqual([expect.stringMatching(/^Lint red on main/)]);
  } finally { await harness.lifecycle.dispose(); }
});

test("a held red line survives a refresh of a past range that ends before the failure", async () => {
  const { add, finish } = hourBoundary();
  const { bb, harness, send } = observerHost({ observerBatchMinutes: 30 });
  try {
    at("14:55:00");
    add(1, "14:50:00");
    await plugin(bb);
    await onePass(harness);
    at("14:57:00");
    finish(1, "failure");
    at("15:05:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    at("15:06:00");
    await onePass(harness);
    at("15:10:00");
    await harness.behavior.callRpc("metrics", { start: "2026-10-17", end: "2026-10-18" });
    at("15:12:00");
    await onePass(harness);
    at("15:14:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    at("15:40:00");
    await onePass(harness);
    expect(sentTo(send).filter((line) => /red on main/.test(line))).toEqual([expect.stringMatching(/^CI red on main/)]);
  } finally { await harness.lifecycle.dispose(); }
});

test("a red line built while a green refresh lands is not sent", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness, send } = observerHost();
  try {
    at("14:55:00");
    add(1, "14:50:00"); add(2, "14:53:00");
    await plugin(bb);
    await onePass(harness);
    at("14:57:00");
    finish(1, "failure");
    at("15:05:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    // The pass stores the failed jobs and is about to render the red line when a refresh publishes the green run.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const respond = fetchMock.getMockImplementation()!;
    let asked = 0;
    fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
      // Only the first one, the observer's own: the refresh asks for deployments too.
      if (new URL(input).pathname.endsWith("/deployments") && asked++ === 0) await held;
      return respond(input, options);
    });
    world.runs[1]!.status = "completed"; world.runs[1]!.conclusion = "success";
    at("15:06:00");
    const before = await updatedAt(harness), service = harness.behavior.runService("ci-signals");
    await vi.waitFor(() => expect(asked).toBeGreaterThan(0));
    at("15:10:10");
    await harness.behavior.callRpc("metrics", { days: 7 });
    release();
    await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBe(before));
    service.controller.abort(); await service.done;
    expect(sentTo(send).filter((line) => /red on main/.test(line))).toEqual([]);
  } finally { await harness.lifecycle.dispose(); }
});

test("timing limit persists per pair, reports one incident and reminds until dismissed or recovered", async () => {
  live([]);
  let { bb, harness, send } = observerHost({ claimTimeoutHours: 0 });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 14 });
    const db = bb.storage.database();
    const stored = unpack((db.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    const base = Date.parse("2026-10-20T10:00:00Z");
    stored.records.runs = Array.from({ length: 40 }, (_, i) => {
      const start = base - (i < 20 ? 0 : 8 * 86_400_000) - (i % 20) * 60_000;
      return { id: i + 1, workflow_id: 42, event: "push", name: "CI", head_branch: "main", conclusion: "success", run_attempt: 1,
        created_at: new Date(start - 60_000).toISOString(), run_started_at: new Date(start).toISOString(), updated_at: new Date(start + (i < 20 ? 15 : 5) * 60_000).toISOString() };
    });
    db.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(stored)));
    const store = createJobStore(db);
    for (const run of stored.records.runs) {
      const start = Date.parse(run.run_started_at), previous = run.id > 20;
      store.saveAttempt("acme/widgets", run.id, 1, [job({ runId: run.id, jobId: run.id, jobName: "Tests", createdAt: new Date(start - 60_000).toISOString(), startedAt: run.run_started_at, completedAt: new Date(start + (previous ? 3 : 8) * 60_000).toISOString() })], true);
    }
    const pair = { repository: "acme/widgets", workflowId: 42, event: "push" };
    fetchMock.mockClear();
    expect(await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 10 })).toBe(10);
    expect(await harness.behavior.callRpc("timingLimit", pair)).toMatchObject({ metric: "median", count: 20, value: 900_000 });
    expect(await harness.behavior.callRpc("config.set", { ...pair, event: "pull_request", key: "metric", value: "p95" })).toBe("p95");
    expect(await harness.behavior.callRpc("config.get", { ...pair, key: "metric" })).toBe("median");
    expect(fetchMock).not.toHaveBeenCalled();
    const first = (await problemsOf(harness)).problems[0]!;
    expect(first.id).toMatch(/^slow_ci:/);
    const detail = await harness.behavior.callRpc("signals", null) as { repositories: { problems: { id: string; what: string }[] }[] };
    expect(detail.repositories[0]!.problems.find((item) => item.id === first.id)?.what).toBe("Median of the last 20 runs is 15m 0s, the limit is 10m.");
    const inspected = await harness.behavior.callAgentTool("ci_dashboard_metrics", { repository: pair.repository, ref: first.id }) as string;
    expect(JSON.parse(inspected)).toMatchObject({ ref: first.id, kind: "problem" });
    expect(inspected).not.toContain("stored history is missing");
    expect(await harness.behavior.callRpc("navigationBadge", null)).toMatchObject({ count: 1 });
    await signalsPass(harness, 0);
    const notice = sentTo(send).find((text) => text.includes(first.id))!;
    expect(notice).toContain("Median: 15.0 min"); expect(notice).toContain("5.0 min");
    expect(notice).toContain("reminder once a week");
    expect(notice).toContain("Tests: 3.0 min → 8.0 min");
    expect(notice).toContain("Median runner wait: 1.0 min");
    expect(notice.indexOf("scout")).toBeLessThan(notice.indexOf("investigate yourself"));
    fetchMock.mockClear();
    await harness.behavior.callRpc("investigate", { repository: pair.repository, id: first.id, threadId: "thr_observer" });
    const prompt = sentTo(send).find((text) => text.includes("## Timing comparison"))!;
    expect(prompt).toContain("Median: 15.0 min; limit 10 min; one week ago: 5.0 min");
    expect(prompt).toContain("Tests: 3.0 min → 8.0 min");
    expect(prompt).toContain("Median runner wait: 1.0 min current; 1.0 min previous");
    expect(prompt).not.toContain("Runs checked:"); expect(prompt).not.toContain("Code looks broken:");
    expect(fetchMock).not.toHaveBeenCalled();
    const count = sentTo(send).length;
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    expect((await problemsOf(harness)).problems[0]!.id).toBe(first.id);
    await signalsPass(harness); expect(sentTo(send)).toHaveLength(count);
    await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "take", id: first.id, repository: "acme/widgets" }, { threadId: "thr_observer" });
    await signalsPass(harness, 7 * 86_400_000); expect(sentTo(send)).toHaveLength(count + 1);
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 15.5 });
    await signalsPass(harness, 7 * 86_400_000); expect(sentTo(send)).toHaveLength(count + 1);
    expect((await problemsOf(harness)).problems[0]!.id).toBe(first.id);
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 10 });
    await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "fix_pending", id: first.id, repository: pair.repository, ref: "FIX-1" }, { threadId: "thr_observer" });
    await signalsPass(harness, 7 * 86_400_000); expect(sentTo(send)).toHaveLength(count + 2);
    await harness.behavior.callRpc("problemAction", { repository: pair.repository, id: first.id, action: "dismiss" });
    await signalsPass(harness, 7 * 86_400_000); expect(sentTo(send)).toHaveLength(count + 2);
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 20 });
    expect((await problemsOf(harness)).problems).toHaveLength(0);
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 10 });
    expect((await problemsOf(harness)).problems[0]!.id).not.toBe(first.id);
  } finally { await harness.lifecycle.dispose(); }
});

test("timing settings validate fields independently and do not open incidents without a complete sample", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const pair = { repository: "acme/widgets", workflowId: 42, event: "push" };
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 1 });
    expect((await problemsOf(harness)).problems).toHaveLength(0);
    expect(await harness.behavior.callRpc("timingLimit", pair)).toMatchObject({ count: 0, minutes: 1 });
    await expect(harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: -1 })).rejects.toThrow();
    await expect(harness.behavior.callRpc("config.set", { ...pair, key: "metric", value: "maximum" })).rejects.toThrow();
    await expect(harness.behavior.callRpc("config.get", { ...pair, event: "all", key: "metric" })).rejects.toThrow();
    await expect(harness.behavior.callRpc("config.get", { ...pair, repository: "acme/other", key: "metric" })).rejects.toThrow();
    const cli = await harness.behavior.runCli(["config", "set", "metric", "average", "--repository", "acme/widgets", "--workflow", "42", "--event", "push"]);
    expect(cli.exitCode).toBe(0);
    expect(await harness.behavior.callRpc("config.get", { ...pair, key: "metric" })).toBe("average");
  } finally { await harness.lifecycle.dispose(); }
});

test("19 stored timed successes cannot open a limit, while the twentieth can", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database(), stored = unpack((db.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, workflow_id: 1, event: "push", name: "CI", head_branch: "main", conclusion: "success", created_at: "2026-10-19T10:00:00Z", run_started_at: "2026-10-19T10:00:00Z", updated_at: "2026-10-19T10:10:00Z" }));
    const write = (runs: unknown[]) => { stored.records.runs = runs; db.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(stored))); };
    write(rows.slice(0, 19));
    const pair = { repository: "acme/widgets", workflowId: 1, event: "push" };
    expect(await harness.behavior.callRpc("timingLimit", pair)).toMatchObject({ count: 19, value: 600_000, minutes: null });
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 5 });
    expect(await harness.behavior.callRpc("timingLimit", pair)).toMatchObject({ count: 19, value: 600_000 });
    expect((await problemsOf(harness)).problems).toHaveLength(0);
    write(rows);
    await harness.behavior.callRpc("config.set", { ...pair, key: "metric", value: "average" });
    expect((await problemsOf(harness)).problems).toHaveLength(1);
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: null });
    expect((await problemsOf(harness)).problems).toHaveLength(0);
  } finally { await harness.lifecycle.dispose(); }
});

test("a timing notice stays due until a matching observer subscribes", async () => {
  live([]);
  const { bb, harness, send } = observerHost({ observerThreads: "" });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database(), stored = unpack((db.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    stored.records.runs = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, workflow_id: 1, event: "push", name: "CI", head_branch: "main", conclusion: "success", created_at: "2026-10-19T10:00:00Z", run_started_at: "2026-10-19T10:00:00Z", updated_at: "2026-10-19T10:10:00Z" }));
    db.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(stored)));
    const pair = { repository: "acme/widgets", workflowId: 1, event: "push" };
    await harness.behavior.callRpc("config.set", { ...pair, key: "minutes", value: 5 });
    const id = (await problemsOf(harness)).problems[0]!.id;
    await signalsPass(harness, 0); expect(sentTo(send)).toHaveLength(0);
    expect(await harness.behavior.callRpc("timingLimit", pair)).toMatchObject({ notified: false });
    await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "subscribe" }, { threadId: "thr_observer" });
    await signalsPass(harness);
    expect(sentTo(send).filter((text) => text.includes(id))).toHaveLength(1);
    expect(await harness.behavior.callRpc("timingLimit", pair)).toMatchObject({ notified: true });
  } finally { await harness.lifecycle.dispose(); }
});

test("timing incident closes when stored run durations recover and opens a new episode on a later breach", async () => {
  live([]);
  const { bb, harness, send } = observerHost({ claimTimeoutHours: 0 });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const db = bb.storage.database(), stored = unpack((db.prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data);
    const write = (minutes: number) => {
      stored.records.runs = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, workflow_id: 1, event: "push", name: "CI", head_branch: "main", conclusion: "success", created_at: "2026-10-19T10:00:00Z", run_started_at: "2026-10-19T10:00:00Z", updated_at: new Date(Date.parse("2026-10-19T10:00:00Z") + minutes * 60_000).toISOString() }));
      db.prepare("UPDATE repository_history SET data = ?").run(compress(JSON.stringify(stored)));
    };
    write(5);
    await harness.behavior.callRpc("config.set", { repository: "acme/widgets", workflowId: 1, event: "push", key: "minutes", value: 10 });
    expect((await problemsOf(harness)).problems).toHaveLength(0);
    await signalsPass(harness, 0);
    write(11); await signalsPass(harness, 301_000);
    const id = (await problemsOf(harness)).problems[0]!.id;
    expect(sentTo(send).filter((text) => text.includes(id))).toHaveLength(1);
    write(9.5); await signalsPass(harness, 301_000);
    expect((await problemsOf(harness)).problems[0]!.id).toBe(id);
    expect(sentTo(send).filter((text) => text.includes(id))).toHaveLength(1);
    write(9); await signalsPass(harness, 301_000);
    expect((await problemsOf(harness)).problems).toHaveLength(0);
    write(11); await signalsPass(harness, 301_000);
    const next = (await problemsOf(harness)).problems[0]!.id;
    expect(next).not.toBe(id);
    expect(sentTo(send).filter((text) => text.includes(next))).toHaveLength(1);
  } finally { await harness.lifecycle.dispose(); }
});

test("Work Board managers follow project and manager changes while manual observers remain subscribed", async () => {
  const scenario = ciScenario();
  let manager = "thr_old";
  const scope = projectsOf();
  Object.assign(scope.projects, { list: vi.fn(async () => [{ id: "proj_widgets", gitRemoteUrl: "https://github.com/acme/widgets.git" }, { id: "proj_other", gitRemoteUrl: "https://github.com/acme/other.git" }]) });
  const { bb, harness, send } = observerHost({ observeWorkBoardManagers: true }, {}, scope, async (args) => ({ status: "assigned", manager: { threadId: args.input.bbProjectId === "proj_widgets" ? manager : "thr_other" } }));
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    manager = "thr_new";
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send, "thr_new")).toHaveLength(2);
    expect(sentTo(send, "thr_old")).toHaveLength(0);
    expect(sentTo(send, "thr_other")).toHaveLength(0);
    expect(sentTo(send, "thr_observer")).toHaveLength(3);
  } finally { await harness.lifecycle.dispose(); }
});

test("manual observers work when Work Board is unavailable", async () => {
  const scenario = ciScenario();
  const scope = projectsOf();
  Object.assign(scope.projects, { list: vi.fn(async () => [{ id: "proj_widgets", gitRemoteUrl: "https://github.com/acme/widgets.git" }]) });
  const { bb, harness, send } = observerHost({ observeWorkBoardManagers: true }, {}, scope, async () => { throw new Error("plugin not installed"); });
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send, "thr_observer")).toHaveLength(3);
  } finally { await harness.lifecycle.dispose(); }
});

test("an observer archived after a pass is removed without receiving further events", async () => {
  const scenario = ciScenario();
  const { bb, harness, send, get } = observerHost();
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    get.mockResolvedValue({ id: "thr_observer", projectId: "proj_widgets", archivedAt: 1 });
    scenario.running = [];
    await signalsPass(harness);
    expect(sentTo(send, "thr_observer")).toHaveLength(1);
    expect(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_manage", { action: "list" }, { threadId: "thr_x" }) as string).observerThreads).toEqual([]);
    expect(harness.inspection.logEntries.some((entry) => entry.message.includes("thr_observer removed") && entry.message.includes("archived"))).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

// --- completed runs while the history load waits for the GitHub budget ---
/** Fills the background share of the rolling hour, as the job backfill would: history loads and backfill wait, live traffic goes on. */
function exhaustBackground(bb: { storage: { database(): ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]> } }) {
  const database = bb.storage.database(), insert = database.prepare("INSERT INTO github_sends (sent, credential, traffic) VALUES (?, ?, 'background')");
  const credential = createHash("sha256").update("system-token").digest("hex");
  database.transaction(() => { for (let index = 0; index < 550; index++) insert.run(Date.now(), credential); })();
}
test("current PR metadata refreshes while the history budget and its gate are exhausted", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    exhaustBackground(bb);
    const normal = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => {
      const url = new URL(input);
      if (url.pathname === "/search/issues" && !url.searchParams.get("q")?.includes("created:")) {
        return url.searchParams.get("q")?.includes("review:none")
          ? Response.json({ total_count: 2, incomplete_results: false, items: [] })
          : Response.json({ total_count: 6, incomplete_results: false });
      }
      return normal(input, options);
    });
    for (const minute of [6, 12]) {
      vi.setSystemTime(new Date(`2026-10-20T12:${minute.toString().padStart(2, "0")}:00Z`));
      fetchMock.mockClear();
      const result = await harness.behavior.callRpc("metrics", { days: 7 }) as { repositories: Metrics[] };
      expect(result.repositories[0]!.pullRequests.value).toBe(6);
      expect(result.repositories[0]!.reviewQueue.total).toBe(2);
      expect(fetchMock.mock.calls.filter(([url]) => url.includes("/search/issues"))).toHaveLength(2);
      expect(await harness.behavior.callRpc("snapshot", { days: 7 })).toMatchObject({ repositories: [{ pullRequests: { value: 6 }, reviewQueue: { total: 2 } }] });
    }
  } finally { await harness.lifecycle.dispose(); }
});

test("current PR freshness starts when the GitHub response arrives", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const normal = fetchMock.getMockImplementation()!;
    const start = Date.parse("2026-10-20T12:00:00Z");
    let value = 14, first = true;
    fetchMock.mockImplementation(async (input, options) => {
      const url = new URL(input), query = url.searchParams.get("q") ?? "";
      if (url.pathname === "/search/issues" && query.includes("is:open") && !query.includes("review:none")) {
        if (first) { first = false; vi.setSystemTime(start + 1000); }
        return Response.json({ total_count: value, incomplete_results: false });
      }
      return normal(input, options);
    });
    const read = async () => (await harness.behavior.callRpc("metrics", { days: 7 }) as { repositories: Metrics[] }).repositories[0]!;
    expect((await read()).pullRequests.value).toBe(14);
    exhaustBackground(bb);
    value = 6;
    vi.setSystemTime(start + 300_200);
    expect((await read()).pullRequests.value).toBe(14);
    vi.setSystemTime(start + 301_500);
    expect((await read()).pullRequests.value).toBe(6);
  } finally { await harness.lifecycle.dispose(); }
});

test("a failed refresh pairs the latest cached PR count with its own load time across ranges", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    const normal = fetchMock.getMockImplementation()!;
    const start = Date.parse("2026-10-20T12:00:00Z");
    let value = 14, failed = false;
    fetchMock.mockImplementation(async (input, options) => {
      const url = new URL(input), query = url.searchParams.get("q") ?? "";
      if (url.pathname === "/search/issues" && query.includes("is:open") && !query.includes("review:none"))
        return failed ? new Response(null, { status: 403 }) : Response.json({ total_count: value, incomplete_results: false });
      return normal(input, options);
    });
    const read = async (days: 7 | 14) => (await harness.behavior.callRpc("metrics", { days }) as { repositories: Metrics[] }).repositories[0]!;
    expect((await read(14)).pullRequests.value).toBe(14);
    vi.setSystemTime(start + 3 * 3_600_000);
    value = 6;
    expect((await read(7)).pullRequests.value).toBe(6);
    vi.setSystemTime(start + 3 * 3_600_000 + 301_000);
    failed = true;
    expect((await read(14)).pullRequests).toMatchObject({ value: 6, detail: carriedDetail("Open now · includes drafts", start + 3 * 3_600_000, true) });
  } finally { await harness.lifecycle.dispose(); }
});

test("failed current PR refresh keeps its load time through five intervals", async () => {
  const { bb, harness } = createFakePluginHost({ settings: { repository: "acme/widgets", importBbRepositories: false } });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const normal = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, options) => {
      const url = new URL(input);
      if (url.pathname === "/search/issues" && !url.searchParams.get("q")?.includes("created:")) return new Response(null, { status: 403 });
      return normal(input, options);
    });
    for (let cycle = 1; cycle <= 5; cycle++) {
      vi.setSystemTime(new Date(Date.parse("2026-10-20T12:00:00Z") + cycle * 301_000));
      const shown = (await harness.behavior.callRpc("metrics", { days: 7 }) as { repositories: Metrics[] }).repositories[0]!;
      expect(shown.pullRequests.detail).toBe(carriedDetail("Open now · includes drafts", Date.parse("2026-10-20T12:00:00Z"), true));
    }
  } finally { await harness.lifecycle.dispose(); }
});

type Shown = { repositories: { ciOutcomes: Record<string, number> | null; refresh?: { state: string; reason: string | null } }[] };
/** A refresh past the refresh interval finds the history load waiting for the live headroom. */
async function expectWaiting(harness: ReturnType<typeof signalsHost>["harness"], days = 7) {
  const shown = (await harness.behavior.callRpc("metrics", { days }) as Shown).repositories[0]!;
  expect(shown.refresh).toMatchObject({ state: "waiting", reason: "live-headroom" });
}
const storedHistoryRow = (bb: { storage: { database(): ReturnType<ReturnType<typeof createFakePluginHost>["bb"]["storage"]["database"]> } }) =>
  unpack((bb.storage.database().prepare("SELECT data FROM repository_history").get() as { data: Buffer }).data) as { coverage: { until: string }; checkedAt: number; records: { runs: { id: number; conclusion: string }[] } };

test("with the background budget spent, runs created after the published cutoff are in the history and found by ref within ten minutes", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  try {
    at("15:05:00");
    add(1, "14:50:00"); finish(1, "success");
    // A matrix run older than any completion listing, with more jobs than one page holds.
    add(5, "14:30:00"); world.manyJobs.add(5);
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await harness.behavior.callRpc("metrics", { days: 3 });
    await onePass(harness);
    const published = storedHistoryRow(bb);
    at("15:11:00");
    exhaustBackground(bb);
    for (const days of [7, 3]) await expectWaiting(harness, days);
    add(2, "15:11:30"); add(4, "15:11:40");
    at("15:12:00");
    await onePass(harness);
    // Run 3 starts and finishes between two polls; run 4 is still going.
    add(3, "15:12:10"); finish(3, "success"); finish(2, "failure"); finish(5, "success");
    at("15:13:00");
    await onePass(harness);
    at("15:17:00");
    await onePass(harness);
    at("15:21:00");
    for (const days of [7, 3] as const) {
      const shown = (await harness.behavior.callRpc("metrics", { days }) as Shown).repositories[0]!;
      expect(shown.refresh?.state).toBe("waiting");
      expect(shown.ciOutcomes).toEqual({ success: 3, failure: 1 });
    }
    expect(storedRuns(bb)).toEqual([[1, "success"], [2, "failure"], [3, "success"], [5, "success"]]);
    // The verified read is where it was: only the completed rows were added.
    expect(storedHistoryRow(bb)).toMatchObject({ checkedAt: published.checkedAt, coverage: published.coverage });
    for (const [id, conclusion] of [[2, "failure"], [3, "success"], [5, "success"]] as const) {
      expect(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: `run:${id}` }) as string)).toMatchObject({ ref: `run:${id}`, facts: { conclusion } });
    }
    expect(harness.inspection.realtimeSignals.some((signal) => signal.channel === "history-changed")).toBe(true);
    // The hour has passed and the budget is back: a verified publication holds one row per run.
    at("16:20:00");
    finish(4, "success");
    await onePass(harness);
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(storedRuns(bb)).toEqual([[1, "success"], [2, "failure"], [3, "success"], [4, "success"], [5, "success"]]);
    expect(Date.parse(storedHistoryRow(bb).coverage.until)).toBeGreaterThan(Date.parse(published.coverage.until));
    expect(world.runs).toHaveLength(5);
  } finally { await harness.lifecycle.dispose(); }
});

test("a later passed run closes the default branch problem and drops the held red line while the history load waits", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness, send } = observerHost({ observerBatchMinutes: 30 });
  type Problems = { repositories: { problems: { id: string }[] }[] };
  const problems = async () => ((await harness.behavior.callRpc("signals", null)) as Problems).repositories[0]!.problems.map((problem) => problem.id);
  try {
    at("14:55:00");
    add(1, "14:50:00"); add(3, "14:51:00");
    Object.assign(world.runs[1]!, { workflow_id: 8, name: "Lint" });
    await plugin(bb);
    await onePass(harness);
    at("14:57:00");
    finish(1, "failure"); finish(3, "failure");
    at("15:05:00");
    await harness.behavior.callRpc("metrics", { days: 7 });
    at("15:06:00");
    await onePass(harness);
    expect(await problems()).toContain("run:main:1");
    const published = storedHistoryRow(bb);
    at("15:11:00");
    exhaustBackground(bb);
    await expectWaiting(harness);
    add(2, "15:11:30"); finish(2, "success");
    at("15:12:00");
    await onePass(harness);
    expect(await problems()).not.toContain("run:main:1");
    expect(await problems()).toContain("run:main:3");
    at("15:40:00");
    await onePass(harness);
    expect(sentTo(send).filter((line) => /red on main/.test(line))).toEqual([expect.stringMatching(/^Lint red on main/)]);
    await expectWaiting(harness);
    expect(storedHistoryRow(bb)).toMatchObject({ checkedAt: published.checkedAt, coverage: published.coverage });
  } finally { await harness.lifecycle.dispose(); }
});

test("a repository added while the background budget is spent shows its confirmed runs before the first history load", async () => {
  const { add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  const problems = async () => ((await harness.behavior.callRpc("signals", null)) as { repositories: { problems: { id: string }[] }[] }).repositories[0]!.problems.map((problem) => problem.id);
  type View = { repositories: { ciOutcomes: Record<string, number> | null; publishedAt?: string | null; ci: { detail: string }; refresh?: { state: string } }[] } | null;
  const read = async (method: "metrics" | "snapshot") => (await harness.behavior.callRpc(method, { days: 7 }) as View)!.repositories[0]!;
  try {
    at("15:05:00");
    await plugin(bb);
    exhaustBackground(bb);
    expect(await read("metrics")).toMatchObject({ ciOutcomes: null, refresh: { state: "catching-up" } });
    expect(await harness.behavior.callRpc("snapshot", { days: 7 })).toBeNull();
    add(1, "15:05:30"); add(2, "15:05:40"); finish(1, "success"); finish(2, "failure");
    at("15:07:00");
    await onePass(harness);
    for (const method of ["metrics", "snapshot"] as const) {
      const shown = await read(method);
      expect(shown).toMatchObject({ ciOutcomes: { success: 1, failure: 1 }, refresh: { state: "catching-up" } });
      expect(shown.ci.detail).toContain("history is still loading");
      expect(shown.publishedAt).toBeUndefined();
    }
    expect(harness.inspection.realtimeSignals.some((signal) => signal.channel === "history-changed")).toBe(true);
    // The failure on the default branch is a problem already, and a later success closes it.
    expect(await problems()).toContain("run:main:2");
    add(3, "15:08:00"); finish(3, "success");
    at("15:12:00");
    await onePass(harness);
    expect(await problems()).not.toContain("run:main:2");
    expect((await read("snapshot")).refresh?.state).toBe("catching-up");
    // Nothing is stored: coverage and check time stay unset until a verified read.
    for (const table of ["repository_history", "dashboard_snapshots"]) expect(bb.storage.database().prepare(`SELECT COUNT(*) AS rows FROM ${table}`).get()).toEqual({ rows: 0 });
  } finally { await harness.lifecycle.dispose(); }
});

test("a short later attempt of an old failed run is found while the history load waits", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  try {
    at("15:05:00");
    add(1, "14:00:00"); finish(1, "failure");
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    exhaustBackground(bb);
    at("15:20:00");
    await onePass(harness);
    // The rerun starts and finishes between two polls and keeps the creation time of the run.
    Object.assign(world.runs[0]!, { run_attempt: 2, conclusion: "success" });
    at("15:28:00");
    await onePass(harness);
    expect(storedRuns(bb)).toEqual([[1, "success"]]);
    expect(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: "run:1" }) as string)).toMatchObject({ facts: { conclusion: "success" } });
  } finally { await harness.lifecycle.dispose(); }
});

test("short later attempts of cancelled, timed-out and startup-failed runs are found while the history load waits", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  try {
    at("15:05:00");
    for (const [id, conclusion] of [[1, "cancelled"], [2, "timed_out"], [3, "startup_failure"], [4, "cancelled"]] as const) { add(id, `14:0${id}:00`); finish(id, conclusion); }
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    at("15:11:00");
    exhaustBackground(bb);
    await expectWaiting(harness);
    at("15:20:00");
    await onePass(harness);
    // Each rerun starts and finishes between two polls; run 4 is not rerun.
    for (const [index, conclusion] of [[0, "failure"], [1, "success"], [2, "success"]] as const) Object.assign(world.runs[index]!, { run_attempt: 2, conclusion });
    at("15:28:00");
    await onePass(harness);
    expect(storedRuns(bb)).toEqual([[1, "failure"], [2, "success"], [3, "success"], [4, "cancelled"]]);
    expect(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: "run:1" }) as string)).toMatchObject({ facts: { conclusion: "failure" } });
  } finally { await harness.lifecycle.dispose(); }
});

test("a short rerun of a timed-out run past its listing's page is found while its problem is open", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  try {
    at("15:05:00");
    add(1, "14:00:00"); finish(1, "timed_out");
    // Another workflow has more newer timeouts than one page holds.
    for (let id = 2; id <= 102; id++) {
      add(id, `14:0${1 + Math.floor(id / 60)}:${String(id % 60).padStart(2, "0")}`); finish(id, "timed_out");
      Object.assign(world.runs.at(-1)!, { workflow_id: 8, name: "Nightly" });
    }
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    at("15:11:00");
    exhaustBackground(bb);
    await expectWaiting(harness);
    at("15:20:00");
    await onePass(harness);
    Object.assign(world.runs[0]!, { run_attempt: 2, conclusion: "success" });
    at("15:28:00");
    await onePass(harness);
    expect(storedRuns(bb)).toContainEqual([1, "success"]);
    expect(JSON.parse(await harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: "run:1" }) as string)).toMatchObject({ facts: { conclusion: "success" } });
  } finally { await harness.lifecycle.dispose(); }
});

test("a run completed after a Today bucket boundary extends the CI range during a pause, not the verified one", async () => {
  const { add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  type Range = { until: string };
  type View = { repositories: { range: Range; ciRange?: Range; ciOutcomes: Record<string, number>; trends: { runs: { value: number | null }[] } }[] };
  try {
    at("15:58:00");
    add(1, "15:00:00"); finish(1, "success");
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    // Today is cut from the stored history: the fixture's commits are older than today.
    await harness.behavior.callRpc("snapshot", { days: 1 });
    await onePass(harness);
    exhaustBackground(bb);
    add(2, "16:01:00"); finish(2, "success");
    at("16:05:00");
    await onePass(harness);
    const shown = (await harness.behavior.callRpc("snapshot", { days: 1 }) as View).repositories[0]!;
    expect(shown.ciOutcomes).toEqual({ success: 2 });
    expect(Date.parse(shown.range.until)).toBeLessThan(Date.parse("2026-10-20T16:00:00Z"));
    expect(shown.ciRange?.until).toBe("2026-10-20T16:01:00.000Z");
    expect(shown.trends.runs.slice(3, 5).map((point) => point.value)).toEqual([1, 1]);
  } finally { await harness.lifecycle.dispose(); }
});

test("Today rolls over during a pause: the new day shows its confirmed runs and keeps the verified read time", async () => {
  const { add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  type View = { repositories: { updatedAt: string; range: { since: string }; pullRequests: { value: number | null }; ciOutcomes: Record<string, number>; refresh?: { state: string } }[] };
  const today = async (method: "metrics" | "snapshot") => (await harness.behavior.callRpc(method, { days: 1 }) as View).repositories[0]!;
  try {
    at("23:50:00");
    add(1, "23:40:00"); finish(1, "success");
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    const before = await today("snapshot");
    expect(before.pullRequests.value).not.toBeNull();
    await onePass(harness);
    at("23:56:00");
    exhaustBackground(bb);
    await expectWaiting(harness);
    add(2, "2026-10-21T00:01:00"); finish(2, "failure");
    at("2026-10-21T00:05:00");
    await onePass(harness);
    for (const method of ["snapshot", "metrics"] as const) {
      expect(await today(method)).toMatchObject({ updatedAt: before.updatedAt, range: { since: "2026-10-21T00:00:00.000Z" }, pullRequests: { value: before.pullRequests.value }, ciOutcomes: { failure: 1 }, refresh: { state: "catching-up" } });
    }
    // Yesterday's stored selection did not take the run of the new day.
    const row = bb.storage.database().prepare("SELECT data FROM dashboard_snapshots WHERE selection LIKE '%calendar-day%'").get() as { data: string };
    expect(JSON.parse(row.data).repositories[0].ciOutcomes).toEqual({ success: 1 });
  } finally { await harness.lifecycle.dispose(); }
});

test("a new token drops the completed runs read with the old one, the ones still in flight too", async () => {
  const { world, add, finish } = hourBoundary();
  const { bb, harness } = signalsHost();
  const ref = async (id: number) => await harness.behavior.callAgentTool("ci_dashboard_metrics", { ref: `run:${id}` }) as string;
  try {
    at("15:05:00");
    await plugin(bb);
    exhaustBackground(bb);
    add(1, "15:05:30"); finish(1, "failure");
    at("15:07:00");
    await onePass(harness);
    expect(await ref(1)).toContain("sha1");
    let release!: () => void;
    world.listingHeld = new Promise((resolve) => { release = resolve; });
    add(2, "15:08:00"); finish(2, "failure");
    at("15:12:00");
    const service = harness.behavior.runService("ci-signals");
    await vi.waitFor(() => expect(world.listingsHeld).toBe(1));
    world.denied = true;
    await harness.behavior.setSettings({ token: "token-without-access" });
    const before = await updatedAt(harness);
    release();
    await vi.waitFor(async () => expect(await updatedAt(harness)).not.toBe(before));
    service.controller.abort(); await service.done;
    expect(await harness.behavior.callRpc("snapshot", { days: 7 })).toBeNull();
    for (const id of [1, 2]) await expect(ref(id)).rejects.toThrow("not known");
  } finally { await harness.lifecycle.dispose(); }
});

test("the observer deployment list is asked at most every five minutes while the known deployment's status is checked on every pass", async () => {
  const scenario = ciScenario();
  scenario.running = [];
  scenario.deployments = [{ id: 31, environment: "staging", sha: "deadbeefcafe", created_at: "2026-10-20T11:59:00Z" }];
  scenario.deploymentStatus = [{ state: "in_progress", created_at: "2026-10-20T11:59:30Z" }];
  const { bb, harness, send } = observerHost();
  const asked = (end: string) => fetchMock.mock.calls.filter(([url]) => new URL(url).pathname.endsWith(end)).length;
  try {
    await plugin(bb);
    await signalsPass(harness, 0);
    await signalsPass(harness);
    await signalsPass(harness);
    expect(asked("/deployments")).toBe(1);
    expect(asked("/deployments/31/statuses")).toBe(3);
    scenario.deploymentStatus = [{ state: "failure", created_at: "2026-10-20T12:03:00Z" }];
    await signalsPass(harness);
    expect(sentTo(send).some((line) => /staging/.test(line))).toBe(true);
    await signalsPass(harness, 301_000);
    expect(asked("/deployments")).toBe(2);
  } finally { await harness.lifecycle.dispose(); }
});

// --- buildTimes.v1: build and queue time from stored attempt totals ---
const commit = (c: string) => c.repeat(40);
const buildRun = (id: number, sha: string, pr: number, over: object = {}) => ({ id, created_at: recent, status: "completed", conclusion: "success", name: "CI", event: "pull_request", workflow_id: 42, head_branch: "feature", head_sha: commit(sha), run_attempt: 1, pull_requests: [{ number: pr }], ...over });
const buildJob = (id: number, created: number, started: number, ended: number) => {
  const time = (minute: number) => new Date(Date.parse("2026-10-19T11:00:00Z") + minute * 60_000).toISOString();
  return { id, name: "Unit tests", status: "completed", conclusion: "success", created_at: time(created), started_at: time(started), completed_at: time(ended), labels: ["self-hosted"], runner_name: "runner-1", runner_group_name: null, steps: [] };
};
type BuildAnswer = { repository: string; checkedAt: string | null; stale: boolean; coveredSince: string | null; items: { ref: string; status: string; buildMs: number | null; queueMs: number | null; reruns: number | null; measuredAttempts: number; missingAttempts: number }[] };
function buildWorld(runs: ReturnType<typeof buildRun>[]) {
  const world = { runs, queued: [] as object[], moreLiveJobs: false, jobs: { "1/1": [buildJob(11, 0, 1, 10)], "2/1": [buildJob(21, 5, 7, 20)] } as Record<string, object[]> };
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input: string, options?: RequestInit) => {
    const url = new URL(input), status = url.searchParams.get("status");
    const path = url.pathname.replace("/repos/acme/widgets/actions/runs", "");
    let found: RegExpMatchArray | null;
    if (path === "") {
      if (status === "queued" || status === "in_progress") return Response.json({ workflow_runs: status === "queued" ? world.queued : [] });
      const [since = -Infinity, until = Infinity] = url.searchParams.get("created")?.split("..").map(Date.parse) ?? [];
      const listed = world.runs.filter((run) => Date.parse(run.created_at) >= since && Date.parse(run.created_at) <= until && (!status || status === "completed" || run.conclusion === status));
      return Response.json({ total_count: listed.length, workflow_runs: listed });
    }
    if ((found = path.match(/^\/(\d+)\/attempts\/(\d+)\/jobs$/))) {
      const jobs = world.jobs[`${found[1]}/${found[2]}`] ?? [];
      return Response.json({ total_count: jobs.length, jobs });
    }
    if (/^\/\d+\/jobs$/.test(path)) return Response.json({ jobs: [] }, world.moreLiveJobs ? { headers: { link: '<https://api.github.com/next>; rel="next"' } } : undefined);
    if (url.pathname.endsWith("/annotations")) return Response.json([]);
    return normal(input, options);
  });
  const buildTimes = async (harness: ReturnType<typeof signalsHost>["harness"], ...refs: string[]) => await harness.behavior.callRpc("buildTimes.v1", { repository: "ACME/widgets", refs }) as BuildAnswer;
  return { world, buildTimes };
}

test("buildTimes.v1 answers from stored totals without GitHub requests and says when they are stale", async () => {
  const { buildTimes } = buildWorld([buildRun(1, "a", 7), buildRun(2, "b", 7)]);
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    expect(await buildTimes(harness, "pr:7")).toMatchObject({ checkedAt: null, stale: true, coveredSince: null, items: [{ status: "none", buildMs: null }] });
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(await buildTimes(harness, "pr:7")).toMatchObject({ checkedAt: null, stale: true, items: [{ status: "none", missingAttempts: 2 }] });
    await onePass(harness);
    fetchMock.mockClear();
    const answer = await buildTimes(harness, "pr:7", `sha:${commit("b")}`);
    expect(answer).toMatchObject({ repository: "acme/widgets", stale: false, checkedAt: expect.any(String), coveredSince: expect.any(String), items: [
      { ref: "pr:7", status: "complete", buildMs: 20 * 60_000, queueMs: 3 * 60_000, reruns: 0, measuredAttempts: 2, missingAttempts: 0 },
      { ref: `sha:${commit("b")}`, status: "complete", buildMs: 15 * 60_000, queueMs: 2 * 60_000 },
    ] });
    bb.storage.database().prepare("UPDATE ci_attempt_coverage SET stale_windows = 1").run();
    expect((await buildTimes(harness, "pr:7")).stale).toBe(true);
    bb.storage.database().prepare("UPDATE ci_attempt_coverage SET stale_windows = 0").run();
    vi.setSystemTime(new Date(Date.now() + 11 * 60_000));
    expect((await buildTimes(harness, "pr:7")).stale).toBe(true);
    await expect(harness.behavior.callRpc("buildTimes.v1", { repository: "acme/unknown", refs: ["pr:7"] })).rejects.toThrow("not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { await harness.lifecycle.dispose(); }
});

test("buildTimes.v1 is stale after a live poll whose job listing GitHub cut", async () => {
  const { world, buildTimes } = buildWorld([buildRun(1, "a", 7)]);
  const { bb, harness } = signalsHost();
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    expect((await buildTimes(harness, "pr:7")).stale).toBe(false);
    // One page of runs, more than one of its jobs.
    world.queued = [{ ...world.runs[0], status: "queued", conclusion: null, run_attempt: 2 }];
    world.moreLiveJobs = true;
    vi.setSystemTime(new Date(Date.now() + 61_000));
    await onePass(harness);
    expect((await buildTimes(harness, "pr:7")).stale).toBe(true);
  } finally { await harness.lifecycle.dispose(); }
});

test("buildTimes.v1 marks attempts that the live poll or the history know and no totals cover", async () => {
  const deferred = buildRun(3, "c", 9, { name: "Verification", conclusion: "failure", run_attempt: 2 });
  const { world, buildTimes } = buildWorld([buildRun(1, "a", 7), buildRun(2, "b", 8), deferred]);
  world.jobs["3/2"] = [{ id: 32, name: "Gate", conclusion: "failure", steps: [{ name: "Draft guard", conclusion: "failure" }] }];
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, draftWorkflow: "Verification", draftJob: "Gate", draftStep: "Draft guard" } });
  const item = async (ref: string) => (await buildTimes(harness, ref)).items[0];
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    expect([await item("pr:7"), await item("pr:8")]).toMatchObject([{ status: "complete" }, { status: "complete" }]);
    // The deferral is about attempt 2 alone: attempt 1 was never collected and stays missing.
    expect(await item("pr:9")).toMatchObject({ status: "none", reruns: null, measuredAttempts: 0, missingAttempts: 1 });

    // A queued rerun with no jobs yet.
    world.queued = [{ ...world.runs[1], status: "queued", conclusion: null, run_attempt: 2 }];
    vi.setSystemTime(new Date(Date.now() + 61_000));
    await onePass(harness);
    expect(await item("pr:8")).toMatchObject({ status: "partial", buildMs: 15 * 60_000, reruns: 1, measuredAttempts: 1, missingAttempts: 1 });

    // A run confirmed by the poll after the last history load.
    world.queued = [];
    vi.setSystemTime(new Date(Date.now() + 301_000));
    world.runs.push(buildRun(4, "d", 7, { created_at: new Date(Date.now() - 120_000).toISOString() }));
    world.jobs["4/1"] = [buildJob(41, 30, 31, 35)];
    await onePass(harness);
    expect(await item("pr:7")).toMatchObject({ status: "partial", buildMs: 10 * 60_000, measuredAttempts: 1, missingAttempts: 1 });
    await harness.behavior.callRpc("metrics", { days: 7 });
    vi.setSystemTime(new Date(Date.now() + 301_000));
    await onePass(harness);
    expect(await item("pr:7")).toMatchObject({ status: "complete", buildMs: 15 * 60_000, queueMs: 2 * 60_000, measuredAttempts: 2 });
  } finally { await harness.lifecycle.dispose(); }
});

test("buildTimes.v1 keeps a draft-deferred attempt out after the completed poll lists it again and its jobs are stored", async () => {
  // Recent enough for the completed listing to hold it at every poll below.
  const run = buildRun(1, "a", 7, { name: "Verification", created_at: new Date(Date.now() - 8 * 60_000).toISOString() });
  const { world, buildTimes } = buildWorld([run]);
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, draftWorkflow: "Verification", draftJob: "Gate", draftStep: "Draft guard" } });
  const item = async () => (await buildTimes(harness, "pr:7")).items[0];
  const counted = { status: "complete", buildMs: 10 * 60_000, queueMs: 60_000, reruns: 0, measuredAttempts: 1, missingAttempts: 0 };
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    expect(await item()).toMatchObject(counted);
    // The rerun is a draft deferral, and the history is what says so.
    Object.assign(run, { run_attempt: 2, conclusion: "failure" });
    world.jobs["1/2"] = [{ ...buildJob(12, 20, 21, 23), name: "Gate", conclusion: "failure", steps: [{ name: "Draft guard", conclusion: "failure" }] }];
    vi.setSystemTime(new Date(Date.now() + 301_000));
    await harness.behavior.callRpc("metrics", { selection: { days: 7 }, force: true });
    expect(await item()).toMatchObject(counted);
    vi.setSystemTime(new Date(Date.now() + 301_000));
    await onePass(harness);
    await onePass(harness);
    expect(bb.storage.database().prepare("SELECT measured FROM ci_attempt_times WHERE attempt = 2").get()).toEqual({ measured: 1 });
    expect(await item()).toMatchObject(counted);
    // Turning the rule off does not return the dropped attempt, and neither does a successful rerun under it.
    await harness.behavior.setSettings({ draftWorkflow: "" });
    await harness.behavior.callRpc("metrics", { days: 7 });
    expect(await item()).toMatchObject(counted);
    Object.assign(run, { run_attempt: 3, conclusion: "success" });
    world.jobs["1/3"] = [buildJob(13, 40, 41, 45)];
    vi.setSystemTime(new Date(Date.now() + 301_000));
    await onePass(harness);
    await onePass(harness);
    const rerun = { status: "complete", buildMs: 15 * 60_000, queueMs: 2 * 60_000, reruns: 1, measuredAttempts: 2, missingAttempts: 0 };
    expect(await item()).toMatchObject(rerun);
    await harness.behavior.setSettings({ draftWorkflow: "Verification" });
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    expect(await item()).toMatchObject(rerun);
  } finally { await harness.lifecycle.dispose(); }
});

test("a draft deferral confirmed by a cached load reaches build times", async () => {
  const run = buildRun(1, "a", 7, { name: "Verification", created_at: new Date(Date.now() - 8 * 60_000).toISOString() });
  const { world, buildTimes } = buildWorld([run]);
  // A long refresh interval keeps the stored history fresh: the second view is served from it.
  const { bb, harness } = createFakePluginHost({ pluginId: "ci-dashboard", settings: { repository: "acme/widgets", importBbRepositories: false, refreshSeconds: 3600, draftWorkflow: "Verification", draftJob: "Gate", draftStep: "Draft guard" } });
  const item = async () => (await buildTimes(harness, "pr:7")).items[0];
  try {
    await plugin(bb);
    await harness.behavior.callRpc("metrics", { days: 7 });
    await onePass(harness);
    Object.assign(run, { run_attempt: 2, conclusion: "failure" });
    world.jobs["1/2"] = [{ ...buildJob(12, 20, 21, 23), name: "Gate", conclusion: "failure", steps: [{ name: "Draft guard", conclusion: "failure" }] }];
    vi.setSystemTime(new Date(Date.now() + 301_000));
    await onePass(harness);
    await onePass(harness);
    // The poll has written the rerun into the history; nothing has said yet that it is a deferral.
    expect(await item()).toMatchObject({ reruns: 1, measuredAttempts: 2 });
    const coveredUntil = () => bb.storage.database().prepare("SELECT until FROM ci_attempt_coverage").get();
    const before = coveredUntil();
    await harness.behavior.callRpc("metrics", { days: 1 });
    await vi.waitFor(async () => expect(await item()).toMatchObject({ status: "complete", buildMs: 10 * 60_000, queueMs: 60_000, reruns: 0, measuredAttempts: 1, missingAttempts: 0 }));
    expect(coveredUntil()).toEqual(before);
  } finally { await harness.lifecycle.dispose(); }
});
