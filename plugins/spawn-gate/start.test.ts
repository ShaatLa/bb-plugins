import { createActiveCardLedger } from "./active-card-ledger";
import { createOperatorClose } from "./active-card-operator-close";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerGateCli } from "./cli";
import { createMetrics } from "./metrics";
import { assessPace } from "./pace";
import { type ProcessSource, type ResolveProcessSource } from "./process-source";
import { builderEnvironment, createStart, startV2 } from "./start";
import type { StaffedLaunch } from "./staffed-launch";
import { createStaffing, StaffingRefusal } from "./staffing";
import { createStaffingV2 } from "./staffing-v2";
import { bindingV2 } from "./staffing-v2-wire";
import { createQuotaHoldNotices } from "./quota-hold-notices";
import { workBoardBuilderPath } from "./work-board";

const oldRoleCatalog = () => Object.assign(
  new Error("HTTP 500: Unknown setting sessionRoles; known: autoArchiveAfterDays, strictPlanning, planning"),
  { code: "handler_error" },
);
const roleCatalog = (...roles: string[]) => ({
  projectId: "tracker_example",
  values: { sessionRoles: roles.map(key => ({ key, label: key })) },
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(resolveSource: ResolveProcessSource = async () => null, enforceActiveCards = false) {
  const root = await mkdtemp(join(tmpdir(), "spawn-start-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cli = join(root, "bin", "bb");
  await mkdir(join(root, "bin"));
  await writeFile(cli, '#!/bin/sh\nprintf "test-bb"\n', { mode: 0o755 });
  vi.stubEnv("BB_CLI", cli);
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
  const write = async (brief = "first", environment?: Record<string, unknown>, providerPolicy?: Record<string, unknown>, requiresHeavyLease?: boolean, fields?: Record<string, unknown>) => {
    const extra = environment ? `,"environment":json.loads(${JSON.stringify(JSON.stringify(environment))})` : "";
    const eligibility = providerPolicy ? `,"providerPolicy":json.loads(${JSON.stringify(JSON.stringify(providerPolicy))})` : "";
    const heavy = requiresHeavyLease ? ',"requiresHeavyLease":True' : "";
    // A null field removes that spawn field.
    const edit = fields ? `\nfor k, v in json.loads(${JSON.stringify(JSON.stringify(fields))}).items():\n  s["spawn"].pop(k, None) if v is None else s["spawn"].__setitem__(k, v)` : "";
    await writeFile(join(repo, "builder.py"), `import json, sys\nc = json.load(sys.stdin)\ns = {"version":1,"brief":${JSON.stringify(brief)},"spawn":{"parentThreadId":c["parentThreadId"],"providerId":"codex","parentNotifications":"stuck"${extra}}${eligibility}${heavy}}${edit}\nprint(json.dumps(s))\n`);
    git("add", "."); git("commit", "-m", brief);
    return git("rev-parse", "HEAD");
  };
  const first = await write();
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: { projects: { get: async () => ({ gitRemoteUrl: repo }), list: async () => [{ id: "proj_example", name: "Example" }] }, threads: { get: async () => makeThreadResponse({ projectId: "proj_example" }) } } });
  cleanups.push(() => harness.lifecycle.dispose());
  harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  const mint = vi.fn(async ({ brief }) => ({ token: "test-token", prompt: `${brief}\nagent-admission v1 token=example` }));
  const spawn = vi.fn(async (_request: Record<string, unknown>) => makeThreadResponse({ id: "thr_child" }));
  harness.sdk.stub("threads.spawn", spawn);
  // This fixture uses the real process/git runner with a plugin-owned temporary database location.
  const scoped = Object.create(bb);
  Object.defineProperty(scoped, "storage", { value: { database: () => ({ name: join(root, "data.db") }) } });
  const policy = { method: "script", script: "builder.py", remote: "", branch: "", machine: "", modelTiers: {} as Record<string, string>, templateFile: "" };
  const revoke = vi.fn();
  const metrics = await createMetrics(bb, bb.storage.database());
  const ledger = enforceActiveCards ? createActiveCardLedger(bb.storage.database(), metrics.recordStaffedSuccess) : undefined;
  const start = createStart(scoped, mint, () => policy, revoke, metrics, resolveSource, undefined, ledger);
  registerGateCli(scoped, { start, report: metrics.report, configGet: vi.fn(), configSet: vi.fn(), readInstructions: vi.fn() });
  const request = { projectId: "proj_example", parentThreadId: "thr_parent", args: [] };
  const v2 = (overrides: Partial<Parameters<typeof start>[0]> = {}) => startV2(start, { ...request, ...overrides });
  return { root, repo, git, write, first, start, v2, request, mint, spawn, revoke, policy, bb, harness, ledger, report: metrics.report };
}
it("loads the verified commit from a real process clone even after its checkout moves", async () => {
  let source: ProcessSource | null = null;
  let refusal: string | undefined;
  const resolve = vi.fn<ResolveProcessSource>(async () => {
    if (refusal) throw new Error(refusal);
    return source;
  });
  const f = await fixture(resolve);
  const second = await f.write("second");
  f.policy.remote = "https://git.example.test/legacy.git";
  f.policy.branch = "legacy";
  source = { clonePath: f.repo, branch: "main", commit: f.first };
  const dryRun = () => f.start({ ...f.request, dryRun: true });
  expect(await dryRun()).toMatchObject({ sourceBranch: "main", sourceCommit: f.first, build: { brief: "first" } });
  expect(resolve).toHaveBeenCalledOnce();
  expect(resolve).toHaveBeenCalledWith(f.request.projectId, { signal: expect.any(AbortSignal), sync: true });
  source.commit = second;
  expect(await dryRun()).toMatchObject({ sourceBranch: "main", sourceCommit: second, build: { brief: "second" } });
  source.commit = "0".repeat(40);
  await expect(f.start(f.request)).rejects.toThrow("Could not load the verified Project Instructions commit");
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "builder_unavailable", retryable: false });
  source.commit = second;
  f.policy.script = "../builder.py";
  await expect(f.start(f.request)).rejects.toThrow("Set script to a file relative");
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_config", retryable: false });
  refusal = "Project Instructions launch source is stale";
  await expect(f.start(f.request)).rejects.toThrow(refusal);
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});
it("dry-runs fresh remote main without minting, then starts the exact brief with resolved spawn fields", async () => {
  const f = await fixture();
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ dryRun: true, sourceCommit: f.first, build: { brief: "first" } });
  expect(f.mint).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
  const second = await f.write("second");
  const result = await f.start(f.request);
  expect(result).toMatchObject({ dryRun: false, threadId: "thr_child", sourceBranch: "main", sourceCommit: second });
  expect(f.mint).toHaveBeenCalledWith({ projectId: "proj_example", parentThreadId: "thr_parent", brief: "second" });
  expect(f.spawn.mock.calls[0][0]).not.toHaveProperty("startedOnBehalfOf");
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ prompt: "second\nagent-admission v1 token=example", providerId: "codex", parentNotifications: "stuck", environment: { type: "project-default" }, projectId: "proj_example", parentThreadId: "thr_parent" }));
  const cli = await f.harness.behavior.runCli(["start", "--project", "proj_example", "--parent-thread", "thr_parent", "--dry-run", "--", "--arbitrary-builder-flag"]);
  expect(cli.exitCode).toBe(0);
  expect(JSON.parse(cli.stdout!)).toMatchObject({ dryRun: true, sourceCommit: second });
  const report = await f.harness.behavior.runCli(["report", "--project", "proj_example"]);
  expect(report.exitCode).toBe(0);
  expect(JSON.parse(report.stdout!)).not.toHaveProperty("events");
  expect(JSON.parse(report.stdout!).projects).toMatchObject([
    { projectId: "proj_example", starts: 1, dryRuns: 2, blockedStarts: 0, refusals: [] },
  ]);
});
it("refuses a misplaced dry-run flag or repeated target selectors before launch", async () => {
  const f = await fixture();
  const scope = ["--project", "proj_example", "--parent-thread", "thr_parent"];
  for (const [args, message] of [
    [["--", "--dry-run"], "Put --dry-run before the first --"],
    [["--project", "proj_other"], "Pass --project only once"],
    [["--parent-thread", "thr_other"], "Pass --parent-thread only once"],
  ] as const) {
    const result = await f.harness.behavior.runCli(["start", ...scope, ...args]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(message);
  }
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

async function machineFixture() {
  const f = await fixture();
  const host = { id: "host_example", name: "Build Mac", status: "connected", lifecycle: { phase: "active" } };
  const path = "/workspace/example";
  const project = {
    id: "proj_example", kind: "standard", gitRemoteUrl: f.repo, sources: [{ hostId: host.id, path, isDefault: false }],
  };
  const provider = { providerId: "codex", status: "ready" };
  f.harness.sdk.stub("hosts.list", async () => [host]);
  f.harness.sdk.stub("projects.get", async () => project);
  f.harness.sdk.stub("system.providerStates", async ({ hostId }) => {
    expect(hostId).toBe(host.id);
    return { providers: [provider] };
  });
  const files = vi.fn(async () => ({ entries: [] }));
  f.harness.sdk.stub("files.list", files);
  return { ...f, host, project, provider, path, files };
}

it("opts into an execution machine and overrides a project default for one launch", async () => {
  const f = await machineFixture();
  f.policy.machine = "Unknown project default";
  const selector = ["--project", f.request.projectId, "--parent-thread", f.request.parentThreadId];
  const repeated = await f.harness.behavior.runCli(["start", ...selector, "--machine", f.host.name, "--machine", f.host.id]);
  expect(repeated).toMatchObject({ exitCode: 1, stderr: "Pass --machine only once" });
  // The builder runs in the server checkout with the chosen host as a hint.
  await writeFile(join(f.repo, "builder.py"), `import json, os, sys
c = json.load(sys.stdin)
print(json.dumps({"version":1,"brief":os.environ["BB_SPAWN_HOST_ID"],"spawn":{"parentThreadId":c["parentThreadId"],"providerId":"codex"}}))
`);
  f.git("add", "builder.py"); f.git("commit", "-m", "Read builder host hint");
  const dry = await f.harness.behavior.runCli(["start", ...selector, "--machine", f.host.name, "--dry-run"]);
  expect(dry.exitCode).toBe(0);
  const environment = { type: "host", hostId: f.host.id, workspace: { type: "unmanaged", path: f.path } };
  expect(JSON.parse(dry.stdout!)).toMatchObject({
    hostId: f.host.id, dryRun: true, build: { brief: f.host.id, spawn: { environment } },
  });
  expect(f.mint).not.toHaveBeenCalled();
  f.policy.machine = f.host.id;
  expect(await f.start(f.request)).toMatchObject({ hostId: f.host.id, dryRun: false, threadId: "thr_child" });
  expect(f.files).toHaveBeenCalledWith(expect.objectContaining({ hostId: f.host.id, path: f.path }));
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ environment }));
});

it("refuses unavailable remote launch prerequisites before mint", async () => {
  const f = await machineFixture();
  const request = { ...f.request, machine: f.host.id };
  f.host.status = "disconnected";
  await expect(f.start(request)).rejects.toThrow("Reconnect it");
  f.host.status = "connected";
  const sources = f.project.sources.splice(0);
  await expect(f.start(request)).rejects.toThrow("Add a project source");
  f.project.sources.push(...sources);
  f.files.mockRejectedValueOnce(new Error("Missing directory"));
  await expect(f.start(request)).rejects.toThrow("Workspace directory is unavailable");
  f.provider.status = "unauthenticated";
  await expect(f.start(request)).rejects.toThrow("Install or sign in to the provider");
  f.provider.status = "ready";

  const baseBranch = { kind: "named", name: "main" };
  await f.write("Worktree", { type: "host", workspace: { type: "managed-worktree", baseBranch } });
  f.harness.sdk.stub("projects.branches", async () => ({ checkout: { kind: "unknown" } }));
  await expect(f.start(request)).rejects.toThrow("needs a Git checkout");
  f.harness.sdk.stub("projects.branches", async () => ({ checkout: { kind: "branch", headSha: f.first } }));
  expect(await f.start({ ...request, dryRun: true })).toMatchObject({
    build: { spawn: { environment: { type: "host", hostId: f.host.id, workspace: { type: "managed-worktree", baseBranch } } } },
  });
  await f.write("Reuse", { type: "reuse", environmentId: "env_example" });
  f.harness.sdk.stub("environments.get", async () => ({
    hostId: "host_other", projectId: "proj_example", status: "ready", path: f.path,
  }));
  await expect(f.start(request)).rejects.toThrow("Use a ready environment in this project");
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("refuses declared heavy work on a host without Slots support and reads new host support", async () => {
  const f = await machineFixture();
  const request = { ...f.request, machine: f.host.id };
  f.harness.sdk.stub("plugins.callRpc", async () => ({ ok: true, data: { localHostId: "host_server" } }));
  await expect(f.start({ ...request, requiresHeavyLease: true })).rejects.toThrow("Heavy Slots leases are unavailable");
  await f.write("Heavy", undefined, undefined, true);
  await expect(f.start(request)).rejects.toThrow("Heavy Slots leases are unavailable");
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  f.harness.sdk.stub("plugins.callRpc", async () => ({
    ok: true, data: { localHostId: "host_server", leaseHosts: { [f.host.id]: { pools: ["heavy"] } } },
  }));
  expect(await f.start({ ...request, dryRun: true })).toMatchObject({ hostId: f.host.id, build: { requiresHeavyLease: true } });
});

it("verifies current Lead or manager and rechecks the binding before mint", async () => {
  const f = await fixture();
  f.policy.script = workBoardBuilderPath;
  const cardPath = join(f.root, "authority-card.json");
  const card = { task: { id: "task_a", key: "EXA-1", description: "Scope: plugins/example/", status: "in_progress", archivedAt: null },
    project: { id: "tracker_example", linkedBbProjectId: f.request.projectId, statuses: [{ id: "in_progress" }] }, dependencies: { blockedBy: [] } };
  await writeFile(cardPath, JSON.stringify(card));
  await writeFile(join(f.root, "bin", "bb"), `#!/bin/sh\ncat '${cardPath}'\n`, { mode: 0o755 });
  const script = join(f.repo, workBoardBuilderPath);
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, `import json, sys\nr=json.load(sys.stdin)\nprint(json.dumps({"version":1,"brief":json.dumps(r["workBoard"]["authority"]),"spawn":{"parentThreadId":r["parentThreadId"],"providerId":"codex"}}))\n`);
  f.git("add", "."); f.git("commit", "-m", "Add authority test builder");
  let manager: string | null = null, role: string | null = "lead", historical = false, calls = 0, transfer = false;
  let online = true, archived = false, foreign = false, nested = false, attachmentsUnavailable = false;
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.170.0" }] }));
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: foreign ? "proj_other" : f.request.projectId, archivedAt: archived ? Date.now() : null, parentThreadId: nested ? "thr_ancestor" : null }));
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { key?: string } }) => {
    if (method === "listProjects") { if (!online) throw new Error("offline"); return { projects: [{ id: "tracker_example", linkedBbProjectId: f.request.projectId }] }; }
    if (method === "listTaskThreads") {
      if (attachmentsUnavailable) throw new Error("attachment read failed");
      return { taskThreads: [{ taskId: "task_a", threadId: f.request.parentThreadId, role: transfer && ++calls > 1 ? null : role, historicalLead: historical }] };
    }
    if (method === "config.get" && input.key === "manager") return { projectId: "tracker_example", values: { manager } };
    if (method === "config.get") throw oldRoleCatalog();
    throw new Error("unexpected");
  });
  const launch = (dryRun = true) => f.v2({ dryRun, args: ["--card", "EXA-1", "--role", "check"] });
  const alias = await f.v2({ dryRun: true, args: ["--card", "OLD-1", "--role", "check"] });
  expect(alias).toMatchObject({ outcome: "success", result: { build: { brief: expect.stringContaining('"requestedCard": "OLD-1"') } } });
  expect(alias).toMatchObject({ outcome: "success", result: { build: { brief: expect.stringContaining('"cardKey": "EXA-1"') } } });
  expect(await launch()).toMatchObject({ outcome: "success", result: { build: { brief: expect.stringContaining('"parentAuthority": "lead"') } } });
  expect(await launch(false)).toMatchObject({ outcome: "success" });
  f.mint.mockClear(); f.spawn.mockClear();
  historical = true;
  expect(await launch()).toMatchObject({ reasonCode: "card_parent_role_forbidden", retryable: false });
  manager = f.request.parentThreadId;
  expect(await launch()).toMatchObject({ outcome: "success", result: { build: { brief: expect.stringContaining('"parentAuthority": "manager"') } } });
  expect(await launch(false)).toMatchObject({ outcome: "success" });
  f.mint.mockClear(); f.spawn.mockClear();
  manager = null; attachmentsUnavailable = true;
  expect(await launch()).toMatchObject({ reasonCode: "card_parent_role_unverified" });
  attachmentsUnavailable = false; historical = false; role = null;
  for (const isNested of [false, true]) {
    nested = isNested;
    expect(await launch()).toMatchObject({ reasonCode: "card_parent_role_forbidden" });
  }
  nested = false;
  archived = true;
  expect(await launch()).toMatchObject({ reasonCode: "card_parent_role_unverified", retryable: true });
  archived = false; foreign = true;
  expect(await launch()).toMatchObject({ reasonCode: "card_parent_role_unverified" });
  foreign = false; online = false;
  expect(await launch()).toMatchObject({ reasonCode: "card_parent_role_unverified" });
  online = true; role = "lead"; transfer = true; calls = 0;
  expect(await launch(false)).toMatchObject({ reasonCode: "card_parent_role_forbidden" });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  manager = f.request.parentThreadId; calls = 0;
  expect(await launch(false)).toMatchObject({ reasonCode: "card_parent_role_unverified" });
  expect(f.mint).not.toHaveBeenCalled();
  manager = null; transfer = false;
  await writeFile(script, `import json,sys\nr=json.load(sys.stdin)\np=${JSON.stringify(cardPath)}\nc=json.load(open(p))\nc["task"]["description"]="missing scope"\nopen(p,"w").write(json.dumps(c))\nprint(json.dumps({"version":1,"brief":"example","spawn":{"parentThreadId":r["parentThreadId"],"providerId":"codex"}}))\n`);
  f.git("add", "."); f.git("commit", "-m", "Change scope during builder");
  expect(await launch(false)).toMatchObject({ reasonCode: "builder:invalid_scope" });
  expect((await f.report({ events: true })).events?.map(event => event.reason)).toContain("builder:invalid_scope");
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();

  // Each response arrives only on the refresh after the builder has run.
  for (const [payload, expected] of [
    [JSON.stringify({ ok: false, error: { code: "task_not_found" } }), "card_not_found"],
    [JSON.stringify({ ...card, project: { ...card.project, linkedBbProjectId: "proj_other" } }), "wrong_project"],
    ["not-json", "board_unavailable"],
    [JSON.stringify({ ...card, task: { ...card.task, key: "EXA-2" } }), "card_parent_role_unverified"],
  ] as const) {
    await writeFile(cardPath, JSON.stringify(card));
    await writeFile(script, `import json,sys\nr=json.load(sys.stdin)\nopen(${JSON.stringify(cardPath)},"w").write(${JSON.stringify(payload)})\nprint(json.dumps({"version":1,"brief":"example","spawn":{"parentThreadId":r["parentThreadId"],"providerId":"codex"}}))\n`);
    f.git("add", "."); f.git("commit", "-m", "Change card during preparation");
    for (const dryRun of [true, false]) {
      await writeFile(cardPath, JSON.stringify(card));
      expect(await launch(dryRun)).toMatchObject({ reasonCode: expected });
      expect((await f.report({ events: true })).events?.[0]?.reason).toBe(expected);
    }
  }
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
}, 20_000);

