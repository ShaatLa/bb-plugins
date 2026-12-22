import { expect, it } from "vitest";
import { cloudFamily, localModelIdentity } from "./model-families";

it("uses anchored provider-specific families and numeric versions", () => {
  expect(cloudFamily("codex", "gpt-6.10-sol")).toEqual({ familyKey: "sol", version: [6, 10] });
  expect(cloudFamily("claude-code", "claude-opus-5-5")).toEqual({ familyKey: "opus", version: [5, 5] });
  expect(cloudFamily("antigravity", "gemini-4-neon")).toEqual({ familyKey: "neon", version: [4] });
  for (const id of ["gpt-7-solar", "prefix-gpt-8-sol", "gpt-8-sol-preview"]) expect(cloudFamily("codex", id)).toBeNull();
});

it("keeps local model size while resolving the explicit inference device", () => {
  expect(localModelIdentity("device-a/example/Example3.2-30B-GGUF:Q4")).toEqual({
    familyKey: "Example-30B", device: "device-a", version: [3, 2],
  });
  expect(localModelIdentity("splash/example/Example-2-Mini-GGUF:Q4")).toEqual({
    familyKey: "Example-Mini", device: "local", version: [2],
  });
});
