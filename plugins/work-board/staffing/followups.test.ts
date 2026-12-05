import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, fixtures, INPUTS, LEAD, MANAGER, OTHER, PLANNER, rpcError } from "./fixture";
import { staffingTimeouts } from "./service";
import { queueNotice } from "./notices";

afterEach(async () => { staffingTimeouts.outcomeRecheckMs = 15 * 60_000; vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
const DAY = 24 * 60 * 60_000;
const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
const rows = (f: ReturnType<typeof fixture>) => f.db.prepare<[], any>("SELECT kind, recipient, state FROM staffing_notices ORDER BY kind, recipient").all();
const due = (f: ReturnType<typeof fixture>) => f.db.prepare("UPDATE staffing_notices SET next_at='2000-01-01T00:00:00.000Z' WHERE state='pending' AND next_at IS NOT NULL").run();
const proposalText = /lead's profile proposal/;

/** A Done card with a started launch, and optionally an outcome already read for it. */
function launch(f: ReturnType<typeof fixture>, index: number, options: { age: number; outcome?: "final" | "partial" }) {
  const task = f.card(`Done ${index}`, "todo");
  f.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(task.id);
  const attemptId = `att-${index}`;
  f.db.prepare("INSERT INTO staffing_launches(attempt_id, task_id, round_id, role, kind, profile_key, thread_id, tier, provider_id, model_id, effort, attachment, created_at) VALUES (?, ?, 'round', 'executor', 'automatic', 'standard', ?, 'medium', 'codex', 'model-a', 'high', 'confirmed', ?)")
    .run(attemptId, task.id, `thr_child_${index}`, iso(options.age));
  if (options.outcome) {
    const cost = options.outcome === "final" ? { usd: 1, partial: false } : { usd: 1, partial: true };
    f.db.prepare("INSERT INTO staffing_outcomes(attempt_id, task_id, version, data, created_at) VALUES (?, ?, 1, ?, ?)").run(attemptId, task.id, JSON.stringify({ cost }), iso(options.age));
  }
  return { task, attemptId };
}
const outcomeCount = (f: ReturnType<typeof fixture>, attemptId: string) => (f.db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM staffing_outcomes WHERE attempt_id=?").get(attemptId))!.n;

describe("outcome sweep eligibility", () => {
  it("gives a newer Done launch its outcome behind 20 older final rows and 20 older expired ones, reading only what is eligible", async () => {
    const f = fixture();
    await f.ready();
    for (let i = 0; i < 20; i++) launch(f, i, { age: 30 * DAY + i, outcome: "final" });
    for (let i = 20; i < 40; i++) launch(f, i, { age: 20 * DAY + i, outcome: "partial" });
    const fresh = launch(f, 99, { age: 60_000 });
    await f.sweep();
    expect(outcomeCount(f, fresh.attemptId)).toBe(1);
    expect(f.world.costCalls).toEqual(["thr_child_99"]);
  });

  it("lets unchanged partial readings take turns, so new observations are never crowded out and nothing is read twice in a window", async () => {
    const f = fixture();
    await f.ready();
    f.world.costPartial = true; f.world.cost = 1;
    const partial = Array.from({ length: 30 }, (_, i) => launch(f, i, { age: 60_000 * (i + 1), outcome: "partial" }));
    const fresh = launch(f, 99, { age: 10_000 });
    await f.sweep();
    expect(outcomeCount(f, fresh.attemptId)).toBe(1);
    expect(f.world.costCalls).toHaveLength(20);
    expect(f.world.costCalls[0]).toBe("thr_child_99");
    await f.sweep();
    // The first 19 are within their wait: the other 11 are read now, and every partial row has been looked at exactly once.
    expect(f.world.costCalls).toHaveLength(31);
    expect(new Set(f.world.costCalls).size).toBe(31);
    expect(partial.every(({ attemptId }) => f.db.prepare<[string], { c: string | null }>("SELECT outcome_checked_at AS c FROM staffing_launches WHERE attempt_id=?").get(attemptId)!.c !== null)).toBe(true);
    // An unchanged reading adds no version and no event.
    expect(partial.every(({ attemptId }) => outcomeCount(f, attemptId) === 1)).toBe(true);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_events WHERE kind IN ('outcome','outcome_update')").get()).toEqual({ n: 1 });
    // A new observation arriving later still goes first, and a changed reading is a new version.
    const late = launch(f, 100, { age: 5_000 });
    staffingTimeouts.outcomeRecheckMs = 0;
    f.world.cost = 2;
    await f.sweep();
    expect(f.world.costCalls[31]).toBe("thr_child_100");
    expect(outcomeCount(f, late.attemptId)).toBe(1);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_outcomes WHERE version=2").get()).toEqual({ n: 19 });
  });

  it("stops reading a launch when its reading is final or its window has passed", async () => {
    const f = fixture();
    await f.ready();
    const done = launch(f, 1, { age: 60_000 });
    await f.sweep();
    expect(outcomeCount(f, done.attemptId)).toBe(1);
    await f.sweep(); await f.sweep();
    expect(f.world.costCalls).toEqual(["thr_child_1"]);
    const old = launch(f, 2, { age: 4 * DAY, outcome: "partial" });
    staffingTimeouts.outcomeRecheckMs = 0;
    await f.sweep();
    expect(f.world.costCalls).toEqual(["thr_child_1"]);
    expect(outcomeCount(f, old.attemptId)).toBe(1);
  });
});

describe("manual start before any attempt", () => {
  const request = { action: "emergency", role: "executor", reason: "The catalog cannot be read", providerId: "codex", modelId: "model-a", effort: "high", inputs: INPUTS };
  const declared = async (f: ReturnType<typeof fixture>) => {
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Implementation" }] });
  };

  it("starts by hand with an explicit tuple after a real failed catalog read, with no prior start", async () => {
    const f = fixture();
    await declared(f);
    f.world.catalogFail = rpcError("handler_error", "catalog unavailable");
    expect((await f.act(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "x", inputs: INPUTS })).text).toMatch(/catalog could not be read/);
    expect(f.attempts()).toHaveLength(0);
    const text = await f.ok(LEAD, { ...request, key: f.task.key });
    expect(text).toMatch(/started thr_child/);
    expect(f.world.calls.map((call) => call.method)).toEqual(["staffing.emergency.start.v1"]);
    expect(JSON.parse(f.attempts()[0].binding)).toMatchObject({ kind: "emergency", actorThreadId: LEAD, selection: { kind: "explicit", providerId: "codex", modelId: "model-a", effort: "high" } });
    expect(f.events("emergency_requested")[0]!.data).toMatchObject({ previous: "catalog_unavailable", acting: false });
  });

  it("also allows it when the catalog has no usable profile, and refuses while the catalog is fine", async () => {
    const f = fixture();
    await declared(f);
    expect((await f.act(LEAD, { ...request, key: f.task.key })).text).toMatch(/neither applies/);
    f.world.profiles = f.world.profiles.map((profile) => ({ ...profile, status: "invalid" as const }));
    await f.ok(LEAD, { ...request, key: f.task.key });
    expect(f.events("emergency_requested")[0]!.data).toMatchObject({ previous: "catalog_invalid" });
  });

  it("keeps verified authority, every gate, role occupancy and the unresolved-attempt fence", async () => {
    const f = fixture();
    await declared(f);
    f.world.catalogFail = rpcError("handler_error", "down");
    for (const caller of [PLANNER, OTHER, MANAGER]) expect((await f.act(caller, { ...request, key: f.task.key })).refused, caller).toBe(true);
    f.plan("in_review");
    expect((await f.act(LEAD, { ...request, key: f.task.key })).text).toMatch(/plan_not_approved/);
    f.plan();
    f.attach("thr_existing", "executor");
    expect((await f.act(LEAD, { ...request, key: f.task.key })).text).toMatch(/role_filled/);
    f.db.prepare("DELETE FROM task_threads WHERE thread_id='thr_existing'").run();
    // An earlier launch whose outcome is not known blocks a second one, catalog or not.
    f.world.answer = () => { throw rpcError("transport_error", "lost"); };
    await f.ok(LEAD, { ...request, key: f.task.key });
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["in_progress"]);
    expect((await f.act(LEAD, { ...request, key: f.task.key })).text).toMatch(/already in flight/);
    f.db.prepare("UPDATE staffing_attempts SET state='unknown'").run();
    expect((await f.act(LEAD, { ...request, key: f.task.key })).text).toMatch(/unknown outcome/);
    expect(f.attempts()).toHaveLength(1);
  });

  it("lets the manager act only while the lead slot is empty", async () => {
    const f = fixture();
    await declared(f);
    f.world.catalogFail = rpcError("handler_error", "down");
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    await f.ok(MANAGER, { ...request, key: f.task.key });
    expect(f.events("emergency_requested")[0]!.data).toMatchObject({ acting: true });
  });
});

describe("reminders follow who owns the step now", () => {
  const declared = async (f: ReturnType<typeof fixture>) => {
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    await f.sweep();
    expect(rows(f).map((row) => `${row.kind}:${row.recipient}:${row.state}`)).toEqual([`lead_proposal:${LEAD}:pending`, `planner_proposal:${PLANNER}:pending`]);
  };
  const replaceLead = (f: ReturnType<typeof fixture>, next: string) => {
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    f.attach(next, "lead");
  };

  it("cancels the old lead's reminder on reassignment and tells only the new lead", async () => {
    const f = fixture();
    await declared(f);
    replaceLead(f, "thr_lead2");
    await f.sweep();
    // The same reminder moves to the new lead: one identity, one row.
    expect(rows(f).map((row) => `${row.kind}:${row.recipient}:${row.state}`)).toEqual(["lead_proposal:thr_lead2:pending", `planner_proposal:${PLANNER}:pending`]);
    due(f);
    await f.sweep(); await f.sweep();
    expect(f.sentTo(LEAD)).toEqual([]);
    expect(f.sentTo("thr_lead2").filter((text) => proposalText.test(text))).toHaveLength(1);
    expect(f.sentTo("thr_lead2")).toHaveLength(1);
    expect(f.sentTo(PLANNER)).toHaveLength(1);
    // The reminder was delivered: the old lead owning the step again is not reminded a second time.
    replaceLead(f, LEAD);
    f.db.prepare("DELETE FROM task_threads WHERE thread_id='thr_lead2'").run();
    await f.sweep();
    due(f);
    await f.sweep(); await f.sweep();
    expect(f.sentTo(LEAD).filter((text) => proposalText.test(text))).toHaveLength(0);
  });

  it("moves the planner reminder to the newly bound planner, and tells the manager nothing while no planner can be bound", async () => {
    const f = fixture();
    await declared(f);
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(PLANNER);
    f.attach("thr_planner2", "planner");
    f.db.prepare("UPDATE task_plans SET author_thread='thr_planner2'").run();
    await f.sweep();
    expect(rows(f).filter((row) => row.kind === "planner_proposal").map((row) => `${row.recipient}:${row.state}`)).toEqual(["thr_planner2:pending"]);
    due(f);
    await f.sweep(); await f.sweep();
    expect(f.sentTo(PLANNER)).toEqual([]);
    expect(f.sentTo("thr_planner2")).toHaveLength(1);

    const g = fixture();
    g.plan(); g.attach(LEAD, "lead"); await g.service.sweep(); await g.enable();
    await g.ok(LEAD, { action: "declare", key: g.task.key, roles: [{ role: "executor", reason: "Work" }] });
    await g.sweep();
    expect(rows(g).find((row) => row.kind === "setup")).toBeUndefined();
    expect(g.db.prepare("SELECT reason FROM staffing_reminder_decisions WHERE kind='setup'").all()).toEqual([{ reason: "suppressed_no_planner" }]);
    g.attach(PLANNER, "planner");
    await g.sweep();
    expect(rows(g).find((row) => row.kind === "setup")).toBeUndefined();
    expect(rows(g).find((row) => row.kind === "planner_proposal")).toMatchObject({ recipient: PLANNER, state: "pending" });
  });

  it.each([
    ["the card closes", (f: ReturnType<typeof fixture>) => { f.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(f.task.id); }],
    ["the card is archived", (f: ReturnType<typeof fixture>) => { f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), f.task.id); }],
    ["staffing is turned off", (f: ReturnType<typeof fixture>) => f.call("updateStaffingSetting", { projectId: f.project.id, enabled: false })],
  ])("cancels every pending reminder when %s, and sends nothing", async (_name, change) => {
    const f = fixture();
    await declared(f);
    await change(f);
    await f.sweep();
    expect(rows(f).map((row) => row.state)).toEqual(["canceled", "canceled"]);
    due(f);
    await f.sweep(); await f.sweep();
    expect(f.sentTo(LEAD)).toEqual([]);
    expect(f.sentTo(PLANNER)).toEqual([]);
  });

  it("keeps a one-time notice about a launch outcome when staffing is turned off", async () => {
    const f = fixture();
    await f.ready();
    queueNotice(f.db, { projectId: f.project.id, taskId: f.task.id, taskKey: f.task.key, kind: "refusal", ref: { roundId: "r", role: "executor" }, dedupKey: "refusal:att:x", recipient: LEAD, text: "Spawn Gate refused the staffing start (profile_invalid).", delayMs: 3_600_000 });
    await f.call("updateStaffingSetting", { projectId: f.project.id, enabled: false });
    await f.sweep();
    expect(rows(f)).toEqual([{ kind: "refusal", recipient: LEAD, state: "pending" }]);
    due(f);
    await f.sweep();
    expect(f.sentTo(LEAD)).toHaveLength(1);
  });

  it("withholds a reminder whose owner changed while the host was being asked", async () => {
    const f = fixture();
    await declared(f);
    due(f);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered: () => void = () => {};
    const reached = new Promise<void>((resolve) => { entered = resolve; });
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      entered();
      await gate;
      return { id: threadId, status: "idle", archivedAt: null, deletedAt: null, parentThreadId: null, projectId: "proj_example", title: "t" } as never;
    });
    const pass = f.sweep();
    await reached;
    replaceLead(f, "thr_lead2");
    release();
    await pass;
    expect(f.sentTo(LEAD)).toEqual([]);
    expect(rows(f).find((row) => row.kind === "lead_proposal" && row.recipient === LEAD)).toMatchObject({ state: "canceled" });
  });
});
