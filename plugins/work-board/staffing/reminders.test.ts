import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, fixtures, LEAD, MANAGER, PLANNER } from "./fixture";

afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });
type F = ReturnType<typeof fixture>;
const later = (ms = 1000) => new Date(Date.now() + ms).toISOString();
const due = (f: F) => f.db.prepare("UPDATE staffing_notices SET next_at='2000-01-01T00:00:00.000Z' WHERE state='pending'").run();
const notices = (f: F) => f.db.prepare<[], any>("SELECT kind, recipient, state, dedup_key FROM staffing_notices ORDER BY created_at, kind").all();
const decisions = (f: F) => f.db.prepare<[], any>("SELECT kind, role, identity, reason, decided_at FROM staffing_reminder_decisions ORDER BY kind, role").all();
const since = (f: F) => f.db.prepare<[string], any>("SELECT enabled_since FROM staffing_projects WHERE project_id=?").get(f.project.id)?.enabled_since ?? null;
const declareTexts = (f: F, thread: string) => f.sentTo(thread).filter((text) => /not declared/.test(text));
/** A project with a lead and an approved plan from before staffing is turned on. */
async function oldCard(f: F) { await f.service.sweep(); f.plan(); f.attach(LEAD, "lead"); f.attach(PLANNER, "planner"); await f.enable(); }

describe("declaration reminders", () => {
  it("sends nothing for cards approved before staffing was enabled, however often it sweeps, and records why once", async () => {
    const f = fixture();
    await oldCard(f);
    await f.sweep();
    const first = decisions(f);
    expect(first).toEqual([expect.objectContaining({ kind: "declare", role: "", reason: "suppressed_pre_enable" })]);
    const writes = () => (f.db.prepare<[], any>("SELECT total_changes() AS n").get()).n as number;
    const before = writes();
    await f.sweep(); await f.sweep();
    expect(writes()).toBe(before);
    expect(decisions(f)).toEqual(first);
    due(f); await f.sweep();
    expect(notices(f)).toEqual([]);
    expect(f.threads.requests.filter((request) => request.threadId === LEAD || request.threadId === MANAGER)).toEqual([]);
  });

  it("reminds the lead exactly once for an approval made after enabling, and not again for a new lead or manager", async () => {
    const f = fixture();
    await oldCard(f);
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ kind: "declare", recipient: LEAD, state: "pending", dedup_key: `declare:${f.task.id}:0` })]);
    expect(decisions(f)).toEqual([expect.objectContaining({ kind: "declare", reason: "queued" })]);
    // Waiting for its time, an unchanged reminder writes nothing on another sweep.
    const writes = () => (f.db.prepare<[], any>("SELECT total_changes() AS n").get()).n as number;
    const waiting = writes();
    await f.sweep(); await f.sweep();
    expect(writes()).toBe(waiting);
    due(f);
    await f.sweep(); await f.sweep();
    expect(declareTexts(f, LEAD)).toHaveLength(1);
    expect(decisions(f)).toEqual([expect.objectContaining({ kind: "declare", reason: "sent" })]);
    // A new lead and a new manager do not resend it.
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    f.attach("thr_lead2", "lead");
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager2'").run();
    await f.sweep(); due(f); await f.sweep(); await f.sweep();
    expect(notices(f)).toHaveLength(1);
    expect(declareTexts(f, "thr_lead2")).toEqual([]);
    expect(declareTexts(f, "thr_manager2")).toEqual([]);
    expect(decisions(f)).toHaveLength(1);
  });

  it("moves a waiting reminder to the new lead instead of queuing a second one", async () => {
    const f = fixture();
    await oldCard(f);
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep();
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    f.attach("thr_lead2", "lead");
    await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ recipient: "thr_lead2", state: "pending" })]);
    due(f); await f.sweep(); await f.sweep();
    expect(declareTexts(f, "thr_lead2")).toHaveLength(1);
    expect(declareTexts(f, LEAD)).toEqual([]);
  });

  it("tells nobody when the card has no lead, not even the manager, and schedules one reminder when a lead appears", async () => {
    const f = fixture();
    await f.service.sweep(); f.attach(PLANNER, "planner"); await f.enable();
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep(); await f.sweep();
    expect(notices(f)).toEqual([]);
    expect(decisions(f)).toEqual([expect.objectContaining({ kind: "declare", reason: "suppressed_no_lead" })]);
    f.attach(LEAD, "lead");
    await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ recipient: LEAD, state: "pending" })]);
    expect(decisions(f)).toEqual([expect.objectContaining({ reason: "queued" })]);
  });

  it("does not queue for a lead the host cannot reach, and queues once it can", async () => {
    const f = fixture();
    await oldCard(f);
    f.plan("approved", f.task.id, PLANNER, later());
    let reachable = false;
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle", archivedAt: reachable ? null : "2026-01-01T00:00:00.000Z", deletedAt: null, parentThreadId: null, projectId: "proj_example", title: "t" }) as never);
    await f.sweep(); await f.sweep();
    expect(notices(f)).toEqual([]);
    expect(decisions(f)).toEqual([expect.objectContaining({ reason: "suppressed_lead_unreachable" })]);
    reachable = true;
    await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ recipient: LEAD, state: "pending" })]);
  });

  it("treats a delivered legacy recipient-keyed reminder as the same reminder", async () => {
    const f = fixture();
    await oldCard(f);
    f.db.prepare("INSERT INTO staffing_notices(notice_id, project_id, task_id, task_key, setter, kind, ref, text, dedup_key, recipient, state, created_at) VALUES ('n1', ?, ?, ?, 'Work Board', 'declare', '{\"scopeEpoch\":0}', 't', ?, ?, 'sent', ?)")
      .run(f.project.id, f.task.id, f.task.key, `declare:${f.task.id}:0:thr_old_manager`, "thr_old_manager", new Date().toISOString());
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep(); await f.sweep();
    expect(notices(f)).toHaveLength(1);
    // An uncertain one counts too.
    f.db.prepare("UPDATE staffing_notices SET state='unknown'").run();
    await f.sweep();
    expect(notices(f)).toHaveLength(1);
  });

  it("starts a new reminder for a new scope, and cancels one whose approval was withdrawn or whose staffing was turned off", async () => {
    const f = fixture();
    await oldCard(f);
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep();
    f.db.prepare("UPDATE task_plans SET state='changes_requested'").run();
    await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ state: "canceled" })]);
    f.plan("approved", f.task.id, PLANNER, later(2000));
    await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ state: "pending" })]);
    await f.call("updateStaffingSetting", { projectId: f.project.id, enabled: false });
    await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ state: "canceled" })]);
  });
});

