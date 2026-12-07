import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it } from "vitest";
import { choosePair, discoverPair } from "./staffing-v2-selection";
import { parseTemplate } from "./card";
import type { StrengthCell } from "./strength-catalog";

it("ranks strength pairs independently of the role or configured provider order and respects hard exclusions", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  const hostId = "host_example", route = { hostId, projectId: "proj_example" };
  const signal = new AbortController().signal;
  const cells: StrengthCell[] = [
    { strength: "strong", providerId: "claude-code", familyKey: "opus" },
    { strength: "strong", providerId: "codex", familyKey: "sol" },
  ];
  const tiers = { opus: "claude-code/claude-opus-5-5", sol: "codex/gpt-6.1-sol" };
  const model = (id: string) => ({
    id, model: id, displayName: id, description: id, isDefault: true, defaultReasoningEffort: "high",
    reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }],
  });
  const lists = {
    "claude-code": [model("claude-opus-5-5"), model("claude-opus-5-10")],
    codex: [model("gpt-6.1-sol"), model("gpt-6.2-sol")],
  };
  harness.sdk.stub("providers.models", async ({ providerId }: { providerId: keyof typeof lists }) => ({ models: lists[providerId] }));
  harness.sdk.stub("system.providerStates", async () => ({
    providers: cells.map(({ providerId }) => ({ providerId, status: "ready" })),
  }));
  harness.sdk.stub("system.config", async () => ({ primaryHostId: hostId }));
  harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  let preferred = "claude-code";
  harness.sdk.stub("plugins.callRpc", async ({ input }: { input: { roomFor: { providerId: string }[] } }) => ({
    version: 1, roomScores: input.roomFor.map(row => ({ ...row, hostId, state: "known", coverage: { usable: 1, measured: 1, paidKeys: 0 },
      windows: [{ key: "weekly", accountId: "example-account", usedPercent: 20,
        observedAt: 1, resetsAt: 4_000_000_000_000, lengthMs: 604_800_000 }],
      score: row.providerId === preferred ? 0.8 : 0.2, reasonCode: null,
      observedAt: Date.now() - 10, validUntil: Date.now() + 10_000 })),
  }));
  const rule = (providers = {}) => parseTemplate(`---\n${JSON.stringify({ version: 1, title: "{card}", providers })}\n---\n{task}`, "fixture.md").rules;
  try {
    for (const [providerId, modelId] of [["claude-code", "claude-opus-5-10"], ["codex", "gpt-6.2-sol"]]) {
      preferred = providerId;
      for (const role of ["critic", "executor"]) {
        const { candidates } = await discoverPair(bb.sdk, cells, tiers, rule(), role, { strength: "strong", effort: "high" }, route, signal);
        expect(await choosePair(bb, route, candidates.reverse(), signal)).toMatchObject({
          state: "selected", candidate: { providerId, modelId, effort: "high" },
        });
      }
    }
    const { candidates } = await discoverPair(bb.sdk, cells, tiers, rule({ codex: { roles: ["critic"] } }),
      "executor", { strength: "strong", effort: "high" }, route, signal);
    expect(await choosePair(bb, route, candidates, signal)).toMatchObject({
      state: "selected", candidate: { providerId: "claude-code", modelId: "claude-opus-5-10" },
    });
  } finally { await harness.lifecycle.dispose(); }
});

it("keeps local families and exact devices separate at one strength", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  const a = "device-a/example/Example-2-Mini-GGUF:Q4";
  const b = "splash/example/Other-3-GGUF:Q4";
  const hostId = "host_example";
  harness.sdk.stub("providers.models", async () => ({
    models: [a, b].map(id => ({
      id, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "none" }],
    })),
  }));
  harness.sdk.stub("system.providerStates", async () => ({ providers: [{ providerId: "local-models", status: "ready" }] }));
  harness.sdk.stub("system.config", async () => ({ primaryHostId: hostId }));
  harness.sdk.stub("plugins.list", async () => ({ plugins: [] }));
  harness.sdk.stub("plugins.callRpc", async ({ input }: { input: { device: string } }) =>
    input.device === "local" ? { ok: true, data: { state: "ready", reasonCode: null } }
      : { ok: true, data: { state: "not_ready", reasonCode: "capacity" } });
  try {
    const route = { projectId: "proj_example", hostId };
    const signal = new AbortController().signal;
    const { candidates } = await discoverPair(bb.sdk, [
      { strength: "simple", providerId: "local-models", familyKey: "Example-Mini, Other" },
    ], { local: `local-models/${a}`, "local-fast": `local-models/${b}` }, undefined,
    "reader", { strength: "simple", effort: "medium" }, route, signal);
    expect(candidates.map(candidate => [candidate.familyKey, candidate.device])).toEqual([
      ["Example-Mini", "device-a"], ["Other", "local"],
    ]);
    expect(await choosePair(bb, route, candidates, signal)).toMatchObject({
      state: "selected", reasonCode: "local_ready", candidate: { modelId: b, tier: "local-fast", effort: "none" },
    });
  } finally { await harness.lifecycle.dispose(); }
});