it("accepts previous server authority and minimal or legacy local config in the Python builder", async () => {
  const f = await fixture();
  const configPath = join(f.root, "config.json");
  const card = { task: { id: "task_a", key: "EXA-1", title: "Example", status: "in_progress", archivedAt: null, type: "task", description: "Scope: plugins/example/" },
    project: { id: "tracker_example", linkedBbProjectId: "proj_example" }, dependencies: { blockedBy: [] }, plan: { state: "approved", version: 1, body: "Example plan" } };
  const authority = { version: 1, projectId: "proj_example", requestedCard: "EXA-1", cardKey: "EXA-1", taskId: "task_a", trackerId: "tracker_example", role: "impl", parentThreadId: "thr_parent", plugin: "example", scope: "plugins/example/", managerThreadId: "thr_manager", ownerThreadId: "thr_owner", ownerState: "live" };
  for (const extra of [{}, { owners: { example: "thr_owner" }, ownerAudit: ["legacy"], managerThreadId: "thr_manager" }]) {
    await writeFile(configPath, JSON.stringify({ ...extra, roles: { impl: [{ providerId: "codex", model: "example" }] } }));
    const output = execFileSync("python3", [new URL("./examples/work-board/build.py", import.meta.url).pathname, "--card", "EXA-1", "--role", "impl"], {
      input: JSON.stringify({ version: 1, projectId: "proj_example", parentThreadId: "thr_parent", workBoard: { card, authority } }),
      encoding: "utf8", env: { ...process.env, BB_SPAWN_GATE_WORK_BOARD_CONFIG: configPath },
    });
    const result = JSON.parse(output);
    expect(result.brief).toContain("Keep work within `plugins/example/`.");
    expect(result.brief).not.toContain("Plugin owner:");
  }
  // The requested historical alias and canonical task key are independent bindings.
  const aliasAuthority = { ...authority, requestedCard: "OLD-1" };
  const run = (binding: typeof aliasAuthority) => execFileSync("python3", [new URL("./examples/work-board/build.py", import.meta.url).pathname, "--card", "OLD-1", "--role", "impl"], {
    input: JSON.stringify({ version: 1, projectId: "proj_example", parentThreadId: "thr_parent", workBoard: { card, authority: binding } }),
    encoding: "utf8", env: { ...process.env, BB_SPAWN_GATE_WORK_BOARD_CONFIG: configPath }, stdio: ["pipe", "pipe", "pipe"],
  });
  expect(JSON.parse(run(aliasAuthority)).brief).toContain("EXA-1 · impl");
  expect(() => run({ ...aliasAuthority, requestedCard: "BAD-1" })).toThrow();
  expect(() => run({ ...aliasAuthority, cardKey: "BAD-2" })).toThrow();
});

it("runs the Work Board builder and counts successes and fixed refusals through start", async () => {
  const f = await fixture();
  const configPath = join(f.root, "builder-config.json");
  const cardPath = join(f.root, "card.json");
  const base = "a".repeat(40), head = "b".repeat(40);
  const previousHead = "c".repeat(40);
  const parent = f.request.parentThreadId;
  const models = [{ providerId: "codex", model: "codex-model" }, { providerId: "claude-code", model: "claude-model" }];
  const docsModels = [{ providerId: "codex", model: "docs-codex-model" }, { providerId: "claude-code", model: "docs-claude-model" }];
  const config = {
    managerThreadId: "thr_manager", owners: { example: parent, other: "thr_other" },
    roles: { impl: models, docs: docsModels, review: models, check: models, "plan-review": models },
  };
  await writeFile(configPath, JSON.stringify({ ...config, owners: { other: "thr_other" } }));
  vi.stubEnv("BB_SPAWN_GATE_WORK_BOARD_CONFIG", configPath);
  vi.stubEnv("EXAMPLE_CARD_JSON", cardPath);
  vi.stubEnv("EXAMPLE_PARENT_JSON", '{"thread":{"providerId":"codex","environmentId":"env_example"}}');
  await writeFile(join(f.root, "bin", "bb"), `#!/bin/sh
if [ "$1" = thread ]; then
  printf '%s\\n' "$EXAMPLE_PARENT_JSON"
else
  cat "$EXAMPLE_CARD_JSON"
fi
`, { mode: 0o755 });
  f.policy.script = workBoardBuilderPath;
  const script = join(f.repo, workBoardBuilderPath);
  await mkdir(dirname(script), { recursive: true });
  await writeFile(script, await readFile(new URL("./examples/work-board/build.py", import.meta.url)));
  f.git("add", workBoardBuilderPath); f.git("commit", "-m", "Use the card builder");
  f.harness.sdk.stub("projects.get", async () => ({
    gitRemoteUrl: f.repo, sources: [{ isDefault: true, hostId: "host_example" }],
  }));
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: f.request.projectId, environmentId: "env_example" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.169.0" }] }));
  f.harness.sdk.stub("system.providerStates", async () => ({
    providers: models.map(({ providerId }) => ({ providerId, status: "ready" })),
  }));
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({
    models: [...models, ...docsModels].filter(model => model.providerId === providerId).map(({ model }) => ({ id: model })),
  }));
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method, input }: { pluginId: string; method: string; input: { key?: string } }) => {
    if (pluginId === "tokenomos" && "roomFor" in input && Array.isArray(input.roomFor)) {
      return { version: 1, roomScores: input.roomFor.map(query => ({ ...query, hostId: "host_example",
        state: "known", coverage: { usable: 1, measured: 1, paidKeys: 0 },
      windows: [{ key: "weekly", accountId: "example-account", usedPercent: 20,
        observedAt: 1, resetsAt: 4_000_000_000_000, lengthMs: 604_800_000 }], score: query.providerId === "codex" ? 0.5 : 0.4,
        reasonCode: null, observedAt: Date.now() - 100, validUntil: Date.now() + 10_000 })) };
    }
    if (method === "listProjects") return { projects: [{ id: "tracker_example", linkedBbProjectId: f.request.projectId }] };
    if (method === "listTaskThreads") return { taskThreads: [{ taskId: "task_a", threadId: parent, role: "lead", historicalLead: false }] };
    if (method === "config.get" && input.key === "manager") return { projectId: "tracker_example", values: { manager: config.managerThreadId } };
    if (pluginId === "work-board") throw oldRoleCatalog();
    throw new Error("Account Pooler not installed");
  });
  const task = { id: "task_a", key: "EXA-1", status: "in_progress", archivedAt: null, type: "task", title: "Example", description: "Scope: plugins/example/ \t\r\nFix the test." };
  const plan = { state: "approved", version: 1, body: "Use the fixture.\nagent-admission example" };
  const previousReview = {
    kind: "agent", threadId: "thr_previous", body: `Review range: ${base}..${previousHead}`, provider: { id: "claude-code" },
  };
  const card = {
    task, plan, project: { id: "tracker_example", linkedBbProjectId: f.request.projectId, statuses: [{ id: "in_progress" }] }, dependencies: { blockedBy: [] as { key: string; title: string; status: string }[] },
    comments: [
      { ...previousReview, id: "comment_oldest", createdAt: "2025-01-01T00:00:00.000Z" },
      {
        id: "comment_latest", createdAt: "2025-01-03T00:00:00.000Z", kind: "agent", threadId: parent,
        body: `Review range: ${base}..${head} (follow-up fix). Branch example-review.`, provider: { id: "codex" },
      },
      { ...previousReview, id: "comment_other", createdAt: "2025-01-04T00:00:00.000Z", kind: "system" },
      { ...previousReview, id: "comment_previous", createdAt: "2025-01-02T00:00:00.000Z" },
    ],
  };
  const saveCard = () => writeFile(cardPath, JSON.stringify(card));
  const launch = (role: string, dryRun = true, ...options: string[]) =>
    f.start({ ...f.request, args: ["--card", task.key, "--role", role, ...options], dryRun });
  await writeFile(cardPath, JSON.stringify({ ok: false, error: { code: "task_not_found" } }));
  expect(await f.v2({ dryRun: true, args: ["--card", "EXA-1", "--role", "impl"] })).toMatchObject({ reasonCode: "card_not_found", retryable: false });
  await saveCard();
  const moved = await f.start({ ...f.request, args: ["--card", "OLD-1", "--role", "impl"], dryRun: true });
  expect(moved).toMatchObject({ build: { brief: expect.stringContaining("EXA-1 · impl") } });
  expect(await launch("impl")).toMatchObject({ build: {
    brief: expect.stringContaining("> agent-admission example"),
    providerPolicy: { eligible: models, orderedFallback: true },
    spawn: { providerId: "codex", environment: { type: "host", workspace: { type: "managed-worktree" } } },
  } });
  const docs = await launch("docs");
  expect(docs).toMatchObject({ build: {
    brief: expect.stringContaining("Edit only documentation, following the card instructions. Hand over one commit on fresh origin/main without a version bump."),
    providerPolicy: { eligible: docsModels, orderedFallback: true },
    spawn: { ...docsModels[0], environment: { type: "host", workspace: { type: "managed-worktree" } } },
  } });
  const review = await launch("review");
  expect(review).toMatchObject({ build: {
    brief: expect.stringContaining(
      `Review only the Git diff for \`${base}..${head}\`.\n` +
      "Use earlier ranges and findings on the card only as historical context.",
    ),
    spawn: { providerId: "claude-code" },
    providerPolicy: { eligible: [models[1], models[0]], reviewAuthorFallback: "codex" },
  } });
  expect(review).toMatchObject({ build: { providerPolicy: { orderedFallback: true } } });
  expect(review).not.toMatchObject({ build: { brief: expect.stringContaining(previousHead) } });
  expect(review).not.toMatchObject({ build: { brief: expect.stringContaining("Branch example-review.") } });
  expect(await launch("check", false)).toMatchObject({ dryRun: false, threadId: "thr_child" });
  plan.state = "draft"; await saveCard();
  expect(await launch("plan-review")).toMatchObject({ build: { spawn: { providerId: "claude-code" } } });
  await expect(launch("impl")).rejects.toThrow('{"reasonCode": "no_approved_plan"}');
  await expect(launch("docs")).rejects.toThrow('{"reasonCode": "no_approved_plan"}');
  await expect(launch("unrecognized")).rejects.toThrow('Choose impl, docs, review, check or plan-review.');
  task.status = "done"; await saveCard();
  await expect(launch("check")).rejects.toThrow('{"reasonCode": "card_closed"}');
  task.status = "in_progress"; task.type = "epic"; await saveCard();
  await expect(launch("check")).rejects.toThrow('{"reasonCode": "unsupported_card_type"}');
  task.type = "task"; plan.state = "approved";
  card.dependencies.blockedBy.push(
    { key: "EXA-2", title: "Prepare\n the fixture", status: "in_progress" },
    { key: "EXA-3", title: "Abandoned predecessor", status: "canceled" },
    { key: "EXA-4", title: "Finished predecessor", status: "done" },
  );
  await saveCard();
  for (const role of ["impl", "docs", "check", "review"]) {
    await expect(launch(role)).rejects.toThrow('{"reasonCode": "open_dependency"}');
  }
  expect(await launch("plan-review", false)).toMatchObject({ dryRun: false, threadId: "thr_child" });
  expect(f.spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    providerId: "claude-code",
    prompt: expect.stringContaining("## Open predecessors\n- EXA-2 (in_progress) — Prepare the fixture\n- EXA-3 (canceled) — Abandoned predecessor\n"),
  }));
  expect(f.spawn).not.toHaveBeenLastCalledWith(expect.objectContaining({
    prompt: expect.stringContaining("EXA-4"),
  }));
  for (const predecessor of card.dependencies.blockedBy) predecessor.status = "done";
  card.project.linkedBbProjectId = "proj_other"; await saveCard();
  await expect(launch("impl")).rejects.toThrow('belongs to a Work Board project');
  card.project.linkedBbProjectId = f.request.projectId;
  const comments = card.comments.splice(0); await saveCard();
  await expect(launch("review")).rejects.toThrow('{"reasonCode": "missing_review_range"}');
  card.comments = comments; await saveCard();
  await writeFile(configPath, JSON.stringify({ ...config, roles: { ...config.roles, review: [models[0]] } }));
  expect(await launch("review")).toMatchObject({ build: { spawn: { providerId: "codex" }, providerPolicy: { reviewAuthorFallback: "codex" } } });

  expect(f.spawn).toHaveBeenCalledTimes(2);
  const report = await f.report({ events: true });
  expect(report.projects[0]).toMatchObject({ starts: 2, dryRuns: 6, blockedStarts: 0 });
  expect(report.events?.map(event => event.reason).sort()).toEqual([
    "builder:card_closed", "builder:missing_review_range", "builder:no_approved_plan", "builder:no_approved_plan",
    "builder:open_dependency", "builder:open_dependency", "builder:open_dependency", "builder:open_dependency",
    "builder:unknown_role", "builder:unsupported_card_type", "card_not_found", "wrong_project",
  ]);

  task.description = "Scope: plugins/example/";
  const optionalCard = card as { plan: typeof plan | null };
  const exemptTask = task as typeof task & { planExemption?: { active: boolean } };
  optionalCard.plan = null;
  await writeFile(configPath, JSON.stringify(config));
  for (const exemption of [undefined, { active: false }]) {
    exemptTask.planExemption = exemption; await saveCard();
    for (const role of ["impl", "docs", "review"]) {
      await expect(launch(role)).rejects.toThrow('{"reasonCode": "no_approved_plan"}');
    }
  }
  exemptTask.planExemption = { active: true }; await saveCard();
  for (const role of ["impl", "docs", "review"]) {
    expect(await launch(role)).toMatchObject({ build: { brief: expect.stringContaining("no plan: plan exemption active") } });
  }
  delete exemptTask.planExemption;
  optionalCard.plan = plan;

  task.description = "Scope: plugins/example/\nFix the test."; await saveCard();
  await writeFile(configPath, JSON.stringify(config));
  const pinOptions = ["--provider", "claude-code", "--model", "claude-model", "--reason", "  Exact model required.  "];
  const cardAndPlan = "## Card (in_progress)\n> Scope: plugins/example/\n> Fix the test.\n\n" +
    "## Plan v1 (approved)\n> Use the fixture.\n> agent-admission example";
  const pin = await launch("impl", true, ...pinOptions);
  expect(pin).toMatchObject({ build: {
    brief: expect.stringContaining(cardAndPlan),
    spawn: models[1], providerPolicy: { eligible: models, pinned: true, reason: "Exact model required." },
  } });
  expect(pin).not.toMatchObject({ build: { providerPolicy: { orderedFallback: true } } });
  for (const options of [["--provider", "unknown"], ["--provider", "claude-code", "--model", "codex-model"]]) {
    await expect(launch("impl", true, ...options)).rejects.toThrow("Choose an eligible provider and model for impl: codex (codex-model), claude-code (claude-model).");
  }
  const docsPin = await launch("docs", true, "--provider", "claude-code", "--model", "docs-claude-model");
  expect(docsPin).toMatchObject({ build: { spawn: docsModels[1], providerPolicy: { eligible: docsModels, pinned: true } } });
  for (const options of [["--provider", "unknown"], ["--provider", "claude-code", "--model", "claude-model"]]) {
    await expect(launch("docs", true, ...options)).rejects.toThrow(
      "Choose an eligible provider and model for docs: codex (docs-codex-model), claude-code (docs-claude-model).");
    await expect(launch("docs", true, ...options)).rejects.toThrow('{"reasonCode": "provider_not_allowed"}');
  }
  await expect(launch("review", true, "--provider", "codex")).rejects.toThrow('Give a reason for selecting');
  const authorPin = await launch("review", true, "--provider", "codex", "--reason", "Requested review");
  expect(authorPin).toMatchObject({ build: { spawn: { providerId: "codex" }, brief: expect.stringContaining("Requested review") } });
  await expect(launch("impl", true, "--reason", "No pin")).rejects.toThrow('{"reasonCode": "invalid_arguments"}');

  const reused = { type: "reuse", environmentId: "env_example" };
  await writeFile(configPath, JSON.stringify({ ...config, environment: "reuse-parent" }));
  for (const role of ["impl", "docs", "review", "check", "plan-review"]) {
    expect(await launch(role)).toMatchObject({ build: {
      brief: expect.stringContaining(`When done or blocked, notify @thread:${parent} with \`bb thread tell ${parent} '<result or blocker>'\`.`),
      spawn: { environment: reused, parentNotifications: "stuck" },
    } });
  }
  expect(f.mint).toHaveBeenCalledTimes(2);
  expect(f.spawn).toHaveBeenCalledTimes(2);
  expect(await launch("review", false)).toMatchObject({ dryRun: false, threadId: "thr_child" });
  expect(f.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ environment: reused }));
  expect(await launch("impl", false, ...pinOptions)).toMatchObject({ dryRun: false, threadId: "thr_child" });
  expect(f.mint).toHaveBeenLastCalledWith(expect.objectContaining({ brief: expect.stringContaining(cardAndPlan) }));
  expect(f.spawn).toHaveBeenLastCalledWith(expect.objectContaining({
    ...models[1], prompt: expect.stringContaining(cardAndPlan),
  }));
  vi.stubEnv("EXAMPLE_PARENT_JSON", '{"thread":{"providerId":"codex","environmentId":null}}');
  await expect(launch("review")).rejects.toThrow('{"reasonCode": "missing_parent_environment"}');
  await writeFile(configPath, JSON.stringify({ ...config, environment: "other" }));
  await expect(launch("review")).rejects.toThrow('{"reasonCode": "invalid_config"}');

  await writeFile(configPath, JSON.stringify({ owners: config.owners, roles: config.roles }));
  for (const scope of ["Scope: plugins/example", "Scope: plugins/example/ \t\r"]) {
    task.description = scope; await saveCard();
    expect(await launch("impl")).toMatchObject({ build: { brief: expect.stringContaining("Keep work within `plugins/example/`.") } });
  }
  for (const scope of ["Scope: plugins/EXAMPLE/", "Scope: plugins/example/\nScope: plugins/other/"]) {
    task.description = scope; await saveCard();
    await expect(launch("impl")).rejects.toThrow("Add one card line");
  }
  task.description = "No explicit scope"; await saveCard();
  await writeFile(configPath, JSON.stringify({ owners: { example: parent, other: parent }, roles: config.roles }));
  await expect(launch("impl")).rejects.toThrow("Add one card line");

  // A pre-upgrade server sends the same basic input without workBoard authority.
  // Running outside the configured canonical path reproduces that older envelope.
  await writeFile(join(f.repo, "builder.py"), await readFile(script));
  f.git("add", "builder.py"); f.git("commit", "-m", "Exercise missing authority envelope");
  f.policy.script = "builder.py";
  await expect(launch("impl")).rejects.toThrow("compatible Spawn Gate server with verified Work Board builder authority");
}, 25_000);

