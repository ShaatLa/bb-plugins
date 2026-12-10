import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { workBoardBuilderPath } from "./work-board";
const PROJECT = "proj_sample";
const TTL = 600_000;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0)) await cleanup(); });
const brief = "Review the task.\nReply only OK.";
async function setup(enabled = true, existing = false) {
  let { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: { projects: { list: async () => [{ id: PROJECT, name: "Sample" }, { id: "proj_other", name: "Other" }] }, threads: {
    get: async () => makeThreadResponse({ projectId: PROJECT }),
    events: { list: async () => existing ? [{ type: "thread/started" }] : [] },
  } } });
  harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  await plugin(bb);
  await harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: { enabled, method: "script" } });
  cleanups.push(() => harness.lifecycle.dispose());
  const check = (overrides: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) => harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
    project: { id: PROJECT }, thread: { id: "thr_child", projectId: PROJECT }, initiator: "agent", senderThreadId: "thr_parent", parentThreadId: "thr_parent", input: { text: brief }, ...overrides,
  }));
  const mint = () => harness.behavior.callRpc("mint", { projectId: PROJECT, parentThreadId: "thr_parent", brief }) as Promise<{ prompt: string; token: string }>;
  const setSettings = async (values: Record<string, unknown>) => {
    const groups: Record<string, Record<string, unknown>> = {};
    for (const [key, value] of Object.entries(values)) {
      const projectId = key === "enabled" ? PROJECT : key.slice(key.indexOf("_") + 1);
      const field = key === "enabled" ? "enabled" : key.slice(0, key.indexOf("_"));
      (groups[projectId] ??= {})[field === "ttl" ? "ttlMinutes" : field] = value;
    }
    for (const [projectId, patch] of Object.entries(groups)) await harness.behavior.callRpc("settings.write", { projectId, values: patch });
  };
  return { setSettings, get harness() { return harness; }, database: () => bb.storage.database(), check, mint, reload: async () => {
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  } };
}
it("registers start.v2 alongside the legacy start RPC", async () => {
  const h = await setup(false);
  const request = { projectId: PROJECT, parentThreadId: "thr_parent", args: [], dryRun: true };
  const message = "Use a parent thread in the requested project, or change projectId to match the parent";
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_other" }));
  await expect(h.harness.behavior.callRpc("start", request)).rejects.toThrow(message);
  expect(await h.harness.behavior.callRpc("start.v2", request)).toEqual({
    outcome: "refused", reasonCode: "invalid_parent", retryable: false, message,
  });
});
it("reports v2 capability and readiness with dispatch off and refuses unverified peers", async () => {
  const h = await setup(false);
  const peer = { experimental_caller: { kind: "plugin", pluginId: "work-board" } } as const;
  const rpc = (method: string, input: unknown) => h.harness.behavior.callRpc(method, input, peer);
  await expect(h.harness.behavior.callRpc("staffing.capabilities.v2", {})).rejects.toThrow("Only Work Board");
  expect(await rpc("staffing.capabilities.v2", {})).toEqual({ protocol: 2, methods: [
    "staffing.catalog.v2", "staffing.start.v2", "staffing.emergency.start.v2", "staffing.outcome.v2",
  ] });
  expect(await rpc("staffing.catalog.v2", { projectId: PROJECT })).toMatchObject({
    projectId: PROJECT, state: "empty", choices: [], revision: expect.any(String),
  });
  const attempt = { attemptId: "attempt_example" };
  expect(await rpc("staffing.start.v2", attempt)).toMatchObject({ status: "refused", claimDigest: null, reasonCode: "unsupported" });
  expect(await rpc("staffing.outcome.v2", attempt)).toEqual({ ...attempt, status: "missing" });
  expect(h.harness.sdk.callsTo("threads.spawn")).toEqual([]);
});

