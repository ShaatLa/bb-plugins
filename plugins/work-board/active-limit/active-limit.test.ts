import { afterEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { MANAGER } from "../attention/fixtures";
import { bbCli, resetCapacityCache } from "../queue/capacity";
import { sweepStartQueues } from "../queue/start-queue";
import { createPlanStore } from "../plans/store";
import { expireDuePauses } from "../pause/store";
import { registerDelegation } from "../delegate";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { inspectAdmission } from "./admission";
import { computeOccupancy, type CardWork } from "./occupancy";
import { getLimit, listAudit } from "./store";
import { sweepActiveLimits } from "./index";
import { activeThread, stubTurns } from "./focus-fixture";
import { WAITING_ON_OWNER } from "../db/waiting-on-owner";

afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof baseFixture>;
/** The host answers every thread read with an idle, available session. */
const hostIdle = (f: F) => f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle" } as never)));
/** A project whose cards launch through Work Board's own paths (Spawn Gate absent), with the delegation RPCs registered. */
const fixture = () => { const f = baseFixture(); f.world.installed = false; hostIdle(f); registerDelegation(f.bb, f.store); return f; };

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const setLimit = async (f: F, limit: number | null) => {
  const { revision } = getLimit(f.db, f.tracker.id);
  const result = await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit, expectedRevision: revision });
  expect(result.status).toBe("saved");
};
/** A card with a current lead session; `status` follows the card, the session itself is idle. */
const withLead = (f: F, title: string, status: "in_progress" | "in_review" | "in_testing" | "todo" = "in_progress", threadId = `thr_lead_${title.toLowerCase()}`) => {
  const task = f.card(title, status);
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId, presetName: "Attached", title: threadId, liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, threadId);
  return { task, threadId };
};
const keys = (f: F, facts?: Map<string, CardWork>, verified = true) => computeOccupancy(f.db, f.tracker.id, facts, verified).holders.map((holder) => holder.key);
const idle = (): CardWork => ({ working: false, interaction: false, inactive: new Set(), complete: true });
/** The start-queue reminders the manager was actually sent. */
const startReminders = (f: F) => f.threads.requests.filter((request: { threadId: string; text: string }) => request.threadId === MANAGER && /start queue/.test(request.text)).length;
const audit = (f: F) => listAudit(f.db, f.tracker.id, 100).reverse();
/** What the owner sees for a card in the active-card limit view: a launch still held (`reserved` or `unknown`) shows as a reservation; a settled one (attached to its session or released) does not. */
const holder = async (f: F, task: { id: string }) => (await f.call("getActiveCardLimit", { projectId: f.tracker.id })).holders.find((entry: { taskId: string }) => entry.taskId === task.id);
const reservation = async (f: F, task: { id: string }) => { const entry = await holder(f, task); return entry?.reservation ? { state: entry.reservation as string, id: entry.reservationId as string } : null; };
describe("what holds a slot", () => {
  it("keeps an idle lead for an optional unread Overview while preserving owner waits", () => {
    const f = fixture();
    const { task } = withLead(f, "Overview");
    f.db.prepare("UPDATE projects SET overview='on', require_recap_approval='off' WHERE id=?").run(f.tracker.id);
    f.db.prepare("INSERT INTO task_plans(task_id, version, body, state, updated_at, author_kind, author_name, approved_version, recap_body, recap_revision) VALUES (?, 1, 'Plan', 'approved', ?, 'agent', 'Agent', 1, 'Overview', 1)").run(task.id, new Date().toISOString());
    const waiting = () => f.db.prepare(`SELECT t.id FROM tasks t WHERE t.id=? AND ${WAITING_ON_OWNER}`).get(task.id);
    expect(waiting()).toBeTruthy();
    expect(computeOccupancy(f.db, f.tracker.id, new Map([[task.id, idle()]])).holders.map(h => h.reasons)).toEqual([["lead"]]);
    expect(computeOccupancy(f.db, f.tracker.id).holders.map(h => h.reasons)).toEqual([["lead"]]);
    expect(computeOccupancy(f.db, f.tracker.id, new Map([[task.id, { ...idle(), complete: false }]])).holders.map(h => h.reasons)).toEqual([["lead"]]);
    expect(computeOccupancy(f.db, f.tracker.id, new Map([[task.id, { ...idle(), valid: () => false }]])).holders.map(h => h.reasons)).toEqual([["lead"]]);
    f.db.prepare("UPDATE projects SET require_recap_approval='on' WHERE id=?").run(f.tracker.id);
    expect(keys(f, new Map([[task.id, idle()]]))).toEqual([]);
    f.db.prepare("UPDATE projects SET require_recap_approval='off' WHERE id=?").run(f.tracker.id);
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_recap', ?, ?)").run(task.id, JSON.stringify({ id: 'q_recap', kind: 'decision', status: 'open', createdAt: new Date().toISOString() }));
    expect(keys(f, new Map([[task.id, idle()]]))).toEqual([]);
  });
  it("keeps existing question and blocking Overview waits", () => {
    const f = fixture();
    const { task } = withLead(f, "Blocking");
    f.db.prepare("UPDATE projects SET overview='on', require_recap_approval='on' WHERE id=?").run(f.tracker.id);
    f.db.prepare("INSERT INTO task_plans(task_id, version, body, state, updated_at, author_kind, author_name, approved_version, recap_body, recap_revision) VALUES (?, 1, 'Plan', 'approved', ?, 'agent', 'Agent', 1, 'Overview', 1)").run(task.id, new Date().toISOString());
    expect(keys(f, new Map([[task.id, idle()]]))).toEqual([]);
    f.db.prepare("UPDATE projects SET require_recap_approval='off' WHERE id=?").run(f.tracker.id);
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_blocking', ?, ?)").run(task.id, JSON.stringify({ id: 'q_blocking', kind: 'decision', status: 'open', createdAt: new Date().toISOString() }));
    expect(keys(f, new Map([[task.id, idle()]]))).toEqual([]);
    expect(f.db.prepare(`SELECT t.id FROM tasks t WHERE t.id=? AND ${WAITING_ON_OWNER}`).get(task.id)).toBeTruthy();
  });
  it("keeps work with an optional Overview across verified and unavailable host facts", async () => {
    const f = fixture();
    const task = f.card("Worker");
    f.db.prepare("UPDATE projects SET overview='on', require_recap_approval='off' WHERE id=?").run(f.tracker.id);
    f.db.prepare("INSERT INTO task_plans(task_id, version, body, state, updated_at, author_kind, author_name, approved_version, recap_body, recap_revision) VALUES (?, 1, 'Plan', 'approved', ?, 'agent', 'Agent', 1, 'Overview', 1)").run(task.id, new Date().toISOString());
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: 'thr_worker', presetName: 'Attached', title: 'Worker', liveStatus: 'working', linkOrigin: 'manual' });
    const reasons = (facts?: Map<string, CardWork>) => computeOccupancy(f.db, f.tracker.id, facts).holders.map(h => h.reasons);
    // A link state alone is never work; only a session positively on the card is.
    expect(reasons()).toEqual([]);
    expect(reasons(new Map([[task.id, { ...idle(), complete: false }]]))).toEqual([]);
    expect(reasons(new Map([[task.id, { ...idle(), working: true, complete: false }]]))).toEqual([['work']]);
    expect(reasons(new Map([[task.id, { ...idle(), working: true, valid: () => false }]]))).toEqual([]);
    f.harness.sdk.stub('threads.list', async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => makeThreadResponse({ id, status: 'active', runtime: { displayStatus: 'active' } })) as never);
    f.harness.sdk.stub('threads.events.list', async () => [] as never);
    f.harness.sdk.stub('threads.interactions.list', async () => [] as never);
    f.harness.sdk.stub('threads.queuedMessages.list', async () => [] as never);
    const { activityService } = await import('../activity');
    const activity = (await activityService(f.bb, f.store).metadata([task.id], true)).get(task.id);
    // The general activity badge keeps its own, wider rule.
    expect(activity).toMatchObject({ sessions: [{ state: 'working', diagnostics: { focusedTaskId: null } }] });
    stubTurns(f.harness, { thr_worker: { card: task.id } });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2_000);
    const { readWorkFacts } = await import('./occupancy');
    const host = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(host.verified).toBe(true);
    expect(host.facts.get(task.id)).toMatchObject({ working: true, complete: true });
    expect(reasons(host.facts as Map<string, CardWork>)).toEqual([['work']]);
  });
  it("keeps an active card's slot through lead transfer and refuses a different card when full", async () => {
    const f = fixture();
    const active = withLead(f, "Active", "in_progress", "thr_active");
    f.store.tasks.updateTaskThreadStatus(f.store.tasks.getTaskThreadByThreadId(active.task.id, active.threadId)!.id, "working");
    f.store.tasks.upsertTaskThread({ taskId: active.task.id, threadId: "thr_new_lead", presetName: "Attached", title: "New", liveStatus: "idle", linkOrigin: "manual" });
    const stale = f.card("Stale");
    f.store.tasks.upsertTaskThread({ taskId: stale.id, threadId: "thr_stale", presetName: "Attached", title: "Stale", liveStatus: "working", linkOrigin: "manual" });
    const other = f.card("Other");
    f.store.tasks.upsertTaskThread({ taskId: other.id, threadId: "thr_other", presetName: "Attached", title: "Other", liveStatus: "idle", linkOrigin: "manual" });
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => makeThreadResponse(id === "thr_active" ? { id, status: "active", runtime: { displayStatus: "active" } } : { id, status: "idle" })) as never);
    f.harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("offline"); });
    const { activityService } = await import("../activity");
    activityService(f.bb, f.store).queued(stale.id, "thr_stale", "q1");
    await setLimit(f, 1);
    await f.call("updateTaskThreadRole", { taskId: active.task.id, threadId: "thr_new_lead", role: "lead", expected: { role: null, historicalLead: false } });
    expect(f.store.tasks.getTaskThreadByThreadId(active.task.id, "thr_new_lead")?.role).toBe("lead");
    await expect(f.call("updateTaskThreadRole", { taskId: other.id, threadId: "thr_other", role: "lead", expected: { role: null, historicalLead: false } })).rejects.toThrow(/^project_active_card_limit:/);
    const { readWorkFacts } = await import("./occupancy");
    const host = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(computeOccupancy(f.db, f.tracker.id, host.facts, host.verified).holders.map(holder => holder.key)).toEqual([active.task.key]);
  });
  it("is off without a limit and counts an idle available lead", () => {
    const f = fixture();
    const { task } = withLead(f, "Planning", "todo");
    expect(inspectAdmission(f.db, task.id).kind).toBe("off");
    expect(keys(f, new Map([[task.id, idle()]]))).toEqual([task.key]);
  });

  it("counts a historically flagged card with a lead and keeps the ordinary exclusions", () => {
    const f = fixture();
    const epic = f.store.tasks.createTask({ projectId: f.tracker.id, title: "Epic", status: "in_progress", type: "epic" });
    f.store.tasks.upsertTaskThread({ taskId: epic.id, threadId: "thr_epic_lead", presetName: "Attached", title: "x", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(epic.id);
    const flagged = withLead(f, "Historically flagged").task;
    f.db.prepare("INSERT INTO task_process_cards(task_id, set_at) VALUES (?,?)").run(flagged.id, new Date().toISOString());
    const closed = withLead(f, "Closed").task;
    f.store.tasks.updateTask(closed.id, { status: "done" });
    const former = withLead(f, "Former", "in_progress", "thr_former");
    f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=?").run(former.task.id);
    const managerOnly = f.card("Manager only");
    f.store.tasks.upsertTaskThread({ taskId: managerOnly.id, threadId: MANAGER, presetName: "Attached", title: "m", liveStatus: "working", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='manager' WHERE task_id=?").run(managerOnly.id);
    f.card("Nobody", "in_progress");
    expect(keys(f)).toEqual([flagged.key]);
  });

  it("releases an idle lead only when owner input is the sole blocker, from a question or from a complete host interaction signal", () => {
    const f = fixture();
    const question = withLead(f, "Question").task;
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q1', ?, ?)").run(question.id, JSON.stringify({ id: "q1", kind: "decision", status: "open", createdAt: new Date().toISOString() }));
    const interaction = withLead(f, "Interaction").task;
    const blocked = withLead(f, "Blocked").task;
    const blocker = f.card("Predecessor", "in_progress");
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(blocked.id, blocker.id);
    const interactionBlocked = withLead(f, "Both").task;
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(interactionBlocked.id, blocker.id);
    const working = withLead(f, "Working").task;
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q2', ?, ?)").run(working.id, JSON.stringify({ id: "q2", kind: "decision", status: "open", createdAt: new Date().toISOString() }));
    const facts = new Map<string, CardWork>([
      [question.id, idle()],
      [interaction.id, { ...idle(), interaction: true }],
      [interactionBlocked.id, { ...idle(), interaction: true }],
      [working.id, { ...idle(), working: true }],
    ]);
    // A dependency-blocked idle lead still counts; a question beside ongoing work does not release; the interaction counts only from a complete read.
    expect(keys(f, facts).sort()).toEqual([blocked.key, interactionBlocked.key, working.key].sort());
    facts.set(interaction.id, { ...idle(), interaction: true, complete: false });
    expect(keys(f, facts)).toContain(interaction.key);
  });

  it("releases a paused card on quiescence but keeps it for a confirmed open delivery PR, and never silently on unknown evidence", () => {
    const f = fixture();
    const pause = (taskId: string) => f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, until, applied) VALUES (?, ?, 'manual', 'manual', 'owner', 'test', ?, ?, 1)").run(`pause_${taskId}`, taskId, new Date().toISOString(), new Date(Date.now() + 3600_000).toISOString());
    const pr = (taskId: string, number: number, owner: string, state: "open" | "merged" | "failed") => {
      const identity = `owner/repo#${number}`;
      f.db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?,?,?)").run(taskId, identity, JSON.stringify({ taskId, role: "delivers", confirmed: true, excluded: false, ...(owner === "related" ? { role: "related" } : {}) }));
      f.db.prepare("INSERT INTO git_pr_snapshots(project_id, identity, payload, error) VALUES (?,?,?,?)").run(f.tracker.id, identity, state === "failed" ? null : JSON.stringify({ state }), state === "failed" ? "refresh failed" : null);
    };
    const quiet = withLead(f, "Quiet"), open = withLead(f, "Open"), merged = withLead(f, "Merged"), unrelated = withLead(f, "Unrelated"), unknown = withLead(f, "Unknown");
    for (const { task } of [quiet, open, merged, unrelated, unknown]) pause(task.id);
    pr(open.task.id, 1, open.threadId, "open");
    pr(merged.task.id, 2, merged.threadId, "merged");
    pr(unrelated.task.id, 3, "related", "open");
    pr(unknown.task.id, 4, unknown.threadId, "failed");
    expect(keys(f).sort()).toEqual([open.task.key, unknown.task.key].sort());
  });

  it("gives a working link no slot without an attributed session, whatever the host read says", () => {
    const f = fixture();
    const task = f.card("Legacy worker");
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", presetName: "Attached", title: "w", liveStatus: "working", linkOrigin: "manual" });
    expect(keys(f, new Map([[task.id, { ...idle(), complete: false }]]), false)).toEqual([]);
    expect(keys(f)).toEqual([]);
    expect(keys(f, new Map([[task.id, idle()]]))).toEqual([]);
    expect(keys(f, new Map([[task.id, { ...idle(), working: true, complete: false }]]), false)).toEqual([task.key]);
  });

  it("counts split siblings separately: nothing but verified provenance could share a slot, and none is recorded", () => {
    const f = fixture();
    const parent = withLead(f, "Parent", "in_progress", "thr_shared");
    const child = f.card("Child", "in_progress", { parentTaskId: parent.task.id });
    f.store.tasks.upsertTaskThread({ taskId: child.id, threadId: "thr_shared", presetName: "Attached", title: "s", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(child.id);
    expect(keys(f)).toEqual([parent.task.key, child.key]);
  });
});

const pause = (f: F, taskId: string, until = new Date(Date.now() + 3600_000).toISOString()) =>
  f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, until, applied) VALUES (?, ?, 'manual', 'manual', 'owner', 'test', ?, ?, 1)").run(`pause_${taskId}`, taskId, new Date().toISOString(), until);
const deliveryLink = (f: F, taskId: string, number: number, payload: Record<string, unknown>, state: "open" | "merged" | "closed" | "failed" | "none") => {
  const identity = `owner/repo#${number}`;
  f.db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?,?,?)").run(taskId, identity, JSON.stringify({ taskId, role: "delivers", confirmed: true, excluded: false, ...payload }));
  if (state !== "none") f.db.prepare("INSERT INTO git_pr_snapshots(project_id, identity, payload, error) VALUES (?,?,?,?)").run(f.tracker.id, identity, state === "failed" ? null : JSON.stringify({ state }), state === "failed" ? "refresh failed" : null);
};

