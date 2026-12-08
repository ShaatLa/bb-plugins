import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, fixtures, INPUTS, LEAD, MANAGER, OTHER, PLANNER, rpcError } from "./fixture";
import { staffingTimeouts } from "./service";
import { supersedeForScope } from "./store";

afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

describe("the setting", () => {
  it("is off by default: the tool refuses and nothing starts", async () => {
    const f = fixture();
    f.plan(); f.attach(LEAD, "lead");
    const result = await f.act(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
    expect(result).toMatchObject({ refused: true });
    expect(result.text).toMatch(/Staffing is off/);
    await f.sweep();
    expect(f.world.calls).toEqual([]);
    expect((await f.call("getStaffing", { taskId: f.task.id })).visible).toBe(false);
  });

  it("refuses to turn on without the staffing contract or without planning", async () => {
    const f = fixture();
    f.world.gateInstalled = false;
    await expect(f.enable()).rejects.toThrow(/does not provide the staffing contract/);
    f.world.gateInstalled = true;
    f.db.prepare("UPDATE projects SET planning='off' WHERE id=?").run(f.project.id);
    await expect(f.enable()).rejects.toThrow(/needs planning on/);
    f.db.prepare("UPDATE projects SET planning='required' WHERE id=?").run(f.project.id);
    expect(await f.enable()).toMatchObject({ enabled: true });
    expect((await f.call("getStaffing", { taskId: f.task.id })).visible).toBe(true);
  });
});

describe("agreement and automatic start", () => {
  it("starts the session with the agreed profile when both proposals match, and logs every step", async () => {
    const f = fixture();
    await f.ready();
    await f.agreeOn("standard");
    await f.sweep();
    expect(f.world.calls).toHaveLength(1);
    expect(f.world.calls[0]!.method).toBe("staffing.start.v1");
    expect(f.world.claims).toEqual([{ attemptId: f.world.calls[0]!.attemptId, status: "ready" }]);
    const view = await f.call("getStaffing", { taskId: f.task.id });
    const role = view.rounds[0].roles[0];
    expect(role).toMatchObject({ role: "executor", state: "started", effective: { profile: "standard", how: "match" }, launch: { threadId: "thr_child", providerId: "codex", modelId: "model-a", effort: "high", tier: "medium", attachment: "confirmed", profileKey: "standard" } });
    expect(view.rounds[0].events.map((event: { kind: string }) => event.kind)).toEqual(["roles_declared", "proposal", "proposal", "match", "claim", "started"]);
    expect(view.rounds[0].events[1].data.quota).toMatchObject({ source: "tokenomos" });
    expect(f.store.tasks.listComments(f.task.id).filter((comment) => comment.body.startsWith("Staffing:"))).toHaveLength(1);
    // Nothing starts twice.
    await f.sweep();
    expect(f.world.calls).toHaveLength(1);
  });

  it("holds a mismatch for the lead, then starts once the lead decides", async () => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
    await f.ok(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "light", reason: "Small change", inputs: INPUTS });
    const text = await f.ok(PLANNER, { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Touches shared code" });
    expect(text).toMatch(/differ/);
    await f.sweep();
    expect(f.world.calls).toEqual([]);
    const revision = (await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0].revision;
    // Stale revision, the planner and a stranger cannot settle it.
    expect((await f.act(LEAD, { action: "decide", key: f.task.key, role: "executor", choose: "planner", reason: "ok", expectedRevision: revision - 1 })).text).toMatch(/changed/);
    expect((await f.act(PLANNER, { action: "decide", key: f.task.key, role: "executor", choose: "planner", reason: "ok", expectedRevision: revision })).refused).toBe(true);
    await f.ok(LEAD, { action: "decide", key: f.task.key, role: "executor", choose: "planner", reason: "The planner knows the code", expectedRevision: revision });
    await f.sweep();
    expect(f.world.calls).toHaveLength(1);
    const events = f.events().map((event) => event.kind);
    expect(events).toEqual(expect.arrayContaining(["mismatch", "decision", "started"]));
    expect(f.events("decision")[0]!.data).toMatchObject({ profile: "standard", how: "lead_accept" });
  });

  it("refuses unauthorized actors, a double proposal, an unknown profile and an invalid one", async () => {
    const f = fixture();
    await f.ready();
    expect((await f.act(OTHER, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "x" }] })).refused).toBe(true);
    expect((await f.act(PLANNER, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "x" }] })).refused).toBe(true);
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "x" }] });
    expect((await f.act(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "nope", reason: "x", inputs: INPUTS })).text).toMatch(/not in the catalog/);
    expect((await f.act(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "broken", reason: "x", inputs: INPUTS })).text).toMatch(/invalid right now/);
    expect((await f.act(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "light", reason: "x" })).text).toMatch(/builder inputs/);
    // A session that is both lead and the only planner on the card cannot supply both sides.
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(PLANNER);
    expect((await f.act(OTHER, { action: "propose", key: f.task.key, role: "executor", profile: "light", reason: "x" })).refused).toBe(true);
    expect(f.world.calls).toEqual([]);
  });

  it("does not take a former lead for the lead, and lets the manager act only while the lead slot is empty", async () => {
    const f = fixture();
    await f.ready();
    expect((await f.act(MANAGER, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "x" }] })).refused).toBe(true);
    f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE thread_id=?").run(LEAD);
    expect((await f.act(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "x" }] })).refused).toBe(true);
    await f.ok(MANAGER, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "No lead yet" }] });
    expect(f.events("roles_declared")[0]!.data.acting).toBe(true);
  });

  it("requires a reason for a heavy profile only when the observed heavy share is above its target", async () => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "x" }] });
    const strong = { action: "propose", key: f.task.key, role: "executor", profile: "strong", reason: "Hard change", inputs: INPUTS };
    await f.ok(LEAD, strong);
    f.world.heavy.share = 0.9;
    expect((await f.act(LEAD, strong)).text).toMatch(/add heavyReason/);
    expect((await f.act(LEAD, { ...strong, heavyReason: "Cross-cutting migration" })).refused).toBe(false);
    // Unavailable data is recorded as unavailable and never forces a reason.
    f.world.tokenomosFail = true;
    await f.ok(LEAD, strong);
    expect(f.events("proposal").at(-1)!.data.quota).toMatchObject({ unavailable: true });
  });
});

