import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStructuredStore } from "../structured/store";
import { fixtures } from "../schedule/fixture";
import { dispatchProject } from "./auto-dispatch";
import { LEAD_A, LEAD_B, MANAGER, autoFixture, resetAuto, restoreAuto } from "./auto-fixture";
import { recoverQueueStarts } from "./queue-starts";
import { currentStay } from "./store";
import { executorQueueWaiting } from "./start-queue";

beforeEach(() => resetAuto());
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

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