describe("confirmed deliveries", () => {
  it("count only confirmed, unexcluded delivery links; resolved, unrelated and unconfirmed ones do not, and unavailable data does", () => {
    const f = fixture();
    const cards = Object.fromEntries(["open", "merged", "closed", "related", "design", "unconfirmed", "excluded", "unavailable", "nolink"].map((name) => [name, withLead(f, name)]));
    for (const { task } of Object.values(cards)) pause(f, task.id);
    deliveryLink(f, cards.open!.task.id, 1, {}, "open");
    deliveryLink(f, cards.merged!.task.id, 2, {}, "merged");
    deliveryLink(f, cards.closed!.task.id, 3, {}, "closed");
    deliveryLink(f, cards.related!.task.id, 4, { role: "related" }, "open");
    deliveryLink(f, cards.design!.task.id, 5, { role: "design" }, "open");
    deliveryLink(f, cards.unconfirmed!.task.id, 6, { confirmed: false }, "open");
    deliveryLink(f, cards.excluded!.task.id, 7, { excluded: true }, "open");
    deliveryLink(f, cards.unavailable!.task.id, 8, {}, "failed");
    expect(keys(f).sort()).toEqual([cards.open!.task.key, cards.unavailable!.task.key].sort());
  });

  it("keep the slot of an unpaused card whose owner is the only thing it waits on, while a resolved delivery does not", () => {
    const f = fixture();
    const open = withLead(f, "Open"), merged = withLead(f, "Merged");
    for (const { task } of [open, merged]) f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES (?, ?, ?)").run(`q_${task.id}`, task.id, JSON.stringify({ id: "q", kind: "decision", status: "open", createdAt: new Date().toISOString() }));
    deliveryLink(f, open.task.id, 1, {}, "open");
    deliveryLink(f, merged.task.id, 2, {}, "merged");
    expect(keys(f)).toEqual([open.task.key]);
  });
});