describe("the enabled boundary", () => {
  it("is set by a real off-to-on change, kept by a repeat, cleared by off, and null after an upgrade", async () => {
    const f = fixture();
    await f.service.sweep();
    expect(since(f)).toBeNull();
    await f.enable();
    const first = since(f);
    expect(first).toMatch(/^\d{4}-/);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.enable();
    expect(since(f)).toBe(first);
    await f.call("updateStaffingSetting", { projectId: f.project.id, enabled: false });
    expect(since(f)).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.enable();
    expect(since(f)! > first!).toBe(true);
    // A project that was already on when the column was added stays quiet until it is turned off and on.
    f.db.prepare("UPDATE staffing_projects SET enabled_since=NULL").run();
    f.attach(LEAD, "lead");
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep();
    expect(notices(f)).toEqual([]);
    expect(decisions(f)).toEqual([expect.objectContaining({ reason: "suppressed_no_boundary" })]);
  });

  it("reminds a card whose plan was approved again after enabling, once", async () => {
    const f = fixture();
    await oldCard(f);
    await f.sweep();
    expect(notices(f)).toEqual([]);
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep();
    due(f); await f.sweep(); await f.sweep();
    f.plan("approved", f.task.id, PLANNER, later(3000));
    await f.sweep(); await f.sweep();
    expect(notices(f)).toHaveLength(1);
    expect(declareTexts(f, LEAD)).toHaveLength(1);
  });
});