it("defaults off and reacts to the enforcement switch", async () => {
  const h = await setup(false);
  expect((await h.check()).action).toBe("proceed");
  const instructions = () => h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_parent" });
  expect(instructions()).toBeNull();
  await h.setSettings({ enabled: true });
  expect((await h.check()).action).toBe("reject");
  expect(instructions()).toContain("Use this launch script");
});
it("lets only the Work Board manager change owners and records each effective change", async () => {
  const h = await setup(false);
  await h.setSettings({ [`script_${PROJECT}`]: workBoardBuilderPath });
  const directory = await mkdtemp(join(tmpdir(), "spawn-owners-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "config.json");
  vi.stubEnv("BB_SPAWN_GATE_WORK_BOARD_CONFIG", path);
  const agentConfig = (id: string) => h.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ project: { id: PROJECT }, thread: { id } }),
  );
  const withoutTool = { skills: ["spawn-gate"], tools: [{ name: "spawn_gate_profile_write" }, { name: "spawn_gate_strength_write" }] };
  expect(await agentConfig("thr_manager")).toMatchObject(withoutTool);
  await writeFile(path, "{}", { mode: 0o600 });
  expect(await agentConfig("thr_manager")).toMatchObject(withoutTool);
  const config = {
    managerThreadId: "thr_manager", owners: { retained: "thr_retained" },
    roles: { impl: [{ providerId: "codex", model: "example" }] }, environment: "reuse-parent",
  };
  const original = JSON.stringify(config);
  await writeFile(path, original, { mode: 0o600 });
  expect(await agentConfig("thr_manager")).toMatchObject({
    skills: ["spawn-gate"], tools: [{ name: "spawn_gate_profile_write" }, { name: "spawn_gate_owner" }, { name: "spawn_gate_strength_write" }],
  });
  expect(await agentConfig("thr_other")).toMatchObject({ tools: [{ name: "spawn_gate_profile_write" }, { name: "spawn_gate_owner" }, { name: "spawn_gate_strength_write" }] });
  const checkTarget = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (reassignOnOwnerRead && threadId === "thr_first") manager = "thr_new";
    if (threadId === "thr_missing") throw new Error("Not found");
    return makeThreadResponse({
      id: threadId, projectId: threadId === "thr_foreign" ? "proj_other" : PROJECT,
      archivedAt: threadId === "thr_archived" ? Date.now() : null,
    });
  });
  h.harness.sdk.stub("threads.get", checkTarget);
  let manager = "thr_manager";
  let reassignOnOwnerRead = false;
  h.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.170.0" }] }));
  h.harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "listProjects") return { projects: [{ id: "tracker_sample", linkedBbProjectId: PROJECT }] };
    if (method === "config.get") return { projectId: "tracker_sample", values: { manager } };
    throw new Error("Unexpected Work Board method");
  });
  const options = { operation: "set", plugin: "example", ownerThreadId: "thr_first" };
  const call = (input: unknown, threadId = "thr_manager") =>
    h.harness.behavior.callAgentTool("spawn_gate_owner", input, { threadId, projectId: PROJECT });
  const ineligible = { isError: true, content: [{ type: "text", text: expect.stringContaining("existing, unarchived") }] };
  expect(await call(options, "thr_other")).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("Only the current Work Board manager thread") }] });
  expect(await call(options, "")).toMatchObject({ isError: true });
  await expect(call({ ...options, plugin: "../example" })).rejects.toThrow("directory name");
  await expect(call({ ...options, managerThreadId: "thr_other" })).rejects.toThrow("Unrecognized key");
  expect(checkTarget).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: "thr_first" }));
  for (const ownerThreadId of ["thr_missing", "thr_archived", "thr_foreign"]) {
    expect(await call({ ...options, ownerThreadId })).toMatchObject(ineligible);
  }
  expect(await readFile(path, "utf8")).toBe(original);
  const run = async (input: unknown) => JSON.parse(await call(input) as string);
  expect(await run(options)).toMatchObject({ changed: true, oldOwner: null, newOwner: "thr_first" });
  expect(await run(options)).toMatchObject({ changed: false });
  expect(await run({ ...options, ownerThreadId: "thr_second" })).toMatchObject({ changed: true, oldOwner: "thr_first", newOwner: "thr_second" });
  const remove = { operation: "remove", plugin: "example" };
  expect(await run(remove)).toMatchObject({ changed: true, oldOwner: "thr_second", newOwner: null });
  expect(await run(remove)).toMatchObject({ changed: false });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...config,
    ownerAudit: [[null, "thr_first"], ["thr_first", "thr_second"], ["thr_second", null]].map(([oldOwner, newOwner]) => ({
      time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/), projectId: PROJECT,
      actorThreadId: "thr_manager", plugin: "example", oldOwner, newOwner,
    })),
  });
  reassignOnOwnerRead = true;
  expect(await call(options)).toMatchObject({ isError: true });
  const retained = JSON.parse(await readFile(path, "utf8"));
  expect(retained.owners).toEqual({ retained: "thr_retained" });
  delete retained.managerThreadId;
  await writeFile(path, JSON.stringify(retained));
  expect(await call(options)).toMatchObject({ isError: true });
  expect(JSON.parse(await call(options, "thr_new") as string)).toMatchObject({ changed: true, actorThreadId: "thr_new" });
  expect(JSON.parse(await readFile(path, "utf8"))).not.toHaveProperty("managerThreadId");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const log = h.harness.inspection.logEntries.map(entry => entry.message);
  expect(log.filter(message => message.startsWith("Work Board owner changed "))).toHaveLength(4);
  expect(log).toContain(`Work Board owner change refused in ${PROJECT} for thr_other`);
});
it.each(["claude-code", "codex", "antigravity"])("rejects direct %s starts, including parentless agents", async providerId => {
  const h = await setup();
  expect((await h.check({ thread: { providerId } })).action).toBe("reject");
  expect((await h.check({ parentThreadId: null })).action).toBe("reject");
});
it("exempts only human top-level starts, other projects, and existing provider sessions", async () => {
  const h = await setup();
  expect((await h.check({ initiator: "user", senderThreadId: null, parentThreadId: null, origin: null })).action).toBe("proceed");
  expect((await h.check({ thread: { id: "thr_other" }, project: { id: "proj_other" } })).action).toBe("proceed");
  expect((await h.check({ thread: { id: "thr_cli" }, initiator: "user", senderThreadId: null, parentThreadId: null, origin: "cli" })).action).toBe("reject");
  const old = await setup(true, true);
  // An idle thread is a session the host restarts; a pending one is a new start.
  expect((await old.check({ thread: { status: "idle" } })).action).toBe("proceed");
  expect((await old.check({ thread: { status: "active" }, attempt: "join-turn" })).action).toBe("proceed");
});
it("accepts an exact minted brief once, survives reload, allows follow-ups and rejects replay", async () => {
  const h = await setup(), minted = await h.mint();
  expect((await h.check({ input: { text: minted.prompt } })).action).toBe("proceed");
  await h.reload();
  expect((await h.check({ input: { text: "Follow-up" } })).action).toBe("proceed");
  expect((await h.check({ thread: { id: "thr_replay" }, input: { text: minted.prompt } })).action).toBe("reject");
});
it("rejects malformed, modified, wrong-parent and expired tokens without admitting a child", async () => {
  const h = await setup(), minted = await h.mint();
  for (const prompt of [minted.prompt + "changed", minted.prompt.replace(minted.token, "bad")])
    expect((await h.check({ input: { text: prompt } })).action).toBe("reject");
  expect((await h.check({ parentThreadId: "thr_wrong", input: { text: minted.prompt } })).action).toBe("reject");
  vi.useFakeTimers(); vi.setSystemTime(Date.now() + TTL + 1);
  expect((await h.check({ input: { text: minted.prompt } })).action).toBe("reject");
});
it("rejects wrong-project mint requests and embedded admissions", async () => {
  const h = await setup();
  await expect(h.harness.behavior.callRpc("mint", { projectId: "proj_other", parentThreadId: "thr_parent", brief })).rejects.toThrow();
  await expect(h.harness.behavior.callRpc("mint", { projectId: PROJECT, parentThreadId: "thr_parent", brief: brief + "\nagent-admission v1 token=bad" })).rejects.toThrow();
});
it("configures projects independently through settings RPC and accepts another project's token", async () => {
  const h = await setup(false);
  const other = { project: { id: "proj_other" }, thread: { id: "thr_other", projectId: "proj_other" } };
  expect((await h.check(other)).action).toBe("proceed");
  await h.setSettings({ enabled_proj_other: true, method_proj_other: "script", script_proj_other: "tools/start.py", ttl_proj_other: 2 });
  expect((await h.check(other)).action).toBe("reject");
  expect((await h.check()).action).toBe("proceed");
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_other" }));
  const value = await h.harness.behavior.callRpc("mint", { projectId: "proj_other", parentThreadId: "thr_parent", brief }) as { prompt: string; expiresAt: number };
  expect(value.expiresAt - Date.now()).toBeGreaterThan(119_000);
  expect(value.expiresAt - Date.now()).toBeLessThanOrEqual(120_000);
  await h.setSettings({ enabled: true });
  expect((await h.check({ input: { text: value.prompt } })).action).toBe("reject");
  expect((await h.check({ ...other, input: { text: value.prompt } })).action).toBe("proceed");
  await expect(h.setSettings({ ttl_proj_other: 0 })).rejects.toThrow();
});
it("persists instruction mode, text and enforcement through reload, then admits an unmarked task", async () => {
  const h = await setup(false);
  await h.setSettings({ enabled_proj_other: true, method_proj_other: "instruction", instruction_proj_other: "Read the task, check dependencies, then create a session.", ttl_proj_other: 3 });
  await h.reload();
  const instructions = h.harness.registrations.instructionProvider!({ projectId: "proj_other", threadId: "thr_parent" });
  expect(instructions).toContain("bb agent-spawn-gate instructions --project proj_other");
  const read = await h.harness.behavior.runCli(["instructions"], { projectId: "proj_other" });
  expect(read).toMatchObject({ exitCode: 0, stdout: "Read the task, check dependencies, then create a session." });
  expect(instructions).toContain("RPC mint");
  expect(instructions).not.toContain("Use this launch script");
  expect(h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_parent" })).toBeNull();
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_other" }));
  const value = await h.harness.behavior.callRpc("mint", { projectId: "proj_other", parentThreadId: "thr_parent", brief: "Write a short greeting." }) as { prompt: string };
  expect((await h.check({ project: { id: "proj_other" }, thread: { id: "thr_instruction" }, input: { text: value.prompt } })).action).toBe("proceed");
});
it("uses the selected script and fails closed on empty instruction mode", async () => {
  const h = await setup();
  await h.setSettings({ script_proj_sample: "tools/launch.py" });
  expect(h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_parent" })).toContain("Use this launch script: tools/launch.py");
  await h.setSettings({ method_proj_sample: "instruction" });
  await expect(h.mint()).rejects.toThrow("Configure launch instructions");
  await h.setSettings({ instruction_proj_sample: "Follow the owner's checklist." });
  const value = await h.harness.behavior.callRpc("mint", { projectId: PROJECT, parentThreadId: "thr_parent", brief: "No card, just a task." }) as { prompt: string };
  expect((await h.check({ input: { text: value.prompt } })).action).toBe("proceed");
  await expect(h.setSettings({ method_proj_sample: "invalid" })).rejects.toThrow();
});
it("reads instruction files from the exact shared commit and refuses broken sources without falling back", async () => {
  const h = await setup();
  const clonePath = await mkdtemp(join(tmpdir(), "spawn-process-"));
  cleanups.push(() => rm(clonePath, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: clonePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  const commit = async (text: string) => {
    await writeFile(join(clonePath, "launch.md"), text);
    git("add", "launch.md");
    git("commit", "-m", "Update launch guide");
    return git("rev-parse", "HEAD");
  };
  const head = await commit("First guide.\n");
  const next = await commit("Current guide.\n");
  const source = {
    projectId: PROJECT, configured: true, enabled: true, clonePath, branch: "main",
    head, originHead: head, state: "fresh", reason: null as string | null, fetchedAt: null,
  };
  let synced: { from: string; to: string } | undefined;
  const callSource = vi.fn(async ({ outputSchema }: { outputSchema: { parse(value: unknown): unknown } }) => outputSchema.parse({ ...source, synced }));
  const timeout = vi.spyOn(AbortSignal, "timeout");
  cleanups.push(async () => { timeout.mockRestore(); });
  h.harness.sdk.stub("plugins.callRpc", callSource);
  h.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "project-instructions" }] }));
  const read = () => h.harness.behavior.runCli(["instructions"], { projectId: PROJECT });
  await h.setSettings({ method_proj_sample: "instruction", instruction_proj_sample: "Legacy text." });
  await expect(h.mint()).rejects.toThrow("Set instructionFile");
  const setFile = (value: string) => h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "instructionFile", value });
  await expect(setFile("../launch.md")).rejects.toThrow("rpc input validation failed");
  await setFile("launch.md");
  timeout.mockClear();
  expect((await read()).stdout).toBe("First guide.\n");
  expect(callSource).toHaveBeenLastCalledWith(expect.objectContaining({ input: { projectId: PROJECT } }));
  expect(timeout).toHaveBeenCalledWith(12_000);
  source.head = source.originHead = next;
  expect((await read()).stdout).toBe("Current guide.\n");
  synced = { from: head, to: next };
  timeout.mockClear();
  await expect(h.mint()).resolves.toMatchObject({ token: expect.any(String) });
  expect(callSource).toHaveBeenLastCalledWith(expect.objectContaining({ input: { projectId: PROJECT, sync: true } }));
  expect(timeout).toHaveBeenCalledWith(60_000);
  await setFile("absent.md");
  await expect(h.mint()).rejects.toThrow("Publish instructionFile");
  await setFile("launch.md");
  for (const state of ["wrong_branch", "stale", "missing", "dirty", "unreachable", "error"]) {
    source.state = state;
    source.reason = "Repair the fixture checkout";
    expect(await read()).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(state) });
    await expect(h.mint()).rejects.toThrow(state);
  }
  source.enabled = false;
  source.state = "disabled";
  expect((await read()).stdout).toBe("Legacy text.");
  source.configured = false;
  source.state = "not_configured";
  expect((await read()).stdout).toBe("Legacy text.");
  callSource.mockRejectedValueOnce(new Error("Source RPC unavailable"));
  await expect(h.mint()).rejects.toThrow("Project Instructions launch source is unavailable");
  callSource.mockClear();
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_other" }));
  await expect(h.mint()).rejects.toThrow("Use a parent thread in the requested project");
  expect(callSource).not.toHaveBeenCalled();
});
it("admits plain text in another project's script mode without requiring Work Board", async () => {
  const h = await setup(false);
  await h.setSettings({ enabled_proj_other: true, method_proj_other: "script", script_proj_other: "launch.sh" });
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: "proj_other" }));
  const value = await h.harness.behavior.callRpc("mint", { projectId: "proj_other", parentThreadId: "thr_parent", brief: "Plain child task." }) as { prompt: string };
  expect((await h.check({ project: { id: "proj_other" }, input: { text: value.prompt } })).action).toBe("proceed");
});
it("does not register the old repeated settings form and lists projects added after load", async () => {
  const h = await setup(false);
  h.harness.sdk.stub("projects.list", async () => [{ id: PROJECT, name: "Sample" }, { id: "proj_new", name: "New" }]);
  const result = await h.harness.behavior.callRpc("settings.read", null) as { projects: { id: string; values: { enabled: boolean } }[] };
  expect(result.projects.find(p => p.id === "proj_new")?.values.enabled).toBe(false);
  await h.harness.behavior.callRpc("settings.write", { projectId: "proj_new", values: { enabled: true, method: "instruction", instruction: "Check task." } });
  await h.reload();
  expect((await h.check({ project: { id: "proj_new" } })).action).toBe("reject");
  await expect(h.harness.behavior.callRpc("settings.write", { projectId: "proj_missing", values: { enabled: true } })).rejects.toThrow();
});

