import { createActiveCardLedger } from "./active-card-ledger";
import { createActiveCards } from "./active-cards";
import { createOperatorClose } from "./active-card-operator-close";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerGateCli } from "./cli";
import { createMetrics } from "./metrics";
import { type ProcessSource, type ResolveProcessSource } from "./process-source";
import { builderEnvironment, createStart, startV2 } from "./start";
import { workBoardBuilderPath } from "./work-board";
import { readBuilderAuthority } from "./work-board-builder";
import { fakeBoard, noDecisions, reportTypes } from "./work-board-fake-bb";

const managerAnswer = (manager: string | null, id = "tracker_example") => {
  const tracker = { id, name: "Example", url: "/example" };
  return manager ? { status: "assigned", tracker, manager: { threadId: manager } }
    : { status: "unavailable", reason: "manager_not_set", tracker };
};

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
  const policy = { method: "script", script: "builder.py", remote: "", branch: "", machine: "", modelTiers: {} as Record<string, string | string[]>, templateFile: "" };
  const revoke = vi.fn();
  const metrics = await createMetrics(bb, bb.storage.database());
  const ledger = enforceActiveCards ? createActiveCardLedger(bb.storage.database()) : undefined;
  const start = createStart(scoped, mint, () => policy, revoke, metrics, resolveSource, undefined, ledger);
  registerGateCli(scoped, { start, activity: vi.fn(), clearOpenSpawns: vi.fn(), report: metrics.report, cardReport: metrics.cardReport, configGet: vi.fn(), configSet: vi.fn(), readInstructions: vi.fn(), checkSource: vi.fn(), getSource: vi.fn() });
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
  await expect(f.start(f.request)).rejects.toThrow("Could not load the verified rules source commit");
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "builder_unavailable", retryable: false });
  source.commit = second;
  f.policy.script = "../builder.py";
  await expect(f.start(f.request)).rejects.toThrow("Set script to a file relative");
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_config", retryable: false });
  refusal = "Spawn Gate launch source is stale";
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
    project: { id: "tracker_example", linkedBbProjectId: f.request.projectId, statuses: [{ id: "in_progress" }] }, dependencies: { blockedBy: [] }, dod: null };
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
    if (method === "getDecisionContext") return noDecisions;
    if (method === "listProjects") { if (!online) throw new Error("offline"); return { projects: [{ id: "tracker_example", linkedBbProjectId: f.request.projectId }] }; }
    if (method === "listTaskThreads") {
      if (attachmentsUnavailable) throw new Error("attachment read failed");
      return { taskThreads: [{ taskId: "task_a", threadId: f.request.parentThreadId, role: transfer && ++calls > 1 ? null : role, historicalLead: historical }] };
    }
    if (method === "projectManager.v1") { expect(input).toEqual({ bbProjectId: f.request.projectId }); if (!online) throw new Error("offline"); return managerAnswer(manager); }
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
  manager = "thr_replacement";
  expect(await launch()).toMatchObject({ reasonCode: "card_parent_role_forbidden" });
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
  await fakeBoard(join(f.root, "bin", "bb"), join(f.root, "board"));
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
    roles: { lead: models, impl: models, docs: docsModels, review: models, check: models, "plan-review": models },
  };
  await writeFile(configPath, JSON.stringify({ ...config, owners: { other: "thr_other" } }));
  vi.stubEnv("BB_SPAWN_GATE_WORK_BOARD_CONFIG", configPath);
  vi.stubEnv("EXAMPLE_CARD_JSON", cardPath);
  vi.stubEnv("EXAMPLE_PARENT_JSON", '{"thread":{"providerId":"codex","environmentId":"env_example"}}');
  await writeFile(join(f.root, "bin", "bb"), `#!/bin/sh
if [ "$2" = decision ]; then
  printf '%s\\n' '${JSON.stringify(noDecisions)}'
elif [ "$2" = report-types ]; then
  printf '%s\\n' '{"types":[]}'
elif [ "$2" = dod ]; then
  printf x >> "$EXAMPLE_DOD_LOG"
  printf '%s\n' "$EXAMPLE_DOD_JSON"
  [ "$EXAMPLE_DOD_FAIL" != 1 ]
elif [ "$1" = thread ]; then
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
  let providersReady = true;
  f.harness.sdk.stub("system.providerStates", async () => ({
    providers: providersReady ? [...models, { providerId: "local-models" }].map(({ providerId }) => ({ providerId, status: "ready" })) : [],
  }));
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({
    models: [...models, ...docsModels, { providerId: "local-models", model: "local/example/model:Q4" }].filter(model => model.providerId === providerId).map(({ model }) => ({ id: model })),
  }));
  let leadMode = false;
  let leadIncumbent = false;
  let leadHistorical = false;
  let leadReadFails = false;
  let leadWrongManager = false;
  let leadReadCount = 0;
  let incumbentOnRefresh = false;
  let reorderAdvice = false;
  let attachedLeadRole: string | undefined;
  const dodLog = join(f.root, "dod-reads");
  vi.stubEnv("EXAMPLE_DOD_LOG", dodLog);
  vi.stubEnv("EXAMPLE_DOD_JSON", '{"dod":{"items":[{"text":"Complete the full criterion", "checked":false}]}}');
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method, input }: { pluginId: string; method: string; input: { key?: string } }) => {
    if (pluginId === "tokenomos" && method === "limits.preferred.v1" && reorderAdvice) {
      const observedAt = Date.now() - 10, validUntil = Date.now() + 10_000;
      const preferred = { providerId: "claude-code", route: "direct", state: "ready", score: 1, observedAt, validUntil };
      return { version: 1, hostId: "host_example", now: Date.now(), preferred,
        providers: [preferred, { providerId: "codex", route: "direct", state: "exhausted", observedAt, validUntil, retryAt: null }] };
    }
    if (pluginId === "tokenomos" && "roomFor" in input && Array.isArray(input.roomFor)) {
      return { version: 1, roomScores: input.roomFor.map(query => ({ ...query, hostId: "host_example",
        state: "known", coverage: { usable: 1, measured: 1, paidKeys: 0 },
      windows: [{ key: "weekly", accountId: "example-account", usedPercent: 20,
        observedAt: 1, resetsAt: 4_000_000_000_000, lengthMs: 604_800_000 }], score: query.providerId === "codex" ? 0.5 : 0.4,
        reasonCode: null, observedAt: Date.now() - 100, validUntil: Date.now() + 10_000 })) };
    }
    if (method === "getDecisionContext") return noDecisions;
    if (method === "listReportTypes") return reportTypes;
    if (method === "listTasks") return { tasks: [] };
    if (method === "listProjects") return { projects: [{ id: "tracker_example", linkedBbProjectId: f.request.projectId }] };
    if (method === "listTaskThreads") {
      if (leadReadFails) throw new Error("unavailable");
      if (leadMode) leadReadCount++;
      return { taskThreads: leadMode && !leadIncumbent && !leadHistorical && !(incumbentOnRefresh && leadReadCount > 1) ? [] : [{ taskId: "task_a", threadId: parent, role: "lead", historicalLead: leadHistorical }] };
    }
    if (method === "projectManager.v1") return managerAnswer(leadMode && !leadWrongManager ? parent : config.managerThreadId);
    if (leadMode && method === "config.get" && input.key === "sessionRoles") return { projectId: "tracker_example", values: { sessionRoles: [{ key: "lead", label: "Lead" }] } };
    if (leadMode && method === "taskThreadsAttach") {
      attachedLeadRole = (input as { role?: string }).role;
      return { threadId: "thr_child" };
    }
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
  leadMode = true;
  await writeFile(configPath, JSON.stringify({ ...config, environment: "reuse-parent" }));
  card.plan = null as unknown as typeof plan; await saveCard();
  expect(await launch("lead")).toMatchObject({ build: {
    brief: expect.stringContaining("> [ ] Complete the full criterion"),
    spawn: { providerId: "codex", environment: { type: "host", workspace: { type: "managed-worktree" } } },
  } });
  expect(await readFile(dodLog, "utf8")).toBe("x");
  const leadAlias = await f.start({ ...f.request, args: ["--card", "OLD-1", "--role", "lead"], dryRun: true });
  expect(leadAlias).toMatchObject({ build: { brief: expect.stringContaining("EXA-1 · lead · Example") } });
  expect(leadAlias).toMatchObject({ build: { brief: expect.stringContaining("independent plan review before implementation") } });
  expect(leadAlias).toMatchObject({ build: { brief: expect.stringContaining("firsthand implementation stays with the executor") } });
  plan.state = "draft"; card.plan = plan; await saveCard();
  expect(await launch("lead")).toMatchObject({ build: { brief: expect.stringContaining("## Plan v1 (draft)") } });
  vi.stubEnv("EXAMPLE_DOD_JSON", '{"dod":null}');
  expect(await launch("lead")).toMatchObject({ build: { brief: expect.stringContaining("No Definition of done is configured.") } });
  vi.stubEnv("EXAMPLE_DOD_JSON", '{}');
  expect(await f.v2({ dryRun: true, args: ["--card", task.key, "--role", "lead"] })).toMatchObject({ outcome: "refused", reasonCode: "board_unavailable", retryable: true });
  vi.stubEnv("EXAMPLE_DOD_JSON", '{"dod":null}'); vi.stubEnv("EXAMPLE_DOD_FAIL", "1");
  expect(await f.v2({ dryRun: true, args: ["--card", task.key, "--role", "lead"] })).toMatchObject({ outcome: "refused", reasonCode: "board_unavailable", retryable: true });
  vi.stubEnv("EXAMPLE_DOD_FAIL", "0");
  leadIncumbent = true;
  expect(await f.v2({ dryRun: true, args: ["--card", task.key, "--role", "lead"] })).toMatchObject({ outcome: "refused", reasonCode: "card_lead_occupied", retryable: false });
  leadIncumbent = false; leadReadFails = true;
  expect(await f.v2({ dryRun: true, args: ["--card", task.key, "--role", "lead"] })).toMatchObject({ outcome: "refused", reasonCode: "card_parent_role_unverified", retryable: true });
  leadReadFails = false; leadWrongManager = true;
  expect(await f.v2({ dryRun: true, args: ["--card", task.key, "--role", "lead"] })).toMatchObject({ outcome: "refused", reasonCode: "card_parent_role_forbidden", retryable: false });
  leadWrongManager = false; leadHistorical = true;
  vi.stubEnv("EXAMPLE_DOD_JSON", '{"dod":null}');
  expect(await launch("lead")).toMatchObject({ build: { brief: expect.stringContaining("No Definition of done is configured.") } });
  leadHistorical = false; plan.state = "approved";
  card.plan = plan; leadMode = false; await saveCard();
  await writeFile(configPath, JSON.stringify(config));
  const moved = await f.start({ ...f.request, args: ["--card", "OLD-1", "--role", "impl"], dryRun: true });
  expect(moved).toMatchObject({ build: { brief: expect.stringContaining("EXA-1 · impl") } });
  expect(await launch("impl")).toMatchObject({ build: {
    brief: expect.stringContaining("> agent-admission example"),
    providerPolicy: { eligible: models },
    spawn: { providerId: "codex", environment: { type: "host", workspace: { type: "managed-worktree" } } },
  } });
  const docs = await launch("docs");
  expect(docs).toMatchObject({ build: {
    brief: expect.stringContaining("Edit only documentation, following the card instructions. Hand over one commit on fresh origin/main."),
    providerPolicy: { eligible: docsModels },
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
  expect(review).not.toMatchObject({ build: { brief: expect.stringContaining(previousHead) } });
  expect(review).not.toMatchObject({ build: { brief: expect.stringContaining("Branch example-review.") } });
  expect(await launch("check", false)).toMatchObject({ dryRun: false, threadId: "thr_child" });
  plan.state = "draft"; await saveCard();
  expect(await launch("plan-review")).toMatchObject({ build: { spawn: { providerId: "claude-code" } } });
  await expect(launch("impl")).rejects.toThrow('{"reasonCode": "no_approved_plan"}');
  await expect(launch("docs")).rejects.toThrow('{"reasonCode": "no_approved_plan"}');
  await expect(launch("unrecognized")).rejects.toThrow('Choose one of: ');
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
  expect(report.projects[0]).toMatchObject({ starts: 2, dryRuns: 11, blockedStarts: 0 });
  expect(report.events?.map(event => event.reason).sort()).toEqual([
    "board_unavailable", "board_unavailable",
    "builder:card_closed", "builder:missing_review_range", "builder:no_approved_plan", "builder:no_approved_plan",
    "builder:open_dependency", "builder:open_dependency", "builder:open_dependency", "builder:open_dependency",
    "builder:unknown_role", "builder:unsupported_card_type", "card_lead_occupied", "card_not_found", "card_parent_role_forbidden", "card_parent_role_unverified", "wrong_project",
  ]);
  leadMode = true;
  const projectLifecycle = card.project as typeof card.project & { workflowPolicy?: { doneStatus: string } };
  projectLifecycle.workflowPolicy = { doneStatus: "custom_done" };
  projectLifecycle.statuses.push({ id: "custom_done" });
  task.status = "custom_done"; vi.stubEnv("EXAMPLE_DOD_JSON", "{}"); await saveCard();
  expect(await f.v2({ dryRun: true, args: ["--card", task.key, "--role", "lead"] })).toMatchObject({ outcome: "refused", reasonCode: "card_not_open" });
  task.status = "in_progress";
  (task as { archivedAt: string | null }).archivedAt = "2025-01-01T00:00:00Z"; await saveCard();
  expect(await f.v2({ dryRun: true, args: ["--card", task.key, "--role", "lead"] })).toMatchObject({ outcome: "refused", reasonCode: "card_not_open" });
  (task as { archivedAt: string | null }).archivedAt = null;
  card.dependencies.blockedBy[0].status = "in_progress";
  vi.stubEnv("EXAMPLE_DOD_JSON", '{"dod":null}'); await saveCard();
  await expect(launch("lead")).rejects.toThrow('{"reasonCode": "open_dependency"}');
  card.dependencies.blockedBy[0].status = "done"; await saveCard();
  expect(await launch("lead", false)).toMatchObject({ dryRun: false, threadId: "thr_child" });
  expect(attachedLeadRole).toBe("lead");
  const mintCount = f.mint.mock.calls.length, spawnCount = f.spawn.mock.calls.length;
  const leadArgs = ["--card", task.key, "--role", "lead"];
  leadReadCount = 0; incumbentOnRefresh = true;
  expect(await f.v2({ args: leadArgs })).toMatchObject({ outcome: "refused", reasonCode: "card_lead_occupied", retryable: false });
  expect(leadReadCount).toBe(2);
  leadReadCount = 0;
  expect(await f.v2({ args: leadArgs, dryRun: true })).toMatchObject({ outcome: "refused", reasonCode: "card_lead_occupied", retryable: false });
  expect(leadReadCount).toBe(2);
  incumbentOnRefresh = false;
  providersReady = false;
  expect(await f.v2({ args: leadArgs })).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready", retryable: true });
  await writeFile(configPath, JSON.stringify({ ...config, roles: { ...config.roles, lead: [{ providerId: "local-models", model: "local/example/model:Q4" }] } }));
  expect(await f.v2({ args: leadArgs })).toMatchObject({ outcome: "refused", reasonCode: "capacity_unavailable", retryable: true });
  expect(f.mint).toHaveBeenCalledTimes(mintCount);
  expect(f.spawn).toHaveBeenCalledTimes(spawnCount);
  providersReady = true; reorderAdvice = true;
  await writeFile(configPath, JSON.stringify(config));
  expect(await f.v2({ args: leadArgs, dryRun: true })).toMatchObject({ outcome: "success", result: { build: { spawn: { providerId: "claude-code" } } } });
  reorderAdvice = false;
  leadMode = false;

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
  leadMode = true;
  expect(await launch("lead")).toMatchObject({ build: { brief: expect.stringContaining(
    "This card is exempt from planning: there is no plan and no plan review. Start an executor at once, then obtain an independent code review; firsthand implementation stays with the executor.") } });
  expect(await launch("lead")).not.toMatchObject({ build: { brief: expect.stringContaining("Prepare the plan") } });
  delete exemptTask.planExemption; await saveCard();
  expect(await launch("lead")).toMatchObject({ build: { brief: expect.stringContaining(
    "Prepare the plan and obtain independent plan review before implementation. Route implementation to an executor and obtain an independent code review; firsthand implementation stays with the executor.") } });
  leadMode = false;
  optionalCard.plan = plan;

  task.description = "Scope: plugins/example/\nFix the test."; await saveCard();
  await writeFile(configPath, JSON.stringify(config));
  const pinOptions = ["--provider", "claude-code", "--model", "claude-model", "--reason", "  Exact model required.  "];
  const cardAndPlan = "## Plan v1 (approved)\n> Use the fixture.\n> agent-admission example";
  for (const options of [["--provider", "codex"], ["--provider", "codex", "--reason", "   "]]) {
    await expect(launch("impl", true, ...options)).rejects.toThrow('{"reasonCode": "reason_required"}');
  }
  const pin = await launch("impl", true, ...pinOptions);
  expect(pin).toMatchObject({ build: {
    brief: expect.stringContaining(cardAndPlan),
    spawn: models[1], providerPolicy: { eligible: models, pinned: true, reason: "Exact model required." },
  } });
  expect(pin).not.toMatchObject({ build: { providerPolicy: { orderedFallback: true } } });
  for (const options of [["--provider", "unknown", "--reason", "test"], ["--provider", "claude-code", "--model", "codex-model", "--reason", "test"]]) {
    await expect(launch("impl", true, ...options)).rejects.toThrow("Choose an eligible provider and model for impl: codex (codex-model), claude-code (claude-model).");
  }
  const docsPin = await launch("docs", true, "--provider", "claude-code", "--model", "docs-claude-model", "--reason", "test");
  expect(docsPin).toMatchObject({ build: { spawn: docsModels[1], providerPolicy: { eligible: docsModels, pinned: true, reason: "test" } } });
  for (const options of [["--provider", "unknown", "--reason", "test"], ["--provider", "claude-code", "--model", "claude-model", "--reason", "test"]]) {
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
  for (const role of ["impl", "docs", "review", "check"]) {
    expect(await launch(role)).toMatchObject({ build: {
      brief: expect.stringContaining(`When done or blocked, notify @thread:${parent} with \`bb thread tell ${parent} '<result or blocker>'\`.`),
      spawn: { environment: reused, parentNotifications: "stuck" },
    } });
  }
  const planReview = await launch("plan-review");
  expect(planReview).toMatchObject({ build: {
    brief: expect.stringContaining(`If blocked by a concrete problem, such as a failing command or missing plan, notify @thread:${parent} with \`bb thread tell ${parent} '<blocker>'\`.`),
    spawn: { environment: reused, parentNotifications: "stuck" },
  } });
  if (!("build" in planReview)) throw new Error("Expected a dry-run build");
  expect(planReview.build.brief).not.toContain("When done or blocked");
  expect(planReview.build.brief).not.toContain("Send this message even if your final reply already contains the result");
  expect(f.mint).toHaveBeenCalledTimes(3);
  expect(f.spawn).toHaveBeenCalledTimes(3);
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
}, 90_000);

