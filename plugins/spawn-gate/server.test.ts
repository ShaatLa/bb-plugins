import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { ownSettings, ownSource } from "./test-source";

vi.mock("./rules-core", async original => (await import("./test-source")).rulesCoreWithAnswer(original));
import { INSTRUCTIONS_CAP } from "./rules-core";
import { workBoardBuilderPath } from "./work-board";
import { fakeBoard } from "./work-board-fake-bb";
const PROJECT = "proj_sample";
const TTL = 600_000;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); ownSource.answer = undefined; for (const cleanup of cleanups.splice(0)) await cleanup(); });
const brief = "Review the task.\nReply only OK.";
async function setup(enabled = true, existing = false) {
  let { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: { projects: { list: async () => [{ id: PROJECT, name: "Sample" }, { id: "proj_other", name: "Other" }] }, threads: {
    get: async () => makeThreadResponse({ projectId: PROJECT }),
    events: { list: async ({ types }: { types?: readonly string[] }) => existing ? [{ type: types![0]!, seq: types![0] === "thread/identity" ? 1 : 2 }] : [] },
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
it("registers none of the removed staffing, profile or strength surfaces", async () => {
  const h = await setup(false);
  const peer = { experimental_caller: { kind: "plugin", pluginId: "work-board" } } as const;
  const registered = h.harness.registrations;
  // The registered inventory is exactly the ordinary surface.
  expect(registered.experimental_publishedRpcMethods.map(entry => entry.method)).toEqual([
    "settings.read", "settings.write", "config.get", "config.set", "tiers.start.v1", "roles.list.v1", "roles.start.v1", "start", "activeCards.capabilities.v1", "activeCards.reconcile.v1",
    "activeCards.operatorClose.v1", "activeCards.operatorCloseGrant.v1", "start.v2", "report", "preview.options", "preview", "source.get", "source.detail", "mint",
  ]);
  expect(registered.agentTools).toEqual([]);
  expect(registered.cli!.commands.map(command => command.name)).toEqual(["start", "activity", "sessions", "report", "instructions", "check", "source", "config"]);
  expect(Object.keys(registered.settingsDescriptors)).toEqual([]);
  // Each removed method answers the host's exact unknown-method error, whatever its payload.
  for (const method of ["staffing.capabilities.v2", "staffing.catalog.v2", "staffing.start.v1", "staffing.start.v2",
    "staffing.emergency.start.v1", "staffing.emergency.start.v2", "staffing.outcome.v1", "staffing.outcome.v2",
    "profiles.list.v1", "profiles.settings.read", "profiles.settings.write", "strength.settings.read", "strength.settings.write"]) {
    await expect(h.harness.behavior.callRpc(method, { attemptId: "attempt_example" }, peer), method)
      .rejects.toMatchObject({ code: "unknown_method", message: `plugin "spawn-gate" has no rpc method "${method}"` });
  }
  expect((await h.harness.behavior.runCli(["profiles", "list", "--project", PROJECT])).exitCode).toBe(1);
  expect(await h.harness.behavior.callRpc("activeCards.capabilities.v1", {}, peer)).toEqual({ protocol: 1, cardStarts: "required" });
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
it("grants the skill and no agent tools", async () => {
  const h = await setup(false);
  const config = await h.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ project: { id: PROJECT }, thread: { id: "thr_manager" } }));
  expect(config).toMatchObject({ skills: ["spawn-gate"], tools: [] });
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
  const callSource = vi.fn((_projectId: string, _sync: boolean): unknown => ({ ...source, synced }));
  ownSource.answer = callSource;
  const timeout = vi.spyOn(AbortSignal, "timeout");
  cleanups.push(async () => { timeout.mockRestore(); });
  const read = () => h.harness.behavior.runCli(["instructions"], { projectId: PROJECT });
  await h.setSettings({ method_proj_sample: "instruction", instruction_proj_sample: "Legacy text." });
  await h.harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: ownSettings(clonePath) });
  await expect(h.mint()).rejects.toThrow("Set instructionFile");
  const setFile = (value: string) => h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "instructionFile", value });
  await expect(setFile("../launch.md")).rejects.toThrow("rpc input validation failed");
  await setFile("launch.md");
  timeout.mockClear();
  expect((await read()).stdout).toBe("First guide.\n");
  expect(callSource).toHaveBeenLastCalledWith(PROJECT, false);
  expect(timeout).toHaveBeenCalledWith(12_000);
  source.head = source.originHead = next;
  expect((await read()).stdout).toBe("Current guide.\n");
  synced = { from: head, to: next };
  timeout.mockClear();
  await expect(h.mint()).resolves.toMatchObject({ token: expect.any(String) });
  expect(callSource).toHaveBeenLastCalledWith(PROJECT, true);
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
  callSource.mockImplementationOnce(() => { throw new Error("Source unavailable"); });
  await expect(h.mint()).rejects.toThrow("Spawn Gate launch source did not answer");
  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "sourceEnabled", value: false });
  expect((await read()).stdout).toBe("Legacy text.");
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
  await plugin(bb);
  const selector = { projectId: PROJECT, key: "catalogManagerThreadId" };
  const get = () => harness.behavior.callRpc("config.get", selector);

  expect(await harness.behavior.callRpc("config.get", { ...selector, projectId: "proj_other" })).toStrictEqual({});
  expect(await get()).toStrictEqual({ catalogManagerThreadId: "thr_legacy" });
  await expect(harness.behavior.callRpc("config.set", { ...selector, value: "thr_example" })).rejects.toThrow();
  await expect(harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: { catalogManagerThreadId: "" } })).rejects.toThrow();
  expect(await get()).toStrictEqual({ catalogManagerThreadId: "thr_legacy" });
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