it("fetches an orphan builder branch and refuses a tag with the same name as a missing branch", async () => {
  const f = await fixture();
  const branch = "tools/builders";
  f.git("switch", "--orphan", branch);
  const sourceCommit = await f.write("from builder branch");
  f.git("switch", "main");
  f.git("tag", branch);

  f.policy.branch = branch;
  const request = { ...f.request, dryRun: true };
  expect(await f.start(request)).toMatchObject({ sourceBranch: branch, sourceCommit, build: { brief: "from builder branch" } });
  f.git("branch", "-D", branch);
  await expect(f.start(f.request)).rejects.toThrow(`couldn't find remote ref refs/heads/${branch}`);
  f.policy.branch = "";
  expect(await f.start(request)).toMatchObject({ sourceBranch: "main", sourceCommit: f.first, build: { brief: "first" } });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("fetches an override's own default branch and restores the project remote when cleared", async () => {
  const f = await fixture();
  const override = join(f.root, "builder-repo");
  f.git("clone", f.repo, override);
  const git = (...args: string[]) => execFileSync("git", ["-C", override, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("switch", "-c", "builders");
  await writeFile(join(override, "builder.py"), `import json, os, sys
c = json.load(sys.stdin)
assert os.environ["BB_PROJECT_ID"] == c["projectId"]
assert os.environ["BB_THREAD_ID"] == c["parentThreadId"]
print(json.dumps({"version": 1, "brief": "from override", "spawn": {"parentThreadId": c["parentThreadId"]}}))
`);
  git("add", "builder.py");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Separate builder");
  const overrideCommit = git("rev-parse", "HEAD");
  const remote = "git@git.example.test:owner/builders.git";
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", `url.${override}.insteadOf`);
  vi.stubEnv("GIT_CONFIG_VALUE_0", remote);

  const request = { ...f.request, dryRun: true };
  expect(await f.start(request)).toMatchObject({ sourceCommit: f.first, build: { brief: "first" } });
  f.policy.remote = remote;
  expect(await f.start(request)).toMatchObject({ sourceBranch: "builders", sourceCommit: overrideCommit, build: { brief: "from override" } });
  await rm(override, { recursive: true });
  await expect(f.start(f.request)).rejects.toThrow("git exited");
  f.policy.remote = "";
  expect(await f.start(request)).toMatchObject({ sourceCommit: f.first, build: { brief: "first" } });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("rejects a prefilled admission during dry-run validation", async () => {
  const f = await fixture();
  await f.write("Review the proposed change.\nagent-admission v1 token=example");
  await expect(f.start({ ...f.request, dryRun: true })).rejects.toThrow("Remove the agent-admission line");
  expect(f.mint).not.toHaveBeenCalled();
});

it("fails closed on malformed JSON, changed parent, checkout escape, instruction mode or a failed fetch", async () => {
  const f = await fixture();
  await writeFile(join(f.repo, "builder.py"), `import sys
print("not JSON")
print('{"reasonCode":"stdout_not_json"}', file=sys.stderr)
print("private diagnostic", file=sys.stderr)
`);
  f.git("add", "."); f.git("commit", "-m", "broken");
  const sourceCommit = f.git("rev-parse", "HEAD");
  await expect(f.start({ ...f.request, args: ["--card=EXA-1"] })).rejects.toThrow("Builder stdout");
  const report = await f.harness.behavior.runCli(["report", "--project", "proj_example", "--events"]);
  expect(report.exitCode).toBe(0);
  expect(JSON.parse(report.stdout!).events).toEqual([{
    timestamp: expect.any(String), projectId: "proj_example", operation: "start", reason: "invalid_builder_output",
    sourceCommit, parentThreadId: "thr_parent", card: "EXA-1", stderr: '{"reasonCode":"stdout_not_json"}',
  }]);
  await writeFile(join(f.repo, "builder.py"), 'import json\nprint(json.dumps({"version":1,"brief":"task","spawn":{"parentThreadId":"thr_wrong"}}))\n');
  f.git("add", "."); f.git("commit", "-m", "wrong parent");
  await expect(f.start(f.request)).rejects.toThrow("Builder parent");
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_output", message: expect.stringContaining("Builder parent must match") });
  f.policy.script = "../repo/builder.py";
  await expect(f.start(f.request)).rejects.toThrow("inside the checkout");
  f.policy.method = "instruction";
  await expect(f.start(f.request)).rejects.toThrow("requires Script or Card mode");
  f.policy.method = "script"; f.policy.script = "builder.py";
  await rm(f.repo, { recursive: true });
  await expect(f.start(f.request)).rejects.toThrow("git exited");
  expect(f.mint).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
});

it("makes bare bb and absolute BB_CLI work in a builder with a restricted server PATH", async () => {
  const f = await fixture();
  vi.stubEnv("PATH", "/usr/bin:/bin");
  await writeFile(join(f.repo, "builder.py"), `import json, os, shutil, subprocess, sys
c = json.load(sys.stdin)
assert os.path.isabs(os.environ["BB_CLI"])
assert shutil.which("bb") == os.environ["BB_CLI"]
assert subprocess.check_output(["bb", "--version"], text=True) == "test-bb"
assert subprocess.check_output([os.environ["BB_CLI"], "--version"], text=True) == "test-bb"
print(json.dumps({"version":1,"brief":"runtime works","spawn":{"parentThreadId":c["parentThreadId"]}}))
`);
  f.git("add", "."); f.git("commit", "-m", "builder reads bb");
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ dryRun: true, build: { brief: "runtime works" } });
  expect(f.mint).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
  const env = await builderEnvironment({ BB_CLI: "/missing/bb", BB_CLI_LAUNCHER: process.env.BB_CLI, PATH: "/usr/bin:/bin" });
  expect(env.BB_CLI).toBe(process.env.BB_CLI);
  await expect(builderEnvironment({ PATH: "/missing" })).rejects.toThrow("Cannot resolve bb");
});

it("revokes the minted admission when spawn fails without retrying the child", async () => {
  const f = await fixture();
  f.spawn.mockRejectedValueOnce(new Error("HTTP 400"));
  await expect(f.start(f.request)).rejects.toThrow("HTTP 400");
  expect(f.spawn).toHaveBeenCalledTimes(1);
  expect(f.revoke).toHaveBeenCalledExactlyOnceWith("test-token");
});

it.each([
  ["parent", "env_parent", undefined, "host_parent"],
  ["default source", null, undefined, "host_default"],
  ["explicit", "env_parent", "host_chosen", "host_chosen"],
] as const)("resolves new-worktree host from %s before dry-run and mint", async (_label, environmentId, hostId, expected) => {
  const f = await fixture();
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_parent" }));
  f.harness.sdk.stub("projects.get", async () => ({ gitRemoteUrl: f.repo, sources: [{ isDefault: true, hostId: "host_default" }] }));
  const environment = { type: "host", ...(hostId ? { hostId } : {}), workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "main" } } };
  await f.write("worktree", environment);
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { environment: { hostId: expected } } } });
  expect(f.mint).not.toHaveBeenCalled();
  await f.start(f.request);
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ environment: { ...environment, hostId: expected } }));
});
it("rejects a new workspace with no resolvable host before minting", async () => {
  const f = await fixture();
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId: null }));
  f.harness.sdk.stub("projects.get", async () => ({ gitRemoteUrl: f.repo, sources: [] }));
  await f.write("worktree", { type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } });
  await expect(f.start(f.request)).rejects.toThrow("Cannot resolve execution host");
  expect(f.mint).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
});

it("counts coded and uncoded builder exits without retaining free-form diagnostics", async () => {
  const f = await fixture();
  const fail = async (firstLine: string, lastLine: string) => {
    await writeFile(join(f.repo, "builder.py"), `import sys\nprint(${JSON.stringify(firstLine)}, file=sys.stderr)\nprint(${JSON.stringify(lastLine)}, file=sys.stderr)\nsys.exit(1)\n`);
    f.git("add", "."); f.git("commit", "-m", "Update builder exit");
  };
  await fail("private diagnostic", '{"reasonCode":"missing_required_sections"}');
  await expect(f.start(f.request)).rejects.toThrow("private diagnostic");
  await fail("private diagnostic", '{"reasonCode":"Not a code"}');
  await expect(f.start({ ...f.request, dryRun: true })).rejects.toThrow("private diagnostic");
  await fail('{"reasonCode":"unknown_role"}', "private diagnostic");
  await expect(f.start({ ...f.request, dryRun: true })).rejects.toThrow("private diagnostic");
  await fail('{"reasonCode":"unknown_role"}', '{"reasonCode":"legacy_reason"}');
  await expect(f.start({ ...f.request, dryRun: true })).rejects.toThrow("legacy_reason");
  const report = await f.report({ events: true });
  expect(report.projects[0]?.refusals).toEqual([
    { operation: "dry-run", reason: "builder:unknown_role", count: 2 },
    { operation: "dry-run", reason: "builder_error", count: 1 },
    { operation: "start", reason: "builder:missing_required_sections", count: 1 },
  ]);
  expect(report.events).toMatchObject([
    { operation: "dry-run", reason: "builder:unknown_role", stderr: '{"reasonCode":"unknown_role"}' },
    { operation: "dry-run", reason: "builder:unknown_role", stderr: '{"reasonCode":"unknown_role"}' },
    { operation: "dry-run", reason: "builder_error", stderr: null },
    { operation: "start", reason: "builder:missing_required_sections", stderr: null },
  ]);
  expect(f.mint).not.toHaveBeenCalled();
});

it("ranks ordinary Script starts by verified quota and reports each decision", async () => {
  const f = await machineFixture();
  const hostId = f.host.id;
  const eligible = [{ providerId: "codex", model: "gpt-6.1-sol" },
    { providerId: "claude-code", model: "claude-opus-5-5" }];
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("system.providerStates", async () => ({
    providers: eligible.map(({ providerId }) => ({ providerId, status: "ready" })),
  }));
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({
    models: [{ id: eligible.find(entry => entry.providerId === providerId)?.model }],
  }));
  f.harness.sdk.stub("providers.list", async () => []);
  let cloudReady = false;
  f.harness.sdk.stub("plugins.callRpc", async ({ input }: { input: { roomFor?: { providerId: string }[] } }) => {
    if (!input.roomFor || !cloudReady) throw new Error("Quota refresh unavailable");
    return { version: 1, roomScores: input.roomFor.filter(entry => entry.providerId === "claude-code").map(entry => ({
      ...entry, hostId, state: "known", coverage: { usable: 1, measured: 1, paidKeys: 0 },
      windows: [{ key: "weekly", accountId: "example-account", usedPercent: 20,
        observedAt: 1, resetsAt: 4_000_000_000_000, lengthMs: 604_800_000 }], score: 0.6, reasonCode: null,
      observedAt: Date.now() - 10, validUntil: Date.now() + 10_000,
    })) };
  });
  const policy = { eligible, orderedFallback: true };
  await f.write("Select provider.", undefined, policy);
  await expect(f.v2()).resolves.toMatchObject({ outcome: "refused", reasonCode: "quota_unavailable", retryable: true });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  cloudReady = true;
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({
    build: { spawn: { providerId: "claude-code", model: "claude-opus-5-5" } },
  });
  await f.write("Reverse the eligible set.", undefined, { ...policy, eligible: [...eligible].reverse() });
  await f.start(f.request);
  expect(f.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: "claude-code", model: "claude-opus-5-5" }));
  expect((await f.report({ events: true })).selectionEvents).toMatchObject([
    { state: "selected", operation: "start", selected: { providerId: "claude-code" } },
    { state: "selected", operation: "dry-run", reasonCode: "quota_room", candidates: [
      { providerId: "codex", scoreState: "unknown" }, { providerId: "claude-code", score: 0.6 },
    ] },
    { state: "held", reasonCode: "quota_unavailable", evidenceAt: expect.any(Number), selected: null },
  ]);
});

it("routes an author only with verified room and records an explicit pin", async () => {
  const f = await machineFixture();
  const hostId = f.host.id;
  const eligible = [{ providerId: "codex", model: "model-a" }, { providerId: "claude-code", model: "model-b" }];
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: eligible.map(row => ({ providerId: row.providerId, status: "ready" })) }));
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({ models: [{ id: eligible.find(row => row.providerId === providerId)?.model }] }));
  f.harness.sdk.stub("providers.list", async () => []);
  let otherScore = 0;
  let authorScore = 0.8;
  f.harness.sdk.stub("plugins.callRpc", async ({ input }: { input: { roomFor?: { providerId: string }[] } }) => {
    if (!input.roomFor) throw new Error("Unavailable");
    return { version: 1, roomScores: input.roomFor.map(row => ({ ...row, hostId, state: "known", score: row.providerId === "codex" ? otherScore : authorScore,
      reasonCode: null, observedAt: Date.now() - 10, validUntil: Date.now() + 10000,
      coverage: { usable: 1, measured: 1, paidKeys: 0 }, windows: [{ key: "weekly", accountId: "example", usedPercent: 20, observedAt: 1, resetsAt: 4_000_000_000_000, lengthMs: 604_800_000 }] })) };
  });
  const policy = { eligible, reviewAuthorFallback: "claude-code" };
  await f.write("Author fallback.", undefined, policy, undefined, { model: "model-a" });
  const fallback = await f.start({ ...f.request, dryRun: true });
  expect(fallback).toMatchObject({ build: { spawn: { providerId: "claude-code", model: "model-b" }, brief: expect.stringContaining("other providers lack confirmed readiness") } });
  expect((await f.report({ events: true })).selectionEvents).toMatchObject([{ reasonCode: "author_fallback", operation: "dry-run", selected: { providerId: "claude-code", modelId: "model-b" } }]);
  otherScore = 0.1;
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { providerId: "codex" } } });
  otherScore = 0; authorScore = 0;
  await expect(f.v2()).resolves.toMatchObject({ outcome: "refused", reasonCode: "quota_unavailable" });
  await f.write("Pin author.", undefined, { ...policy, pinned: true, reason: "Requested review" }, undefined, { providerId: "claude-code", model: "model-b" });
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { brief: expect.stringContaining("Requested review") } });
  expect((await f.report({ events: true })).selectionEvents?.[0]).toMatchObject({ reasonCode: "author_pin", selectionReason: "Requested review", selected: { providerId: "claude-code", modelId: "model-b" } });
});

it("keeps old builder compatibility and checks review author pins", () => {
  const script = `import importlib.util, os
spec = importlib.util.spec_from_file_location('builder', 'examples/work-board/build.py')
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
a = {'providerId':'author','model':'a','reasoningLevel':'high'}
c = {'providerId':'other','model':'b'}
config = {'roles': {'review':[a,c], 'plan-review':[a,c]}}
for role in config['roles']:
 os.environ.pop('BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK', None)
 choice, policy = b.role_route(config, role, 'author', None, None, None)
 assert choice == c and policy['eligible'] == [c] and 'reviewAuthorFallback' not in policy
 os.environ['BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK'] = '1'
 choice, policy = b.role_route(config, role, 'author', None, None, None)
 assert choice == c and policy['reviewAuthorFallback'] == 'author'
 choice, policy = b.role_route(config, role, 'author', 'author', None, 'reason')
 assert choice == a and policy['pinned']
 try: b.role_route(config, role, 'author', 'author', None, None)
 except b.Refusal: pass
 else: raise AssertionError('author pin requires reason')
only = {'roles': {'review':[a]}}
os.environ.pop('BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK')
try: b.role_route(only, 'review', 'author', None, None, None)
except b.Refusal: pass
else: raise AssertionError('old server excludes author')
os.environ['BB_SPAWN_GATE_REVIEW_AUTHOR_FALLBACK'] = '1'
assert b.role_route(only, 'review', 'author', None, None, None)[0] == a
`;
  execFileSync("python3", ["-B", "-c", script], { cwd: process.cwd() });
});

it("retains pace notices and pinned reason checks for explicit selections", async () => {
  const f = await machineFixture();
  const hostId = f.host.id;
  const observedAt = Date.now() - 1000;
  const eligible = [{ providerId: "codex", model: "gpt-6.1-sol" }];
  let usedPercent = 52;
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("providers.list", async () => [{ id: "codex", pluginId: "provider-codex" }]);
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method }: { pluginId: string; method: string }) => {
    if (pluginId !== "provider-codex") throw new Error("Plugin not installed");
    const window = { kind: "weekly", label: "Weekly limit", usedPercent,
      resetsAt: new Date(observedAt + 0.69 * 604_800_000).toISOString(), model: null };
    return method.endsWith("listResources")
      ? { resources: [{ id: "codex", providerId: "codex", scope: { kind: "host", hostId } }] }
      : { observedAt, usage: { status: "ok", windows: [window] } };
  });
  const pin = { eligible, pinned: true };
  await f.write("Pinned launch.", undefined, pin, undefined, { model: eligible[0].model });
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "over_pace", retryable: true });
  expect(f.mint).not.toHaveBeenCalled();
  const reason = "Stay on exact model.";
  await f.write("Pinned override.", undefined, { ...pin, reason }, undefined, { model: eligible[0].model });
  expect(await f.start(f.request)).toMatchObject({ providerPace: { overridden: true, override: { reason } } });
  expect((await f.report({ events: true })).overrides).toMatchObject([{ providerId: "codex", reason }]);
  await f.write("One eligible provider.", undefined, { eligible });
  const notice = { providerId: "codex", reasonCode: "no_eligible_alternative" };
  const cliArgs = ["start", "--project", f.request.projectId, "--parent-thread", f.request.parentThreadId];
  const preview = await f.harness.behavior.runCli([...cliArgs, "--dry-run"]);
  expect(preview.stderr).toContain("No alternative provider was eligible.");
  expect(JSON.parse(preview.stdout!)).toMatchObject({ providerPace: { notice } });
  expect(await f.report({ events: true })).not.toHaveProperty("paceNotices");
  const started = await f.harness.behavior.runCli([...cliArgs, "--json"]);
  expect(JSON.parse(started.stdout!)).toMatchObject({ providerPace: { notice }, threadId: "thr_child" });
  expect((await f.report({ projectId: f.request.projectId, events: true })).paceNotices).toMatchObject([notice]);
  f.harness.sdk.stub("projects.list", async () => [
    { id: f.request.projectId, name: "Example" }, { id: "proj_other", name: "Other" },
  ]);
  expect(await f.report({ projectId: "proj_other", events: true })).not.toHaveProperty("paceNotices");
  usedPercent = 20;
  expect((await f.start({ ...f.request, dryRun: true })).providerPace?.notice).toBeUndefined();
  expect(await f.report({ events: true })).not.toHaveProperty("selectionEvents");
});