it("settles an admitted lead start with the exact attached role", async () => {
  const f = await cardFixture("script", {}, true);
  const call = vi.fn(async ({ method, input }: { method: string; input: { attemptId: string; threadId?: string } }) => {
    if (method === "config.get") return roleCatalog("lead");
    const scope = { attemptId: input.attemptId, taskId: f.card.task.id, workBoardProjectId: f.card.project.id,
      bbProjectId: f.request.projectId, reservationId: "reservation-example", slot: "new" };
    if (method === "activeCards.reserve.v1") return { ...scope, status: "reserved", threadId: null };
    if (method === "activeCards.settle.v1") return { ...scope, status: "attached", threadId: input.threadId };
    throw new Error(`unexpected ${method}`);
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  expect(await f.v2({ args: f.argsFor("lead") })).toMatchObject({ outcome: "success", result: {
    threadId: "thr_child", attachment: { status: "attached", role: "lead", card: "EXA-1" },
  } });
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ method: "activeCards.reserve.v1", input: expect.objectContaining({ role: "lead" }) }));
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ method: "activeCards.settle.v1", input: expect.objectContaining({ outcome: "child_confirmed", threadId: "thr_child" }) }));
});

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
  await fail("private diagnostic", '{"reasonCode":"missing_brief_field"}');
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
    { operation: "start", reason: "builder:missing_brief_field", count: 1 },
  ]);
  expect(report.events).toMatchObject([
    { operation: "dry-run", reason: "builder:unknown_role", stderr: '{"reasonCode":"unknown_role"}' },
    { operation: "dry-run", reason: "builder:unknown_role", stderr: '{"reasonCode":"unknown_role"}' },
    { operation: "dry-run", reason: "builder_error", stderr: null },
    { operation: "start", reason: "builder:missing_brief_field", stderr: null },
  ]);
  expect(f.mint).not.toHaveBeenCalled();
});

