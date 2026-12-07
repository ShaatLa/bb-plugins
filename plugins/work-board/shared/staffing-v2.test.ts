import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  STAFFING_GATE_METHODS_V2, staffingBindingJsonV2, staffingCapabilitiesV2, staffingCatalogV2, staffingOutcomeV2,
} from "./staffing-v2";

const automatic = {
  attemptId: "a1", projectId: "proj_example", taskId: "t1", roundId: "r1", roundRevision: 2,
  role: "executor", parentThreadId: "thr_example", builderInputs: { brief: "Проверка 🧪", task: "Test" },
  kind: "automatic", selection: { strength: "mid", effort: "high" },
};
const digest = (binding: unknown) => createHash("sha256").update(staffingBindingJsonV2(binding), "utf8").digest("hex");

describe("staffing v2 wire", () => {
  it("matches the two shared digests, independently of object order", () => {
    const expected = "e2c3165f4e08b781c2076417dca30597b731cbc5db3de7ecd47914cb928a91ab";
    expect(digest(automatic)).toBe(expected);
    expect(digest(Object.fromEntries(Object.entries(automatic).reverse()))).toBe(expected);
    expect(digest({ ...automatic, aboveDefaultReason: undefined })).toBe(expected);
    expect(digest({ ...automatic, aboveDefaultReason: " justified " }))
      .toBe("03d31e0e22b381a87af7076e13887fbba8d094eff4f484f1fcdbbe951bf561b8");
  });

  it("rejects malformed or out-of-range binding fields", () => {
    expect(() => digest({ ...automatic, roundRevision: 2 ** 53 })).toThrow();
    expect(() => digest({ ...automatic, builderInputs: { task: "bad\ud800" } })).toThrow();
    expect(() => digest({ ...automatic, profileKey: "legacy" })).toThrow();
    expect(digest({ ...automatic, builderInputs: { task: "é" } }))
      .not.toBe(digest({ ...automatic, builderInputs: { task: "e\u0301" } }));
  });

  it("binds the actor and distinguishes emergency pair and explicit selections", () => {
    const emergency = { ...automatic, kind: "emergency", actorThreadId: "thr_actor", reason: "Emergency" };
    const pair = { ...emergency, selection: { kind: "pair", ...automatic.selection } };
    const explicit = { ...emergency, selection: { kind: "explicit", providerId: "example", modelId: "test", effort: "high" } };
    expect(digest(pair)).not.toBe(digest(explicit));
    expect(digest(pair)).not.toBe(digest({ ...pair, actorThreadId: "thr_other" }));
  });

  it("validates the exact capability set regardless of order", () => {
    const schema = staffingCapabilitiesV2(STAFFING_GATE_METHODS_V2);
    expect(schema.safeParse({ protocol: 2, methods: [...STAFFING_GATE_METHODS_V2].reverse() }).success).toBe(true);
    expect(schema.safeParse({ protocol: 2, methods: STAFFING_GATE_METHODS_V2.map(() => STAFFING_GATE_METHODS_V2[0]) }).success).toBe(false);
  });

  it("requires a coherent catalog state and unique ordered choices", () => {
    const choice = { role: "executor", strength: "strong", efforts: ["low", "high"] };
    const catalog = { projectId: "p1", revision: "r1", state: "ready", choices: [choice] };
    expect(staffingCatalogV2.safeParse(catalog).success).toBe(true);
    expect(staffingCatalogV2.safeParse({ ...catalog, choices: [choice, choice] }).success).toBe(false);
    expect(staffingCatalogV2.safeParse({ ...catalog, state: "empty" }).success).toBe(false);
    expect(staffingCatalogV2.safeParse({ ...catalog, choices: [{ ...choice, efforts: ["high", "low"] }] }).success).toBe(false);
  });

  it("requires a digest on held and started and explicit nullable placement keys", () => {
    const held = { attemptId: "a1", status: "held", claimDigest: null, reasonCode: "quota_unavailable", message: "Waiting" };
    expect(staffingOutcomeV2.safeParse(held).success).toBe(false);
    expect(staffingOutcomeV2.safeParse({ ...held, status: "refused", reasonCode: "stale_claim" }).success).toBe(true);
    const started = {
      attemptId: "a1", status: "started", claimDigest: digest(automatic), threadId: "thr_child",
      actual: { tier: "test", providerId: "example", modelId: "test", effort: "none", hostId: null, environmentId: null, familyKey: "test" },
      catalogRevision: "r1", attachment: "pending", selectionReason: "Test selection",
    };
    expect(staffingOutcomeV2.safeParse(started).success).toBe(true);
    expect(staffingOutcomeV2.safeParse({ ...started, actual: { ...started.actual, hostId: undefined } }).success).toBe(false);
    expect(staffingOutcomeV2.safeParse({ ...started, catalogRevision: null }).success).toBe(false);
    expect(staffingOutcomeV2.safeParse({ ...started, unexpected: true }).success).toBe(false);
  });
});
