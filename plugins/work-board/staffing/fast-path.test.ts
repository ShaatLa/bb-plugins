import { afterEach, describe, expect, it } from "vitest";
import { fixture, fixtures, INPUTS, LEAD, OTHER } from "./fixture";
afterEach(async () => { await Promise.all(fixtures.splice(0).map(f => f.dispose())); });
const fastPath = (f: ReturnType<typeof fixture>) => {
  f.db.prepare("DELETE FROM task_plans WHERE task_id=?").run(f.task.id);
  f.db.prepare("UPDATE projects SET plan_exemption_policy='manager' WHERE id=?").run(f.project.id);
  f.db.prepare("INSERT OR REPLACE INTO task_plan_exemptions(task_id,reason,by_thread_id,at) VALUES (?,?,?,?)").run(f.task.id, "Small change", LEAD, new Date().toISOString());
};
const manual = (key: string, role = "executor") => ({ action: "emergency", key, role, reason: "Explicit fast path start", profile: "standard", inputs: INPUTS });
describe("fast-path staffing", () => {
  it("keeps an agreed role held until the lead explicitly starts it", async () => {
    const f = fixture(); await f.ready(); await f.agreeOn(); fastPath(f);
    await f.sweep(); await f.sweep();
    const { staffingService } = await import("./service");
    const restarted = staffingService(f.bb, f.store); await restarted.sweep();
    expect(f.attempts()).toHaveLength(0);
    expect(f.service.view(f.task.id).rounds[0]!.roles[0]!.hold).toMatchObject({ code: "plan_not_approved", message: expect.stringContaining("explicit start") });
    expect((await f.act(OTHER, manual(f.task.key))).refused).toBe(true);
    await f.ok(LEAD, manual(f.task.key)); await f.sweep();
    expect(f.attempts()).toHaveLength(1);
    expect(f.world.claims[0]?.status).toBe("ready");
    expect(f.events("emergency_requested")[0]!.data).toMatchObject({ previous: "fast_path" });
    expect(f.sentTo(f.MANAGER).some(text => /Emergency start/.test(text))).toBe(true);
    expect((await f.act(LEAD, manual(f.task.key))).refused).toBe(true);
  });
  it("refuses an inactive exemption, a draft plan and other roles", async () => {
    const f = fixture(); await f.ready(); await f.agreeOn(); fastPath(f);
    f.db.prepare("DELETE FROM task_plan_exemptions WHERE task_id=?").run(f.task.id);
    expect((await f.act(LEAD, manual(f.task.key))).text).toContain("plan_not_approved");
    fastPath(f); f.plan("draft");
    expect((await f.act(LEAD, manual(f.task.key))).text).toContain("plan_not_approved");
    for (const role of ["designer", "qa"]) {
      const g = fixture(); await g.ready(); await g.agreeOn("standard", role); fastPath(g);
      expect((await g.act(LEAD, manual(g.task.key, role))).text).toContain("plan_not_approved");
    }
  });
});

describe("fast-path recovery and admission", () => {
  it("does not send an old claimed automatic attempt after recovery", async () => {
    const f = fixture(); await f.ready(); await f.agreeOn();
    f.world.answer = () => { throw new Error("lost response"); };
    await f.sweep();
    const id = f.attempts()[0]!.attempt_id;
    f.db.prepare("UPDATE staffing_attempts SET state='claimed' WHERE attempt_id=?").run(id);
    fastPath(f); f.world.calls.length = 0;
    await f.sweep(); await f.sweep();
    expect(f.world.calls).toEqual([]);
    expect((await f.claim(id))).toMatchObject({ status: "held", reasonCode: "plan_not_approved" });
    expect((await f.act(LEAD, manual(f.task.key))).refused).toBe(true);
    f.db.prepare("UPDATE staffing_attempts SET state='in_progress' WHERE attempt_id=?").run(id);
    await f.sweep();
    expect(f.world.calls).toEqual([]);
  });
  it("uses current exemption state when v2 reads a manual claim", async () => {
    const f = fixture(); await f.ready(); f.world.v2 = true; f.world.profiles = [];
    await f.harness.callRpc("activateStaffingV2", { projectId: f.project.id, archiveV39Ready: true });
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    fastPath(f);
    f.world.beforeV2Claim = () => f.db.prepare("DELETE FROM task_plan_exemptions WHERE task_id=?").run(f.task.id);
    await f.act(LEAD, { ...manual(f.task.key), profile: undefined, pair: { strength: "strong", effort: "high" } });
    expect(f.attempts()[0]?.state).toBe("refused");
    expect(f.attempts()[0]?.thread_id).toBeNull();
  });
  it("starts explicitly through the v2 claim read", async () => {
    const f = fixture(); await f.ready(); f.world.v2 = true; f.world.profiles = [];
    await f.harness.callRpc("activateStaffingV2", { projectId: f.project.id, archiveV39Ready: true });
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    fastPath(f);
    await f.ok(LEAD, { ...manual(f.task.key), profile: undefined, pair: { strength: "strong", effort: "high" } });
    expect(f.attempts()[0]?.state).toBe("started");
    expect(f.events("emergency_requested")[0]!.data).toMatchObject({ previous: "fast_path" });
  });
});

