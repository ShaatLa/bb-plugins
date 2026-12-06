import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, fixtures, INPUTS, LEAD, MANAGER, OTHER, PLANNER, rpcError } from "./fixture";
import { staffingTimeouts } from "./service";

afterEach(async () => { staffingTimeouts.outcomeRecheckMs = 15 * 60_000; vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
const refusal = (attemptId: string, reasonCode = "profile_invalid") => ({ attemptId, status: "refused", reasonCode, message: "The profile's model is gone." }) as never;
const due = (f: ReturnType<typeof fixture>) => f.db.prepare("UPDATE staffing_notices SET next_at='2000-01-01T00:00:00.000Z' WHERE state='pending'").run();
const states = (f: ReturnType<typeof fixture>) => f.attempts().map((attempt) => attempt.state);

describe("outcomes of the automatic start", () => {
  it("consumes a confirmed refusal, tells the lead once, and never retries by itself", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => refusal(attemptId);
    await f.agreeOn("standard");
    await f.sweep();
    await f.sweep(); await f.sweep();
    expect(f.world.calls).toHaveLength(1);
    expect(states(f)).toEqual(["refused"]);
    const notices = f.sentTo(LEAD).filter((text) => /refused/.test(text));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/profile_invalid/);
    expect(f.events("refusal")[0]!.data).toMatchObject({ code: "profile_invalid" });
    // After the correction the lead asks for a new attempt: one more call, a new attempt id.
    f.world.answer = undefined;
    await f.ok(LEAD, { action: "retry", key: f.task.key, role: "executor", reason: "The profile was fixed" });
    await f.sweep();
    expect(states(f)).toEqual(["refused", "started"]);
    expect(new Set(f.world.calls.map((call) => call.attemptId)).size).toBe(2);
  });

  it("holds without admission when the reason for an above-default tier is missing, and a corrected reason makes a new attempt", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => ({ attemptId, status: "held", reasonCode: "above_default_reason_required", message: "Add a reason." }) as never;
    await f.agreeOn("strong");
    await f.sweep(); await f.sweep();
    expect(states(f)).toEqual(["reason_held"]);
    expect(f.sentTo(LEAD).filter((text) => /above_default_reason_required/.test(text))).toHaveLength(1);
    f.world.answer = undefined;
    const revision = (await f.call("getStaffing", { taskId: f.task.id })).rounds[0].roles[0].revision;
    await f.ok(LEAD, { action: "override", key: f.task.key, role: "executor", profile: "strong", reason: "Same profile, reason added", expectedRevision: revision, aboveDefaultReason: "Cross-cutting migration" });
    await f.sweep();
    expect(states(f)).toEqual(["reason_held", "started"]);
    const claim = JSON.parse(f.attempts()[1].binding);
    expect(claim.aboveDefaultReason).toBe("Cross-cutting migration");
  });

  it("keeps the same attempt id while the project cap holds, without a notice per recheck", async () => {
    const f = fixture();
    await f.ready();
    let held = 2;
    f.world.answer = (attemptId) => (held-- > 0 ? ({ attemptId, status: "held", reasonCode: "project_active_card_limit", message: "The project is at its limit." }) as never : f.started(attemptId));
    f.world.outcomes.clear();
    await f.agreeOn("standard");
    await f.sweep(); await f.sweep(); await f.sweep();
    expect(states(f)).toEqual(["started"]);
    expect(new Set(f.world.calls.map((call) => call.attemptId)).size).toBe(1);
    expect(f.world.calls.length).toBe(3);
    expect(f.events("hold")).toHaveLength(1);
    expect(f.sentTo(LEAD).filter((text) => /limit/.test(text))).toHaveLength(0);
  });

  it("never starts a second child after an unknown outcome, tells the manager once, and reconciles by attempt id", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => ({ attemptId, status: "unknown", message: "The launch may have started." }) as never;
    await f.agreeOn("standard");
    await f.sweep(); await f.sweep(); await f.sweep();
    expect(states(f)).toEqual(["unknown"]);
    expect(f.world.calls).toHaveLength(1);
    expect(f.sentTo(MANAGER).filter((text) => /unknown outcome/.test(text))).toHaveLength(1);
    // The role stays occupied: a manual start is refused while the earlier launch is unresolved.
    expect((await f.act(LEAD, { action: "emergency", key: f.task.key, role: "executor", reason: "Try by hand", profile: "light" })).text).toMatch(/unknown outcome/);
    f.world.outcomes.set(f.attempts()[0].attempt_id, f.started(f.attempts()[0].attempt_id, "thr_found"));
    await f.sweep();
    expect(states(f)).toEqual(["started"]);
    expect(f.attempts()[0].thread_id).toBe("thr_found");
  });

  it("reconciles a lost response by attempt id: the same id asks again only when Spawn Gate has no record", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = () => { throw rpcError("transport_error", "socket closed"); };
    await f.agreeOn("standard");
    await f.sweep();
    expect(states(f)).toEqual(["in_progress"]);
    f.world.answer = undefined;
    await f.sweep();
    expect(states(f)).toEqual(["started"]);
    expect(f.attempts()).toHaveLength(1);
    expect(new Set(f.world.calls.map((call) => call.attemptId)).size).toBe(1);
    // A lost answer whose launch Spawn Gate recorded reconciles from the outcome read without another call.
    const second = fixture();
    await second.ready();
    second.world.answer = async (attemptId) => { second.world.outcomes.set(attemptId, second.started(attemptId, "thr_recorded")); throw rpcError("transport_error", "lost"); };
    await second.agreeOn("standard");
    await second.sweep(); await second.sweep();
    expect(second.attempts().map((attempt) => attempt.thread_id)).toEqual(["thr_recorded"]);
    expect(second.world.calls).toHaveLength(1);
  });

  it("copies the confirmed tuple once; a later attachment repair never changes it", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => f.started(attemptId, "thr_child", { attachment: "pending", fallbackReason: "Preferred provider over pace" });
    await f.agreeOn("standard");
    await f.sweep();
    const launch = () => f.db.prepare<[], any>("SELECT * FROM staffing_launches").get();
    expect(launch()).toMatchObject({ provider_id: "codex", model_id: "model-a", effort: "high", attachment: "pending", fallback_reason: "Preferred provider over pace", profile_key: "standard" });
    f.world.outcomes.set(f.attempts()[0].attempt_id, f.started(f.attempts()[0].attempt_id, "thr_child", { attachment: "confirmed", actual: { tier: "other", providerId: "other", modelId: "model-z", effort: "low" } }));
    await f.sweep();
    expect(launch()).toMatchObject({ provider_id: "codex", model_id: "model-a", effort: "high", attachment: "confirmed" });
    expect(f.events("fallback")).toHaveLength(1);
    expect(f.events("attachment")).toHaveLength(1);
  });

  it("refuses a missing Spawn Gate method as unsupported, without retry", async () => {
    const f = fixture();
    await f.ready();
    f.world.startUnsupported = true;
    await f.agreeOn("standard");
    await f.sweep(); await f.sweep();
    expect(states(f)).toEqual(["refused"]);
    expect(f.attempts()[0].reason_code).toBe("unsupported");
    expect(f.sentTo(LEAD).filter((text) => /could not reach Spawn Gate/.test(text))).toHaveLength(1);
  });
});

