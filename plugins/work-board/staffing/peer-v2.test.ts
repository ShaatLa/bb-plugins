import { describe, expect, it } from "vitest";
import { staffingBindingV2, staffingOutcomeV2 } from "../shared/staffing-v2";
import { attemptDigestV2, verifyOutcomeV2 } from "./peer-v2";

const binding = staffingBindingV2.parse({
  attemptId: "a1", projectId: "p1", taskId: "t1", roundId: "r1", roundRevision: 1,
  role: "executor", parentThreadId: "thr_parent",
  builderInputs: { task: "Test", environment: { kind: "existing", environmentId: "env_requested" } },
  kind: "automatic", selection: { strength: "strong", effort: "high" },
});
const claimDigest = attemptDigestV2(binding);
const receipt = {
  attemptId: binding.attemptId, claimDigest, status: "started", threadId: "thr_child",
  actual: {
    tier: "test", providerId: "example", modelId: "test", effort: "high",
    hostId: null, environmentId: null, familyKey: "test",
  },
  catalogRevision: "r1", attachment: "pending", selectionReason: "Fixture",
} as const;
const verify = (outcome: unknown, previous: typeof receipt | null = null) =>
  verifyOutcomeV2(binding, claimDigest, previous, staffingOutcomeV2.parse(outcome));

describe("staffing v2 receipt verification", () => {
  it("only recognizes a refusal with the exact accepted digest and attempt", () => {
    const refusal = { attemptId: binding.attemptId, status: "refused", claimDigest, reasonCode: "stale_claim", message: "No start" };
    expect(verify({ ...refusal, claimDigest: null })).toEqual({ kind: "unverified" });
    expect(verify({ ...refusal, claimDigest: "0".repeat(64) })).toEqual({ kind: "unverified" });
    expect(verify({ ...refusal, attemptId: "a2" })).toEqual({ kind: "unverified" });
    expect(verify({ attemptId: "a1", status: "missing" })).toEqual({ kind: "unverified" });
    expect(verify(refusal)).toEqual({ kind: "bound", outcome: refusal });
    expect(verify(refusal, receipt)).toEqual({ kind: "unchanged" });
  });

  it("never overwrites immutable receipt fields and only advances attachment", () => {
    expect(verify(receipt)).toEqual({ kind: "bound", outcome: receipt });
    expect(verify(receipt, receipt)).toEqual({ kind: "unchanged" });
    expect(verify({ ...receipt, attachment: "confirmed" }, receipt).kind).toBe("bound");
    expect(verify({ ...receipt, threadId: "thr_other" }, receipt)).toEqual({ kind: "conflict" });
    expect(verify({ ...receipt, catalogRevision: "r2" }, receipt)).toEqual({ kind: "conflict" });
    expect(verify({ ...receipt, selectionReason: "Different evidence" }, receipt)).toEqual({ kind: "conflict" });
    expect(verify({ ...receipt, actual: { ...receipt.actual, hostId: "host_other" } }, receipt)).toEqual({ kind: "conflict" });
    expect(verify({ ...receipt, actual: { ...receipt.actual, environmentId: "env_other" } })).toEqual({ kind: "conflict" });
  });
});
