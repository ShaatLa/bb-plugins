import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepActiveLimits } from "../active-limit";
import { admit, queueAdmission } from "../active-limit/admission";
import { computeOccupancy, readWorkFacts } from "../active-limit/occupancy";
import { advanceLifecycleRevision } from "../activity/lifecycle-revision";
import { listAudit } from "../active-limit/store";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { startTurn } from "../attention/fixtures";
import { MIGRATIONS } from "../db/schema";
import { dispatchProject } from "../queue/auto-dispatch";
import { BB_PROJECT, LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto, type AutoFixture } from "../queue/auto-fixture";
import { resetReminderMemory } from "../queue/idle-reminder";
import { executorQueueWaiting, startQueueWaiting, sweepStartQueues } from "../queue/start-queue";
import { fixtures } from "../schedule/fixture";
import { returnPass } from "./return-pass";
import { returnQueue, unreadClears } from "./returners";
import { sweepPauseSignals } from "./signals";
import { endPauses, startManualPause, startSignalPause } from "./store";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const HOLDER = "thr_holder", LEAD_C = "thr_lead_c";

beforeEach(() => { resetAuto(); resetReminderMemory(); });
afterEach(async () => {
  vi.useRealTimers();
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

type F = AutoFixture;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const active = (f: F, title: string, thread: string) => { f.hosts.set(thread, { parent: null }); return f.active(title, thread); };
const pause = (f: F, taskId: string, durationMs = 2 * HOUR) => startManualPause(f.db, taskId, "waits for a release", durationMs, MANAGER);
const isPaused = (f: F, taskId: string) => f.db.prepare("SELECT 1 FROM task_pauses WHERE task_id=?").get(taskId) !== undefined;
const resume = (f: F, taskId: string) => f.call("resumeTask", { taskId, actor: "owner" });
const request = (f: F, taskId: string) => f.db.prepare<[string], { requested_at: string; diagnostic: string | null }>("SELECT requested_at, diagnostic FROM task_pause_resume_requests WHERE task_id=?").get(taskId);
const done = (f: F, taskId: string) => { f.store.tasks.updateTask(taskId, { status: "done" }); };
const audit = (f: F) => listAudit(f.db, f.tracker.id, 100).reverse();
const recorded = (f: F) => f.db.prepare<[], { task_id: string; kind: string }>("SELECT task_id, kind FROM task_pause_returns ORDER BY task_id").all();
const keyOf = (f: F, taskId: string) => f.store.tasks.getTask(taskId)!.key;
const waitingLine = async (f: F, taskId: string) => (await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(taskId)?.detail ?? "";
const later = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + ms); };
/** A card queued for a lead with nothing else to do: the automatic queue would send it as soon as a slot is free. */
async function queued(f: F, title = "Queued", thread = LEAD_B) {
  const task = f.card(title, "todo");
  await f.addLead(task, thread);
  return task;
}
/** Limit 1: card A is paused, card H holds the only slot. */
function full() {
  const f = autoFixture();
  const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
  pause(f, a.id);
  f.limit(1);
  return { f, a, h };
}

describe("a resume at a full limit is remembered", () => {
  it("answers pending once, keeps the first time it was asked, and brings the card back by itself", async () => {
    const { f, a, h } = full();
    expect(await resume(f, a.id)).toEqual({ ended: 0, pending: true, diagnostic: expect.stringContaining("1 of 1") });
    const first = request(f, a.id)!;
    expect(await resume(f, a.id)).toMatchObject({ ended: 0, pending: true });
    expect(request(f, a.id)!.requested_at).toBe(first.requested_at);
    expect(await f.call("listPauses", { taskId: a.id })).toMatchObject({ pendingResume: true });
    expect((await f.call("listTaskCardMeta", { taskIds: [a.id] })).metadata[0].pauses).toEqual([expect.objectContaining({ signal: "manual", pendingResume: true })]);
    done(f, h.id);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(request(f, a.id)).toBeUndefined();
    const rows = audit(f).filter((row) => row.path === "resume");
    expect(rows.map((row) => row.outcome)).toEqual(["held", "resumed"]);
  });

  it("stays on the card after the pause's deadline passes while the limit is still full", async () => {
    const { f, a } = full();
    await resume(f, a.id);
    later(3 * HOUR);
    await sweepPauseSignals(f.bb, f.store);
    expect(isPaused(f, a.id)).toBe(true);
    expect((await f.call("listTaskCardMeta", { taskIds: [a.id] })).metadata[0].pauses).toEqual([expect.objectContaining({ signal: "manual", pendingResume: true, until: null })]);
  });

  it("says so on the command line, and exits successfully", async () => {
    const { f, a } = full();
    const key = f.store.tasks.getTask(a.id)!.key;
    const human = await f.harness.runCli(["resume", key]);
    expect(human).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(`Resume of ${key} is pending`) });
    expect(JSON.parse((await f.harness.runCli(["resume", key, "--json"])).stdout!)).toMatchObject({ ended: 0, pending: true, diagnostic: expect.any(String) });
  });

  it("survives a restart: the next sweep brings the card back", async () => {
    const { f, a, h } = full();
    await resume(f, a.id);
    done(f, h.id);
    await sweepPauseSignals(f.bb, f.store);
    expect(isPaused(f, a.id)).toBe(false);
  });

  it("is dropped by a new pause, a close, an archive and a resume with nothing to end", async () => {
    const paused = async () => { const s = full(); await resume(s.f, s.a.id); expect(request(s.f, s.a.id)).toBeDefined(); return s; };
    const renewed = await paused();
    pause(renewed.f, renewed.a.id, 3 * HOUR);
    expect(request(renewed.f, renewed.a.id)).toBeUndefined();
    const closed = await paused();
    endPauses(closed.f.db, closed.a.id, "status_change", "owner");
    done(closed.f, closed.a.id);
    expect(request(closed.f, closed.a.id)).toBeUndefined();
    expect(audit(closed.f).filter((row) => row.outcome === "resumed" && row.path === "resume")).toEqual([]);
    const archived = await paused();
    archived.f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), archived.a.id);
    expect(request(archived.f, archived.a.id)).toBeUndefined();
    const gone = await paused();
    gone.f.db.prepare("DELETE FROM task_pauses WHERE task_id=?").run(gone.a.id);
    expect(await resume(gone.f, gone.a.id)).toEqual({ ended: 0, pending: false, diagnostic: null });
    expect(request(gone.f, gone.a.id)).toBeUndefined();
  });

  it("stays pending with its reason while a free slot is not proven", async () => {
    const { f, a, h } = full();
    done(f, h.id);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("activity unavailable"); });
    const busy = active(f, "Busy", LEAD_C);
    f.db.prepare("UPDATE task_threads SET role='executor', live_status='working' WHERE task_id=?").run(busy.id);
    f.limit(2);
    expect(await resume(f, a.id)).toMatchObject({ pending: true, diagnostic: expect.any(String) });
    expect(request(f, a.id)!.diagnostic).toBeTruthy();
    expect(isPaused(f, a.id)).toBe(true);
  });
});

