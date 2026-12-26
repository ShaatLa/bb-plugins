import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { initializeTasksSchema } from "../db/schema";
import { judgeCommit } from "./commit-watch";
import { createGithubClient } from "./github";
import { CACHE_BODY_BYTES, CACHE_MAX_AGE, createGithubHttpCache } from "./http-cache";
import { gitSyncConfigSchema } from "../shared/git-sync";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map(host => host.harness.dispose())); });
const SHA = "a".repeat(40);
const repo = "example/service";
const pull = (number = 1, title = "Change the sample") => ({
  number, title, body: "Markdown stays out of SQLite", node_id: `PR_${number}`, html_url: `https://github.com/${repo}/pull/${number}`,
  state: "closed", draft: false, merge_commit_sha: null, mergeable: true, mergeable_state: "clean", updated_at: "2026-10-25T12:00:00.000Z",
  created_at: "2026-10-24T12:00:00.000Z", additions: 12, deletions: 3, changed_files: 2,
  head: { sha: SHA, ref: "topic" }, base: { ref: "main", sha: SHA, repo: { id: 1, full_name: repo } },
});
const githubVary = "Accept, Authorization, Cookie, X-GitHub-OTP, Accept-Encoding, Accept, X-Requested-With";
const ok = (body: unknown, etag = '"v1"', extra: HeadersInit = {}) =>
  Response.json(body, { headers: { etag, vary: githubVary, "x-ratelimit-remaining": "4999", "x-ratelimit-reset": String(Date.now() / 1000 + 300), ...Object.fromEntries(new Headers(extra)) } });
function fixture() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  const db = host.bb.storage.database();
  initializeTasksSchema(db);
  const disk = createGithubHttpCache(db);
  const client = (fetcher: typeof fetch, token = "test-token", persistent = true) => createGithubClient({
    token: async () => token, fetcher: (target, init) => {
      expect(new Headers(init?.headers).has("X-GitHub-OTP")).toBe(false);
      return fetcher(target, init);
    }, signal: new AbortController().signal, ...(persistent ? { persistentCache: disk } : {}),
  });
  return { db, disk, client };
}
const conditional = (init?: RequestInit) => new Headers(init?.headers).get("If-None-Match");

it("replays pull, check-run, status and workflow pages after a client restart with fewer debits", async () => {
  const { db, client } = fixture();
  const config = gitSyncConfigSchema.parse({});
  const counter = { free: 0 };
  const fetcher: typeof fetch = async (target, init) => {
    expect(new Headers(init?.headers).has("X-GitHub-OTP")).toBe(false);
    const url = new URL(String(target));
    if (conditional(init)) {
      expect(conditional(init)).toBe('"v1"');
      counter.free++;
      return new Response(null, { status: 304, headers: ok({}).headers });
    }
    const match = /\/pulls\/(\d+)$/.exec(url.pathname);
    if (match) return ok(pull(Number(match[1])));
    if (url.pathname.endsWith("/pulls")) return ok([pull()]);
    if (url.pathname.endsWith("/check-runs")) {
      const first = {
        id: 42, name: "test", head_sha: SHA, status: "completed", conclusion: "success",
        html_url: null, started_at: null, completed_at: null, app: null, check_suite: { id: 1 },
      };
      return ok({ check_runs: url.searchParams.get("page") === "1"
        ? Array.from({ length: 100 }, (_, id) => ({ ...first, id }))
        : [{ ...first, id: 101, name: "second page" }] });
    }
    if (url.pathname.endsWith("/statuses")) return ok([{ id: 1, context: "build", state: "success", target_url: null }]);
    if (url.pathname.endsWith("/actions/runs")) return ok({ total_count: 0, workflow_runs: [] });
    if (url.pathname === `/repos/${repo}`) return ok({ default_branch: "main" });
    return new Response("Not found", { status: 404 });
  };
  const run = async (persistent: boolean) => {
    const github = client(fetcher, "test-token", persistent);
    const listed = await github.discover(repo, 90);
    const snapshot = await github.snapshot(repo, 1, config);
    const workflow = (await github.commitState(repo, SHA, [])).runs;
    return { listed: listed.map(item => item.number), checks: snapshot.checks.map(item => item.name), workflow, debits: github.quota.take().debits };
  };
  const baseline = await run(false);
  const cold = await run(true);
  const restarted = await run(true);
  expect(cold).toEqual(baseline);
  expect(restarted).toEqual({ ...baseline, debits: baseline.debits - counter.free });
  expect(restarted.checks).toEqual(["test", "second page", "build"]);
  expect(counter.free).toBe(7);
  const rows = db.prepare<[], { body: string; etag: string }>("SELECT body, etag FROM github_rest_cache").all();
  expect(rows).toHaveLength(7);
  expect(rows.every(row => row.etag === '"v1"' && row.body.length > 2)).toBe(true);
  expect(rows.every(row => !row.body.includes("Markdown stays out"))).toBe(true);
});