describe("routing without a manager fallback", () => {
  it("queues no lead proposal, mismatch or planner notice for a card without a lead, and no manager setup notice", async () => {
    const f = fixture();
    await f.service.sweep(); f.plan(); f.attach(LEAD, "lead"); await f.enable();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    await f.sweep(); await f.sweep();
    expect(notices(f)).toEqual([]);
    expect(decisions(f).map((row) => `${row.kind}:${row.role}:${row.reason}`)).toEqual(["lead_proposal:executor:suppressed_no_lead", "setup:executor:suppressed_no_planner"]);
    expect(f.threads.requests.filter((request) => request.threadId === MANAGER)).toEqual([]);
  });

  it("tells nobody of a refused automatic start when there is no lead, and records it", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId) => ({ attemptId, status: "refused", reasonCode: "profile_invalid", message: "Gone." }) as never;
    await f.agreeOn("standard");
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    await f.sweep(); await f.sweep();
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM staffing_notices WHERE kind='refusal'").get()).toEqual({ n: 0 });
    expect(decisions(f).map((row) => `${row.kind}:${row.role}:${row.reason}`)).toContain("refusal:executor:suppressed_no_lead");
  });
});

describe("an uncertain or legacy delivery keeps its identity", () => {
  it("keeps an unconfirmed delivery as consumed after an hour, across a new lead and manager", async () => {
    const f = fixture();
    await oldCard(f);
    f.plan("approved", f.task.id, PLANNER, later());
    await f.sweep();
    due(f); await f.sweep();
    // The host never confirmed it: after an hour the row is shown on the card as unconfirmed (the staffing table is not cardless, so it is never canceled).
    f.db.prepare("UPDATE staffing_notices SET state='unknown_on_card', recipient='thr_silent'").run();
    await f.sweep(); await f.sweep();
    expect(notices(f)).toEqual([expect.objectContaining({ state: "unknown_on_card" })]);
    expect(decisions(f)).toEqual([expect.objectContaining({ reason: "ambiguous" })]);
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(LEAD);
    f.attach("thr_lead2", "lead");
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager2'").run();
    await f.sweep(); due(f); await f.sweep(); await f.sweep();
    expect(notices(f)).toHaveLength(1);
    expect(f.threads.requests.filter((request) => request.threadId === "thr_lead2" || request.threadId === "thr_manager2")).toEqual([]);
  });

  it.each(["sent", "unknown"])("treats a %s recipient-keyed lead proposal reminder as already delivered", async (state) => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    await f.sweep();
    f.db.prepare("DELETE FROM staffing_notices WHERE kind='lead_proposal'").run();
    const round = f.db.prepare<[], any>("SELECT id FROM staffing_rounds").get().id;
    f.db.prepare("INSERT INTO staffing_notices(notice_id, project_id, task_id, task_key, setter, kind, ref, text, dedup_key, recipient, state, created_at) VALUES ('n_old', ?, ?, ?, 'Work Board', 'lead_proposal', '{}', 't', ?, 'thr_old_manager', ?, ?)")
      .run(f.project.id, f.task.id, f.task.key, `lead_proposal:${round}:executor:thr_old_manager`, state, new Date().toISOString());
    await f.sweep(); await f.sweep();
    expect(notices(f).filter((row) => row.kind === "lead_proposal").map((row) => row.recipient)).toEqual(["thr_old_manager"]);
  });

  it.each(["sent", "unknown"])("treats a %s recipient-keyed mismatch reminder as already delivered", async (state) => {
    const f = fixture();
    await f.ready();
    await f.ok(LEAD, { action: "declare", key: f.task.key, roles: [{ role: "executor", reason: "Work" }] });
    await f.ok(LEAD, { action: "propose", key: f.task.key, role: "executor", profile: "light", reason: "Small", inputs: { task: "Implement the example change" } });
    await f.ok(PLANNER, { action: "propose", key: f.task.key, role: "executor", profile: "standard", reason: "Shared code" });
    await f.sweep();
    f.db.prepare("DELETE FROM staffing_notices").run();
    const round = f.db.prepare<[], any>("SELECT id FROM staffing_rounds").get().id;
    const revision = f.db.prepare<[], any>("SELECT revision FROM staffing_roles").get().revision;
    f.db.prepare("INSERT INTO staffing_notices(notice_id, project_id, task_id, task_key, setter, kind, ref, text, dedup_key, recipient, state, created_at) VALUES ('n_old', ?, ?, ?, 'Work Board', 'mismatch', '{}', 't', ?, 'thr_old_lead', ?, ?)")
      .run(f.project.id, f.task.id, f.task.key, `mismatch:${round}:executor:${revision}:thr_old_lead`, state, new Date().toISOString());
    await f.sweep(); await f.sweep();
    expect(notices(f).map((row) => row.recipient)).toEqual(["thr_old_lead"]);
  });
});

