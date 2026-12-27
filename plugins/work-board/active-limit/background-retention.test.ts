import { afterEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeQueueEntry, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { advanceLifecycleRevision } from "../activity/lifecycle-revision";
import { proofMessage } from "./gate";
import { activeLimitMethods } from "../shared/active-limit";
import { activityService } from "../activity";
import { dispatchMarker } from "../activity/dispatch";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { MANAGER } from "../attention/fixtures";
import { MAX_PAUSE_MS } from "../shared/pause";
import { sweepPauseSignals } from "../pause/signals";
import { startManualPause, startSignalPause } from "../pause/store";
import { fixture as baseFixture, fixtures } from "../schedule/fixture";
import { admit, inspectAdmission, reserveSlot, turnStartCheck, OccupancyProofRefusal, ProjectLimitRefusal } from "./admission";
import { computeOccupancy, readWorkFacts, type CardWork, type WorkFacts } from "./occupancy";
import { getLimit, listAudit } from "./store";
import { stubTurns, type FixtureTurn } from "./focus-fixture";
import { conservativeHeld, handoffTaskIds, observeEpisode } from "./background-episodes";
import { leadState } from "../queue/auto-dispatch";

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
  const host: { readFails: boolean; timelineFails: boolean; bounded: boolean; afterList?: () => void; afterTimeline?: () => void } = { readFails: false, timelineFails: false, bounded: false };
  /** The typed background rows the host lists per thread, and the turns (with their dispatch focus) the rows originate from. */
  const rows = new Map<string, { id: string; turnId: string | null; kind?: "command" | "workflow"; ended?: boolean; startedAt?: number }[]>();
  const turns: Record<string, FixtureTurn> = {};
  f.harness.sdk.stub("threads.timeline", async ({ threadId }: { threadId: string }) => {
    if (host.timelineFails) throw new Error("timeline unavailable");
    const mine = rows.get(threadId) ?? [];
    const row = (entry: (typeof mine)[number]) => ({ id: entry.id, itemId: `item_${entry.id}`, turnId: entry.turnId, startedAt: entry.startedAt, completedAt: entry.ended ? 1 : null, taskStatus: entry.ended ? "completed" : "running" });
    host.afterTimeline?.();
    // `bounded`: older segments exist, so a row that is not listed may only be outside the returned window.
    return { activeBackgroundCommands: mine.filter((entry) => entry.kind !== "workflow").map(row), activeWorkflows: mine.filter((entry) => entry.kind === "workflow").map(row), timelinePage: { olderCursor: host.bounded ? { anchorId: "a", anchorSeq: 1 } : null } } as never;
  });
  stubTurns(f.harness, turns);
  f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => {
    if (host.readFails) throw new Error("host unavailable");
    const listed = (threadIds ?? []).map((id) => {
    return { ...makeThreadResponse({ id, status: "idle", ...(archived.has(id) ? { archivedAt: 1 } : {}) } as never), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: running.get(id) ?? 0, activePlanModeCount: 0, activeWorkflowCount: 0 } } as never;
    });
    host.afterList?.();
    return listed;
  });
  registerDispatchGate(f.bb, f.store);
  const hook = f.harness.registrations.hooks["message.dispatch"]!;
  /** The host starts the turn of one agent's row: it records the input, under its envelope, as a turn request. */
  const begin = async (threadId: string, [row]: Row[]) => {
    f.harness.sdk.stub("threads.events.list", async () => [{ seq: 1_000, type: "client/turn/requested", data: { input: text(`[bb message from thread:${row!.senderThreadId}]\n\ntask finished`), senderThreadId: row!.senderThreadId } }] as never);
    await f.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: threadId, status: "active" }) });
    stubTurns(f.harness, turns);
  };
  return { f, hook, begin, running, archived, host, rows, turns };
}
/** The executor's background command began in a turn whose dispatch named this card: the row is attributed to it. */
const backgroundOn = (s: Pick<ReturnType<typeof setup>, "turns" | "rows" | "running">, threadId: string, card: string | null, id = "bg1") => {
  s.turns[threadId] = { turnId: "t_now", requestId: "r_now", card: null, accepted: [{ turnId: "t_origin", requestId: "r_origin", card }] };
  s.rows.set(threadId, [{ id, turnId: "t_origin" }]);
  s.running.set(threadId, 1);
};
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
const context = (threadId: string, rows: Row[], attempt: "start-turn" | "join-turn" = "start-turn") =>
  makeMessageDispatchHookContext({ thread: { id: threadId }, attempt, queuedMessages: rows.map((row) => ({ id: row.id, content: text("task finished"), originPluginId: null, senderThreadId: row.senderThreadId, initiator: row.initiator })) as never });
const send = (hook: (ctx: never) => unknown, threadId: string, rows: Row[], attempt: "start-turn" | "join-turn" = "start-turn") =>
  hook(context(threadId, rows, attempt) as never) as Promise<{ action: string; reason?: string }>;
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
  backgroundOn(s, "thr_exec_a", a.task.id);
  prepare?.(s, a);
  await sweepPauseSignals(f.bb);
  // The host read that admits the episode: it is attributed to card A by its origin turn.
  await readWorkFacts(f.bb, f.store, f.tracker.id);
  if (!prepare) expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_exec_a", applied: 1 }]);
  return { ...s, a, b, d };
}