it("consumes tokens from the existing schema", async () => {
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
  const legacyToken = "a".repeat(64), newToken = "b".repeat(64);
  save(legacyToken);
  await plugin(bb);
  save(newToken);
  const dispatch = (id: string, token: string, suffix = "") =>
    harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
      project: { id: PROJECT }, thread: { id, projectId: PROJECT }, initiator: "agent",
      senderThreadId: "thr_parent", parentThreadId: "thr_parent",
      input: { text: brief.replace("\n", "\nagent-admission v1 token=" + token + "\n") + suffix },
    }));
  expect((await dispatch("thr_existing", "")).action).toBe("proceed");
  expect((await dispatch("thr_legacy", legacyToken)).action).toBe("proceed");
  expect((await dispatch("thr_wrong", newToken, " edited")).action).toBe("reject");
  expect((await dispatch("thr_new", newToken)).action).toBe("proceed");
  expect((await dispatch("thr_replay", newToken)).action).toBe("reject");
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
  const peerCalls: { method: string; input: Record<string, unknown> }[] = [];
  const sent = (method: "inspect" | "reserve") => peerCalls.filter(call => call.method === `activeCards.${method}.v1`).map(call => call.input);
  const setSource = () => {
    h.harness.sdk.stub("plugins.callRpc", async ({ method, input, outputSchema }: {
      method: string; input: { attemptId: string }; outputSchema: { parse(value: unknown): unknown };
    }) => {
      peerCalls.push({ method, input });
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
      throw new Error("source unavailable");
    });
    ownSource.answer = () => {
      if (busy) throw new Error("source unavailable");
      return { projectId: PROJECT, configured: true, enabled: true, clonePath, branch: "main",
        head, originHead: head, state, reason: null, fetchedAt: null };
    };
  };
  setSource();
  await h.setSettings({ method_proj_sample: "card", templateFile_proj_sample: "brief.md" });
  await h.harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: ownSettings(clonePath) });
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
  // The registered RPC handlers carry no CLI thread context, so no request above or below has the recipient fields,
  // although the parent is live and in the project. Internal fields are not part of either public schema.
  expect(await h.harness.behavior.callRpc("start", input)).toMatchObject({ threadId: "thr_child" });
  for (const method of ["start", "start.v2"]) {
    for (const extra of [{ allowRecipientDelivery: true }, { callerThreadId: "thr_parent" }]) {
      await expect(h.harness.behavior.callRpc(method, { ...input, ...extra })).rejects.toThrow();
    }
  }
  const inspectInput = { taskId: "task_example", bbProjectId: PROJECT };
  const reserveInput = { attemptId: expect.any(String), ...inspectInput, parentThreadId: "thr_parent", role: "reader" };
  expect(sent("inspect")).toEqual([inspectInput]);
  expect(sent("reserve")).toEqual([
    { ...reserveInput, workBoardLaunchId: scheduled.workBoardLaunchId }, reserveInput, reserveInput,
  ]);
  // The same handlers' CLI path, with the parent as caller, does send them.
  const cli = await h.harness.behavior.runCli(["start", "--project", PROJECT, "--parent-thread", "thr_parent", "--dry-run", "--", ...input.args],
    { threadId: "thr_parent" });
  expect(cli.exitCode, cli.stderr).toBe(0);
  expect(sent("inspect").at(-1)).toEqual({ ...inspectInput, parentThreadId: "thr_parent" });
  busy = true;
  expect(await h.check({ thread: { id: "thr_legacy", projectId: PROJECT }, requestedExecution, input: { text: old.prompt } })).toEqual({ action: "proceed" });
});