it("delegates pooled quotas and treats unknown routing as no evidence", async () => {
  const f = await fixture();
  const hostId = "host_example";
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: hostId }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "account-pool", enabled: true }] }));
  f.harness.sdk.stub("providers.list", async () => [{ id: "codex", pluginId: "provider-codex" }]);
  let routing = { claude: true, codex: true };
  let parent: { mode: string; availability: typeof routing } | null = null;
  let fail = false;
  const observedAt = Date.now() - 1000;
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method }: { pluginId: string; method: string }) => {
    if (pluginId === "account-pool" && !fail) return { routing, parent, accepting: false, accounts: [] };
    if (pluginId === "provider-codex") return method.endsWith("listResources")
      ? { resources: [{ id: "resource", providerId: "codex", scope: { kind: "host", hostId } }] }
      : { observedAt, usage: { status: "ok", windows: [{ kind: "weekly", label: "Weekly", usedPercent: 20,
        resetsAt: new Date(observedAt + 302_400_000).toISOString(), model: null }] } };
    throw new Error("unavailable");
  });
  const policy = { eligible: [{ providerId: "codex" }, { providerId: "claude-code" }], pinned: true };
  const assess = (host: string | undefined = hostId) => assessPace(f.bb, policy, policy.eligible[0], host, 1.25, new AbortController().signal);
  expect((await assess()).report.providers).toMatchObject([{ sourceKind: "account-pool", pace: null }, { sourceKind: "account-pool", pace: null }]);
  parent = { mode: "proxy", availability: { claude: true, codex: true } };
  expect((await assess()).report.providers[0]).toMatchObject({ sourceKind: "account-pool", pace: null });
  parent = { mode: "isolate", availability: { claude: false, codex: false } };
  expect((await assess()).report.providers[0]).toMatchObject({ sourceKind: "account-pool", pace: null });
  expect((await assess("host_other")).report.providers[0]).toMatchObject({ source: null, pace: null });
  fail = true;
  expect((await assess()).report.providers[0]).toMatchObject({ source: null, pace: null });
  fail = false; parent = { mode: "proxy", availability: { claude: true, codex: false } };
  expect((await assess()).report.providers[0]).toMatchObject({ sourceKind: "provider", usedPercent: 20, pace: expect.closeTo(0.4) });
  parent = { mode: "unexpected", availability: { claude: true, codex: true } };
  expect((await assess()).report.providers[0]).toMatchObject({ source: null, pace: null });
  parent = null; routing = { claude: false, codex: false };
  expect((await assess()).report.providers[0]).toMatchObject({ sourceKind: "provider", usedPercent: 20 });
  f.harness.sdk.stub("plugins.list", async () => { throw new Error("inventory unavailable"); });
  expect((await assess()).report.providers[0]).toMatchObject({ source: null, pace: null });
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "account-pool", enabled: true }] }));
  f.harness.sdk.stub("system.config", async () => { throw new Error("config unavailable"); });
  expect((await assess()).report.providers[0]).toMatchObject({ source: null, pace: null });
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  expect((await assess()).report.providers[0]).toMatchObject({ sourceKind: "provider", usedPercent: 20 });
});

it("keeps pooled pins and never uses pooled alternatives for pace fallback", async () => {
  const f = await fixture();
  const hostId = "host_example", observedAt = Date.now() - 1000;
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: hostId }));
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "account-pool", enabled: true }] }));
  f.harness.sdk.stub("providers.list", async () => ["codex", "claude-code"].map(id => ({ id, pluginId: `provider-${id}` })));
  let routing = { codex: true, claude: false };
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method }: { pluginId: string; method: string }) => {
    if (pluginId === "account-pool") return { routing, parent: null, accepting: false, accounts: [{ status: "exhausted" }] };
    if (!pluginId.startsWith("provider-")) throw new Error("unavailable");
    const providerId = pluginId.slice("provider-".length);
    if (method.endsWith("listResources")) return { resources: [{ id: providerId, providerId, scope: { kind: "host", hostId } }] };
    return { observedAt, usage: { status: "ok", windows: [{ kind: "weekly", label: "Weekly", model: null,
      usedPercent: providerId === "codex" ? 90 : 10, resetsAt: new Date(observedAt + 302_400_000).toISOString() }] } };
  });
  const eligible = [{ providerId: "codex" }, { providerId: "claude-code" }];
  await f.write("Pooled pin", undefined, { eligible, pinned: true });
  expect(await f.start(f.request)).toMatchObject({ threadId: "thr_child", providerPace: { overridden: false,
    providers: [{ sourceKind: "account-pool", pace: null }, { sourceKind: "provider", usedPercent: 10 }] } });
  expect(f.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "codex" }));
  const assess = () => assessPace(f.bb, { eligible, orderedFallback: true }, eligible[0], hostId,
    1.25, new AbortController().signal);
  expect((await assess()).fallback).toBeUndefined();
  routing = { codex: false, claude: true };
  await expect(assess()).rejects.toThrow("No eligible alternative has room");
  expect(f.spawn).toHaveBeenCalledTimes(1);
});

it("uses fresh Tokenomos windows, preserves nulls, and falls back per eligible account", async () => {
  const f = await fixture();
  const hostId = "host_example";
  const observedAt = Date.now() - 60_000;
  const week = 604_800_000;
  const resetsAt = observedAt + week * (1 - 0.011805555555555555);
  const window = {
    key: "Weekly limit", label: "Weekly limit", kind: "weekly", model: null as string | null,
    usedPercent: 1, resetsAt, asOf: observedAt, elapsedShare: 0.011805555555555555,
    forecastPercent: 40.76447105788423 as number | null, pace: 0.4076447105788423 as number | null,
    room: true as boolean | null, stale: false,
    forecast: { method: "previous-window" as string | null, reason: null as string | null },
  };
  const poolWindow = {
    windowMinutes: 10_080, utilization: 0.52, observedAt, status: null,
    resetAt: observedAt + Math.round(week * 0.69),
  };
  const poolAccount = {
    id: "pool-example", provider: "claude", enabled: true, status: "ready",
    limitWindows: [poolWindow], familyWeekly: {} as Record<string, typeof poolWindow>,
  };
  const account = (providerId: string, pluginId: string, resourceId: string) => {
    const source = { pluginId, resourceId };
    return {
      providerId, host: null as { id: string } | null, source, sources: [source],
      status: "ok", observedAt, stale: false, windows: [{ ...window }],
    };
  };
  const claude = account("claude-code", "provider-claude", "resource-example");
  const codex = account("codex", "provider-codex", "resource-example");
  claude.sources.push({ pluginId: "provider-claude", resourceId: "native-example" });
  claude.source = claude.sources[1];
  let limitsAvailable = true;
  const accounts = [claude, codex];
  const calls = vi.fn(async ({ pluginId, method, input }: { pluginId: string; method: string; input: unknown }) => {
    if (pluginId === "tokenomos") {
      expect(input).toEqual({ hostId });
      if (!limitsAvailable) throw new Error("Tokenomos unavailable");
      return { version: 1, now: observedAt + 60_000, accounts };
    }
    if (pluginId === "account-pool") {
      return { accepting: true, routing: { claude: true, codex: false }, parent: null, accounts: [poolAccount] };
    }
    if (method.endsWith("listResources")) {
      return { resources: [{ id: "resource-example", providerId: pluginId === "provider-claude" ? "claude-code" : "codex", scope: { kind: "host", hostId } }] };
    }
    return { observedAt, usage: { status: "ok", windows: [{
      label: "Weekly limit", kind: "weekly", model: null, usedPercent: 60,
      resetsAt: new Date(observedAt + week / 2).toISOString(),
    }] } };
  });
  f.harness.sdk.stub("plugins.callRpc", calls);
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("providers.list", async () => [
    { id: "codex", pluginId: "provider-codex" }, { id: "claude-code", pluginId: "provider-claude" },
  ]);
  const eligible = [{ providerId: "codex" }, { providerId: "claude-code", model: "claude-sonnet-example" }];
  const ordered = { eligible, orderedFallback: true };
  const preview = () => f.start({ ...f.request, dryRun: true });
  const assess = () => assessPace(f.bb, ordered, eligible[0], hostId, 1.25, new AbortController().signal);
  expect(await assess()).toMatchObject({
    report: { providers: [
      { sourceKind: "tokenomos", pace: window.pace, forecastPercent: window.forecastPercent },
      { sourceKind: "tokenomos", pace: window.pace, forecastPercent: window.forecastPercent },
    ] },
    summary: expect.stringContaining("40.8% forecast at reset (tokenomos · Weekly limit)"),
  });
  expect(calls.mock.calls.filter(([call]) => call.pluginId === "tokenomos")).toHaveLength(1);
  Object.assign(codex.windows[0], { pace: 5, forecastPercent: 500, room: false });
  expect(await assess()).toMatchObject({
    report: { fallback: { fromProviderId: "codex", toProviderId: "claude-code", pace: 5 } },
  });
  Object.assign(claude.windows[0], { pace: null, forecastPercent: null, room: null,
    forecast: { method: null, reason: "no-previous-window" } });
  await expect(assess()).rejects.toThrow("no-previous-window");
  await f.write("Pinned Tokenomos reading.", undefined, { eligible, pinned: true });
  await expect(preview()).rejects.toThrow("Pinned provider codex");
  Object.assign(codex.windows[0], { pace: null, forecastPercent: null, room: null,
    forecast: { method: null, reason: "no-previous-window" } });
  expect(await preview()).toMatchObject({
    providerPace: { overridden: false, providers: [{ sourceKind: "tokenomos", pace: null }, {}] },
    build: { spawn: { providerId: "codex" }, brief: expect.stringContaining("unknown forecast: no-previous-window") },
  });

  calls.mockClear();
  const unresolved = await assessPace(f.bb, ordered, eligible[0], undefined, 1.25, new AbortController().signal);
  expect(unresolved.report.providers).toMatchObject([{ source: null, pace: null }, { source: null, pace: null }]);
  expect(calls).not.toHaveBeenCalled();
}, 15_000);

it("returns confirmed builder refusals only from v2 and retains legacy error text", async () => {
  const f = await fixture();
  const commit = async (script: string) => {
    await writeFile(join(f.repo, "builder.py"), script);
    f.git("add", ".");
    f.git("commit", "-m", "Change builder");
  };
  for (const [first, later, reasonCode, retryable] of [
    ['{"reasonCode":"host_full","retryable":true}', "", "builder:host_full", true],
    ['{"reasonCode":"host_full","retryable":false}', "", "builder:host_full", false],
    ['{"reasonCode":"host_full"}', "", "builder:host_full", false],
    ['{"reasonCode":"host_full","retryable":"true"}', "", "builder:host_full", false],
    ['{"reasonCode":"host_full","retryable":false,"retryable":true}', "", "builder:host_full", true],
    ['{"reasonCode":"host_full","retryable":true,"extra":null}', "", "builder_error", false],
    ["Explanation", '{"reasonCode":"host_full","retryable":true}', "builder_error", false],
    ['{"outcome":"refused","reasonCode":"over_pace","retryable":true,"message":"spoof"}', "", "builder_error", false],
  ] as const) {
    await commit(`import sys\nprint(${JSON.stringify(first)}, file=sys.stderr)\nprint(${JSON.stringify(later)}, file=sys.stderr)\nsys.exit(7)\n`);
    expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "refused", reasonCode, retryable, message: expect.stringContaining("exited 7:") });
  }
  await expect(f.start(f.request)).rejects.toThrow("exited 7:");
  await commit('print("{}")\n');
  await expect(f.start(f.request)).rejects.toHaveProperty("name", "ZodError");
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_output", retryable: false });
  await commit('print("x" * 1048577)\n');
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "builder_output_limit", retryable: false });

  await commit('import time\ntime.sleep(10)\n');
  const originalTimeout = globalThis.setTimeout;
  const shortenBuilderTimeout = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) =>
    originalTimeout(callback, delay === 60_000 ? 200 : delay, ...args));
  try {
    expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "builder_timeout", retryable: false });
  } finally {
    shortenBuilderTimeout.mockRestore();
  }
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  await f.write("Successful builder.");
  const builderPath = join(f.repo, "builder.py");
  await commit((await readFile(builderPath, "utf8")) + '\nprint(\'{"reasonCode":"host_full","retryable":true}\', file=sys.stderr)\n');
  expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "success", result: { dryRun: true } });
  f.mint.mockRejectedValueOnce(new Error("mint uncertain"));
  await expect(f.v2()).rejects.toThrow("mint uncertain");
  f.spawn.mockRejectedValueOnce(new Error("spawn response lost"));
  await expect(f.v2()).rejects.toThrow("spawn response lost");
  expect(f.revoke).toHaveBeenCalledWith("test-token");
  expect(await f.v2()).toMatchObject({ outcome: "success", result: { dryRun: false, threadId: "thr_child" } });
}, 15_000);

it("classifies request and placement failures before minting", async () => {
  const f = await machineFixture();
  const refusal = async (reasonCode: string, retryable: boolean, overrides = {}) =>
    expect(await f.v2(overrides)).toMatchObject({ outcome: "refused", reasonCode, retryable });
  await refusal("invalid_parent", false, { projectId: "proj_other" });
  const notFound = Object.assign(new Error("Parent missing"), { code: "not_found" });
  f.harness.sdk.stub("threads.get", async () => { throw notFound; });
  await refusal("invalid_parent", false);
  await expect(f.start(f.request)).rejects.toBe(notFound);
  f.harness.sdk.stub("threads.get", async () => { throw new Error("Parent lookup failed"); });
  await expect(f.v2()).rejects.toThrow("Parent lookup failed");
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId: null }));
  f.policy.method = "instruction";
  await refusal("wrong_mode", false);
  f.policy.method = "script";
  f.policy.remote = "-invalid";
  await refusal("invalid_builder_config", false);
  f.policy.remote = "";
  f.policy.script = "missing.py";
  await refusal("builder_unavailable", false);
  f.policy.script = "builder.py";
  await refusal("invalid_machine", false, { machine: "missing" });
  f.harness.sdk.stub("hosts.list", async () => [f.host, { ...f.host, id: "host_other" }]);
  await refusal("invalid_machine", false, { machine: f.host.name });
  f.harness.sdk.stub("hosts.list", async () => [f.host]);
  const machine = { machine: f.host.id };
  f.host.status = "disconnected";
  await refusal("machine_unavailable", true, machine);
  f.host.status = "connected";
  f.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("Slots unavailable"); });
  await refusal("slots_status_unavailable", true, { ...machine, requiresHeavyLease: true });
  await f.write("Heavy lease", undefined, undefined, true);
  await refusal("slots_status_unavailable", true, machine);
  f.harness.sdk.stub("plugins.callRpc", async () => ({ ok: true, data: { localHostId: "host_other" } }));
  await refusal("slots_status_unavailable", true, machine);
  f.harness.sdk.stub("plugins.callRpc", async () => ({ ok: true, data: { localHostId: f.host.id, leaseHosts: {} } }));
  await refusal("heavy_slots_unsupported", false, machine);
  await refusal("heavy_slots_unsupported", false, { ...machine, requiresHeavyLease: true });
  await f.write("Check explicit placement");
  f.provider.status = "unavailable";
  await refusal("provider_not_ready", true, machine);
  f.files.mockRejectedValueOnce(new Error("Workspace unavailable"));
  await refusal("invalid_placement", false, machine);
  await f.write("Provider not allowed", undefined, { eligible: [{ providerId: "claude-code" }] });
  await refusal("provider_not_allowed", false);
  await f.write("Pending parent environment", undefined, { eligible: [{ providerId: "codex" }] });
  await refusal("parent_not_ready", true);
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
}, 15_000);

it("keeps Git process failures and cancellations outside the refusal result", async () => {
  const f = await fixture();
  f.git("symbolic-ref", "HEAD", "refs/heads/missing");
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "builder_unavailable", message: expect.stringContaining("default branch") });
  f.policy.branch = "missing";
  await expect(f.v2()).rejects.toThrow("git exited");
  f.git("symbolic-ref", "HEAD", "refs/heads/main");
  f.policy.branch = "main";
  f.policy.script = "../builder.py";
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_config" });

  await writeFile(join(f.repo, "builder"), "#!/no-such-interpreter-example\n", { mode: 0o755 });
  f.git("add", "builder");
  f.git("commit", "-m", "Add builder");
  f.policy.script = "builder";
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "builder_unavailable", message: expect.stringContaining("ENOENT") });

  const abort = new AbortController();
  f.harness.sdk.stub("threads.get", async () => {
    abort.abort();
    return makeThreadResponse({ projectId: "proj_other" });
  });
  await expect(startV2(f.start, f.request, abort.signal)).rejects.toThrow("Use a parent thread");
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
}, 15_000);

it("resolves model tiers and refuses every other provider and model pair before mint", async () => {
  const f = await fixture();
  const refused = async (code: string, message: string) => {
    expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: code, retryable: false, message: expect.stringContaining(message) });
  };
  await f.write("first", undefined, undefined, false, { model: "any-model" });
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { providerId: "codex", model: "any-model" } } });
  await f.write("first", undefined, undefined, false, { tier: "sol" });
  await refused("unknown_tier", "This project has no model tiers.");
  await f.write("first", undefined, undefined, false, { tier: "constructor" });
  await refused("unknown_tier", "This project has no model tiers.");
  await f.write("first", undefined, undefined, false, { tier: "sol" });

  f.policy.modelTiers = { sol: "codex/sol-current", opus: "claude-code/opus-current", local: "local-models/host-example/model:q4" };
  const dry = await f.start({ ...f.request, dryRun: true });
  expect(dry).toMatchObject({ build: { spawn: { providerId: "codex", model: "sol-current" } } });
  expect(dry.dryRun && dry.build.spawn).not.toHaveProperty("tier");
  await f.start(f.request);
  expect(f.spawn).toHaveBeenCalledOnce();
  expect(f.spawn.mock.calls[0][0]).toMatchObject({ providerId: "codex", model: "sol-current" });
  expect(f.spawn.mock.calls[0][0]).not.toHaveProperty("tier");
  expect(f.mint.mock.calls[0][0].brief).not.toContain("sol-current");

  await f.write("first", undefined, undefined, false, { tier: "local", providerId: null });
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { providerId: "local-models", model: "host-example/model:q4" } } });
  await f.write("first", undefined, undefined, false, { tier: "opus" });
  await refused("invalid_builder_output", "Tier opus runs on claude-code. Set providerId to claude-code or omit it.");
  await f.write("first", undefined, undefined, false, { tier: "sol", model: "sol-current" });
  await refused("invalid_builder_output", "not both");
  await f.write("first", undefined, undefined, false, { tier: "luna" });
  await refused("unknown_tier", 'Unknown model tier "luna". Use one of: local, opus, sol.');
  await f.write("first", undefined, undefined, false, { tier: "constructor" });
  await refused("unknown_tier", 'Unknown model tier "constructor". Use one of: local, opus, sol.');

  await f.write("first", undefined, undefined, false, { model: "gpt-1-sol" });
  await refused("model_not_current", "gpt-1-sol is not the current sol model. Name the tier sol instead of a model ID; it starts sol-current.");
  await f.write("first", undefined, undefined, false, { model: "other-model" });
  await refused("model_not_current", "other-model is not a current codex model. Name a tier instead of a model ID: sol (sol-current).");
  await f.write("first", undefined, undefined, false, { providerId: "antigravity", model: "gemini-example" });
  await refused("model_not_current", "antigravity has no model tier in this project, so gemini-example cannot start.");
  await f.write("first", undefined, undefined, false, { providerId: null, model: "sol-current" });
  await refused("invalid_builder_output", "Set spawn.providerId with spawn.model, or name a tier.");
  await f.write("first", undefined, undefined, false, { providerId: "claude-code", model: "sol-current" });
  await refused("model_not_current", "sol-current is not a current claude-code model.");
  await f.write("first");
  await refused("tier_required", "Name a model tier for the child: local, opus, sol.");

  await f.write("first", undefined, { eligible: [{ providerId: "codex", tier: "sol" }, { providerId: "claude-code", model: "claude-opus-old" }] }, false, { tier: "sol" });
  await refused("model_not_current", "claude-opus-old is not the current opus model.");
  await f.write("first", undefined, { eligible: [{ providerId: "codex", tier: "opus" }] }, false, { tier: "sol" });
  await refused("invalid_builder_output", "Tier opus runs on claude-code. Set providerId to claude-code.");
  expect(f.mint).toHaveBeenCalledOnce();
  const reasons = (await f.report({})).projects[0]?.refusals.map(({ reason }) => reason);
  expect(reasons).toEqual(expect.arrayContaining(["unknown_tier", "model_not_current", "tier_required", "invalid_builder_output"]));
}, 15_000);

