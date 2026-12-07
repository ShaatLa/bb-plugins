import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { createQuotaHoldNotices } from "./quota-hold-notices";
import { selectCandidate } from "./selection";
import { createStaffingV2, StaffingV2Hold } from "./staffing-v2";
import { bindingV2, staffingDigestV2 } from "./staffing-v2-wire";

const binding = bindingV2.parse({
  attemptId: "attempt_example", projectId: "proj_example", taskId: "task_example", roundId: "round_example",
  roundRevision: 1, role: "executor", parentThreadId: "thr_parent", builderInputs: { task: "Review the example" },
  kind: "automatic", selection: { strength: "strong", effort: "high" },
});
const input = { attemptId: binding.attemptId };
const context = { experimental_signal: new AbortController().signal,
  experimental_caller: { kind: "plugin" as const, pluginId: "work-board" } };

function fixture() {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  harness.sdk.stub("plugins.list", async () => ({ plugins: [{ id: "work-board", enabled: true }] }));
  let time = 0, quotaReady = false, profileReads = 0, claimUnavailable = false;
  let claimResponse: unknown = { status: "ready", binding };
  const notice = vi.fn(async (_input: unknown) => ({ ok: true, delivery: "sent" }));
  harness.sdk.stub("threads.send", notice);
  harness.sdk.stub("plugins.callRpc", async ({ method }: { method: string }) => {
    if (method === "staffing.capabilities.v2") return { protocol: 2, methods: ["staffing.claim.get.v2"] };
    if (method === "staffing.claim.get.v2") {
      profileReads++;
      if (claimUnavailable) throw new Error("Claim RPC unavailable");
      return claimResponse;
    }
    if (!quotaReady) throw new Error("Quota service has no new observations");
    return { version: 1, roomScores: [{ providerId: "codex", modelId: "gpt-6.1-sol", hostId: "host_example",
      route: "direct", state: "known", coverage: { usable: 1, measured: 1, paidKeys: 0 },
      windows: [{ key: "weekly", accountId: "example-account", usedPercent: 20,
        observedAt: 0, resetsAt: 4_000_000_000_000, lengthMs: 604_800_000 }], score: 0.4, reasonCode: null, observedAt: time, validUntil: time + 60_000 }] };
  });
  const launched = vi.fn(), db = bb.storage.database();
  const open = (responseLost = false) => {
    const queue = createQuotaHoldNotices(bb, db, () => time);
    const service = createStaffingV2(bb, db, async (_binding, hooks, signal) => {
      const decision = await selectCandidate(bb, [{ providerId: "codex", modelId: "gpt-6.1-sol",
        hostId: "host_example", route: "direct" }], signal, () => time);
      if (decision.state === "held") throw new StaffingV2Hold(decision.reasonCode, "No quota observation");
      await hooks.beforeAdmission({
        actual: { providerId: "codex", modelId: "gpt-6.1-sol", effort: "high", tier: "strong", familyKey: "sol" },
        catalogRevision: "catalog_example", expectedHostId: "host_example", selectionReason: "Verified quota room.",
      });
      launched();
      if (responseLost) throw new Error("Response lost");
      hooks.child({ threadId: "thr_child", hostId: "host_example", environmentId: null });
      hooks.attached("confirmed");
    }, queue, () => true, () => false);
    return { service, queue };
  };
  return { harness, notice, launched, open, useQuota: () => { quotaReady = true; },
    setTime: (value: number) => { time = value; }, reads: () => profileReads, setClaim: (response: unknown) => { claimResponse = response; }, failClaim: (unavailable: boolean) => { claimUnavailable = unavailable; } };
}