describe("emergency start", () => {
  const blocked = async (f: ReturnType<typeof fixture>) => {
    await f.ready();
    f.world.answer = (attemptId, method) => (method === "staffing.start.v1" ? refusal(attemptId) : f.started(attemptId, "thr_manual"));
    await f.agreeOn("standard");
    await f.sweep();
  };
  const emergency = { action: "emergency", key: "", role: "executor", reason: "The catalog entry is broken and cannot be fixed quickly" };

  it("starts by hand after a confirmed refusal, with a profile or an explicit tuple, and tells the manager once", async () => {
    const f = fixture();
    await blocked(f);
    const text = await f.ok(LEAD, { ...emergency, key: f.task.key, profile: "light" });
    await f.sweep();
    expect(text).toMatch(/started thr_manual/);
    expect(f.world.calls.map((call) => call.method)).toEqual(["staffing.start.v1", "staffing.emergency.start.v1"]);
    expect(f.attempts().map((attempt) => [attempt.kind, attempt.state])).toEqual([["automatic", "refused"], ["emergency", "started"]]);
    const claimed = JSON.parse(f.attempts()[1].binding);
    expect(claimed).toMatchObject({ kind: "emergency", actorThreadId: LEAD, reason: emergency.reason, selection: { kind: "profile", profileKey: "light" }, builderInputs: INPUTS });
    expect(f.events("emergency_requested")[0]!.data).toMatchObject({ reason: emergency.reason, acting: false });
    expect(f.sentTo(MANAGER).filter((message) => /Emergency start/.test(message))).toHaveLength(1);
    expect(f.db.prepare<[], any>("SELECT kind, profile_key FROM staffing_launches").get()).toMatchObject({ kind: "emergency", profile_key: "light" });

    const explicit = fixture();
    await blocked(explicit);
    await explicit.ok(LEAD, { ...emergency, key: explicit.task.key, providerId: "codex", modelId: "model-a", effort: "high" });
    expect(JSON.parse(explicit.attempts()[1].binding).selection).toEqual({ kind: "explicit", providerId: "codex", modelId: "model-a", effort: "high" });
  });

  it("is mutually exclusive in its selection, needs a blocked automatic start, and is for the lead (the manager only without one)", async () => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    const key = f.task.key;
    expect((await f.act(LEAD, { ...emergency, key, profile: "light", providerId: "codex", modelId: "m", effort: "high" })).text).toMatch(/not both/);
    expect((await f.act(LEAD, { ...emergency, key })).text).toMatch(/Give a profile key/);
    // No automatic start was blocked yet.
    expect((await f.act(LEAD, { ...emergency, key, profile: "light" })).text).toMatch(/follows an automatic start that was blocked/);
    const other = fixture();
    await blocked(other);
    for (const caller of [PLANNER, OTHER, MANAGER]) expect((await other.act(caller, { ...emergency, key: other.task.key, profile: "light" })).refused).toBe(true);
    expect(other.world.calls).toHaveLength(1);
    other.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    await other.ok(MANAGER, { ...emergency, key: other.task.key, profile: "light" });
    expect(other.events("emergency_requested")[0]!.data.acting).toBe(true);
  });

  it("still waits for the critic's approval and the owner's Approve", async () => {
    const f = fixture();
    await blocked(f);
    f.plan("in_review");
    const result = await f.act(LEAD, { ...emergency, key: f.task.key, profile: "light" });
    expect(result.text).toMatch(/plan_not_approved/);
    f.plan();
    f.db.prepare("UPDATE projects SET strict_planning='on', overview='on', require_recap_approval='on' WHERE id=?").run(f.project.id);
    expect((await f.act(LEAD, { ...emergency, key: f.task.key, profile: "light" })).text).toMatch(/recap_not_approved/);
    expect(f.attempts()).toHaveLength(1);
  });

  it("keeps a manual start held with one manager notice while Spawn Gate is down, and does not bypass admission", async () => {
    const f = fixture();
    await blocked(f);
    f.world.gateInstalled = false;
    const text = await f.ok(LEAD, { ...emergency, key: f.task.key, providerId: "codex", modelId: "model-a", effort: "high" });
    await f.sweep();
    expect(text).toMatch(/Spawn Gate is not reachable/);
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["refused", "offline_held"]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_launches").get()).toEqual({ n: 0 });
    expect(f.sentTo(MANAGER).filter((message) => /manual start/.test(message))).toHaveLength(1);
    // Spawn Gate returns: the request is repeated, and the earlier hold is in the log.
    f.world.gateInstalled = true;
    await f.ok(LEAD, { ...emergency, key: f.task.key, profile: "light" });
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["refused", "offline_held", "started"]);
  });
});