it("separates credentials, resource URLs and the full reference-text representation", async () => {
  const { db, client } = fixture();
  const config = gitSyncConfigSchema.parse({});
  const fetcher = vi.fn<typeof fetch>(async (target, init) => {
    const path = new URL(String(target)).pathname;
    if (conditional(init)) return new Response(null, { status: 304, headers: ok({}).headers });
    const match = /\/pulls\/(\d+)$/.exec(path);
    if (match) return ok(pull(Number(match[1])));
    if (path.endsWith("check-runs")) return ok({ check_runs: [] });
    if (path.endsWith("statuses")) return ok([]);
    return new Response("Not found", { status: 404 });
  });
  await client(fetcher).snapshot(repo, 1, config);
  await expect(client(fetcher).referenceText(repo, 1)).resolves.toContain("Markdown stays out");
  expect(conditional(fetcher.mock.calls.at(-1)?.[1])).toBeNull();
  fetcher.mockClear();
  await client(fetcher, "rotated-token").snapshot(repo, 1, config);
  expect(conditional(fetcher.mock.calls[0]?.[1])).toBeNull();
  fetcher.mockClear();
  await client(fetcher).snapshot(repo, 2, config);
  expect(conditional(fetcher.mock.calls[0]?.[1])).toBeNull();
  expect(db.prepare<[], { body: string }>("SELECT body FROM github_rest_cache").all().every(row => !row.body.includes("Markdown stays out"))).toBe(true);
});

const checkRun = { id: 2, name: "Build", head_sha: SHA, status: "completed", conclusion: "success", html_url: null, started_at: null, completed_at: null, app: null, check_suite: { id: 1 } };
const checkRuns = (extra: HeadersInit = {}) => ok({ check_runs: [checkRun] }, '"v1"', extra);
const commit = (github: ReturnType<ReturnType<typeof fixture>["client"]>) => github.commitState(repo, SHA, ["Build"]);
/** Answers the check runs with `first` and the statuses with an unchanged empty page. */
const commitFetcher = (first: typeof fetch): typeof fetch => async (target, init) =>
  new URL(String(target)).pathname.endsWith("/check-runs") ? first(target, init)
    : conditional(init) ? new Response(null, { status: 304, headers: ok({}).headers }) : ok([]);

it("retries an orphan 304 once without a validator and never forwards one over a redirect", async () => {
  const { db, client } = fixture();
  const rows = () => db.prepare<[], { n: number }>("SELECT count(*) AS n FROM github_rest_cache").get()!.n;
  await commit(client(commitFetcher(async () => checkRuns())));
  expect(rows()).toBe(2);
  const redirect = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: `/repos/${repo}/commits/${SHA}/check-runs?page=1` } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(checkRuns());
  const github = client(commitFetcher(redirect));
  await expect(commit(github)).resolves.toMatchObject({ checks: [{ name: "Build" }] });
  expect(redirect.mock.calls.map(([, init]) => conditional(init))).toEqual(['"v1"', null, null]);
  expect(github.quota.take().debits).toBe(3);
  // The redirected page is dropped; the statuses page stays.
  expect(rows()).toBe(1);
  const unavailable = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 304 }));
  await expect(commit(client(unavailable))).rejects.toThrow("304 without a cached response");
  expect(unavailable).toHaveBeenCalledTimes(2);
});