it("starts every project disabled without reading project-specific host settings", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: { projects: { list: async () => [{ id: PROJECT, name: "Sample" }, { id: "proj_other", name: "Other" }] } } });
  cleanups.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  const result = await harness.behavior.callRpc("settings.read", null) as { projects: { values: { enabled: boolean; method: string } }[] };
  expect(result.projects.map(p => p.values.enabled)).toEqual([false, false]);
  expect(result.projects.map(p => p.values.method)).toEqual(["instruction", "instruction"]);
});

it("reads and writes individual project settings over RPC and CLI with identical validation", async () => {
  const h = await setup();
  const rpc = (method: string, input: unknown) => h.harness.behavior.callRpc(method, input);
  expect(await rpc("config.get", { projectId: PROJECT, key: "enabled" })).toEqual({ enabled: true });
  expect(await rpc("config.set", { projectId: PROJECT, key: "ttlMinutes", value: 15 })).toEqual({ ttlMinutes: 15 });
  await expect(rpc("config.set", { projectId: PROJECT, key: "ttlMinutes", value: "15" })).rejects.toThrow();
  await expect(rpc("config.set", { projectId: PROJECT, key: "ttlMinutes", value: 0 })).rejects.toThrow();
  const repeated = await h.harness.behavior.runCli(["config", "set", "enabled", "false", "--project", PROJECT, "--project", "proj_other"]);
  expect(repeated).toMatchObject({ exitCode: 1, stderr: "Pass --project only once" });
  const saved = await h.harness.behavior.runCli(["config", "set", "script", "tools/spawn.py", "--project", PROJECT]);
  expect(saved.exitCode).toBe(0);
  expect(JSON.parse(saved.stdout!)).toEqual({ script: "tools/spawn.py" });
  const read = await h.harness.behavior.runCli(["config", "get", "ttlMinutes", "--project", PROJECT]);
  expect(read.exitCode).toBe(0);
  expect(JSON.parse(read.stdout!)).toEqual({ ttlMinutes: 15 });
  expect(await rpc("config.get", { projectId: PROJECT })).toMatchObject({ enabled: true, script: "tools/spawn.py", ttlMinutes: 15 });
  expect(await rpc("config.get", { projectId: "proj_other", key: "ttlMinutes" })).toEqual({ ttlMinutes: 10 });
});