describe("a returning card takes the free slot before the queue", () => {
  it.each(["the card is queued first", "the slot frees first"])("when %s", async (order) => {
    const { f, a, h } = full();
    f.auto(true);
    await resume(f, a.id);
    if (order === "the card is queued first") await queued(f);
    done(f, h.id);
    if (order === "the slot frees first") await queued(f);
    await f.dispatch();
    await f.sweep();
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.sentTo(LEAD_B)).toBe(0);
    expect(f.starts()).toEqual([]);
  });

  it("starts one queued card when two slots are free and one card returns", async () => {
    const { f, a, h } = full();
    await resume(f, a.id);
    await queued(f);
    done(f, h.id);
    f.hosts.set(LEAD_C, { parent: null });
    const other = await queued(f, "Other", LEAD_C);
    f.limit(2);
    f.auto(true);
    // Concurrent passes admit the returning card once and start only one queued card into the other slot.
    await Promise.all([f.dispatch(), f.sweep(), f.dispatch()]);
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.sentTo(LEAD_B) + f.sentTo(LEAD_C)).toBe(1);
    expect(f.queued().map((row) => row.task_id)).toContain(other.id);
  });

  it("is not held back by a pause that is not over yet", async () => {
    const { f, a, h } = full();
    await queued(f);
    done(f, h.id);
    f.auto(true);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(true);
    expect(f.sentTo(LEAD_B)).toBe(1);
  });

  it("comes back when its pause runs out, and records the expiry", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
    pause(f, a.id, MINUTE);
    f.limit(1);
    await queued(f);
    f.auto(true);
    later(2 * MINUTE);
    done(f, h.id);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.sentTo(LEAD_B)).toBe(0);
    expect(f.db.prepare("SELECT 1 FROM pause_expiry_notices WHERE task_id=?").get(a.id)).toBeDefined();
  });

  it("admits the older of two expired cards to the one free slot instead of holding both", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), c = active(f, "C", LEAD_C);
    pause(f, a.id, MINUTE);
    pause(f, c.id, 2 * MINUTE);
    f.limit(1);
    later(5 * MINUTE);
    await sweepPauseSignals(f.bb, f.store);
    expect(isPaused(f, a.id)).toBe(false);
    expect(isPaused(f, c.id)).toBe(true);
    await sweepPauseSignals(f.bb, f.store);
    expect(isPaused(f, c.id)).toBe(true);
    f.limit(2);
    await sweepPauseSignals(f.bb, f.store);
    expect(isPaused(f, c.id)).toBe(false);
  });

  /** Six cards past their pause's deadline, one card holding a slot, and how often `run` reads the project's cards to count them. */
  async function counting(limit: number, run: (f: F) => Promise<void>) {
    const f = autoFixture();
    active(f, "H", HOLDER);
    const waiting = Array.from({ length: 6 }, (_, index) => active(f, `W${index}`, `thr_waiting_${index}`));
    for (const card of waiting) pause(f, card.id, MINUTE);
    f.limit(limit);
    later(5 * MINUTE);
    const prepare = vi.spyOn(f.db, "prepare");
    await run(f);
    const counts = prepare.mock.calls.filter(([sql]) => String(sql).includes("SELECT t.id, p.prefix || '-' || t.number AS key, t.title, t.status")).length;
    prepare.mockRestore();
    return { f, waiting, counts };
  }

  it("counts the slots once for all the cards that keep waiting", async () => {
    const { f, waiting, counts } = await counting(1, (f) => returnPass(f.bb, f.store, f.tracker.id));
    expect(counts).toBe(1);
    for (const card of waiting) expect(isPaused(f, card.id)).toBe(true);
    expect(audit(f).filter((row) => row.path === "resume").map((row) => [row.outcome, row.occupancy, row.limit])).toEqual(waiting.map(() => ["held", 1, 1]));
  });

  it("counts the slots once for a pass that brings cards back", async () => {
    const { f, waiting, counts } = await counting(3, (f) => returnPass(f.bb, f.store, f.tracker.id));
    expect(counts).toBe(1);
    expect(waiting.filter((card) => !isPaused(f, card.id))).toHaveLength(2);
    expect(recorded(f).map((row) => row.kind)).toEqual(["expired pause", "expired pause"]);
  });

  it.each([[1, 0], [3, 2]])("counts once per return pass of the scheduled sweep, however many cards wait (limit %i)", async (limit, back) => {
    const { f, waiting, counts } = await counting(limit, (f) => sweepPauseSignals(f.bb, f.store));
    // The sweep runs the return pass three times; its row by row ends count nothing.
    expect(counts).toBe(3);
    expect(waiting.filter((card) => !isPaused(f, card.id))).toHaveLength(back);
  });

  it("keeps the order of the requests: a later resume waits behind an earlier one", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), c = active(f, "C", LEAD_C), h = active(f, "H", HOLDER);
    pause(f, a.id);
    pause(f, c.id);
    f.limit(1);
    await resume(f, c.id);
    later(MINUTE);
    await resume(f, a.id);
    expect(returnQueue(f.db, f.tracker.id).claimed).toEqual([]);
    done(f, h.id);
    expect(returnQueue(f.db, f.tracker.id).claimed.map((card) => card.taskId)).toEqual([c.id]);
    // The later request asks again while the slot is free: it still does not overtake.
    expect(await resume(f, a.id)).toMatchObject({ pending: true });
    await f.dispatch();
    expect(isPaused(f, c.id)).toBe(false);
    expect(isPaused(f, a.id)).toBe(true);
  });

  it("does not count a card that takes no slot by returning", async () => {
    const { f, a } = full();
    await resume(f, a.id);
    f.db.prepare("UPDATE tasks SET status='backlog' WHERE id=?").run(f.card("Other", "todo").id);
    f.db.prepare("DELETE FROM task_threads WHERE task_id=?").run(a.id);
    f.limit(5);
    expect(returnQueue(f.db, f.tracker.id).claimed).toEqual([]);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
  });

  it.each(["resume", "deadline"])("brings back a card that takes no slot at a full limit, on %s", async (by) => {
    const f = autoFixture();
    const idle = f.card("Idle", "todo");
    f.db.prepare("UPDATE tasks SET status='backlog' WHERE id=?").run(idle.id);
    pause(f, idle.id, MINUTE);
    active(f, "H", HOLDER);
    f.limit(1);
    if (by === "resume") expect(await resume(f, idle.id)).toMatchObject({ ended: 1, pending: false });
    else { later(2 * MINUTE); await sweepPauseSignals(f.bb, f.store); }
    expect(isPaused(f, idle.id)).toBe(false);
    expect(request(f, idle.id)).toBeUndefined();
  });

  it("names the returning card on every queue surface", async () => {
    const { f, a, h } = full();
    const forLead = await queued(f);
    const leadless = f.card("Leadless", "todo");
    await f.addLeadless(leadless);
    await resume(f, a.id);
    done(f, h.id);
    const key = f.store.tasks.getTask(a.id)!.key;
    const surfaces = async (line: string) => {
      const expected = { reason: "project_limit", detail: expect.stringContaining(`${line} ${key} (pending resume)`) };
      for (const auto of [true, false]) {
        f.auto(auto);
        expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(forLead.id)).toMatchObject(expected);
        expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(leadless.id)).toMatchObject(expected);
      }
      expect((await f.call("listTaskCardMeta", { taskIds: [forLead.id] })).metadata[0].queue.waiting).toMatchObject(expected);
    };
    await surfaces("held for returning");
    f.auto(false);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(recorded(f)).toEqual([{ task_id: a.id, kind: "pending resume" }]);
    await surfaces("a slot is taken by returned");
    // In remind mode nothing is told it can start while the slot belongs to the returning card.
    f.auto(false);
    await sweepStartQueues(f.bb, () => undefined, Date.now, f.store);
    expect(f.db.prepare("SELECT 1 FROM task_start_reminders").all()).toEqual([]);
  });

  it("counts further returning cards in the detail", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), c = active(f, "C", LEAD_C);
    pause(f, a.id);
    pause(f, c.id);
    f.limit(0 + 1);
    const h = active(f, "H", HOLDER);
    await resume(f, a.id);
    await resume(f, c.id);
    done(f, h.id);
    f.limit(2);
    const card = await queued(f);
    f.auto(true);
    expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)!.detail).toMatch(/held for returning \S+ \(pending resume\) \+1/);
  });

  it("says a slot is held for an urgent start that has claimed it, and names the returned card beside it", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A);
    pause(f, a.id, MINUTE);
    f.limit(1);
    const card = await queued(f);
    later(2 * MINUTE);
    await f.dispatch();
    f.hosts.set(LEAD_C, { parent: null });
    const urgent = await queued(f, "Urgent", LEAD_C);
    f.db.prepare("UPDATE tasks SET priority='urgent' WHERE id=?").run(urgent.id);
    f.limit(2);
    f.auto(true);
    const line = await waitingLine(f, card.id);
    expect(line).toContain(`held for urgent start ${keyOf(f, urgent.id)}; a slot is taken by returned ${keyOf(f, a.id)} (expired pause)`);
  });

  it("an automatic send that was chosen before the return became ready is refused at its claim", async () => {
    const { f, a, h } = full();
    const card = await queued(f);
    done(f, h.id);
    expect(queueAdmission(f.db, card.id).kind).toBe("admitted");
    f.db.prepare("INSERT INTO task_pause_resume_requests(task_id,project_id,actor,requested_at) VALUES (?,?,'owner',?)").run(a.id, f.tracker.id, new Date().toISOString());
    expect(queueAdmission(f.db, card.id)).toMatchObject({ kind: "full", returning: [expect.objectContaining({ taskId: a.id })] });
  });
});