it("retains daily totals and admission evidence across scheduled cleanup and reload", async () => {
  vi.useFakeTimers({ now: new Date("2026-12-07T08:00:00.000Z") });
  const h = await setup();
  const db = h.database();
  // Rows the removed plan-part experiment left behind still age out.
  const addEvent = db.prepare(`INSERT INTO gate_experiment_events (timestamp, projectId, arm, card, planPartRequested, reason)
    VALUES (?, '${PROJECT}', 'A', 'TEST-1', 1, 'success')`);
  addEvent.run("2026-11-07T07:59:59.999Z");
  addEvent.run("2026-11-07T08:00:00.000Z");
  const addDaily = db.prepare("INSERT INTO gate_daily_metrics VALUES (?, ?, 'start', 'success', 1)");
  const now = Date.now(), day = 86_400_000;
  addDaily.run(new Date(now - 180 * day).toISOString().slice(0, 10), PROJECT);
  addDaily.run(new Date(now - 179 * day).toISOString().slice(0, 10), PROJECT);
  db.exec(`INSERT INTO admissions VALUES ('thr_child');
    INSERT INTO tokens VALUES ('expired', '${PROJECT}', 'thr_parent', 'brief', ${now}),
      ('live', '${PROJECT}', 'thr_parent', 'brief', ${now + 1});
    INSERT INTO card_admission_proofs_v1 VALUES
      ('expired', '${PROJECT}', 'TEST-1', 'executor', 'thr_parent', 'brief', 'a', 'a'),
      ('live', '${PROJECT}', 'TEST-1', 'executor', 'thr_parent', 'brief', 'b', 'b');`);
  await h.reload();
  await vi.advanceTimersByTimeAsync(1);
  const read = () => h.harness.behavior.callRpc("report", { projectId: PROJECT, from: "2026-06-01", to: "2026-12-07" });
  const projection = { projects: [{ starts: 1 }] };
  expect(await read()).toMatchObject(projection);
  const saved = h.database();
  expect(saved.prepare("SELECT timestamp FROM gate_experiment_events").all()).toEqual([{ timestamp: "2026-11-07T08:00:00.000Z" }]);
  for (const table of ["tokens", "card_admission_proofs_v1"]) {
    expect(saved.prepare(`SELECT digest FROM ${table}`).all()).toEqual([{ digest: "live" }]);
  }
  expect(saved.prepare("SELECT raw_cutoff, daily_cutoff, admissions_kept FROM gate_retention_status").get())
    .toEqual({ raw_cutoff: "2026-11-07T08:00:00.000Z", daily_cutoff: "2026-06-11", admissions_kept: 1 });
  await h.reload();
  await vi.advanceTimersByTimeAsync(1);
  expect(await read()).toMatchObject(projection);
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

it("recovers an earlier v2 attempt after a restart and sends its family notice without launching", async () => {
  const h = await setup();
  const db = h.database();
  const ids = { attempt_id: "attempt_old", claimDigest: "a".repeat(64) };
  db.prepare(`INSERT INTO active_card_launches_v1
    (local_id, attempt_id, task_id, bb_project_id, parent_thread_id, role, request_digest, card_key, source_branch, source_commit, phase, child_id)
    VALUES ('staffing-v2:attempt_old', ?, 'task_one', ?, 'thr_parent', 'executor', 'digest', 'EXA-1', 'main', ?, 'attached', 'thr_old')`)
    .run(ids.attempt_id, PROJECT, "a".repeat(40));
  db.prepare("INSERT INTO staffing_receipts_v2 VALUES (?, 'automatic', 'settled', ?, ?)").run(ids.attempt_id,
    JSON.stringify({ attemptId: ids.attempt_id, claimDigest: ids.claimDigest, status: "unknown", message: "Reconcile this attempt." }),
    JSON.stringify({ actual: { providerId: "codex", modelId: "gpt-6.2-sol", effort: "high", tier: "strong", familyKey: "sol" },
      catalogRevision: "catalog-example", selectionReason: "Test",
      familyResolution: { projectId: PROJECT, strength: "strong", providerId: "codex", familyKey: "sol", modelId: "gpt-6.2-sol" } }));
  db.prepare("INSERT INTO gate_family_models VALUES (?, 'strong', 'codex', 'sol', '', 'gpt-6.1-sol')").run(PROJECT);
  const peers: string[] = [];
  const notices: { tickId: string; threadId: string }[] = [];
  let online = false;
  const reads = () => {
    h.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.227.0" }] }));
    h.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({ id: threadId, projectId: PROJECT, parentThreadId: "thr_parent" }));
    h.harness.sdk.stub("plugins.callRpc", async ({ method, input }: { method: string; input: any }) => {
      peers.push(method);
      if (method === "projectManager.v1") {
        expect(input).toEqual({ bbProjectId: PROJECT });
        if (!online) throw new Error("Work Board unavailable");
        return { status: "assigned", tracker: { id: "tracker_example", name: "Example", url: "/example" }, manager: { threadId: "thr_replacement" } };
      }
      if (method === "notice") notices.push(input);
      return { id: "ans_example", created: true };
    });
  };
  // The minute passes of receipt recovery and notice delivery run after the reload has its peers.
  vi.useFakeTimers();
  await h.reload();
  reads();
  const receipt = () => JSON.parse((h.database().prepare("SELECT outcome FROM staffing_receipts_v2").get() as { outcome: string }).outcome);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(receipt()).toMatchObject({ status: "started", threadId: "thr_old", attachment: "confirmed" });
  await vi.advanceTimersByTimeAsync(60_000);
  const pending = h.database().prepare("SELECT id, delivered FROM gate_family_model_notices").get() as { id: string; delivered: number };
  expect(pending.delivered).toBe(0);
  online = true;
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notices).toEqual([expect.objectContaining({ tickId: pending.id, threadId: "thr_replacement" })]);
  expect(h.database().prepare("SELECT delivered FROM gate_family_model_notices").all()).toEqual([{ delivered: 1 }]);
  expect(peers.filter(method => method.startsWith("staffing."))).toEqual([]);
  expect(h.harness.sdk.callsTo("threads.spawn")).toEqual([]);
});