it("keeps the legacy project catalog manager readable for rollback checks but refuses writes", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: {
    projects: { list: async () => [{ id: PROJECT }, { id: "proj_other" }] },
  } });
  cleanups.push(() => harness.lifecycle.dispose());
  await bb.storage.kv.set("project-settings-v1", { [`catalogManagerThreadId_${PROJECT}`]: "thr_legacy" });
  harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.169.0" }] }));
  harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => method === "listProjects"
    ? { projects: [{ id: "tracker_example", linkedBbProjectId: PROJECT }] }
    : { projectId: "tracker_example", values: { manager: "thr_current" } });
  harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "thr_current", projectId: PROJECT }));
  await plugin(bb);
  const selector = { projectId: PROJECT, key: "catalogManagerThreadId" };
  const get = () => harness.behavior.callRpc("config.get", selector);

  expect(await harness.behavior.callRpc("config.get", { ...selector, projectId: "proj_other" })).toStrictEqual({});
  expect(await get()).toStrictEqual({ catalogManagerThreadId: "thr_legacy" });
  await expect(harness.behavior.callRpc("config.set", { ...selector, value: "thr_example" })).rejects.toThrow();
  await expect(harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: { catalogManagerThreadId: "" } })).rejects.toThrow();
  expect(await get()).toStrictEqual({ catalogManagerThreadId: "thr_legacy" });
  await expect(harness.behavior.callAgentTool("spawn_gate_profile_write",
    { projectId: PROJECT, key: "sample", value: null, expectedRevision: "a".repeat(64) },
    { projectId: PROJECT, threadId: "thr_legacy" })).rejects.toThrow(/Only the current Work Board manager/);
});

it("validates the builder remote and keeps it scoped to the selected project", async () => {
  const h = await setup();
  const get = (projectId: string) => h.harness.behavior.callRpc("config.get", { projectId, key: "remote" });
  const set = (value: string) => h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "remote", value });
  expect(await get(PROJECT)).toEqual({ remote: "" });
  const remote = "git@git.example.test:owner/builders.git";
  const saved = await h.harness.behavior.runCli(["config", "set", "remote", remote, "--project", PROJECT]);
  expect(saved).toMatchObject({ exitCode: 0, stdout: JSON.stringify({ remote }) });
  for (const value of ["/tmp/repo", "file:///tmp/repo", "ext::helper", "--upload-pack=helper", "https://example.test", "https://user:secret@example.test/repo"]) {
    await expect(set(value)).rejects.toThrow();
  }
  await expect(h.harness.behavior.callRpc("settings.write", {
    projectId: PROJECT, values: { remote: "../repo" },
  })).rejects.toThrow();
  await h.reload();
  expect(await get(PROJECT)).toEqual({ remote });
  expect(await get("proj_other")).toEqual({ remote: "" });
  expect(await set("https://git.example.test/owner/builders.git")).toEqual({ remote: "https://git.example.test/owner/builders.git" });
  expect(await set("ssh://git@git.example.test:2222/owner/builders.git")).toEqual({ remote: "ssh://git@git.example.test:2222/owner/builders.git" });
  expect(await set("")).toEqual({ remote: "" });
});

it("validates and saves the builder branch per project", async () => {
  const h = await setup();
  const rpc = (method: string, input: unknown) => h.harness.behavior.callRpc(method, input);
  const key = "branch";
  expect(await rpc("config.get", { projectId: PROJECT, key })).toEqual({ branch: "" });
  const value = "tools/builders";
  const saved = await h.harness.behavior.runCli(["config", "set", key, value, "--project", PROJECT]);
  expect(saved).toMatchObject({ exitCode: 0, stdout: JSON.stringify({ branch: value }) });
  for (const invalid of ["HEAD", "refs/heads/main", "--upload-pack=other", "main:other", "tools/../main", "tools/*", "tools/a.lock", "tools//main", "@{-1}", "white space"]) {
    await expect(rpc("config.set", { projectId: PROJECT, key, value: invalid })).rejects.toThrow();
  }
  await h.reload();
  expect(await rpc("config.get", { projectId: PROJECT, key })).toEqual({ branch: value });
  expect(await rpc("config.get", { projectId: "proj_other", key })).toEqual({ branch: "" });
  expect(await rpc("config.set", { projectId: PROJECT, key, value: "" })).toEqual({ branch: "" });
});

it("stores and clears the default execution machine for one project", async () => {
  const h = await setup();
  const rpc = (method: string, input: unknown) => h.harness.behavior.callRpc(method, input);
  const key = "machine";
  expect(await rpc("config.get", { projectId: PROJECT, key })).toEqual({ machine: "" });
  expect(await rpc("config.set", { projectId: PROJECT, key, value: " Build Mac " })).toEqual({ machine: "Build Mac" });
  await h.reload();
  expect(await rpc("config.get", { projectId: PROJECT, key })).toEqual({ machine: "Build Mac" });
  expect(await rpc("config.get", { projectId: "proj_other", key })).toEqual({ machine: "" });
  expect(await rpc("config.set", { projectId: PROJECT, key, value: "" })).toEqual({ machine: "" });
});