describe("gates", () => {
  const holds = async (f: ReturnType<typeof fixture>) => {
    await f.agreeOn("standard");
    await f.sweep();
    return f.attempts();
  };

  it("holds the start behind the critic's approval, dependencies, the queue and the owner's Approve, without an attempt", async () => {
    const f = fixture();
    await f.ready();
    f.plan("in_review");
    await f.agreeOn("standard");
    await f.sweep();
    expect(f.attempts()).toHaveLength(0);
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0].hold).toMatchObject({ code: "plan_not_approved" });
    f.plan();
    const blocker = f.card("Blocker", "in_progress");
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?, ?)").run(f.task.id, blocker.id);
    await f.sweep();
    expect(f.attempts()).toHaveLength(0);
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0].hold).toMatchObject({ code: "dependency_blocked" });
    f.db.prepare("DELETE FROM task_dependencies").run();
    f.db.prepare("UPDATE projects SET strict_planning='on', overview='on', require_recap_approval='on' WHERE id=?").run(f.project.id);
    await f.sweep();
    expect(f.attempts()).toHaveLength(0);
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0].hold).toMatchObject({ code: "recap_not_approved" });
    f.db.prepare("UPDATE projects SET strict_planning='off', overview='off', require_recap_approval='off' WHERE id=?").run(f.project.id);
    await f.sweep();
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["started"]);
  });

  it("does not let an agreed card jump the start queue", async () => {
    const f = fixture();
    await f.ready();
    const first = f.card("First", "todo");
    for (const [index, id] of [first.id, f.task.id].entries()) f.db.prepare("INSERT INTO task_queue(task_id, project_id, thread_id, position, added_by, added_at) VALUES (?, ?, 'start', ?, 'owner', ?)").run(id, f.project.id, index + 1, new Date().toISOString());
    await holds(f);
    expect(f.attempts()).toHaveLength(0);
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0].hold).toMatchObject({ code: "queue_blocked" });
    f.db.prepare("DELETE FROM task_queue WHERE task_id=?").run(first.id);
    await f.sweep();
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["started"]);
  });

  it("keeps a role agreed while a live attachment without a launch receipt holds it, and starts nothing", async () => {
    const f = fixture();
    await f.ready();
    f.attach("thr_existing", "executor");
    await holds(f);
    expect(f.attempts()).toHaveLength(0);
    expect(f.events("fulfilled_elsewhere")).toHaveLength(0);
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0]).toMatchObject({ state: "agreed", hold: { code: "role_filled" } });
  });

  it("holds while the lead is present but unavailable, then starts when it is back", async () => {
    const f = fixture();
    await f.ready();
    let leadGone = true;
    const live = { status: "idle", archivedAt: null, deletedAt: null, parentThreadId: null, projectId: "proj_example", title: "t" };
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === LEAD && leadGone) throw rpcError("thread_not_found", "gone");
      return { id: threadId, ...live } as never;
    });
    await holds(f);
    expect(f.attempts()).toHaveLength(0);
    leadGone = false;
    await f.sweep();
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["started"]);
  });
});

