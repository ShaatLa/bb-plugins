import { expect, it } from "vitest";
import { cloudFamily, effortFor, localModelIdentity, newestCloudModel } from "./model-families";

const model = (id: string, ...efforts: string[]) => ({
  id, reasoningDiscovery: "known" as const, supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
});

it("uses anchored provider-specific families and numeric versions", () => {
  const available = [model("gpt-6.9-sol"), model("gpt-6.10-sol"), model("gpt-7-solar"),
    model("prefix-gpt-8-sol"), model("gpt-8-sol-preview")];
  expect(newestCloudModel("codex", "sol", available)?.id).toBe("gpt-6.10-sol");
  expect(cloudFamily("claude-code", "claude-opus-5-5")).toEqual({ familyKey: "opus", version: [5, 5] });
  expect(cloudFamily("antigravity", "gemini-4-neon")).toEqual({ familyKey: "neon", version: [4] });
  expect(newestCloudModel("codex", "sol", [model("gpt-6-sol"), model("gpt-6.0-sol")])).toBeNull();
});

it("selects only supported same or lower effort, including none-only", () => {
  expect(effortFor(model("example", "low", "high", "max", "ultra"), "xhigh")).toBe("high");
  expect(effortFor(model("example", "max", "ultra"), "max")).toBe("max");
  expect(effortFor(model("example", "none"), "medium")).toBe("none");
  expect(effortFor(model("example", "ultra", "ultracode"), "max")).toBeNull();
  expect(effortFor(model("example", "medium", "none"), "low")).toBeNull();
});

it("keeps local model size while resolving the explicit inference device", () => {
  expect(localModelIdentity("device-a/example/Example3.2-30B-GGUF:Q4")).toEqual({
    familyKey: "Example-30B", device: "device-a", version: [3, 2],
  });
  expect(localModelIdentity("splash/example/Example-2-Mini-GGUF:Q4")).toEqual({
    familyKey: "Example-Mini", device: "local", version: [2],
  });
});
