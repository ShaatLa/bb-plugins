import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createProfiles } from "./profiles";
import { StartRefusal } from "./refusal";
import { createStaffing, type StaffingBinding } from "./staffing";

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const dispose of disposals.splice(0)) await dispose(); });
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

const trackerId = "tracker_example";
const projectLink = { id: trackerId, linkedBbProjectId: projectId };
const configManager = (manager: string | null, id = trackerId) => ({ projectId: id, values: { manager } });

function catalogFixture() {
  const { bb, harness } = setup();
  const db = bb.storage.database();
  const hostManager = "thr_hostmanager";
  const state = {
    plugins: [{ id: "work-board", enabled: true, version: "0.169.0" }],
    manager: actor as string | null,
    trackerReads: (): unknown => ({ projects: [projectLink] }),
    managerRead: (): unknown => configManager(state.manager),
    hostThread: (threadId: string) => makeThreadResponse({ id: threadId, projectId, status: "idle" }),
  };
  harness.sdk.stub("projects.list", async () => [{ id: projectId }]);
  harness.sdk.stub("plugins.list", async () => ({ plugins: state.plugins }));
  harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => state.hostThread(threadId));
  const notices = vi.fn(async (_input: unknown) => ({ id: "ans_example", created: true }));
  const rpc = vi.fn(async (request: { pluginId: string; method: string; input: unknown }) => {
    if (request.pluginId === "agent-hub") return notices(request.input);
    if (request.pluginId !== "work-board") throw new Error("Unexpected peer");
    if (request.method === "listProjects") {
      expect(request.input).toEqual({});
      return state.trackerReads();
    }
    expect(request.method).toBe("config.get");
    expect(request.input).toEqual({ projectId: trackerId, key: "manager" });
    return state.managerRead();
  });
  harness.sdk.stub("plugins.callRpc", rpc);
  harness.sdk.stub("providers.models", async () => ({
    models: [{ id: tuple.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: tuple.effort }] }],
  }));
  const profiles = createProfiles(bb, db, () => hostManager);
  const value = { label: "Standard", heavy: false, primary: tuple, equivalents: [] };
  const write = (threadId: string, contextProject = projectId, scope: string | null = projectId) =>
    harness.behavior.callAgentTool("spawn_gate_profile_write", {
      ...(scope ? { projectId: scope } : {}), key: "standard", value,
      expectedRevision: profiles.snapshot(scope ?? undefined).revision,
    }, { threadId, projectId: contextProject });
  return { harness, db, state, profiles, value, write, notices, rpc, hostManager };
}

it("rejects a stale manager revision after an intervening settings write", async () => {
  const { harness, db, profiles, value } = catalogFixture();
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
  const { harness, db, profiles, value } = catalogFixture();
  let unblock!: () => void;
  const paused = new Promise<void>(resolve => { unblock = resolve; });
  let calls = 0;
  harness.sdk.stub("providers.models", async () => {
    if (++calls === 1) await paused;
    return { models: [{ id: tuple.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: tuple.effort }] }] };
  });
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

it("authorizes only the live current manager of the same project and preserves host authorization", async () => {
  const { write, state, db, rpc, hostManager, profiles } = catalogFixture();
  const next = "thr_next";
  expect(profiles.managerTools(projectId, actor)).toEqual(["spawn_gate_profile_write"]);
  expect(profiles.managerTools(projectId, next)).toEqual(["spawn_gate_profile_write"]);
  expect(profiles.managerTools("", next)).toEqual([]);
  expect(rpc).not.toHaveBeenCalled();
  await expect(write(next)).rejects.toThrow(/Only the current Work Board manager/);
  await expect(write(actor, "proj_other")).rejects.toThrow(/target BB project/);
  expect(JSON.parse(await write(actor) as string)).toMatchObject({ status: "saved", changed: true });
  state.manager = next;
  expect(profiles.managerTools(projectId, actor)).toEqual(["spawn_gate_profile_write"]);
  await expect(write(actor)).rejects.toThrow(/Only the current Work Board manager/);
  expect(JSON.parse(await write(next) as string)).toMatchObject({ status: "saved", changed: false });
  expect(db.prepare("SELECT actor, scope FROM staffing_profile_audit_v1").all()).toEqual([{ actor, scope: projectId }]);

  const hostReadCount = rpc.mock.calls.length;
  await expect(write(next, projectId, null)).rejects.toThrow(/host catalog manager/);
  expect(JSON.parse(await write(hostManager, projectId, null) as string)).toMatchObject({ status: "saved", changed: true });
  expect(rpc).toHaveBeenCalledTimes(hostReadCount);
});

it.each([
  ["missing", []],
  ["disabled", [{ id: "work-board", enabled: false, version: "0.169.0" }]],
  ["below the minimum", [{ id: "work-board", enabled: true, version: "0.168.9" }]],
  ["a prerelease below the minimum", [{ id: "work-board", enabled: true, version: "0.169.0-rc.1" }]],
  ["unreadable", [{ id: "work-board", enabled: true, version: "unknown" }]],
])("refuses project catalog writes when Work Board is %s", async (_name, plugins) => {
  const { write, state, rpc, db } = catalogFixture();
  state.plugins = plugins;
  await expect(write(actor)).rejects.toThrow(/Enable Work Board 0.169.0 or later/);
  expect(rpc).not.toHaveBeenCalled();
  expect(db.prepare("SELECT actor FROM staffing_profile_audit_v1").all()).toEqual([]);
});