describe("pause and resume", () => {
  it("queues a resume that needs a new slot at the limit, keeps the pause, and resumes once a slot frees or a delivery PR is open", async () => {
    const f = fixture();
    const paused = withLead(f, "Paused"), holder = withLead(f, "Holder");
    pause(f, paused.task.id);
    await setLimit(f, 1);
    expect(await f.call("resumeTask", { taskId: paused.task.id, actor: "owner" })).toMatchObject({ ended: 0, pending: true, diagnostic: expect.stringContaining("1 of 1") });
    const request = f.db.prepare("SELECT requested_at FROM task_pause_resume_requests WHERE task_id=?").get(paused.task.id);
    expect(await f.call("resumeTask", { taskId: paused.task.id, actor: "owner" })).toMatchObject({ ended: 0, pending: true });
    expect(f.db.prepare("SELECT requested_at FROM task_pause_resume_requests WHERE task_id=?").get(paused.task.id)).toEqual(request);
    expect(audit(f).filter((entry) => entry.outcome === "held" && entry.path === "resume")).toHaveLength(1);
    expect((await f.call("listPauses", { taskId: paused.task.id })).pauses).toHaveLength(1);
    expect(audit(f).find((entry) => entry.outcome === "held" && entry.path === "resume")).toMatchObject({ taskKey: paused.task.key });
    f.store.tasks.updateTask(holder.task.id, { status: "done" });
    expect(await f.call("resumeTask", { taskId: paused.task.id, actor: "owner" })).toEqual({ ended: 1, pending: false, diagnostic: null });
    expect(f.db.prepare("SELECT 1 FROM task_pause_resume_requests WHERE task_id=?").get(paused.task.id)).toBeUndefined();
    // A paused card with a confirmed open delivery still holds its slot, so resuming takes none.
    const delivering = withLead(f, "Delivering");
    pause(f, delivering.task.id);
    deliveryLink(f, delivering.task.id, 9, {}, "open");
    expect(await f.call("resumeTask", { taskId: delivering.task.id, actor: "owner" })).toEqual({ ended: 1, pending: false, diagnostic: null });
  });

  it("keeps a paused card paused past its deadline until a slot is free, records that once, then resumes it", async () => {
    const f = fixture();
    const paused = withLead(f, "Paused"), holder = withLead(f, "Holder");
    const past = new Date(Date.now() - 1000).toISOString();
    pause(f, paused.task.id, past);
    await setLimit(f, 1);
    f.db.transaction(() => { expireDuePauses(f.db, new Date().toISOString()); expireDuePauses(f.db, new Date().toISOString()); })();
    expect(((await f.call("listPauseLog", { taskId: paused.task.id, limit: 10 })).entries as Array<{ event: string }>).filter((entry) => entry.event === "end")).toHaveLength(0);
    expect(audit(f).filter((entry) => entry.outcome === "held" && entry.path === "resume")).toHaveLength(1);
    f.store.tasks.updateTask(holder.task.id, { status: "done" });
    f.db.transaction(() => expireDuePauses(f.db, new Date().toISOString()))();
    expect(((await f.call("listPauseLog", { taskId: paused.task.id, limit: 10 })).entries as Array<{ event: string; end_reason: string }>).find((entry) => entry.event === "end")).toMatchObject({ end_reason: "expired" });
    expect(audit(f).map((entry) => entry.outcome)).toContain("resumed");
    // Held again at the same limit after that resume: the resume ended the first hold, so the second is a new row.
    const holder2 = withLead(f, "Holder2");
    pause(f, paused.task.id, past);
    f.db.transaction(() => { expireDuePauses(f.db, new Date().toISOString()); expireDuePauses(f.db, new Date().toISOString()); })();
    expect(audit(f).filter((entry) => entry.path === "resume" && entry.taskKey === paused.task.key).map((entry) => entry.outcome)).toEqual(["held", "resumed", "held"]);
    expect(holder2.task.id).toBeTruthy();
  });
});