it("keeps placement and selection holds retryable through the legacy start RPC", async () => {
  const h = await setup(false);
  const repo = await mkdtemp(join(tmpdir(), "spawn-rpc-"));
  cleanups.push(() => rm(repo, { recursive: true, force: true }));
  const fakeCli = join(repo, "bb-fixture");
  await writeFile(fakeCli, '#!/bin/sh\nprintf "test-bb"\n', { mode: 0o755 });
  vi.stubEnv("BB_CLI", fakeCli);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
  const writeBuilder = async (policy: unknown, provider = "codex") => {
    await writeFile(join(repo, "builder.py"), `import json,sys\nc=json.load(sys.stdin)\nprint(json.dumps({"version":1,"brief":"Task","spawn":{"parentThreadId":c["parentThreadId"],"providerId":${JSON.stringify(provider)}},"providerPolicy":${JSON.stringify(policy)}}))\n`);
    git("add", "builder.py"); git("commit", "-m", "Builder");
  };
  const host = { id: "host_example", name: "Build Mac", status: "connected", lifecycle: { phase: "active" } };
  h.harness.sdk.stub("projects.get", async () => ({ id: PROJECT, kind: "standard", gitRemoteUrl: repo, sources: [{ hostId: host.id, path: repo }] }));
  h.harness.sdk.stub("hosts.list", async () => [host]);
  h.harness.sdk.stub("files.list", async () => ({ entries: [] }));
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ projectId: PROJECT, environmentId: "env_parent" }));
  h.harness.sdk.stub("environments.get", async () => ({ hostId: host.id }));
  h.harness.sdk.stub("system.providerStates", async () => ({ providers: [] }));
  await h.setSettings({ script_proj_sample: "builder.py" });
  const input = { projectId: PROJECT, parentThreadId: "thr_parent", args: [], dryRun: true };
  const retryable = /^(?:Provider pace |Provider ".+" is not ready|Wait for the parent)/;
  await writeBuilder({ eligible: [{ providerId: "codex" }] });
  await expect(h.harness.behavior.callRpc("start", { ...input, machine: host.id })).rejects.toThrow(/^Provider "codex" is not ready/);
  expect(await h.harness.behavior.callRpc("start.v2", { ...input, machine: host.id })).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready" });
  await writeBuilder({ eligible: [{ providerId: "codex" }, { providerId: "claude-code" }] });
  await expect(h.harness.behavior.callRpc("start", input)).rejects.toThrow(retryable);
  expect(await h.harness.behavior.callRpc("start.v2", input)).toMatchObject({ outcome: "refused", reasonCode: "provider_not_ready", retryable: true });
  await writeBuilder({ eligible: [{ providerId: "local-models", model: "local/example/model:Q4" }] }, "local-models");
  await expect(h.harness.behavior.callRpc("start", input)).rejects.toThrow(retryable);
  expect(await h.harness.behavior.callRpc("start.v2", input)).toMatchObject({ outcome: "refused", reasonCode: "capacity_unavailable", retryable: true });
});

it("consumes a manager marker only with the token's bound project, parent and brief", async () => {
  const h = await setup();
  const minted = await h.mint();
  const digest = createHash("sha256").update(minted.token).digest("hex");
  h.database().prepare("INSERT INTO manager_admission_proofs_v1 VALUES (?)").run(digest);
  expect((await h.check({ input: { text: minted.prompt + " changed" } })).action).toBe("reject");
  expect((await h.check({ parentThreadId: "thr_other", senderThreadId: "thr_other", input: { text: minted.prompt } })).action).toBe("reject");
  expect((await h.check({ input: { text: minted.prompt } })).action).toBe("proceed");
  expect(h.database().prepare("SELECT * FROM manager_admission_proofs_v1").all()).toEqual([]);
});

it("mints and consumes a cardless manager admission through the CLI", async () => {
  const h = await setup();
  const clonePath = await mkdtemp(join(tmpdir(), "spawn-manager-"));
  cleanups.push(() => rm(clonePath, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: clonePath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test");
  await writeFile(join(clonePath, "brief.md"), `---\n${JSON.stringify({ version: 1, title: "{card} {role}", requireCardParentRole: true })}\n---\ncard={card}\n\n{task}\n`);
  git("add", "brief.md"); git("commit", "-m", "Add template");
  const head = git("rev-parse", "HEAD");
  const cli = join(clonePath, "bb-fixture");
  await writeFile(cli, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  vi.stubEnv("BB_CLI", cli);
  h.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.250.0" }] }));
  ownSource.answer = () => ({ projectId: PROJECT, configured: true, enabled: true, clonePath, branch: "main", head, originHead: head, state: "fresh", reason: null, fetchedAt: null });
  const calls = vi.fn(async ({ method }: { method: string }) => {
    if (method === "projectManager.v1") return { status: "assigned", tracker: { id: "tracker_example", name: "Example", url: "/example" }, manager: { threadId: "thr_parent" } };
    throw new Error(`Unexpected Work Board operation ${method}`);
  });
  h.harness.sdk.stub("plugins.callRpc", calls);
  h.harness.sdk.stub("projects.get", async () => ({ id: PROJECT, sources: [] }));
  h.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, environmentId: "env_example" }));
  h.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  h.harness.sdk.stub("providers.list", async () => []);
  const spawn = vi.fn(async (_input: { prompt: string }) => makeThreadResponse({ id: "thr_child", projectId: PROJECT }));
  h.harness.sdk.stub("threads.spawn", spawn);
  h.harness.sdk.stub("providers.models", async () => ({ models: [{ id: "example-model" }] }));
  await h.setSettings({ method_proj_sample: "card", templateFile_proj_sample: "brief.md", modelTiers_proj_sample: { standard: "codex/example-model" } });
  await h.harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: ownSettings(clonePath) });
  const args = ["--role", "manager", "--tier", "standard", "--effort", "medium", "--task", "Handle EXA-1"];
  const result = await h.harness.behavior.runCli(["start", "--project", PROJECT, "--parent-thread", "thr_parent", "--", ...args], { threadId: "thr_parent" });
  expect(result.exitCode, result.stderr).toBe(0);
  expect(spawn).toHaveBeenCalledOnce();
  expect(h.database().prepare("SELECT COUNT(*) AS count FROM manager_admission_proofs_v1").get()).toEqual({ count: 1 });
  expect(h.database().prepare("SELECT COUNT(*) AS count FROM active_card_launches_v1").get()).toEqual({ count: 0 });
  const prompt = spawn.mock.calls[0]![0].prompt;
  expect(prompt).not.toContain("card=");
  expect(await h.check({ requestedExecution: { providerId: "codex", model: "example-model" }, input: { text: prompt } })).toEqual({ action: "proceed" });
  expect(h.database().prepare("SELECT COUNT(*) AS count FROM manager_admission_proofs_v1").get()).toEqual({ count: 0 });
  expect(calls.mock.calls.every(([arg]) => arg.method === "projectManager.v1")).toBe(true);
});

