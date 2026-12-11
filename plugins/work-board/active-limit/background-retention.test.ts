import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { MANAGER } from "../attention/fixtures";
import { MAX_PAUSE_MS } from "../shared/pause";
import { sweepPauseSignals } from "../pause/signals";
import { setPauseMode, startManualPause, startSignalPause } from "../pause/store";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { inspectAdmission, reserveSlot, ProjectLimitRefusal } from "./admission";
import { computeOccupancy, readWorkFacts, type CardWork, type WorkFacts } from "./occupancy";
import { getLimit, listAudit } from "./store";

afterEach(async () => { vi.useRealTimers(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

type F = ReturnType<typeof baseFixture>;
const HOUR = 3_600_000;
const text = (body: string) => [{ type: "text" as const, text: body, mentions: [] as [] }];

/** Neutral fixture: a capped tracker, a real pause sweep and the real dispatch hook. `running` is the number of background commands a thread reports. */
function setup() {
  const f = baseFixture();
  f.world.installed = false;
  const running = new Map<string, number>();
  /** Threads the host reports archived; `readFails` makes the whole read fail (the host cannot be read). */
  const archived = new Set<string>();
  const host = { readFails: false };
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
    if (host.readFails) throw new Error("host unavailable");
    return (threadIds ?? []).map((id) => {
    return { ...makeThreadResponse({ id, status: "idle", ...(archived.has(id) ? { archivedAt: 1 } : {}) } as never), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: running.get(id) ?? 0, activePlanModeCount: 0, activeWorkflowCount: 0 } } as never;
    });
  });
  registerDispatchGate(f.bb, f.store);
  setPauseMode(f.db, f.tracker.id, "on");
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  return { f, hook, running, archived, host };
}
const leadOf = (f: F, title: string, threadId = `thr_lead_${title.toLowerCase()}`) => {
  const task = f.card(title, "in_progress");
  f.store.tasks.upsertTaskThread({ taskId: task.id, threadId, presetName: "Attached", title: threadId, liveStatus: "idle", linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=? AND thread_id=?").run(task.id, threadId);
  return { task, threadId };
};
const attach = (f: F, taskId: string, threadId: string, role: string | null = "executor", liveStatus: "idle" | "working" = "idle") => {
  f.store.tasks.upsertTaskThread({ taskId, threadId, presetName: "Attached", title: threadId, liveStatus, linkOrigin: "manual" });
  f.db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(role, taskId, threadId);
};
const setLimit = async (f: F, limit: number) => {
  const result = await f.call("updateActiveCardLimit", { projectId: f.tracker.id, limit, expectedRevision: getLimit(f.db, f.tracker.id).revision });
  expect(result.status).toBe("saved");
};
const occupancy = (f: F, facts?: WorkFacts, verified = true) => computeOccupancy(f.db, f.tracker.id, facts, verified);
const count = (f: F) => occupancy(f).count;
const holds = (f: F, taskId: string) => occupancy(f).holders.find((holder) => holder.taskId === taskId);
const pauses = (f: F, taskId: string) => f.db.prepare<[string], { signal: string; thread_id: string; applied: number }>("SELECT signal, thread_id, applied FROM task_pauses WHERE task_id=? ORDER BY signal, thread_id").all(taskId);
const audit = (f: F) => listAudit(f.db, f.tracker.id, 100).reverse();
const claims = (f: F) => f.db.prepare<[], { task_id: string; thread_id: string }>("SELECT task_id, thread_id FROM active_card_turn_claims").all();
const work = (patch: Partial<CardWork> = {}): CardWork => ({ working: false, interaction: false, inactive: new Set(), complete: true, ...patch });

type Row = { id: string; initiator: "user" | "agent" | "system"; senderThreadId: string | null };
const send = (hook: (ctx: never) => unknown, threadId: string, rows: Row[], attempt: "start-turn" | "join-turn" = "start-turn") =>
  hook(makeMessageDispatchHookContext({ thread: { id: threadId }, attempt, queuedMessages: rows.map((row) => ({ id: row.id, content: text("task finished"), originPluginId: null, senderThreadId: row.senderThreadId, initiator: row.initiator })) as never }) as never) as Promise<{ action: string; reason?: string }>;
const report = (sender: string, id = "q1"): Row => ({ id, initiator: "agent", senderThreadId: sender });
const competingStart = (f: F, taskId: string) => reserveSlot(f.bb, f.store, { taskId, path: "manual start", actor: "thr_manager" });

/**
 * Limit 2. Card A: an idle lead and an idle executor that runs a background command (the real sweep pauses it). Card B: an idle lead. Card D: no session yet, the
 * competing start. The sweep has run, so the pause row exists.
 */
async function incident(prepare?: (s: ReturnType<typeof setup>, a: ReturnType<typeof leadOf>) => void) {
  const s = setup();
  const { f, running } = s;
  const a = leadOf(f, "A");
  attach(f, a.task.id, "thr_exec_a");
  const b = leadOf(f, "B");
  const d = f.card("D", "todo");
  await setLimit(f, 2);
  running.set("thr_exec_a", 1);
  prepare?.(s, a);
  await sweepPauseSignals(f.bb);
  if (!prepare) expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_exec_a", applied: 1 }]);
  return { ...s, a, b, d };
}

describe("a background auto-pause keeps the card's slot", () => {
  it("reproduces the incident: the report of the card's own executor proceeds at a full limit and a competing start is held", async () => {
    const { f, hook, a, b, d } = await incident();
    // The card is counted once even though both its lead and its executor are idle.
    expect(occupancy(f).holders.map((holder) => holder.key).sort()).toEqual([a.task.key, b.task.key].sort());
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    expect(count(f)).toBe(2);
    // The competing start cannot take the opening a paused card used to release.
    await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    expect(f.db.prepare("SELECT 1 FROM active_card_reservations WHERE task_id=?").get(d.id)).toBeUndefined();
    // The executor's report reaches the lead through ordinary turn admission, with no new slot.
    expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    expect(pauses(f, a.task.id)).toEqual([]);
    expect(count(f)).toBe(2);
    expect(holds(f, a.task.id)?.reasons).toContain("turn");
    // The admitted report created the existing turn claim, so a competing reservation still cannot take the slot before the host observes the turn.
    expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
    await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    expect(audit(f).filter((row) => row.path === "turn start")).toEqual([]);
  });

  it("lets the executor's queued report through after a competing reservation took the other opening, and the base waits on the limit", async () => {
    const { f, hook, a, d } = await incident();
    // The competing start was admitted by the count that lost the paused card; it holds its reservation now.
    f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_competing', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)")
      .run(f.tracker.id, d.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + HOUR).toISOString());
    const before = count(f);
    // A queued row from the attached executor: an agent initiator with its trusted sender, so the owner fast path cannot let it through.
    const result = await send(hook, a.threadId, [report("thr_exec_a")]);
    expect(result, JSON.stringify(result)).toEqual({ action: "proceed" });
    expect(pauses(f, a.task.id)).toEqual([]);
    expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
    expect(count(f)).toBe(before);
  });

  it("lets the configured manager's own queued message through to the lead of an already-counted background-paused card, with no growth", async () => {
    const { f, hook, a } = await incident();
    // The tracker's configured manager (the attention setting), not a name made up for the row; the lead and executor are other threads.
    const configured = f.db.prepare<[string], { manager: string }>("SELECT manager FROM attention_manager WHERE tracker_id=?").get(f.tracker.id)?.manager;
    expect(configured).toBe(MANAGER);
    expect([a.threadId, "thr_exec_a"]).not.toContain(MANAGER);
    expect(count(f)).toBe(2);
    expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
    // A real queued row: a non-user initiator carrying the manager's trusted sender thread.
    const result = await send(hook, a.threadId, [{ id: "q_manager", initiator: "agent", senderThreadId: configured! }]);
    expect(result, JSON.stringify(result)).toEqual({ action: "proceed" });
    expect(count(f)).toBe(2);
    expect(pauses(f, a.task.id)).toEqual([]);
    expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
    expect(audit(f).filter((row) => row.outcome === "held")).toEqual([]);
  });

  describe("at the exact eight-hour deadline with the background command still running", () => {
    afterEach(() => { vi.useRealTimers(); });
    /** Real sweep creates the episode; then the clock stops at the episode's own `until` (started + MAX_PAUSE_MS): no timer is waited for. */
    async function atDeadline() {
      vi.useFakeTimers({ toFake: ["Date"] });
      const s = await incident();
      const row = s.f.db.prepare<[string], { started_at: string; until: string }>("SELECT started_at, until FROM task_pauses WHERE task_id=?").get(s.a.task.id)!;
      expect(Date.parse(row.until) - Date.parse(row.started_at)).toBe(MAX_PAUSE_MS);
      // One millisecond before: the episode still keeps the slot and a competing start is refused.
      vi.setSystemTime(Date.parse(row.until) - 1);
      expect(holds(s.f, s.a.task.id)?.reasons).toEqual(["work"]);
      await expect(competingStart(s.f, s.d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      vi.setSystemTime(Date.parse(row.until));
      expect(s.running.get("thr_exec_a")).toBe(1);
      return s;
    }

    it("gives no background hold, counts the eligible lead at the full limit, and the report that reaches the lead before any sweep proceeds", async () => {
      const { f, hook, a, d } = await atDeadline();
      expect(holds(f, a.task.id)?.reasons).toEqual(["lead"]);
      expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      expect(pauses(f, a.task.id)).toEqual([]);
      expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
      expect(count(f)).toBe(2);
      // The turn latched the episode: the still-running command does not pause the card again.
      await sweepPauseSignals(f.bb);
      expect(pauses(f, a.task.id)).toEqual([]);
    });

    it("ends the expired episode in the sweep without a resume hold, keeps the count, refuses a competing start, and a later executor report proceeds", async () => {
      const { f, hook, a, d } = await atDeadline();
      await sweepPauseSignals(f.bb);
      expect(pauses(f, a.task.id)).toEqual([]);
      expect(f.db.prepare("SELECT end_reason FROM pause_log WHERE task_id=? AND event='end'").all(a.task.id)).toEqual([{ end_reason: "expired" }]);
      expect(audit(f).filter((row) => row.path === "resume")).toEqual([]);
      expect(holds(f, a.task.id)?.reasons).toEqual(["lead"]);
      expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      expect(f.db.prepare("SELECT 1 FROM active_card_reservations WHERE task_id=?").get(d.id)).toBeUndefined();
      // The command is still running, the episode is latched, and the report is an ordinary turn on an unpaused, counted card.
      await sweepPauseSignals(f.bb);
      expect(pauses(f, a.task.id)).toEqual([]);
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      expect(count(f)).toBe(2);
    });
  });

  it("counts a card once even with two background episodes and other work", async () => {
    const { f, a } = await incident();
    attach(f, a.task.id, "thr_exec_a2");
    // Attaching another session is a takeover that ends the first episode; both are then running again.
    f.db.prepare("DELETE FROM task_pauses WHERE task_id=?").run(a.task.id);
    for (const thread of ["thr_exec_a", "thr_exec_a2"]) startSignalPause(f.db, a.task.id, "background", thread, "background work", true);
    expect(pauses(f, a.task.id)).toHaveLength(2);
    expect(occupancy(f).holders.filter((holder) => holder.taskId === a.task.id)).toHaveLength(1);
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    // A working session on the same card adds no second holder and no second reason.
    f.db.prepare("UPDATE task_threads SET live_status='working' WHERE task_id=? AND thread_id='thr_exec_a2'").run(a.task.id);
    expect(count(f)).toBe(2);
    expect(holds(f, a.task.id)?.reasons.filter((reason) => reason === "work")).toHaveLength(1);
  });

  it("still holds a multi-card dispatch whose second card would need a new slot", async () => {
    const { f, hook, a } = await incident();
    // The lead thread of A also leads a card whose manual pause freed its slot; the report would return both.
    const e = f.card("E", "in_progress");
    attach(f, e.id, a.threadId, "lead");
    startManualPause(f.db, e.id, "free a slot", 14 * 24 * HOUR, "thr_manager");
    expect(count(f)).toBe(2);
    const held = await send(hook, a.threadId, [report("thr_exec_a")]);
    expect(held).toMatchObject({ action: "wait", reason: expect.stringContaining(e.key) });
    expect(held.reason).not.toContain(a.task.key);
    expect(pauses(f, a.task.id)).toHaveLength(1);
    expect(pauses(f, e.id)).toHaveLength(1);
    expect(claims(f)).toEqual([]);
  });

  it("is dropped by the hypothetical resumed view only, and a signal cleared at a full limit resumes the card with no hold audit", async () => {
    const { f, running, a } = await incident();
    expect(computeOccupancy(f.db, f.tracker.id, undefined, true, Date.now(), { resumed: new Set([a.task.id]) }).holders.find((holder) => holder.taskId === a.task.id)?.reasons).toEqual(["lead"]);
    running.set("thr_exec_a", 0);
    await sweepPauseSignals(f.bb);
    expect(pauses(f, a.task.id)).toEqual([]);
    expect(count(f)).toBe(2);
    expect(holds(f, a.task.id)?.reasons).toEqual(["lead"]);
    expect(audit(f).filter((row) => row.path === "resume")).toEqual([]);
  });

  it("ends a left-behind qualifying row that a refused resume kept, on the next sweep that sees the signal cleared", async () => {
    const { f, running, a, d } = await incident();
    // A start the old count admitted took the opening: the tracker is over its limit with the row still there.
    f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_old', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)")
      .run(f.tracker.id, d.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + HOUR).toISOString());
    expect(occupancy(f)).toMatchObject({ count: 3, overLimit: true });
    running.set("thr_exec_a", 0);
    await sweepPauseSignals(f.bb);
    expect(pauses(f, a.task.id)).toEqual([]);
    expect(count(f)).toBe(3);
    expect(audit(f).filter((row) => row.path === "resume")).toEqual([]);
  });
});

describe("a background row that does not qualify, and a manual pause that overlaps one", () => {
  const hourMs = HOUR;
  it("keeps the slot of a qualifying executor episode when a manager's own background row sits on the same card", async () => {
    const { f, hook, a, d } = await incident(({ f: fx, running }, lead) => {
      attach(fx, lead.task.id, "thr_mgr_link", "manager");
      running.set("thr_mgr_link", 1);
    });
    expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_exec_a", applied: 1 }, { signal: "background", thread_id: "thr_mgr_link", applied: 1 }]);
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
    await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    expect(count(f)).toBe(2);
    expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
  });

  it("gives no hold from the manager's row alone, and a manual or owner-question pause still keeps its own effect beside a qualifying row", async () => {
    const { f, a } = await incident(({ f: fx, running }, lead) => {
      attach(fx, lead.task.id, "thr_mgr_link", "manager");
      running.set("thr_mgr_link", 1);
      running.set("thr_exec_a", 0);
    });
    expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_mgr_link", applied: 1 }]);
    expect(holds(f, a.task.id)).toBeUndefined();
    startSignalPause(f.db, a.task.id, "background", "thr_exec_a", "background work", true);
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    startSignalPause(f.db, a.task.id, "owner_question", "system", "waiting on owner question q", true);
    expect(holds(f, a.task.id)).toBeUndefined();
  });

  /** Limit 2, cards A (lead, executor running a command, manual pause set first) and B; the manual pause freed A's slot, the competing start took it. */
  async function overlap(manager: boolean) {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = setup();
    const { f, running } = s;
    const a = leadOf(f, "A");
    attach(f, a.task.id, "thr_exec_a");
    const b = leadOf(f, "B");
    const d = f.card("D", "todo");
    await setLimit(f, 2);
    // Attaching a session is a takeover that ends pauses, so the manager link goes first.
    if (manager) { attach(f, a.task.id, "thr_mgr_link", "manager"); running.set("thr_mgr_link", 1); }
    startManualPause(f.db, a.task.id, "free a slot", 5 * 60_000, "thr_manager");
    expect(count(f)).toBe(1);
    running.set("thr_exec_a", 1);
    await sweepPauseSignals(f.bb);
    expect(pauses(f, a.task.id).map((row) => row.signal)).toEqual(["background", ...(manager ? ["background"] : []), "manual"]);
    // A background pause observed during the manual pause owns no slot: the opening the manual pause released is free for another start.
    expect(holds(f, a.task.id)).toBeUndefined();
    await expect(competingStart(f, d.id)).resolves.toMatchObject({ taskId: d.id });
    expect(count(f)).toBe(2);
    return { ...s, a, b, d };
  }

  it.each([[false], [true]])("does not manufacture a hold when the overlapped manual deadline passes at a full cap, and returns the card once a slot frees (manager row beside it: %s)", async (manager) => {
    const { f, a, b } = await overlap(manager);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1000);
    // Before the sweep: the manual row is past its deadline but still there; no occupancy jump.
    expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
    expect(holds(f, a.task.id)).toBeUndefined();
    await sweepPauseSignals(f.bb);
    // The return is refused under the existing resume admission: the row stays, one hold is audited, nothing grew.
    expect(pauses(f, a.task.id).map((row) => row.signal)).toContain("manual");
    expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
    expect(holds(f, a.task.id)).toBeUndefined();
    expect(audit(f).filter((row) => row.path === "resume" && row.outcome === "held")).toHaveLength(1);
    await sweepPauseSignals(f.bb);
    expect(audit(f).filter((row) => row.path === "resume" && row.outcome === "held")).toHaveLength(1);
    expect(count(f)).toBe(2);
    // A slot frees: ordinary admission lets the card return, the manual row ends, and the remaining background row now keeps the slot.
    f.store.tasks.updateTask(b.task.id, { status: "done" });
    expect(count(f)).toBe(1);
    await sweepPauseSignals(f.bb);
    expect(pauses(f, a.task.id).map((row) => row.signal)).not.toContain("manual");
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    expect(count(f)).toBe(2);
    expect(audit(f).filter((row) => row.path === "resume" && row.outcome === "resumed")).toHaveLength(1);
  });

  it("lets the overlapped manual pause end without a slot being taken when the cap has room", async () => {
    const { f, a, d } = await overlap(false);
    f.db.prepare("DELETE FROM active_card_reservations WHERE task_id=?").run(d.id);
    expect(count(f)).toBe(1);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1000);
    await sweepPauseSignals(f.bb);
    expect(pauses(f, a.task.id).map((row) => row.signal)).toEqual(["background"]);
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    expect(count(f)).toBe(2);
    void hourMs;
  });
});