it("resolves eligible tiers before the pinned provider check", async () => {
  const f = await fixture();
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("Plugin not installed"); });
  f.policy.modelTiers = { sol: "codex/sol-current", opus: "claude-code/opus-current" };
  await f.write("first", undefined, { eligible: [{ providerId: "codex", tier: "sol" }, { providerId: "claude-code", tier: "opus" }], pinned: true }, false, { tier: "sol" });
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({
    build: { spawn: { model: "sol-current" }, providerPolicy: { eligible: [{ providerId: "codex", model: "sol-current" }, { providerId: "claude-code", model: "opus-current" }] } },
  });
});

it("starts a card-mode child from the project template and refuses an exhausted provider", async () => {
  let source: ProcessSource | null = null;
  const f = await fixture(async () => source);
  await mkdir(join(f.repo, ".bb"));
  await mkdir(join(f.repo, "docs", "roles"), { recursive: true });
  const front = { version: 1, title: "{card} {role} · {Tier} {effort}: {task}", roleFile: "docs/roles/{role}.md", roles: { reader: { worktree: true } }, quotaLimits: { codex: 95 } };
  await writeFile(join(f.repo, ".bb", "brief.md"), `---\n${JSON.stringify(front)}\n---\nmarker v2 card={card} role={role} tier={tier} effort={effort} parent={parent}\n\nRole: {roleFile}\n\n## Dependencies\n{dependencies}\n\n## Task\n{task}\n`);
  await writeFile(join(f.repo, "docs", "roles", "reader.md"), "Reader role.\n");
  f.git("add", "."); f.git("commit", "-m", "template");
  source = { clonePath: f.repo, branch: "main", commit: f.git("rev-parse", "HEAD") };
  const card = JSON.stringify({ task: { id: "task_a", key: "EXA-1", description: "", status: "in_progress", archivedAt: null }, plan: { version: 3, approvedVersion: 3, state: "approved" }, project: { id: "tracker_example", linkedBbProjectId: "proj_example", statuses: [{ id: "in_progress" }] }, dependencies: { blockedBy: [{ key: "EXA-0", status: "in_progress" }] } });
  await writeFile(join(f.root, "bin", "bb"), `#!/bin/sh\nif [ "$2" = plan ]; then
  printf '%s' '{"requested":{"version":3},"section":"Build","body":"Implementation steps"}'
  exit 0
fi
if [ "$3" = EXA-404 ]; then printf '%s' '{"ok":false,"error":{"code":"task_not_found"}}'; exit 1; fi\nprintf '%s' '${card}'\n`, { mode: 0o755 });
  let used = 50, extra: number | null = null;
  const observedAt = Date.now() - 1000;
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => [{ id: "codex", pluginId: "provider-codex" }]);
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method }: { pluginId: string; method: string }) => {
    if (pluginId === "work-board") throw oldRoleCatalog();
    if (pluginId !== "provider-codex") throw new Error("Plugin not installed");
    return method.endsWith("listResources")
      ? { resources: [{ id: "codex", providerId: "codex", scope: { kind: "host", hostId: "host_example" } }] }
      : { observedAt, usage: { status: "ok", windows: [
        { kind: "weekly", label: "Weekly limit", usedPercent: used, resetsAt: new Date(observedAt + 302_400_000).toISOString(), model: null },
        ...extra === null ? [] : [{ kind: "weekly", label: "Weekly extra", usedPercent: extra, resetsAt: new Date(observedAt + 60_480_000).toISOString(), model: null }],
      ] } };
  });
  Object.assign(f.policy, { method: "card", templateFile: ".bb/brief.md", modelTiers: {} });
  const args = ["--card", "EXA-1", "--role", "reader", "--tier", "terra", "--effort", "medium", "--task", "Read the change"];
  expect(await f.v2({ args })).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_config", message: expect.stringContaining("Card mode needs model tiers") });
  f.policy.modelTiers = { terra: "codex/terra-current" };

  expect(await f.start({ ...f.request, args })).toMatchObject({ dryRun: false, sourceBranch: "main", sourceCommit: source.commit, threadId: "thr_child" });
  const spawned = f.spawn.mock.calls[0][0];
  expect(spawned).toMatchObject({
    providerId: "codex", model: "terra-current", reasoningLevel: "medium", parentNotifications: "stuck", title: "EXA-1 reader · Terra medium: Read the change",
    environment: { type: "host", hostId: "host_example", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } },
  });
  expect(spawned).not.toHaveProperty("tier");
  const brief = f.mint.mock.calls[0][0].brief;
  expect(brief).toContain(`marker v2 card=EXA-1 role=reader tier=terra effort=medium parent=thr_parent\n\nRole: ${join(f.repo, "docs/roles/reader.md")}\n\n## Dependencies\n- EXA-0: in_progress (not done: this work waits on it)`);
  expect(brief).toContain("## Provider pace\ncodex:");
  expect(brief).not.toContain("terra-current");

  Object.assign(f.policy, { planPartExperimentRole: "reader" });
  const planned = [...args, "--plan-part", "Build"];
  expect(await f.start({ ...f.request, args: planned, dryRun: true })).toMatchObject({
    dryRun: true, experimentArm: "B", build: { brief: expect.stringContaining("## Routing\nRead the change") },
  });
  expect(await f.start({ ...f.request, args: planned })).toMatchObject({ experimentArm: "B", threadId: "thr_child" });
  expect(f.mint).toHaveBeenLastCalledWith(expect.objectContaining({
    experiment: { arm: "B", card: "EXA-1", planPartRequested: true },
  }));
  expect(await f.start({ ...f.request, args })).toMatchObject({ experimentArm: "B", threadId: "thr_child" });

  used = 96;
  expect(await f.v2({ args: planned })).toMatchObject({ outcome: "refused", reasonCode: "quota_exhausted" });
  expect(await f.v2({ args })).toMatchObject({ outcome: "refused", reasonCode: "quota_exhausted", retryable: true, message: "codex weekly quota is 96% used (limit 95%). Retry after the window resets or choose another tier." });
  used = 90; extra = 96;
  // The 90% window has the higher pace; the limit still applies to the fuller 96% window.
  expect(await f.v2({ args })).toMatchObject({ outcome: "refused", reasonCode: "quota_exhausted", message: expect.stringContaining("96% used (limit 95%)") });
  expect(await f.v2({ args: ["--card", "EXA-404", ...args.slice(2)] })).toMatchObject({ outcome: "refused", reasonCode: "card_not_found", retryable: false });
  f.policy.templateFile = "";
  expect(await f.v2({ args })).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_config", message: expect.stringContaining("set templateFile") });
  expect(f.mint).toHaveBeenCalledTimes(3);
  expect(await f.report({ events: true })).toMatchObject({
    projects: [{ experimentArms: [
      { arm: "B", planPartRequested: false, starts: 1, refusals: 2 },
      { arm: "B", planPartRequested: true, starts: 1, refusals: 1 },
    ] }],
    experimentEvents: [
      { arm: "B", card: "EXA-1", planPartRequested: false, reason: "quota_exhausted", childThreadId: null },
      { arm: "B", card: "EXA-1", planPartRequested: false, reason: "quota_exhausted", childThreadId: null },
      { arm: "B", card: "EXA-1", planPartRequested: true, reason: "quota_exhausted", childThreadId: null },
      { arm: "B", card: "EXA-1", planPartRequested: false, reason: "success", childThreadId: "thr_child" },
      { arm: "B", card: "EXA-1", planPartRequested: true, reason: "success", childThreadId: "thr_child" },
    ],
  });
  expect(await f.report({ events: true })).not.toHaveProperty("selectionEvents");
  expect(f.harness.sdk.callsTo("plugins.callRpc").some(([arg]) =>
    typeof arg === "object" && arg !== null && "input" in arg &&
    typeof arg.input === "object" && arg.input !== null && "roomFor" in arg.input)).toBe(false);
  const events = (await f.report({ events: true })).events ?? [];
  expect(events.map(event => [event.reason, event.card])).toEqual(expect.arrayContaining([["quota_exhausted", "EXA-1"], ["card_not_found", "EXA-404"]]));
  f.policy.templateFile = ".bb/brief.md";
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "account-pool", enabled: true }] }));
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId }: { pluginId: string }) => {
    if (pluginId === "work-board") throw oldRoleCatalog();
    if (pluginId === "account-pool") return { routing: { codex: true, claude: true }, parent: null,
      accepting: false, accounts: [{ provider: "codex", enabled: true, status: "exhausted" }] };
    throw new Error("unavailable");
  });
  expect(await f.start({ ...f.request, args })).toMatchObject({ threadId: "thr_child", providerPace: {
    providers: [{ providerId: "codex", sourceKind: "account-pool", pace: null, usedPercent: null }],
  } });
});

async function recapFixture(mode: "script" | "card", templateRules: Record<string, unknown> = {}, enforceActiveCards = false, cardAdmissionRequired = false, templateBody = "{task}\n") {
  let source: ProcessSource | null = null;
  const f = await fixture(async () => source, enforceActiveCards);
  const card = {
    task: { id: "task_a", key: "EXA-1", status: "in_progress", archivedAt: null },
    project: {
      id: "tracker_example", linkedBbProjectId: f.request.projectId,
      statuses: ["in_progress", "done", "canceled", "released", "abandoned"].map(id => ({ id })),
    },
    plan: { version: 3, approvedVersion: 3, state: "approved" },
    dependencies: { blockedBy: [] },
  };
  const setCard = async (result: unknown) => {
    await writeFile(join(f.root, "bin", "bb"), `#!/bin/sh
if [ "$2" = plan ]; then
  printf '%s' '{"requested":{"version":3},"section":"Build","body":"Implementation steps"}'
  exit 0
fi
printf '%s' '${JSON.stringify(result)}'
`, { mode: 0o755 });
  };
  await setCard(card);

  if (mode === "card") {
    f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, archivedAt: Date.now() }));
    await writeFile(join(f.repo, "brief.md"), `---\n${JSON.stringify({ version: 1, title: "{role} {card}", ...templateRules })}\n---\n${templateBody}`);
    f.git("add", "brief.md");
    f.git("commit", "-m", "Add launch template");
    source = { clonePath: f.repo, branch: "main", commit: f.git("rev-parse", "HEAD"), cardAdmissionRequired };
    Object.assign(f.policy, { method: mode, templateFile: "brief.md", modelTiers: { standard: "codex/example-model" }, planPartExperimentRole: "executor" });
  }
  const argsFor = (role: string, part = false) => [
    "--card=EXA-1", "--role", role,
    ...(mode === "card" ? ["--tier", "standard", "--effort", "medium", "--task", "Build the change"] : []),
    ...(part ? ["--plan-part", "Build"] : []),
  ];
  return { ...f, card, setCard, argsFor };
}

it.each([
  { grants: "Review {card}.", usePlaceholder: true, missing: false },
  { grants: undefined, usePlaceholder: true, missing: true },
  { grants: "", usePlaceholder: true, missing: true },
  { grants: "  \t", usePlaceholder: true, missing: true },
  { grants: undefined, usePlaceholder: false, missing: false },
  { grants: undefined, usePlaceholder: false, missing: false, escaped: true },
])("reports missing role grants only for opted-in launches ($grants, $usePlaceholder, $escaped)", async ({ grants, usePlaceholder, missing, escaped }) => {
  const body = "{task}" + (usePlaceholder ? "\n\n## Grants\n{roleGrants}" : escaped ? "\n\n{{roleGrants}}" : "");
  const f = await recapFixture("card", { roles: { executor: { grants } } }, false, false, body);
  f.harness.sdk.stub("projects.list", async () => [
    { id: f.request.projectId, name: "Example" }, { id: "proj_other", name: "Other" },
  ]);
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "getTaskPlan") {
      return { recapGate: { enabled: false, blocked: false, reason: "off", recapRevision: null, approvedRecapRevision: null } };
    }
    if (method === "config.get") throw oldRoleCatalog();
    return { threadId: "thr_child" };
  });
  const request = { ...f.request, args: f.argsFor("executor") };
  const preview = await f.start({ ...request, dryRun: true });
  const started = await f.start(request);
  expect(preview.dryRun).toBe(true);
  if (!preview.dryRun) throw new Error("Expected a dry run");
  expect(preview.build.brief.includes("## Grants")).toBe(usePlaceholder && !missing);
  expect(f.mint).toHaveBeenCalledWith(expect.objectContaining({ brief: preview.build.brief }));
  const cli = await f.harness.behavior.runCli(["report", "--project", f.request.projectId, "--events"]);
  expect(cli.exitCode).toBe(0);
  const report = JSON.parse(cli.stdout!);
  expect(report.events).toEqual([]);
  if (missing) {
    const fields = {
      timestamp: expect.any(String), reasonCode: "role_grants_missing", projectId: f.request.projectId,
      card: "EXA-1", role: "executor", tier: "standard",
    };
    expect(report.roleGrantEvents).toEqual([
      { ...fields, operation: "start", sourceCommit: started.sourceCommit },
      { ...fields, operation: "dry-run", sourceCommit: preview.sourceCommit },
    ]);
  } else {
    expect(report).not.toHaveProperty("roleGrantEvents");
  }
  expect(await f.report({ projectId: "proj_other", events: true })).not.toHaveProperty("roleGrantEvents");
  expect(await f.report({ projectId: f.request.projectId })).not.toHaveProperty("roleGrantEvents");
});

it("starts a staffed Card launch from its bound brief and records the child before attachment", async () => {
  const f = await recapFixture("card", { quotaLimits: { codex: 95 }, requireCardParentRole: true }, true, true);
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "account-pool", enabled: true }] }));
  let parentRole = "lead";
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: f.request.parentThreadId, projectId: f.request.projectId, environmentId: "env_example", parentThreadId: "thr_ancestor",
  }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  const primary = { providerId: "codex", modelId: "example-model", effort: "medium" };
  const discovery = vi.fn(async () => ({
    models: [{ id: primary.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
  }));
  f.harness.sdk.stub("providers.models", discovery);
  const events: string[] = [];
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method, input }: { pluginId: string; method: string; input: { key?: string; attemptId?: string } }) => {
    if (pluginId === "account-pool") return { routing: { codex: true, claude: true }, parent: null, accepting: false, accounts: [] };
    if (method === "listTaskThreads") return { taskThreads: [
      { taskId: f.card.task.id, threadId: f.request.parentThreadId, role: parentRole, historicalLead: false },
    ] };
    if (input?.key === "manager") return { projectId: f.card.project.id, values: { manager: null } };
    if (method === "config.get") return roleCatalog("executor");
    if (method === "activeCards.reserve.v1") return {
      status: "off", attemptId: input.attemptId, taskId: f.card.task.id,
      workBoardProjectId: f.card.project.id, bbProjectId: f.request.projectId, revision: 0,
    };
    if (method === "taskThreadsAttach") {
      events.push("attach");
      return { threadId: "thr_child" };
    }
    throw new Error("Plugin unavailable");
  });
  const hooks = {
    beforeAdmission: vi.fn(async (_launch: Parameters<StaffedLaunch["hooks"]["beforeAdmission"]>[0]) => { events.push("gate"); }),
    child: vi.fn(() => { events.push("child"); }),
    attached: vi.fn(),
  };
  const staffed: StaffedLaunch = {
    binding: {
      attemptId: "attempt_example", projectId: f.request.projectId, taskId: f.card.task.id,
      roundId: "round_example", roundRevision: 1, role: "executor", parentThreadId: f.request.parentThreadId,
      kind: "automatic", profileKey: "standard",
      builderInputs: { task: "Build the change", brief: "Read /tmp/example/evidence.md" },
    },
    selected: { revision: "catalog-example", primary, equivalents: [] },
    hooks,
  };
  await expect(f.start(f.request, undefined, true, staffed)).resolves.toMatchObject({ dryRun: false, threadId: "thr_child", providerPace: { providers: [{ sourceKind: "account-pool", pace: null }] } });
  expect(f.mint).toHaveBeenCalledWith(expect.objectContaining({ brief: expect.stringContaining("Read /tmp/example/evidence.md"), verifiedCardAdmission: true }));
  expect(discovery).toHaveBeenCalledWith(expect.objectContaining({ providerId: "codex", hostId: "host_example", preferCached: false }));
  expect(hooks.beforeAdmission).toHaveBeenCalledWith({ catalogRevision: "catalog-example", actual: { ...primary, tier: "standard" } });
  expect(hooks.child).toHaveBeenCalledWith("thr_child");
  expect(hooks.attached).toHaveBeenCalledWith(true);
  expect(events).toEqual(["gate", "child", "attach"]);
  parentRole = "executor";
  const emergency: StaffedLaunch = {
    ...staffed, binding: { ...staffed.binding, kind: "emergency", actorThreadId: f.request.parentThreadId,
      reason: "Profile unavailable", selection: { kind: "explicit", ...primary } },
  };
  await expect(f.start(f.request, undefined, true, emergency)).rejects.toMatchObject({
    code: "gate_refused", message: expect.stringContaining("card_parent_role_forbidden"),
  });
  expect(f.mint).toHaveBeenCalledTimes(1);
});

it("resolves a Script builder's staffed v2 tier to the discovered family version", async () => {
  const f = await recapFixture("script");
  const primary = { providerId: "codex", modelId: "gpt-6.2-sol", effort: "medium" };
  f.policy.modelTiers.standard = "codex/gpt-6.1-sol";
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_example" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  f.harness.sdk.stub("providers.models", async () => ({
    models: [{ id: primary.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: primary.effort }] }],
  }));
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "getTaskPlan") return { recapGate: { enabled: false, blocked: false, reason: "off",
      recapRevision: null, approvedRecapRevision: null } };
    if (method === "config.get") throw oldRoleCatalog();
    return { threadId: "thr_child" };
  });
  const hooks = { beforeAdmission: vi.fn(async () => {}), child: vi.fn(), attached: vi.fn() };
  const staffed: StaffedLaunch = {
    protocol: 2, tier: "standard", expectedHostId: "host_example", hooks,
    binding: { attemptId: "attempt_example", projectId: f.request.projectId, taskId: f.card.task.id,
      roundId: "round_example", roundRevision: 1, role: "executor", parentThreadId: f.request.parentThreadId,
      kind: "automatic", selection: { strength: "strong", effort: "medium" }, builderInputs: { task: "Build the change" } },
    selected: { primary, equivalents: [], revision: "catalog-example" },
  };
  await f.write("Bound tier.", undefined, { eligible: [{ providerId: "codex", tier: "standard" }] },
    false, { tier: "standard", reasoningLevel: "medium" });
  expect(await f.start(f.request, undefined, true, staffed)).toMatchObject({ dryRun: false, threadId: "thr_child" });
  expect(f.spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: "codex", model: primary.modelId }));
  await f.write("Explicit model.", undefined, { eligible: [{ providerId: "codex", tier: "standard" }] },
    false, { model: "gpt-6.1-sol", reasoningLevel: "medium" });
  await expect(f.start(f.request, undefined, true, staffed)).rejects.toMatchObject({ reasonCode: "model_not_current" });
  expect(f.mint).toHaveBeenCalledOnce();
});