it("round trips ordered tiers via CLI and RPC and preserves settings on failed validation", async () => {
  const h = await setup(false);
  h.harness.sdk.stub("providers.models", async ({ providerId }) => ({ modelLoadError: null, models: [{ id: providerId === "codex" ? "model-a" : "model-b" }] }));
  const order = ["codex/model-a", "claude-code/model-b"];
  const result = await h.harness.behavior.runCli(["config", "set", "modelTiers.top", JSON.stringify(order), "--project", PROJECT]);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ modelTiers: { top: order } });
  await expect(h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "modelTiers.top", value: [order[0], "codex/missing"] })).rejects.toThrow();
  expect(await h.harness.behavior.callRpc("config.get", { projectId: PROJECT, key: "modelTiers" })).toEqual({ modelTiers: { top: order } });
  const legacy = await h.harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: { modelTiers: { top: order, simple: order[0] } } });
  expect(legacy).toMatchObject({ modelTiers: { top: order, simple: order[0] } });
});

it("discovers a tier in one project and starts a root in another, refusing governed destinations", async () => {
  const h = await setup(false);
  h.harness.sdk.stub("providers.models", async () => ({ modelLoadError: null, models: [{ id: "model-a", reasoningDiscovery: "known", supportedReasoningEfforts: [] }] }));
  const order = ["codex/model-a"];
  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "modelTiers.top", value: order });
  expect(await h.harness.behavior.callRpc("config.get", { projectId: PROJECT, key: "modelTiers" })).toEqual({ modelTiers: { top: order } });
  h.harness.sdk.stub("projects.get", async () => ({ id: "proj_other", kind: "standard", sources: [{ hostId: "host_example", path: "/example", isDefault: true }] }));
  h.harness.sdk.stub("projects.branches", async () => ({ checkout: { kind: "branch", headSha: "abc" } }));
  h.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_example" }));
  h.harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "codex", status: "ready" }] }));
  const spawn = vi.fn(async () => makeThreadResponse({ id: "thr_result", projectId: "proj_other" }));
  h.harness.sdk.stub("threads.spawn", spawn);
  const request = { projectId: "proj_other", tierProjectId: PROJECT, tier: "top", title: "Example", brief: "Example task", permissionMode: "full" };
  // The form saves every launch field even when only the lifetime changed.
  await h.harness.behavior.callRpc("settings.write", { projectId: "proj_other", values: {
    method: "instruction", instruction: "", instructionFile: "", templateFile: "", script: "spawn.py", remote: "", branch: "", machine: "", ttlMinutes: 11,
  } });
  h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("quota unavailable"); });
  expect(await h.harness.behavior.callRpc("tiers.start.v1", request)).toMatchObject({ outcome: "success", threadId: "thr_result", hostId: "host_example", providerId: "codex", model: "model-a" });
  for (const values of [
    { method: "script", instruction: "", instructionFile: "" },
    { method: "card", instruction: "", instructionFile: "" },
    { method: "instruction", instruction: "Follow the workflow", instructionFile: "" },
    { method: "instruction", instruction: "", instructionFile: "launch.md" },
  ]) {
    await h.harness.behavior.callRpc("settings.write", { projectId: "proj_other", values });
    expect(await h.harness.behavior.callRpc("tiers.start.v1", request)).toMatchObject({ outcome: "success", providerId: "codex" });
  }
  expect(spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj_other", permissionMode: "full", environment: { type: "host", hostId: "host_example", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } } }));
  spawn.mockClear();
  await h.harness.behavior.callRpc("config.set", { projectId: "proj_other", key: "enabled", value: true });
  expect(await h.harness.behavior.callRpc("tiers.start.v1", request)).toMatchObject({ outcome: "refused", reasonCode: "governed_destination" });
  expect(spawn).not.toHaveBeenCalled();
});

it("does not enforce an ordered-only map at dispatch", async () => {
  const h = await setup();
  h.harness.sdk.stub("providers.models", async () => ({ modelLoadError: null, models: [{ id: "model-a" }, { id: "model-b" }] }));
  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "modelTiers.top", value: ["codex/model-a", "codex/model-b"] });
  const { prompt } = await h.mint();
  const decision = await h.check({ input: { text: prompt }, requestedExecution: { providerId: "codex", model: "direct-model", reasoningLevel: null, serviceTier: null, permissionMode: null } });
  expect(decision.action).toBe("proceed");
  const instructions = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_parent" });
  expect(instructions).not.toContain("never a model ID");
});

