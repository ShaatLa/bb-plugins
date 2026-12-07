import { describe, expect, it } from "vitest";
import { bindingV2, staffingDigestV2, startV2Output } from "./staffing-v2-wire";

const vector = {
  attemptId: "a1", builderInputs: { brief: "Проверка 🧪", task: "Test" }, kind: "automatic",
  parentThreadId: "thr_example", projectId: "proj_example", role: "executor", roundId: "r1",
  roundRevision: 2, selection: { effort: "high", strength: "mid" }, taskId: "t1",
};

describe("staffing v2 wire", () => {
  it("matches the two neutral digests and ignores input key order", () => {
    const hash = (value: unknown) => staffingDigestV2(bindingV2.parse(value));
    const digest = "e2c3165f4e08b781c2076417dca30597b731cbc5db3de7ecd47914cb928a91ab";
    expect(hash(vector)).toBe(digest);
    expect(hash(Object.fromEntries(Object.entries(vector).reverse()))).toBe(digest);
    expect(hash({ ...vector, aboveDefaultReason: "justified" }))
      .toBe("03d31e0e22b381a87af7076e13887fbba8d094eff4f484f1fcdbbe951bf561b8");
  });

  it("validates the two distinct emergency bindings", () => {
    const emergency = { ...vector, kind: "emergency", actorThreadId: "thr_example", reason: "Example decision" };
    const pair = { ...emergency, selection: { kind: "pair", ...vector.selection } };
    const explicit = { ...emergency, selection: { kind: "explicit", providerId: "example",
      modelId: "example-model", effort: "medium" } };
    expect(staffingDigestV2(bindingV2.parse(pair))).not.toBe(staffingDigestV2(bindingV2.parse(explicit)));
    expect(bindingV2.safeParse(emergency).success).toBe(false);
  });

  it("rejects unsafe integer and malformed UTF-16 values before hashing", () => {
    expect(bindingV2.safeParse({ ...vector, roundRevision: Number.MAX_SAFE_INTEGER + 1 }).success).toBe(false);
    expect(bindingV2.safeParse({ ...vector, builderInputs: { task: "Test", boundary: "\ud800" } }).success).toBe(false);
  });

  it("requires a bound digest for a hold but permits an unbound diagnostic refusal", () => {
    const unbound = { attemptId: "a1", claimDigest: null, message: "Example result" };
    expect(startV2Output.safeParse({ ...unbound, status: "held", reasonCode: "quota_unavailable" }).success).toBe(false);
    expect(startV2Output.safeParse({ ...unbound, status: "refused", reasonCode: "stale_claim" }).success).toBe(true);
  });
});

it("limits v2 bindings to the Work Board launch roles", () => {
  for (const role of ["executor", "designer", "qa"]) {
    expect(bindingV2.safeParse({ ...vector, role }).success).toBe(true);
  }
  expect(bindingV2.safeParse({ ...vector, role: "critic" }).success).toBe(false);
});