it("summarizes one dry run without its brief and agrees with the full result", async () => {
  const f = await machineFixture();
  const hostId = f.host.id;
  const eligible = [{ providerId: "codex", model: "model-a" }, { providerId: "claude-code", model: "model-b", reasoningLevel: "high" }];
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: hostId }));
  // The first provider is not ready, so the fallback one is selected.
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "codex", status: "unavailable" }, { providerId: "claude-code", status: "ready" }] }));
  f.harness.sdk.stub("providers.models", async () => ({ models: [{ id: "model-b", reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "high" }] }] }));
  const run = (...flags: string[]) => f.harness.behavior.runCli(["start", "--project", f.request.projectId, "--parent-thread", f.request.parentThreadId, ...flags]);
  const brief = "Секретный план. ".repeat(600);
  const worktree = { type: "host", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } };
  for (const [environment, type, workspace] of [
    [worktree, "host", "managed-worktree"],
    [{ type: "host", workspace: { type: "personal" } }, "host", "personal"],
    [{ type: "reuse", environmentId: "env_parent" }, "reuse", null],
    [undefined, null, null],
  ] as const) {
    const commit = await f.write(brief, environment, { eligible }, environment === worktree ? true : undefined, { model: "model-a" });
    const raw = await run("--dry-run");
    expect(raw.exitCode, raw.stderr).toBe(0);
    const full = JSON.parse(raw.stdout!);
    const asked = f.harness.sdk.callsTo("providers.models").length;
    const output = await run("--dry-run", "--summary", "--json");
    expect(output.exitCode, output.stderr).toBe(0);
    expect(f.harness.sdk.callsTo("providers.models").length - asked).toBe(1);
    expect(Buffer.byteLength(output.stdout!)).toBeLessThanOrEqual(512);
    expect(output.stdout).not.toContain("план");
    expect(JSON.parse(output.stdout!)).toEqual({
      dryRun: true, sourceCommit: commit, provider: "claude-code", model: "model-b", reasoningLevel: "high", explicitHostId: null,
      environment: type, workspace, builderRequiresHeavyLease: environment === worktree ? true : null,
      briefBytes: Buffer.byteLength(full.build.brief),
    });
    expect(full.build.spawn).toMatchObject({ providerId: "claude-code", model: "model-b", reasoningLevel: "high", ...(type ? { environment: { type } } : {}) });
    expect(full.sourceCommit).toBe(commit);
  }
  // Values the builder does not set stay visible as null.
  await f.write("Short.", undefined, undefined, false, { providerId: null });
  const bare = JSON.parse((await run("--dry-run", "--summary")).stdout!);
  expect(bare).toMatchObject({ provider: null, model: null, reasoningLevel: null, explicitHostId: null, briefBytes: 6 });
  // An explicit machine is named.
  await f.write("Short.");
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [f.provider] }));
  expect(JSON.parse((await run("--dry-run", "--summary", "--machine", f.host.id)).stdout!)).toMatchObject({ explicitHostId: hostId, provider: "codex" });
  expect(f.mint).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
});

it("rejects --summary without --dry-run before any work and keeps refusals unchanged", async () => {
  const resolve = vi.fn<ResolveProcessSource>(async () => null);
  const f = await fixture(resolve);
  const run = (...flags: string[]) => f.harness.behavior.runCli(["start", "--project", f.request.projectId, "--parent-thread", f.request.parentThreadId, ...flags]);
  expect(await run("--summary", "--json")).toMatchObject({ exitCode: 1, stderr: "--summary needs --dry-run. Nothing was started." });
  expect(resolve).not.toHaveBeenCalled();
  expect(f.mint).not.toHaveBeenCalled(); expect(f.spawn).not.toHaveBeenCalled();
  await f.write("Cloud.", undefined, { eligible: [{ providerId: "codex", model: "model-a" }, { providerId: "claude-code", model: "model-b" }] });
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [] }));
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  const full = await run("--dry-run", "--json");
  const short = await run("--dry-run", "--summary", "--json");
  expect(short).toEqual(full);
  expect(short.exitCode).toBe(1);
  expect(JSON.parse(short.stdout!)).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready", retryable: true });
});

it("uses host-scoped advice in dry-run and start, and falls back when unavailable", async () => {
  const f = await machineFixture();
  const hostId = f.host.id;
  const eligible = [{ providerId: "codex", model: "model-a" }, { providerId: "claude-code", model: "model-b" }];
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: eligible.map(row => ({ providerId: row.providerId, status: "ready" })) }));
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({ models: [{ id: eligible.find(row => row.providerId === providerId)?.model }] }));
  let available = false;
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (!available || method !== "limits.preferred.v1") throw new Error("Unavailable");
    const row = { providerId: "claude-code", route: "direct", state: "ready", score: 1, observedAt: Date.now() - 10, validUntil: Date.now() + 10000 };
    return { version: 1, hostId, now: Date.now(), preferred: row, providers: [row] };
  });
  await f.write("Select provider.", undefined, { eligible }, undefined, { model: "model-a" });
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { providerId: "codex" }, brief: expect.stringContaining("advice unavailable") } });
  available = true;
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { providerId: "claude-code" }, brief: expect.stringContaining("Select provider.\n\n## Provider selection\n\nProvider selection:") } });
  await f.start(f.request);
  expect(f.spawn).toHaveBeenLastCalledWith(expect.objectContaining({ providerId: "claude-code" }));
});