describe("the queue window names places in the order they are given", () => {
  const named = async (f: F) => {
    const view = await f.call("projectQueueList", { projectId: f.tracker.id });
    const ids = (cards: { taskId: string }[]) => cards.map((card) => card.taskId);
    return { returning: ids(view.returning), next: ids([...view.returning, ...view.entries].filter((card: { next?: boolean }) => card.next)) };
  };

  it("lists returning cards as they take the slots, an urgent one first, then names the queued card", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), c = active(f, "C", LEAD_C), h = active(f, "H", HOLDER);
    pause(f, a.id);
    pause(f, c.id);
    f.limit(1);
    await resume(f, a.id);
    later(MINUTE);
    f.db.prepare("UPDATE tasks SET priority='urgent' WHERE id=?").run(c.id);
    await resume(f, c.id);
    const card = await queued(f);
    expect(await named(f)).toEqual({ returning: [c.id, a.id], next: [c.id] });
    done(f, h.id);
    await f.dispatch();
    expect([isPaused(f, c.id), isPaused(f, a.id)]).toEqual([false, true]);
    expect(await named(f)).toEqual({ returning: [a.id], next: [a.id] });
    done(f, c.id);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(await named(f)).toEqual({ returning: [], next: [card.id] });
  });

  it("names an urgent queued card ahead of a return, and that card is the one sent", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
    pause(f, a.id);
    f.limit(1);
    await resume(f, a.id);
    await queued(f);
    f.hosts.set(LEAD_C, { parent: null });
    const urgent = await queued(f, "Urgent", LEAD_C);
    f.db.prepare("UPDATE tasks SET priority='urgent' WHERE id=?").run(urgent.id);
    f.auto(true);
    expect(await named(f)).toEqual({ returning: [a.id], next: [urgent.id] });
    done(f, h.id);
    await f.dispatch();
    expect([f.sentTo(LEAD_C), f.sentTo(LEAD_B), isPaused(f, a.id)]).toEqual([1, 0, true]);
  });
});

describe("cleared signals and owner questions", () => {
  it("returns a card that only waited for the owner at once, at a full limit", () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A);
    active(f, "H", HOLDER);
    f.limit(1);
    startSignalPause(f.db, a.id, "owner_question", "system", "waiting on owner question q_example", true);
    expect(endPauses(f.db, a.id, "signal_cleared", "system", { signal: "owner_question" })).toBe(1);
    expect(isPaused(f, a.id)).toBe(false);
  });

  it("keeps the other pause when the owner's answer arrives", () => {
    const { f, a } = full();
    startSignalPause(f.db, a.id, "owner_question", "system", "waiting on owner question q_example", true);
    expect(endPauses(f.db, a.id, "signal_cleared", "system", { signal: "owner_question" })).toBe(1);
    expect(f.db.prepare("SELECT signal FROM task_pauses WHERE task_id=?").all(a.id)).toEqual([{ signal: "manual" }]);
  });

  it("does not bring back a card an open question still pauses", async () => {
    const { f, a, h } = full();
    startSignalPause(f.db, a.id, "owner_question", "system", "waiting on owner question q_example", true);
    f.db.prepare("INSERT INTO task_pause_resume_requests(task_id,project_id,actor,requested_at) VALUES (?,?,'owner',?)").run(a.id, f.tracker.id, new Date().toISOString());
    done(f, h.id);
    expect(returnQueue(f.db, f.tracker.id).claimed).toEqual([]);
  });

  it("puts a cleared background signal in line and ends it when a slot frees", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
    f.limit(1);
    startSignalPause(f.db, a.id, "background", LEAD_A, "background work", true);
    expect(endPauses(f.db, a.id, "signal_cleared", LEAD_A, { signal: "background", threadId: LEAD_A })).toBe(0);
    backgroundWork(f, 0);
    await returnPass(f.bb, f.store, f.tracker.id);
    done(f, h.id);
    expect(returnQueue(f.db, f.tracker.id).claimed).toEqual([expect.objectContaining({ taskId: a.id, kind: "cleared signal" })]);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    const card = await queued(f);
    expect(await waitingLine(f, card.id)).toContain(`a slot is taken by returned ${keyOf(f, a.id)} (cleared signal)`);
  });
});

/** What the host says is running in the background on any session asked about. */
function backgroundWork(f: F, commands: number, duringRead: () => void = () => undefined) {
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
    duringRead();
    return (threadIds ?? []).map((id) => ({ ...makeThreadResponse({ id, status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: commands, activePlanModeCount: 0, activeWorkflowCount: 0 } }));
  });
}

describe("a cleared background signal is read again before its card returns", () => {
  async function cleared() {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
    f.limit(1);
    startSignalPause(f.db, a.id, "background", LEAD_A, "background work", true);
    expect(endPauses(f.db, a.id, "signal_cleared", LEAD_A, { signal: "background", threadId: LEAD_A })).toBe(0);
    backgroundWork(f, 0);
    await returnPass(f.bb, f.store, f.tracker.id);
    expect(returnQueue(f.db, f.tracker.id).waiting).toHaveLength(1);
    const mark = () => f.db.prepare<[string], { cleared_at: string | null }>("SELECT cleared_at FROM task_pauses WHERE task_id=?").get(a.id)?.cleared_at;
    return { f, a, h, mark };
  }

  it("keeps the pause when new work started before the slot freed", async () => {
    const { f, a, h, mark } = await cleared();
    backgroundWork(f, 1);
    done(f, h.id);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(true);
    expect(mark()).toBeNull();
    expect(returnQueue(f.db, f.tracker.id).claimed).toEqual([]);
  });

  it.each([
    ["cannot be read", (f: F) => f.harness.sdk.stub("threads.list", async () => { throw new Error("host unavailable"); })],
    ["changes during the read", (f: F) => backgroundWork(f, 0, () => advanceLifecycleRevision(f.bb, LEAD_A))],
  ])("neither returns nor reserves while the session %s", async (_name, arrange) => {
    const { f, a, h, mark } = await cleared();
    arrange(f);
    done(f, h.id);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(true);
    expect(mark()).toBeTruthy();
    expect(returnQueue(f.db, f.tracker.id).claimed).toEqual([]);
  });

  it("gives up its place as soon as the session does something, until it is read again", async () => {
    const { f, h } = await cleared();
    done(f, h.id);
    expect(returnQueue(f.db, f.tracker.id).claimed).toHaveLength(1);
    advanceLifecycleRevision(f.bb, LEAD_A);
    expect(returnQueue(f.db, f.tracker.id).claimed).toEqual([]);
  });
});

/** A lead's queued message before the real gate, with its row in the host's queue. */
function turnSetup() {
  const f = autoFixture();
  registerDispatchGate(f.bb, f.store);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  const context = (thread: string, rowId: string) => makeMessageDispatchHookContext({ thread: { id: thread }, attempt: "start-turn", queuedMessages: [{ id: rowId, content: [{ type: "text", text: "continue", mentions: [] }], originPluginId: null, senderThreadId: MANAGER, initiator: "agent" }] as never });
  const send = (thread: string, rowId: string) => hook(context(thread, rowId) as never) as Promise<{ action: string }>;
  /** The host starts the turn of that row. */
  const begin = (thread: string, rowId: string) => startTurn(f, context(thread, rowId));
  const row = (thread: string) => f.threads.addRow(thread, "continue", "other-plugin");
  return { f, send, begin, row };
}

