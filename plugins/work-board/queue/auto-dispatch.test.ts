import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { dispatchMarker } from "../activity/dispatch";
import { startManualPause } from "../pause/store";
import { createStructuredStore } from "../structured/store";
import { fixtures } from "../schedule/fixture";
import { dispatchProject } from "./auto-dispatch";
import { BB_PROJECT, LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto, type AutoFixture } from "./auto-fixture";
import { recoverQueueStarts } from "./queue-starts";
import { currentStay } from "./store";
import { executorQueueWaiting } from "./start-queue";

beforeEach(() => resetAuto());
afterEach(async () => { vi.useRealTimers(); restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

const startThread = (f: ReturnType<typeof autoFixture>, task: { id: string }, actor = MANAGER) => f.call("startNow", { taskId: task.id, launch: { kind: "thread" }, actor });

describe("the dispatcher with leads", () => {
  it("reads the queue once and performs a linear number of queries as it grows", async () => {
    const scan = async (size: number) => {
      const f = autoFixture();
      f.limit(1);
      for (let index = 0; index < size; index++) {
        const card = f.card(`Waiting ${index}`, "todo");
        await f.addLeadless(card);
        f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, applied) VALUES (?, ?, 'manual', 'manual', 'owner', 'pause', ?, 1)").run(`pause-${index}`, card.id, new Date().toISOString());
      }
      f.auto(true);
      const prepare = vi.spyOn(f.db, "prepare");
      await f.dispatch();
      const queries = prepare.mock.calls.map(([sql]) => String(sql));
      prepare.mockRestore();
      expect(queries.filter((sql) => sql.includes("SELECT * FROM task_queue WHERE project_id=? ORDER BY"))).toHaveLength(1);
      return queries.length;
    };
    const small = await scan(10), large = await scan(30);
    expect(large).toBeLessThanOrEqual(small * 3 + 30);
  });

  it("sends a planless backlog card and moves it to Planning when planning is required", async () => {
    const f = autoFixture();
    f.store.tasks.updateProject(f.tracker.id, { planning: "required" });
    f.limit(null);
    const card = f.card("Example", "todo");
    f.db.prepare("UPDATE tasks SET status='backlog' WHERE id=?").run(card.id);
    await f.addLead(card, LEAD_A);
    f.auto(true);
    await f.dispatch();
    expect(f.sentTo(LEAD_A)).toBe(1);
    expect(f.status(card)).toBe("planning");
  });

  it("shows automatic start ahead of a reminder, but not for a paused card", async () => {
    const f = autoFixture();
    f.limit(null);
    const card = f.card("Example", "todo");
    f.db.prepare("UPDATE tasks SET status='backlog' WHERE id=?").run(card.id);
    await f.addLead(card, LEAD_A);
    await f.sweep();
    expect(f.db.prepare("SELECT 1 FROM task_start_reminders WHERE task_id=?").get(card.id)).toBeDefined();
    f.auto(true);
    expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_start");
    f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, applied) VALUES ('p1', ?, 'manual', 'manual', 'owner', 'pause', ?, 1)").run(card.id, new Date().toISOString());
    expect((await executorQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).not.toBe("auto_start");
  });

  it("reports the actual skip reason for each lead card in the project queue", async () => {
    const f = autoFixture();
    f.limit(null);
    const working = f.card("Working", "in_progress");
    const paused = f.card("Paused", "todo");
    const asked = f.card("Asked", "todo");
    const blocker = f.card("Blocker", "todo");
    const blocked = f.card("Blocked", "todo");
    for (const card of [working, paused, asked, blocked]) await f.addLead(card, LEAD_A);
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,applied) VALUES ('p_skip',?,'manual','manual','owner','hold',?,1)").run(paused.id, new Date().toISOString());
    await createStructuredStore(f.bb, f.store).handlers.createQuestion({ taskId: asked.id, kind: "decision", askedByThread: null, prompt: "Choose?", mode: "single", options: ["A", "B"] });
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(blocked.id, blocker.id);
    f.auto(true);
    const { entries } = await f.call("projectQueueList", { projectId: f.tracker.id });
    const waiting = (id: string) => entries.find((entry: { taskId: string }) => entry.taskId === id).waiting;
    expect(waiting(working.id)).toMatchObject({ reason: "auto_skipped", detail: expect.stringContaining("already in work") });
    expect(waiting(paused.id)).toMatchObject({ reason: "auto_skipped", detail: expect.stringContaining("paused") });
    expect(waiting(asked.id)).toMatchObject({ reason: "auto_skipped", detail: expect.stringContaining("owner decision") });
    expect(waiting(blocked.id)).toMatchObject({ reason: "blocked", blockers: [{ key: blocker.key, status: "todo" }] });
  });

  it.each(["lead", "unassigned"] as const)("reports paused and questioned %s cards when automatic start is off", async (kind) => {
    const f = autoFixture();
    const paused = f.card("Paused", "todo"), asked = f.card("Asked", "todo"), free = f.card("Free", "todo");
    for (const card of [paused, asked, free]) {
      if (kind === "lead") await f.addLead(card, card === paused ? LEAD_A : LEAD_B);
      else await f.addLeadless(card);
    }
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,applied) VALUES ('p_manual',?,'manual','manual','owner','hold',?,1)").run(paused.id, new Date().toISOString());
    await createStructuredStore(f.bb, f.store).handlers.createQuestion({ taskId: asked.id, kind: "decision", askedByThread: null, prompt: "Choose?", mode: "single", options: ["A", "B"] });
    const entries = (await f.call("projectQueueList", { projectId: f.tracker.id })).entries;
    const waiting = (id: string) => entries.find((entry: { taskId: string }) => entry.taskId === id).waiting;
    expect(waiting(paused.id)).toMatchObject({ reason: "auto_skipped", detail: expect.stringContaining("paused") });
    expect(waiting(asked.id)).toMatchObject({ reason: "auto_skipped", detail: expect.stringContaining("decision") });
    expect(waiting(free.id)?.reason).not.toBe("auto_skipped");
  });

  it("does nothing while the switch is off, and starts the first eligible card as soon as it is turned on with a slot already free", async () => {
    const f = autoFixture();
    f.limit(2);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.starts()).toEqual([]);
    f.auto(true);
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(1);
    expect(f.starts()).toEqual([{ state: "sent", thread_id: LEAD_A, hold: "open", origin: "auto", task_id: a.id }]);
    expect(f.status(a)).toBe("in_progress");
    // The card stays in its lead's lane as that lead's current card.
    expect(f.queued()).toEqual([{ task_id: a.id, thread_id: LEAD_A }]);
  });

  it("needs the queue itself on: queueMode off keeps the switch from sending anything", async () => {
    const f = autoFixture();
    f.limit(2);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.auto(true);
    await f.call("updateQueueMode", { projectId: f.tracker.id, mode: "off" });
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(0);
  });

  it("takes the lowest-ranked eligible card and leaves a busy lead's card at the same rank and stay while the next card starts", async () => {
    const f = autoFixture();
    f.limit(1);
    f.active("Active of A", LEAD_A);
    const [a, b, c] = ["A", "B", "C"].map((title) => f.card(title, "todo"));
    await f.addLead(a!, LEAD_A); await f.addLead(b!, LEAD_B); await f.addLead(c!, LEAD_A);
    const before = f.queued().map((row) => [row.task_id, currentStay(f.db, row.task_id)!.stay]);
    f.auto(true);
    const listed = (await f.call("projectQueueList", { projectId: f.tracker.id })).entries;
    expect(listed.find((entry: { taskId: string }) => entry.taskId === a!.id).waiting).toMatchObject({ reason: "auto_skipped", detail: "the lead is busy" });
    expect(listed.find((entry: { taskId: string }) => entry.taskId === b!.id).waiting?.reason).not.toBe("auto_skipped");
    f.limit(null);
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.sentTo(LEAD_B)).toBe(1);
    expect(f.status(b!)).toBe("in_progress");
    // The skipped cards keep their place, rank and stay.
    expect(f.queued().map((row) => [row.task_id, currentStay(f.db, row.task_id)!.stay])).toEqual(before);
    // A second pass changes nothing: lead A is still busy, and C is not its first card.
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(0);
  });

  it("shows an unavailable lead as waiting and starts the next lead", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo"), b = f.card("B", "todo");
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.hosts.set(LEAD_A, { archived: true });
    f.auto(true);
    const entries = (await f.call("projectQueueList", { projectId: f.tracker.id })).entries;
    expect(entries.find((entry: { taskId: string }) => entry.taskId === a.id).waiting).toMatchObject({ reason: "auto_skipped", detail: "the lead is unavailable" });
    expect(entries.find((entry: { taskId: string }) => entry.taskId === b.id).waiting?.reason).not.toBe("auto_skipped");
    await f.dispatch();
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.sentTo(LEAD_B)).toBe(1);
  });

  it("does not take a parked idle Backlog card, a historical lead or an unrelated holder for a busy lead", async () => {
    const f = autoFixture();
    f.limit(null);
    f.active("Parked", LEAD_A, "backlog");
    const historical = f.active("Old", LEAD_A, "in_review");
    f.db.prepare("UPDATE task_threads SET historical_lead=1 WHERE task_id=?").run(historical.id);
    f.active("Elsewhere", LEAD_B);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.auto(true);
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(1);
  });

  it("skips a lead that has an earlier send in flight even before any link exists", async () => {
    const f = autoFixture();
    f.limit(null);
    const [first, second] = [f.card("First", "todo"), f.card("Second", "todo")];
    await f.addLead(first, LEAD_A); await f.addLead(second, LEAD_A);
    f.auto(true);
    f.threads.sendLandsThenThrows = true;
    await expect(startThread(f, first)).rejects.toThrow(/unknown outcome/);
    f.threads.sendLandsThenThrows = false;
    await f.sweep();
    // `second` is not its lead's first card, and the lead is held by the unknown send in any case.
    expect(f.status(second)).toBe("todo");
    // The sweep finds the send by its marker; it is sent, and the lead stays held by it until the exact input is finished.
    expect(f.starts().map((row) => [row.state, row.hold])).toEqual([["sent", "open"]]);
    await f.call("queueRemove", { taskId: first.id, actor: MANAGER });
    await f.sweep();
    expect(f.status(second)).toBe("todo");
    expect(f.sentTo(LEAD_A)).toBe(1);
  });

  it("leaves an owner-paused card and a card with an open owner question where they are", async () => {
    const f = autoFixture();
    f.limit(null);
    const [paused, asked, ok] = [f.card("Paused", "todo"), f.card("Asked", "todo"), f.card("Ok", "todo")];
    f.hosts.set("thr_lead_c", { parent: null });
    await f.addLead(paused, LEAD_A); await f.addLead(asked, LEAD_B); await f.addLead(ok, "thr_lead_c");
    f.db.prepare("INSERT INTO task_pauses(id, task_id, source, signal, thread_id, reason, started_at, applied) VALUES ('p1', ?, 'manual', 'manual', 'owner', 'owner pause', ?, 1)").run(paused.id, new Date().toISOString());
    await createStructuredStore(f.bb, f.store).handlers.createQuestion({ taskId: asked.id, kind: "decision", askedByThread: null, prompt: "Which way?", mode: "single", options: ["One", "Two"] });
    f.auto(true);
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.sentTo("thr_lead_c")).toBe(1);
  });

  it("starts nothing at a full project and takes the freed slot once, for the first card in rank order", async () => {
    const f = autoFixture();
    f.limit(1);
    const holder = f.active("Holder", LEAD_B);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    f.hosts.set("thr_lead_c", { parent: null });
    await f.addLead(a, LEAD_A); await f.addLead(b, "thr_lead_c");
    f.auto(true);
    await f.sweep();
    expect(f.starts()).toEqual([]);
    f.store.tasks.updateTask(holder.id, { status: "done", statusLog: { by: "Owner" } });
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(1);
    // The one slot is taken by A's start: B waits and nothing more goes out.
    expect(f.sentTo("thr_lead_c")).toBe(0);
    await f.sweep(); await f.sweep();
    expect(f.sentTo("thr_lead_c")).toBe(0);
  });

  it("does not start anything when the host cannot show which cards the running sessions work on", async () => {
    const f = autoFixture();
    f.limit(2);
    f.active("Working", LEAD_B);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.auto(true);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("host unavailable"); });
    await f.sweep();
    expect(f.starts()).toEqual([]);
    // Once the host shows the sessions again, the same card starts.
    f.harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => makeThreadResponse({ id, status: "idle" } as never)));
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(1);
  });

  it("coalesces two triggers into one claim, and a manual start racing the dispatcher for the last slot leaves exactly one claim", async () => {
    const f = autoFixture();
    f.limit(1);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.auto(true);
    await Promise.all([f.dispatch(), f.dispatch(), f.dispatch()]);
    expect(f.starts()).toHaveLength(1);
    expect(f.sentTo(LEAD_A) + f.sentTo(LEAD_B)).toBe(1);
    // Now the last slot is gone: a manual start of the other card is refused by the same cap, and the dispatcher adds nothing.
    const other = f.starts()[0]!.task_id === a.id ? b : a;
    await expect(startThread(f, other)).rejects.toThrow(/active-card slot|active-card limit|slots in use/);
    await f.sweep();
    expect(f.starts()).toHaveLength(1);
  });

  it("a restart during a send leaves the attempt unknown, held, and the card is never sent twice", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.auto(true);
    // What a crash leaves: the claim was written, the outcome was not.
    f.db.prepare("INSERT INTO queue_starts(id,task_id,project_id,stay,thread_id,state,marker,actor,attempted_at,created_at,updated_at,origin,hold) VALUES ('qs1',?,?,?,?,'sending','<!-- work-board-queue-start:qs1 -->','Work Board',?,?,?,'auto','open')")
      .run(a.id, f.tracker.id, currentStay(f.db, a.id)!.stay, LEAD_A, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
    expect(recoverQueueStarts(f.db)).toBe(1);
    await f.sweep(); await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.starts().map((row) => [row.state, row.hold])).toEqual([["unknown", "open"]]);
  });
});