it("records review author fallback and honours legacy builder pins", async () => {
  const f = await machineFixture();
  const hostId = f.host.id;
  const eligible = [{ providerId: "codex", model: "model-a" }, { providerId: "claude-code", model: "model-b" }];
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: eligible.map(row => ({ providerId: row.providerId, status: "ready" })) }));
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({ models: [{ id: eligible.find(row => row.providerId === providerId)?.model }] }));
  const author = { providerId: "claude-code", route: "direct", state: "ready", score: 1, observedAt: Date.now() - 10, validUntil: Date.now() + 10000 };
  const other = { providerId: "codex", route: "direct", state: "exhausted", observedAt: Date.now() - 10, validUntil: Date.now() + 10000, retryAt: null };
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method !== "limits.preferred.v1") throw new Error("Unavailable");
    return { version: 1, hostId, now: Date.now(), preferred: author, providers: [author, other] };
  });
  await f.write("Review.", undefined, { eligible, reviewAuthorFallback: "claude-code", orderedFallback: true }, undefined, { model: "model-a" });
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { providerId: "claude-code" }, brief: expect.stringContaining("Review author provider selected: other providers lack confirmed readiness.") } });
  expect((await f.report({ events: true })).selectionEvents?.[0]).toMatchObject({ reasonCode: "author_fallback" });
  for (const reason of [undefined, "   "]) {
    await f.write("Legacy pin.", undefined, { eligible, pinned: true, ...(reason === undefined ? {} : { reason }), orderedFallback: true }, undefined, { model: "model-a" });
    expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "refused", reasonCode: "reason_required" });
  }
  for (const reason of [undefined, "   "]) {
    await f.write("Author pin.", undefined, { eligible, reviewAuthorFallback: "claude-code", pinned: true, ...(reason === undefined ? {} : { reason }) }, undefined, { providerId: "claude-code", model: "model-b" });
    expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "refused", reasonCode: "reason_required" });
  }
  expect((await f.report({ events: true })).projects[0]?.refusals).toEqual(expect.arrayContaining([{ operation: "dry-run", reason: "reason_required", count: 4 }]));
  await f.write("Legacy pin.", undefined, { eligible, pinned: true, reason: "Required", orderedFallback: true }, undefined, { model: "model-a" });
  expect(await f.start({ ...f.request, dryRun: true })).toMatchObject({ build: { spawn: { providerId: "codex" } } });
});

it("returns retryable readiness refusals for cloud and local-only choices", async () => {
  const f = await machineFixture();
  const hostId = f.host.id;
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId }));
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [] }));
  await f.write("Single cloud.", undefined, { eligible: [{ providerId: "codex", model: "model-a" }] }, undefined, { model: "model-a" });
  expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "success", result: { build: { spawn: { providerId: "codex" } } } });
  expect(f.harness.sdk.callsTo("providers.models")).toHaveLength(0);
  await f.write("Cloud.", undefined, { eligible: [{ providerId: "codex", model: "model-a" }, { providerId: "claude-code", model: "model-b" }] }, undefined, { model: "model-a" });
  expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready", retryable: true });
  expect((await f.report({ events: true })).selectionEvents?.[0]).toMatchObject({ state: "held", reasonCode: "provider_not_ready" });
  const cli = () => f.harness.behavior.runCli(["start", "--project", f.request.projectId, "--parent-thread", f.request.parentThreadId, "--dry-run", "--json"]);
  expect(JSON.parse((await cli()).stdout!)).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready", retryable: true });
  await f.write("Local.", undefined, { eligible: [{ providerId: "local-models", model: "local/example/model:Q4" }] }, undefined, { providerId: "local-models", model: "local/example/model:Q4" });
  expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "refused", reasonCode: "capacity_unavailable", retryable: true });
  expect(JSON.parse((await cli()).stdout!)).toMatchObject({ outcome: "refused", reasonCode: "capacity_unavailable", retryable: true });
  expect((await f.report({ events: true })).selectionEvents?.[0]).toMatchObject({ state: "held", reasonCode: "capacity_unavailable" });
});

it("does not treat an unanswered availability check as a provider refusal", async () => {
  const f = await machineFixture();
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: f.host.id }));
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let expiry = new AbortController();
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 8_000 ? (expiry = new AbortController()).signal : timeout(ms));
  cleanups.push(async () => spy.mockRestore());
  const silent = async (): Promise<never> => { expiry.abort(); throw new Error("aborted"); };
  const ready = async () => ({ providers: [{ providerId: "codex", status: "ready" }, { providerId: "claude-code", status: "ready" }] });
  const listed = (id: string) => ({ models: [{ id }] });
  await f.write("Cloud.", undefined, { eligible: [{ providerId: "codex", model: "model-a" }, { providerId: "claude-code", model: "model-b" }] }, undefined, { model: "model-a" });
  const selects = async (providerId: string, unconfirmed: boolean) => {
    const result = await f.v2({ dryRun: true });
    expect(result).toMatchObject({ outcome: "success", result: { build: { spawn: { providerId } } } });
    expect(JSON.stringify(result).includes("did not answer the check")).toBe(unconfirmed);
  };

  f.harness.sdk.stub("system.providerStates", silent);
  await selects("codex", true);
  f.harness.sdk.stub("system.providerStates", ready);
  f.harness.sdk.stub("providers.models", silent);
  await selects("codex", true);

  // An answered "no" stays a "no", and a confirmed provider beats a silent one.
  f.harness.sdk.stub("providers.models", async ({ providerId }) => providerId === "codex" ? listed("other") : silent());
  await selects("claude-code", true);
  f.harness.sdk.stub("providers.models", async ({ providerId }) => providerId === "codex" ? silent() : listed("model-b"));
  await selects("claude-code", false);
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "codex", status: "unavailable" }, { providerId: "claude-code", status: "ready" }] }));
  f.harness.sdk.stub("providers.models", silent);
  await selects("claude-code", true);
  f.harness.sdk.stub("providers.models", async () => listed("other"));
  expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready",
    message: expect.stringContaining("(codex: the provider status is unavailable; claude-code: model model-b is not listed)") });

  // bb's own model-list timeout is no answer either.
  f.harness.sdk.stub("system.providerStates", ready);
  f.harness.sdk.stub("providers.models", async ({ providerId }) => ({ models: [], modelLoadError: { code: "timeout", detail: null, providerId } }));
  await selects("codex", true);

  // Quota advice orders confirmed candidates only.
  f.harness.sdk.stub("plugins.callRpc", async () => {
    const row = { providerId: "claude-code", route: "direct", state: "ready", score: 1, observedAt: Date.now() - 10, validUntil: Date.now() + 10_000 };
    return { version: 1, hostId: f.host.id, now: Date.now(), preferred: row, providers: [row] };
  });
  f.harness.sdk.stub("system.providerStates", ready);
  f.harness.sdk.stub("providers.models", async ({ providerId }) => listed(providerId === "codex" ? "model-a" : "model-b"));
  await selects("claude-code", false);
  f.harness.sdk.stub("system.providerStates", silent);
  await selects("codex", true);

  // Unanswered candidates keep the role's order, even with the builder's default second.
  await f.write("Default second.", undefined, { eligible: [{ providerId: "claude-code", model: "model-b" }, { providerId: "codex", model: "model-a" }] }, undefined, { model: "model-a" });
  await selects("claude-code", true);
  f.harness.sdk.stub("system.providerStates", ready);
  f.harness.sdk.stub("providers.models", silent);
  await selects("claude-code", true);

  const local = { providerId: "local-models", model: "local/example/model:Q4" };
  await f.write("Local.", undefined, { eligible: [local] }, undefined, local);
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_other" }));
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "local-models", status: "ready" }] }));
  f.harness.sdk.stub("providers.models", async () => listed(local.model));
  expect(await f.v2({ dryRun: true })).toMatchObject({ outcome: "refused", reasonCode: "capacity_unavailable",
    message: expect.stringContaining("(local-models: its local-model host or device could not be verified)") });
}, 20_000);

it("starts for real on a silent check: provider default and chosen machine", async () => {
  const f = await machineFixture();
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: f.request.projectId, environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: f.host.id }));
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let expiry = new AbortController();
  const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 8_000 ? (expiry = new AbortController()).signal : timeout(ms));
  cleanups.push(async () => spy.mockRestore());
  f.harness.sdk.stub("system.providerStates", async (): Promise<never> => { expiry.abort(); throw new Error("aborted"); });
  const eligible = [{ providerId: "codex" }, { providerId: "claude-code" }];
  await f.write("Defaults.", undefined, { eligible });
  for (const machine of [undefined, f.host.id]) {
    expect(await f.v2(machine ? { machine } : {})).toMatchObject({ outcome: "success", result: { threadId: "thr_child" } });
    const spawned = f.spawn.mock.calls.at(-1)![0];
    expect(spawned).toMatchObject({ providerId: "codex" });
    expect(spawned).not.toHaveProperty("model");
  }
  await f.write("One choice.", undefined, { eligible: [eligible[0]] });
  expect(await f.v2({ machine: f.host.id })).toMatchObject({ outcome: "success" });
  await f.write("Pin.", undefined, { eligible, pinned: true, reason: "Required." });
  expect(await f.v2({ machine: f.host.id })).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready" });
  expect(f.spawn).toHaveBeenCalledTimes(3);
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