describe("claims", () => {
  it("authenticates capability and v2 claim reads without exposing v1 bindings", async () => {
    const f = fixture();
    const peer = { experimental_caller: { kind: "plugin" as const, pluginId: "spawn-gate" } };
    const client = { experimental_caller: { kind: "client" as const } };
    await expect(f.harness.callRpc("staffing.capabilities.v2", {}, client)).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.harness.callRpc("staffing.claim.get.v2", { attemptId: "a1" }, client)).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.harness.callRpc("staffing.capabilities.v2", {}, peer)).resolves.toEqual({
      protocol: 2, methods: ["staffing.claim.get.v2"],
    });

    await f.ready();
    await f.agreeOn();
    await f.sweep();
    const [attempt] = f.attempts();
    expect(f.bindings()[0]!.protocol).toBe(1);
    await expect(f.harness.callRpc("staffing.claim.get.v2", { attemptId: attempt.attempt_id }, peer))
      .resolves.toEqual({ status: "missing" });
  });

  it("answers only Spawn Gate, with the same binding held or ready", async () => {
    const f = fixture();
    await f.ready();
    await f.agreeOn("standard");
    f.world.answer = async (attemptId) => { throw rpcError("transport_error", `lost ${attemptId}`); };
    await f.sweep();
    const [attempt] = f.attempts();
    expect(attempt.state).toBe("in_progress");
    await expect(f.claim(attempt.attempt_id, { kind: "client" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(f.claim(attempt.attempt_id, { kind: "plugin", pluginId: "tokenomos" })).rejects.toMatchObject({ code: "forbidden" });
    const ready = await f.claim(attempt.attempt_id);
    expect(ready).toMatchObject({ status: "ready", binding: { kind: "automatic", profileKey: "standard", role: "executor", parentThreadId: LEAD, builderInputs: INPUTS, projectId: "proj_example", taskId: f.task.id, roundRevision: expect.any(Number) } });
    expect(await f.claim("missing-id")).toEqual({ status: "missing" });
    f.plan("in_review");
    expect(await f.claim(attempt.attempt_id)).toMatchObject({ status: "held", reasonCode: "plan_not_approved", binding: ready.binding });
    f.plan();
    // A changed choice makes the claim stale.
    f.db.prepare("UPDATE staffing_roles SET revision=revision+1").run();
    expect(await f.claim(attempt.attempt_id)).toMatchObject({ status: "held", reasonCode: "stale_claim" });
  });

  it("supersedes the round on a scope change, and keeps the choice on a defect-only change", async () => {
    const f = fixture();
    await f.ready();
    f.plan("in_review");
    await f.agreeOn("standard");
    const { supersedeForScope } = await import("./store");
    f.plan();
    await f.sweep();
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["started"]);
    // A defect fix returns the plan to review: the agreed profile stays and the round is untouched.
    f.plan("in_review");
    expect((await f.call("getStaffing", { taskId: f.task.id })).rounds[0].state).toBe("open");
    f.db.prepare("UPDATE staffing_roles SET state='agreed'").run();
    f.db.prepare("DELETE FROM staffing_attempts").run();
    f.db.prepare("DELETE FROM staffing_launches").run();
    f.db.transaction(() => supersedeForScope(f.db, f.task.id))();
    const view = await f.call("getStaffing", { taskId: f.task.id });
    expect(view.rounds[0].state).toBe("superseded");
    expect(view.missingDeclaration).toBe(false);
    f.plan();
    expect((await f.call("getStaffing", { taskId: f.task.id })).missingDeclaration).toBe(true);
    expect(f.events("superseded")).toHaveLength(1);
  });
});