describe("reminders", () => {
  it("queues one reminder for a missing declaration after 30 minutes, with no round, and cancels it once declared", async () => {
    const f = fixture();
    await f.ready();
    f.plan("approved", f.task.id, PLANNER, new Date(Date.now() + 1000).toISOString());
    await f.sweep();
    expect(f.db.prepare<[], any>("SELECT kind, recipient, state FROM staffing_notices").all()).toEqual([{ kind: "declare", recipient: LEAD, state: "pending" }]);
    expect(f.sentTo(LEAD)).toHaveLength(0);
    due(f);
    await f.sweep(); await f.sweep();
    expect(f.sentTo(LEAD).filter((text) => /not declared/.test(text))).toHaveLength(1);
    expect(f.db.prepare<[], any>("SELECT state FROM staffing_notices").get()).toEqual({ state: "sent" });

    const g = fixture();
    await g.ready();
    g.plan("approved", g.task.id, PLANNER, new Date(Date.now() + 1000).toISOString());
    await g.sweep();
    await g.ok(LEAD, { action: "declare", key: g.task.key, roles: [{ role: "executor", reason: "Work" }] });
    due(g);
    await g.sweep();
    expect(g.db.prepare<[], any>("SELECT state FROM staffing_notices WHERE kind='declare'").get()).toEqual({ state: "canceled" });
    expect(g.sentTo(LEAD).filter((text) => /not declared/.test(text))).toHaveLength(0);
  });

  it("reminds the missing proposal, the missing planner and an unsettled mismatch once each, to the session whose step is missing", async () => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    await f.sweep();
    const rows = () => f.db.prepare<[], any>("SELECT kind, recipient, state FROM staffing_notices ORDER BY kind").all();
    expect(rows()).toEqual([{ kind: "lead_proposal", recipient: LEAD, state: "pending" }, { kind: "planner_proposal", recipient: PLANNER, state: "pending" }]);
    await f.ok(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "light", reason: "Small", inputs: INPUTS });
    await f.ok(PLANNER, { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Shared code" });
    await f.sweep();
    expect(rows().filter((row) => row.state === "pending").map((row) => row.kind)).toEqual(["mismatch"]);
    expect(rows().filter((row) => row.state === "canceled").map((row) => row.kind)).toEqual(["lead_proposal", "planner_proposal"]);
    due(f);
    await f.sweep(); await f.sweep();
    expect(f.sentTo(LEAD).filter((text) => /differ/.test(text))).toHaveLength(1);
    expect(f.threads.requests.filter((request) => /launch roles|profile proposal/.test(request.text))).toHaveLength(0);
  });

  it("keeps a missing planner off the manager and shows it in the diagnostics", async () => {
    const f = fixture();
    f.plan(); f.attach(LEAD, "lead"); await f.enable();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    await f.sweep();
    expect(f.db.prepare<[], any>("SELECT kind, recipient FROM staffing_notices WHERE kind='setup'").all()).toEqual([]);
    expect(f.db.prepare<[], any>("SELECT kind, reason FROM staffing_reminder_decisions WHERE kind='setup'").all()).toEqual([{ kind: "setup", reason: "suppressed_no_planner" }]);
    // With several planners the lead selects one, and the choice is logged.
    f.attach("thr_a", "planner"); f.attach("thr_b", "planner");
    f.db.prepare("UPDATE task_plans SET author_thread=NULL").run();
    await f.ok(LEAD, { action: "select_planner", key: f.task.key, plannerThreadId: "thr_b", reason: "It wrote the plan" });
    expect(f.events("planner_selected")).toHaveLength(1);
    expect((await f.call("getStaffing", { taskId: f.task.id })).plannerThread).toBe("thr_b");
  });
});

