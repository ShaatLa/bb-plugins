import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerTasksCli } from "../cli";
import { gitSyncService } from "./service";
import { gitSyncConfigSchema } from "../shared/git-sync";

/**
 * The `pr wait` contract an agent relies on: arguments, stdout, stderr, JSON, exit codes 0-3 and the requests sent. It imports nothing
 * of the request accounting, so the same file runs unchanged on a commit without it, and with the log sink working, throwing or rejecting.
 */
const REPO = "example/service", A = "a".repeat(40), B = "b".repeat(40);
const T0 = Date.parse("2026-11-11T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const PR = `/repos/${REPO}/pulls/7`;
const CHECKS = `/repos/${REPO}/commits/${A}/check-runs?filter=latest&per_page=100&page=1`;
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); delete process.env.GH_TOKEN; });

const check = (conclusion: string) => ({ check_runs: [{ id: 1, name: "CI complete", head_sha: A, status: "completed", conclusion, html_url: null, started_at: iso(T0 + 60_000), completed_at: iso(T0 + 90_000), app: { id: 15368, slug: "github-actions" } }] });
function routes(conclusion: string, withPr = true): Record<string, unknown> {
  return {
    ...(withPr ? { [PR]: { number: 7, node_id: "PR_1", html_url: `https://github.com/${REPO}/pull/7`, title: "T", state: "open", draft: false, updated_at: iso(T0), mergeable_state: "clean", head: { sha: A }, base: { ref: "main", sha: B, repo: { full_name: REPO, id: 1 } } } } : {}),
    [CHECKS]: check(conclusion),
    [`/repos/${REPO}/commits/${A}/statuses?per_page=100&page=1`]: [],
    [`/repos/${REPO}/rules/branches/main?per_page=100&page=1`]: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI complete" }] } }],
    [`/repos/${REPO}/actions/runs?head_sha=${A}&per_page=100`]: { workflow_runs: [{ id: 3, workflow_id: 1, name: "CI", head_sha: A, head_branch: "x", event: "pull_request", status: "completed", conclusion, html_url: `https://github.com/${REPO}/actions/runs/3`, created_at: iso(T0 + 10_000), head_repository: { id: 1 } }] },
    [`/repos/${REPO}/issues/7/events?per_page=100&page=1`]: [],
  };
}
const READ_ALL = [PR, CHECKS, `/repos/${REPO}/commits/${A}/statuses?per_page=100&page=1`, `/repos/${REPO}/branches/main/protection/required_status_checks`, `/repos/${REPO}/rules/branches/main?per_page=100&page=1`, `/repos/${REPO}/actions/runs?head_sha=${A}&per_page=100`, `/repos/${REPO}/issues/7/events?per_page=100&page=1`];

const SCENARIOS = [
  { name: "green", table: routes("success"), exitCode: 0, verdict: "green", sha: A, message: "green: 1 required check passed (CI complete)", failed: [], calls: READ_ALL },
  { name: "red", table: routes("failure"), exitCode: 1, verdict: "red", sha: A, message: "red: required checks failed: CI complete", failed: ["CI complete"], calls: READ_ALL },
  { name: "cancelled", table: routes("cancelled"), exitCode: 2, verdict: "cancelled", sha: A, message: "cancelled: CI complete", failed: [], calls: READ_ALL },
  { name: "no verdict", table: routes("success", false), exitCode: 3, verdict: "no-verdict", sha: "", message: "GitHub cannot read this PR (HTTP 404): check the URL and the server's gh login", failed: [], calls: [PR] },
];
const SINKS = ["works", "throws", "rejects"] as const;

async function run(table: Record<string, unknown>, sink: (typeof SINKS)[number], json: boolean) {
  const host = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(host.bb);
  const service = gitSyncService(host.bb, store, { discover: async () => [], referenceText: async () => "", snapshot: async () => { throw new Error("not used"); } } as never);
  registerTasksApi(host.bb, store);
  const project = store.tasks.createProject({ name: "One", prefix: "ONE", color: "blue" });
  await service.handlers.setGitSyncConfig({ projectId: project.id, config: gitSyncConfigSchema.parse({ repositories: [REPO], titleDiscovery: false }) });
  registerTasksCli(host.bb, store, { status: "ok" } as never);
  const calls: string[] = [];
  process.env.GH_TOKEN = "token-example";
  vi.stubGlobal("fetch", async (url: string) => {
    const path = url.replace("https://api.github.com", "");
    calls.push(path);
    return path in table ? new Response(JSON.stringify(table[path]), { status: 200, headers: { "content-type": "application/json" } }) : new Response("{}", { status: 404 });
  });
  if (sink === "throws") vi.spyOn(host.bb.log, "info").mockImplementation(() => { throw new Error("log unavailable"); });
  if (sink === "rejects") vi.spyOn(host.bb.log, "info").mockImplementation((() => Promise.reject(new Error("log unavailable"))) as never);
  const result = await host.harness.runCli(["pr", "wait", "--url", `https://github.com/${REPO}/pull/7`, ...(json ? ["--json"] : [])]);
  await host.harness.dispose();
  return { result, calls };
}

describe("pr wait contract", () => {
  for (const scenario of SCENARIOS) for (const sink of SINKS) it(`${scenario.name}: same output, exit code and requests with a log sink that ${sink}`, async () => {
    const text = await run(scenario.table, sink, false);
    expect(text.result.exitCode).toBe(scenario.exitCode);
    expect(text.result.stderr).toBe("");
    expect(text.result.stdout).toBe(`${REPO}#7 at ${scenario.sha || "unknown head"} (from the PR head), waited 0 min\n${scenario.message}`);
    expect(text.calls).toEqual(scenario.calls);
    const json = await run(scenario.table, sink, true);
    expect(json.result.exitCode).toBe(scenario.exitCode);
    expect(json.result.stderr).toBe("");
    const { waitedMs, ...body } = JSON.parse(json.result.stdout);
    expect(typeof waitedMs).toBe("number");
    expect(body).toEqual({ url: `https://github.com/${REPO}/pull/7`, repository: REPO, number: 7, sha: scenario.sha, shaFrom: "the PR head", verdict: scenario.verdict, exitCode: scenario.exitCode, message: scenario.message, failed: scenario.failed, ignored: [] });
    expect(json.calls).toEqual(scenario.calls);
  });
});