describe("Spawn Gate and the latest gate checks", () => {
  it("refuses to raise or turn on the limit while Spawn Gate starts the cards, and holds its starts when the policy changes afterwards", async () => {
    const f = baseFixture();
    registerDelegation(f.bb, f.store);
    f.world.installed = false;
    await setLimit(f, 2);
    f.world.installed = true;
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 3, expectedRevision: 1 })).toMatchObject({ status: "refused", limit: 2 });
    const card = f.card("Gate", "todo");
    // A direct start through the builder is refused, not launched unmediated.
    await expect(f.call("startNow", { taskId: card.id, launch: f.gate, actor: "owner" })).rejects.toThrow(/^project_active_card_limit: .*Spawn Gate cannot reserve|Spawn Gate/);
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(0);
    // A due scheduled gate start waits without spending an attempt.
    await f.schedule("+10m", f.gate);
    f.due();
    await f.sweep();
    expect(await f.info()).toMatchObject({ state: "scheduled" });
    expect(f.start()!.attemptedAt).toBeNull();
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(0);
    // Turning it off frees them.
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: null, expectedRevision: 1 })).toMatchObject({ status: "saved" });
    await f.sweep();
    expect(f.world.starts.filter((call) => !call.dryRun)).toHaveLength(1);
  });

  it("reads the Overview gate again after the host read and leaves no reservation behind when it refuses", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    const owner = { kind: "person" as const, threadId: null, name: "Owner" };
    const agent = { kind: "agent" as const, threadId: "thr_author", name: "agent (thr_author)" };
    f.store.tasks.updateProject(f.tracker.id, { planning: "required", strictPlanning: "on", requireRecapApproval: "off" });
    const card = f.card("Gated", "todo");
    await f.call("saveTaskPlan", { taskId: card.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nDo it.\n", summary: "Plan", author: agent });
    createPlanStore(f.db, f.store.tasks).setState(card.id, "approved", owner);
    await f.call("setPlanRecap", { taskId: card.id, body: "You get one table.", author: agent });
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_reader", presetName: "Attached", title: "r", liveStatus: "idle", linkOrigin: "manual" });
    await setLimit(f, 2);
    // The activity reads are shared for a second: advance the clock past the cache TTL so the next one reaches the host.
    vi.advanceTimersByTime(1100);
    // The gate closes while the host is being read.
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => { f.store.tasks.updateProject(f.tracker.id, { requireRecapApproval: "on" }); return (threadIds ?? []).map(id => makeThreadResponse({ id, status: "idle" } as never)); });
    f.threads.threads.set("thr_target", {});
    await expect(f.call("delegateToThread", { taskId: card.id, threadId: "thr_target" })).rejects.toThrow(/Overview approval is required/);
    expect(await holder(f, card)).toBeUndefined();
    expect(await f.call("getActiveCardLimit", { projectId: f.tracker.id })).toMatchObject({ count: 0, pending: 0, holders: [] });
    expect(computeOccupancy(f.db, f.tracker.id).count).toBe(0);
  });
});