describe("outcome on Done", () => {
  it("appends a versioned outcome per started role with cost, card-wide review rounds and unavailable defects, then reconciles late cost", async () => {
    staffingTimeouts.outcomeRecheckMs = 0;
    const f = fixture();
    await f.ready();
    await f.agreeOn("standard");
    await f.sweep();
    f.world.cost = null;
    f.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(f.task.id);
    await f.sweep();
    let outcomes = (await f.call("getStaffing", { taskId: f.task.id })).outcomes;
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ version: 1, data: { role: "executor", profileKey: "standard", actual: { modelId: "model-a" }, cost: { usd: null }, reviewRounds: { scope: "card" }, defects: { unavailable: true } } });
    f.world.cost = 2.25;
    await f.sweep();
    outcomes = (await f.call("getStaffing", { taskId: f.task.id })).outcomes;
    expect(outcomes.map((row: { version: number }) => row.version)).toEqual([1, 2]);
    expect(outcomes[1].data.cost).toMatchObject({ usd: 2.25, partial: false });
    await f.sweep();
    expect((await f.call("getStaffing", { taskId: f.task.id })).outcomes).toHaveLength(2);
  });
});

describe("reading and history", () => {
  it("shows the round in human and JSON reads, with the profile Spawn Gate actually used", async () => {
    const f = fixture();
    await f.ready();
    await f.agreeOn("standard");
    await f.sweep();
    const human = await f.run(["staffing", "show", f.task.key]);
    expect(human).toMatchObject({ exitCode: 0 });
    expect(human.stdout).toMatch(/executor \[r\d+\] started: lead standard, planner standard → standard \(match by Work Board\) · started thr_child with codex\/model-a high \(tier medium\)/);
    const json = JSON.parse((await f.run(["staffing", "show", f.task.key, "--json"])).stdout);
    expect(json.rounds[0].roles[0].launch).toMatchObject({ providerId: "codex", modelId: "model-a", effort: "high", profileKey: "standard" });
    const log = JSON.parse((await f.run(["staffing", "log", f.task.key, "--json"])).stdout);
    expect(log.rounds[0].events.map((event: { kind: string }) => event.kind)).toEqual(["roles_declared", "proposal", "proposal", "match", "claim", "started"]);
    expect((await f.run(["staffing", "log", f.task.key])).stdout).toMatch(/started\s+Spawn Gate/);
  });

  it("never lets a stored launch tuple influence a proposal, a match or an admission", async () => {
    const f = fixture();
    await f.ready();
    await f.agreeOn("standard");
    await f.sweep();
    // The catalog changes under the same key and drops another: the history keeps what ran, proposals use only the live catalog.
    f.world.profiles = f.world.profiles.filter((profile) => profile.key !== "standard");
    f.world.revision = "rev-2";
    f.db.prepare("UPDATE staffing_rounds SET state='closed'").run();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "qa", reason: "Verification" }] });
    expect((await f.act(LEAD, { action: "propose", key: f.task.key, role: "qa", profile: "standard", reason: "Same as before", inputs: INPUTS })).text).toMatch(/not in the catalog/);
    const claimGate = f.db.prepare<[], any>("SELECT provider_id FROM staffing_launches").get();
    expect(claimGate).toMatchObject({ provider_id: "codex" });
  });
});