it("retains aggregated admission refusals across reloads and filters by UTC date and project", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2025-01-01T23:59:00Z"));
  const h = await setup();
  expect((await h.check()).action).toBe("reject");
  expect((await h.check()).action).toBe("reject");
  vi.setSystemTime(new Date("2025-01-02T00:01:00Z"));
  expect((await h.check({ input: { text: "Review.\nagent-admission v1 token=invalid" } })).action).toBe("reject");
  expect((await h.check({ project: { id: "proj_other" } })).action).toBe("proceed");
  expect(h.harness.inspection.experimental_rpcInvalidations).toEqual(
    Array.from({ length: 3 }, () => [`report:${PROJECT}`, "report"]),
  );
  await h.reload();
  const report = (input: unknown) => h.harness.behavior.callRpc("report", input);
  const first = await report({ from: "2025-01-01", to: "2025-01-01", projectId: PROJECT, events: true });
  expect(first).toMatchObject({
    coverageStartedAt: "2025-01-01T23:59:00.000Z",
    projects: [{ projectId: PROJECT, blockedStarts: 2, refusals: [{ operation: "dispatch", reason: "missing_admission", count: 2 }] }],
    events: Array.from({ length: 2 }, () => ({
      timestamp: "2025-01-01T23:59:00.000Z", projectId: PROJECT, operation: "dispatch", reason: "missing_admission",
      parentThreadId: "thr_parent", card: null, sourceCommit: null, stderr: null,
    })),
  });
  expect(await report({ from: "2025-01-02", to: "2025-01-02" })).toMatchObject({
    projects: [
      { projectId: PROJECT, blockedStarts: 1, refusals: [{ operation: "dispatch", reason: "invalid_admission", count: 1 }] },
      { projectId: "proj_other", blockedStarts: 0, refusals: [] },
    ],
  });
  await expect(report({ from: "2025-01-02", to: "2025-01-01" })).rejects.toThrow();
});

it("checks model tiers against the provider catalog on write and enforces them before an admission is used", async () => {
  const h = await setup();
  const rpc = (method: string, input: unknown) => h.harness.behavior.callRpc(method, input);
  const set = (tier: string, value: string) => rpc("config.set", { projectId: PROJECT, key: `modelTiers.${tier}`, value });
  const catalogs: Record<string, unknown> = {
    codex: { modelLoadError: null, models: [{ id: "sol-current" }, { id: "sol-old" }] },
    "claude-code": { modelLoadError: null, models: [{ id: "opus-current" }, { id: "sol-current" }] },
    antigravity: { modelLoadError: { code: "auth_required", detail: null, providerId: "antigravity" }, models: [{ id: "gemini-example" }] },
  };
  h.harness.sdk.stub("providers.models", async ({ providerId }: { providerId: string }) => {
    if (providerId === "broken") throw new Error("host offline");
    return catalogs[providerId] ?? { modelLoadError: null, models: [] };
  });
  expect(await rpc("config.get", { projectId: PROJECT, key: "modelTiers" })).toEqual({ modelTiers: {} });
  expect(await set("sol", "codex/sol-current")).toEqual({ modelTiers: { sol: "codex/sol-current" } });
  const cli = await h.harness.behavior.runCli(["config", "set", "modelTiers.opus", "claude-code/opus-current", "--project", PROJECT]);
  expect(JSON.parse(cli.stdout)).toEqual({ modelTiers: { sol: "codex/sol-current", opus: "claude-code/opus-current" } });
  await expect(set("luna", "codex/gpt-missing")).rejects.toThrow("gpt-missing is not in codex's model list. Run bb provider models codex and use a listed ID.");
  await expect(set("argon", "antigravity/gemini-example")).rejects.toThrow("Cannot verify antigravity's model list on the bb server (auth_required).");
  await expect(set("luna", "unlisted/model")).rejects.toThrow("(empty list)");
  await expect(set("luna", "broken/model")).rejects.toThrow("(host offline)");
  await expect(set("Sol", "codex/sol-current")).rejects.toThrow();
  await expect(set("luna", "no-provider")).rejects.toThrow();
  expect(await set("luna", "")).toEqual({ modelTiers: { sol: "codex/sol-current", opus: "claude-code/opus-current" } });
  expect(await set("opus", "")).toEqual({ modelTiers: { sol: "codex/sol-current" } });
  await set("opus", "claude-code/opus-current");
  const read = await rpc("settings.read", null) as { projects: { id: string; values: { modelTiers: Record<string, string> } }[] };
  expect(read.projects.map(project => project.values.modelTiers)).toEqual([{ sol: "codex/sol-current", opus: "claude-code/opus-current" }, {}]);
  const instructions = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_parent" });
  expect(instructions).toContain("Name a model tier (opus, sol), never a model ID");
  expect(instructions).not.toContain("-current");

  const { prompt } = await h.mint();
  const start = (providerId: string, model: string | null, overrides: Parameters<typeof h.check>[0] = {}) =>
    h.check({ input: { text: prompt }, requestedExecution: { providerId, model, reasoningLevel: null, serviceTier: null, permissionMode: null }, ...overrides });
  expect(await start("codex", "sol-old")).toEqual({ action: "reject", message: "Spawn Gate: sol-old is not the current sol model. Name the tier sol instead of a model ID; it starts sol-current." });
  for (const [providerId, model, text] of [
    ["claude-code", "sol-current", "sol-current is not a current claude-code model."],
    ["local-models", "host-example/model", "local-models has no model tier in this project"],
    ["codex", null, "Name a model tier for the child: opus, sol."],
    ["", "sol-current", "Name a model tier for the child"],
  ] as const) {
    expect(await start(providerId, model)).toMatchObject({ action: "reject", message: expect.stringContaining(text) });
  }
  expect((await start("codex", "sol-old", { thread: { id: "thr_human", projectId: PROJECT }, initiator: "user", senderThreadId: null, parentThreadId: null, origin: null })).action).toBe("proceed");
  expect((await start("codex", "sol-current")).action).toBe("proceed");
  expect((await start("codex", "sol-current", { thread: { id: "thr_second", projectId: PROJECT } })).action).toBe("reject");
  const report = await rpc("report", {}) as { projects: { refusals: { operation: string; reason: string; count: number }[] }[] };
  expect(report.projects[0].refusals).toEqual(expect.arrayContaining([
    { operation: "dispatch", reason: "model_not_current", count: 3 },
    { operation: "dispatch", reason: "tier_required", count: 2 },
  ]));
});