it("uses the pace engine only for verified same-ceiling and same-effort profile equivalents", async () => {
  const f = await recapFixture("card", { roles: { executor: { tiers: ["standard", "alternate"] } } }, false, false, "{task}\n\n{roleGrants}");
  f.policy.modelTiers.alternate = "claude-code/model-alternate";
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_example" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  const primary = { providerId: "codex", modelId: "example-model", effort: "medium" };
  const equivalent = { providerId: "claude-code", modelId: "model-alternate", effort: "medium" };
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({
    models: [{ id: providerId === primary.providerId ? primary.modelId : equivalent.modelId, reasoningDiscovery: "known",
      supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
  }));
  f.harness.sdk.stub("providers.list", async () => [primary, equivalent].map(tuple => ({
    id: tuple.providerId, pluginId: `provider-${tuple.providerId}`,
  })));
  const observedAt = Date.now() - 1000;
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method }: { pluginId: string; method: string }) => {
    if (method === "config.get") return roleCatalog("executor");
    if (method === "taskThreadsAttach") return { threadId: "thr_child" };
    if (!pluginId.startsWith("provider-")) throw new Error("Usage plugin unavailable");
    const providerId = pluginId.slice("provider-".length);
    if (method.endsWith("listResources")) {
      return { resources: [{ id: providerId, providerId, scope: { kind: "host", hostId: "host_example" } }] };
    }
    return { observedAt, usage: { status: "ok", windows: [{
      kind: "weekly", label: "Weekly limit", usedPercent: providerId === "codex" ? 85 : 12,
      resetsAt: new Date(observedAt + 302_400_000).toISOString(), model: null,
    }] } };
  });
  const hook = vi.fn();
  const staffed: StaffedLaunch = {
    binding: {
      attemptId: "attempt_example", projectId: f.request.projectId, taskId: f.card.task.id,
      roundId: "round_example", roundRevision: 1, role: "executor", parentThreadId: f.request.parentThreadId,
      kind: "automatic", profileKey: "standard", builderInputs: { task: "Build the change" },
    },
    selected: { revision: "catalog-example", primary, equivalents: [{ ...equivalent, effort: "high" }] },
    hooks: { beforeAdmission: hook, child: () => {}, attached: () => {} },
  };
  await expect(f.start(f.request, undefined, true, staffed)).rejects.toMatchObject({ code: "no_valid_equivalent" });
  expect(f.mint).not.toHaveBeenCalled();
  expect(await f.report({ events: true })).not.toHaveProperty("roleGrantEvents");
  staffed.selected.equivalents = [equivalent];
  await expect(f.start(f.request, undefined, true, staffed)).resolves.toMatchObject({
    providerPace: { fallback: { fromProviderId: "codex", toProviderId: "claude-code" } },
  });
  expect(hook).toHaveBeenCalledWith(expect.objectContaining({ actual: { ...equivalent, tier: "alternate" } }));
  expect((await f.report({ events: true })).roleGrantEvents).toMatchObject([
    { reasonCode: "role_grants_missing", operation: "start", tier: "alternate" },
  ]);
});

const pendingRecap = {
  enabled: true, blocked: true, reason: "recap_not_approved", recapRevision: 3, approvedRecapRevision: 2,
};

it.each(["script", "card"] as const)("checks exact Recap roles in %s mode with and without a plan part", async mode => {
  const f = await recapFixture(mode);
  let recapGate = pendingRecap;
  const call = vi.fn(async ({ method }: { method: string }) => method === "config.get"
    ? roleCatalog("executor", "designer", "qa", "planner", "critic", "scout", "executor-alt") : { plan: null, recapGate });
  f.harness.sdk.stub("plugins.callRpc", call);

  for (const [role, part, dryRun] of [
    ["executor", false, false],
    ["executor", true, true],
    ["designer", true, false],
    ["qa", false, true],
  ] as const) {
    expect(await f.v2({ args: f.argsFor(role, part), dryRun })).toEqual({
      outcome: "refused", reasonCode: "recap_approval_required", retryable: false,
      message: "EXA-1: Recap revision 3. The owner must press Approve on this Recap before starting.",
    });
  }
  expect(call).toHaveBeenCalledTimes(4);
  expect(call).toHaveBeenCalledWith(expect.objectContaining({
    pluginId: "work-board", method: "getTaskPlan", input: { taskId: "task_a" }, signal: expect.any(AbortSignal),
  }));

  for (const role of ["planner", "critic", "scout", "executor-alt"]) {
    expect(await f.v2({ args: f.argsFor(role), dryRun: true })).toMatchObject({ outcome: "success" });
  }
  expect(call.mock.calls.filter(([rpc]) => rpc.method === "getTaskPlan")).toHaveLength(4);
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();

  for (const reason of ["approved", "fast_path", "planning_not_required", "off"]) {
    recapGate = {
      enabled: reason !== "off", blocked: false, reason, recapRevision: 3,
      approvedRecapRevision: reason === "approved" ? 3 : 2,
    };
    expect(await f.v2({ args: f.argsFor("executor", reason === "approved"), dryRun: true })).toMatchObject({ outcome: "success" });
  }
});

it("uses the current Recap prerequisite and refuses an unfamiliar blocked reason", async () => {
  const f = await recapFixture("card");
  let recapGate: Record<string, unknown> = pendingRecap;
  f.harness.sdk.stub("plugins.callRpc", async () => ({ plan: null, recapGate }));
  for (const [reason, revision, message] of [
    ["plan_not_approved", null, "EXA-1: no current Recap revision. The card needs an approved plan. The owner must press Approve on the current Recap once it is ready."],
    ["recap_refresh_required", 3, "EXA-1: Recap revision 3. Refresh the Recap after the scope change. The owner must press Approve on the refreshed Recap."],
    ["recap_missing", null, "EXA-1: no current Recap revision. Add the current Recap. The owner must press Approve once it is available."],
    ["recap_changes_requested", 3, "EXA-1: Recap revision 3. Address the requested changes. The owner must press Approve on the updated Recap."],
    ["recap_not_approved", null, "EXA-1: no current Recap revision. The owner must press Approve on the current Recap once it is available."],
    ["future_reason", 3, "EXA-1: Recap revision 3. The owner must press Approve on the current Recap once it is ready."],
  ] as const) {
    recapGate = { ...pendingRecap, reason, recapRevision: revision };
    expect(await f.v2({ args: f.argsFor("executor") })).toEqual({
      outcome: "refused", reasonCode: "recap_approval_required", retryable: false, message,
    });
  }
});

it("needs confirmed off or legacy config after a failed or inconsistent Recap read", async () => {
  const f = await recapFixture("script");
  // Diagnostic emitted by the Work Board handler predating the Recap approval setting.
  const legacyDiagnostic = "Unknown setting requireRecapApproval; known: autoArchiveAfterDays, staleIdleMinutes, statusNotifications, archiveThreadsOnClose, archiveReviewerOnApproval, notifyManagerOnPlanScopeChange, steerReviewerVerdicts, checkReceipt, checkReadiness, doneRequiresReview, doneFromStatuses, strictPlanning, planning, attentionMode, manager, autoPause, queueMode, scheduledStartArgs, queueReminderRepeat, queueReminderIntervalMinutes, workingNotStartedMode, executorHolderRoles, prEvents, git.overlapRules, git.overlapEnabled, git.enabled, git.repositories, git.pollMinutes, git.lookbackDays, git.titleDiscovery, git.requiredChecks, git.prWaitIgnoredChecks, git.postMergeWorkflows, git.postMergeDays, checks.enabled, checks.remote, checks.branch, checks.script, checks.args, checks.intervalMinutes, checks.reminderHours, checks.snapshots";
  let recapGate: unknown;
  let planError: Error | undefined;
  let config: unknown = { projectId: "tracker_example", values: { requireRecapApproval: "on" } };
  const call = vi.fn(async ({ method, input }: { method: string; input: { key?: string } }) => {
    if (method === "getTaskPlan") {
      if (planError) throw planError;
      return { plan: null, recapGate };
    }
    if (input.key === "sessionRoles") return roleCatalog("executor");
    if (config instanceof Error) throw config;
    return config;
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  const args = ["--card", "EXA-1", "--role=executor"];
  const refused = {
    outcome: "refused", reasonCode: "recap_gate_unavailable", retryable: true,
    message: "EXA-1: Work Board could not verify Recap approval. Restore Work Board access and retry.",
  };
  for (const malformed of [
    undefined,
    { ...pendingRecap, enabled: false },
    { ...pendingRecap, blocked: false },
    { ...pendingRecap, reason: "approved" },
    { ...pendingRecap, reason: "approved", blocked: false },
    { ...pendingRecap, reason: "approved", blocked: false, recapRevision: null, approvedRecapRevision: null },
    { ...pendingRecap, recapRevision: "3" },
  ]) {
    recapGate = malformed;
    expect(await f.v2({ args })).toEqual(refused);
  }
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({
    pluginId: "work-board", method: "config.get", input: { projectId: "tracker_example", key: "requireRecapApproval" },
  }));

  planError = Object.assign(new Error("Work Board method unavailable"), { code: "unknown_method" });
  for (const unavailable of [
    Object.assign(new Error("config method unavailable"), { code: "unknown_method" }),
    new Error("Work Board is offline"),
    Object.assign(new Error("Unknown setting unrelated; known: planning"), { code: "handler_error" }),
    new Error(legacyDiagnostic),
    { projectId: "tracker_other", values: { requireRecapApproval: "off" } },
  ]) {
    config = unavailable;
    expect(await f.v2({ args })).toEqual(refused);
  }
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  for (const offOrLegacy of [
    { projectId: "tracker_example", values: { requireRecapApproval: "off" } },
    { projectId: "tracker_example", values: { requireRecapApproval: null } },
    { projectId: "tracker_example", values: {} },
    Object.assign(new Error(`HTTP 500: ${legacyDiagnostic}`), { code: "handler_error" }),
  ]) {
    config = offOrLegacy;
    expect(await f.v2({ args, dryRun: true })).toMatchObject({ outcome: "success" });
  }
});

it("preserves ordinary Script starts and rejects ambiguous or unverified Work Board cards", async () => {
  const f = await recapFixture("script");
  const call = vi.fn();
  f.harness.sdk.stub("plugins.callRpc", call);
  expect(await f.v2({ args: ["--role=executor"], dryRun: true })).toMatchObject({ outcome: "success" });
  expect(await f.v2({ args: ["--card", "EXA-1", "--", "--role=executor"], dryRun: true })).toMatchObject({ outcome: "success" });
  const selected = ["--card", "EXA-1", "--role", "executor"];
  f.policy.templateFile = "stale-card-template.md";
  call.mockResolvedValue(roleCatalog("executor"));
  await expect(f.v2({ args: selected, dryRun: true })).resolves.toMatchObject({ outcome: "success" });
  call.mockClear();
  for (const duplicate of [["--card=EXA-2"], ["--role=scout"]]) {
    expect(await f.v2({ args: [...selected, ...duplicate] })).toMatchObject({ outcome: "refused", reasonCode: "invalid_arguments" });
  }
  await f.setCard({ ok: false, error: { code: "task_not_found" } });
  expect(await f.v2({ args: selected })).toMatchObject({ outcome: "refused", reasonCode: "card_not_found" });
  for (const linkedBbProjectId of ["proj_other", null]) {
    await f.setCard({ ...f.card, project: { ...f.card.project, linkedBbProjectId } });
    expect(await f.v2({ args: selected })).toMatchObject({ outcome: "refused", reasonCode: "wrong_project" });
  }
  await f.setCard({ ok: false, error: { code: "command_failed" } });
  expect(await f.v2({ args: selected })).toMatchObject({ outcome: "refused", reasonCode: "board_unavailable", retryable: true });
  expect(call).not.toHaveBeenCalled();
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it.each(["script", "card"] as const)("rejects closed or unverifiable cards in %s mode before admission", async mode => {
  const f = await recapFixture(mode);
  const call = vi.fn();
  f.harness.sdk.stub("plugins.callRpc", call);
  const args = f.argsFor("observer");
  const message = "EXA-1: Restore or reopen this card, or choose another.";
  for (const [task, workflowPolicy] of [
    [{ archivedAt: "2025-01-01T00:00:00.000Z" }, {}],
    [{ status: "done" }, {}],
    [{ status: "canceled" }, { doneStatus: "done" }],
    [{ status: "released" }, { doneStatus: "released" }],
    [{ status: "abandoned" }, { canceledStatus: "abandoned" }],
  ] as const) {
    await f.setCard({ ...f.card, task: { ...f.card.task, ...task }, project: { ...f.card.project, workflowPolicy } });
    expect(await f.v2({ args })).toEqual({ outcome: "refused", reasonCode: "card_not_open", retryable: false, message });
  }
  await expect(f.start({ ...f.request, args, dryRun: true })).rejects.toThrow(message);

  for (const task of [{ archivedAt: undefined }, { archivedAt: false }, { status: "unlisted" }]) {
    await f.setCard({ ...f.card, task: { ...f.card.task, ...task } });
    expect(await f.v2({ args })).toMatchObject({ outcome: "refused", reasonCode: "board_unavailable", retryable: true });
  }
  await f.setCard({ ok: false, error: { code: "command_failed" } });
  expect(await f.v2({ args })).toMatchObject({ outcome: "refused", reasonCode: "board_unavailable", retryable: true });
  expect(call).not.toHaveBeenCalled();
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();

  await f.setCard({
    ...f.card, task: { ...f.card.task, status: "canceled" },
    project: { ...f.card.project, workflowPolicy: { canceledStatus: null } },
  });
  f.harness.sdk.stub("plugins.callRpc", async () => { throw oldRoleCatalog(); });
  expect(await f.v2({ args })).toMatchObject({ outcome: "success", result: { threadId: "thr_child" } });
});

it.each(["script", "card"] as const)("refreshes card lifecycle immediately before mint in %s mode", async mode => {
  const f = await recapFixture(mode);
  const call = vi.fn(async () => {
    await f.setCard({ ...f.card, task: { ...f.card.task, status: "done" } });
    return roleCatalog("observer");
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  expect(await f.v2({ args: f.argsFor("observer") })).toMatchObject({
    outcome: "refused", reasonCode: "card_not_open", retryable: false,
  });
  expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "config.get" }));
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it.each(["script", "card"] as const)("validates the catalog and attaches the started %s session with its exact role", async mode => {
  const f = await recapFixture(mode);
  let config: unknown = roleCatalog("lead", "observer");
  const call = vi.fn(async ({ method, input }: { method: string; input: { threadId?: string } }) => {
    if (method === "taskThreadsAttach") {
      expect(f.spawn).toHaveBeenCalled();
      return { threadId: input.threadId };
    }
    if (config instanceof Error) throw config;
    return config;
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  expect(await f.v2({ args: f.argsFor("observer"), dryRun: true })).toMatchObject({ outcome: "success", result: { dryRun: true } });
  expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    pluginId: "work-board", method: "config.get", input: { projectId: "tracker_example", key: "sessionRoles" },
  }));
  expect(f.spawn).not.toHaveBeenCalled();

  for (const role of ["observer", "lead"]) {
    const result = await f.v2({ args: f.argsFor(role) });
    expect(result).toMatchObject({ outcome: "success", result: {
      threadId: "thr_child", attachment: { status: "attached", card: "EXA-1", role },
    } });
    expect(call).toHaveBeenLastCalledWith(expect.objectContaining({
      pluginId: "work-board", method: "taskThreadsAttach", input: { taskId: "task_a", threadId: "thr_child", role },
    }));
  }
  expect(call.mock.calls.some(([rpc]) => rpc.method === "listTaskThreads")).toBe(false);

  config = roleCatalog("lead");
  expect(await f.v2({ args: f.argsFor("observer") })).toEqual({
    outcome: "refused", reasonCode: "session_role_not_in_catalog", retryable: false,
    message: 'EXA-1: role "observer" is not in this project\'s Work Board sessionRoles catalog. Choose an active role or have the project owner add it.',
  });
  for (const unavailable of [new Error("Work Board is offline"), roleCatalog("lead", "lead"), { ...roleCatalog("lead"), projectId: "tracker_other" }]) {
    config = unavailable;
    expect(await f.v2({ args: f.argsFor("lead") })).toMatchObject({
      outcome: "refused", reasonCode: "session_roles_unavailable", retryable: true,
    });
  }
  expect(f.spawn).toHaveBeenCalledTimes(2);

  config = oldRoleCatalog();
  const legacy = await f.v2({ args: f.argsFor("observer") });
  expect(legacy).toMatchObject({ outcome: "success", result: { threadId: "thr_child" } });
  expect(legacy).not.toHaveProperty("result.attachment");
  expect(call.mock.calls.filter(([rpc]) => rpc.method === "taskThreadsAttach")).toHaveLength(2);
});

it.each(["failed write", "wrong reply", "caller cancelled"] as const)("returns the existing child for a role attachment with %s", async failure => {
  const f = await recapFixture("script");
  const controller = new AbortController();
  if (failure === "caller cancelled") {
    f.harness.sdk.stub("threads.spawn", async () => {
      controller.abort();
      return makeThreadResponse({ id: "thr_child" });
    });
  }
  const writes = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
    expect(signal.aborted).toBe(false);
    if (failure === "failed write") throw new Error("Work Board could not confirm the write");
    return { threadId: "thr_other" };
  });
  f.harness.sdk.stub("plugins.callRpc", async (rpc: { method: string; signal: AbortSignal }) =>
    rpc.method === "config.get" ? roleCatalog("observer") : writes(rpc));
  expect(await startV2(f.start, { ...f.request, args: f.argsFor("observer") }, controller.signal)).toMatchObject({
    outcome: "success", result: { threadId: "thr_child", attachment: {
      status: "unconfirmed", card: "EXA-1", role: "observer",
      message: 'The child was started on EXA-1, but Work Board could not confirm attachment with role "observer". Check or correct the existing child\'s attachment in Work Board.',
    } },
  });
  expect(writes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    method: "taskThreadsAttach", input: { taskId: "task_a", threadId: "thr_child", role: "observer" },
  }));
  expect(f.mint).toHaveBeenCalledOnce();
  expect(f.revoke).not.toHaveBeenCalled();
});

