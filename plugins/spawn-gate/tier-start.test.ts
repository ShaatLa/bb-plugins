import { expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createTierStart } from "./tier-start";
import { applyTiers, modelTiers, resolveTier } from "./tiers";

const targets = ["codex/model-a", "claude-code/model-b"];
const input = { projectId: "proj_dest", tierProjectId: "proj_registry", tier: "top", title: "Example", brief: "Example task", permissionMode: "full" as const };
function fixture(order: string[] | string = targets, destinationTiers: Record<string, string | string[]> = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  harness.sdk.stub("projects.list", async () => [{ id: "proj_dest", name: "Destination" }, { id: "proj_registry", name: "Registry" }]);
  harness.sdk.stub("projects.get", async () => ({ id: "proj_dest", kind: "standard", sources: [{ hostId: "host_a", isDefault: true, path: "/example" }] }));
  harness.sdk.stub("projects.branches", async () => ({ checkout: { kind: "branch", headSha: "abc" } }));
  harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_a" }));
  harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "codex", status: "ready" }, { providerId: "claude-code", status: "ready" }] }));
  harness.sdk.stub("providers.models", async ({ providerId }) => ({ models: [{ id: providerId === "codex" ? "model-a" : "model-b", reasoningDiscovery: "known", supportedReasoningEfforts: [] }] }));
  harness.sdk.stub("plugins.callRpc", async () => { throw new Error("unavailable"); });
  const spawn = vi.fn(async () => makeThreadResponse({ id: "thr_child" }));
  harness.sdk.stub("threads.spawn", spawn);
  const policy = (id: string) => ({ enabled: false, modelTiers: (id === "proj_registry" ? { top: order } : destinationTiers) as Record<string, string | string[]> });
  const start = createTierStart(bb, policy);
  return { harness, start: (overrides: Partial<typeof input> & { reasoningLevel?: string } = {}, signal = new AbortController().signal) => start({ ...input, ...overrides }, signal), spawn };
}
const row = (providerId: string, modelId: string, state: string) => ({ providerId, modelId, state, route: "direct", observedAt: Date.now() - 10, validUntil: Date.now() + 10000 });
it("uses configured order when quota is unknown, and passes root execution fields", async () => {
  for (const [order, providerId, model] of [[targets, "codex", "model-a"], [[...targets].reverse(), "claude-code", "model-b"]] as const) {
    const f = fixture([...order]);
    expect(await f.start()).toMatchObject({ outcome: "success", providerId, model, hostId: "host_a" });
    expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ projectId: "proj_dest", providerId, model, permissionMode: "full", environment: { type: "host", hostId: "host_a", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } } }));
  }
});
it("skips exhausted models, but ignores stale evidence", async () => {
  for (const stale of [false, true]) {
    const f = fixture();
    const first = row("codex", "model-a", "exhausted");
    if (stale) first.validUntil = Date.now() - 1;
    f.harness.sdk.stub("plugins.callRpc", async () => ({ version: 2, hostId: "host_a", results: [first, row("claude-code", "model-b", "ready")] }));
    expect(await f.start()).toMatchObject({ outcome: "success", providerId: stale ? "codex" : "claude-code" });
  }
});
it("skips an unready provider and refuses with both reasons if neither remains", async () => {
  const f = fixture();
  f.harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "codex", status: "unavailable" }, { providerId: "claude-code", status: "ready" }] }));
  expect(await f.start()).toMatchObject({ outcome: "success", providerId: "claude-code" });
  f.spawn.mockClear();
  f.harness.sdk.stub("plugins.callRpc", async () => ({ version: 2, hostId: "host_a", results: [row("claude-code", "model-b", "exhausted")] }));
  expect(await f.start()).toMatchObject({ outcome: "refused", reasonCode: "tier_unavailable", skipped: [{ providerId: "codex", reason: "provider not ready" }, { providerId: "claude-code", reason: "quota exhausted" }] });
  expect(f.spawn).not.toHaveBeenCalled();
});
it("keeps direct models unrestricted for ordered-only tiers and preserves scalar restrictions", () => {
  const tiers = modelTiers.parse({ top: targets });
  expect(() => applyTiers({ providerId: "codex", model: "other" }, [], tiers)).not.toThrow();
  expect(() => resolveTier(tiers, "top")).toThrow("tiers.start.v1");
  expect(resolveTier({ simple: "codex/model-a" }, "simple")).toEqual({ providerId: "codex", model: "model-a" });
  expect(() => applyTiers({ providerId: "codex", model: "other" }, [], { ...tiers, simple: "codex/model-a" })).toThrow();
  expect(() => modelTiers.parse({ top: [targets[0], targets[0]] })).toThrow();
});