describe("a claim read while the host confirms the parent", () => {
  /** An attempt Spawn Gate is reading right now: its answer was lost, so it stays in progress, and the host's parent check is held open. */
  async function held() {
    const f = fixture();
    await f.ready();
    await f.agreeOn("standard");
    f.world.answer = () => { throw rpcError("transport_error", "lost"); };
    await f.sweep();
    const [attempt] = f.attempts();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered: () => void = () => {};
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      entered();
      await gate;
      return { id: threadId, status: "idle", archivedAt: null, deletedAt: null, parentThreadId: null, projectId: "proj_example", title: "t" } as never;
    });
    /** Starts the read, waits until it is inside the host check, changes the card, then lets the host answer. */
    const during = async (change: () => void) => {
      const pending = f.claim(attempt.attempt_id);
      await reached;
      change();
      release();
      return pending;
    };
    return { f, attempt, during };
  }

  it("answers ready when nothing changed during the check", async () => {
    const { during } = await held();
    expect(await during(() => {})).toMatchObject({ status: "ready" });
  });

  it("does not return ready after the lead was replaced during the check", async () => {
    const { f, during } = await held();
    const result = await during(() => {
      f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
      f.attach("thr_new_lead", "lead");
    });
    expect(result).toMatchObject({ status: "held", reasonCode: "stale_claim", binding: { parentThreadId: LEAD } });
  });

  it("does not return ready after the critic's approval was revoked during the check", async () => {
    const { f, during } = await held();
    expect(await during(() => f.plan("in_review"))).toMatchObject({ status: "held", reasonCode: "plan_not_approved" });
  });

  it("does not return ready after the owner's Approve was required during the check", async () => {
    const { f, during } = await held();
    expect(await during(() => f.db.prepare("UPDATE projects SET strict_planning='on', overview='on', require_recap_approval='on' WHERE id=?").run(f.project.id))).toMatchObject({ status: "held", reasonCode: "recap_not_approved" });
  });

  it("does not return ready after a scope change or a new choice during the check", async () => {
    const scope = await held();
    expect(await scope.during(() => scope.f.db.transaction(() => supersedeForScope(scope.f.db, scope.f.task.id))())).toMatchObject({ status: "held", reasonCode: "stale_claim" });
    const choice = await held();
    expect(await choice.during(() => choice.f.db.prepare("UPDATE staffing_roles SET revision=revision+1").run())).toMatchObject({ status: "held", reasonCode: "stale_claim" });
  });

  it("does not return ready after a dependency or the role's holder appeared during the check", async () => {
    const dependency = await held();
    const blocker = dependency.f.card("Blocker", "in_progress");
    expect(await dependency.during(() => dependency.f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?, ?)").run(dependency.f.task.id, blocker.id))).toMatchObject({ status: "held", reasonCode: "dependency_blocked" });
    const holder = await held();
    expect(await holder.during(() => holder.f.attach("thr_existing", "executor"))).toMatchObject({ status: "held", reasonCode: "role_filled" });
  });

  it("holds as parent_unavailable, with a fixed message, when the host does not answer in time", async () => {
    const f = fixture();
    await f.ready();
    await f.agreeOn("standard");
    f.world.answer = () => { throw rpcError("transport_error", "lost"); };
    await f.sweep();
    const [attempt] = f.attempts();
    f.harness.sdk.stub("threads.get", () => new Promise(() => {}));
    const before = staffingTimeouts.parentMs;
    staffingTimeouts.parentMs = 20;
    try {
      const result = await f.claim(attempt.attempt_id);
      expect(result).toMatchObject({ status: "held", reasonCode: "parent_unavailable", message: `Could not confirm that ${LEAD} is available.` });
    } finally { staffingTimeouts.parentMs = before; }
  });
});