it("accepts canonical builder output using the previous server policy contract", () => {
  const python = `import importlib.util, json
spec=importlib.util.spec_from_file_location('builder','examples/work-board/build.py')
b=importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
c={'roles': {'impl': [{'providerId':'codex','model':'model-a','reasoningLevel':'high'}, {'providerId':'claude-code','model':'model-b','reasoningLevel':'medium'}]}}
print(json.dumps([b.role_route(c,'impl',None,None,None,None), b.role_route(c,'impl',None,'codex',None,'reason')]))`;
  const pairs = JSON.parse(execFileSync("python3", ["-B", "-c", python], { cwd: process.cwd(), encoding: "utf8" }));
  // Frozen pre-release policy schema: both automatic and pinned builder outputs must parse.
  const oldPolicy = z.object({ eligible: z.array(z.object({ providerId: z.string(), model: z.string().optional(), tier: z.string().optional(), reasoningLevel: z.string().optional() }).strict()).min(1),
    orderedFallback: z.boolean().optional(), pinned: z.boolean().optional(), reason: z.string().optional(), reviewAuthorFallback: z.string().optional() }).strict();
  for (const [, policy] of pairs) expect(oldPolicy.safeParse(policy).success).toBe(true);
  expect(pairs[0][1].eligible).toHaveLength(2);
  expect(pairs[1][1]).toMatchObject({ pinned: true, reason: "reason" });
});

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

it("keeps direct Script starts with ordered tiers and directs tier names to the RPC", async () => {
  const f = await fixture();
  f.policy.modelTiers = { top: ["codex/model-a", "claude-code/model-b"] };
  await f.write("first", undefined, undefined, false, { model: "direct-model" });
  await f.start(f.request);
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ providerId: "codex", model: "direct-model" }));
  await f.write("first", undefined, undefined, false, { tier: "top" });
  expect(await f.v2()).toMatchObject({ outcome: "refused", reasonCode: "ordered_tier_requires_rpc", message: expect.stringContaining("tiers.start.v1") });
});

it("resolves eligible tiers before the pinned provider check", async () => {
  const f = await fixture();
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_example", environmentId: "env_parent" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  f.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("Plugin not installed"); });
  f.policy.modelTiers = { sol: "codex/sol-current", opus: "claude-code/opus-current" };
  await f.write("first", undefined, { eligible: [{ providerId: "codex", tier: "sol" }, { providerId: "claude-code", tier: "opus" }], pinned: true, reason: "test" }, false, { tier: "sol" });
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
  expect(brief).not.toContain("terra-current");

  const planned = [...args, "--plan-part", "Build"];
  expect(await f.start({ ...f.request, args: planned })).toMatchObject({ threadId: "thr_child" });
  expect(f.mint.mock.lastCall![0].brief).toContain("## Approved plan part");

  used = 96;
  expect(await f.v2({ args: planned, dryRun: true })).toMatchObject({ outcome: "success" });
  used = 90; extra = 96;
  expect(await f.v2({ args, dryRun: true })).toMatchObject({ outcome: "success" });
  expect(await f.v2({ args: ["--card", "EXA-404", ...args.slice(2)] })).toMatchObject({ outcome: "refused", reasonCode: "card_not_found", retryable: false });
  f.policy.templateFile = "";
  expect(await f.v2({ args })).toMatchObject({ outcome: "refused", reasonCode: "invalid_builder_config" });
  expect(await f.report({ events: true })).not.toHaveProperty("selectionEvents");
  expect(f.harness.sdk.callsTo("plugins.callRpc").some(([arg]) =>
    typeof arg === "object" && arg !== null && "input" in arg &&
    typeof arg.input === "object" && arg.input !== null && "roomFor" in arg.input)).toBe(false);
  const events = (await f.report({ events: true })).events ?? [];
  expect(events.map(event => [event.reason, event.card])).toEqual(expect.arrayContaining([["card_not_found", "EXA-404"]]));
  f.policy.templateFile = ".bb/brief.md";
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "account-pool", enabled: true }] }));
  f.harness.sdk.stub("plugins.callRpc", async ({ pluginId }: { pluginId: string }) => {
    if (pluginId === "work-board") throw oldRoleCatalog();
    if (pluginId === "account-pool") return { routing: { codex: true, claude: true }, parent: null,
      accepting: false, accounts: [{ provider: "codex", enabled: true, status: "exhausted" }] };
    throw new Error("unavailable");
  });
  expect(await f.start({ ...f.request, args })).toMatchObject({ threadId: "thr_child" });
});

async function cardFixture(mode: "script" | "card", templateRules: Record<string, unknown> = {}, enforceActiveCards = false, cardAdmissionRequired = false, templateBody = "{task}\n") {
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
    Object.assign(f.policy, { method: mode, templateFile: "brief.md", modelTiers: { standard: "codex/example-model" } });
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
  const f = await cardFixture("card", { roles: { executor: { grants } } }, false, false, body);
  f.harness.sdk.stub("projects.list", async () => [
    { id: f.request.projectId, name: "Example" }, { id: "proj_other", name: "Other" },
  ]);
  f.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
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

it("preserves ordinary Script starts and rejects ambiguous or unverified Work Board cards", async () => {
  const f = await cardFixture("script");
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
  const f = await cardFixture(mode);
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
  const f = await cardFixture(mode);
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
  const f = await cardFixture(mode);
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
  const f = await cardFixture("script");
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
  const f = await cardFixture("script");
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
  const f = await cardFixture("script", {}, true);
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
  const f = await cardFixture("script", {}, true);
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
  const f = await cardFixture("card", { requireCardParentRole: true }, true, true, "{task}\n\n{roleGrants}");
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
  const f = await cardFixture("script", {}, true);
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

// Reference digests computed with the previous release's start path. A changed digest would strand
// every reserved launch that has to replay under the same request.
it.each([
  { kind: "ordinary", workBoardLaunchId: undefined, digest: "52d6917aa520fdd71e9001a2b411b1a7de32322e4e860ff2c9597d8819dd6681" },
  { kind: "schedule", workBoardLaunchId: "9d1d5837-9e6d-4335-be89-75771ad796bf", digest: "b9a6a8eed0290f332c2e96a4ab146cac9025c385bef38d42413d561d1399acef" },
])("keeps the request digest of a $kind start", async ({ kind, workBoardLaunchId, digest }) => {
  const f = await cardFixture("script", {}, true);
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: {
    method: string; input: { attemptId: string; threadId?: string };
  }) => {
    if (method === "config.get") return roleCatalog("executor");
    const scope = { attemptId: input.attemptId, taskId: f.card.task.id, workBoardProjectId: f.card.project.id,
      bbProjectId: f.request.projectId, reservationId: "reservation-a", slot: "new" };
    if (method === "activeCards.settle.v1") return { ...scope, status: "attached", threadId: input.threadId };
    return { ...scope, status: "reserved", threadId: null };
  });
  expect(await f.v2({ args: f.argsFor("executor"), workBoardLaunchId })).toMatchObject({ outcome: "success" });
  expect(f.bb.storage.database().prepare("SELECT local_id, request_digest FROM active_card_launches_v1").all())
    .toEqual([{ local_id: expect.stringMatching(new RegExp(`^${kind}:`)), request_digest: digest }]);
});

it("requires a verified Card parent only for a project that opts in", async () => {
  const f = await cardFixture("card", { requireCardParentRole: true });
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
    if (method === "projectManager.v1") { expect(input).toEqual({ bbProjectId: f.request.projectId }); return managerAnswer(manager, tracker); }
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
  const f = await cardFixture("card", { requireCardParentRole: true }, true);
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
    if (method === "projectManager.v1") return managerAnswer(manager, f.card.project.id);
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
  const f = await cardFixture("card", { requireCardParentRole: true }, true, true);
  f.policy.method = "script";
  for (const dryRun of [false, true]) {
    expect(await f.v2({ args: [], dryRun })).toMatchObject({
      outcome: "refused", reasonCode: "card_admission_required",
    });
  }
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

// An ordinary start and a record left by a removed staffed launch of the same card stay apart.
it("leaves an earlier staffed launch record alone and starts under its own ordinary key", async () => {
  const f = await cardFixture("script", {}, true);
  const db = f.bb.storage.database();
  const old = { local_id: "staffing:attempt_old", attempt_id: "attempt_old", task_id: f.card.task.id, bb_project_id: f.request.projectId,
    parent_thread_id: f.request.parentThreadId, role: "executor", request_digest: "digest-old", card_key: f.card.task.key,
    source_branch: "main", source_commit: "a".repeat(40), phase: "reserve_pending" };
  db.prepare(`INSERT INTO active_card_launches_v1 (${Object.keys(old).join(", ")}) VALUES (${Object.keys(old).map(() => "?").join(", ")})`).run(...Object.values(old));
  const read = () => db.prepare("SELECT * FROM active_card_launches_v1 WHERE local_id = 'staffing:attempt_old'").get();
  const before = read();
  const attempts: string[] = [];
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: { attemptId: string; threadId?: string } }) => {
    if (method === "config.get") return roleCatalog("executor");
    attempts.push(input.attemptId);
    const scope = { attemptId: input.attemptId, taskId: f.card.task.id, workBoardProjectId: f.card.project.id,
      bbProjectId: f.request.projectId, reservationId: "reservation-new", slot: "new" };
    if (method === "activeCards.settle.v1") return { ...scope, status: "attached", threadId: input.threadId };
    return { ...scope, status: "reserved", threadId: null };
  });
  expect(await f.v2({ args: f.argsFor("executor") })).toMatchObject({ outcome: "success" });
  expect(attempts).not.toContain("attempt_old");
  expect(read()).toEqual(before);
  expect(db.prepare("SELECT local_id FROM active_card_launches_v1 ORDER BY rowid").all())
    .toEqual([{ local_id: "staffing:attempt_old" }, { local_id: expect.stringMatching(/^ordinary:/) }]);
  expect(f.spawn).toHaveBeenCalledOnce();
});