it("keeps registry order even when another model has more quota", async () => {
  const f = fixture();
  f.harness.sdk.stub("plugins.callRpc", async ({ input: request }) => {
    expect(request).toEqual({ hostId: "host_a", candidates: [{ providerId: "codex", modelId: "model-a" }, { providerId: "claude-code", modelId: "model-b" }] });
    return { version: 2, hostId: "host_a", results: [{ ...row("codex", "model-a", "ready"), score: 0.1 }, { ...row("claude-code", "model-b", "ready"), score: 10 }] };
  });
  expect(await f.start()).toMatchObject({ outcome: "success", providerId: "codex", model: "model-a" });
});

it("enforces the destination scalar allowlist and accepts scalar registry tiers", async () => {
  const f = fixture("codex/model-a", { simple: "claude-code/model-b" });
  expect(await f.start()).toMatchObject({ outcome: "refused", reasonCode: "tier_unavailable", retryable: false, skipped: [{ providerId: "codex", model: "model-a", reason: "destination allowlist" }] });
  expect(f.spawn).not.toHaveBeenCalled();
  const allowed = fixture("codex/model-a", { simple: "claude-code/model-b", top: targets });
  expect(await allowed.start()).toMatchObject({ outcome: "success", providerId: "codex", model: "model-a" });
});

it("checks and forwards requested reasoning level on the selected host", async () => {
  const f = fixture();
  f.harness.sdk.stub("providers.models", async ({ providerId, hostId }) => {
    expect(hostId).toBe("host_a");
    return { models: [{ id: providerId === "codex" ? "model-a" : "model-b", reasoningDiscovery: "known", supportedReasoningEfforts: providerId === "codex" ? [] : [{ reasoningEffort: "high" }] }] };
  });
  expect(await f.start({ reasoningLevel: "high" })).toMatchObject({ outcome: "success", providerId: "claude-code" });
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ reasoningLevel: "high" }));
});

it("uses the only source host when the primary host has no source", async () => {
  const f = fixture();
  f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host_other" }));
  expect(await f.start()).toMatchObject({ outcome: "success", hostId: "host_a" });
  expect(f.spawn).toHaveBeenCalledWith(expect.objectContaining({ environment: { type: "host", hostId: "host_a", workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } } }));
});

it("refuses unverifiable placement before spawning", async () => {
  const f = fixture();
  f.harness.sdk.stub("projects.branches", async () => ({ checkout: { kind: "unknown", reason: "unavailable" } }));
  expect(await f.start()).toMatchObject({ outcome: "refused", reasonCode: "placement_unavailable", retryable: true });
  expect(f.spawn).not.toHaveBeenCalled();
});

it("does not spawn if the caller cancels during the quota request", async () => {
  const f = fixture();
  const controller = new AbortController();
  f.harness.sdk.stub("plugins.callRpc", async () => { controller.abort(); throw new Error("cancelled"); });
  await expect(f.start({}, controller.signal)).rejects.toThrow();
  expect(f.spawn).not.toHaveBeenCalled();
});

it("suggests only scalar tiers in Script and Card refusal messages", () => {
  const tiers = { sol: "codex/model-a", top: targets };
  expect(() => resolveTier(tiers, "missing")).toThrow('Use one of: sol.');
  expect(() => applyTiers({ providerId: "codex", model: "top-old" }, [], tiers)).toThrow('Name a tier instead of a model ID: sol (model-a).');
});

it("tries a model whose list timed out after the confirmed ones", async () => {
  const f = fixture();
  const timedOut = { models: [], modelLoadError: { code: "timeout" as const, detail: null, providerId: "codex" } };
  f.harness.sdk.stub("providers.models", async () => timedOut);
  expect(await f.start()).toMatchObject({ outcome: "success", providerId: "codex", model: "model-a" });
  f.harness.sdk.stub("providers.models", async ({ providerId }) => providerId === "codex" ? timedOut : { models: [{ id: "model-b" }] });
  expect(await f.start()).toMatchObject({ outcome: "success", providerId: "claude-code" });
});

it("reads each provider's catalog once a start and asks again at the next start", async () => {
  const order = Array.from({ length: 32 }, (_, i) => `${i % 2 ? "claude-code" : "codex"}/model-${i}`);
  const f = fixture(order);
  const all = order.map(target => ({ id: target.split("/")[1]! }));
  let listed = all.slice(-1), broken = "";
  const models = vi.fn(async ({ providerId }: { providerId: string }) => {
    if (providerId === broken) throw new Error("catalog down");
    return { models: listed };
  });
  f.harness.sdk.stub("providers.models", models);
  // Only the last target is listed: every earlier one is checked against the same two answers.
  expect(await f.start()).toMatchObject({ outcome: "success", model: "model-31" });
  expect(models).toHaveBeenCalledTimes(2);
  listed = all;
  expect(await f.start()).toMatchObject({ outcome: "success", model: "model-0" });
  expect(models).toHaveBeenCalledTimes(4);
  broken = "codex";
  expect(await f.start()).toMatchObject({ outcome: "success", model: "model-1" });
  expect(models).toHaveBeenCalledTimes(6);
  expect(f.spawn).toHaveBeenCalledTimes(3);
});