it("accepts a newer peer series and still rejects incompatible response shapes", async () => {
  const { write, state, db } = catalogFixture();
  state.plugins[0].version = "0.170.0";
  state.trackerReads = () => ({ projects: [{ id: trackerId }] });
  await expect(write(actor)).rejects.toThrow(/compatible project and manager reads/);
  state.trackerReads = () => ({ projects: [projectLink] });
  state.managerRead = () => ({ projectId: trackerId, values: {} });
  await expect(write(actor)).rejects.toThrow(/compatible project and manager reads/);
  state.managerRead = () => configManager(actor, "tracker_other");
  await expect(write(actor)).rejects.toThrow(/compatible project and manager reads/);
  expect(db.prepare("SELECT actor FROM staffing_profile_audit_v1").all()).toEqual([]);
  state.managerRead = () => configManager(actor);
  expect(JSON.parse(await write(actor) as string)).toMatchObject({ status: "saved", changed: true });
});

it("refuses missing, ambiguous or changed links and unavailable or retired managers", async () => {
  const { write, state, db } = catalogFixture();
  state.trackerReads = () => ({ projects: [] });
  await expect(write(actor)).rejects.toThrow(/exactly one/);
  state.trackerReads = () => ({ projects: [projectLink, { ...projectLink, id: "tracker_other" }] });
  await expect(write(actor)).rejects.toThrow(/exactly one/);
  let linkReads = 0;
  state.trackerReads = () => ({ projects: [{ ...projectLink, id: linkReads++ ? "tracker_other" : trackerId }] });
  await expect(write(actor)).rejects.toThrow(/tracker link changed/);
  state.trackerReads = () => ({ projects: [projectLink] });
  state.manager = null;
  await expect(write(actor)).rejects.toThrow(/no project manager/);
  state.manager = actor;
  state.managerRead = () => { throw new Error("transport failed"); };
  await expect(write(actor)).rejects.toThrow(/compatible project and manager reads/);
  state.managerRead = () => configManager(actor);

  for (const overrides of [{ archivedAt: 1 }, { deletedAt: 1 }, { projectId: "proj_other" }]) {
    state.hostThread = threadId => makeThreadResponse({ id: threadId, projectId, ...overrides });
    await expect(write(actor)).rejects.toThrow(/live thread in this BB project/);
  }
  expect(db.prepare("SELECT actor FROM staffing_profile_audit_v1").all()).toEqual([]);
});

it("rechecks the current manager after provider validation", async () => {
  const { harness, write, state, db } = catalogFixture();
  harness.sdk.stub("providers.models", async () => {
    state.manager = "thr_next";
    return { models: [{ id: tuple.modelId, reasoningDiscovery: "known", supportedReasoningEfforts: [{ reasoningEffort: tuple.effort }] }] };
  });
  await expect(write(actor)).rejects.toThrow(/Only the current Work Board manager/);
  expect(db.prepare("SELECT actor FROM staffing_profile_audit_v1").all()).toEqual([]);
});

it("keeps profile audit history without sending notices and delivers manager changes", async () => {
  vi.useFakeTimers();
  const { db, profiles, value, notices } = catalogFixture();
  const insert = db.prepare("INSERT INTO staffing_profile_audit_v1 (id, created_at, scope, key, actor, old_value, new_value) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (let index = 0; index < 13; index++) insert.run(`old-${index}`, index, projectId, "standard", actor, null, "old");
  insert.run("legacy-manager", 14, projectId, "catalogManagerThreadId", actor, null, "thr_manager");
  await profiles.writeFromSettings({ projectId, key: "standard", value });
  profiles.recordHostManagerChange("", "thr_hostmanager");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notices).toHaveBeenCalledTimes(2);
  expect(notices).toHaveBeenCalledWith(expect.objectContaining({ tickId: "legacy-manager", projectId, title: "Spawn Gate catalog manager changed" }));
  expect(notices).toHaveBeenCalledWith(expect.objectContaining({ projectId: "spawn-gate-host", title: "Spawn Gate catalog manager changed" }));
  expect(db.prepare("SELECT key, delivered FROM staffing_profile_audit_v1 WHERE key='standard'").all()).toEqual(
    Array.from({ length: 14 }, () => ({ key: "standard", delivered: 0 })),
  );
  expect(db.prepare("SELECT delivered FROM staffing_profile_audit_v1 WHERE key='catalogManagerThreadId' ORDER BY created_at").all()).toEqual([{ delivered: 1 }, { delivered: 1 }]);
});

it("rotates pending model notices and delivers to the current manager after recovery", async () => {
  vi.useFakeTimers();
  const { write, state, db, notices } = catalogFixture();
  await write(actor);
  const next = "thr_next";
  const save = db.prepare("INSERT INTO staffing_profile_notices_v1 (id, scope, message) VALUES (?, ?, ?)");
  for (let index = 0; index < 12; index++) save.run(`blocked-${index}`, "proj_unlinked", "Auth unavailable");
  save.run("target", projectId, "A new model is available");
  state.manager = null;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notices).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(notices).not.toHaveBeenCalled();
  expect(db.prepare("SELECT delivered FROM staffing_profile_notices_v1 WHERE id='target'").get()).toEqual({ delivered: 0 });

  state.manager = next;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(notices).toHaveBeenCalledTimes(1);
  expect(notices).toHaveBeenLastCalledWith(expect.objectContaining({
    tickId: "target", projectId, threadId: next, title: "Spawn Gate profile model change",
  }));
  expect(db.prepare("SELECT delivered FROM staffing_profile_notices_v1 WHERE id='target'").get()).toEqual({ delivered: 1 });
});