it("closes an approved unknown launch in the same activation after a real start was refused by the card's fence", async () => {
  const f = await cardFixture("script", {}, true);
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
  const f = await cardFixture("script", {}, true);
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
  const f = await cardFixture("script", {}, true);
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

async function recipientFixture(mode: "script" | "card", parentState: Record<string, unknown> = {}) {
  const f = await cardFixture(mode, {}, true);
  const parent = f.request.parentThreadId;
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: parent, projectId: f.request.projectId, archivedAt: null, deletedAt: null, environmentId: "env_example", ...parentState,
  }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("providers.list", async () => []);
  const scope = { taskId: f.card.task.id, workBoardProjectId: f.card.project.id, bbProjectId: f.request.projectId };
  const peer: { answer?: (method: string) => unknown } = {};
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  f.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: Record<string, unknown> }) => {
    calls.push({ method, input });
    if (method === "config.get") return roleCatalog("executor");
    if (method === "taskThreadsAttach") return { threadId: input.threadId };
    const answer = peer.answer?.(method);
    if (answer) return answer;
    if (method === "activeCards.inspect.v1") return { ...scope, status: "ok", limit: null, occupied: 0, revision: 0, verified: true, admission: "available" };
    if (method === "activeCards.reserve.v1") return { ...scope, status: "off", revision: 0, attemptId: input.attemptId };
    throw new Error(`unexpected ${method}`);
  });
  const sent = (method: "inspect" | "reserve") => calls.filter(call => call.method === `activeCards.${method}.v1`).map(call => call.input);
  // The CLI thread context is whatever the caller supplies. It does not prove which process ran the command.
  const cli = (threadId: string | undefined, flags: string[] = []) => f.harness.behavior.runCli(
    ["start", ...flags, "--", ...f.argsFor("executor")], { projectId: f.request.projectId, threadId });
  const inspectInput = { taskId: scope.taskId, bbProjectId: scope.bbProjectId };
  const reserveInput = { attemptId: expect.any(String), ...inspectInput, parentThreadId: parent, role: "executor" };
  return { ...f, parent, scope, peer, sent, cli, inspectInput, reserveInput };
}

it.each(["script", "card"] as const)("sends the recipient context for implicit and explicit matching parents in %s mode", async mode => {
  const f = await recipientFixture(mode);
  const selectors = [[], ["--parent-thread", f.parent]];
  for (const selector of selectors) {
    const dry = await f.cli(f.parent, [...selector, "--dry-run"]);
    expect(dry.exitCode, dry.stderr).toBe(0);
  }
  expect(f.sent("reserve")).toEqual([]);
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  for (const selector of selectors) {
    const live = await f.cli(f.parent, selector);
    expect(live.exitCode, live.stderr).toBe(0);
  }
  expect(f.sent("inspect")).toEqual(Array(2).fill({ ...f.inspectInput, parentThreadId: f.parent }));
  expect(f.sent("reserve")).toEqual(Array(2).fill({ ...f.reserveInput, allowRecipientDelivery: true }));
  expect(f.spawn).toHaveBeenCalledTimes(2);
});

it.each((["script", "card"] as const).flatMap(mode => ([
  { mode, label: "a different caller", caller: "thr_other", state: {} },
  { mode, label: "no caller context", caller: undefined, state: {} },
  { mode, label: "an archived parent", caller: "thr_parent", state: { archivedAt: 123 } },
  { mode, label: "a deleted parent", caller: "thr_parent", state: { deletedAt: 123 } },
  { mode, label: "a stopping parent", caller: "thr_parent", state: { status: "stopping" } },
])))("keeps the previous $mode payloads, dry and live, for $label", async ({ mode, caller, state }) => {
  const f = await recipientFixture(mode, state);
  for (const flags of [["--parent-thread", f.parent, "--dry-run"], ["--parent-thread", f.parent]]) {
    const result = await f.cli(caller, flags);
    expect(result.exitCode, result.stderr).toBe(0);
  }
  expect(f.sent("inspect")).toEqual([f.inspectInput]);
  expect(f.sent("reserve")).toEqual([f.reserveInput]);
});

it.each([
  { label: "starts stopping", later: { status: "stopping" } },
  { label: "is archived", later: { archivedAt: 123 } },
  { label: "is deleted", later: { deletedAt: 123 } },
  { label: "cannot be read again", later: null },
] as const)("omits the recipient context, dry and live, when the parent $label during preparation", async ({ later }) => {
  const f = await recipientFixture("script");
  let reads = 0;
  f.harness.sdk.stub("threads.get", async () => {
    const first = reads++ === 0;
    if (!first && !later) throw new Error("Host unavailable");
    return makeThreadResponse({ id: f.parent, projectId: f.request.projectId, archivedAt: null, deletedAt: null,
      environmentId: "env_example", ...(first ? {} : later) });
  });
  for (const flags of [["--dry-run"], []]) {
    reads = 0;
    const result = await f.cli(f.parent, flags);
    expect(result.exitCode, result.stderr).toBe(0);
  }
  expect(f.sent("inspect")).toEqual([f.inspectInput]);
  expect(f.sent("reserve")).toEqual([f.reserveInput]);
});

it("keeps the parent project refusal when the CLI context matches a foreign parent", async () => {
  const f = await recipientFixture("script", { projectId: "proj_other" });
  for (const flags of [["--dry-run"], []]) {
    const result = await f.cli(f.parent, flags);
    expect(result).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Use a parent thread in the requested project") });
  }
  expect([...f.sent("inspect"), ...f.sent("reserve")]).toEqual([]);
});

it("passes a Work Board denial through unchanged for an eligible start", async () => {
  const f = await recipientFixture("script");
  const denial = { status: "held", reasonCode: "project_active_card_launch_unresolved", message: "A delivery is still open.", retryable: true };
  f.peer.answer = () => denial;
  for (const flags of [["--json", "--dry-run"], ["--json"]]) {
    const result = await f.cli(f.parent, flags);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout!)).toEqual({ outcome: "refused", reasonCode: denial.reasonCode, retryable: true, message: denial.message });
  }
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("fails closed, dry and live, when an older Work Board rejects the recipient fields", async () => {
  const f = await recipientFixture("script");
  f.peer.answer = () => { throw Object.assign(new Error("Unrecognized key"), { status: 400, code: "invalid_request" }); };
  for (const flags of [["--json", "--dry-run"], ["--json"]]) {
    const result = await f.cli(f.parent, flags);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout!)).toMatchObject({ outcome: "refused", reasonCode: "project_active_card_admission_unavailable", retryable: true });
  }
  // One call per start: no retry, and nothing is stripped from the request.
  expect(f.sent("inspect")).toEqual([{ ...f.inspectInput, parentThreadId: f.parent }]);
  expect(f.sent("reserve")).toEqual([{ ...f.reserveInput, allowRecipientDelivery: true }]);
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
});

it.each([
  { path: "dry-run inspection", flags: ["--json", "--dry-run"], method: "inspect" as const },
  { path: "live reservation", flags: ["--json"], method: "reserve" as const },
])("does not downgrade a recipient $path to the legacy fallback on unknown_method", async ({ flags, method }) => {
  const f = await recipientFixture("script");
  // An allowlisted old Work Board with no limit: a request without recipient evidence is allowed through.
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.157.0" }] }));
  const legacy = vi.fn(() => ({ limit: null, revision: 1 }));
  f.peer.answer = name => {
    if (name === "getActiveCardLimit") return legacy();
    if (name.startsWith("activeCards.")) throw Object.assign(new Error("no rpc method"), { status: 404, code: "unknown_method" });
    return undefined;
  };
  const refused = await f.cli(f.parent, flags);
  expect(refused.exitCode, refused.stdout).toBe(1);
  expect(JSON.parse(refused.stdout!)).toMatchObject({ outcome: "refused", reasonCode: "project_active_card_admission_unavailable", retryable: true });
  expect(legacy).not.toHaveBeenCalled();
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  const previous = await f.cli("thr_other", ["--parent-thread", f.parent, ...flags]);
  expect(previous.exitCode, previous.stdout).toBe(0);
  expect(legacy).toHaveBeenCalledOnce();
  expect(f.sent(method)).toHaveLength(2);
  expect(f.spawn).toHaveBeenCalledTimes(method === "reserve" ? 1 : 0);
});

it("replays one launch under the same digest with and without the recipient context", async () => {
  const f = await recipientFixture("script");
  let lost = true;
  f.peer.answer = () => { if (lost) throw new Error("Work Board reply lost"); return undefined; };
  expect((await f.cli(f.parent)).exitCode).toBe(1);
  expect(await f.v2({ args: f.argsFor("executor") })).toMatchObject({ outcome: "refused" });
  lost = false;
  const result = await f.cli(f.parent);
  expect(result.exitCode, result.stderr).toBe(0);
  const attemptId = f.sent("reserve")[0].attemptId;
  expect(f.sent("reserve")).toEqual([
    { ...f.reserveInput, attemptId, allowRecipientDelivery: true },
    { ...f.reserveInput, attemptId },
    { ...f.reserveInput, attemptId, allowRecipientDelivery: true },
  ]);
  // The same reference digest as an ordinary start of the previous release.
  expect(f.bb.storage.database().prepare("SELECT request_digest FROM active_card_launches_v1").all())
    .toEqual([{ request_digest: "52d6917aa520fdd71e9001a2b411b1a7de32322e4e860ff2c9597d8819dd6681" }]);
  expect(f.spawn).toHaveBeenCalledOnce();
});