describe("a send that definitely failed", () => {
  it("is not tried again for the same stay at once, and is tried again after the pause", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.auto(true);
    f.threads.sendMode = "throw";
    f.threads.sendError = Object.assign(new Error("rejected"), { status: 400 });
    await f.dispatch(); await f.dispatch();
    expect(f.starts().map((row) => [row.state, row.hold, row.origin])).toEqual([["failed", "closed", "auto"]]);
    // After the pause the same stay is tried again, and a working send goes through.
    f.db.prepare("UPDATE queue_starts SET updated_at=?").run(new Date(Date.now() - 6 * 60_000).toISOString());
    f.threads.sendMode = "inline";
    await f.dispatch();
    expect(f.starts().map((row) => row.state)).toEqual(["failed", "sent"]);
  });
});

describe("changes during the dispatcher's own reads", () => {
  it("is stopped by a switch turned off while the attempt is preparing: nothing is sent and the attempt ends definitely unsent", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    f.auto(true);
    // The first reads of the lead are the dispatcher's and the claim's; this one is the delivery's, after the claim and right before the send.
    const held = f.holdNextRead(LEAD_A, 2);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    expect(f.starts().map((row) => row.state)).toEqual(["sending"]);
    f.auto(false);
    held.release();
    await running;
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.starts().map((row) => [row.state, row.hold])).toEqual([["failed", "closed"]]);
    expect(f.status(a)).toBe("todo");
  });

  it("discards a selection when the card was removed and queued again during the readiness read, and starts the replacement once", async () => {
    const f = autoFixture();
    f.limit(null);
    const a = f.card("A", "todo");
    await f.addLead(a, LEAD_A);
    const oldStay = currentStay(f.db, a.id)!.stay;
    f.auto(true);
    const held = f.holdNextRead(LEAD_A);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    await f.call("queueRemove", { taskId: a.id, actor: MANAGER });
    await f.addLead(a, LEAD_A);
    const newStay = currentStay(f.db, a.id)!.stay;
    held.release();
    await running;
    expect(newStay).not.toBe(oldStay);
    // One send, claimed for the stay the card is in now, never the old one.
    expect(f.sentTo(LEAD_A)).toBe(1);
    expect(f.db.prepare<[], { stay: string }>("SELECT stay FROM queue_starts").all()).toEqual([{ stay: newStay }]);
  });

  it("scans again after a rank change during the read and starts the card that is first now", async () => {
    const f = autoFixture();
    f.limit(1);
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A); await f.addLead(b, LEAD_B);
    f.auto(true);
    const held = f.holdNextRead(LEAD_A);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    await f.call("queueMove", { taskId: b.id, position: 1, actor: "owner" });
    held.release();
    await running;
    expect(f.starts().map((row) => row.task_id)).toEqual([b.id]);
    expect(f.sentTo(LEAD_B)).toBe(1);
    expect(f.sentTo(LEAD_A)).toBe(0);
  });
});