it("holds while quota is down, notifies the parent once across restart, then starts the same claim", async () => {
  const f = fixture();
  try {
    let { queue, service } = f.open();
    const held = await service.start("automatic", input, context);
    expect(held).toMatchObject({ status: "held", reasonCode: "quota_unavailable", claimDigest: staffingDigestV2(binding) });
    expect(f.launched).not.toHaveBeenCalled();
    f.setTime(60_000);
    ({ queue, service } = f.open());
    expect(await service.start("automatic", input, context)).toEqual(held);
    f.setTime(179_999);
    await queue.drain();
    expect(f.notice).not.toHaveBeenCalled();
    f.setTime(180_000);
    await queue.drain();
    expect(f.notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "thr_parent" }));
    expect(await service.start("automatic", input, context)).toEqual(held);
    f.setTime(240_000);
    await queue.drain();
    expect(f.notice).toHaveBeenCalledOnce();
    f.useQuota();
    const started = await service.start("automatic", input, context);
    expect(started).toMatchObject({ status: "started", threadId: "thr_child", attachment: "confirmed",
      actual: { modelId: "gpt-6.1-sol", hostId: "host_example", environmentId: null } });
    expect(await service.start("automatic", input, context)).toEqual(started);
    expect(await service.start("emergency", input, context)).toMatchObject({
      status: "refused", claimDigest: null, reasonCode: "stale_claim",
    });
    expect(f.launched).toHaveBeenCalledOnce();
    expect(f.reads()).toBe(5);
  } finally { await f.harness.lifecycle.dispose(); }
});

it("reconciles an ambiguous launch without dispatching another child", async () => {
  const f = fixture();
  try {
    f.useQuota();
    let { service } = f.open(true);
    const unknown = await service.start("automatic", input, context);
    expect(unknown).toMatchObject({ status: "unknown", claimDigest: staffingDigestV2(binding) });
    ({ service } = f.open());
    expect(await service.start("automatic", input, context)).toEqual(unknown);
    expect(service.recovered(binding.attemptId, { threadId: "thr_child", hostId: "host_other", environmentId: null }, "confirmed")).toBe(false);
    expect(service.recovered(binding.attemptId, { threadId: "thr_child", hostId: null, environmentId: null }, "pending")).toBe(true);
    expect(service.recovered(binding.attemptId, { threadId: "thr_child", hostId: "host_example", environmentId: null }, "confirmed")).toBe(true);
    expect(await service.outcome(input, context)).toMatchObject({ status: "started", attachment: "confirmed", actual: { hostId: null } });
    expect(f.launched).toHaveBeenCalledOnce();
  } finally { await f.harness.lifecycle.dispose(); }
});

it("can retry an unbound diagnostic or bind its no-start proof on an outcome read", async () => {
  for (const recoverThroughOutcome of [false, true]) {
    const f = fixture();
    try {
      f.useQuota();
      f.failClaim(true);
      const { service } = f.open();
      expect(await service.start("automatic", input, context)).toMatchObject({
        status: "refused", claimDigest: null,
      });
      f.failClaim(false);
      if (recoverThroughOutcome) {
        expect(await service.outcome(input, context)).toMatchObject({
          status: "refused", claimDigest: staffingDigestV2(binding),
        });
        expect(f.launched).not.toHaveBeenCalled();
      } else {
        expect(await service.start("automatic", input, context)).toMatchObject({ status: "started" });
        expect(f.launched).toHaveBeenCalledOnce();
      }
    } finally { await f.harness.lifecycle.dispose(); }
  }
});

it("binds a validated held claim to definitive no-start without dispatch", async () => {
  const f = fixture();
  try {
    const { service } = f.open();
    f.setClaim({ status: "held", binding, reasonCode: "queue_blocked", message: "Queue blocked" });
    const result = await service.start("automatic", input, context);
    expect(result).toMatchObject({ status: "refused", reasonCode: "stale_claim", claimDigest: staffingDigestV2(binding) });
    expect(await f.open().service.outcome(input, context)).toEqual(result);
    expect(f.reads()).toBe(1);
    expect(f.launched).not.toHaveBeenCalled();
  } finally { await f.harness.lifecycle.dispose(); }
});

it.each([
  { status: "missing" },
  { status: "held", binding: { ...binding, attemptId: "another-attempt" }, reasonCode: "parent_unavailable", message: "" },
  { status: "held", binding: { ...binding, role: "critic" }, reasonCode: "parent_unavailable", message: "" },
])("keeps a missing, mismatched or invalid held binding unbound", async claim => {
  const f = fixture();
  try {
    f.setClaim(claim);
    const { service } = f.open();
    expect(await service.start("automatic", input, context)).toMatchObject({ status: "refused", claimDigest: null });
    expect(await service.outcome(input, context)).toMatchObject({ status: "refused", claimDigest: null });
    expect(f.launched).not.toHaveBeenCalled();
  } finally { await f.harness.lifecycle.dispose(); }
});