describe("a background episode whose originating thread the host confirms inactive", () => {
  /** The host reads are shared for one second: let the earlier answers lapse (a Date-only clock, nothing is awaited). */
  const lapse = () => vi.setSystemTime(Date.now() + 5_000);
  const reserve = (f: F, taskId: string) => f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_other', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)")
    .run(f.tracker.id, taskId, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + HOUR).toISOString());

  it("holds the queued report at the full cap with no extra holder or turn claim once the host confirms the executor archived (real facts read, real hook)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { f, hook, archived, a, d } = await incident();
    reserve(f, d.id);
    // The row is still there: the host confirmed the archive before the sweep reconciled it.
    archived.add("thr_exec_a");
    lapse();
    expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_exec_a", applied: 1 }]);
    const read = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(read.verified).toBe(true);
    expect(read.facts.get(a.task.id)?.inactive.has("thr_exec_a")).toBe(true);
    const seen = computeOccupancy(f.db, f.tracker.id, read.facts, read.verified);
    expect(seen.holders.some((holder) => holder.taskId === a.task.id)).toBe(false);
    expect(seen).toMatchObject({ count: 2, limit: 2, overLimit: false });
    const result = await send(hook, a.threadId, [report("thr_exec_a")]);
    expect(result, JSON.stringify(result)).toMatchObject({ action: "wait", reason: expect.stringContaining("project_active_card_limit") });
    expect(claims(f)).toEqual([]);
    expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_exec_a", applied: 1 }]);
    expect(computeOccupancy(f.db, f.tracker.id, read.facts, read.verified).count).toBe(2);
  });

  it("keeps the hold while another qualifying origin of the card is live", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { f, hook, running, archived, a, d } = await incident(({ f: fx, running: runs }, lead) => {
      attach(fx, lead.task.id, "thr_exec_a2");
      runs.set("thr_exec_a2", 1);
    });
    expect(pauses(f, a.task.id).map((row) => row.thread_id)).toEqual(["thr_exec_a", "thr_exec_a2"]);
    reserve(f, d.id);
    archived.add("thr_exec_a");
    lapse();
    const read = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(computeOccupancy(f.db, f.tracker.id, read.facts, read.verified).holders.find((holder) => holder.taskId === a.task.id)?.reasons).toEqual(["work"]);
    expect(await send(hook, a.threadId, [report("thr_exec_a2")])).toEqual({ action: "proceed" });
    expect(count(f)).toBe(3);
    void running;
  });

  it("keeps the local fallback when the host cannot be read, when the facts raced, and for an origin that is only idle", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { f, hook, host, archived, a, d } = await incident();
    reserve(f, d.id);
    // Ordinary idle is not inactive: the facts name no inactive origin and the hold stands.
    lapse();
    const idle = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(idle.facts.get(a.task.id)?.inactive.size).toBe(0);
    expect(computeOccupancy(f.db, f.tracker.id, idle.facts, idle.verified).holders.some((holder) => holder.taskId === a.task.id)).toBe(true);
    // Unknown: the read fails, no facts at all.
    archived.add("thr_exec_a");
    host.readFails = true;
    lapse();
    const failed = await readWorkFacts(f.bb, f.store, f.tracker.id);
    expect(failed).toMatchObject({ verified: false });
    expect(computeOccupancy(f.db, f.tracker.id, failed.facts, failed.verified).holders.some((holder) => holder.taskId === a.task.id)).toBe(true);
    // Raced: facts that name the origin inactive but are no longer valid are not trusted.
    const raced = new Map<string, CardWork>([[a.task.id, work({ inactive: new Set(["thr_exec_a"]), valid: () => false })]]);
    expect(computeOccupancy(f.db, f.tracker.id, raced, true).holders.some((holder) => holder.taskId === a.task.id)).toBe(true);
    // The same facts, valid, rule the origin out.
    const valid = new Map<string, CardWork>([[a.task.id, work({ inactive: new Set(["thr_exec_a"]) })]]);
    expect(computeOccupancy(f.db, f.tracker.id, valid, true).holders.some((holder) => holder.taskId === a.task.id)).toBe(false);
    // The hook cannot read the host either: the queued turn is judged on the local rows, as before.
    expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
  });
});

