import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createProfiles } from "./profiles";
import { StartRefusal } from "./refusal";
import { createStaffing, type StaffingBinding } from "./staffing";

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });
const projectId = "proj_example";
const attemptId = "attempt_example";
const actor = "thr_manager";
const tuple = { providerId: "codex", modelId: "model-example", effort: "medium" };
const selected = { actual: { ...tuple, tier: "standard" }, catalogRevision: "catalog-example" };
const approved: StaffingBinding = {
  attemptId, projectId, taskId: "task_example", roundId: "round_example", roundRevision: 1,
  role: "executor", parentThreadId: "thr_parent", kind: "automatic", profileKey: "standard",
  builderInputs: { task: "Build the change", brief: "Evidence: /tmp/example/result.md" },
};
const trusted = () => ({
  experimental_caller: { kind: "plugin" as const, pluginId: "work-board" },
  experimental_signal: new AbortController().signal,
});

function setup() {
  const host = createFakePluginHost({ pluginId: "spawn-gate" });
  disposals.push(() => host.harness.lifecycle.dispose());
  return host;
}

it("stores only the winning receipt and returns a confirmed child before attachment", async () => {
  const { bb, harness } = setup();
  harness.sdk.stub("plugins.callRpc", async () => ({ status: "ready", binding: approved }));
  const db = bb.storage.database();
  let resolve!: () => void;
  const gate = new Promise<void>(done => { resolve = done; });
  const staff = createStaffing(bb, db, async (_binding, hooks) => {
    await hooks.beforeAdmission(selected);
    hooks.child("thr_child");
    await gate;
    hooks.attached(false);
  });
  const input = { attemptId };
  expect(() => staff.outcome(input, { ...trusted(), experimental_caller: { kind: "client" } })).toThrow(/Only Work Board/);
  const first = staff.start("automatic", input, trusted());
  expect(await staff.start("automatic", input, trusted())).toMatchObject({ status: "in_progress" });
  await vi.waitFor(() => expect(staff.outcome(input, trusted())).toMatchObject({ status: "started", attachment: "pending" }));
  resolve();
  const result = await first;
  expect(result).toMatchObject({ status: "started", threadId: "thr_child", attachment: "unconfirmed" });
  expect(await staff.start("automatic", input, trusted())).toEqual(result);
  expect(harness.sdk.callsTo("plugins.callRpc")).toHaveLength(2);
  expect(JSON.stringify(db.prepare("SELECT * FROM staffing_receipts_v1").all())).not.toContain("/tmp/example");
});

it("holds an above-default launch without a reason and refuses a changed binding", async () => {
  const { bb, harness } = setup();
  let calls = 0;
  harness.sdk.stub("plugins.callRpc", async () => ({
    status: "ready", binding: { ...approved, attemptId: calls === 0 ? attemptId : "attempt_changed", roundRevision: ++calls },
  }));
  const db = bb.storage.database();
  const staff = createStaffing(bb, db, async (binding, hooks) => {
    if (binding.attemptId === attemptId) throw new StartRefusal("reason_required", "Reason required");
    await hooks.beforeAdmission(selected);
  });
  const request = { attemptId };
  expect(await staff.start("automatic", request, trusted())).toMatchObject({ status: "held", reasonCode: "above_default_reason_required" });
  expect(staff.outcome(request, trusted())).toMatchObject({ status: "held" });
  expect(await staff.start("automatic", { attemptId: "attempt_changed" }, trusted())).toMatchObject({ status: "refused", reasonCode: "stale_claim" });
});

it("reconciles an ambiguous post-admission response without launching twice", async () => {
  const { bb, harness } = setup();
  const db = bb.storage.database();
  harness.sdk.stub("plugins.callRpc", async () => ({ status: "ready", binding: approved }));
  const launch = vi.fn(async (_binding, hooks) => { await hooks.beforeAdmission(selected); throw new Error("transport lost"); });
  const input = { attemptId };
  const staff = createStaffing(bb, db, launch);
  expect(await staff.start("automatic", input, trusted())).toMatchObject({ status: "unknown" });
  const restored = createStaffing(bb, db, launch);
  expect(await restored.start("automatic", input, trusted())).toMatchObject({ status: "unknown" });
  expect(launch).toHaveBeenCalledOnce();
});

it("rejects a stale manager revision after an intervening settings write", async () => {
  const { bb, harness } = setup();
  const db = bb.storage.database();
  harness.sdk.stub("projects.list", async () => [{ id: projectId }]);
  harness.sdk.stub("providers.models", async () => ({
    models: [{ id: tuple.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: "medium" }] }],
  }));
  const profiles = createProfiles(bb, db, { host: () => actor, project: () => actor });
  const value = { label: "Standard", heavy: false, primary: tuple, equivalents: [] };
  const revision = profiles.snapshot(projectId).revision;
  await profiles.writeFromSettings({ projectId, key: "standard", value });
  const result = await harness.behavior.callAgentTool("spawn_gate_profile_write", {
    projectId, key: "standard", value: { ...value, label: "Stale edit" }, expectedRevision: revision,
  }, { threadId: actor, projectId });
  expect(JSON.parse(result as string)).toEqual({ status: "refused", reasonCode: "stale_catalog_revision" });
  expect(profiles.snapshot(projectId).profiles[0]?.value.label).toBe("Standard");
  expect(db.prepare("SELECT actor FROM staffing_profile_audit_v1").all()).toEqual([{ actor: "settings UI (identity unverified)" }]);
  expect(await profiles.list({ projectId })).toMatchObject({ profiles: [{ key: "standard", status: "available" }] });
  await expect(profiles.writeFromSettings({
    projectId, key: "standard", value: { ...value, primary: { ...tuple, effort: "high" } },
  })).rejects.toThrow(/invalid or could not be verified/);
});