describe("a background auto-pause keeps the card's slot", () => {
  it("reproduces the incident: the report of the card's own executor proceeds at a full limit and a competing start is held", async () => {
    const { f, hook, begin, a, b, d } = await incident();
    // The card is counted once even though both its lead and its executor are idle.
    expect(occupancy(f).holders.map((holder) => holder.key).sort()).toEqual([a.task.key, b.task.key].sort());
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    expect(count(f)).toBe(2);
    // The competing start cannot take the opening a paused card used to release.
    await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    expect(f.db.prepare("SELECT 1 FROM active_card_reservations WHERE task_id=?").get(d.id)).toBeUndefined();
    // The executor's report reaches the lead through ordinary turn admission, with no new slot.
    expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    await begin(a.threadId, [report("thr_exec_a")]);
    expect(pauses(f, a.task.id)).toEqual([]);
    expect(count(f)).toBe(2);
    expect(holds(f, a.task.id)?.reasons).toContain("turn");
    // The admitted report created the existing turn claim, so a competing reservation still cannot take the slot before the host observes the turn.
    expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
    await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    expect(audit(f).filter((row) => row.path === "turn start")).toEqual([]);
  });

  it("lets the executor's queued report through after a competing reservation took the other opening, and the base waits on the limit", async () => {
    const { f, hook, begin, a, d } = await incident();
    // The competing start was admitted by the count that lost the paused card; it holds its reservation now.
    f.db.prepare("INSERT INTO active_card_reservations(id, project_id, task_id, path, actor, state, created_at, updated_at, expires_at) VALUES ('res_competing', ?, ?, 'manual start', 'thr_manager', 'reserved', ?, ?, ?)")
      .run(f.tracker.id, d.id, new Date().toISOString(), new Date().toISOString(), new Date(Date.now() + HOUR).toISOString());
    const before = count(f);
    // A queued row from the attached executor: an agent initiator with its trusted sender, so the owner fast path cannot let it through.
    const result = await send(hook, a.threadId, [report("thr_exec_a")]);
    expect(result, JSON.stringify(result)).toEqual({ action: "proceed" });
    await begin(a.threadId, [report("thr_exec_a")]);
    expect(pauses(f, a.task.id)).toEqual([]);
    expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
    expect(count(f)).toBe(before);
  });

  it("lets the configured manager's own queued message through to the lead of an already-counted background-paused card, with no growth", async () => {
    const { f, hook, begin, a } = await incident();
    // The tracker's configured manager (the attention setting), not a name made up for the row; the lead and executor are other threads.
    const configured = f.db.prepare<[string], { manager: string }>("SELECT manager FROM attention_manager WHERE tracker_id=?").get(f.tracker.id)?.manager;
    expect(configured).toBe(MANAGER);
    expect([a.threadId, "thr_exec_a"]).not.toContain(MANAGER);
    expect(count(f)).toBe(2);
    expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
    // A real queued row: a non-user initiator carrying the manager's trusted sender thread.
    const result = await send(hook, a.threadId, [{ id: "q_manager", initiator: "agent", senderThreadId: configured! }]);
    expect(result, JSON.stringify(result)).toEqual({ action: "proceed" });
    await begin(a.threadId, [{ id: "q_manager", initiator: "agent", senderThreadId: configured! }]);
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
      const { f, hook, begin, a, d } = await atDeadline();
      expect(holds(f, a.task.id)?.reasons).toEqual(["lead"]);
      expect(occupancy(f)).toMatchObject({ count: 2, limit: 2, overLimit: false });
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      await begin(a.threadId, [report("thr_exec_a")]);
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
    const s = await incident();
    const { f, a } = s;
    attach(f, a.task.id, "thr_exec_a2");
    backgroundOn(s, "thr_exec_a2", a.task.id, "bg2");
    // Attaching another session is a takeover that ends the first episode; both are then running again.
    f.db.prepare("DELETE FROM task_pauses WHERE task_id=?").run(a.task.id);
    for (const thread of ["thr_exec_a", "thr_exec_a2"]) startSignalPause(f.db, a.task.id, "background", thread, "background work", true);
    await readWorkFacts(f.bb, f.store, f.tracker.id);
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
    const { f, a, running } = await incident(({ f: fx, running }, lead) => {
      attach(fx, lead.task.id, "thr_mgr_link", "manager");
      running.set("thr_mgr_link", 1);
      running.set("thr_exec_a", 0);
    });
    expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_mgr_link", applied: 1 }]);
    expect(holds(f, a.task.id)).toBeUndefined();
    running.set("thr_exec_a", 1);
    startSignalPause(f.db, a.task.id, "background", "thr_exec_a", "background work", true);
    await readWorkFacts(f.bb, f.store, f.tracker.id);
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
    backgroundOn(s, "thr_exec_a", a.task.id);
    await sweepPauseSignals(f.bb);
    await readWorkFacts(f.bb, f.store, f.tracker.id);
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
    const { f, hook, running, archived, a, d } = await incident((s, lead) => {
      attach(s.f, lead.task.id, "thr_exec_a2");
      backgroundOn(s, "thr_exec_a2", lead.task.id, "bg2");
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

describe("which background episodes keep a slot: only those the host attributes to the card", () => {
  const read = async (f: F) => { const { facts, verified } = await readWorkFacts(f.bb, f.store, f.tracker.id); return computeOccupancy(f.db, f.tracker.id, facts, verified); };
  const lapse = () => vi.setSystemTime(Date.now() + 2_000);

  it("retains conservative work when either a manager or the worker changes after the read", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    attach(s.f, a.task.id, "thr_exec_a");
    attach(s.f, a.task.id, "thr_manager_link", "manager");
    const next = s.f.card("Next", "todo");
    await setLimit(s.f, 1);
    backgroundOn(s, "thr_exec_a", null);
    await sweepPauseSignals(s.f.bb, s.f.store);
    const host = await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    expect(inspectAdmission(s.f.db, next.id, host.facts, host.verified).kind).toBe("full");
    advanceLifecycleRevision(s.f.bb, "thr_manager_link");
    expect(inspectAdmission(s.f.db, next.id, host.facts, host.verified).kind).toBe("full");
    advanceLifecycleRevision(s.f.bb, "thr_exec_a");
    expect(inspectAdmission(s.f.db, next.id, host.facts, host.verified).kind).toBe("full");
  });

  it("clears a conservative slot when its origin is archived despite stale host counts", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    attach(s.f, a.task.id, "thr_exec_a");
    await setLimit(s.f, 2);
    backgroundOn(s, "thr_exec_a", null);
    await sweepPauseSignals(s.f.bb, s.f.store);
    expect((await read(s.f)).count).toBe(1);
    s.archived.add("thr_exec_a");
    advanceLifecycleRevision(s.f.bb, "thr_exec_a");
    lapse();
    expect((await read(s.f)).count).toBe(0);
  });

  it("lets a paused card return despite its own unreadable background, but not a host outage", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    attach(s.f, a.task.id, "thr_exec_a");
    await setLimit(s.f, 5);
    backgroundOn(s, "thr_exec_a", a.task.id);
    await sweepPauseSignals(s.f.bb, s.f.store);
    s.host.timelineFails = true;
    lapse();
    const host = await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    expect(turnStartCheck(s.f.db, a.threadId, () => host)).toBeNull();
    await s.f.call("resumeTask", { taskId: a.task.id, actor: "owner" });
    expect(pauses(s.f, a.task.id)).toEqual([]);
  });

  it("keeps an unreadable paused card held during a complete host outage", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    attach(s.f, a.task.id, "thr_exec_a");
    await setLimit(s.f, 5);
    backgroundOn(s, "thr_exec_a", a.task.id);
    // A pause no episode was admitted for, as after a plugin restart: the store-less sweep reads none.
    await sweepPauseSignals(s.f.bb);
    s.host.readFails = true;
    lapse();
    const host = await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    expect(turnStartCheck(s.f.db, a.threadId, () => host)).toMatchObject({ proof: true });
    expect(await s.f.call("resumeTask", { taskId: a.task.id, actor: "owner" })).toMatchObject({ ended: 0, pending: true, diagnostic: expect.any(String) });
    expect(pauses(s.f, a.task.id)).toHaveLength(1);
  });

  it.each(["manual", "terminal"] as const)("sweeps %s pause using fresh project facts", async kind => {
    const s = setup();
    const a = leadOf(s.f, "A");
    const b = leadOf(s.f, "B");
    attach(s.f, b.task.id, "thr_worker_b", "executor", "working");
    s.turns.thr_worker_b = { card: b.task.id };
    s.f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => ({ ...makeThreadResponse({ id, status: id === "thr_worker_b" ? "active" : "idle", ...(id === "thr_worker_b" ? { runtime: { displayStatus: "active" } } : {}) } as never), activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 } })) as never);
    await setLimit(s.f, 5);
    startManualPause(s.f.db, b.task.id, "waiting", HOUR, "owner");
    if (kind === "manual") {
      startManualPause(s.f.db, a.task.id, "recheck", 60_000, "owner");
      s.f.db.prepare("UPDATE task_pauses SET until=? WHERE task_id=?").run(new Date(Date.now() - 1).toISOString(), a.task.id);
    } else {
      attach(s.f, a.task.id, "thr_finished");
      startSignalPause(s.f.db, a.task.id, "background", "thr_finished", "done", true);
      s.f.db.prepare("UPDATE task_threads SET live_status='completed' WHERE thread_id='thr_finished'").run();
    }
    await sweepPauseSignals(s.f.bb, s.f.store);
    expect(pauses(s.f, a.task.id)).toEqual([]);
  });

  it("returns structured unresolved diagnostics and accepts both schema versions", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    attach(s.f, a.task.id, "thr_exec_a");
    await setLimit(s.f, 5);
    backgroundOn(s, "thr_exec_a", a.task.id);
    // A pause no episode was admitted for, as after a plugin restart: the store-less sweep reads none.
    await sweepPauseSignals(s.f.bb);
    s.host.timelineFails = true;
    const value = await s.f.call("getActiveCardLimit", { projectId: s.f.tracker.id });
    expect(value.unresolved).toEqual(expect.arrayContaining([expect.objectContaining({ taskId: a.task.id, key: a.task.key, threadId: "thr_exec_a", reasonCode: "background_unreadable" })]));
    expect(activeLimitMethods.getActiveCardLimit.output.safeParse(value).success).toBe(true);
    const { unresolved, ...legacy } = value;
    expect(activeLimitMethods.getActiveCardLimit.output.safeParse(legacy).success).toBe(true);
  });

  it("ignores closed-card threads absent from a healthy host response", async () => {
    const s = setup();
    const done = s.f.card("Done", "done");
    attach(s.f, done.id, "thr_deleted", "executor");
    s.f.db.prepare("UPDATE task_threads SET live_status='completed' WHERE task_id=?").run(done.id);
    const next = s.f.card("Next", "todo");
    await setLimit(s.f, 5);
    s.f.harness.sdk.stub("threads.list", async () => [] as never);
    const host = await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    expect(inspectAdmission(s.f.db, next.id, host.facts, host.verified).kind).toBe("admitted");
  });

  it("preserves actionable diagnostic text and deduplicates by blocker identity", async () => {
    const s = setup();
    const a = s.f.card("A", "todo");
    const next = s.f.card("Next", "todo");
    attach(s.f, a.id, "thr_unknown");
    await setLimit(s.f, 5);
    const diag = { taskId: a.id, key: a.key, threadId: "thr_unknown", reasonCode: "focus_unavailable", reason: "Focus unavailable", recovery: `In that session run bb work-board activity start ${a.key}` };
    for (const error of [new OccupancyProofRefusal(next.key, 0, 5, diag), new ProjectLimitRefusal(next.key, 0, 5, "resume", true, diag)]) {
      expect(error.message).toContain(diag.threadId);
      expect(error.message).toContain(diag.recovery);
    }
    expect(proofMessage("x".repeat(800)).length).toBeLessThanOrEqual(600);
    const facts = new Map([[a.id, work({ unresolved: true, diagnostic: diag })]]);
    // A refused admission writes its audit row after the transaction, once per blocker.
    const attempt = async (blocker: string) => {
      expect(() => admit(s.f.db, { taskId: next.id, path: "manual start", actor: "system", facts })).toThrow(blocker);
      await Promise.resolve();
    };
    const held = () => audit(s.f).filter(row => row.path === "manual start");
    await attempt(diag.threadId);
    await attempt(diag.threadId);
    expect(held()).toHaveLength(1);
    facts.set(a.id, work({ unresolved: true, diagnostic: { ...diag, threadId: "thr_other" } }));
    await attempt("thr_other");
    expect(held()).toHaveLength(2);
  });

  it("does not evict an active conservative hold when more pauses are observed", () => {
    const { f } = setup();
    for (let index = 0; index < 1100; index++) {
      const observed = observeEpisode(f.db, { pauseId: `pause-${index}`, projectId: f.tracker.id, taskId: `task-${index}`, threadId: `thr_${index}`, link: `link-${index}`, view: { readable: true, revision: 0, focusRevision: 0, complete: false, liveCount: 1, unrepresentedCount: 1, terminal: new Set(), rows: [] } });
      expect(observed.conservative).toBe(true);
    }
    expect(conservativeHeld(f.db, "pause-0", "link-0")).toBe(true);
  });


  it("clears a lead's ended background pause at capacity while its executor is working", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    attach(s.f, a.task.id, "thr_exec_a", "executor", "working");
    await setLimit(s.f, 1);
    backgroundOn(s, a.threadId, a.task.id);
    s.turns.thr_exec_a = { turnId: "executor-turn", requestId: "executor-request", card: a.task.id };
    s.f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => ({
      ...makeThreadResponse({ id, status: id === "thr_exec_a" ? "active" : "idle", ...(id === "thr_exec_a" ? { runtime: { displayStatus: "active" } } : {}) } as never),
      activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: s.running.get(id) ?? 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    })) as never);
    await sweepPauseSignals(s.f.bb, s.f.store);
    expect(pauses(s.f, a.task.id).some(row => row.thread_id === a.threadId)).toBe(true);
    expect((await read(s.f)).holders.find(holder => holder.taskId === a.task.id)?.reasons).toContain("work");
    s.running.set(a.threadId, 0);
    s.rows.set(a.threadId, []);
    lapse();
    await sweepPauseSignals(s.f.bb, s.f.store);
    expect(pauses(s.f, a.task.id)).toEqual([]);
    expect((await read(s.f)).holders.find(holder => holder.taskId === a.task.id)?.reasons).toContain("work");
    expect(await send(s.hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
  });

  it("recovers one of two paused cards at capacity after a host failure and admits its queued report", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const s = setup();
    const a = leadOf(s.f, "A");
    const b = leadOf(s.f, "B");
    attach(s.f, a.task.id, "thr_exec_a");
    attach(s.f, b.task.id, "thr_exec_b");
    const other = s.f.card("Other", "todo");
    await setLimit(s.f, 2);
    backgroundOn(s, "thr_exec_a", a.task.id);
    backgroundOn(s, "thr_exec_b", b.task.id, "bg2");
    await sweepPauseSignals(s.f.bb, s.f.store);
    expect((await read(s.f)).count).toBe(2);
    s.running.set("thr_exec_a", 0);
    s.rows.set("thr_exec_a", []);
    lapse();
    s.host.readFails = true;
    await sweepPauseSignals(s.f.bb, s.f.store);
    expect(pauses(s.f, a.task.id)).toHaveLength(1);
    s.host.readFails = false;
    await sweepPauseSignals(s.f.bb, s.f.store);
    expect(pauses(s.f, a.task.id)).toEqual([]);
    expect(pauses(s.f, b.task.id)).toHaveLength(1);
    expect(await send(s.hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    expect(claims(s.f).some(claim => claim.task_id === a.task.id)).toBe(true);
    await expect(competingStart(s.f, other.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
  });

  it("counts an unattributed background command on a leadless Backlog card and releases it on confirmed zero with bounded history", async () => {
    const s = setup();
    const task = s.f.card("Backlog", "todo");
    attach(s.f, task.id, "thr_background");
    await setLimit(s.f, 2);
    backgroundOn(s, "thr_background", null);
    s.host.bounded = true;
    s.rows.set("thr_background", []);
    startSignalPause(s.f.db, task.id, "background", "thr_background", "background work", true);
    const running = await read(s.f);
    expect(running.holders.find(holder => holder.taskId === task.id)?.reasons).toEqual(["work"]);
    expect(running.unresolvedTaskIds).toEqual([]);
    s.running.set("thr_background", 0);
    lapse();
    expect((await read(s.f)).holders.some(holder => holder.taskId === task.id)).toBe(false);
    expect(handoffTaskIds(s.f.db)).not.toContain(task.id);
  });

  it("keeps an unreadable bounded terminal history unresolved until the host recovers", async () => {
    const s = setup();
    const task = s.f.card("Backlog", "todo");
    attach(s.f, task.id, "thr_background");
    await setLimit(s.f, 2);
    backgroundOn(s, "thr_background", null);
    s.host.bounded = true;
    s.rows.set("thr_background", []);
    s.turns.thr_background = { ...s.turns.thr_background!, terminalFail: true };
    startSignalPause(s.f.db, task.id, "background", "thr_background", "background work", true);
    const failed = await read(s.f);
    expect(failed.unresolvedTaskIds).toContain(task.id);
    expect(failed.holders.some(holder => holder.taskId === task.id)).toBe(false);
    s.turns.thr_background = { ...s.turns.thr_background!, terminalFail: false };
    expect((await read(s.f)).holders.some(holder => holder.taskId === task.id)).toBe(true);
  });

  it("keeps the slot of the card the shared session's background command was started for, and of no other card it is attached to", async () => {
    const s = setup();
    const { f } = s;
    const a = leadOf(f, "A");
    const b = leadOf(f, "B");
    attach(f, a.task.id, "thr_shared", "executor");
    attach(f, b.task.id, "thr_shared", "executor");
    await setLimit(f, 2);
    backgroundOn(s, "thr_shared", b.task.id);
    await sweepPauseSignals(f.bb);
    // Both cards are paused by the same background command, but it was started for card B.
    expect(pauses(f, a.task.id)).toEqual([{ signal: "background", thread_id: "thr_shared", applied: 1 }]);
    expect(pauses(f, b.task.id)).toEqual([{ signal: "background", thread_id: "thr_shared", applied: 1 }]);
    const result = await read(f);
    expect(result.holders.map((holder) => [holder.key, holder.reasons])).toEqual([[b.task.key, ["work"]]]);
    expect(result.unresolvedTaskIds).toEqual([]);
  });

  it("counts unattributed work with or without a represented origin", async () => {
    const s = setup();
    const { f, rows, running } = s;
    const a = leadOf(f, "A");
    attach(f, a.task.id, "thr_exec_a");
    await setLimit(f, 2);
    backgroundOn(s, "thr_exec_a", null);
    await sweepPauseSignals(f.bb);
    expect(pauses(f, a.task.id)).toHaveLength(1);
    expect((await read(f)).holders.map(holder => holder.key)).toEqual([a.task.key]);
    // A row with no origin turn proves nothing.
    rows.set("thr_exec_a", [{ id: "bg1", turnId: null }]);
    lapse();
    expect((await read(f)).holders.map(holder => holder.key)).toEqual([a.task.key]);
    // Neither does a bare count of background work with no typed row.
    rows.set("thr_exec_a", []);
    running.set("thr_exec_a", 3);
    lapse();
    expect((await read(f)).holders.map(holder => holder.key)).toEqual([a.task.key]);
  });

  it("does not let a replacement row inherit the binding of the one it replaced, even when the counts are equal", async () => {
    const s = await incident();
    const { f, a, rows, turns, running } = s;
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    // The same count of commands, but another row that was started elsewhere.
    turns.thr_exec_a = { turnId: "t_now", requestId: "r_now", card: null, accepted: [{ turnId: "t_other", requestId: "r_other", card: null }] };
    rows.set("thr_exec_a", [{ id: "bg2", turnId: "t_other" }]);
    expect(running.get("thr_exec_a")).toBe(1);
    lapse();
    const result = await read(f);
    expect(result.holders.some((holder) => holder.taskId === a.task.id)).toBe(true);
    expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
    expect(handoffTaskIds(f.db)).not.toContain(a.task.id);
  });

  it("keeps the slot through a timeline that cannot be read once an episode was admitted, and reports an unadmitted one unresolved", async () => {
    const admitted = await incident();
    await setLimit(admitted.f, 3);
    admitted.host.timelineFails = true;
    lapse();
    const failed = await read(admitted.f);
    expect(failed.holders.find((holder) => holder.taskId === admitted.a.task.id)?.reasons).toEqual(["work"]);
    expect(failed.verified).toBe(true);
    const host = await readWorkFacts(admitted.f.bb, admitted.f.store, admitted.f.tracker.id);
    expect(leadState(admitted.f.db, admitted.f.tracker.id, admitted.b.threadId, admitted.b.task.id, host)).toBe("free");
    await expect(competingStart(admitted.f, admitted.d.id)).resolves.toBeDefined();
    const fresh = setup();
    const a = leadOf(fresh.f, "A");
    attach(fresh.f, a.task.id, "thr_exec_a");
    await setLimit(fresh.f, 2);
    backgroundOn(fresh, "thr_exec_a", a.task.id);
    await sweepPauseSignals(fresh.f.bb);
    fresh.host.timelineFails = true;
    const result = await read(fresh.f);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([a.task.id]);
    expect(result.verified).toBe(false);
  });

  it("does not block another card for unreadable evidence on an owner-waiting card", async () => {
    const s = await incident();
    startSignalPause(s.f.db, s.a.task.id, "owner_question", "system", "waiting on owner question", true);
    s.f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_owner', ?, ?)").run(s.a.task.id, JSON.stringify({ id: "q_owner", kind: "decision", status: "open", createdAt: new Date().toISOString() }));
    s.host.timelineFails = true;
    lapse();
    const host = await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    expect(inspectAdmission(s.f.db, s.d.id, host.facts, host.verified).kind).toBe("admitted");
  });

  it("does not block another card when an owner-waiting lead observation races", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    const next = s.f.card("Next", "todo");
    await setLimit(s.f, 3);
    startSignalPause(s.f.db, a.task.id, "owner_question", "system", "waiting on owner question", true);
    s.f.db.prepare("INSERT INTO task_questions(id, task_id, payload) VALUES ('q_owner', ?, ?)").run(a.task.id, JSON.stringify({ id: "q_owner", kind: "decision", status: "open", createdAt: new Date().toISOString() }));
    const facts = new Map([[a.task.id, work({ evidenceUnverified: true, unresolved: true, valid: () => false })]]);
    expect(inspectAdmission(s.f.db, next.id, facts, false).kind).toBe("admitted");
    expect(inspectAdmission(s.f.db, next.id, new Map(), false).kind).toBe("unproven");
  });

  it("does not use a cached idle observation to admit a slot during a host outage", async () => {
    const s = setup();
    const holder = leadOf(s.f, "A");
    const next = s.f.card("Next", "todo");
    await setLimit(s.f, 2);
    expect((await read(s.f)).holders.some(item => item.taskId === holder.task.id)).toBe(true);
    s.host.readFails = true;
    lapse();
    await expect(competingStart(s.f, next.id)).rejects.toBeInstanceOf(OccupancyProofRefusal);
  });

  it("admits another card when a counted lead observation raced", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    const next = s.f.card("Next", "todo");
    await setLimit(s.f, 3);
    const facts = new Map([[a.task.id, work({ evidenceUnverified: true, unresolved: true, valid: () => false })]]);
    expect(inspectAdmission(s.f.db, next.id, facts, false).kind).toBe("admitted");
    expect(inspectAdmission(s.f.db, next.id, new Map(), false).kind).toBe("unproven");
  });

  it("keeps an admitted row when its old marker conflicts after a later turn claims another card", async () => {
    const s = await incident();
    s.turns.thr_exec_a = { turnId: "later", requestId: "later_req", card: null, accepted: [{ turnId: "t_origin", requestId: "r_origin", card: s.b.task.id }] };
    s.f.db.prepare("INSERT INTO task_activity_claims(thread_id,task_id,turn_id) VALUES (?,?,?)").run("thr_exec_a", s.b.task.id, JSON.stringify(["later", "later_req"]));
    lapse();
    expect((await read(s.f)).holders.some(holder => holder.taskId === s.a.task.id)).toBe(true);
  });

  it.each([false, true])("uses the newest steered input for background %s", async (stopped) => {
    const s = setup();
    const a = leadOf(s.f, "A");
    const b = leadOf(s.f, "B");
    backgroundOn(s, "thr_exec_a", a.task.id);
    s.turns.thr_exec_a = { turnId: "t_origin", requestId: "r2", card: null, accepted: [{ turnId: "t_origin", requestId: "r1", card: a.task.id }] };
    s.f.db.prepare("INSERT INTO task_activity_claims(thread_id,task_id,turn_id) VALUES (?,?,?)").run("thr_exec_a", b.task.id, `${stopped ? "stopped:" : ""}${JSON.stringify(["t_origin", "r2"])}`);
    const row = (await activityService(s.f.bb, s.f.store).background(["thr_exec_a"])).get("thr_exec_a")!.rows[0];
    expect(row).toMatchObject(stopped ? { stopped: true, focus: null } : { stopped: false, explicit: true, focus: b.task.id });
  });

  it("preserves attribution after forty turns when the host enforces the event limit", async () => {
    const s = setup();
    const a = leadOf(s.f, "A");
    backgroundOn(s, "thr_exec_a", a.task.id);
    const events = Array.from({ length: 40 }, (_, i) => [{ type: "turn/input/accepted", seq: 200-i*2, scope: { kind: "turn", turnId: `later${i}` }, data: { clientRequestId: `r${i}` } }, { type: "turn/started", seq: 199-i*2, scope: { kind: "turn", turnId: `later${i}` }, data: {} }]).flat();
    events.push({ type: "turn/input/accepted", seq: 10, scope: { kind: "turn", turnId: "t_origin" }, data: { clientRequestId: "r_origin" } });
    s.f.harness.sdk.stub("threads.events.list", (async ({ types, limit }: { types: string[]; limit: string }) => types.includes("client/turn/requested") ? [{ type: "client/turn/requested", seq: 9, data: { requestId: "r_origin", input: [{ type: "text", text: `${dispatchMarker(a.task.id)}\nWork` }] } }] : events.slice(0, Number(limit))) as never);
    const row = (await activityService(s.f.bb, s.f.store).background(["thr_exec_a"])).get("thr_exec_a")!.rows[0];
    expect(row.focus).toBe(a.task.id);
  });

  describe("the retained row is keyed by kind, id and origin turn", () => {
    const claimFor = (f: F, task: string, turn: string, request: string, stopped = false) =>
      f.db.prepare("INSERT INTO task_activity_claims(thread_id, task_id, turn_id) VALUES ('thr_exec_a', ?, ?) ON CONFLICT(thread_id) DO UPDATE SET task_id=excluded.task_id, turn_id=excluded.turn_id").run(task, `${stopped ? "stopped:" : ""}${JSON.stringify([turn, request])}`);

    it("does not let a row with the same kind and id but another, off-card origin match the old hold", async () => {
      const s = await incident();
      expect(holds(s.f, s.a.task.id)?.reasons).toEqual(["work"]);
      // The new origin's focus cannot be read either, so only the row's own identity can tell it from the admitted one.
      s.turns.thr_exec_a = { turnId: "t_now", requestId: "r_now", card: null, fail: "dispatch", accepted: [{ turnId: "t_reused", requestId: "r_reused", card: null }] };
      s.rows.set("thr_exec_a", [{ id: "bg1", turnId: "t_reused" }]);
      lapse();
      await read(s.f);
      expect(holds(s.f, s.a.task.id)?.reasons).toEqual(["work"]);
      expect(handoffTaskIds(s.f.db)).not.toContain(s.a.task.id);
    });

    it("retires a binding that a same-turn explicit claim for another card or a stop contradicts, but keeps it while the proof is only unavailable", async () => {
      for (const contradiction of ["claim", "stop"] as const) {
        const s = await incident();
        const other = s.b.task.id;
        if (contradiction === "claim") claimFor(s.f, other, "t_origin", "r_origin");
        else claimFor(s.f, s.a.task.id, "t_origin", "r_origin", true);
        lapse();
        await read(s.f);
        expect(holds(s.f, s.a.task.id), contradiction).toBeUndefined();
        await s.f.dispose();
      }
      const unavailable = await incident();
      unavailable.turns.thr_exec_a = { ...unavailable.turns.thr_exec_a!, fail: "dispatch" };
      lapse();
      const result = await read(unavailable.f);
      expect(result.holders.find((holder) => holder.taskId === unavailable.a.task.id)?.reasons).toEqual(["work"]);
    });
  });

  describe("completion needs exact terminal evidence or complete coverage", () => {
    it("keeps the hold for an admitted row that falls out of a bounded timeline while its command still runs, however long", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const s = await incident();
      expect(holds(s.f, s.a.task.id)?.reasons).toEqual(["work"]);
      // Older segments exist: the row is no longer in the returned window, but the host's own count still says the command runs.
      s.host.bounded = true;
      s.rows.set("thr_exec_a", []);
      for (const lap of [2_000, 61_000, 600_000]) {
        vi.setSystemTime(Date.now() + lap);
        const result = await read(s.f);
        expect(result.holders.find((holder) => holder.taskId === s.a.task.id)?.reasons, `after ${lap}`).toEqual(["work"]);
        await expect(competingStart(s.f, s.d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      }
      expect(handoffTaskIds(s.f.db)).toEqual([]);
    });

    it("treats a truncated timeline with a still-active typed row beyond the bound as incomplete: no hold is inferred, a new slot books nothing, and recovery needs a complete window", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const s = setup();
      const { f } = s;
      const a = leadOf(f, "A");
      attach(f, a.task.id, "thr_exec_a");
      leadOf(f, "B");
      const d = f.card("D", "todo");
      await setLimit(f, 3);
      // The command began before the returned window: the host's count says it runs, the bounded timeline lists nothing.
      s.host.bounded = true;
      backgroundOn(s, "thr_exec_a", a.task.id);
      s.rows.set("thr_exec_a", []);
      await sweepPauseSignals(f.bb);
      expect(pauses(f, a.task.id)).toHaveLength(1);
      const unproven = await read(f);
      expect(unproven.holders.some((holder) => holder.taskId === a.task.id)).toBe(true);
      expect(unproven).toMatchObject({ unresolvedTaskIds: [], verified: true });
      // Room seems left (1 of 3), but the card may hold a slot beyond the bound: nothing is booked and the existing retryable hold is returned.
      expect(inspectAdmission(f.db, d.id, (await readWorkFacts(f.bb, f.store, f.tracker.id)).facts, true).kind).toBe("admitted");
      // A window that covers the thread settles it: the row is not there, so the card holds nothing, and the slot books.
      s.host.bounded = false;
      s.running.set("thr_exec_a", 0);
      lapse();
      expect((await read(f)).unresolvedTaskIds).toEqual([]);
      await expect(competingStart(f, d.id)).resolves.toMatchObject({ taskId: d.id });
    });

    it("starts the grace for exact terminal evidence of the row, and for a window that covers the thread", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const terminal = await incident();
      terminal.host.bounded = true;
      terminal.rows.set("thr_exec_a", []);
      terminal.running.set("thr_exec_a", 0);
      terminal.turns.thr_exec_a = { ...terminal.turns.thr_exec_a!, terminal: ["item_bg1"] };
      lapse();
      await read(terminal.f);
      expect(handoffTaskIds(terminal.f.db)).toEqual([terminal.a.task.id]);
      await terminal.f.dispose();
      const covered = await incident();
      covered.rows.set("thr_exec_a", []);
      covered.running.set("thr_exec_a", 0);
      lapse();
      await read(covered.f);
      expect(handoffTaskIds(covered.f.db)).toEqual([covered.a.task.id]);
    });
  });

  describe("attribution carried for the exact origin and row", () => {
    const claim = (f: F, task: string, turn: string, request: string, stopped = false) =>
      f.db.prepare("INSERT INTO task_activity_claims(thread_id, task_id, turn_id) VALUES ('thr_exec_a', ?, ?) ON CONFLICT(thread_id) DO UPDATE SET task_id=excluded.task_id, turn_id=excluded.turn_id").run(task, `${stopped ? "stopped:" : ""}${JSON.stringify([turn, request])}`);

    it("keeps a hold admitted from an explicit claim for a markerless origin after a newer turn claims, while the same row stays active", async () => {
      const s = await incident((setup, lead) => { backgroundOn(setup, "thr_exec_a", null); claim(setup.f, lead.task.id, "t_origin", "r_origin"); });
      expect(holds(s.f, s.a.task.id)?.reasons).toEqual(["work"]);
      // A newer turn claims work: the thread's single claim no longer names the origin, and the origin has no marker.
      claim(s.f, s.a.task.id, "t_now", "r_now");
      lapse();
      expect((await read(s.f)).holders.find((holder) => holder.taskId === s.a.task.id)?.reasons).toEqual(["work"]);
      // The newer claim names another card instead: still no contradiction for the origin, whose own claim is carried.
      claim(s.f, s.b.task.id, "t_now", "r_now");
      lapse();
      expect((await read(s.f)).holders.find((holder) => holder.taskId === s.a.task.id)?.reasons).toEqual(["work"]);
      // A stop written for that very origin does retire it.
      claim(s.f, s.a.task.id, "t_origin", "r_origin", true);
      lapse();
      expect((await read(s.f)).holders.some((holder) => holder.taskId === s.a.task.id)).toBe(false);
    });

    it("lets a stop of the origin turn supersede its earlier marker for a background row: marker A, claim B, stop B", async () => {
      const fresh = await incident((setup, lead) => {
        const other = (setup.f.db.prepare("SELECT id FROM tasks WHERE title='B'").get() as { id: string }).id;
        backgroundOn(setup, "thr_exec_a", lead.task.id);
        claim(setup.f, other, "t_origin", "r_origin");
        claim(setup.f, other, "t_origin", "r_origin", true);
      });
      // The marker names A, but the origin was claimed for B and then stopped: nothing of the marker survives.
      expect(holds(fresh.f, fresh.a.task.id)).toBeUndefined();
      await fresh.f.dispose();
      const admitted = await incident();
      expect(holds(admitted.f, admitted.a.task.id)?.reasons).toEqual(["work"]);
      claim(admitted.f, admitted.b.task.id, "t_origin", "r_origin");
      claim(admitted.f, admitted.b.task.id, "t_origin", "r_origin", true);
      lapse();
      await read(admitted.f);
      expect(holds(admitted.f, admitted.a.task.id)).toBeUndefined();
    });
  });

  describe("the exact handoff is confirmed again when occupancy is computed", () => {
    it("does not honor a sample taken inside the grace window after it expired, or after another observation retired it, with no resample", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const expired = await incident();
      expired.rows.set("thr_exec_a", []);
      expired.running.set("thr_exec_a", 0);
      lapse();
      const sampled = await readWorkFacts(expired.f.bb, expired.f.store, expired.f.tracker.id);
      expect(computeOccupancy(expired.f.db, expired.f.tracker.id, sampled.facts, sampled.verified).holders.find((holder) => holder.taskId === expired.a.task.id)?.reasons).toEqual(["work"]);
      vi.setSystemTime(Date.now() + 61_000);
      expect(computeOccupancy(expired.f.db, expired.f.tracker.id, sampled.facts, sampled.verified).holders.some((holder) => holder.taskId === expired.a.task.id)).toBe(false);
      await expired.f.dispose();
      const retired = await incident();
      retired.rows.set("thr_exec_a", []);
      retired.running.set("thr_exec_a", 0);
      lapse();
      const early = await readWorkFacts(retired.f.bb, retired.f.store, retired.f.tracker.id);
      // A later observation sees a new, unrelated row and retires the handoff.
      retired.turns.thr_exec_a = { turnId: "t_now", requestId: "r_now", card: null, accepted: [{ turnId: "t_new", requestId: "r_new", card: null }] };
      retired.rows.set("thr_exec_a", [{ id: "bg9", turnId: "t_new" }]);
      retired.running.set("thr_exec_a", 1);
      lapse();
      await readWorkFacts(retired.f.bb, retired.f.store, retired.f.tracker.id);
      expect(computeOccupancy(retired.f.db, retired.f.tracker.id, early.facts, early.verified).holders.some((holder) => holder.taskId === retired.a.task.id)).toBe(false);
    });
  });

  describe("when the attributed row has ended before the executor's report arrives", () => {
    /** The command finished and the host no longer lists it; the pause row is still there (no sweep has cleared it). */
    async function ended(listed: "gone" | "completed") {
      vi.useFakeTimers({ toFake: ["Date"] });
      const s = await incident();
      s.rows.set("thr_exec_a", listed === "gone" ? [] : [{ id: "bg1", turnId: "t_origin", ended: true }]);
      s.running.set("thr_exec_a", 0);
      lapse();
      const result = await read(s.f);
      return { ...s, result };
    }

    it.each(["gone", "completed"] as const)("keeps the card's slot against a competing reservation, then lets the report's own turn claim take it over (%s)", async (listed) => {
      const { f, hook, begin, a, d, result } = await ended(listed);
      expect(result.holders.find((holder) => holder.taskId === a.task.id)?.reasons).toEqual(["work"]);
      expect(result.count).toBe(2);
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      // Another hook keeps the report queued: the card is still paused and keeps the slot it held.
      await f.harness.emitThreadEvent("message.queued", { entry: makeQueueEntry({ id: "q1", threadId: a.threadId, content: text("task finished"), originPluginId: null, senderThreadId: "thr_exec_a", waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "waiting for a free place on the machine" } }) });
      expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
      expect(count(f)).toBe(2);
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      await begin(a.threadId, [report("thr_exec_a")]);
      expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
      expect(pauses(f, a.task.id)).toEqual([]);
      expect(holds(f, a.task.id)?.reasons).toContain("turn");
      expect(count(f)).toBe(2);
      // The handoff was spent when the turn started: it cannot be reused for a later pause.
      startSignalPause(f.db, a.task.id, "background", "thr_exec_a", "background work", true);
      f.db.prepare("DELETE FROM active_card_turn_claims").run();
      expect(holds(f, a.task.id)).toBeUndefined();
    });

    it.each(["observed", "unobserved"] as const)("lets the real pause-signal sweep end the pause between completion and the report without freeing the slot (%s end)", async (seen) => {
      const { f, hook, a, d, running, rows } = await incident();
      vi.useFakeTimers({ toFake: ["Date"] });
      running.set("thr_exec_a", 0);
      rows.set("thr_exec_a", []);
      lapse();
      if (seen === "observed") await read(f);
      // The sweep sees the command gone and ends the background pause; the card must keep its slot through the resume admission at the full cap.
      await sweepPauseSignals(f.bb);
      expect(pauses(f, a.task.id)).toEqual([]);
      expect(holds(f, a.task.id)?.reasons).toEqual(["lead"]);
      expect(count(f)).toBe(2);
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      expect(count(f)).toBe(2);
      expect(audit(f).filter((row) => row.path === "resume" && row.outcome === "held")).toEqual([]);
    });

    it("carries the exact handoff through the real sweep with no pause row, and the report takes the durable claim atomically and spends the handoff only after commit", async () => {
      const { f, hook, a, d, running, rows } = await incident();
      vi.useFakeTimers({ toFake: ["Date"] });
      running.set("thr_exec_a", 0);
      rows.set("thr_exec_a", []);
      lapse();
      // No host read in between: the sweep itself sees the command gone, ends the pause and opens the handoff window.
      await sweepPauseSignals(f.bb);
      expect(pauses(f, a.task.id)).toEqual([]);
      expect(handoffTaskIds(f.db)).toEqual([a.task.id]);
      expect(count(f)).toBe(2);
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
      // A failed claim write leaves the message waiting and the handoff intact.
      f.db.exec("CREATE TRIGGER fail_claim BEFORE INSERT ON active_card_turn_claims BEGIN SELECT RAISE(ABORT, 'claim write failed'); END");
      const failed = await send(hook, a.threadId, [report("thr_exec_a")]);
      expect(failed.action).toBe("wait");
      expect(claims(f)).toEqual([]);
      expect(handoffTaskIds(f.db)).toEqual([a.task.id]);
      f.db.exec("DROP TRIGGER fail_claim");
      // The retry takes the normal durable claim in its own transaction, and only then is the handoff spent.
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      expect(claims(f)).toEqual([{ task_id: a.task.id, thread_id: a.threadId }]);
      expect(handoffTaskIds(f.db)).toEqual([]);
      expect(holds(f, a.task.id)?.reasons).toContain("turn");
      expect(count(f)).toBe(2);
      await expect(competingStart(f, d.id)).rejects.toBeInstanceOf(ProjectLimitRefusal);
    });

    it("does not let an unrelated input to the same lead take the handoff, and drops it once the origin link is invalidated", async () => {
      const unrelated = await incident();
      vi.useFakeTimers({ toFake: ["Date"] });
      unrelated.running.set("thr_exec_a", 0);
      unrelated.rows.set("thr_exec_a", []);
      lapse();
      await sweepPauseSignals(unrelated.f.bb);
      expect(handoffTaskIds(unrelated.f.db)).toEqual([unrelated.a.task.id]);
      // An input from someone else reaches the same lead: it is not the report, so the handoff and the claim stay untouched.
      expect(await send(unrelated.hook, unrelated.a.threadId, [{ id: "q_other", initiator: "agent", senderThreadId: "thr_someone_else" }])).toEqual({ action: "proceed" });
      expect(claims(unrelated.f)).toEqual([]);
      expect(handoffTaskIds(unrelated.f.db)).toEqual([unrelated.a.task.id]);
      await unrelated.f.dispose();
      for (const change of ["re-roled", "detached"] as const) {
        const invalid = await incident();
        invalid.running.set("thr_exec_a", 0);
        invalid.rows.set("thr_exec_a", []);
        lapse();
        await sweepPauseSignals(invalid.f.bb);
        expect(handoffTaskIds(invalid.f.db)).toEqual([invalid.a.task.id]);
        if (change === "re-roled") invalid.f.db.prepare("UPDATE task_threads SET role='qa' WHERE thread_id='thr_exec_a'").run();
        else invalid.f.db.prepare("DELETE FROM task_threads WHERE thread_id='thr_exec_a'").run();
        expect(await send(invalid.hook, invalid.a.threadId, [report("thr_exec_a")]), change).toEqual({ action: "proceed" });
        expect(claims(invalid.f), change).toEqual([]);
        expect(handoffTaskIds(invalid.f.db), change).toEqual([]);
        await invalid.f.dispose();
      }
    });

    it("does not let a report to another session of the card, or one past the deadline, take the handoff", async () => {
      const { f, hook, a, running, rows } = await incident((s, lead) => attach(s.f, lead.task.id, "thr_other_worker", "executor"));
      vi.useFakeTimers({ toFake: ["Date"] });
      running.set("thr_exec_a", 0);
      rows.set("thr_exec_a", []);
      lapse();
      await sweepPauseSignals(f.bb);
      expect(handoffTaskIds(f.db)).toEqual([a.task.id]);
      expect(await send(hook, "thr_other_worker", [report("thr_exec_a")])).toEqual({ action: "proceed" });
      expect(claims(f)).toEqual([]);
      expect(handoffTaskIds(f.db)).toEqual([a.task.id]);
      vi.setSystemTime(Date.now() + 61_000);
      expect(handoffTaskIds(f.db)).toEqual([]);
      expect(await send(hook, a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
      expect(claims(f)).toEqual([]);
    });

    it("releases the slot when the handoff window expires, and the competing start is then admitted", async () => {
      const { f, a, d } = await ended("gone");
      expect(holds(f, a.task.id)?.reasons).toEqual(["work"]);
      vi.setSystemTime(Date.now() + 61_000);
      expect(holds(f, a.task.id)).toBeUndefined();
      await expect(competingStart(f, d.id)).resolves.toMatchObject({ taskId: d.id });
    });

    it("releases the slot when another row starts that the card cannot claim, or the link it was admitted under changes", async () => {
      const unrelated = await ended("gone");
      unrelated.turns.thr_exec_a = { turnId: "t_now", requestId: "r_now", card: null, accepted: [{ turnId: "t_new", requestId: "r_new", card: null }] };
      unrelated.rows.set("thr_exec_a", [{ id: "bg9", turnId: "t_new" }]);
      unrelated.running.set("thr_exec_a", 1);
      lapse();
      await read(unrelated.f);
      expect(holds(unrelated.f, unrelated.a.task.id)?.reasons).toEqual(["work"]);
      expect(handoffTaskIds(unrelated.f.db)).not.toContain(unrelated.a.task.id);
      const changed = await ended("gone");
      changed.f.db.prepare("UPDATE task_threads SET role='qa' WHERE thread_id='thr_exec_a'").run();
      lapse();
      await read(changed.f);
      expect(holds(changed.f, changed.a.task.id)).toBeUndefined();
    });

    it("does not rebuild an expired or unproved handoff on another host read", async () => {
      const { f, a } = await ended("gone");
      vi.setSystemTime(Date.now() + 61_000);
      await read(f);
      expect(holds(f, a.task.id)).toBeUndefined();
      lapse();
      expect((await read(f)).holders.some((holder) => holder.taskId === a.task.id)).toBe(false);
    });
  });
});