describe("competing for the last slot", () => {
  it("lets one durable claim take it, and both the dispatcher and Spawn Gate's reserve see that hold", async () => {
    const f = autoFixture();
    f.limit(1);
    f.world.capability = "present";
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(a, LEAD_A);
    f.auto(true);
    await f.dispatch();
    expect(f.starts()).toHaveLength(1);
    // Spawn Gate's reserve for another card meets the hold the delivery counts.
    expect(await f.reserve(b.id)).toMatchObject({ status: "held", reasonCode: "project_active_card_limit" });
    expect(f.launches()).toHaveLength(0);
  });

  it("does not start a queued card when Spawn Gate took the last slot first", async () => {
    const f = autoFixture();
    f.limit(1);
    f.world.capability = "present";
    const [a, b] = [f.card("A", "todo"), f.card("B", "todo")];
    await f.addLead(b, LEAD_B);
    f.auto(true);
    expect(await f.reserve(a.id)).toMatchObject({ status: "reserved" });
    await f.dispatch();
    expect(f.starts()).toEqual([]);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });
});

describe("the reminders next to the dispatcher", () => {
  const toManager = (f: ReturnType<typeof autoFixture>) => f.threads.requests.filter((request) => request.threadId === MANAGER && request.text.includes("can start")).length + f.threads.rows.filter((row) => row.threadId === MANAGER && f.threads.text(row).includes("can start")).length;

  it("keeps manual reminders in remind mode, and suppresses START_QUEUE reminders in auto mode while launching unassigned cards", async () => {
    const f = autoFixture();
    f.limit(null);
    f.world.capability = "present";
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    const [lead, leadless] = [f.card("Lead", "todo"), f.card("Leadless", "todo")];
    await f.addLead(lead, LEAD_A);
    await f.addLeadless(leadless);
    // In remind mode the manager is reminded for both lanes.
    await f.sweep();
    const remindedBefore = toManager(f);
    expect(remindedBefore).toBeGreaterThan(0);
    // In auto mode: the lead's card goes to its lead, the leadless card launches via Spawn Gate (in a new lead session), and no reminder is sent.
    let spawnedIdx = 0;
    f.world.startV2 = async (input) => {
      const threadId = `thr_auto_${++spawnedIdx}`;
      f.hosts.set(threadId, { parent: input.parentThreadId });
      const res = await f.gateCall("activeCards.reserve.v1", {
        attemptId: `att_${input.workBoardLaunchId}`, taskId: leadless.id, bbProjectId: input.projectId,
        parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId,
      });
      await f.gateCall("activeCards.settle.v1", {
        attemptId: res.attemptId, reservationId: res.reservationId, outcome: "child_confirmed", threadId,
      });
      return { outcome: "success", result: { dryRun: false, threadId } };
    };
    f.auto(true);
    await f.sweep();
    expect(f.sentTo(LEAD_A)).toBe(1);
    expect(f.launches()).toHaveLength(1);
    expect(toManager(f)).toBe(remindedBefore);
    expect(f.queued()).toEqual([{ task_id: lead.id, thread_id: LEAD_A }]);
  });

  it("holds an unready unassigned head in its place and still lets a lower-ranked existing-lead card start", async () => {
    const f = autoFixture();
    f.limit(3);
    f.world.capability = "absent";
    f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
    f.auto(true);
    const [leadless, lead] = [f.card("Leadless", "todo"), f.card("Lead", "todo")];
    await f.addLeadless(leadless); await f.addLead(lead, LEAD_A);
    const stay = currentStay(f.db, leadless.id)?.stay;
    await f.sweep(); await f.sweep();
    expect(f.launches()).toHaveLength(0);
    expect(currentStay(f.db, leadless.id)?.stay).toBe(stay);
    expect(f.queued()[0]).toEqual({ task_id: leadless.id, thread_id: "start" });
    expect(f.sentTo(LEAD_A)).toBe(1);
    const waiting = (await f.call("queueList", { projectId: f.tracker.id, start: true })).queues[0].entries[0].waiting;
    expect(waiting.reason).toBe("auto_gate_wait");
  });
});