describe("the limit setting", () => {
  it("is checked against the revision it was read at, with no write on a stale one, and the same value keeps the revision", async () => {
    const f = fixture();
    await setLimit(f, 3);
    const stale = await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 4, expectedRevision: 0 });
    expect(stale).toMatchObject({ status: "conflict", limit: 3, revision: 1 });
    expect(getLimit(f.db, f.tracker.id)).toMatchObject({ limit: 3, revision: 1 });
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 3, expectedRevision: 1 })).toMatchObject({ status: "saved", revision: 1 });
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: null, expectedRevision: 1 })).toMatchObject({ status: "saved", limit: null, revision: 2 });
    expect(audit(f).filter((entry) => entry.outcome === "limit_changed").map((entry) => entry.cause)).toEqual(["limit off → 3", "limit 3 → off"]);
  });

  it("is read through config get, one key at a time, and refused for the CLI with owner_only", async () => {
    const f = fixture();
    await setLimit(f, 2);
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "activeCardLimit" })).toMatchObject({ values: { activeCardLimit: 2 } });
    expect(await f.call("config.get", { projectId: f.tracker.id, key: "activeCardLimitRevision" })).toMatchObject({ values: { activeCardLimitRevision: 1 } });
    expect((await f.call("config.get", { projectId: f.tracker.id })).values).toMatchObject({ activeCardLimit: 2, activeCardLimitRevision: 1 });
    await expect(f.call("config.set", { projectId: f.tracker.id, key: "activeCardLimit", value: 9 })).rejects.toThrow(/the active-card limit is changed by the project manager or the owner/);
    await expect(f.call("config.set", { projectId: f.tracker.id, key: "activeCardLimitRevision", value: 9 })).rejects.toThrow(/read-only/);
    expect(getLimit(f.db, f.tracker.id).limit).toBe(2);
  });

  it("refuses to turn on while Spawn Gate starts the project's cards, and always allows lowering or turning off", async () => {
    const f = baseFixture();
    registerDelegation(f.bb, f.store);
    const refused = await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 3, expectedRevision: 0 });
    expect(refused).toMatchObject({ status: "refused", limit: null });
    expect(refused.message).toMatch(/Spawn Gate/);
    expect(getLimit(f.db, f.tracker.id).limit).toBeNull();
    f.world.installed = false;
    await setLimit(f, 3);
    f.world.installed = true;
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: 2, expectedRevision: 1 })).toMatchObject({ status: "saved", limit: 2 });
    expect(await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit: null, expectedRevision: 2 })).toMatchObject({ status: "saved", limit: null });
  });

  it("lowering below the current count stops nothing and records the overage once, with its cause", async () => {
    const f = fixture();
    const [a, b] = [withLead(f, "A"), withLead(f, "B")];
    await setLimit(f, 5);
    await setLimit(f, 1);
    expect([...f.store.tasks.listTaskThreads(a.task.id), ...f.store.tasks.listTaskThreads(b.task.id)]).toHaveLength(2);
    await sweepActiveLimits(f.bb, f.store);
    await sweepActiveLimits(f.bb, f.store);
    const overages = audit(f).filter((entry) => entry.outcome === "overage");
    expect(overages).toHaveLength(1);
    expect(overages[0]!.cause).toMatch(/^lowered:/);
    expect(getLimit(f.db, f.tracker.id).overageSince).not.toBeNull();
    f.store.tasks.updateTask(b.task.id, { status: "done" });
    await sweepActiveLimits(f.bb, f.store);
    expect(audit(f).map((entry) => entry.outcome)).toContain("overage_cleared");
    expect(a.task.id).toBeTruthy();
  });
});