it("never replays a status body saved without the ids a commit result is told apart by", async () => {
  const { db, client } = fixture();
  const fetcher = vi.fn<typeof fetch>(async (target, init) => {
    if (conditional(init)) return new Response(null, { status: 304, headers: ok({}).headers });
    const path = new URL(String(target)).pathname;
    if (path.endsWith("check-runs")) return ok({ check_runs: [] });
    if (path.endsWith("statuses")) return ok([{ id: 7, context: "gate", state: "success", target_url: null }]);
    return new Response("Not found", { status: 404 });
  });
  const first = judgeCommit(await client(fetcher).commitState(repo, SHA, ["gate"]));
  // What a release that did not read ids saved.
  expect(db.prepare("UPDATE github_rest_cache SET body = ? WHERE body LIKE '%gate%'")
    .run(JSON.stringify([{ context: "gate", state: "success", target_url: null }])).changes).toBe(1);
  const again = await client(fetcher).commitState(repo, SHA, ["gate"]);
  expect(again.checks).toMatchObject([{ name: "gate", state: "passed", id: 7 }]);
  // The same status is the same result, so it is not told twice.
  expect(judgeCommit(again)).toEqual(first);
});

it("never replays a check-run body saved without the suite that keeps same-named checks apart", async () => {
  const { db, client } = fixture();
  const run = { id: 3, name: "gate", head_sha: SHA, status: "completed", conclusion: "success", html_url: null, started_at: null, completed_at: null, app: null };
  const fetcher = vi.fn<typeof fetch>(async (target, init) => {
    if (conditional(init)) return new Response(null, { status: 304, headers: ok({}).headers });
    return new URL(String(target)).pathname.endsWith("check-runs") ? ok({ check_runs: [{ ...run, check_suite: { id: 9 } }] }) : ok([]);
  });
  await client(fetcher).commitState(repo, SHA, ["gate"]);
  expect(db.prepare("UPDATE github_rest_cache SET body = ? WHERE body LIKE '%gate%'").run(JSON.stringify({ check_runs: [run] })).changes).toBe(1);
  fetcher.mockClear();
  await client(fetcher).commitState(repo, SHA, ["gate"]);
  const checkRuns = fetcher.mock.calls.find(([target]) => String(target).includes("check-runs"))!;
  expect(conditional(checkRuns[1])).toBeNull();
});