describe("a command that outlives its turn keeps the slot and hands it over when it ends", () => {
  /** An over-full board (limit 1, two lead cards): card A comes back from its pause only into the slot it kept. */
  async function full() {
    const s = setup();
    const a = leadOf(s.f, "A");
    attach(s.f, a.task.id, "thr_exec_a");
    const b = leadOf(s.f, "B");
    await setLimit(s.f, 1);
    return { ...s, a, b };
  }
  type S = Awaited<ReturnType<typeof full>>;
  const sweep = (s: S) => sweepPauseSignals(s.f.bb, s.f.store);
  /** An executor turn carries no card marker; the host still says when the command began. */
  const markerless = (s: S, startedAt = Date.now()) => {
    backgroundOn(s, "thr_exec_a", null);
    s.rows.set("thr_exec_a", [{ id: "bg1", turnId: "t_origin", startedAt }]);
  };
  const end = (s: S) => { s.running.set("thr_exec_a", 0); s.rows.set("thr_exec_a", []); };
  const waits = (s: S) => s.f.db.prepare<[string], { at: string; detail: string }>("SELECT at, detail FROM pause_log WHERE task_id=? AND event='wait' ORDER BY id").all(s.a.task.id);
  const heldResumes = (s: S) => audit(s.f).filter((row) => row.path === "resume" && row.outcome === "held");
  async function handedOver(s: S) {
    expect(pauses(s.f, s.a.task.id)).toEqual([]);
    expect(heldResumes(s)).toEqual([]);
    expect(waits(s)).toEqual([]);
    expect(await send(s.hook, s.a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    expect(claims(s.f)).toEqual([{ task_id: s.a.task.id, thread_id: s.a.threadId }]);
  }

  it("keeps and hands over the slot for a markerless command of a session attached to one card", async () => {
    const s = await full();
    markerless(s);
    await sweep(s);
    expect(pauses(s.f, s.a.task.id)).toEqual([{ signal: "background", thread_id: "thr_exec_a", applied: 1 }]);
    await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    end(s);
    await sweep(s);
    expect(handoffTaskIds(s.f.db)).toEqual([s.a.task.id]);
    await handedOver(s);
  });

  /** The host wakes the session when its command ends: the link's live status and write time change before anything counts or sweeps. */
  const wake = (s: S, status: "working" | "idle" = "working") =>
    s.f.store.tasks.updateTaskThreadStatus(s.f.store.tasks.listTaskThreads(s.a.task.id).find((link) => link.threadId === "thr_exec_a")!.id, status);

  it.each(["counted", "not counted"] as const)("keeps the slot when the end of the command wakes its session (the woken state %s before the sweep)", async (seen) => {
    const s = await full();
    markerless(s);
    await sweep(s);
    await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    end(s);
    wake(s);
    if (seen === "counted") {
      const { facts, verified } = await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
      expect(occupancy(s.f, facts, verified).holders.find((holder) => holder.taskId === s.a.task.id)?.reasons).toEqual(["work"]);
    }
    await sweep(s);
    await handedOver(s);
  });

  it("hands over to the report of a session whose turn state changed after the pause ended", async () => {
    const s = await full();
    backgroundOn(s, "thr_exec_a", s.a.task.id);
    await sweep(s);
    end(s);
    await sweep(s);
    wake(s, "idle");
    expect(await send(s.hook, s.a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    expect(claims(s.f)).toEqual([{ task_id: s.a.task.id, thread_id: s.a.threadId }]);
  });

  it.each(["completed", "failed"] as const)("drops the handoff once the link of the command's session is %s", async (status) => {
    const s = await full();
    backgroundOn(s, "thr_exec_a", s.a.task.id);
    await sweep(s);
    end(s);
    await sweep(s);
    expect(handoffTaskIds(s.f.db)).toEqual([s.a.task.id]);
    s.f.db.prepare("UPDATE task_threads SET live_status=? WHERE task_id=? AND thread_id='thr_exec_a'").run(status, s.a.task.id);
    expect(await send(s.hook, s.a.threadId, [report("thr_exec_a")])).toEqual({ action: "proceed" });
    expect(claims(s.f)).toEqual([]);
    expect(handoffTaskIds(s.f.db)).toEqual([]);
  });

  it("hands over when the command ends right after the pause was written, with no count in between", async () => {
    const s = await full();
    backgroundOn(s, "thr_exec_a", s.a.task.id);
    await sweep(s);
    end(s);
    await sweep(s);
    await handedOver(s);
  });

  it("hands over when the command ends between the sweep's host read and its thread list", async () => {
    const s = await full();
    backgroundOn(s, "thr_exec_a", s.a.task.id);
    await sweep(s);
    s.host.afterTimeline = () => { s.host.afterTimeline = undefined; end(s); };
    await sweep(s);
    expect(s.running.get("thr_exec_a")).toBe(0);
    await handedOver(s);
  });

  it("starts no pause for a command that ended after the sweep listed its thread", async () => {
    const s = await full();
    backgroundOn(s, "thr_exec_a", s.a.task.id);
    s.host.afterList = () => { s.host.afterList = undefined; end(s); };
    await sweep(s);
    expect(pauses(s.f, s.a.task.id)).toEqual([]);
  });

  it.each<[string, (s: S) => void, "another card's"?]>([
    ["a session attached to two cards", (s) => { attach(s.f, leadOf(s.f, "C").task.id, "thr_exec_a"); markerless(s); }],
    ["a marker naming another card", (s) => { backgroundOn(s, "thr_exec_a", s.b.task.id); s.rows.set("thr_exec_a", [{ id: "bg1", turnId: "t_origin", startedAt: Date.now() }]); }, "another card's"],
    ["a claim naming another card", (s) => { markerless(s); s.f.db.prepare("INSERT INTO task_activity_claims(thread_id, task_id, turn_id) VALUES ('thr_exec_a', ?, ?)").run(s.b.task.id, JSON.stringify(["t_origin", "r_origin"])); }, "another card's"],
    ["a command begun before the attachment", (s) => markerless(s, Date.now() - HOUR)],
    ["an unreadable origin", (s) => { markerless(s); s.turns.thr_exec_a = { ...s.turns.thr_exec_a!, accepted: [] }; }],
  ])("opens no handoff for %s", async (_name, arrange, command) => {
    const s = await full();
    arrange(s);
    await sweep(s);
    const { facts } = await readWorkFacts(s.f.bb, s.f.store, s.f.tracker.id);
    if (command) expect(occupancy(s.f, facts).holders.map((holder) => holder.taskId)).not.toContain(s.a.task.id);
    end(s);
    await sweep(s);
    expect(handoffTaskIds(s.f.db)).toEqual([]);
    expect(pauses(s.f, s.a.task.id)).toHaveLength(1);
  });

  it("logs once, with its start, that the ended work waits for a slot", async () => {
    const s = await full();
    markerless(s, Date.now() - HOUR);
    await sweep(s);
    end(s);
    for (let pass = 0; pass < 3; pass++) await sweep(s);
    const { cleared_at } = s.f.db.prepare<[string], { cleared_at: string }>("SELECT cleared_at FROM task_pauses WHERE task_id=?").get(s.a.task.id)!;
    expect(waits(s)).toEqual([{ at: cleared_at, detail: "background work ended; waiting for a slot" }]);
  });

  it("does not report ended work when the session was detached", async () => {
    const s = await full();
    markerless(s, Date.now() - HOUR);
    await sweep(s);
    s.f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id='thr_exec_a'").run(s.a.task.id);
    await sweep(s);
    expect(waits(s).map((row) => row.detail)).toEqual(["background pause cleared; waiting for a slot"]);
  });
});