describe("starts at the limit", () => {
  const preset = async () => fixture();

  it("refuses a direct start that needs a new slot with project_active_card_limit, and lets a card that holds one continue", async () => {
    const f = await preset();
    const held = withLead(f, "Held", "in_progress");
    await setLimit(f, 1);
    const next = f.card("Next", "todo");
    await expect(f.call("startNow", { taskId: next.id, launch: f.viaAgent, actor: "owner" })).rejects.toThrow(new RegExp(`^project_active_card_limit: ${next.key} cannot take a new active-card slot: 1 of 1 .*queue add ${next.key} --start`));
    await settle();
    expect(f.world.spawned).toHaveLength(0);
    expect(f.start(next.id)).toBeUndefined();
    expect(audit(f).find((entry) => entry.outcome === "refused")).toMatchObject({ taskKey: next.key, occupancy: 1, limit: 1, path: "manual start" });
    // The card already holding the slot starts through the same path.
    await f.call("startNow", { taskId: held.task.id, launch: f.viaAgent, actor: "owner" });
    expect(f.world.spawned).toHaveLength(1);
  });

  it("gives the last slot to one of two simultaneous starts, with no second launch", async () => {
    const f = await preset();
    await setLimit(f, 1);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    const results = await Promise.allSettled([a, b].map((task) => f.call("startNow", { taskId: task.id, launch: f.viaAgent, actor: "owner" })));
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(f.world.spawned).toHaveLength(1);
  });

  it("holds a due scheduled start without spending an attempt, then starts it once a slot frees or the limit rises", async () => {
    const f = await preset();
    withLead(f, "Held");
    await setLimit(f, 1);
    await f.schedule("+10m", f.viaPreset);
    f.due();
    await f.sweep();
    await f.sweep();
    expect(await f.info()).toMatchObject({ state: "scheduled" });
    expect(f.start()!.attemptedAt).toBeNull();
    expect((await f.info())!.policyError).toMatch(/^project_active_card_limit:/);
    expect(f.world.spawned).toHaveLength(0);
    expect(audit(f).filter((entry) => entry.outcome === "held")).toHaveLength(1);
    await setLimit(f, 2);
    await f.sweep();
    expect(f.world.spawned).toHaveLength(1);
    expect(await f.info()).toMatchObject({ state: "launched" });
    expect(audit(f).map((entry) => entry.outcome)).toContain("resumed");
  });

  it("reserves the slot for a delegate launch, attaches it without double counting, and frees it on a definite failure", async () => {
    const f = await preset();
    await setLimit(f, 1);
    const card = f.card("Delegated", "todo");
    const other = f.card("Other", "todo");
    f.world.spawnFail = Object.assign(new Error("host unavailable"), { code: "host_unavailable" });
    await expect(f.call("delegate", { taskId: card.id, presetId: f.preset.id })).rejects.toThrow();
    // A plain failure may have started something: the slot stays held, as unknown.
    expect(await reservation(f, card)).toMatchObject({ state: "unknown" });
    await expect(f.call("delegate", { taskId: other.id, presetId: f.preset.id })).rejects.toThrow(/^project_active_card_limit:/);
    // The owner resolves the unknown outcome, and the next launch goes through and replaces the reservation by its session.
    const id = (await reservation(f, card))!.id;
    // A stale or foreign action never frees a start: another card's id and a launch still in flight are refused; only the exact unknown one is released.
    await expect(f.call("releaseActiveCardReservation", { projectId: f.tracker.id, taskId: other.id, reservationId: id })).rejects.toThrow(/not on this card/);
    f.db.prepare("UPDATE active_card_reservations SET state='reserved' WHERE id=?").run(id);
    await expect(f.call("releaseActiveCardReservation", { projectId: f.tracker.id, taskId: card.id, reservationId: id })).rejects.toThrow(/still in flight/);
    expect(await reservation(f, card)).toEqual({ state: "reserved", id });
    f.db.prepare("UPDATE active_card_reservations SET state='unknown' WHERE id=?").run(id);
    await f.call("releaseActiveCardReservation", { projectId: f.tracker.id, taskId: card.id, reservationId: id });
    await expect(f.call("releaseActiveCardReservation", { projectId: f.tracker.id, taskId: card.id, reservationId: id })).rejects.toThrow(/already released/);
    f.world.spawnFail = undefined;
    await f.call("delegate", { taskId: other.id, presetId: f.preset.id });
    expect(await reservation(f, other)).toBeNull();
    // The session now exists: its working turn on this card, not the reservation, is the hold, so the slot is never counted twice.
    f.db.prepare("UPDATE task_threads SET live_status='working' WHERE task_id=?").run(other.id);
    const threadId = f.db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=?").get(other.id)!.thread_id;
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => activeThread(id)) as never);
    stubTurns(f.harness, { [threadId]: { card: other.id } });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 2_000);
    const { readWorkFacts } = await import("./occupancy");
    const host = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(computeOccupancy(f.db, f.tracker.id, host.facts, host.verified).holders).toMatchObject([{ key: other.key, reasons: ["work"] }]);
  });

  it("refuses a fresh launch of a card whose earlier launch is unknown, before any side effect, and leaves the earlier reservation as it was", async () => {
    const f = await preset();
    await setLimit(f, 3);
    const card = f.card("Retried", "todo");
    f.world.spawnLoseResponse = true;
    await expect(f.call("delegate", { taskId: card.id, presetId: f.preset.id })).rejects.toThrow();
    const before = await reservation(f, card);
    expect(before).toMatchObject({ state: "unknown" });
    // A retry carries no attempt id: the same card and path prove nothing, so it is refused and nothing is spawned.
    await expect(f.call("delegate", { taskId: card.id, presetId: f.preset.id })).rejects.toThrow(/^project_active_card_launch_unresolved: .* of unknown outcome/);
    expect(f.world.spawned).toHaveLength(1);
    expect(await reservation(f, card)).toEqual(before);
    expect(computeOccupancy(f.db, f.tracker.id).count).toBe(1);
  });

  it("does not let a dispatch to another session settle an unknown one: unknown to A, fresh attempt to B", async () => {
    const f = await preset();
    await setLimit(f, 3);
    const card = f.card("Dispatch", "todo");
    for (const id of ["thr_a", "thr_b"]) f.threads.threads.set(id, {});
    f.threads.sendMode = "throw";
    await expect(f.call("delegateToThread", { taskId: card.id, threadId: "thr_a" })).rejects.toThrow();
    const before = await reservation(f, card);
    expect(before).toMatchObject({ state: "unknown" });
    f.threads.sendMode = "inline";
    const sends = f.threads.sends;
    await expect(f.call("delegateToThread", { taskId: card.id, threadId: "thr_b" })).rejects.toThrow(/launch_unresolved/);
    expect(f.threads.sends).toBe(sends);
    expect(f.store.tasks.getTaskThreadByThreadId(card.id, "thr_b")).toBeUndefined();
    expect(await reservation(f, card)).toEqual(before);
  });

  it("does not release an earlier unknown launch when a later attempt is refused by the Overview gate", async () => {
    const f = await preset();
    const agent = { kind: "agent" as const, threadId: "thr_author", name: "agent (thr_author)" };
    f.store.tasks.updateProject(f.tracker.id, { planning: "required", strictPlanning: "on", requireRecapApproval: "off" });
    const card = f.card("Gated", "todo");
    await f.call("saveTaskPlan", { taskId: card.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\nDo it.\n", summary: "Plan", author: agent });
    createPlanStore(f.db, f.store.tasks).setState(card.id, "approved", { kind: "person", threadId: null, name: "Owner" });
    await f.call("setPlanRecap", { taskId: card.id, body: "You get one table.", author: agent });
    await setLimit(f, 3);
    f.world.spawnLoseResponse = true;
    await expect(f.call("delegate", { taskId: card.id, presetId: f.preset.id })).rejects.toThrow();
    f.store.tasks.updateProject(f.tracker.id, { requireRecapApproval: "on" });
    await expect(f.call("delegate", { taskId: card.id, presetId: f.preset.id })).rejects.toThrow();
    expect(await reservation(f, card)).toMatchObject({ state: "unknown" });
  });

  it("gives two concurrent fresh launches of one card a single reservation: one proceeds, the other is refused", async () => {
    const f = await preset();
    await setLimit(f, 3);
    const card = f.card("Twice", "todo");
    const results = await Promise.allSettled([1, 2].map(() => f.call("delegate", { taskId: card.id, presetId: f.preset.id })));
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(f.world.spawned).toHaveLength(1);
    expect(await reservation(f, card)).toBeNull();
    expect(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(/^.*project_active_card_launch_unresolved: .*still in flight/);
  });

  it("resolves an unknown launch only by evidence of that launch: a roleless or unrelated link never releases it", async () => {
    const f = await preset();
    await setLimit(f, 2);
    const card = f.card("Unknown", "todo");
    f.world.spawnLoseResponse = true;
    await expect(f.call("delegate", { taskId: card.id, presetId: f.preset.id })).rejects.toThrow();
    const state = () => reservation(f, card);
    // The response was lost: the launch may have started a session, so it is unknown, never a confirmed no-start.
    expect(await state()).toMatchObject({ state: "unknown" });
    await sweepActiveLimits(f.bb, f.store);
    // An unrelated roleless attach of some other session, then a lead of another origin: neither is evidence.
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_other", presetName: "Attached", title: "o", liveStatus: "working", linkOrigin: "manual" });
    await sweepActiveLimits(f.bb, f.store);
    expect(await state()).toMatchObject({ state: "unknown" });
    expect(computeOccupancy(f.db, f.tracker.id).holders.map((holder) => holder.reasons).flat()).toContain("reservation");
  });

  it("binds an existing-thread launch to its session: only the link that dispatch made attaches it, and a gone session releases it", async () => {
    const f = await preset();
    await setLimit(f, 2);
    const card = f.card("Dispatch", "todo");
    f.threads.threads.set("thr_target", {});
    f.threads.sendMode = "throw";
    await expect(f.call("delegateToThread", { taskId: card.id, threadId: "thr_target" })).rejects.toThrow();
    const row = () => reservation(f, card);
    expect(await row()).toMatchObject({ state: "unknown" });
    // A manual attach of the same session is a reference, not this dispatch.
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_target", presetName: "Attached", title: "t", liveStatus: "idle", linkOrigin: "manual" });
    await sweepActiveLimits(f.bb, f.store);
    expect(await row()).toMatchObject({ state: "unknown" });
    f.db.prepare("UPDATE task_threads SET link_origin='delegate_existing' WHERE task_id=?").run(card.id);
    await sweepActiveLimits(f.bb, f.store);
    expect(await row()).toBeNull();
    const other = f.card("Gone", "todo");
    f.threads.threads.set("thr_gone", {});
    await expect(f.call("delegateToThread", { taskId: other.id, threadId: "thr_gone" })).rejects.toThrow();
    f.db.prepare("UPDATE active_card_reservations SET state='unknown' WHERE task_id=?").run(other.id);
    f.threads.threads.set("thr_gone", { archived: true });
    await sweepActiveLimits(f.bb, f.store);
    expect(await holder(f, other)).toBeUndefined();
  });

  it("refuses an attach with a role that starts work, but not a roleless reference or a session that already exists in Spawn Gate's attach", async () => {
    const f = await preset();
    withLead(f, "Held");
    await setLimit(f, 1);
    const card = f.card("Attach", "todo");
    f.threads.threads.set("thr_new", {});
    f.threads.threads.set("thr_gate", {});
    await expect(f.call("taskThreadsAttach", { taskId: card.id, threadId: "thr_new", role: "lead", authorization: "x" })).rejects.toThrow();
    await f.call("taskThreadsAttach", { taskId: card.id, threadId: "thr_new" });
    expect(f.store.tasks.getTaskThreadByThreadId(card.id, "thr_new")?.role ?? null).toBeNull();
    await f.call("taskThreadsAttach", { taskId: card.id, threadId: "thr_gate", role: "lead" }, { kind: "plugin", pluginId: "spawn-gate" });
    expect(f.store.tasks.getTaskThreadByThreadId(card.id, "thr_gate")?.role).toBe("lead");
    // Over the limit now: recorded, nothing stopped, later starts held.
    hostIdle(f);
    await sweepActiveLimits(f.bb, f.store);
    expect(audit(f).find((entry) => entry.outcome === "overage")?.cause).toMatch(/^external_host_work:/);
  });
});

describe("the start queue", () => {
  const realRun = bbCli.run;
  afterEach(() => { bbCli.run = realRun; resetCapacityCache(); });
  const machine = (running: number, limit = 1) => {
    resetCapacityCache();
    bbCli.run = async (args) => {
      if (args[0] === "project") return JSON.stringify({ sources: [{ isDefault: true, hostId: "host_a" }] });
      if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Example Mac", effectiveLimit: limit }] });
      return JSON.stringify({ total: running });
    };
  };

  /** One project at a limit of 1 whose only lead is attached locally: the host says that lead is archived (`inactive`) or idle and available. */
  const agreement = async (inactive: boolean) => {
    const f = fixture();
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle", ...(inactive && id === "thr_lead_a" ? { archivedAt: 1 } : {}) } as never)));
    withLead(f, "A");
    await setLimit(f, 1);
    machine(0, 8);
    const head = f.card("Head", "todo");
    await f.call("queueAdd", { taskId: head.id, start: true, actor: MANAGER });
    const promoted = f.card("Promoted", "todo");
    f.store.tasks.upsertTaskThread({ taskId: promoted.id, threadId: "thr_c", presetName: "Attached", title: "c", liveStatus: "idle", linkOrigin: "manual" });
    // The queue display, the reminder sweep and a role promotion all decide on the same host facts as occupancy.
    const display = (await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting.reason;
    await sweepStartQueues(f.bb, undefined, Date.now, f.store);
    const reminders = startReminders(f);
    const promotion = await f.call("updateTaskThreadRole", { taskId: promoted.id, threadId: "thr_c", role: "lead", expected: { role: null, historicalLead: false } }).then(() => "admitted", (error: Error) => error.message);
    return { display, reminders, promotion, count: computeOccupancy(f.db, f.tracker.id, undefined, true).count };
  };

  it("decides the queue display, the reminder and a role promotion on the host's facts: a host-inactive local lead frees the slot for all three", async () => {
    const result = await agreement(true);
    expect(result.display).not.toBe("project_limit");
    expect(result.reminders).toBe(1);
    expect(result.promotion).toBe("admitted");
  });

  it("holds all three while the host confirms the local lead is available", async () => {
    const result = await agreement(false);
    expect(result.display).toBe("project_limit");
    expect(result.reminders).toBe(0);
    expect(result.promotion).toMatch(/^project_active_card_limit:/);
  });

  it("shows the project limit before the machine's capacity, then capacity alone once the project hold clears, and reminds on the first free slot", async () => {
    const f = fixture();
    const held = withLead(f, "Held");
    await setLimit(f, 1);
    machine(5);
    const head = f.card("Head", "todo");
    await f.call("queueAdd", { taskId: head.id, start: true, actor: MANAGER });
    const reason = async () => (await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting.reason;
    expect(await reason()).toBe("project_limit");
    await sweepStartQueues(f.bb);
    await sweepStartQueues(f.bb);
    expect(startReminders(f)).toBe(0);
    expect(audit(f).filter((entry) => entry.outcome === "held" && entry.taskKey === head.key)).toHaveLength(1);
    f.store.tasks.updateTask(held.task.id, { status: "done" });
    expect(await reason()).toBe("capacity_full");
    machine(0);
    await sweepStartQueues(f.bb);
    expect(startReminders(f)).toBe(1);
    expect(audit(f).map((entry) => entry.outcome)).toContain("resumed");
  });
});