describe.each([1, 2] as const)("protocol %i fast-path history", (protocol) => {
  it("round-trips the manual event and starts a successor through admission", async () => {
    const { captureStaffingProject, restoreStaffing, staffingRecordProblem } = await import("./archive");
    const f = fixture(); await f.ready();
    if (protocol === 2) {
      f.world.v2 = true; f.world.profiles = [];
      await f.harness.callRpc("activateStaffingV2", { projectId: f.project.id, archiveV39Ready: true });
      f.world.v2Answer = (attemptId, claimDigest) => ({ attemptId, claimDigest, status: "started", threadId: "thr_child", actual: { tier: "strong", providerId: "codex", modelId: "model-a", effort: "high", familyKey: "strong-family", hostId: "host_fixture", environmentId: null }, catalogRevision: "v2-r1", attachment: "confirmed", selectionReason: "Fixture" });
    }
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    fastPath(f);
    const selection = protocol === 1 ? { profile: "standard" } : { pair: { strength: "strong", effort: "high" } };
    await f.ok(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "Explicit start", inputs: INPUTS, ...selection });
    const history = captureStaffingProject(f.db, f.project.id).get(f.task.id)!;
    expect(staffingRecordProblem(history)).toBeUndefined();
    expect(history.events.find(event => event.kind === "emergency_requested")?.data).toMatchObject({ previous: "fast_path" });
    const target = fixture(); expect(restoreStaffing(target.db, target.task.id, history)).toBe(true);
    const restored = captureStaffingProject(target.db, target.project.id).get(target.task.id)!;
    expect(restored.events.find(event => event.kind === "emergency_requested")?.data).toMatchObject({ previous: "fast_path" });
    const role = f.service.view(f.task.id).rounds[0]!.roles[0]!;
    await f.ok(LEAD, { action: "successor", key: f.task.key, role: "executor", reason: "Continue the work", expectedRevision: role.revision, previousAttemptId: role.launch!.attemptId, inputs: INPUTS, ...selection });
    expect(f.attempts().filter(attempt => attempt.state === "started")).toHaveLength(2);
    if (protocol === 1) expect(f.world.claims.map(claim => claim.status)).toEqual(["ready", "ready"]);
  });
});

describe.each([1, 2] as const)("protocol %i successor revocation", protocol => {
  it("refuses at request and at claim read if the exemption is removed", async () => {
    const f = fixture(); await f.ready();
    if (protocol === 2) {
      f.world.v2 = true; f.world.profiles = [];
      await f.harness.callRpc("activateStaffingV2", { projectId: f.project.id, archiveV39Ready: true });
      f.world.v2Answer = (attemptId, claimDigest) => ({ attemptId, claimDigest, status: "started", threadId: "thr_child", actual: { tier: "strong", providerId: "codex", modelId: "model-a", effort: "high", familyKey: "strong-family", hostId: "host_fixture", environmentId: null }, catalogRevision: "v2-r1", attachment: "confirmed", selectionReason: "Fixture" });
    }
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    fastPath(f);
    const selection = protocol === 1 ? { profile: "standard" } : { pair: { strength: "strong", effort: "high" } };
    await f.ok(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "Start", inputs: INPUTS, ...selection });
    const role = f.service.view(f.task.id).rounds[0]!.roles[0]!;
    const successor = { action: "successor", key: f.task.key, role: "executor", reason: "Continue", expectedRevision: role.revision, previousAttemptId: role.launch!.attemptId, inputs: INPUTS, ...selection };
    const revoke = () => { f.db.prepare("DELETE FROM task_plan_exemptions WHERE task_id=?").run(f.task.id); };
    revoke(); expect((await f.act(LEAD, successor)).text).toContain("plan_not_approved");
    fastPath(f);
    if (protocol === 2) f.world.beforeV2Claim = revoke;
    else f.world.peer = ({ method }) => { if (method === "staffing.emergency.start.v1") revoke(); return undefined; };
    await f.act(LEAD, successor);
    expect(f.attempts().filter(attempt => attempt.state === "started")).toHaveLength(1);
    if (protocol === 1) expect(f.world.claims.at(-1)).toMatchObject({ status: "held", reasonCode: "plan_not_approved" });
  });
});

it("accepts the new emergency archive value only on that event", async () => {
  const { archiveEvent, PROJECTIONS } = await import("./archive");
  const value = { roundId: "r1", role: "executor", kind: "emergency_requested", actor: LEAD, createdAt: "2026-01-01T00:00:00.000Z", data: { reason: "Start", selection: { kind: "profile", profileKey: "standard" }, acting: false, previous: "fast_path" } };
  expect(archiveEvent.safeParse(value).success).toBe(true);
  expect(archiveEvent.safeParse({ ...value, kind: "retry", data: { reason: "Retry", after: "fast_path" } }).success).toBe(false);
  expect((PROJECTIONS.emergency_requested as (v: unknown) => unknown)(value.data)).toEqual(value.data);
});

it("rechecks a v1 explicit claim after the exemption is removed", async () => {
  const f = fixture(); await f.ready(); await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] }); fastPath(f);
  f.world.peer = ({ method }) => { if (method === "staffing.emergency.start.v1") f.db.prepare("DELETE FROM task_plan_exemptions WHERE task_id=?").run(f.task.id); return undefined; };
  await f.act(LEAD, manual(f.task.key));
  expect(f.world.claims[0]).toMatchObject({ status: "held", reasonCode: "plan_not_approved" });
  expect(f.attempts()[0]?.state).toBe("refused");
});

it("holds when the project disables its exemption policy", async () => {
  const f = fixture(); await f.ready(); await f.agreeOn(); fastPath(f);
  f.db.prepare("UPDATE projects SET plan_exemption_policy='off' WHERE id=?").run(f.project.id);
  expect((await f.act(LEAD, manual(f.task.key))).text).toContain("plan_not_approved");
});