it("finds sessions by exact attachment role, including retired roles and the unavailable current lead", async () => {
  const f = await recapFixture("script");
  let config: unknown = roleCatalog("lead");
  let links: unknown = [
    { threadId: "thr_historical", role: "lead", historicalLead: true, title: "Current lead" },
    { threadId: "thr_current", role: "lead", historicalLead: false, liveStatus: "failed", title: "Observer" },
    { threadId: "thr_roleless", role: null, historicalLead: false, title: "EXA-1 lead" },
    { threadId: "thr_observer", role: "observer", historicalLead: false },
    { threadId: "thr_observertwo", role: "observer", historicalLead: false },
  ];
  const call = vi.fn(async ({ method }: { method: string }) => {
    if (method === "listTaskThreads") return { taskThreads: links };
    if (config instanceof Error) throw config;
    return config;
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  const lookup = (role: string) => f.harness.behavior.runCli([
    "sessions", "--project", "proj_example", "--card", "EXA-1", "--role", role,
  ]);
  const lead = await lookup("lead");
  expect(lead).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(lead.stdout!)).toEqual({ card: "EXA-1", role: "lead", threadIds: ["thr_current"] });
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({
    method: "listTaskThreads", input: { taskId: "task_a", role: "lead", reconcile: false },
  }));

  const retired = await lookup("observer");
  expect(retired).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(retired.stdout!)).toEqual({ card: "EXA-1", role: "observer", threadIds: ["thr_observer", "thr_observertwo"] });
  expect(await lookup("qa")).toMatchObject({ exitCode: 1, stderr: 'EXA-1: no Work Board session is attached with role "qa".' });

  links = [{ threadId: "thr_malformed", role: "lead" }];
  expect(await lookup("lead")).toMatchObject({ exitCode: 1, stderr: "EXA-1: Work Board could not verify the card's role attachments." });
  config = oldRoleCatalog();
  expect(await lookup("lead")).toMatchObject({ exitCode: 1, stderr: 'EXA-1: this Work Board version does not support session attachment roles. Update Work Board to look up role "lead".' });
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ method: "config.get" }));
  expect(f.mint).not.toHaveBeenCalled();
});

it("holds an Off-project transport failure before mint and retries the exact active-card attempt", async () => {
  const f = await recapFixture("script", {}, true);
  const attempts: string[] = [];
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: {
    method: string; input: { attemptId: string; threadId?: string };
  }) => {
    if (method === "config.get") return roleCatalog("executor");
    if (method === "taskThreadsAttach") return { threadId: input.threadId };
    expect(method).toBe("activeCards.reserve.v1");
    attempts.push(input.attemptId);
    if (attempts.length === 1) throw new Error("Work Board is reloading");
    return { status: "off", attemptId: input.attemptId, taskId: f.card.task.id,
      workBoardProjectId: f.card.project.id, bbProjectId: f.request.projectId, revision: 0 };
  });
  const request = { args: f.argsFor("executor") };
  expect(await f.v2(request)).toMatchObject({
    outcome: "refused", reasonCode: "project_active_card_admission_unavailable", retryable: true,
    message: expect.stringContaining("Retry the same start later"),
  });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  expect(await f.v2(request)).toMatchObject({ outcome: "success", result: { threadId: "thr_child" } });
  expect(attempts).toEqual([expect.any(String), attempts[0]]);
  expect(f.mint).toHaveBeenCalledTimes(1);
  expect(f.spawn).toHaveBeenCalledTimes(1);
});

it.each([
  [{ status: 404, code: "unknown_method" }, true],
  [{ status: 404, code: "handler_error" }, false],
  [{ status: 500, code: "unknown_method" }, false],
] as const)("only uses verified legacy Off for a genuine unknown method (%j)", async (failure, succeeds) => {
  const f = await recapFixture("script", {}, true);
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.157.1" }] }));
  const call = vi.fn(async ({ method, input }: { method: string; input: { threadId?: string } }) => {
    if (method === "config.get") return roleCatalog("executor");
    if (method === "taskThreadsAttach") return { threadId: input.threadId };
    if (method === "getActiveCardLimit") return { limit: null, revision: 0 };
    throw Object.assign(new Error("Work Board could not answer"), failure);
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  const result = await f.v2({ args: f.argsFor("executor") });
  if (succeeds) {
    expect(result).toMatchObject({ outcome: "success" });
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ method: "getActiveCardLimit" }));
    expect(f.spawn).toHaveBeenCalledTimes(1);
  } else {
    expect(result).toMatchObject({ reasonCode: "project_active_card_admission_unavailable", retryable: true });
    expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "getActiveCardLimit" }));
    expect(f.mint).not.toHaveBeenCalled();
  }
});

it("replays a correlated child after a lost capped settlement without minting a second time", async () => {
  const f = await recapFixture("card", { requireCardParentRole: true }, true, true, "{task}\n\n{roleGrants}");
  let parentRole = "lead";
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: f.request.parentThreadId, projectId: f.request.projectId, parentThreadId: "thr_ancestor", environmentId: "env_example",
  }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);;
  const call = vi.fn(async ({ method, input }: { method: string; input: { attemptId: string } }) => {
    if (method === "listTaskThreads") return { taskThreads: [
      { taskId: f.card.task.id, threadId: f.request.parentThreadId, role: parentRole, historicalLead: false },
    ] };
    if (method === "config.get") return roleCatalog("executor");
    if (method === "activeCards.settle.v1") throw new Error("Response lost");
    expect(method).toBe("activeCards.reserve.v1");
    return { status: "reserved", attemptId: input.attemptId, taskId: f.card.task.id,
      workBoardProjectId: f.card.project.id, bbProjectId: f.request.projectId, reservationId: "reservation-a",
      slot: "new", threadId: null };
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  const request = { args: f.argsFor("executor"), workBoardLaunchId: "12614698-940b-4bb4-8adc-0bdef7e84ec6" };
  expect(await f.v2(request)).toMatchObject({ outcome: "success", result: { attachment: { status: "unconfirmed" } } });
  expect(f.mint).toHaveBeenCalledWith(expect.objectContaining({ verifiedCardAdmission: true }));
  parentRole = "executor";
  const readsBeforeReplay = call.mock.calls.length;
  await f.setCard({ ...f.card, task: { ...f.card.task, status: "done" } });
  expect(await f.v2(request)).toMatchObject({ outcome: "success", result: { threadId: "thr_child" } });
  expect(call.mock.calls).toHaveLength(readsBeforeReplay);
  expect(f.mint).toHaveBeenCalledTimes(1);
  expect(f.spawn).toHaveBeenCalledTimes(1);
  expect((await f.report({ events: true })).roleGrantEvents).toHaveLength(1);
  expect(call.mock.calls.filter(([call]) => call.method === "activeCards.reserve.v1")).toHaveLength(1);
  expect(call).not.toHaveBeenCalledWith(expect.objectContaining({ method: "taskThreadsAttach" }));
});

it.each(["cap held", "lost reply"] as const)("reuses reserve-pending identity after %s and a source update", async failure => {
  const f = await recapFixture("script", {}, true);
  const attempts: string[] = [];
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: {
    method: string; input: { attemptId: string; threadId?: string };
  }) => {
    if (method === "config.get") return roleCatalog("executor");
    const scope = { attemptId: input.attemptId, taskId: f.card.task.id, workBoardProjectId: f.card.project.id,
      bbProjectId: f.request.projectId, reservationId: "reservation-a", slot: "new" };
    if (method === "activeCards.settle.v1") return { ...scope, status: "attached", threadId: input.threadId };
    expect(method).toBe("activeCards.reserve.v1");
    attempts.push(input.attemptId);
    if (attempts.length === 1) {
      if (failure === "lost reply") throw new Error("Work Board reply lost");
      return { status: "held", reasonCode: "project_active_card_limit", message: "No slot available",
        retryable: true, occupied: 1, limit: 1 };
    }
    return { ...scope, status: "reserved", threadId: null };
  });
  const request = { args: f.argsFor("executor") };
  expect(await f.v2(request)).toMatchObject({ outcome: "refused" });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  const updated = await f.write("updated launch source");
  expect(await f.v2(request)).toMatchObject({ outcome: "success",
    result: { sourceCommit: updated, attachment: { status: "attached" } } });
  expect(attempts).toEqual([expect.any(String), attempts[0]]);
  expect(f.mint).toHaveBeenCalledTimes(1);
  expect(f.spawn).toHaveBeenCalledTimes(1);
});

it("requires a verified Card parent only for a project that opts in", async () => {
  const f = await recapFixture("card", { requireCardParentRole: true });
  let ancestor: string | null = "thr_ancestor";
  let role: string | null = "executor";
  let historicalLead = false;
  let attached = true;
  let manager: string | null = null;
  let tracker = "tracker_example";
  let duplicate = false;
  let attachedTaskId = f.card.task.id;
  let boardUnavailable = false;
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: f.request.parentThreadId, projectId: f.request.projectId, parentThreadId: ancestor, archivedAt: null, deletedAt: null, environmentId: "env_example",
  }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { key?: string } }) => {
    if (boardUnavailable) throw new Error("Work Board unavailable");
    const row = { taskId: attachedTaskId, threadId: f.request.parentThreadId, role, historicalLead };
    if (method === "listTaskThreads") return { taskThreads: attached ? (duplicate ? [row, row] : [row]) : [] };
    if (input?.key === "manager") return { projectId: tracker, values: { manager } };
    if (method === "config.get") return roleCatalog("executor");
    throw new Error("unexpected RPC");
  });
  const start = () => f.v2({ dryRun: true, args: f.argsFor("executor") });
  for (const denied of ["executor", "reader", "planner", "scout", "manager", null]) {
    role = denied;
    await expect(start()).resolves.toMatchObject({
      outcome: "refused", reasonCode: "card_parent_role_forbidden", retryable: false,
      message: expect.stringContaining("Ask this card's lead to start the child."),
    });
  }
  role = "lead";
  await expect(start()).resolves.toMatchObject({ outcome: "success" });
  historicalLead = true;
  await expect(start()).resolves.toMatchObject({ reasonCode: "card_parent_role_forbidden" });
  duplicate = true;
  await expect(start()).resolves.toMatchObject({ reasonCode: "card_parent_role_unverified", retryable: true });
  duplicate = false;
  attachedTaskId = "task_other";
  await expect(start()).resolves.toMatchObject({ reasonCode: "card_parent_role_unverified", retryable: true });
  attachedTaskId = f.card.task.id;
  boardUnavailable = true;
  await expect(start()).resolves.toMatchObject({ reasonCode: "card_parent_role_unverified", retryable: true });
  boardUnavailable = false;
  attached = false;
  await expect(start()).resolves.toMatchObject({ reasonCode: "card_parent_role_forbidden" });
  manager = f.request.parentThreadId;
  await expect(start()).resolves.toMatchObject({ outcome: "success" });
  tracker = "other_tracker";
  await expect(start()).resolves.toMatchObject({ reasonCode: "card_parent_role_unverified", retryable: true });
  ancestor = null;
  await expect(start()).resolves.toMatchObject({ outcome: "success" });
  ancestor = "thr_ancestor";
  tracker = "tracker_example";
  manager = null;
  f.policy.method = "script";
  await expect(f.v2({ dryRun: true, args: ["--card", "EXA-1", "--role", "executor"] })).resolves.toMatchObject({
    outcome: "refused", reasonCode: "card_parent_role_forbidden",
  });
  await expect(f.v2({ dryRun: true, args: ["--card", "EXA-1"] })).resolves.toMatchObject({
    outcome: "refused", reasonCode: "invalid_arguments",
  });
  f.policy.templateFile = "missing-template.md";
  f.policy.modelTiers = {};
  await expect(f.v2({ dryRun: true, args: ["--card", "EXA-1", "--role", "executor"] })).resolves.toMatchObject({
    outcome: "success",
  });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it.each(["lead", "manager"] as const)("releases a scheduled reservation when parent loses %s authority before mint", async authority => {
  const f = await recapFixture("card", { requireCardParentRole: true }, true);
  let role = authority === "lead" ? "lead" : "executor";
  let manager = authority === "manager" ? f.request.parentThreadId : null;
  const settled = vi.fn();
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: f.request.parentThreadId, projectId: f.request.projectId, parentThreadId: "thr_ancestor", archivedAt: null, deletedAt: null, environmentId: "env_example",
  }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: {
    method: string; input: { key?: string; attemptId: string; reservationId?: string; outcome?: string };
  }) => {
    if (method === "listTaskThreads") return { taskThreads: [
      { taskId: f.card.task.id, threadId: f.request.parentThreadId, role, historicalLead: false },
    ] };
    if (input?.key === "manager") return { projectId: f.card.project.id, values: { manager } };
    if (method === "config.get") return roleCatalog("executor");
    const scope = { attemptId: input.attemptId, taskId: f.card.task.id, workBoardProjectId: f.card.project.id,
      bbProjectId: f.request.projectId, reservationId: "reservation_example", slot: "new", threadId: null };
    if (method === "activeCards.reserve.v1") {
      role = "reader";
      manager = "thr_replacement";
      return { ...scope, status: "reserved" };
    }
    if (method === "activeCards.settle.v1") {
      settled(input);
      return { ...scope, status: "released" };
    }
    throw new Error("unexpected RPC");
  });
  const result = await f.v2({ args: f.argsFor("executor"), workBoardLaunchId: "9d1d5837-9e6d-4335-be89-75771ad796bf" });
  expect(result).toMatchObject({ outcome: "refused", reasonCode: "card_parent_role_forbidden" });
  expect(settled).toHaveBeenCalledWith(expect.objectContaining({ reservationId: "reservation_example", outcome: "no_start" }));
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("refuses an enrolled Script launch without a declared card before mint", async () => {
  const f = await recapFixture("card", { requireCardParentRole: true }, true, true);
  f.policy.method = "script";
  for (const dryRun of [false, true]) {
    expect(await f.v2({ args: [], dryRun })).toMatchObject({
      outcome: "refused", reasonCode: "card_admission_required",
    });
  }
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

// The A/B task IDs: task_a falls in group B and task_b in group A.
async function staffedExperiment(taskId: "task_a" | "task_b", inline = "Read /tmp/example/évidence.md") {
  const f = await recapFixture("card", { quotaLimits: { codex: 95 }, requireCardParentRole: true }, true, true,
    "{task}\n\n## Boundary\n{boundary}\n\n## Consumers\n{consumers}");
  const card = { ...f.card, task: { ...f.card.task, id: taskId } };
  await f.setCard(card);
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "account-pool", enabled: true }, { id: "work-board", enabled: true }] }));
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: f.request.parentThreadId, projectId: f.request.projectId, environmentId: "env_example", parentThreadId: "thr_ancestor",
  }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  const primary = { providerId: "codex", modelId: "example-model", effort: "medium" };
  f.harness.sdk.stub("providers.models", async () => ({
    models: [{ id: primary.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
  }));
  const state = { reserve: "off" as "off" | "held", spawnFails: false, claim: undefined as unknown };
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method, input }: { pluginId: string; method: string; input: { key?: string; attemptId?: string } }) => {
    if (pluginId === "account-pool") return { routing: { codex: true, claude: true }, parent: null, accepting: false, accounts: [] };
    if (method === "listTaskThreads") return { taskThreads: [{ taskId: card.task.id, threadId: f.request.parentThreadId, role: "lead", historicalLead: false }] };
    if (input?.key === "manager") return { projectId: card.project.id, values: { manager: null } };
    if (method === "config.get") return roleCatalog("executor");
    if (method === "staffing.claim.get.v1" || method === "staffing.claim.get.v2") return state.claim;
    if (method === "staffing.capabilities.v2") return { protocol: 2, methods: ["staffing.claim.get.v2"] };
    if (method === "activeCards.inspect.v1") return { taskId: card.task.id, workBoardProjectId: card.project.id,
      bbProjectId: f.request.projectId, status: "ok", limit: null, occupied: 0, revision: 0, verified: true, admission: "off" };
    if (method === "activeCards.reserve.v1") return state.reserve === "held"
      ? { status: "held", reasonCode: "project_active_card_limit", message: "Full.", retryable: true, occupied: 1, limit: 1 }
      : { status: "off", attemptId: input.attemptId, taskId: card.task.id, workBoardProjectId: card.project.id, bbProjectId: f.request.projectId, revision: 0 };
    if (method === "taskThreadsAttach") return { threadId: "thr_child" };
    throw new Error("Plugin unavailable");
  });
  const spawn = f.spawn;
  spawn.mockImplementation(async () => {
    if (state.spawnFails) throw new Error("transport lost");
    return makeThreadResponse({ id: "thr_child" });
  });
  const hooks = { beforeAdmission: vi.fn(async (_launch: unknown) => {}), child: vi.fn(), attached: vi.fn() };
  const binding = (attemptId: string, extra: Record<string, unknown> = {}) => ({
    attemptId, projectId: f.request.projectId, taskId: card.task.id, roundId: "round_example", roundRevision: 1,
    role: "executor" as const, parentThreadId: f.request.parentThreadId, kind: "automatic" as const, profileKey: "standard",
    builderInputs: { task: "Build the change", brief: inline, boundary: "Only the example", consumers: "The CLI",
      planPart: { selector: "Build", planVersion: 3 }, ...extra },
  });
  const launch = (attemptId: string, extra: Record<string, unknown> = {}, override: Partial<StaffedLaunch> = {}): StaffedLaunch =>
    ({ binding: binding(attemptId, extra), selected: { revision: "catalog-example", primary, equivalents: [] }, hooks, ...override }) as StaffedLaunch;
  const events = async () => (await f.report({ events: true })).experimentEvents ?? [];
  const markers = () => f.bb.storage.database().prepare("SELECT attempt_key, recordedAt FROM gate_staffed_experiment_v1").all();
  return { ...f, card, state, hooks, binding, launch, events, markers, primary };
}

it.each([
  { taskId: "task_a" as const, arm: "B" as const, part: true },
  { taskId: "task_b" as const, arm: "A" as const, part: true },
  { taskId: "task_a" as const, arm: "B" as const, part: false },
  { taskId: "task_b" as const, arm: "A" as const, part: false },
])("assigns a staffed launch to $arm (plan part: $part) and records exactly one event once its child is confirmed", async ({ taskId, arm, part }) => {
  const f = await staffedExperiment(taskId);
  const extra = part ? {} : { planPart: undefined };
  const launch = f.launch("attempt_example", extra);
  // Holds before admission start nothing, however often they repeat.
  f.state.reserve = "held";
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(f.start(f.request, undefined, true, launch)).rejects.toMatchObject({ reasonCode: "project_active_card_limit" });
  }
  expect(await f.events()).toEqual([]);
  expect(f.markers()).toEqual([{ attempt_key: "staffing:attempt_example", recordedAt: null }]);
  f.state.reserve = "off";
  await expect(f.start(f.request, undefined, true, launch)).resolves.toMatchObject({ threadId: "thr_child" });
  const inlineBytes = Buffer.byteLength("Read /tmp/example/évidence.md");
  expect(inlineBytes).toBeGreaterThan("Read /tmp/example/évidence.md".length);
  expect(await f.events()).toEqual([{
    timestamp: expect.any(String), projectId: f.request.projectId, arm, card: "EXA-1", planPartRequested: part, reason: "success",
    childThreadId: "thr_child", launchKind: "staffed", ...(arm === "B" ? { inlineBriefBytes: inlineBytes } : {}),
  }]);
  // A repeat finds the child and records nothing more.
  await expect(f.start(f.request, undefined, true, launch)).rejects.toThrow("already has a child");
  expect(await f.events()).toHaveLength(1);
  expect(f.spawn).toHaveBeenCalledOnce();
  const { brief, experiment } = f.mint.mock.calls[0][0] as { brief: string; experiment?: unknown };
  expect(experiment).toBeUndefined();
  const treated = arm === "B" && part;
  expect(brief.includes("## Routing\nBuild the change")).toBe(treated);
  expect(brief.includes("Read /tmp/example/évidence.md")).toBe(!treated);
  expect(brief).toContain("## Boundary\nOnly the example");
  expect(brief).toContain("## Consumers\nThe CLI");
  expect(brief.includes("plan show EXA-1 --version 3 --section 'Build'")).toBe(part);
  const report = await f.report({ events: true });
  expect(report.projects[0].experimentArms).toEqual([{ arm, planPartRequested: part, starts: 1, refusals: 0 }]);
});