it("validates rolesEnabled and roleFiles settings via RPC and CLI", async () => {
  const h = await setup(false);
  const rpc = (method: string, input: unknown) => h.harness.behavior.callRpc(method, input);
  expect(await rpc("config.get", { projectId: PROJECT, key: "rolesEnabled" })).toEqual({ rolesEnabled: false });
  expect(await rpc("config.get", { projectId: PROJECT, key: "roleFiles" })).toEqual({ roleFiles: {} });

  await expect(rpc("config.set", { projectId: PROJECT, key: "rolesEnabled", value: true })).rejects.toThrow(/Set sourceClonePath and sourceBranch/);
  await rpc("config.set", { projectId: PROJECT, key: "sourceClonePath", value: "/example/rules" });
  await expect(rpc("config.set", { projectId: PROJECT, key: "rolesEnabled", value: true })).rejects.toThrow(/Set sourceClonePath and sourceBranch/);
  await rpc("config.set", { projectId: PROJECT, key: "sourceBranch", value: "main" });
  // No rootFile or sourceEnabled needed for rolesEnabled.
  expect(await rpc("config.set", { projectId: PROJECT, key: "rolesEnabled", value: true })).toEqual({ rolesEnabled: true });

  await expect(rpc("config.set", { projectId: PROJECT, key: "sourceClonePath", value: "" })).rejects.toThrow(/cannot be emptied while it is on/);
  await expect(rpc("config.set", { projectId: PROJECT, key: "sourceBranch", value: "" })).rejects.toThrow(/cannot be emptied while it is on/);

  await expect(rpc("config.set", { projectId: PROJECT, key: "roleFiles.BadRole", value: "roles/a.md" })).rejects.toThrow();
  await expect(rpc("config.set", { projectId: PROJECT, key: "roleFiles.review", value: "/abs/a.md" })).rejects.toThrow();
  await expect(rpc("config.set", { projectId: PROJECT, key: "roleFiles.review", value: "../a.md" })).rejects.toThrow();

  expect(await rpc("config.set", { projectId: PROJECT, key: "roleFiles.review", value: "roles/reviewer.md" })).toEqual({ roleFiles: { review: "roles/reviewer.md" } });
  // Two roles may share one file; unknown catalog keys are allowed on save.
  const cliSet = await h.harness.behavior.runCli(["config", "set", "roleFiles.plan-review", "roles/critic.md", "--project", PROJECT]);
  expect(cliSet.exitCode).toBe(0);
  expect(await rpc("config.set", { projectId: PROJECT, key: "roleFiles.critic", value: "roles/critic.md" })).toEqual({
    roleFiles: { review: "roles/reviewer.md", "plan-review": "roles/critic.md", critic: "roles/critic.md" },
  });
  expect(await rpc("config.set", { projectId: PROJECT, key: "roleFiles.plan-review", value: "" })).toEqual({
    roleFiles: { review: "roles/reviewer.md", critic: "roles/critic.md" },
  });
  const cliFlag = await h.harness.behavior.runCli(["config", "set", "rolesEnabled", "false", "--project", PROJECT]);
  expect(JSON.parse(cliFlag.stdout!)).toEqual({ rolesEnabled: false });
  expect(await rpc("config.set", { projectId: PROJECT, key: "sourceBranch", value: "" })).toEqual({ sourceBranch: "" });
});