it("drops corrupt or expired pairs and persists neither oversized bodies nor unsupported variants", async () => {
  const { db, disk, client } = fixture();
  const config = gitSyncConfigSchema.parse({});
  const responses: typeof fetch = async (target, init) => {
    const path = new URL(String(target)).pathname;
    expect(conditional(init)).toBeNull();
    if (path.endsWith("/pulls/1")) return ok(pull());
    if (path.endsWith("check-runs")) return ok({ check_runs: [] }, '"x"', { vary: "*" });
    if (path.endsWith("statuses")) return ok([{ id: 1, context: "x".repeat(CACHE_BODY_BYTES), state: "success", target_url: null }]);
    return new Response("Not found", { status: 404 });
  };
  await client(responses).snapshot(repo, 1, config);
  expect(db.prepare("SELECT key FROM github_rest_cache").all()).toHaveLength(1);
  db.prepare("UPDATE github_rest_cache SET body = 'broken'").run();
  await client(responses).snapshot(repo, 1, config);
  db.prepare("UPDATE github_rest_cache SET validated_at = ?").run(Date.now() - CACHE_MAX_AGE - 1);
  await client(responses).snapshot(repo, 1, config);
  const now = Date.now();
  db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 4096)
    INSERT INTO github_rest_cache SELECT 'seed-' || i, 'g', '"e"', '{}', 2, ${now - 50}, ${now - 50} FROM n
  `);
  disk.replace("latest", undefined, { etag: '"active"', body: "{}" }, now);
  expect(db.prepare<[], { n: number }>("SELECT count(*) AS n FROM github_rest_cache").get()?.n).toBe(4096);
  expect(disk.load("latest")?.etag).toBe('"active"');
  const stale = disk.load("latest")!;
  disk.replace("latest", stale.generation, { etag: '"new"', body: "{}" }, now + 1);
  disk.renew("latest", stale.generation, now + 2);
  disk.replace("latest", stale.generation, { etag: '"late"', body: "{}" }, now + 2);
  expect(disk.load("latest")).toMatchObject({ etag: '"new"', validatedAt: now + 1 });
});


it.each([
  ["no-store", { "cache-control": "private, no-store" }],
  ["unknown Vary", { vary: `${githubVary}, X-Unknown` }],
])("rejects and evicts responses with %s", async (_name, extra) => {
  const { db, client } = fixture();
  // Only the check-run page is counted: the statuses page beside it stays cacheable.
  const rows = () => db.prepare("SELECT key FROM github_rest_cache WHERE body LIKE '%check_runs%'").all();
  await commit(client(commitFetcher(async () => checkRuns(extra))));
  expect(rows()).toHaveLength(0);
  await commit(client(commitFetcher(async () => checkRuns())));
  expect(rows()).toHaveLength(1);
  await commit(client(commitFetcher(async (_target, init) => {
    expect(conditional(init)).toBe('"v1"');
    expect(new Headers(init?.headers).has("X-GitHub-OTP")).toBe(false);
    return new Response(null, { status: 304, headers: ok({}, '"v1"', extra).headers });
  })));
  expect(rows()).toHaveLength(0);
});

it("never replays a pull body saved without the open time and size", async () => {
  const { db, client } = fixture();
  const config = gitSyncConfigSchema.parse({});
  const pulls: (string | null)[] = [];
  const fetcher: typeof fetch = async (target, init) => {
    const path = new URL(String(target)).pathname;
    if (path.endsWith("/pulls/1")) pulls.push(conditional(init));
    if (conditional(init)) return new Response(null, { status: 304, headers: ok({}).headers });
    if (path.endsWith("/pulls/1")) return ok(pull());
    if (path.endsWith("check-runs")) return ok({ check_runs: [] });
    if (path.endsWith("statuses")) return ok([]);
    return new Response("Not found", { status: 404 });
  };
  const read = () => client(fetcher).snapshot(repo, 1, config);
  await read();
  // What a release that did not read these fields saved.
  const { created_at, additions, deletions, changed_files, ...old } = pull();
  expect(db.prepare("UPDATE github_rest_cache SET body = ? WHERE body LIKE '%PR_1%'").run(JSON.stringify(old)).changes).toBe(1);
  pulls.length = 0;
  expect(await read()).toMatchObject({ openedAt: created_at, additions, deletions, changedFiles: changed_files });
  expect(pulls).toEqual([null]);
  expect(await read()).toMatchObject({ openedAt: created_at, changedFiles: changed_files });
  expect(pulls).toEqual([null, '"v1"']);
});

it("never revalidates a pull response saved without the default branch", async () => {
  const { db, client } = fixture();
  const config = gitSyncConfigSchema.parse({ requiredChecks: ["gate"] });
  let base = "main";
  const pulls: (string | null)[] = [];
  const fetcher: typeof fetch = async (target, init) => {
    const path = new URL(String(target)).pathname;
    if (path.endsWith("/pulls/1")) {
      pulls.push(conditional(init));
      if (conditional(init)) return new Response(null, { status: 304, headers: ok({}).headers });
      return ok({ ...pull(), base: { ...pull().base, ref: base, repo: { ...pull().base.repo, default_branch: "main" } } });
    }
    if (path.endsWith("check-runs")) return Response.json({ check_runs: [] });
    if (path.endsWith("statuses")) return Response.json([{ id: 1, context: "build", state: "success", target_url: null }]);
    if (path.includes("/rules/branches/")) return Response.json([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }]);
    return new Response("Not found", { status: 404 });
  };
  const key = (version: number) => createHash("sha256").update(JSON.stringify([
    "work-board-github-rest", version, true, createHash("sha256").update("test-token").digest("hex"),
    `https://api.github.com/repos/${repo}/pulls/1`, "application/vnd.github+json", "2022-11-28", "bb-work-board", "identity", false,
  ])).digest("hex");
  const required = async () => (await client(fetcher).snapshot(repo, 1, config)).checks.filter(check => check.required).map(check => check.name);
  for (const [ref, names] of [["release/next", ["build"]], ["main", ["gate"]]] as const) {
    base = ref;
    await required();
    // What the version 1 projection saved: the same response without the default branch.
    const old = JSON.stringify({ ...pull(), base: { ...pull().base, ref } });
    expect(db.prepare("UPDATE github_rest_cache SET key = ?, body = ? WHERE key = ?").run(key(1), old, key(2)).changes).toBe(1);
    pulls.length = 0;
    expect(await required()).toEqual(names);
    expect(pulls).toEqual([null]);
    db.prepare("DELETE FROM github_rest_cache").run();
  }
});