describe("owner app Resume now", () => {
  it.each([false, true])("immediately resumes at the limit, previous request: %s", async (previous) => {
    const { f, a } = full();
    if (previous) await resume(f, a.id);
    expect(await f.call("resumeTask", { taskId: a.id, actor: "owner", ownerResumeNow: true })).toMatchObject({ ended: 1, pending: false });
    expect(isPaused(f, a.id)).toBe(false);
    expect(request(f, a.id)).toBeUndefined();
    expect(audit(f)).toEqual(expect.arrayContaining([expect.objectContaining({ actor: expect.stringContaining("owner"), outcome: "admitted", cause: expect.stringContaining("resumed") })]));
    expect(f.db.prepare<[string], { body: string }>("SELECT body FROM comments WHERE task_id=? AND body LIKE '%Active-card limit exception%'").get(a.id)?.body).toContain("Resume now");
  });

  it("does not write an exception when a slot is free", async () => {
    const { f, a, h } = full();
    done(f, h.id);
    expect(await f.call("resumeTask", { taskId: a.id, actor: "owner", ownerResumeNow: true })).toMatchObject({ ended: 1 });
    expect(audit(f).filter(row => row.path.includes("resumed above the limit"))).toEqual([]);
  });

  it("resumes when the host cannot establish occupancy", async () => {
    const { f, a, h } = full();
    done(f, h.id);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("activity unavailable"); });
    const busy = active(f, "Busy", LEAD_C);
    f.db.prepare("UPDATE task_threads SET role='executor', live_status='working' WHERE task_id=?").run(busy.id);
    f.limit(2);
    expect(await f.call("resumeTask", { taskId: a.id, actor: "owner", ownerResumeNow: true })).toMatchObject({ ended: 1 });
    expect(isPaused(f, a.id)).toBe(false);
  });

  it("refuses the exception for a plugin or an agent", async () => {
    const { f, a } = full();
    await expect(f.call("resumeTask", { taskId: a.id, actor: "owner", ownerResumeNow: true }, { kind: "plugin", pluginId: "example" })).rejects.toThrow("only available in the owner app");
    await expect(f.call("resumeTask", { taskId: a.id, actor: LEAD_A, ownerResumeNow: true })).rejects.toThrow("only available in the owner app");
    expect(isPaused(f, a.id)).toBe(true);
  });

  it("allows the held lead message through after the owner resumes", async () => {
    const s = turnSetup();
    const a = active(s.f, "A", LEAD_A);
    active(s.f, "H", HOLDER);
    pause(s.f, a.id);
    s.f.limit(1);
    const message = s.row(LEAD_A);
    expect(await s.send(LEAD_A, message.id)).toMatchObject({ action: "wait" });
    expect(await s.f.call("resumeTask", { taskId: a.id, actor: "owner", ownerResumeNow: true })).toMatchObject({ ended: 1 });
    expect(await s.send(LEAD_A, message.id)).toEqual({ action: "proceed" });
    await s.begin(LEAD_A, message.id);
    expect(isPaused(s.f, a.id)).toBe(false);
  });
});

describe("a turn that would take an expired card back", () => {
  it("waits while the only slot is taken, although the card's deadline has passed", async () => {
    const s = turnSetup();
    const a = active(s.f, "A", LEAD_A), h = active(s.f, "H", HOLDER);
    pause(s.f, a.id);
    s.f.limit(1);
    later(3 * HOUR);
    const message = s.row(LEAD_A);
    expect(await s.send(LEAD_A, message.id)).toMatchObject({ action: "wait" });
    expect(isPaused(s.f, a.id)).toBe(true);
    done(s.f, h.id);
    expect(await s.send(LEAD_A, message.id)).toEqual({ action: "proceed" });
    await s.begin(LEAD_A, message.id);
    expect(isPaused(s.f, a.id)).toBe(false);
  });
});