describe("upgrade over a slot the old count already gave away", () => {
  it("reads over the limit, lets the report through without growth, and holds new starts above and at the cap", async () => {
    const { f, hook, a, d } = await incident();
    const e = f.card("E", "todo"), g = f.card("G", "todo");
    for (const [id, task] of [["res_d", d], ["res_e", e]] as const) f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES (?, ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)")
      .run(id, f.tracker.id, task.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + HOUR).toISOString());
    expect(occupancy(f)).toMatchObject({ count: 4, overLimit: true });
    expect(inspectAdmission(f.db, g.id).kind).toBe("full");
    await expect(competingStart(f, g.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    // The already-counted card returns with no growth.
    expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    expect(count(f)).toBe(4);
    // Ordinary holds clear: still over, then at the cap, a start is held; below the cap it can reserve.
    f.db.prepare("DELETE FROM active_card_reservations WHERE id='res_e'").run();
    expect(count(f)).toBe(3);
    await expect(competingStart(f, g.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    f.db.prepare("DELETE FROM active_card_reservations WHERE id='res_d'").run();
    expect(count(f)).toBe(2);
    await expect(competingStart(f, g.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    f.store.tasks.updateTask(a.task.id, { status: "done" });
    expect(count(f)).toBe(1);
    await expect(competingStart(f, g.id)).resolves.toMatchObject({ taskId: g.id });
  });
});

describe("only the slot the pause itself would take away is kept", () => {
  it("keeps the leadful card's slot and adds none for a leadless card the same worker runs for", async () => {
    const { f, running, a } = await incident();
    const leadless = f.card("L", "in_progress");
    attach(f, leadless.id, "thr_exec_a");
    await sweepPauseSignals(f.bb);
    expect(pauses(f, leadless.id)).toEqual([{ signal: "background", thread_id: "thr_exec_a", applied: 1 }]);
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    expect(holds(f, leadless.id)).toBeUndefined();
    expect(count(f)).toBe(2);
    void running;
  });

  it("gives nothing for an unavailable lead, an owner-only wait or a remaining manual or owner-question pause", async () => {
    const { f, a } = await incident();
    const inactive = new Map<string, CardWork>([[a.task.id, work({ inactive: new Set([a.threadId]) })]]);
    expect(occupancy(f, inactive).holders.some((holder) => holder.taskId === a.task.id)).toBe(false);
    const ownerOnly = new Map<string, CardWork>([[a.task.id, work({ interaction: true })]]);
    expect(occupancy(f, ownerOnly).holders.some((holder) => holder.taskId === a.task.id)).toBe(false);
    // A manual pause set beside the background episode (not through the replacing write) keeps its ordinary effect.
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES ('pause_manual', ?, 'manual', 'manual', 'thr_manager', 'hold on', ?, ?, 1)").run(a.task.id, new Date().toISOString(), new Date(Date.now() + 4 * HOUR).toISOString());
    expect(holds(f, a.task.id)).toBeUndefined();
    f.db.prepare("DELETE FROM task_pauses WHERE id='pause_manual'").run();
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    startSignalPause(f.db, a.task.id, "owner_question", "system", "waiting on owner question q", true);
    expect(holds(f, a.task.id)).toBeUndefined();
  });

  it("gives nothing for an expired deadline, an unapplied pause or a link that is not a current work attachment", async () => {
    const { f, a } = await incident();
    const reset = () => f.db.prepare("UPDATE task_pauses SET until=?, applied=1 WHERE task_id=?").run(new Date(Date.now() + HOUR).toISOString(), a.task.id);
    // Past its deadline the pause no longer applies at all: the card counts by its ordinary lead rule, not through the retention.
    f.db.prepare("UPDATE task_pauses SET until=? WHERE task_id=?").run(new Date(Date.now() - 1000).toISOString(), a.task.id);
    expect(holds(f, a.task.id)?.reasons).toEqual(["lead"]);
    reset();
    f.db.prepare("UPDATE task_pauses SET applied=0 WHERE task_id=?").run(a.task.id);
    expect(holds(f, a.task.id)?.reasons).toEqual(["lead"]);
    reset();
    for (const change of ["role='manager'", "link_origin='parent'", "role='lead', historical_lead=1", "live_status='completed'", "live_status='failed'"]) {
      f.db.prepare(`UPDATE task_threads SET ${change} WHERE task_id=? AND thread_id='thr_exec_a'`).run(a.task.id);
      expect(holds(f, a.task.id), change).toBeUndefined();
      f.db.prepare("UPDATE task_threads SET role='executor', link_origin='manual', historical_lead=0, live_status='idle' WHERE task_id=? AND thread_id='thr_exec_a'").run(a.task.id);
    }
    // A pause row left on a thread that is no longer linked to the card supplies no evidence.
    f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id='thr_exec_a'").run(a.task.id);
    expect(holds(f, a.task.id)).toBeUndefined();
  });

  it("follows the existing conservative fallback when the host cannot be read, and leaves other pauses as they were", async () => {
    const { f, a } = await incident();
    expect(occupancy(f, undefined, false)).toMatchObject({ count: 2, verified: false });
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    // The lead the host cannot be read for keeps counting by the existing rule; with the host's answer that the lead is inactive it does not.
    const c = leadOf(f, "C");
    startManualPause(f.db, c.task.id, "free a slot", 4 * HOUR, "thr_manager");
    expect(holds(f, c.task.id)).toBeUndefined();
    f.db.prepare("DELETE FROM task_pauses WHERE task_id=?").run(c.task.id);
    startSignalPause(f.db, c.task.id, "background", "thr_lead_c", "a background command", false);
    expect(holds(f, c.task.id)?.reasons).toEqual(["lead"]);
  });
});