it("keeps the group-A staffed brief identical to the brief of a launch outside the experiment", async () => {
  const f = await staffedExperiment("task_b");
  const dry = () => f.start({ ...f.request, dryRun: true }, undefined, true, f.launch("attempt_dry"));
  const inside = await dry();
  Object.assign(f.policy, { planPartExperimentRole: "" });
  const outside = await dry();
  expect(inside.dryRun && outside.dryRun && inside.build.brief).toBe(outside.dryRun && outside.build.brief);
  expect(await f.events()).toEqual([]);
  expect(f.markers()).toEqual([]);
});

it("records a confirmed no-start refusal once and counts it in the group totals", async () => {
  const f = await staffedExperiment("task_a");
  f.hooks.beforeAdmission.mockRejectedValue(new StaffingRefusal("stale_claim", "The claim changed."));
  await expect(f.start(f.request, undefined, true, f.launch("attempt_refused"))).rejects.toMatchObject({ code: "stale_claim" });
  expect(await f.events()).toEqual([expect.objectContaining({
    arm: "B", reason: "admission_error", childThreadId: null, launchKind: "staffed", inlineBriefBytes: expect.any(Number),
  })]);
  expect(f.mint).not.toHaveBeenCalled();
  expect((await f.report({})).projects[0].experimentArms).toEqual([{ arm: "B", planPartRequested: true, starts: 0, refusals: 1 }]);
});

it("counts a launch whose reply was lost and an unknown launch found later, each once", async () => {
  const f = await staffedExperiment("task_b");
  f.hooks.child.mockImplementation(() => { throw new Error("reply lost"); });
  await expect(f.start(f.request, undefined, true, f.launch("attempt_lost"))).rejects.toThrow("reply lost");
  expect(await f.events()).toEqual([expect.objectContaining({ reason: "success", childThreadId: "thr_child", arm: "A" })]);
  // Its attachment is still pending; settle it so the same card can launch again.
  expect(f.ledger!.transition("staffing:attempt_lost", "child_confirmed", "attached")).toBe(true);
  f.state.spawnFails = true;
  const unknown = f.launch("attempt_unknown");
  await expect(f.start(f.request, undefined, true, unknown)).rejects.toThrow("transport lost");
  expect(await f.events()).toHaveLength(1);
  // Reconciliation later confirms the child: the one event appears, and confirming again adds nothing.
  expect(f.ledger!.recordChild("staffing:attempt_unknown", "thr_found")).toBe(true);
  expect(f.ledger!.recordChild("staffing:attempt_unknown", "thr_found")).toBe(true);
  expect((await f.events()).map(event => event.childThreadId)).toEqual(["thr_found", "thr_child"]);
  // A replay of the old attempt after the release keeps its group and writes no second row.
  f.bb.storage.database().exec("DELETE FROM gate_experiment_events");
  f.ledger!.recordChild("staffing:attempt_unknown", "thr_found");
  expect(await f.events()).toEqual([]);
  expect((await f.report({})).projects[0].experimentArms).toEqual([{ arm: "A", planPartRequested: true, starts: 2, refusals: 0 }]);
});

it("separates staffed events from direct launches that share a day", async () => {
  const f = await staffedExperiment("task_a");
  await f.start(f.request, undefined, true, f.launch("attempt_mixed"));
  await f.start({ ...f.request, args: f.argsFor("executor", true) });
  const events = await f.events();
  expect(events.map(event => [event.launchKind, event.inlineBriefBytes])).toEqual([[undefined, undefined], ["staffed", expect.any(Number)]]);
  expect(events.filter(event => event.launchKind === "staffed")).toHaveLength(1);
  expect((await f.report({})).projects[0].experimentArms).toEqual([{ arm: "B", planPartRequested: true, starts: 2, refusals: 0 }]);
  expect(f.mint.mock.calls[1][0]).toMatchObject({ experiment: { arm: "B", card: "EXA-1", planPartRequested: true } });
});

const workBoardCaller = () => ({
  experimental_caller: { kind: "plugin" as const, pluginId: "work-board" },
  experimental_signal: new AbortController().signal,
});

it("records one staffed event through the real v1 handler across a hold, a repeat and a restart", async () => {
  const f = await staffedExperiment("task_a");
  const db = f.bb.storage.database();
  const launch = f.launch("attempt_v1");
  f.state.claim = { status: "ready", binding: launch.binding };
  const open = () => createStaffing(f.bb, db, async (binding, hooks, signal) => {
    await f.start(f.request, signal, true, { binding, hooks, selected: launch.selected } as StaffedLaunch);
  });
  const input = { attemptId: "attempt_v1" };
  f.state.reserve = "held";
  const held = await open().start("automatic", input, workBoardCaller());
  expect(held).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  expect(await f.events()).toEqual([]);
  f.state.reserve = "off";
  const started = await open().start("automatic", input, workBoardCaller());
  expect(started).toMatchObject({ status: "started", threadId: "thr_child" });
  expect(await open().start("automatic", input, workBoardCaller())).toEqual(started);
  expect(await f.events()).toEqual([expect.objectContaining({ arm: "B", reason: "success", childThreadId: "thr_child", launchKind: "staffed" })]);
  expect(f.spawn).toHaveBeenCalledOnce();
});

it("records one staffed event through the real v2 handler, including a lost response and a restart", async () => {
  const f = await staffedExperiment("task_b");
  const db = f.bb.storage.database();
  const launch = f.launch("attempt_v2");
  const { profileKey: _unused, ...fields } = launch.binding as typeof launch.binding & { profileKey: string };
  const claim = bindingV2.parse({ ...fields, kind: "automatic", selection: { strength: "strong", effort: "high" } });
  f.state.claim = { status: "ready", binding: claim };
  let loseReply = true;
  const open = () => createStaffingV2(f.bb, db, async (binding, hooks, signal) => {
    await f.start(f.request, signal, true, {
      protocol: 2, binding, tier: "standard", selected: launch.selected,
      hooks: {
        async beforeAdmission(result, placement) {
          await hooks.beforeAdmission({ actual: { ...result.actual, familyKey: null }, catalogRevision: null,
            selectionReason: "Test", expectedHostId: placement?.hostId, expectedEnvironmentId: placement?.environmentId });
        },
        child: (threadId, placement) => hooks.child({ threadId, hostId: placement?.hostId ?? null, environmentId: placement?.environmentId ?? null }),
        attached: confirmed => hooks.attached(confirmed ? "confirmed" : "unconfirmed"),
      },
    } as StaffedLaunch);
    if (loseReply) throw new Error("reply lost");
  }, createQuotaHoldNotices(f.bb, db), () => true, () => false);
  const input = { attemptId: "attempt_v2" };
  const first = await open().start("automatic", input, workBoardCaller());
  expect(first).toMatchObject({ status: "started", threadId: "thr_child" });
  loseReply = false;
  expect(await open().start("automatic", input, workBoardCaller())).toEqual(first);
  expect(await open().outcome(input, workBoardCaller())).toEqual(first);
  expect(await f.events()).toEqual([expect.objectContaining({ arm: "A", reason: "success", childThreadId: "thr_child", launchKind: "staffed" })]);
  expect(f.spawn).toHaveBeenCalledOnce();
});

it("keeps a bound child and its first-seen time when the staffed event write fails", async () => {
  const f = await staffedExperiment("task_b");
  const db = f.bb.storage.database();
  db.exec("CREATE TRIGGER fail_staffed_event BEFORE INSERT ON gate_experiment_events BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
  await expect(f.start(f.request, undefined, true, f.launch("attempt_swallowed"))).resolves.toMatchObject({ threadId: "thr_child" });
  expect(await f.events()).toEqual([]);
  expect(f.ledger!.get("staffing:attempt_swallowed")).toMatchObject({ childId: "thr_child", childAt: expect.any(String) });
  expect(f.markers()).toEqual([{ attempt_key: "staffing:attempt_swallowed", recordedAt: null }]);
  // The server's recovery pass writes the missing event from this row (see the server test).
});

it("closes an approved unknown launch in the same activation after a real start was refused by the card's fence", async () => {
  const f = await recapFixture("script", {}, true);
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185.0" }] }));
  const db = f.bb.storage.database();
  const child = "thr_gonechild";
  const row = { local_id: "ordinary:seeded", attempt_id: "attempt-seeded", task_id: f.card.task.id, bb_project_id: f.request.projectId,
    parent_thread_id: f.request.parentThreadId, role: "executor", work_board_launch_id: null, request_digest: "digest-seeded", card_key: f.card.task.key,
    source_branch: "main", source_commit: "a".repeat(40), phase: "unknown", reservation_id: "reservation-seeded", token_digest: "token-seeded",
    child_id: null, dispatch_at: "2026-01-02T03:00:00.000Z", marker: "marker-seeded", child_at: null };
  db.prepare(`INSERT INTO active_card_launches_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  const reserve = vi.fn();
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "config.get") return roleCatalog("executor");
    if (method === "activeCards.reserve.v1") { reserve(); throw new Error("a fenced card must not reach reserve"); }
    throw new Error(`unexpected ${method}`);
  });
  // A real start of the same card is refused locally by the fence, before any reserve call, and leaves its bound row behind.
  expect(await f.v2({ args: f.argsFor("executor") })).toMatchObject({ outcome: "refused", reasonCode: "project_active_card_launch_unresolved" });
  expect(reserve).not.toHaveBeenCalled();
  expect(db.prepare("SELECT COUNT(*) AS n FROM active_card_launches_v1 WHERE phase = 'reserve_pending'").get()).toEqual({ n: 1 });
  // The approved close in the same activation, with the fixture rows untouched. The plugin's token table exists in production.
  db.exec("CREATE TABLE IF NOT EXISTS tokens (digest TEXT PRIMARY KEY, project TEXT NOT NULL, parent TEXT NOT NULL, brief TEXT NOT NULL, expires INTEGER NOT NULL)");
  const close = createOperatorClose(f.bb, db, f.ledger!, () => undefined);
  const decision = { decisionId: "decision-example-1", decisionRevision: 2, optionId: "option-example-1" };
  expect(close.install({ ...decision, operatorThreadId: "thr_manager", pairs: [{ taskKey: f.card.task.key, attemptId: "attempt-seeded",
    reservationId: "reservation-seeded", childThreadId: child, workBoardProjectId: f.card.project.id }] })).toEqual({ status: "installed", pairs: 1 });
  f.harness.sdk.stub("threads.get", async () => { throw Object.assign(new Error("gone"), { code: "thread_not_found" }); });
  f.harness.sdk.stub("threads.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async () => ({ status: "released", attemptId: "attempt-seeded", reservationId: "reservation-seeded", taskId: f.card.task.id,
    workBoardProjectId: f.card.project.id, bbProjectId: f.request.projectId, slot: "new", threadId: child }));
  const request = { ...decision, operatorThreadId: "thr_lead", taskId: f.card.task.id, taskKey: f.card.task.key, workBoardProjectId: f.card.project.id,
    bbProjectId: f.request.projectId, parentThreadId: f.request.parentThreadId, role: "executor", attemptId: "attempt-seeded",
    reservationId: "reservation-seeded", childThreadId: child, facts: {} };
  expect(await close.close({ ...request, phase: "verify" }, new AbortController().signal)).toMatchObject({ status: "verified" });
  expect(await close.close({ ...request, phase: "close" }, new AbortController().signal)).toMatchObject({ status: "closed" });
  expect(db.prepare("SELECT phase, child_id AS childId FROM active_card_launches_v1 WHERE local_id = 'ordinary:seeded'").get()).toEqual({ phase: "released", childId: child });
});

it("keeps a same-card start of another task id from reaching reserve while an approved close awaits its settle, and lets an ordinary start proceed after a definitive refusal", async () => {
  const f = await recapFixture("script", {}, true);
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185.0" }] }));
  const db = f.bb.storage.database();
  db.exec("CREATE TABLE IF NOT EXISTS tokens (digest TEXT PRIMARY KEY, project TEXT NOT NULL, parent TEXT NOT NULL, brief TEXT NOT NULL, expires INTEGER NOT NULL)");
  const child = "thr_gonechild";
  // The launch to close belongs to another task id of the same project and card key as the card a start is made for.
  const row = { local_id: "ordinary:seeded", attempt_id: "attempt-seeded", task_id: "task_pair", bb_project_id: f.request.projectId,
    parent_thread_id: f.request.parentThreadId, role: "executor", work_board_launch_id: null, request_digest: "digest-seeded", card_key: f.card.task.key,
    source_branch: "main", source_commit: "a".repeat(40), phase: "unknown", reservation_id: "reservation-seeded", token_digest: "token-seeded",
    child_id: null, dispatch_at: "2026-01-02T03:00:00.000Z", marker: "marker-seeded", child_at: null };
  db.prepare(`INSERT INTO active_card_launches_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  const close = createOperatorClose(f.bb, db, f.ledger!, () => undefined);
  const decision = { decisionId: "decision-example-1", decisionRevision: 2, optionId: "option-example-1" };
  expect(close.install({ ...decision, operatorThreadId: "thr_manager", pairs: [{ taskKey: f.card.task.key, attemptId: "attempt-seeded",
    reservationId: "reservation-seeded", childThreadId: child, workBoardProjectId: f.card.project.id }] })).toEqual({ status: "installed", pairs: 1 });
  const reserve = vi.fn();
  let answer: () => unknown = () => ({});
  let waiting!: () => void;
  const settleCalled = new Promise<void>(resolve => { waiting = resolve; });
  let release!: () => void;
  const settleGate = new Promise<void>(resolve => { release = resolve; });
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === child) throw Object.assign(new Error("gone"), { code: "thread_not_found" });
    return makeThreadResponse({ id: threadId, projectId: f.request.projectId, parentThreadId: null });
  });
  f.harness.sdk.stub("threads.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "config.get") return roleCatalog("executor");
    if (method === "activeCards.reserve.v1") { reserve(); throw new Error("reserve reached"); }
    if (method !== "activeCards.settle.v1") throw new Error(`unexpected ${method}`);
    waiting();
    await settleGate;
    return answer();
  });
  const request = { ...decision, operatorThreadId: "thr_lead", taskId: "task_pair", taskKey: f.card.task.key, workBoardProjectId: f.card.project.id,
    bbProjectId: f.request.projectId, parentThreadId: f.request.parentThreadId, role: "executor", attemptId: "attempt-seeded",
    reservationId: "reservation-seeded", childThreadId: child, expectedDispatchAt: "2026-01-02T03:00:00.000Z", facts: {} };
  const signal = new AbortController().signal;
  const pending = close.close({ ...request, phase: "close" }, signal);
  await settleCalled;
  // While the callback is pending, a production start of the same card key on another task id is refused before reserve.
  expect(await f.v2({ args: f.argsFor("executor") })).toMatchObject({ outcome: "refused", reasonCode: "project_active_card_launch_unresolved" });
  expect(reserve).not.toHaveBeenCalled();
  // A definitive refusal lifts it: the ordinary start now reaches reserve like any other.
  answer = () => ({ status: "held", reasonCode: "scope_mismatch", message: "close_refused: the host read failed", retryable: true });
  release();
  expect(await pending).toMatchObject({ status: "held", message: expect.stringMatching(/^settle_pending: Work Board refused/) });
  await f.v2({ args: f.argsFor("executor") });
  expect(reserve).toHaveBeenCalledTimes(1);
  // (The exact retry is not repeated here: the starts above passed the gate and left a row whose reserve was reached, which
  // rightly keeps the close fenced.)
});

it("lets an ordinary start of the same card key reach reserve after an approved close completed", async () => {
  const f = await recapFixture("script", {}, true);
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.185.0" }] }));
  const db = f.bb.storage.database();
  db.exec("CREATE TABLE IF NOT EXISTS tokens (digest TEXT PRIMARY KEY, project TEXT NOT NULL, parent TEXT NOT NULL, brief TEXT NOT NULL, expires INTEGER NOT NULL)");
  const child = "thr_gonechild";
  const row = { local_id: "ordinary:seeded", attempt_id: "attempt-seeded", task_id: "task_pair", bb_project_id: f.request.projectId,
    parent_thread_id: f.request.parentThreadId, role: "executor", work_board_launch_id: null, request_digest: "digest-seeded", card_key: f.card.task.key,
    source_branch: "main", source_commit: "a".repeat(40), phase: "unknown", reservation_id: "reservation-seeded", token_digest: "token-seeded",
    child_id: null, dispatch_at: "2026-01-02T03:00:00.000Z", marker: "marker-seeded", child_at: null };
  db.prepare(`INSERT INTO active_card_launches_v1 (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  const close = createOperatorClose(f.bb, db, f.ledger!, () => undefined);
  const decision = { decisionId: "decision-example-1", decisionRevision: 2, optionId: "option-example-1" };
  close.install({ ...decision, operatorThreadId: "thr_manager", pairs: [{ taskKey: f.card.task.key, attemptId: "attempt-seeded",
    reservationId: "reservation-seeded", childThreadId: child, workBoardProjectId: f.card.project.id }] });
  const reserve = vi.fn();
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === child) throw Object.assign(new Error("gone"), { code: "thread_not_found" });
    return makeThreadResponse({ id: threadId, projectId: f.request.projectId, parentThreadId: null });
  });
  f.harness.sdk.stub("threads.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "config.get") return roleCatalog("executor");
    if (method === "activeCards.reserve.v1") { reserve(); throw new Error("reserve reached"); }
    if (method !== "activeCards.settle.v1") throw new Error(`unexpected ${method}`);
    return { status: "released", attemptId: "attempt-seeded", reservationId: "reservation-seeded", taskId: "task_pair", workBoardProjectId: f.card.project.id,
      bbProjectId: f.request.projectId, slot: "new", threadId: child };
  });
  expect(await close.close({ ...decision, phase: "close", operatorThreadId: "thr_lead", taskId: "task_pair", taskKey: f.card.task.key, workBoardProjectId: f.card.project.id,
    bbProjectId: f.request.projectId, parentThreadId: f.request.parentThreadId, role: "executor", attemptId: "attempt-seeded", reservationId: "reservation-seeded",
    childThreadId: child, expectedDispatchAt: "2026-01-02T03:00:00.000Z", facts: {} }, new AbortController().signal)).toMatchObject({ status: "closed" });
  await f.v2({ args: f.argsFor("executor") });
  expect(reserve).toHaveBeenCalledTimes(1);
});