describe("a card parked in its own attached lead's queue", () => {
  type Card = { id: string };
  const CHILD = "thr_child", OTHER = "thr_other";
  const toBacklog = (f: AutoFixture, task: Card) => { f.store.tasks.updateTask(task.id, { status: "backlog" }); };
  /** A session the host knows, attached to the card as a worker. */
  const attach = (f: AutoFixture, task: Card, thread: string, options: { role?: string; parent?: string | null; origin?: "manual" | "delegate_existing" } = {}) => {
    f.hosts.set(thread, { parent: options.parent ?? null });
    f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: thread, presetName: "Existing thread", title: `${thread} session`, liveStatus: "idle", linkOrigin: options.origin ?? "manual" });
    if (options.role) f.db.prepare("UPDATE task_threads SET role=? WHERE task_id=? AND thread_id=?").run(options.role, task.id, thread);
  };
  /** A Backlog card queued for the lead attached to it as its current lead. */
  const parked = async (f: AutoFixture, title = "Parked", thread = LEAD_A) => {
    const task = f.card(title, "todo");
    toBacklog(f, task);
    await f.addLead(task, thread);
    attach(f, task, thread, { role: "lead" });
    return task;
  };
  const setup = () => {
    const f = autoFixture();
    f.harness.sdk.stub("threads.interactions.list", async () => []);
    f.limit(null);
    f.auto(true);
    return f;
  };
  /** The thread runs a turn whose accepted request carries `card`'s marker (null: no card); no lifecycle event is delivered. */
  const run = (f: AutoFixture, thread: string, card: Card | null) => {
    f.hosts.set(thread, { ...f.hosts.get(thread), status: "active" });
    f.threads.dispatch(`${card ? `${dispatchMarker(card.id)}\n` : ""}Work`, thread);
  };
  const rest = (f: AutoFixture, thread: string) => { f.hosts.set(thread, { ...f.hosts.get(thread), status: "idle" }); };
  const cardSends = (f: AutoFixture, thread = LEAD_A) => f.sendBodies(thread).filter((body) => body.includes("work-board-queue-start")).length;
  const listed = async (f: AutoFixture, task: Card) => (await f.call("projectQueueList", { projectId: f.tracker.id })).entries.find((entry: { taskId: string }) => entry.taskId === task.id);
  const attempts = (f: AutoFixture) => f.db.prepare<[], { state: string; error: string | null }>("SELECT state, error FROM queue_starts ORDER BY created_at, rowid").all();
  /** The host shows the latest send's turn completed. */
  const complete = (f: AutoFixture, thread = LEAD_A) => {
    const request = f.threads.requests.filter((entry) => entry.threadId === thread && entry.text.includes("work-board-queue-start")).at(-1)!;
    const accepted = f.threads.accepted.find((entry) => entry.clientRequestId === request.requestId)!;
    f.threads.hostEvents.push({ threadId: thread, seq: accepted.seq + 1, type: "turn/completed", data: {}, turnId: accepted.turnId ?? `turn_${accepted.seq}` });
  };
  /** Past the shared activity reads, as the next minute's pass is. */
  const later = () => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 2_000); };
  /** Runs `change` at the first host read after the claim: the send is being prepared. */
  const whilePreparing = (f: AutoFixture, change: () => void) => {
    f.hooks.onRead = () => {
      if (!f.starts().some((row) => row.state === "sending")) return;
      delete f.hooks.onRead;
      change();
    };
  };

  it("is sent to its idle lead when a place is free", async () => {
    const f = setup();
    const card = await parked(f);
    await f.sweep();
    expect(cardSends(f)).toBe(1);
    expect(f.status(card)).not.toBe("backlog");
  });

  it.each(["on", "off"])("is sent again after it came back to Backlog with automatic dispatch %s", async (mode) => {
    const f = setup();
    const card = await parked(f);
    await f.sweep();
    complete(f);
    await f.sweep();
    later();
    const stay = currentStay(f.db, card.id)!.stay;
    if (mode === "off") f.auto(false);
    toBacklog(f, card);
    if (mode === "off") {
      await f.sweep();
      expect(currentStay(f.db, card.id)!.stay).toBe(stay);
      expect(cardSends(f)).toBe(1);
      f.auto(true);
    }
    await f.sweep();
    expect(cardSends(f)).toBe(2);
    expect(currentStay(f.db, card.id)!.stay).not.toBe(stay);
  });

  it("is sent again only once the input of a send that was unconfirmed when it moved back is finished", async () => {
    const f = setup();
    const card = await parked(f);
    f.threads.sendLandsThenThrows = true;
    await f.dispatch();
    expect(attempts(f).map((row) => row.state)).toEqual(["unknown"]);
    f.threads.sendLandsThenThrows = false;
    f.store.tasks.updateTask(card.id, { status: "todo" });
    toBacklog(f, card);
    await f.sweep(); await f.sweep();
    expect(cardSends(f)).toBe(1);
    f.threads.dispatchRow(f.threads.rows[0]!);
    complete(f);
    await f.sweep();
    later();
    await f.sweep();
    expect(cardSends(f)).toBe(2);
  });

  it("is not sent again while it stays where the send left it", async () => {
    const f = setup();
    // Planning is required and there is no status to plan in, so the lead's start leaves the card in Backlog.
    f.store.tasks.updateProject(f.tracker.id, { planning: "required" });
    f.store.tasks.updateProject(f.tracker.id, { workflowPolicy: { ...f.store.tasks.getProject(f.tracker.id)!.workflowPolicy, planningStatus: null } as never });
    const card = await parked(f);
    await f.sweep();
    expect(f.status(card)).toBe("backlog");
    const stay = currentStay(f.db, card.id)!.stay;
    complete(f);
    await f.sweep();
    later();
    await f.sweep();
    expect(cardSends(f)).toBe(1);
    expect(currentStay(f.db, card.id)!.stay).toBe(stay);
  });

  it("is left alone in Todo, as before", async () => {
    const f = setup();
    const card = await parked(f);
    f.store.tasks.updateTask(card.id, { status: "todo" });
    await f.sweep();
    expect(cardSends(f)).toBe(0);
  });

  it("is left alone for an attached session that is not its lead", async () => {
    const f = setup();
    const card = f.card("Parked", "todo");
    toBacklog(f, card);
    await f.addLead(card, LEAD_A);
    attach(f, card, LEAD_A, { origin: "delegate_existing" });
    attach(f, card, LEAD_B, { role: "lead" });
    await f.sweep();
    expect(cardSends(f)).toBe(0);
  });

  it.each(["before the scan", "while the send is prepared"])("is sent beside another attached session that runs on another card from %s", async (when) => {
    const f = setup();
    const elsewhere = f.card("Elsewhere", "todo");
    const card = await parked(f);
    attach(f, card, OTHER);
    if (when === "before the scan") run(f, OTHER, elsewhere);
    else whilePreparing(f, () => run(f, OTHER, elsewhere));
    await f.dispatch();
    expect(cardSends(f)).toBe(1);
  });

  it("gets the free place first when it is urgent", async () => {
    const f = setup();
    f.limit(1);
    f.auto(false);
    const ordinary = f.card("Ordinary", "todo");
    await f.addLead(ordinary, LEAD_B);
    const card = await parked(f);
    f.db.prepare("UPDATE tasks SET priority='urgent' WHERE id=?").run(card.id);
    f.auto(true);
    await f.sweep();
    expect(cardSends(f)).toBe(1);
    expect(cardSends(f, LEAD_B)).toBe(0);
  });

  it.each([
    ["the return pass of the round that renews its stay", async (f: AutoFixture) => { f.auto(true); await f.sweep(); }],
    ["a manual resume before any round", async (f: AutoFixture, paused: Card) => { f.auto(true); await f.call("resumeTask", { taskId: paused.id, actor: "owner" }); await f.sweep(); }],
  ])("keeps the free place from a paused card when it is urgent and came back to Backlog: %s", async (_name, enable) => {
    const f = setup();
    const card = await parked(f);
    f.db.prepare("UPDATE tasks SET priority='urgent' WHERE id=?").run(card.id);
    await f.sweep();
    complete(f);
    await f.sweep();
    later();
    f.auto(false);
    toBacklog(f, card);
    const paused = f.active("Paused", LEAD_B);
    startManualPause(f.db, paused.id, "waits for a release", 60 * 60_000, "thr_setter");
    f.limit(1);
    // Past the pause's deadline: the paused card is ready to come back.
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    await enable(f, paused);
    expect(cardSends(f)).toBe(2);
    expect(f.db.prepare("SELECT 1 FROM task_pauses WHERE task_id=?").get(paused.id)).toBeDefined();
  });

  it("waits while the lead, then its child, then a child about to start is on it", async () => {
    const f = setup();
    const card = await parked(f);
    run(f, LEAD_A, card);
    await f.dispatch();
    expect(cardSends(f)).toBe(0);
    expect((await listed(f, card)).waiting).toMatchObject({ reason: "auto_skipped", detail: "the lead is busy" });

    rest(f, LEAD_A);
    attach(f, card, CHILD, { role: "executor", parent: LEAD_A });
    run(f, CHILD, card);
    await f.dispatch();
    expect(cardSends(f)).toBe(0);
    expect((await listed(f, card)).waiting.detail).toBe("a child session of the lead on this card is running");

    // Its original request is still outstanding, so it is idle but about to work on the card.
    rest(f, CHILD);
    f.db.prepare("DELETE FROM task_threads WHERE thread_id=?").run(CHILD);
    const pending = "thr_pending";
    f.limit(5);
    expect(await f.reserve(card.id, { parentThreadId: LEAD_A })).toMatchObject({ status: "reserved" });
    f.hosts.set(pending, { parent: LEAD_A });
    await f.gateCall("activeCards.settle.v1", { attemptId: `att_${card.id}`, reservationId: f.db.prepare<[], { reservation_id: string }>("SELECT reservation_id FROM active_card_gate_attempts").get()!.reservation_id, outcome: "child_confirmed", threadId: pending });
    attach(f, card, pending, { role: "executor", parent: LEAD_A });
    const request = f.threads.requestOnly("Work", { threadId: pending, extra: { target: { kind: "thread-start" } } });
    await f.dispatch();
    expect(cardSends(f)).toBe(0);
    expect((await listed(f, card)).waiting.detail).toBe("a session is working on this card");

    f.threads.acceptRequest(request);
    later();
    await f.sweep();
    expect(cardSends(f)).toBe(1);
  });

  it("waits while the lead runs a turn of no card", async () => {
    const f = setup();
    const card = await parked(f);
    run(f, LEAD_A, null);
    await f.dispatch();
    expect(cardSends(f)).toBe(0);
    expect((await listed(f, card)).waiting.detail).toBe("the lead is busy");
    rest(f, LEAD_A);
    await f.dispatch();
    expect(cardSends(f)).toBe(1);
  });

  it.each([
    ["the lead starts", "the lead is busy", (f: AutoFixture) => run(f, LEAD_A, null)],
    ["its attached child starts on the card", "a child session of the lead on this card is running", (f: AutoFixture, card: Card) => run(f, CHILD, card)],
    ["an independently attached worker starts on the card", "a session is working on this card", (f: AutoFixture, card: Card) => run(f, OTHER, card)],
    ["a worker starts a turn that cannot be read yet", "whether a session is working on this card could not be verified", (f: AutoFixture) => { f.hosts.set(OTHER, { parent: null, status: "active" }); }],
    ["the lead role is cleared", "no longer in Backlog in the queue of its current lead", (f: AutoFixture, card: Card) => { f.db.prepare("UPDATE task_threads SET role=NULL WHERE task_id=? AND thread_id=?").run(card.id, LEAD_A); }],
  ])("sends nothing when %s while the send is prepared", async (_name, reason, change) => {
    const f = setup();
    const card = await parked(f);
    attach(f, card, CHILD, { role: "executor", parent: LEAD_A });
    attach(f, card, OTHER);
    whilePreparing(f, () => change(f, card));
    await f.dispatch();
    expect(cardSends(f)).toBe(0);
    expect(attempts(f)).toEqual([{ state: "failed", error: expect.stringContaining(reason) }]);
    expect(f.status(card)).toBe("backlog");
  });

  it("names the reason of the send that was stopped", async () => {
    const f = setup();
    const card = await parked(f);
    whilePreparing(f, () => run(f, LEAD_A, null));
    await f.dispatch();
    rest(f, LEAD_A);
    expect((await listed(f, card)).waiting).toMatchObject({ reason: "auto_refused", detail: expect.stringContaining("(the lead is busy)") });
  });

  it.each([
    ["the lead", (f: AutoFixture) => { f.hosts.set(LEAD_A, { fail: true }); }],
    ["a session on the card", (f: AutoFixture) => { f.hosts.set(OTHER, { fail: true }); }],
    ["the work on the card", (f: AutoFixture) => { f.hosts.set(OTHER, { parent: null, status: "active" }); }],
  ])("sends nothing and says so when %s cannot be read", async (_name, break_) => {
    const f = setup();
    const card = await parked(f);
    attach(f, card, OTHER);
    break_(f);
    await f.dispatch();
    expect(cardSends(f)).toBe(0);
    expect((await listed(f, card)).waiting.detail).toContain("could not be verified");
  });

  it("names the other executor of a card, not the full project, and is not next", async () => {
    const f = setup();
    f.limit(1);
    f.active("Holder", LEAD_B);
    const card = f.card("Taken", "todo");
    await f.addLead(card, LEAD_A);
    attach(f, card, OTHER, { origin: "delegate_existing" });
    const entry = await listed(f, card);
    expect(entry.waiting).toMatchObject({ reason: "auto_skipped", detail: "not started automatically: a session attached to the card already counts as its executor" });
    expect(entry.next).toBeUndefined();
  });
});