it("configures card mode one field at a time and tells agents how to start a card", async () => {
  const h = await setup();
  const rpc = (method: string, input: unknown) => h.harness.behavior.callRpc(method, input);
  expect(await rpc("config.set", { projectId: PROJECT, key: "method", value: "card" })).toEqual({ method: "card" });
  expect(await rpc("config.set", { projectId: PROJECT, key: "templateFile", value: ".bb/brief.md" })).toEqual({ templateFile: ".bb/brief.md" });
  await expect(rpc("config.set", { projectId: PROJECT, key: "templateFile", value: "../brief.md" })).rejects.toThrow();
  const saved = await h.harness.behavior.runCli(["config", "get", "method", "--project", PROJECT]);
  expect(JSON.parse(saved.stdout)).toEqual({ method: "card" });
  const instructions = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_parent" });
  expect(instructions).toContain("-- --card <KEY> --role <role> --tier <tier> --effort <level>");
  expect(await h.harness.behavior.runCli(["instructions", "--project", PROJECT])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Script or Card mode") });
  const read = await rpc("settings.read", null) as { projects: { values: { method: string; templateFile: string } }[] };
  expect(read.projects[0].values).toMatchObject({ method: "card", templateFile: ".bb/brief.md" });
});

it("sets the experiment role on one project and preserves it across unrelated writes", async () => {
  const { harness } = await setup(false);
  const key = "planPartExperimentRole";
  const get = (projectId = PROJECT) => harness.behavior.callRpc("config.get", { projectId, key });
  expect(await get()).toEqual({ [key]: "" });
  const result = await harness.behavior.runCli(["config", "set", key, "executor", "--project", PROJECT]);
  expect(JSON.parse(result.stdout)).toEqual({ [key]: "executor" });
  await expect(harness.behavior.callRpc("config.set", { projectId: PROJECT, key, value: "invalid role" })).rejects.toThrow();
  await harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: { ttlMinutes: 20 } });
  expect(await get()).toEqual({ [key]: "executor" });
  expect(await get("proj_other")).toEqual({ [key]: "" });
  expect(await harness.behavior.callRpc("config.set", { projectId: PROJECT, key, value: "" })).toEqual({ [key]: "" });
});

it("consumes tokens from the existing schema and transfers new arm data atomically", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", sdk: {
    threads: { events: { list: async () => [] } },
  } });
  cleanups.push(() => harness.lifecycle.dispose());
  await bb.storage.kv.set("project-settings-v1", { enabled_proj_sample: true, method_proj_sample: "card" });
  const db = bb.storage.database();
  db.exec("CREATE TABLE admissions (thread TEXT PRIMARY KEY); INSERT INTO admissions VALUES ('thr_existing')");
  db.exec("CREATE TABLE tokens (digest TEXT PRIMARY KEY, project TEXT NOT NULL, parent TEXT NOT NULL, brief TEXT NOT NULL, expires INTEGER NOT NULL)");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const save = (token: string) => db.prepare("INSERT INTO tokens VALUES (?, ?, ?, ?, ?)")
    .run(hash(token), PROJECT, "thr_parent", hash(brief), Date.now() + TTL);
  const legacyToken = "a".repeat(64), armedToken = "b".repeat(64);
  save(legacyToken);
  await plugin(bb);
  save(armedToken);
  db.prepare("INSERT INTO gate_token_arms VALUES (?, ?)").run(hash(armedToken), "B");
  const dispatch = (id: string, token: string, suffix = "") =>
    harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      project: { id: PROJECT }, thread: { id, projectId: PROJECT }, initiator: "agent",
      senderThreadId: "thr_parent", parentThreadId: "thr_parent",
      input: { text: brief.replace("\n", "\nagent-admission v1 token=" + token + "\n") + suffix },
    }));
  expect((await dispatch("thr_existing", "")).action).toBe("proceed");
  expect((await dispatch("thr_legacy", legacyToken)).action).toBe("proceed");
  expect((await dispatch("thr_wrong", armedToken, " edited")).action).toBe("reject");
  expect((await dispatch("thr_new", armedToken)).action).toBe("proceed");
  expect((await dispatch("thr_replay", armedToken)).action).toBe("reject");
  expect(db.prepare("SELECT thread, arm FROM gate_admission_arms").all()).toEqual([{ thread: "thr_new", arm: "B" }]);
  expect(db.prepare("SELECT * FROM gate_token_arms").all()).toEqual([]);
});

it("queues one owner notice for an effective host catalog manager change", async () => {
  vi.useFakeTimers();
  const { harness } = await setup(false);
  const notices = vi.fn(async () => ({ id: "ans_example", created: true }));
  harness.sdk.stub("plugins.callRpc", notices);

  await harness.behavior.setSettings({ catalogManagerThreadId: "thr_hostmanager" });
  await harness.behavior.setSettings({ catalogManagerThreadId: "thr_hostmanager" });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notices).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    pluginId: "agent-hub", method: "notice",
    input: expect.objectContaining({
      title: "Spawn Gate catalog manager changed",
      markdown: "Scope: host\nActor: settings (identity unverified)\n\nBefore\n\nAbsent\n\nAfter\n\nthr_hostmanager",
    }),
  }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notices).toHaveBeenCalledTimes(1);
});

