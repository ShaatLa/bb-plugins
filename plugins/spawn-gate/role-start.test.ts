import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { ownSettings, ownSource } from "./test-source";

vi.mock("./rules-core", async original => (await import("./test-source")).rulesCoreWithAnswer(original));

// Synthetic fixtures only. Every case goes through the registered RPC, hook and instruction provider.
const PROJECT = "proj_sample";
const CHECKOUT = "/example/checkout";
const slack = { experimental_caller: { kind: "plugin", pluginId: "slack" } } as const;

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); ownSource.answer = undefined; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const roles = {
  responder: { cardlessPlugins: ["slack"], tiers: ["simple", "top"], aboveTiers: ["top"] },
  helper: { cardlessPlugins: ["slack", "digest"] },
  builder: { cardlessPlugins: ["slack"], worktree: true },
  other: { cardlessPlugins: ["digest"] },
  reviewer: {},
  scout: { cardlessManager: true },
  manager: { cardlessPlugins: ["slack"] },
};

async function setup({ method = "card", enabled = true, root = "Project rules.\n", providers = {} as object } = {}) {
  const clone = await mkdtemp(join(tmpdir(), "spawn-role-"));
  cleanups.push(() => rm(clone, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: clone, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.test"); git("config", "commit.gpgsign", "false");
  await mkdir(join(clone, "roles"));
  await writeFile(join(clone, "ROOT.md"), root);
  await writeFile(join(clone, "roles", "responder.md"), "Answer in one paragraph.\n");
  await writeFile(join(clone, "roles", "helper.md"), "Help.\n");
  await writeFile(join(clone, "roles", "builder.md"), "Build.\n");
  await writeFile(join(clone, "roles", "scout.md"), "Report what you found.\n");
  await writeFile(join(clone, "brief.md"), `---\n${JSON.stringify({ version: 1, title: "{card}", requireCardParentRole: true, roles, providers })}\n---\n{task}\n`);
  git("add", "."); git("commit", "-m", "policy");
  const head = git("rev-parse", "HEAD");
  const spawn = vi.fn(async (_request: { prompt: string }) => makeThreadResponse({ id: "thr_child", projectId: PROJECT }));
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate", agentSkillIds: ["spawn-gate"], sdk: {
    projects: {
      list: async () => [{ id: PROJECT, name: "Sample" }],
      get: async () => ({ id: PROJECT, kind: "standard", sources: [{ hostId: "host_a", isDefault: true, path: CHECKOUT }] }),
    },
  } });
  ownSource.answer = () => ({ projectId: PROJECT, configured: true, enabled: true, clonePath: clone, branch: "main",
    head, originHead: head, state: "fresh", reason: null, fetchedAt: null });
  harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  harness.sdk.stub("plugins.callRpc", async () => { throw new Error("unavailable"); });
  harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_a" }));
  harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "claude-code", status: "ready" }, { providerId: "codex", status: "ready" }] }));
  harness.sdk.stub("providers.models", async () => ({ modelLoadError: null, models: ["model-a", "model-b"].map(id => ({ id, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "high" }] })) }));
  harness.sdk.stub("threads.spawn", spawn);
  harness.sdk.stub("threads.events.list", async () => []);
  await plugin(bb);
  cleanups.push(() => harness.lifecycle.dispose());
  const rpc = (name: string, input: unknown, context?: Parameters<typeof harness.behavior.callRpc>[2]) => harness.behavior.callRpc(name, input, context);
  await rpc("settings.write", { projectId: PROJECT, values: {
    enabled, method, templateFile: "brief.md", ...ownSettings(clone), rolesEnabled: true,
    roleFiles: { responder: "roles/responder.md", helper: "roles/helper.md", builder: "roles/builder.md", scout: "roles/scout.md" },
    modelTiers: { simple: ["claude-code/model-a"], top: ["codex/model-b", "claude-code/model-a"] },
  } });
  const input = { projectId: PROJECT, role: "responder", tier: "simple", title: "Example", brief: "Answer the question.\nKeep it short." };
  const start = (overrides: Record<string, unknown> = {}, context: object = slack) =>
    rpc("roles.start.v1", { ...input, ...overrides }, context as never) as Promise<Record<string, any>>;
  const list = (context: object = slack) => rpc("roles.list.v1", { projectId: PROJECT }, context as never) as Promise<Record<string, any>>;
  const dispatch = (text: string, overrides: Record<string, unknown> = {}) => harness.registrations.hooks["message.dispatch"]!(makeMessageDispatchHookContext({
    project: { id: PROJECT }, thread: { id: "thr_child", projectId: PROJECT, status: "pending" }, attempt: "start-turn",
    initiator: "agent", senderThreadId: null, parentThreadId: null, input: { text }, ...overrides,
  }));
  return { clone, harness, spawn, start, list, dispatch, rpc, input,
    prompt: () => spawn.mock.calls.at(-1)![0].prompt,
    instructions: () => harness.registrations.instructionProvider!({ projectId: PROJECT, threadId: "thr_child" }),
    rows: (table: string) => (bb.storage.database().prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n };
}
const refused = (reasonCode: string) => ({ outcome: "refused", reasonCode });
// The label a plugin's parentless spawn may carry, which is also a person's own new window.
const windowLabel = { initiator: "user", origin: null };