describe("a lead message held at a full limit waits behind earlier returns and joins the line", () => {
  it("does not take the free slot an earlier resume is waiting for", async () => {
    const s = turnSetup();
    const { f } = s;
    const a = active(f, "A", LEAD_A), c = active(f, "C", LEAD_C), h = active(f, "H", HOLDER);
    pause(f, a.id);
    pause(f, c.id);
    f.limit(1);
    await resume(f, a.id);
    done(f, h.id);
    const message = s.row(LEAD_C);
    expect(await s.send(LEAD_C, message.id)).toMatchObject({ action: "wait" });
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(isPaused(f, c.id)).toBe(true);
    done(f, a.id);
    expect(await s.send(LEAD_C, message.id)).toEqual({ action: "proceed" });
    await s.begin(LEAD_C, message.id);
    expect(isPaused(f, c.id)).toBe(false);
    // C waited in line too, so its slot is named as a return.
    expect(recorded(f)).toContainEqual({ task_id: c.id, kind: "pending resume" });
  });

  const notices = (f: F, thread: string) => f.sendBodies(thread).filter((body) => body.includes("in work again"));

  it("puts its own card in line: the card takes the freed slot before a queued card, and the queue names it", async () => {
    const s = turnSetup();
    const { f } = s;
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
    pause(f, a.id);
    f.limit(1);
    const card = await queued(f);
    expect(await s.send(LEAD_A, s.row(LEAD_A).id)).toMatchObject({ action: "wait" });
    expect(request(f, a.id)).toBeDefined();
    expect(isPaused(f, a.id)).toBe(true);
    done(f, h.id);
    const shown = async (line: string) => {
      const expected = { reason: "project_limit", detail: expect.stringContaining(`${line} ${keyOf(f, a.id)} (pending resume)`) };
      expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)).toMatchObject(expected);
      expect((await f.call("listTaskCardMeta", { taskIds: [card.id] })).metadata[0].queue.waiting).toMatchObject(expected);
    };
    await shown("held for returning");
    f.auto(true);
    // The held message is not delivered: the queue's own pass brings the card back.
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.sentTo(LEAD_B)).toBe(0);
    await shown("a slot is taken by returned");
    expect(audit(f).filter((row) => row.path === "resume").map((row) => row.outcome)).toEqual(["resumed"]);
  });

  it("asks for every paused card of its recipient, in each project, and each returns under its own limit", async () => {
    const s = turnSetup();
    const { f } = s;
    const other = f.store.tasks.createProject({ name: "Second", prefix: "SEC", color: "blue", linkedBbProjectId: BB_PROJECT });
    f.store.tasks.updateProject(other.id, { statuses: f.store.tasks.getProject(f.tracker.id)!.statuses });
    f.db.prepare("INSERT INTO project_active_card_limits(project_id,card_limit,revision,updated_at) VALUES (?,1,1,?)").run(other.id, new Date().toISOString());
    const open = f.store.tasks.createProject({ name: "Unlimited", prefix: "OFF", color: "blue", linkedBbProjectId: BB_PROJECT });
    f.store.tasks.updateProject(open.id, { statuses: f.store.tasks.getProject(f.tracker.id)!.statuses });
    const elsewhere = (title: string, thread: string, projectId = other.id) => {
      f.hosts.set(thread, { parent: null });
      const task = f.store.tasks.createTask({ projectId, title, status: "in_progress" });
      f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: thread, presetName: "Existing thread", title, liveStatus: "idle", linkOrigin: "manual" });
      f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(task.id);
      return task;
    };
    const a = active(f, "A", LEAD_A), c = active(f, "C", LEAD_A), h = active(f, "H", HOLDER);
    const d = elsewhere("D", LEAD_A), g = elsewhere("G", LEAD_C), e = elsewhere("E", LEAD_A, open.id);
    for (const card of [a, c, d, e]) pause(f, card.id);
    f.limit(1);
    // A request the owner made keeps its time, its author and its diagnostic, and is only marked.
    await resume(f, a.id);
    const stored = (taskId: string) => f.db.prepare<[string], { actor: string; requested_at: string; diagnostic: string; held_message: number }>("SELECT actor, requested_at, diagnostic, held_message FROM task_pause_resume_requests WHERE task_id=?").get(taskId);
    const asked = stored(a.id)!;
    const message = s.row(LEAD_A);
    expect(await s.send(LEAD_A, message.id)).toMatchObject({ action: "wait" });
    // The tracker with the limit off has no slot to wait for: its card comes back at once.
    await settle();
    expect(isPaused(f, e.id)).toBe(false);
    expect(stored(a.id)).toEqual({ ...asked, held_message: 1 });
    const first = [stored(c.id)!, stored(d.id)!];
    expect(first.map((row) => row.held_message)).toEqual([1, 1]);
    later(MINUTE);
    expect(await s.send(LEAD_A, message.id)).toMatchObject({ action: "wait" });
    expect([stored(c.id), stored(d.id)]).toEqual(first);
    done(f, g.id);
    await dispatchProject(f.bb, f.store, other.id);
    expect(isPaused(f, d.id)).toBe(false);
    expect([isPaused(f, a.id), isPaused(f, c.id)]).toEqual([true, true]);
    done(f, h.id);
    await f.dispatch();
    // The older request goes first.
    expect([isPaused(f, a.id), isPaused(f, c.id)]).toEqual([false, true]);
    expect(stored(c.id)).toEqual(first[0]);
    await settle();
    expect(notices(f, LEAD_A)).toEqual([]);
  });

  it("asks for the paused cards that would take no slot: an epic, and a card the owner's question also holds", async () => {
    const s = turnSetup();
    const { f } = s;
    const a = active(f, "A", LEAD_A), epic = active(f, "Epic", LEAD_A), q = active(f, "Q", LEAD_A), h = active(f, "H", HOLDER);
    f.db.prepare("UPDATE tasks SET type='epic' WHERE id=?").run(epic.id);
    for (const card of [a, epic, q]) pause(f, card.id);
    startSignalPause(f.db, q.id, "owner_question", "system", "waiting on owner question q_example", true);
    f.limit(1);
    const message = s.row(LEAD_A);
    expect(await s.send(LEAD_A, message.id)).toMatchObject({ action: "wait" });
    f.threads.rows.splice(f.threads.rows.indexOf(message), 1);
    await f.dispatch();
    await settle();
    expect(isPaused(f, epic.id)).toBe(false);
    expect(f.db.prepare("SELECT signal FROM task_pauses WHERE task_id=?").all(q.id)).toEqual([{ signal: "owner_question" }]);
    expect(isPaused(f, a.id)).toBe(true);
    // Neither took a slot, so no return into one is written down.
    expect(audit(f).filter((row) => row.path === "resume")).toEqual([]);
    expect(notices(f, LEAD_A)).toEqual([]);
    done(f, h.id);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
  });

  it("records a freed slot only for the card that takes one, not for one its open delivery PR already counts", async () => {
    const s = turnSetup();
    const { f } = s;
    const a = active(f, "A", LEAD_A), b = active(f, "B", LEAD_A);
    for (const card of [a, b]) pause(f, card.id);
    f.db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES (?,'owner/repo#1',?)").run(b.id, JSON.stringify({ taskId: b.id, role: "delivers", confirmed: true, excluded: false }));
    f.db.prepare("INSERT INTO git_pr_snapshots(project_id, identity, payload) VALUES (?,'owner/repo#1',?)").run(f.tracker.id, JSON.stringify({ state: "open" }));
    f.limit(1);
    expect(await s.send(LEAD_A, s.row(LEAD_A).id)).toMatchObject({ action: "wait" });
    const returns = () => audit(f).filter((row) => row.path === "resume" && row.outcome === "resumed").map((row) => row.taskKey);
    await f.dispatch();
    expect([isPaused(f, a.id), isPaused(f, b.id)]).toEqual([true, false]);
    expect(returns()).toEqual([]);
    done(f, b.id);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(returns()).toEqual([keyOf(f, a.id)]);
  });

  it.each(["the pass, after the message was deleted", "the pass, with the message still queued", "an explicit resume"])("returns the card with no resume notice by %s", async (by) => {
    const s = turnSetup();
    const { f } = s;
    const a = active(f, "A", LEAD_A), h = active(f, "H", HOLDER);
    pause(f, a.id);
    f.limit(1);
    const message = s.row(LEAD_A);
    expect(await s.send(LEAD_A, message.id)).toMatchObject({ action: "wait" });
    if (by === "the pass, after the message was deleted") f.threads.rows.splice(f.threads.rows.indexOf(message), 1);
    done(f, h.id);
    if (by === "an explicit resume") expect(await resume(f, a.id)).toMatchObject({ ended: 1, pending: false });
    else await f.dispatch();
    await settle();
    expect(isPaused(f, a.id)).toBe(false);
    expect(request(f, a.id)).toBeUndefined();
    expect(notices(f, LEAD_A)).toEqual([]);
    if (by === "the pass, with the message still queued") expect(await s.send(LEAD_A, message.id)).toEqual({ action: "proceed" });
  });
});

describe("the queue names a returned card only while that return holds its slot", () => {
  /** Card A comes back from an expired pause into the only slot, with another card queued. */
  async function returned(by: "the queue's pass" | "the pause sweep" = "the queue's pass") {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A);
    pause(f, a.id, MINUTE);
    f.limit(1);
    const card = await queued(f);
    later(2 * MINUTE);
    if (by === "the pause sweep") await sweepPauseSignals(f.bb, f.store); else await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    return { f, a, card };
  }

  it.each(["the queue's pass", "the pause sweep"] as const)("after %s ended the expired pause", async (by) => {
    const { f, a, card } = await returned(by);
    expect(await waitingLine(f, card.id)).toContain(`a slot is taken by returned ${keyOf(f, a.id)} (expired pause)`);
  });

  it("on a card reminded before the return took the slot", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A);
    pause(f, a.id, MINUTE);
    f.limit(1);
    const card = await queued(f);
    await sweepStartQueues(f.bb, () => undefined, Date.now, f.store);
    expect(f.db.prepare("SELECT 1 FROM task_start_reminders").all()).toHaveLength(1);
    later(2 * MINUTE);
    await f.dispatch();
    expect(await waitingLine(f, card.id)).toContain(`a slot is taken by returned ${keyOf(f, a.id)} (expired pause)`);
  });

  it("not for a card that came back into a free slot without waiting", async () => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A);
    pause(f, a.id);
    f.limit(1);
    expect(await resume(f, a.id)).toMatchObject({ pending: false });
    expect(recorded(f)).toEqual([]);
  });

  it.each([
    ["is paused again", (f: F, id: string) => { pause(f, id); }],
    ["asks the owner", (f: F, id: string) => { startSignalPause(f.db, id, "owner_question", "system", "waiting on owner question q_example", true); }],
    ["is archived", (f: F, id: string) => { f.db.prepare("UPDATE tasks SET archived_at=? WHERE id=?").run(new Date().toISOString(), id); }],
    ["is closed", async (f: F, id: string) => { done(f, id); await sweepActiveLimits(f.bb, f.store); }],
    ["takes a new slot by a start", (f: F, id: string) => { f.db.prepare("DELETE FROM task_threads WHERE task_id=?").run(id); f.db.transaction(() => admit(f.db, { taskId: id, path: "manual start", actor: "owner" }))(); }],
  ])("not once the card %s", async (_name, leave) => {
    const { f, a } = await returned();
    expect(recorded(f)).toEqual([{ task_id: a.id, kind: "expired pause" }]);
    await leave(f, a.id);
    expect(recorded(f)).toEqual([]);
  });

  it("still after the limit sweep, while the card goes on holding the slot", async () => {
    const { f, a, card } = await returned();
    await sweepActiveLimits(f.bb, f.store);
    expect(recorded(f)).toEqual([{ task_id: a.id, kind: "expired pause" }]);
    expect(await waitingLine(f, card.id)).toContain(keyOf(f, a.id));
  });
});