it("blocks bare and old admissions for a verified card policy and persists its clone across restart", async () => {
  const h = await setup();
  const old = await h.mint();
  const clonePath = await mkdtemp(join(tmpdir(), "spawn-card-policy-"));
  cleanups.push(() => rm(clonePath, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: clonePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  const writePolicy = async (required: boolean) => {
    await writeFile(join(clonePath, "brief.md"), `---\n${JSON.stringify({
      version: 1, title: "{card}", requireCardParentRole: required,
    })}\n---\n{task}\n`);
    git("add", "brief.md");
    git("commit", "-m", "Set card policy");
    return git("rev-parse", "HEAD");
  };
  let head = await writePolicy(true);
  let state = "wrong_branch";
  let busy = false;
  const setSource = () => {
    h.harness.sdk.stub("plugins.callRpc", async ({ method, input, outputSchema }: {
      method: string; input: { attemptId: string }; outputSchema: { parse(value: unknown): unknown };
    }) => {
      if (method === "config.get") return outputSchema.parse({
        projectId: "tracker_example", values: { sessionRoles: [{ key: "reader", label: "Reader" }] },
      });
      if (method === "activeCards.inspect.v1") return outputSchema.parse({
        taskId: "task_example", bbProjectId: PROJECT, workBoardProjectId: "tracker_example",
        status: "ok", admission: "off", limit: null, occupied: 0, revision: 0, verified: true,
      });
      if (method === "activeCards.reserve.v1") return outputSchema.parse({
        taskId: "task_example", bbProjectId: PROJECT, workBoardProjectId: "tracker_example", attemptId: input.attemptId,
        status: "off", revision: 0,
      });
      if (method === "taskThreadsAttach") return outputSchema.parse({ threadId: "thr_child" });
      if (method !== "source.get" || busy) throw new Error("source unavailable");
      return outputSchema.parse({ projectId: PROJECT, configured: true, enabled: true, clonePath, branch: "main",
        head, originHead: head, state, reason: null, fetchedAt: null });
    });
    h.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "project-instructions" }] }));
  };
  setSource();
  await h.setSettings({ method_proj_sample: "card", templateFile_proj_sample: "brief.md" });
  await expect(h.mint()).rejects.toMatchObject({
    code: "conflict", message: expect.stringContaining(`wrong_branch) in process clone ${clonePath}`),
  });
  state = "fresh";
  await expect(h.mint()).rejects.toThrow("card_admission_required");
  expect(await h.check({ input: { text: old.prompt } })).toEqual({
    action: "reject",
    message: "Spawn Gate (card_admission_required): This session needs a verified card admission. Ask the card's lead to start it.",
  });
  await h.setSettings({ templateFile_proj_sample: "" });
  await expect(h.mint()).rejects.toMatchObject({
    code: "conflict", message: expect.stringContaining("template_not_configured"),
  });
  await h.setSettings({ templateFile_proj_sample: "brief.md" });
  await h.reload();
  h.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "project-instructions" }] }));
  // The hook never reads the source: the saved Card verification still blocks a token without a proof.
  expect(await h.check({ input: { text: old.prompt } })).toMatchObject({
    action: "reject", message: expect.stringContaining("card_admission_required"),
  });
  setSource();
  const fakeCli = join(clonePath, "bb-fixture");
  const card = { task: { id: "task_example", key: "EXA-1", status: "in_progress", archivedAt: null },
    project: { id: "tracker_example", linkedBbProjectId: PROJECT, statuses: [{ id: "in_progress" }] },
    dependencies: { blockedBy: [] } };
  await writeFile(fakeCli, `#!/bin/sh\nprintf '%s' '${JSON.stringify(card)}'\n`, { mode: 0o755 });
  vi.stubEnv("BB_CLI", fakeCli);
  h.harness.sdk.stub("providers.models", async () => ({ models: [{ id: "example-model" }] }));
  await h.setSettings({ modelTiers_proj_sample: { standard: "codex/example-model" } });
  h.harness.sdk.stub("projects.get", async () => ({ id: PROJECT, sources: [] }));
  h.harness.sdk.stub("providers.list", async () => []);
  const spawn = vi.fn(async (_input: { prompt: string }) => makeThreadResponse({ id: "thr_child", projectId: PROJECT }));
  h.harness.sdk.stub("threads.spawn", spawn);
  const input = { projectId: PROJECT, parentThreadId: "thr_parent", args: [
    "--card", "EXA-1", "--role", "reader", "--tier", "standard", "--effort", "medium", "--task", "Read the change",
  ] };
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: "thr_parent", projectId: PROJECT, parentThreadId: null, environmentId: "env_example",
  }));
  h.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  state = "wrong_branch";
  expect(await h.harness.behavior.callRpc("start.v2", input)).toMatchObject({
    outcome: "refused", reasonCode: "card_policy_unverified", message: expect.stringContaining(clonePath),
  });
  state = "fresh";
  expect(await h.harness.behavior.callRpc("start.v2", { ...input, dryRun: true })).toMatchObject({
    outcome: "success", result: { dryRun: true },
  });
  expect(spawn).not.toHaveBeenCalled();
  const scheduled = { ...input, workBoardLaunchId: "9d1d5837-9e6d-4335-be89-75771ad796bf" };
  const workBoard = { experimental_caller: { kind: "plugin", pluginId: "work-board" } } as const;
  expect(await h.harness.behavior.callRpc("start.v2", scheduled, workBoard)).toMatchObject({
    outcome: "success", result: { threadId: "thr_child" },
  });
  const prompt = spawn.mock.calls[0]![0].prompt;
  const requestedExecution = { providerId: "codex", model: "example-model" };
  const db = () => h.database();
  const proofCount = () => db().prepare("SELECT COUNT(*) AS count FROM card_admission_proofs_v1").get();
  expect(proofCount()).toEqual({ count: 1 });
  await h.reload();
  setSource();
  const alteredProof = [
    ["role", "executor", "reader"], ["parent", "thr_unrelated", "thr_parent"], ["card", "EXA-2", "EXA-1"],
    ["attempt", "another-attempt", db().prepare("SELECT attempt FROM card_admission_proofs_v1").pluck().get()],
    ["brief", "different-digest", db().prepare("SELECT brief FROM card_admission_proofs_v1").pluck().get()],
  ] as const;
  for (const [field, changed, original] of alteredProof) {
    const update = db().prepare(`UPDATE card_admission_proofs_v1 SET ${field}=?`);
    update.run(changed);
    expect(await h.check({ requestedExecution, input: { text: prompt } })).toMatchObject({
      action: "reject", message: expect.stringContaining("card_admission_required"),
    });
    expect(proofCount()).toEqual({ count: 1 });
    update.run(original);
  }
  expect(db().prepare(`SELECT a.phase,a.child_id,p.project,p.card,p.role,p.parent,
    (p.digest = a.token_digest) AS same_token, (p.brief = t.brief) AS same_brief
    FROM card_admission_proofs_v1 p JOIN active_card_launches_v1 a ON a.local_id=p.local_id
    JOIN tokens t ON t.digest=p.digest`).get()).toMatchObject({
    phase: "attached", child_id: "thr_child", project: PROJECT, card: "EXA-1", role: "reader", parent: "thr_parent",
    same_token: 1, same_brief: 1,
  });
  expect(await h.check({ requestedExecution, input: { text: prompt } })).toEqual({ action: "proceed" });
  expect(proofCount()).toEqual({ count: 0 });
  expect(await h.harness.behavior.callRpc("start.v2", scheduled, workBoard)).toMatchObject({
    outcome: "success", result: { threadId: "thr_child" },
  });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(await h.check({ thread: { id: "thr_other", projectId: PROJECT }, requestedExecution, input: { text: prompt } })).toMatchObject({
    action: "reject", message: expect.stringContaining("card_admission_required"),
  });
  h.harness.sdk.stub("projects.get", async () => ({ id: PROJECT, sources: [] }));
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({
    id: "thr_parent", projectId: PROJECT, parentThreadId: null, environmentId: "env_example",
  }));
  h.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  h.harness.sdk.stub("providers.list", async () => []);
  h.harness.sdk.stub("threads.spawn", spawn);
  expect(await h.harness.behavior.callRpc("start.v2", input)).toMatchObject({ outcome: "success" });
  expect(proofCount()).toEqual({ count: 1 });
  db().prepare("UPDATE tokens SET expires=0 WHERE digest IN (SELECT digest FROM card_admission_proofs_v1)").run();
  head = await writePolicy(false);
  setSource();
  await expect(h.mint()).resolves.toMatchObject({ token: expect.any(String) });
  expect(proofCount()).toEqual({ count: 0 });
  busy = true;
  expect(await h.check({ thread: { id: "thr_legacy", projectId: PROJECT }, requestedExecution, input: { text: old.prompt } })).toEqual({ action: "proceed" });
});