it("adds role files on card start before spawn returns, handles edits and failure cases, and enforces the 32,768 limit", async () => {
  const h = await setup(true);
  const root = await mkdtemp(join(tmpdir(), "spawn-role-files-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const rulesDir = join(root, "rules");
  await mkdir(join(rulesDir, "roles"), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(rulesDir, "init", "-b", "main");
  git(rulesDir, "config", "user.name", "Test");
  git(rulesDir, "config", "user.email", "test@example.test");
  await writeFile(join(rulesDir, "ROOT.md"), "# Process root\n");
  await writeFile(join(rulesDir, "roles", "reviewer.md"), "# Reviewer v1\nCheck diffs.\n");
  git(rulesDir, "add", ".");
  git(rulesDir, "commit", "-m", "Init");

  const cardRepo = join(root, "card-repo");
  await mkdir(cardRepo, { recursive: true });
  git(cardRepo, "init", "-b", "main");
  git(cardRepo, "config", "user.name", "Test");
  git(cardRepo, "config", "user.email", "test@example.test");
  await writeFile(join(cardRepo, "brief.md"), `---\n${JSON.stringify({ version: 1, title: "{card} {role}" })}\n---\nTask: {task}\n`);
  await writeFile(join(cardRepo, "builder.py"), `import json, sys\nc = json.load(sys.stdin)\nprint(json.dumps({"version":1,"brief":"Review " + " ".join(sys.argv[1:]),"spawn":{"parentThreadId":c["parentThreadId"],"providerId":"codex","model":"example-model"}}))\n`);
  git(cardRepo, "add", ".");
  git(cardRepo, "commit", "-m", "Init builder");

  const card = {
    task: { id: "task_1", key: "EXA-1", title: "Example", status: "in_progress", archivedAt: null, type: "task",
      description: "Scope: plugins/example/", progressNote: "Working.", progressKind: "working", progressUpdatedAt: "2026-01-02T00:00:00.000Z" },
    project: { id: "tracker_example", linkedBbProjectId: PROJECT, statuses: [{ id: "in_progress" }] },
    dependencies: { blockedBy: [] },
  };
  const cli = join(root, "bb");
  await fakeBoard(cli, join(root, "board"), { show: card });
  vi.stubEnv("BB_CLI", cli);

  h.harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true, version: "0.250.0" }] }));
  h.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method, input }: { pluginId: string; method: string; input: any }) => {
    if (pluginId === "work-board") {
      if (method === "listProjects") return { projects: [{ id: "tracker_example", linkedBbProjectId: PROJECT }] };
      if (method === "config.get") return { projectId: "tracker_example", values: { sessionRoles: [
        { key: "review", label: "Reviewer" },
        { key: "impl", label: "Implementer" },
      ] } };
      if (method === "activeCards.reserve.v1") return {
        taskId: "task_1", workBoardProjectId: "tracker_example", bbProjectId: PROJECT,
        status: "off", attemptId: input.attemptId, revision: 1,
      };
      if (method === "taskThreadsAttach") return { threadId: input.threadId };
    }
    throw new Error(`Unexpected RPC ${pluginId}.${method}`);
  });
  h.harness.sdk.stub("projects.get", async () => ({ id: PROJECT, gitRemoteUrl: cardRepo, sources: [] }));
  h.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, projectId: PROJECT, environmentId: "env_example" }));
  h.harness.sdk.stub("environments.get", async () => ({ hostId: "host_example" }));
  h.harness.sdk.stub("providers.list", async () => []);

  await h.harness.behavior.callRpc("settings.write", { projectId: PROJECT, values: {
    enabled: true, method: "script", script: "builder.py",
    sourceClonePath: rulesDir, sourceBranch: "main", sourceEnabled: false,
    rolesEnabled: true, roleFiles: { review: "roles/reviewer.md" },
  } });

  const baselineNoRole = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_unstarted" });
  expect(baselineNoRole).toContain("Spawn Gate requires an admission");
  expect(baselineNoRole).not.toContain("Your role is");
  expect(baselineNoRole).not.toContain("Process root");

  let nextChild = "thr_child_1";
  let duringSpawnInstructions: string | null = null;
  h.harness.sdk.stub("threads.spawn", async ({ prompt }: { prompt: string }) => {
    const childId = nextChild;
    const verdict = await h.check({ thread: { id: childId, projectId: PROJECT }, input: { text: prompt } });
    expect(verdict.action).toBe("proceed");
    duringSpawnInstructions = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: childId });
    return makeThreadResponse({ id: childId, projectId: PROJECT });
  });

  const startRes = await h.harness.behavior.callRpc("start", {
    projectId: PROJECT, parentThreadId: "thr_parent", args: ["--card", "EXA-1", "--role", "review"],
  }) as { dryRun: boolean; threadId: string };
  expect(startRes).toMatchObject({ dryRun: false, threadId: "thr_child_1" });
  const revPath = join(rulesDir, "roles", "reviewer.md");
  const expectedHeader = `Your role is review. Its file ${revPath} follows in full; do not open it again. Relative links in it resolve from ${dirname(revPath)}.`;
  expect(duringSpawnInstructions).toBe(`${expectedHeader}\n\n# Reviewer v1\nCheck diffs.\n\n\n${h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_unstarted" })!.replace("thr_unstarted", "thr_child_1")}`);
  expect(duringSpawnInstructions).not.toContain("# Process root");

  // Edited file shows on the next call.
  await writeFile(revPath, "# Reviewer v2\nUpdated rules.\n");
  expect(h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })).toContain("# Reviewer v2\nUpdated rules.\n");

  // Role without a file, roles off, and roles on with gate off all yield the exact old string.
  nextChild = "thr_child_impl";
  await h.harness.behavior.callRpc("start", {
    projectId: PROJECT, parentThreadId: "thr_parent", args: ["--card", "EXA-1", "--role", "impl"],
  });
  expect(duringSpawnInstructions).toBe(h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_unstarted" })!.replace("thr_unstarted", "thr_child_impl"));

  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "rolesEnabled", value: false });
  expect(h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })).toBe(
    h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_unstarted" })!.replace("thr_unstarted", "thr_child_1"),
  );

  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "rolesEnabled", value: true });
  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "enabled", value: false });
  expect(h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })).toBeNull();
  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "enabled", value: true });

  // Missing file, symlink outside folder, and wrong branch each return the path and reason without leaking file content.
  await rm(revPath);
  const missingOut = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })!;
  expect(missingOut).toContain(`Your role is review. Its file ${revPath} was not added: ${revPath} cannot be read. Read it yourself before you start.`);

  const outsideSecret = join(root, "secret.txt");
  await writeFile(outsideSecret, "SECRET_DO_NOT_READ");
  await symlink(outsideSecret, revPath);
  const symlinkOut = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })!;
  expect(symlinkOut).toContain(`Your role is review. Its file ${revPath} was not added: ${revPath} is not a regular file inside the folder. Read it yourself before you start.`);
  expect(symlinkOut).not.toContain("SECRET_DO_NOT_READ");

  await rm(revPath);
  await writeFile(revPath, "VALID_TEXT");
  git(rulesDir, "checkout", "-q", "-b", "other");
  const branchOut = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })!;
  expect(branchOut).toContain(`Your role is review. Its file ${revPath} was not added:`);
  expect(branchOut).toContain("not main");
  expect(branchOut).not.toContain("VALID_TEXT");
  git(rulesDir, "checkout", "-q", "main");

  // Exact room boundary with sourceEnabled on (root + role + gate <= 32,768) and 1 char over.
  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "sourceRootFile", value: "ROOT.md" });
  await h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "sourceEnabled", value: true });
  const rootPart = `Project process root, read from ${join(rulesDir, "ROOT.md")} on branch main. Relative links in it resolve from ${rulesDir}.\n\n# Process root\n`;
  const gatePlaceholder = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_impl" })!.slice(rootPart.length + 2).replace("thr_child_impl", "<parent-thread-id>");
  const exactRoom = INSTRUCTIONS_CAP - (rootPart.length + 2) - (gatePlaceholder.length + 2) - (expectedHeader.length + 2);
  await writeFile(revPath, "x".repeat(exactRoom));
  const exactOut = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })!;
  expect(exactOut.startsWith(`${rootPart}\n\n${expectedHeader}\n\n${"x".repeat(exactRoom)}\n\nSpawn Gate requires`)).toBe(true);
  expect(exactOut.length).toBeLessThanOrEqual(INSTRUCTIONS_CAP);
  expect(exactOut.length).toBe(INSTRUCTIONS_CAP - ("<parent-thread-id>".length - "thr_child_1".length));

  await writeFile(revPath, "y".repeat(exactRoom + 1));
  const overOut = h.harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child_1" })!;
  expect(overOut).toContain(`Your role is review. Its file ${revPath} was not added:`);
  expect(overOut).toContain(`over the ${exactRoom.toLocaleString("en-US")} limit`);
  expect(overOut).not.toContain("yyyy");
  expect(overOut).toContain(rootPart);
  expect(overOut).toContain("Spawn Gate requires an admission");
}, 30_000);