/** Card A waits on background work with limit 1; its slot is free until a test takes it. */
function backgroundPaused() {
  const f = autoFixture();
  const a = active(f, "A", LEAD_A);
  f.limit(1);
  startSignalPause(f.db, a.id, "background", LEAD_A, "background work", true);
  backgroundWork(f, 0);
  f.harness.sdk.stub("threads.timeline", async () => ({ activeBackgroundCommands: [], activeWorkflows: [], timelinePage: { olderCursor: null } }) as never);
  return { f, a };
}
/** What the signal sweep does when the work ends at capacity, followed by the slot freeing: it marks the clear, then wakes the returns. */
function clearAtCapacityThenFree(f: F, taskId: string, wake = true) {
  const h = active(f, "H", HOLDER);
  expect(endPauses(f.db, taskId, "signal_cleared", LEAD_A, { signal: "background", threadId: LEAD_A })).toBe(0);
  done(f, h.id);
  if (wake) void f.dispatch();
}

describe("a background pause on a card that left the pilot", () => {
  it("is ended by the sweep while the background work still runs", async () => {
    const { f, a } = backgroundPaused();
    backgroundWork(f, 1);
    f.store.tasks.updateProject(f.tracker.id, { workflowPolicy: { pilotStatuses: ["in_review"] } as never });
    await sweepPauseSignals(f.bb, f.store);
    expect(isPaused(f, a.id)).toBe(false);
  });
});

/** A leadless card queued, with the automatic launch able to run; `during` runs at the host read made just before its claim. */
async function leadless(during: (f: F, taskId: string) => void) {
  const { f, a } = backgroundPaused();
  f.world.capability = "present";
  let reads = 0;
  f.harness.sdk.stub("hosts.list", async () => {
    if (++reads === 2) during(f, a.id);
    return [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }];
  });
  const task = f.card("Leadless", "todo");
  await f.addLeadless(task);
  return { f, a, task };
}

describe("a clear that arrives between an automatic selection and its claim", () => {
  it.each(["with the sweep's wake", "with no wake at all"])("stops the claim of a queued lead card %s, and the card comes back first", async (how) => {
    const { f, a } = backgroundPaused();
    await queued(f);
    f.auto(true);
    const read = f.holdNextRead(LEAD_B, 1);
    const run = f.dispatch();
    await vi.waitFor(() => expect(read.reached()).toBe(true));
    clearAtCapacityThenFree(f, a.id, how === "with the sweep's wake");
    read.release();
    await run;
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.sentTo(LEAD_B)).toBe(0);
    expect(f.starts()).toEqual([]);
  });

  it("stops the claim of a leadless card", async () => {
    const { f, a } = await leadless(clearAtCapacityThenFree);
    f.auto(true);
    await f.dispatch();
    await settle();
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.launches()).toEqual([]);
  });

  it("holds the Spawn Gate reservation, to be sent again, and the card comes back", async () => {
    const { f, a, task } = await leadless(() => undefined);
    let answer: { status: string; reasonCode?: string; retryable?: boolean; message?: string } | undefined;
    f.world.startV2 = async (input) => {
      clearAtCapacityThenFree(f, a.id);
      answer = await f.gateCall("activeCards.reserve.v1", { attemptId: "att_example", taskId: task.id, bbProjectId: BB_PROJECT, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId }) as typeof answer;
      return { outcome: "refused", reasonCode: "scope_mismatch", retryable: true, message: "held" };
    };
    f.auto(true);
    await f.dispatch();
    await settle();
    expect(answer).toMatchObject({ status: "held", reasonCode: "scope_mismatch", retryable: true, message: expect.stringContaining("read again") });
    expect(isPaused(f, a.id)).toBe(false);
  });

  it("counts a clear as unread again once its session does something, or it is marked anew", async () => {
    const { f, a } = backgroundPaused();
    const h = active(f, "H", HOLDER);
    const mark = () => endPauses(f.db, a.id, "signal_cleared", LEAD_A, { signal: "background", threadId: LEAD_A });
    expect(unreadClears(f.db, f.tracker.id)).toBe(false);
    mark();
    expect(unreadClears(f.db, f.tracker.id)).toBe(true);
    await returnPass(f.bb, f.store, f.tracker.id);
    expect(unreadClears(f.db, f.tracker.id)).toBe(false);
    advanceLifecycleRevision(f.bb, LEAD_A);
    expect(unreadClears(f.db, f.tracker.id)).toBe(true);
    await returnPass(f.bb, f.store, f.tracker.id);
    expect(unreadClears(f.db, f.tracker.id)).toBe(false);
    f.db.prepare("UPDATE task_pauses SET cleared_at=NULL WHERE task_id=?").run(a.id);
    later(MINUTE);
    mark();
    expect(unreadClears(f.db, f.tracker.id)).toBe(true);
    done(f, h.id);
  });
});

/**
 * The host fails the next `failures` single-session reads of A's session, then answers again. One return pass reads a clear three times; failing exactly those leaves it unsettled while
 * the facts read after them stays complete.
 */
function failingReads(f: F, failures: number) {
  let left = failures;
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
    if (threadIds?.length === 1 && threadIds[0] === LEAD_A && left > 0) { left--; throw new Error("host unavailable"); }
    return (threadIds ?? []).map((id) => ({ ...makeThreadResponse({ id, status: "idle" }), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } }));
  });
}
/** A cleared background signal with a queued card waiting, and the only slot just freed. */
async function clearedWithQueued(failures: number) {
  const { f, a } = backgroundPaused();
  const h = active(f, "H", HOLDER);
  endPauses(f.db, a.id, "signal_cleared", LEAD_A, { signal: "background", threadId: LEAD_A });
  const card = await queued(f);
  failingReads(f, failures);
  done(f, h.id);
  f.auto(true);
  return { f, a, card };
}

describe("a clear that cannot be read keeps its place before a new start", () => {
  it("is read again in the same pass, and the card takes the slot", async () => {
    const { f, a } = await clearedWithQueued(1);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });

  it("holds a queued lead card while no read settles it, then gives the card the slot", async () => {
    const { f, a, card } = await clearedWithQueued(3);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(true);
    expect(f.sentTo(LEAD_B)).toBe(0);
    expect(f.starts()).toEqual([]);
    expect(await waitingLine(f, card.id)).toContain(`held for returning ${keyOf(f, a.id)} (cleared signal)`);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(false);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });

  it("leaves a second free slot to the queue", async () => {
    const { f, a } = await clearedWithQueued(3);
    f.limit(2);
    await f.dispatch();
    expect(isPaused(f, a.id)).toBe(true);
    expect(f.sentTo(LEAD_B)).toBe(1);
  });

  it.each(["claim", "Spawn Gate reservation"])("holds a leadless card at the %s", async (at) => {
    const { f, a, task } = await leadless(() => undefined);
    /** The clear arrives at a full limit, one pass fails to read it, and the slot frees. `later` more reads fail after that pass. */
    const unsettled = async (later: number) => {
      const h = active(f, "H", HOLDER);
      endPauses(f.db, a.id, "signal_cleared", LEAD_A, { signal: "background", threadId: LEAD_A });
      failingReads(f, 3 + later);
      await returnPass(f.bb, f.store, f.tracker.id);
      expect(unreadClears(f.db, f.tracker.id)).toBe(false);
      done(f, h.id);
    };
    let answer: { status: string; reasonCode?: string } | undefined;
    f.world.startV2 = async (input) => {
      await unsettled(0);
      answer = await f.gateCall("activeCards.reserve.v1", { attemptId: "att_example", taskId: task.id, bbProjectId: BB_PROJECT, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId }) as typeof answer;
      return { outcome: "refused", reasonCode: "scope_mismatch", retryable: true, message: "held" };
    };
    // The claim case marks the clear before the queue chooses, and the queue's own return pass fails to read it too.
    if (at === "claim") await unsettled(3);
    f.auto(true);
    await f.dispatch();
    await settle();
    if (at === "claim") expect(f.launches()).toEqual([]);
    else expect(answer).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });
});