it("never marks a correlated Work Board launch as a recipient delivery", async () => {
  const f = await fixture();
  const call = vi.fn(async (_request: { input: Record<string, unknown> }) => ({ status: "off", revision: 0, attemptId: "attempt_example",
    taskId: "task_example", workBoardProjectId: "tracker_example", bbProjectId: "proj_example" }));
  f.harness.sdk.stub("plugins.callRpc", call);
  const scope = { taskId: "task_example", workBoardProjectId: "tracker_example", bbProjectId: "proj_example" };
  const binding = { localId: "schedule:attempt_example", attemptId: "attempt_example", taskId: scope.taskId, bbProjectId: scope.bbProjectId,
    parentThreadId: "thr_parent", role: "executor", workBoardLaunchId: "9d1d5837-9e6d-4335-be89-75771ad796bf",
    requestDigest: "digest", cardKey: "EXA-1", sourceBranch: "main", sourceCommit: "a".repeat(40) };
  await createActiveCards(f.bb.sdk).reserve(scope, binding, new AbortController().signal, async () => {}, "thr_parent");
  expect(call.mock.calls[0][0].input).not.toHaveProperty("allowRecipientDelivery");
});

/** A real start through the Work Board builder, with the CLI reads answered from files. */
async function builderStartFixture(enforceActiveCards = false) {
  const f = await fixture(async () => null, enforceActiveCards);
  const card: Record<string, any> = {
    task: { id: "task_a", key: "EXA-1", title: "Example", status: "in_progress", archivedAt: null, type: "task",
      description: "Scope: plugins/example/", progressNote: "Plan approved.", progressKind: "working", progressUpdatedAt: "2026-01-02T00:00:00.000Z" },
    project: { id: "tracker_example", linkedBbProjectId: f.request.projectId, statuses: [{ id: "in_progress" }] },
    dependencies: { blockedBy: [] },
    plan: { state: "approved", version: 2, approvedVersion: 2, body: "Example plan", updatedBy: "agent (thr_author)" },
  };
  const set = await fakeBoard(join(f.root, "bin", "bb"), join(f.root, "board"), {
    show: card,
    dod: { dod: { items: [{ text: "First check", checked: false }] } },
    "thread-thr_parent": { thread: { providerId: "codex" } },
  });
  const models = [{ providerId: "codex", model: "codex-model" }, { providerId: "claude-code", model: "claude-model" }];
  const configPath = join(f.root, "builder-config.json");
  await writeFile(configPath, JSON.stringify({ roles: {
    impl: [models[0]], "plan-review": models,
  } }));
  vi.stubEnv("BB_SPAWN_GATE_WORK_BOARD_CONFIG", configPath);
  f.policy.script = workBoardBuilderPath;
  await mkdir(dirname(join(f.repo, workBoardBuilderPath)), { recursive: true });
  await writeFile(join(f.repo, workBoardBuilderPath), await readFile(new URL("./examples/work-board/build.py", import.meta.url)));
  f.git("add", workBoardBuilderPath); f.git("commit", "-m", "Use the card builder");
  f.harness.sdk.stub("projects.get", async () => ({ gitRemoteUrl: f.repo, sources: [{ isDefault: true, hostId: "host_example" }] }));
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
    makeThreadResponse({ id: threadId, projectId: f.request.projectId, providerId: "antigravity", environmentId: "env_example" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.231.0" }] }));
  const ready = new Set(models.map(model => model.providerId));
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [...ready].map(providerId => ({ providerId, status: "ready" })) }));
  f.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => ({
    models: models.filter(model => model.providerId === providerId).map(({ model }) => ({ id: model })),
  }));
  const call = vi.fn(async ({ pluginId, method, input }: { pluginId: string; method: string; input: any }) => {
    if (pluginId !== "work-board") throw new Error("not installed");
    const scope = { taskId: "task_a", workBoardProjectId: "tracker_example", bbProjectId: f.request.projectId };
    if (method === "getDecisionContext") return noDecisions;
    if (method === "listProjects") return { projects: [{ id: "tracker_example", linkedBbProjectId: f.request.projectId }] };
    if (method === "listTaskThreads") return { taskThreads: [{ taskId: "task_a", threadId: f.request.parentThreadId, role: "lead", historicalLead: false }] };
    if (method === "config.get" && input.key === "sessionRoles") return roleCatalog("lead", "impl", "plan-review");
    if (method === "taskThreadsAttach") return { threadId: input.threadId };
    if (method === "activeCards.inspect.v1") return { ...scope, status: "ok", limit: null, occupied: 0, revision: 1, verified: true, admission: "available" };
    const receipt = { ...scope, attemptId: input.attemptId, reservationId: "reservation-example", slot: "new" };
    if (method === "activeCards.reserve.v1") return { ...receipt, status: "reserved", threadId: null };
    if (method === "activeCards.settle.v1") return { ...receipt, status: "attached", threadId: input.threadId };
    throw new Error(`unexpected ${method}`);
  });
  f.harness.sdk.stub("plugins.callRpc", call);
  const launch = (role: string, dryRun = false) => f.v2({ dryRun, args: ["--card", "EXA-1", "--role", role] });
  return { ...f, card, set, call, ready, launch };
}

it("reserves, settles and dry-runs a builder start under its session role", async () => {
  const f = await builderStartFixture(true);
  expect(await f.launch("impl", true)).toMatchObject({ outcome: "success", result: {
    build: { brief: expect.stringContaining("EXA-1 · impl"), spawn: { model: "codex-model" } },
  } });
  expect(await f.launch("impl")).toMatchObject({ outcome: "success", result: {
    threadId: "thr_child", attachment: { status: "attached", role: "impl" },
  } });
  expect(f.mint).toHaveBeenLastCalledWith(expect.objectContaining({ brief: expect.stringContaining("## Definition of done\n> [ ] First check") }));
  expect(f.call).toHaveBeenCalledWith(expect.objectContaining({ method: "activeCards.reserve.v1", input: expect.objectContaining({ role: "impl" }) }));
  expect(f.call).toHaveBeenCalledWith(expect.objectContaining({ method: "activeCards.settle.v1", input: expect.objectContaining({ outcome: "child_confirmed" }) }));
}, 30_000);

it("gives the plan reviewer the author's provider only when no other one is ready", async () => {
  const f = await builderStartFixture();
  expect(await f.launch("plan-review", true)).toMatchObject({ outcome: "success", result: { build: { spawn: { providerId: "claude-code" } } } });
  f.ready.delete("claude-code");
  expect(await f.launch("plan-review", true)).toMatchObject({ outcome: "success", result: { build: {
    spawn: { providerId: "codex" }, brief: expect.stringContaining("Review author provider selected"),
  } } });
}, 30_000);

it("starts with a large non-ASCII plan and diff, replacing only what does not fit with its read command", async () => {
  const f = await builderStartFixture();
  // An ASCII locale must not change how the builder reads or writes text.
  vi.stubEnv("LC_ALL", "C"); vi.stubEnv("PYTHONUTF8", "0"); vi.stubEnv("PYTHONCOERCECLOCALE", "0");
  const read = "bb work-board plan";
  for (const [bytes, keptBody, keptDiff] of [[190_100, true, true], [400_000, true, false], [1_200_000, false, false]] as const) {
    const body = "ж".repeat(bytes / 2), previous = "щ".repeat(bytes / 2);
    Object.assign(f.card.plan, { body, version: 2, approvedVersion: 1 });
    await f.set("show", f.card);
    await f.set("plan-diff", { patch: `-${previous}\n+${body}` });
    expect(await f.launch("plan-review")).toMatchObject({ outcome: "success" });
    const brief: string = f.mint.mock.lastCall![0].brief;
    expect(brief.includes(`## Plan v2 (approved)\n> ${body}`)).toBe(keptBody);
    expect(brief.includes(`## Review diff v1 to v2\n> -${previous}`)).toBe(keptDiff);
    expect(brief.includes(`\`${read} show EXA-1 --version 2\`; this read is allowed.`)).toBe(!keptBody);
    expect(brief.includes(`\`${read} diff EXA-1 --from 1 --to 2\`; this read is allowed.`)).toBe(!keptDiff);
  }
}, 60_000);