it("reads each provider's catalog once a tier write, only for new targets, and saves nothing when a read fails", async () => {
  const h = await setup(false);
  const order = Array.from({ length: 32 }, (_, i) => `${i % 2 ? "claude-code" : "codex"}/model-${i}`);
  let broken = "";
  const models = vi.fn(async ({ providerId }: { providerId: string }) => {
    if (providerId === broken) throw new Error("catalog down");
    return { modelLoadError: null, models: Array.from({ length: 33 }, (_, i) => ({ id: `model-${i}` })) };
  });
  h.harness.sdk.stub("providers.models", models);
  const set = (value: string[]) => h.harness.behavior.callRpc("config.set", { projectId: PROJECT, key: "modelTiers.top", value });
  const saved = () => h.harness.behavior.callRpc("config.get", { projectId: PROJECT, key: "modelTiers" });
  await set(order.slice(0, 31));
  expect(models).toHaveBeenCalledTimes(2);
  models.mockClear();
  await set(order.slice(0, 31).reverse());
  expect(models).not.toHaveBeenCalled();
  await set(order);
  expect(models).toHaveBeenCalledTimes(1);
  const before = await saved();
  broken = "claude-code";
  await expect(set([...order.slice(0, 30), "codex/model-32", "claude-code/model-32"])).rejects.toThrow("catalog down");
  expect(await saved()).toEqual(before);
});

it("answers settled sessions without parsing the tier or role maps, and still checks every new one", async () => {
  const h = await setup();
  h.harness.sdk.stub("providers.models", async () => ({ modelLoadError: null, models: [{ id: "model-a" }, { id: "model-b" }] }));
  const set = (values: Record<string, unknown>) => h.harness.behavior.callRpc("settings.write", { projectId: PROJECT, values });
  const modelTiers = { top: "codex/model-a" };
  const roleFiles = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`role-${i}`, `roles/role-${i}.md`]));
  await set({ modelTiers, roleFiles });
  h.database().exec("INSERT INTO admissions VALUES ('thr_child')");
  const stored = [JSON.stringify(modelTiers), JSON.stringify(roleFiles)];
  const parse = vi.spyOn(JSON, "parse");
  const parses = () => parse.mock.calls.filter(([text]) => stored.includes(text)).length;
  try {
    for (const enabled of [true, false]) {
      await set({ enabled });
      parse.mockClear();
      // With the gate off, a thread that was never admitted: only the switch can answer it.
      const thread = { id: enabled ? "thr_child" : "thr_ungated", projectId: PROJECT };
      for (let i = 0; i < 100; i++) expect((await h.check({ thread })).action).toBe("proceed");
      expect(parses()).toBe(0);
    }
  } finally { parse.mockRestore(); }

  await set({ enabled: true });
  const thread = { id: "thr_new", projectId: PROJECT };
  const start = (prompt: string, model: string, overrides: Parameters<typeof h.check>[0] = {}) =>
    h.check({ thread, input: { text: prompt }, requestedExecution: { providerId: "codex", model, reasoningLevel: null, serviceTier: null, permissionMode: null }, ...overrides });
  const { prompt } = await h.mint();
  // The tier changes between messages: the next start is checked against the new model.
  await set({ modelTiers: { top: "codex/model-b" } });
  expect((await start(prompt, "model-a")).action).toBe("reject");
  expect((await start(brief, "model-b")).action).toBe("reject");
  // Neither refusal used up the admission; a retry takes it, once.
  expect((await start(prompt, "model-b")).action).toBe("proceed");
  expect((await start(prompt, "model-b", { thread: { id: "thr_replay", projectId: PROJECT } })).action).toBe("reject");
  expect((await start(brief, "model-a", { thread: { id: "thr_human", projectId: PROJECT }, initiator: "user", senderThreadId: null, parentThreadId: null, origin: null })).action).toBe("proceed");
  const existing = await setup(true, true);
  expect((await existing.check({ thread: { status: "idle" } })).action).toBe("proceed");
});