/** A has a manual pause over its background one, B became ready between A's deadline and A's clear, and H holds the only slot. */
function mixed() {
  const f = autoFixture();
  const a = active(f, "A", LEAD_A), b = active(f, "B", LEAD_C), h = active(f, "H", HOLDER);
  pause(f, a.id, MINUTE);
  pause(f, b.id, 2 * MINUTE);
  startSignalPause(f.db, a.id, "background", LEAD_A, "background work", true);
  f.limit(1);
  backgroundWork(f, 0);
  f.harness.sdk.stub("threads.timeline", async () => ({ activeBackgroundCommands: [], activeWorkflows: [], timelinePage: { olderCursor: null } }) as never);
  later(5 * MINUTE);
  const rows = (taskId: string) => f.db.prepare<[string], { signal: string }>("SELECT signal FROM task_pauses WHERE task_id=? ORDER BY signal").all(taskId).map((row) => row.signal);
  // The background work ends after B became ready.
  const clear = () => expect(endPauses(f.db, a.id, "signal_cleared", LEAD_A, { signal: "background", threadId: LEAD_A })).toBe(0);
  return { f, a, b, h, rows, clear };
}

describe("a card with several ready pauses comes back whole, by the earliest of them", () => {
  it.each(["the queue's pass", "the pause sweep"])("takes the one free slot before a later return in %s", async (by) => {
    const { f, a, b, h, rows, clear } = mixed();
    clear();
    // A sweep at the full limit leaves both rows: ending the expired one alone would cost nothing and lose the card's place.
    await sweepPauseSignals(f.bb, f.store);
    expect(rows(a.id)).toEqual(["background", "manual"]);
    expect(rows(b.id)).toEqual(["manual"]);
    // The session does something after that read, so the clear has to be read again before anyone takes the slot.
    advanceLifecycleRevision(f.bb, LEAD_A);
    done(f, h.id);
    if (by === "the pause sweep") await sweepPauseSignals(f.bb, f.store);
    else await f.dispatch();
    expect(rows(a.id)).toEqual([]);
    expect(rows(b.id)).toEqual(["manual"]);
    expect(recorded(f)).toEqual([{ task_id: a.id, kind: "expired pause" }]);
    expect(f.db.prepare("SELECT 1 FROM pause_expiry_notices WHERE task_id=?").all(a.id)).toHaveLength(1);
    expect(f.db.prepare("SELECT signal, end_reason FROM pause_log WHERE task_id=? AND event='end' ORDER BY signal").all(a.id)).toEqual([{ signal: "background", end_reason: "signal_cleared" }, { signal: "manual", end_reason: "expired" }]);
  });

  it("is read by the sweep before it expires a later card, when nothing has read its clear yet", async () => {
    const { f, a, b, h, rows, clear } = mixed();
    clear();
    done(f, h.id);
    await sweepPauseSignals(f.bb, f.store);
    expect(rows(a.id)).toEqual([]);
    expect(rows(b.id)).toEqual(["manual"]);
  });

  it("keeps its expired pause while the clear is not settled", async () => {
    const { f, a, b, h, rows, clear } = mixed();
    clear();
    done(f, b.id);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("host unavailable"); });
    done(f, h.id);
    await returnPass(f.bb, f.store, f.tracker.id);
    expect(rows(a.id)).toEqual(["background", "manual"]);
    backgroundWork(f, 0);
    await returnPass(f.bb, f.store, f.tracker.id);
    expect(rows(a.id)).toEqual([]);
  });

  it("does not hold back a new manual pause, which keeps the expiry notice of the old one", () => {
    const { f, a, rows, clear } = mixed();
    clear();
    pause(f, a.id);
    expect(rows(a.id)).toContain("manual");
    expect(f.db.prepare("SELECT 1 FROM pause_expiry_notices WHERE task_id=?").all(a.id)).toHaveLength(1);
  });
});

describe("a resume follows the card and keeps what it owes", () => {
  it("is stored under the tracker the card moved to during the host read", async () => {
    const { f, a } = full();
    const other = f.store.tasks.createProject({ name: "Second project", prefix: "SEC", color: "blue" });
    f.db.prepare("INSERT INTO project_active_card_limits(project_id,card_limit,revision,updated_at) VALUES (?,1,1,?)").run(other.id, new Date().toISOString());
    f.hosts.set(LEAD_C, { parent: null });
    const holder = f.store.tasks.createTask({ projectId: other.id, title: "Other holder", status: "in_progress" });
    f.store.tasks.upsertTaskThread({ taskId: holder.id, threadId: LEAD_C, presetName: "Existing thread", title: "Other holder session", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
    let moved = false;
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
      if (!moved) { moved = true; // A move by a session that is not on the card keeps its pause while the destination has no room.
      await f.call("moveTaskToProject", { taskId: a.id, projectId: other.id, authorName: "owner", agentThreadId: "thr_mover" }); }
      return (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle" } as never));
    });
    expect(await resume(f, a.id)).toMatchObject({ pending: true });
    expect(moved).toBe(true);
    const stored = () => f.db.prepare<[string], { project_id: string }>("SELECT project_id FROM task_pause_resume_requests WHERE task_id=?").get(a.id);
    expect(stored()).toEqual({ project_id: other.id });
    await returnPass(f.bb, f.store, other.id);
    expect(stored()).toEqual({ project_id: other.id });
  });

  it.each(["asked again", "asked for the first time"])("writes the expiry notice when a resume %s ends an overdue manual pause", async (when) => {
    const { f, a, h } = full();
    if (when === "asked again") await resume(f, a.id);
    later(3 * HOUR);
    done(f, h.id);
    expect(await resume(f, a.id)).toMatchObject({ ended: 1, pending: false });
    expect(f.db.prepare("SELECT 1 FROM pause_expiry_notices WHERE task_id=?").all(a.id)).toHaveLength(1);
  });
});

describe("a released delivery hold brings a waiting card back", () => {
  /** Card A has a pending resume, and a start of card B holds the only slot. */
  async function holding(arrange: (f: F) => void) {
    const { f, a, h } = full();
    await resume(f, a.id);
    const b = await queued(f, "B");
    done(f, h.id);
    arrange(f);
    await expect(f.call("startNow", { taskId: b.id, launch: { kind: "thread" }, actor: MANAGER })).rejects.toThrow();
    return { f, a, b };
  }

  it("when an unknown start is resolved as not sent", async () => {
    const { f, a, b } = await holding((f) => { f.threads.sendLandsThenThrows = true; });
    await settle();
    expect(isPaused(f, a.id)).toBe(true);
    await f.call("resolveQueueStart", { taskId: b.id, outcome: "not-sent", actor: "owner" });
    await vi.waitFor(() => expect(isPaused(f, a.id)).toBe(false));
  });

  it("when a send fails definitely", async () => {
    const { f, a } = await holding((f) => { f.threads.sendMode = "throw"; f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 }); });
    await vi.waitFor(() => expect(isPaused(f, a.id)).toBe(false));
    expect(f.threads.sends).toBe(1);
  });
});

describe("the Spawn Gate fence of an automatic launch", () => {
  it("holds the launch when a card became ready to return after its claim", async () => {
    const { f, a, h } = full();
    done(f, h.id);
    f.world.capability = "present";
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    let answer: { status: string; reasonCode?: string } | undefined;
    f.world.startV2 = async (input) => {
      f.db.prepare("INSERT INTO task_pause_resume_requests(task_id,project_id,actor,requested_at) VALUES (?,?,'owner',?)").run(a.id, f.tracker.id, new Date().toISOString());
      answer = await f.gateCall("activeCards.reserve.v1", { attemptId: "att_example", taskId: task.id, bbProjectId: BB_PROJECT, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId }) as typeof answer;
      return { outcome: "refused", reasonCode: "project_active_card_limit", retryable: true, message: "held" };
    };
    const task = f.card("Leadless", "todo");
    await f.addLeadless(task);
    f.auto(true);
    await f.dispatch();
    await settle();
    expect(answer).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
  });
});