describe("retained manager incidents", () => {
  const unknownOutcome = (f: F) => { f.world.answer = (attemptId) => ({ attemptId, status: "unknown", message: "The launch may have started." }) as never; };
  it("tells the configured manager once per attempt, whoever the manager becomes, and writes no row without one", async () => {
    const f = fixture();
    await f.ready();
    unknownOutcome(f);
    await f.agreeOn("standard");
    await f.sweep(); await f.sweep();
    const attemptId = f.attempts()[0].attempt_id;
    expect(notices(f).filter((row) => row.kind === "unknown").map((row) => row.recipient)).toEqual([MANAGER]);
    f.db.prepare("UPDATE attention_manager SET manager='thr_manager2'").run();
    f.service.settleOutcome(attemptId, { attemptId, status: "unknown", message: "Still unknown." } as never);
    await f.sweep();
    expect(notices(f).filter((row) => row.kind === "unknown")).toHaveLength(1);

    const g = fixture();
    await g.ready();
    g.db.prepare("DELETE FROM attention_manager").run();
    unknownOutcome(g);
    await g.agreeOn("standard");
    await g.sweep(); await g.sweep();
    expect(notices(g).filter((row) => row.kind === "unknown")).toEqual([]);
    expect(decisions(g).find((row) => row.kind === "unknown")).toMatchObject({ role: "executor", reason: "suppressed_no_manager" });
  });

  it("keeps the held manual start and the confirmed emergency start for the manager, and the card record without one", async () => {
    const f = fixture();
    await f.ready();
    f.world.answer = (attemptId, method) => (method === "staffing.start.v1" ? ({ attemptId, status: "refused", reasonCode: "profile_invalid", message: "Gone." }) as never : f.started(attemptId, "thr_manual"));
    await f.agreeOn("standard");
    await f.sweep();
    f.db.prepare("DELETE FROM attention_manager").run();
    f.world.gateInstalled = false;
    const request = { action: "emergency", key: f.task.key, role: "executor", reason: "The catalog entry is broken and cannot be fixed quickly", profile: "light" };
    expect((await f.act(LEAD, request)).text).toMatch(/not reachable/);
    await f.sweep();
    expect(notices(f).filter((row) => row.dedup_key.startsWith("offline:"))).toEqual([]);
    expect(f.attempts().map((attempt) => attempt.state)).toEqual(["refused", "offline_held"]);
    expect(decisions(f).find((row) => row.kind === "refusal")).toMatchObject({ identity: expect.stringMatching(/^offline:/), reason: "suppressed_no_manager" });
    // The manager comes back and Spawn Gate answers: the confirmed emergency start is told once.
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL) ON CONFLICT(tracker_id) DO UPDATE SET manager=excluded.manager").run(f.project.id, MANAGER, new Date().toISOString());
    f.world.gateInstalled = true;
    expect((await f.act(LEAD, request)).refused).toBe(false);
    await f.sweep(); await f.sweep();
    expect(notices(f).filter((row) => row.kind === "emergency").map((row) => row.recipient)).toEqual([MANAGER]);
  });
});