it("starts a permitted role without a card or parent on the project's tier", async () => {
  const h = await setup({ providers: { "claude-code": { permissionMode: "auto" } } });
  expect(await h.start({ reasoningLevel: "high" })).toEqual({ outcome: "success", threadId: "thr_child", hostId: "host_a", providerId: "claude-code", model: "model-a" });
  const request = h.spawn.mock.calls[0]![0] as Record<string, any>;
  expect(request).toMatchObject({ projectId: PROJECT, title: "Example", providerId: "claude-code", model: "model-a", reasoningLevel: "high", permissionMode: "auto",
    environment: { type: "host", hostId: "host_a", workspace: { type: "unmanaged", path: CHECKOUT } } });
  expect(request).not.toHaveProperty("parentThreadId");
  expect(request.prompt.split("\n")).toEqual(["Answer the question.", expect.stringMatching(/^agent-admission v1 token=[a-f0-9]{64}$/), "Keep it short."]);
});

it("gives a worktree role its own managed worktree", async () => {
  const h = await setup();
  await h.start({ role: "builder" });
  expect(h.spawn.mock.calls[0]![0]).toMatchObject({ environment: { workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } } });
});

it.each([{}, windowLabel])("lets the prompt through once, however the host labels the spawn %j", async label => {
  const h = await setup();
  await h.start();
  expect(await h.dispatch(h.prompt(), label)).toEqual({ action: "proceed" });
  expect(h.rows("tokens")).toBe(0);
  expect(await h.dispatch(h.prompt(), { thread: { id: "thr_replay", projectId: PROJECT, status: "pending" } })).toMatchObject({ action: "reject" });
});

it("refuses a changed brief and an expired admission, also under a window label", async () => {
  const h = await setup();
  await h.start();
  const invalid = { action: "reject", message: expect.stringContaining("Admission is invalid for this start.") };
  expect(await h.dispatch(h.prompt() + " changed", windowLabel)).toMatchObject(invalid);
  expect(await h.dispatch(h.prompt() + " changed")).toMatchObject(invalid);
  vi.useFakeTimers(); vi.setSystemTime(Date.now() + 600_001);
  expect(await h.dispatch(h.prompt(), windowLabel)).toMatchObject(invalid);
  expect(await h.dispatch(h.prompt())).toMatchObject(invalid);
});

it("gives the session the project rules and its role file from the first turn and again later", async () => {
  const h = await setup();
  await h.start();
  expect(h.instructions()).not.toContain("Answer in one paragraph.");
  await h.dispatch(h.prompt());
  for (const text of [h.instructions(), h.instructions()]) {
    expect(text).toContain("Project rules.");
    expect(text).toContain("Your role is responder.");
    expect(text).toContain("Answer in one paragraph.");
  }
});

it("refuses when the role file or the root rules would not reach the session", async () => {
  const h = await setup();
  await rm(join(h.clone, "roles", "responder.md"));
  expect(await h.start()).toMatchObject(refused("role_file_unavailable"));
  await h.rpc("config.set", { projectId: PROJECT, key: "rolesEnabled", value: false });
  expect(await h.start({ role: "helper" })).toMatchObject(refused("role_file_unavailable"));
  const bad = await setup({ root: "x".repeat(5000) });
  expect(await bad.start()).toMatchObject(refused("project_rules_unavailable"));
  expect([...h.spawn.mock.calls, ...bad.spawn.mock.calls]).toEqual([]);
});

it.each([
  ["another plugin", {}, { experimental_caller: { kind: "plugin", pluginId: "digest" } }, "caller_not_allowed"],
  ["a session or command", {}, { experimental_caller: { kind: "client" } }, "plugin_caller_required"],
  ["a role without permission", { role: "reviewer" }, slack, "role_not_cardless"],
  ["the manager role", { role: "manager" }, slack, "manager_role"],
  ["an unknown project", { projectId: "proj_nowhere" }, slack, "unknown_project"],
  ["an unknown tier", { tier: "missing" }, slack, "unknown_tier"],
  ["a tier above the default", { tier: "top" }, slack, "reason_required"],
])("refuses %s", async (_name, overrides, context, reasonCode) => {
  const h = await setup();
  expect(await h.start(overrides, context)).toMatchObject({ ...refused(reasonCode), skipped: [] });
  expect(h.spawn).not.toHaveBeenCalled();
  expect(h.rows("tokens")).toBe(0);
});