it("retains daily A/B totals and admission evidence across scheduled cleanup and reload", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-07T08:00:00.000Z") });
  const h = await setup();
  const db = h.database();
  const addEvent = db.prepare(`INSERT INTO gate_experiment_events (timestamp, projectId, arm, card, planPartRequested, reason, childThreadId)
    VALUES (?, ?, 'A', 'TEST-1', 1, 'success', 'thr_child')`);
  // Simulate the existing schema before the projection was introduced.
  db.exec("DROP TRIGGER gate_experiment_daily_insert; DROP TABLE gate_experiment_daily; DELETE FROM gate_metrics_migrations;");
  addEvent.run("2026-11-07T07:59:59.999Z", PROJECT);
  addEvent.run("2026-11-07T08:00:00.000Z", PROJECT);
  addEvent.run("2026-11-07T08:00:00.001Z", PROJECT);
  addEvent.run("2026-11-07T08:00:00.000Z", "proj_other");
  const addDaily = db.prepare("INSERT INTO gate_daily_metrics VALUES (?, ?, 'start', 'success', 1)");
  const now = Date.now(), day = 86_400_000;
  addDaily.run(new Date(now - 180 * day).toISOString().slice(0, 10), PROJECT);
  addDaily.run(new Date(now - 179 * day).toISOString().slice(0, 10), PROJECT);
  addEvent.run(new Date(now - 180 * day).toISOString(), PROJECT);
  db.exec(`INSERT INTO admissions VALUES ('thr_child');
    INSERT INTO gate_admission_arms VALUES ('thr_child', 'A');
    INSERT INTO tokens VALUES ('expired', '${PROJECT}', 'thr_parent', 'brief', ${now}),
      ('live', '${PROJECT}', 'thr_parent', 'brief', ${now + 1});
    INSERT INTO gate_token_arms VALUES ('expired', 'A'), ('live', 'B');
    INSERT INTO card_admission_proofs_v1 VALUES
      ('expired', '${PROJECT}', 'TEST-1', 'executor', 'thr_parent', 'brief', 'a', 'a'),
      ('live', '${PROJECT}', 'TEST-1', 'executor', 'thr_parent', 'brief', 'b', 'b');`);
  await h.reload();
  await vi.advanceTimersByTimeAsync(1);
  const read = (events: boolean) => h.harness.behavior.callRpc("report", {
    projectId: PROJECT, from: "2026-06-01", to: "2026-12-07", events,
  });
  const projection = {
    projects: [{ starts: 1, experimentArms: [{ arm: "A", planPartRequested: true, starts: 3, refusals: 0 }] }],
  };
  expect(await read(false)).toMatchObject(projection);
  const report = await read(true);
  expect(report).toMatchObject({
    ...projection,
    experimentEvents: [{ timestamp: "2026-11-07T08:00:00.001Z" }, { timestamp: "2026-11-07T08:00:00.000Z" }],
  });
  const saved = h.database();
  expect(saved.prepare("SELECT thread, arm FROM admissions JOIN gate_admission_arms USING(thread)").all())
    .toEqual([{ thread: "thr_child", arm: "A" }]);
  for (const table of ["tokens", "gate_token_arms", "card_admission_proofs_v1"]) {
    expect(saved.prepare(`SELECT digest FROM ${table}`).all()).toEqual([{ digest: "live" }]);
  }
  expect(saved.prepare("SELECT raw_cutoff, daily_cutoff, admissions_kept FROM gate_retention_status").get())
    .toEqual({ raw_cutoff: "2026-11-07T08:00:00.000Z", daily_cutoff: "2026-06-11", admissions_kept: 1 });
  await h.reload();
  await vi.advanceTimersByTimeAsync(1);
  expect(await read(true)).toMatchObject({
    ...projection,
    experimentEvents: [{ timestamp: "2026-11-07T08:00:00.001Z" }],
  });
});

it("resumes a batched retention pass after a failure without replacing its last success", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-07T08:00:00.000Z") });
  const h = await setup();
  await vi.advanceTimersByTimeAsync(1);
  const db = h.database();
  const status = () => db.prepare("SELECT last_success_at, deleted FROM gate_retention_status").get();
  const previous = status();
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 501)
    INSERT INTO gate_refusal_events(timestamp, projectId, operation, reason)
    SELECT '2026-10-01T00:00:00.000Z', '${PROJECT}', 'start', 'invalid_template' FROM n;
    CREATE TRIGGER reject_cleanup BEFORE DELETE ON gate_refusal_events
    WHEN OLD.rowid = 501 BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
  // Fire the next scheduled pass without admitting or minting a token.
  await vi.advanceTimersByTimeAsync(86_400_000);
  expect(db.prepare("SELECT count(*) AS count FROM gate_refusal_events").get()).toEqual({ count: 1 });
  expect(status()).toEqual(previous);
  db.exec("DROP TRIGGER reject_cleanup");
  await vi.advanceTimersByTimeAsync(86_400_000);
  expect(db.prepare("SELECT count(*) AS count FROM gate_refusal_events").get()).toEqual({ count: 0 });
  expect(status()).toMatchObject({ deleted: expect.stringContaining('"gate_refusal_events":1') });
});

it("writes the staffed success a swallowed write missed, once, at the time the ledger saw the child", async () => {
  const h = await setup();
  const db = h.database();
  const seen = "2026-12-01T10:00:00.000Z";
  // A child the ledger bound before its event was written: one with a first-seen time, one from before the column existed.
  const launch = db.prepare(`INSERT INTO active_card_launches_v1
    (local_id, attempt_id, task_id, bb_project_id, parent_thread_id, role, request_digest, card_key, source_branch, source_commit, phase, child_id, child_at)
    VALUES (?, ?, 'task_one', ?, 'thr_parent', 'executor', 'digest', 'EXA-1', 'main', ?, 'attached', ?, ?)`);
  const marker = db.prepare("INSERT INTO gate_staffed_experiment_v1 VALUES (?, ?, ?, 'EXA-1', 1, ?, NULL)");
  launch.run("staffing:seen", "seen", PROJECT, "a".repeat(40), "thr_seen", seen);
  launch.run("staffing-v2:old", "old", PROJECT, "a".repeat(40), "thr_old", null);
  marker.run("staffing:seen", PROJECT, "B", 7);
  marker.run("staffing-v2:old", PROJECT, "A", null);
  marker.run("staffing:held", PROJECT, "A", null);
  const read = () => h.harness.behavior.callRpc("report", { projectId: PROJECT, from: "2026-01-01", to: "2099-01-01", events: true }) as Promise<{
    experimentEvents?: { timestamp: string; childThreadId: string | null; arm: string; inlineBriefBytes?: number }[];
    projects: { experimentArms?: unknown[] }[];
  }>;
  await h.reload();
  const report = await read();
  const events = report.experimentEvents!;
  expect(events.map(event => [event.childThreadId, event.arm])).toEqual([["thr_old", "A"], ["thr_seen", "B"]]);
  expect(events.find(event => event.childThreadId === "thr_seen")).toMatchObject({ timestamp: seen, inlineBriefBytes: 7, launchKind: "staffed" });
  expect(events.find(event => event.childThreadId === "thr_old")!.timestamp).not.toBe(seen);
  // An attempt with no child is untouched, and a second pass adds nothing.
  await h.reload();
  expect((await read()).experimentEvents).toHaveLength(2);
  expect(h.database().prepare("SELECT attempt_key FROM gate_staffed_experiment_v1 WHERE recordedAt IS NULL").all()).toEqual([{ attempt_key: "staffing:held" }]);
});