it("rechecks the manager revision after live validation and before writing", async () => {
  const { bb, harness } = setup();
  const db = bb.storage.database();
  harness.sdk.stub("projects.list", async () => [{ id: projectId }]);
  let unblock!: () => void;
  const paused = new Promise<void>(resolve => { unblock = resolve; });
  let calls = 0;
  harness.sdk.stub("providers.models", async () => {
    if (++calls === 1) await paused;
    return { models: [{ id: tuple.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: tuple.effort }] }] };
  });
  const profiles = createProfiles(bb, db, { host: () => actor, project: () => actor });
  const value = { label: "Manager proposal", heavy: false, primary: tuple, equivalents: [] };
  const inFlight = harness.behavior.callAgentTool("spawn_gate_profile_write", {
    projectId, key: "standard", value, expectedRevision: profiles.snapshot(projectId).revision,
  }, { threadId: actor, projectId });
  await vi.waitFor(() => expect(calls).toBe(1));
  await profiles.writeFromSettings({ projectId, key: "standard", value: { ...value, label: "Owner edit" } });
  unblock();
  expect(JSON.parse(await inFlight as string)).toEqual({ status: "refused", reasonCode: "stale_catalog_revision" });
  expect(profiles.snapshot(projectId).profiles[0]?.value.label).toBe("Owner edit");
  expect(db.prepare("SELECT id FROM staffing_profile_audit_v1").all()).toHaveLength(1);
});

it("binds the emergency entry point to its own claim and preserves explicit intent", async () => {
  const { bb, harness } = setup();
  const { profileKey, ...base } = approved;
  expect(profileKey).toBe("standard");
  const emergency: StaffingBinding = {
    ...base, attemptId: "attempt_emergency", kind: "emergency",
    actorThreadId: "thr_lead", reason: "Primary provider is unavailable",
    selection: { kind: "explicit", ...tuple },
  };
  harness.sdk.stub("plugins.callRpc", async () => ({ status: "ready", binding: emergency }));
  const launch = vi.fn(async (_binding, hooks) => {
    await hooks.beforeAdmission(selected);
    hooks.child("thr_emergency");
    hooks.attached(true);
  });
  const staff = createStaffing(bb, bb.storage.database(), launch);
  expect(await staff.start("emergency", { attemptId: emergency.attemptId }, trusted())).toMatchObject({
    status: "started", threadId: "thr_emergency", actual: tuple, attachment: "confirmed",
  });
  expect(launch).toHaveBeenCalledWith(emergency, expect.any(Object), expect.any(AbortSignal));
});

it("validates the actual tuple before entering admission and keeps a returned child ID", async () => {
  const { bb, harness } = setup();
  harness.sdk.stub("plugins.callRpc", async ({ input }: { input: { attemptId: string } }) =>
    ({ status: "ready", binding: { ...approved, attemptId: input.attemptId } }));
  const db = bb.storage.database();
  const spawn = vi.fn();
  const staff = createStaffing(bb, db, async (binding, hooks) => {
    const actual = binding.attemptId === "invalid_tuple" ? { ...selected.actual, effort: "" } : selected.actual;
    await hooks.beforeAdmission({ ...selected, actual });
    spawn();
    hooks.child("thr_child");
    throw new Error("Attachment failed after the child was returned");
  });
  expect(await staff.start("automatic", { attemptId: "invalid_tuple" }, trusted())).toMatchObject({
    status: "refused", reasonCode: "gate_refused",
  });
  expect(spawn).not.toHaveBeenCalled();
  expect(await staff.start("automatic", { attemptId }, trusted())).toMatchObject({
    status: "started", threadId: "thr_child", attachment: "unconfirmed", actual: selected.actual,
  });
  expect(spawn).toHaveBeenCalledOnce();
});

it("recovers a pre-admission interruption as a confirmed refusal", () => {
  const { bb } = setup();
  const db = bb.storage.database();
  const launch = vi.fn();
  createStaffing(bb, db, launch);
  db.prepare("INSERT INTO staffing_receipts_v1 VALUES (?, 'checking', NULL, ?)").run(attemptId,
    JSON.stringify({ attemptId, status: "in_progress" }));
  const restored = createStaffing(bb, db, launch);
  expect(restored.outcome({ attemptId }, trusted())).toMatchObject({ status: "refused", reasonCode: "gate_refused" });
  expect(launch).not.toHaveBeenCalled();
});

it("uses the active-card ledger's confirmed no-start after a post-hook mint failure", async () => {
  const { bb, harness } = setup();
  harness.sdk.stub("plugins.callRpc", async () => ({ status: "ready", binding: approved }));
  const db = bb.storage.database();
  let noStart = false;
  const launch = vi.fn(async (_binding, hooks) => {
    await hooks.beforeAdmission(selected);
    noStart = true;
    throw new Error("Mint failed before dispatch");
  });
  const staff = createStaffing(bb, db, launch, id => id === attemptId && noStart);
  const input = { attemptId };
  const failed = await staff.start("automatic", input, trusted());
  expect(failed).toMatchObject({ status: "refused", reasonCode: "gate_refused",
    message: expect.stringContaining("did not start a child") });
  expect(staff.outcome(input, trusted())).toEqual(failed);
  expect(await staff.start("automatic", input, trusted())).toEqual(failed);
  expect(launch).toHaveBeenCalledOnce();
});