it("authorizes only the live linked manager for a cardless successor and rechecks before mint", async () => {
  const f = await cardFixture("card", { requireCardParentRole: true }, true, true, "card={card}\n\n{task}");
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: f.request.projectId, environmentId: "env_example" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  f.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.250.0" }] }));
  let manager = "thr_parent", calls = 0, replace = false;
  const rpc = vi.fn(async ({ method }: { method: string }) => {
    if (method === "listProjects") return { projects: [{ id: "tracker_example", linkedBbProjectId: "proj_example" }] };
    if (method === "projectManager.v1") { calls++; if (replace && calls > 1) manager = "thr_other"; return managerAnswer(manager); }
    throw new Error(`Unexpected Work Board operation ${method}`);
  });
  f.harness.sdk.stub("plugins.callRpc", rpc);
  const request = { ...f.request, args: ["--role", "manager", "--tier", "standard", "--effort", "medium", "--task", "Handle EXA-1"] };
  const preview = await f.start({ ...request, dryRun: true }, undefined, true, "thr_parent");
  expect(preview).toMatchObject({ dryRun: true, build: { brief: "Handle EXA-1\n", spawn: { title: "Project manager" } } });
  expect(f.mint).not.toHaveBeenCalled();
  expect(f.spawn).not.toHaveBeenCalled();
  await expect(f.start(request, undefined, true)).rejects.toMatchObject({ reasonCode: "card_parent_role_unverified" });
  await expect(f.start(request, undefined, true, "thr_other")).rejects.toMatchObject({ reasonCode: "card_parent_role_forbidden", retryable: false });
  calls = 0; replace = true;
  await expect(f.start(request, undefined, true, "thr_parent")).rejects.toMatchObject({ reasonCode: "card_parent_role_forbidden" });
  replace = false;
  for (const [answer, expected] of [
    [{ status: "unavailable", reason: "manager_not_set", tracker: { id: "tracker_example", name: "Sample", url: "/tracker" } }, { reasonCode: "card_parent_role_forbidden", message: expect.stringContaining("manager_not_set") }],
    [{ status: "unavailable", reason: "manager_archived", tracker: null }, { reasonCode: "card_parent_role_unverified", message: expect.stringContaining("manager_archived") }],
    [new Error("unknown method"), { reasonCode: "card_parent_role_unverified", message: expect.stringMatching(/0\.256\.0.*unknown method/) }],
  ] as const) {
    f.harness.sdk.stub("plugins.callRpc", async () => { if (answer instanceof Error) throw answer; return answer; });
    await expect(f.start(request, undefined, true, "thr_parent")).rejects.toMatchObject(expected);
  }
  f.harness.sdk.stub("plugins.callRpc", rpc);
  expect(f.mint).not.toHaveBeenCalled();
  calls = 0; replace = false; manager = "thr_parent";
  expect(await f.start(request, undefined, true, "thr_parent")).toMatchObject({ threadId: "thr_child" });
  expect(f.mint).toHaveBeenCalledWith(expect.objectContaining({ verifiedManagerAdmission: true }));
  expect(rpc.mock.calls.every(([arg]) => ["projectManager.v1"].includes(arg.method))).toBe(true);
});

it("lets only the live linked manager start a permitted role without a card or an active card", async () => {
  const f = await cardFixture("card", { roles: { scout: { cardlessManager: true } } }, true, true);
  f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: f.request.projectId, environmentId: "env_example" }));
  f.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  let manager = "thr_parent", calls = 0, replace = false;
  const rpc = vi.fn(async ({ method }: { method: string }) => {
    if (method !== "projectManager.v1") throw new Error(`Unexpected Work Board operation ${method}`);
    if (++calls > 1 && replace) manager = "thr_other";
    return managerAnswer(manager);
  });
  f.harness.sdk.stub("plugins.callRpc", rpc);
  const request = { ...f.request, args: ["--role", "scout", "--tier", "standard", "--effort", "medium", "--task", "Find the slow step"] };
  await expect(f.start(request, undefined, true)).rejects.toMatchObject({ reasonCode: "card_parent_role_unverified" });
  await expect(f.start(request, undefined, true, "thr_other")).rejects.toMatchObject({ reasonCode: "card_parent_role_forbidden", message: expect.stringContaining("without a card") });
  await expect(f.start({ ...request, parentThreadId: "thr_other" }, undefined, true, "thr_parent")).rejects.toMatchObject({ reasonCode: "card_parent_role_forbidden" });
  await expect(f.start({ ...request, workBoardLaunchId: "00000000-0000-4000-8000-000000000001" }, undefined, true, "thr_parent")).rejects.toMatchObject({ reasonCode: "invalid_arguments" });
  calls = 0; replace = true;
  await expect(f.start(request, undefined, true, "thr_parent")).rejects.toMatchObject({ reasonCode: "card_parent_role_forbidden" });
  replace = false; manager = "thr_parent";
  expect(f.mint).not.toHaveBeenCalled();
  expect(await f.start(request, undefined, true, "thr_parent")).toMatchObject({ threadId: "thr_child" });
  expect(f.mint).toHaveBeenCalledWith({ projectId: f.request.projectId, parentThreadId: "thr_parent", brief: "Find the slow step\n",
    verifiedManagerAdmission: true, sessionRole: "scout" });
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ parentThreadId: "thr_parent", parentNotifications: "auto", title: "scout: Find the slow step" }));
  expect(f.ledger!.pending()).toEqual([]);
});

it("uses decision RPC once, falls back only for a missing method, and refuses broken responses", async () => {
  const f = await builderStartFixture();
  const original = f.call.getMockImplementation()!;
  f.call.mockClear();
  expect(await f.launch("impl", true)).toMatchObject({ outcome: "success" });
  expect(f.call.mock.calls.filter(([arg]) => arg.method === "getDecisionContext")).toHaveLength(1);
  expect(f.call.mock.calls.filter(([arg]) => arg.method === "listReportTypes")).toHaveLength(0);
  for (const failure of [new Error("access denied"), { latestDecision: null }]) {
    f.call.mockImplementation(async request => {
      if (request.method === "getDecisionContext") {
        if (failure instanceof Error) throw failure;
        return failure as any;
      }
      return original(request);
    });
    expect(await f.launch("impl", true)).toMatchObject({ outcome: "refused", reasonCode: "board_unavailable" });
  }
  f.call.mockImplementation(async request => {
    if (request.method === "getDecisionContext") throw Object.assign(new Error("unknown method"), { status: 404, code: "unknown_method" });
    return original(request);
  });
  expect(await f.launch("impl", true)).toMatchObject({ outcome: "success" });
});


it("refuses an impl launch when the card closes during final authority verification", async () => {
  for (const dryRun of [true, false]) {
    const f = await builderStartFixture();
    const original = f.call.getMockImplementation()!;
    f.call.mockImplementation(async request => {
      if (request.method === "getDecisionContext") {
        f.card.task.status = "done";
        f.card.project.statuses.push({ id: "done" });
        await f.set("show", f.card);
      }
      return original(request);
    });
    expect(await f.launch("impl", dryRun)).toMatchObject({ outcome: "refused", reasonCode: "card_not_open" });
    expect(f.mint).not.toHaveBeenCalled();
    expect(f.spawn).not.toHaveBeenCalled();
  }
});


it("propagates cancellation while reading the decision RPC", async () => {
  const f = await builderStartFixture();
  const controller = new AbortController();
  const original = f.call.getMockImplementation()!;
  f.call.mockImplementation(async request => {
    if (request.method === "getDecisionContext") { controller.abort(); throw new Error("cancelled"); }
    return original(request);
  });
  await expect(readBuilderAuthority(f.bb, f.request.projectId, f.request.parentThreadId,
    ["--card", "EXA-1", "--role", "impl"], { ...process.env, BB_CLI: join(f.root, "bin", "bb") }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it("reads decision and report types only during the lead's first authority read", async () => {
  const f = await builderStartFixture();
  f.card.project.workflowPolicy = { inProgressStatus: "in_progress" };
  await f.set("show", f.card);
  let isLead = true;
  const original = f.call.getMockImplementation()!;
  f.call.mockImplementation(async request => {
    if (request.method === "listTaskThreads" && isLead) return { taskThreads: [] };
    if (request.method === "projectManager.v1") return managerAnswer(f.request.parentThreadId) as any;
    if (request.method === "listReportTypes") return reportTypes as any;
    if (request.method === "listTasks") return { tasks: [] } as any;
    return original(request);
  });
  const env = { ...process.env, BB_CLI: join(f.root, "bin", "bb") };
  const signal = new AbortController().signal;
  const names = () => f.call.mock.calls.map(([arg]) => arg.method);
  for (const role of ["lead", "impl", "docs", "review", "check", "plan-review"]) {
    isLead = role === "lead";
    f.call.mockClear();
    const args = ["--card", "EXA-1", "--role", role];
    await readBuilderAuthority(f.bb, f.request.projectId, f.request.parentThreadId, args, env, signal);
    expect(names().filter(name => name === "getDecisionContext")).toHaveLength(1);
    expect(names().filter(name => name === "listReportTypes")).toHaveLength(isLead ? 1 : 0);
    expect(names().filter(name => name === "listTasks")).toHaveLength(isLead ? 1 : 0);
    expect(names()).not.toContain("listPrLinks");
    f.call.mockClear();
    await readBuilderAuthority(f.bb, f.request.projectId, f.request.parentThreadId, args, env, signal, false);
    for (const name of ["getDecisionContext", "listReportTypes", "listTasks", "listPrLinks"]) expect(names()).not.toContain(name);
  }
});