it("applies the role's allowed tiers", async () => {
  const h = await setup();
  await h.rpc("config.set", { projectId: PROJECT, key: "modelTiers.other", value: "claude-code/model-a" });
  expect(await h.start({ tier: "other" })).toMatchObject(refused("tier_not_allowed"));
});

it.each([["script", true], ["card", false]] as const)("refuses a project in %s mode with enforcement %s", async (method, enabled) => {
  const h = await setup({ method, enabled });
  expect(await h.start()).toMatchObject(refused("wrong_mode"));
  expect(await h.list()).toMatchObject(refused("wrong_mode"));
});

it("passes over providers the template limits", async () => {
  const h = await setup({ providers: { codex: { roles: ["reviewer"] } } });
  expect(await h.start({ role: "helper", tier: "top" })).toMatchObject({ outcome: "success", providerId: "claude-code" });
  const forced = await setup({ providers: { "claude-code": { permissionMode: "auto" } } });
  expect(await forced.start({ permissionMode: "full" })).toMatchObject({ ...refused("tier_unavailable"), retryable: false,
    skipped: [{ providerId: "claude-code", reason: "permission mode not allowed" }] });
});

it("lists only the calling plugin's roles", async () => {
  const h = await setup();
  expect(await h.list()).toEqual({ outcome: "success", roles: [{ role: "responder" }, { role: "helper" }, { role: "builder" }] });
  expect(await h.list({ experimental_caller: { kind: "plugin", pluginId: "unlisted" } })).toEqual({ outcome: "success", roles: [] });
  expect(await h.list({ experimental_caller: { kind: "client" } })).toMatchObject(refused("plugin_caller_required"));
});

it("revokes the admission when the spawn throws", async () => {
  const h = await setup();
  h.spawn.mockRejectedValueOnce(new Error("no host"));
  await expect(h.start()).rejects.toThrow("no host");
  expect(await h.rpc("report", { projectId: PROJECT })).toMatchObject({ projects: [{ refusals: [{ operation: "start", reason: "spawn_error", count: 1 }] }] });
  expect([h.rows("tokens"), h.rows("gate_role_sessions"), h.rows("manager_admission_proofs_v1")]).toEqual([0, 0, 0]);
});

it("removes an unused role row with its expired admission", async () => {
  const h = await setup();
  await h.start();
  vi.useFakeTimers(); vi.setSystemTime(Date.now() + 600_001);
  await h.start();
  expect(h.rows("gate_role_sessions")).toBe(1);
});

it("gives the manager's cardless session its role file once its admission is consumed", async () => {
  const h = await setup();
  await h.rpc("config.set", { projectId: PROJECT, key: "modelTiers.plain", value: "claude-code/model-a" });
  const bin = join(h.clone, "bb");
  await writeFile(bin, "#!/bin/sh\n", { mode: 0o755 });
  vi.stubEnv("BB_CLI", bin);
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "thr_manager", projectId: PROJECT, environmentId: "env_sample" }));
  h.harness.sdk.stub("environments.get", async () => ({ hostId: "host_a" }));
  h.harness.sdk.stub("plugins.callRpc", async () => ({ status: "assigned", tracker: { id: "tracker_sample", name: "Sample", url: "/sample" }, manager: { threadId: "thr_manager" } }));
  const result = await h.harness.behavior.runCli(["start", "--project", PROJECT, "--parent-thread", "thr_manager", "--",
    "--role", "scout", "--tier", "plain", "--effort", "high", "--task", "Find the slow step"], { threadId: "thr_manager" });
  expect(result).toMatchObject({ exitCode: 0 });
  expect(h.instructions()).not.toContain("Report what you found.");
  expect(await h.dispatch(h.prompt(), { parentThreadId: "thr_manager", requestedExecution: { providerId: "claude-code", model: "model-a" } })).toEqual({ action: "proceed" });
  for (const text of [h.instructions(), h.instructions()]) {
    expect(text).toContain("Your role is scout.");
    expect(text).toContain("Report what you found.");
  }
  expect(h.rows("tokens")).toBe(0);
});

it("counts the starts and refusals in the report and in launch activity", async () => {
  const h = await setup();
  await h.start();
  await h.start({ role: "reviewer" });
  expect(await h.rpc("report", { projectId: PROJECT, events: true })).toMatchObject({
    projects: [{ starts: 1, refusals: [{ operation: "start", reason: "role_not_cardless", count: 1 }] }],
    events: [{ operation: "start", reason: "role_not_cardless", parentThreadId: null, card: null }],
  });
  const activity = await h.harness.behavior.runCli(["activity", "--project", PROJECT, "--since", "5m", "--json"]);
  expect(JSON.parse(activity.stdout!)).toMatchObject({ state: "busy", reason: "recent_start", queued: 0, active: 0 });
});