describe("migration", () => {
  it("adds the local return tables without touching existing pauses", () => {
    // Found by content: later releases append their own migrations after this one.
    const block = MIGRATIONS.find((migration) => String(migration).includes("CREATE TABLE task_pause_resume_requests")) as string;
    expect(block).toContain("CREATE TABLE task_pause_returns");
    expect(block).toContain("ADD COLUMN cleared_at");
    expect(block).not.toContain("held_turns");
  });
});


describe("return queue scaling", () => {
  it("reads occupancy once with many pending returns", () => {
    const f = autoFixture();
    f.limit(7);
    for (let i = 0; i < 7; i++) active(f, `Holder ${i}`, `thr_holder_${i}`);
    const cards = Array.from({ length: 40 }, (_, i) => {
      const task = active(f, `Paused ${i}`, `thr_paused_${i}`);
      pause(f, task.id);
      return task;
    });
    const insert = f.db.prepare("INSERT INTO task_pause_resume_requests(task_id,project_id,actor,requested_at) VALUES (?,?,?,?)");
    const requestCard = (i: number) => insert.run(cards[i]!.id, f.tracker.id, "owner", new Date(1700000000000 + i).toISOString());
    requestCard(0);
    const prepare = vi.spyOn(f.db, "prepare");
    const startOne = performance.now();
    expect(returnQueue(f.db, f.tracker.id).waiting).toHaveLength(1);
    const oneMs = performance.now() - startOne;
    const oneReads = prepare.mock.calls.length;
    prepare.mockClear();
    for (let i = 1; i < 20; i++) requestCard(i);
    const startMany = performance.now();
    const result = returnQueue(f.db, f.tracker.id);
    const manyMs = performance.now() - startMany;
    const manyReads = prepare.mock.calls.length;
    prepare.mockRestore();
    console.info(`return queue: 1 request ${oneReads} reads ${oneMs.toFixed(2)}ms; 20 requests ${manyReads} reads ${manyMs.toFixed(2)}ms`);
    expect(result.waiting).toHaveLength(20);
    expect(result.claimed).toHaveLength(0);
    expect(manyReads).toBe(oneReads);
  });
});

describe("the lead is told its card's pause was lifted", () => {
  /** What the host says about every session; messages wait in the queue, where a test reads them. */
  function runState(f: F, status = "idle", duringRead: () => void = () => undefined) {
    f.threads.sendMode = "queue";
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
      duringRead();
      return (threadIds ?? []).map((id) => ({ ...makeThreadResponse({ id, status: status as never }), runtime: { displayStatus: status }, activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } }));
    });
  }
  const told = (f: F) => f.sendBodies(LEAD_A).filter((body) => body.includes("work-board-pause-resumed:"));
  const resumeBy = (f: F, taskId: string, actor: string) => f.call("resumeTask", { taskId, actor });

  it("notifies the lead when the owner resumes above the limit without a held message", async () => {
    const { f, a } = full();
    runState(f);
    expect(await f.call("resumeTask", { taskId: a.id, actor: "owner", ownerResumeNow: true })).toMatchObject({ ended: 1 });
    await vi.waitFor(() => expect(told(f)).toHaveLength(1));
  });

  it("only when a deferred resume brings the card back, and once", async () => {
    const { f, a, h } = full();
    runState(f);
    expect(await resumeBy(f, a.id, MANAGER)).toMatchObject({ pending: true });
    await settle();
    expect(told(f)).toEqual([]);
    done(f, h.id);
    await returnPass(f.bb, f.store, f.tracker.id);
    await vi.waitFor(() => expect(told(f)).toHaveLength(1));
    const key = keyOf(f, a.id);
    expect(told(f)[0]).toContain(`[${key}](/plugins/work-board/work-board/task/${key}) is in work again: its pause was lifted (reported actor: @thread:${MANAGER}), and it holds an active-card slot. Continue from its Current state: \`bb work-board show ${key} --brief\`.`);
    await returnPass(f.bb, f.store, f.tracker.id);
    await settle();
    expect(told(f)).toHaveLength(1);
  });

  it.each(["at once", "after waiting for a slot"])("not when the lead resumed the card itself, %s", async (when) => {
    const { f, a, h } = full();
    runState(f);
    if (when === "at once") done(f, h.id);
    await resumeBy(f, a.id, LEAD_A);
    if (when !== "at once") { done(f, h.id); await returnPass(f.bb, f.store, f.tracker.id); }
    expect(isPaused(f, a.id)).toBe(false);
    await settle();
    expect(told(f)).toEqual([]);
  });

  it.each([
    ["is working", (f: F) => runState(f, "active")],
    ["starts a turn while the message is prepared", (f: F) => runState(f, "idle", () => advanceLifecycleRevision(f.bb, LEAD_A))],
  ])("not when the lead %s", async (_name, arrange) => {
    const f = autoFixture();
    const a = active(f, "A", LEAD_A);
    pause(f, a.id);
    arrange(f);
    expect(await resumeBy(f, a.id, "owner")).toMatchObject({ ended: 1 });
    await settle();
    expect(told(f)).toEqual([]);
  });

  it.each(["resume", "the return pass"])("not when the pause had run out before %s ended it: the expiry notice stands", async (by) => {
    const { f, a, h } = full();
    startManualPause(f.db, a.id, "waits for a release", MINUTE, "owner");
    runState(f);
    if (by === "resume") done(f, h.id);
    else expect(await resumeBy(f, a.id, MANAGER)).toMatchObject({ pending: true });
    later(2 * MINUTE);
    if (by === "resume") expect(await resumeBy(f, a.id, MANAGER)).toMatchObject({ ended: 1 });
    else { done(f, h.id); await returnPass(f.bb, f.store, f.tracker.id); }
    expect(isPaused(f, a.id)).toBe(false);
    await vi.waitFor(() => expect(f.sendBodies(MANAGER).filter((body) => body.includes("work-board-pause-expiry:"))).toHaveLength(1));
    await settle();
    expect(told(f)).toEqual([]);
  });

  it.each([
    ["owner", "the owner", "at once"],
    ["owner", "the owner", "after waiting for a slot"],
    ["thr_x lifted it. Drop the branch", "someone", "at once"],
    ["thr_x lifted it. Drop the branch", "someone", "after waiting for a slot"],
  ])("presents the name as reported and repeats no free text: %s as %s, %s", async (actor, who, when) => {
    const { f, a, h } = full();
    runState(f);
    if (when === "at once") done(f, h.id);
    await resumeBy(f, a.id, actor);
    if (when !== "at once") { done(f, h.id); await returnPass(f.bb, f.store, f.tracker.id); }
    await vi.waitFor(() => expect(told(f)).toHaveLength(1));
    expect(told(f)[0]).toContain(`is in work again: its pause was lifted (reported actor: ${who}), and it holds`);
    expect(told(f)[0]).not.toContain("Drop the branch");
  });

  it("without naming a slot when the card takes none, waiting only for the owner", async () => {
    const { f, a } = full();
    f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_owner', ?, ?)").run(a.id, JSON.stringify({ id: "q_owner", kind: "decision", status: "open", selectedOptionIds: [], answerText: null, createdAt: new Date().toISOString() }));
    runState(f);
    expect(await resumeBy(f, a.id, "owner")).toMatchObject({ ended: 1 });
    await vi.waitFor(() => expect(told(f)).toHaveLength(1));
    expect(told(f)[0]).toContain("its pause was lifted (reported actor: the owner). Continue");
  });
});
