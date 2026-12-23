import { afterEach, describe, expect, it } from "vitest";
import { closeNoticeTimings } from "./service";
import { drainIterationNotices } from "../plans/iteration-limit";
import { routing } from "../plans/iteration-routing";
import { closureFixture, gate, type ClosureFixture } from "./fixture";
import type { TaskQuestion } from "../shared/contract";

const fixtures: ClosureFixture[] = [];
const defaults = { ...closeNoticeTimings }, routingDefaults = { ...routing };
afterEach(async () => {
  Object.assign(closeNoticeTimings, defaults);
  Object.assign(routing, routingDefaults);
  await Promise.all(fixtures.splice(0).map((f) => f.harness.dispose()));
});

const author = { kind: "agent" as const, name: "Planner", threadId: "thr_planner" };
const person = { kind: "person" as const, name: "You", threadId: null };

/** A card at its plan version limit with an attached lead, a manager, and a fake thread history that records what is sent. */
async function setup(options: { spawned?: boolean; leadStatus?: "idle" | "working" } = {}) {
  const f = await closureFixture({ projectSettings: { planning: "optional", planFreeze: "on" } });
  fixtures.push(f);
  const events: Array<{ seq: number; threadId: string; type: string; data: unknown; createdAt: string }> = [];
  let seq = 0;
  const delay = { sendMs: 0, acceptedFirst: false, queued: false };
  const push = (threadId: string, type: string, data: unknown) => { events.push({ seq: ++seq, threadId, type, data, createdAt: new Date().toISOString() }); };
  // Holds the read of the newest event (the baseline before the notice), when a test sets it.
  const hold: { baseline: Promise<void> | null } = { baseline: null };
  f.harness.sdk.stub("threads.events.list", async (args: { threadId: string; types?: string[]; order?: string; limit?: string; afterSeq?: string; beforeSeq?: string }) => {
    if (!args.types && args.order === "desc" && hold.baseline) await hold.baseline;
    let list = events.filter((event) => event.threadId === args.threadId && (!args.types || args.types.includes(event.type)));
    if (args.afterSeq) list = list.filter((event) => event.seq > Number(args.afterSeq));
    if (args.beforeSeq) list = list.filter((event) => event.seq < Number(args.beforeSeq));
    list = [...list].sort((a, b) => (args.order === "desc" ? b.seq - a.seq : a.seq - b.seq));
    return list.slice(0, Number(args.limit ?? 50)).map(({ threadId: _thread, ...event }) => event);
  });
  f.harness.sdk.stub("threads.send", async ({ threadId, input }: { threadId: string; input: Array<{ text: string }> }) => {
    const record = () => {
      const requestId = `req_${seq + 1}`;
      push(threadId, "client/turn/requested", { requestId, originPluginId: "work-board", input: input.map((block) => ({ type: "text", text: block.text })) });
      push(threadId, "turn/input/accepted", { clientRequestId: requestId });
      f.world.sent.push({ threadId, text: input.map((block) => block.text).join("\n") });
    };
    // `acceptedFirst`: the host took the message and the thread ran its turn before the send call returned.
    // A lead in the middle of a turn only queues the message.
    if (delay.queued) {
      f.world.sent.push({ threadId, text: input.map((block) => block.text).join("\n") });
      f.world.queue.set(threadId, 1);
      return { delivery: "queued", queuedMessage: { id: "queued_notice" } };
    }
    if (delay.acceptedFirst) record();
    if (delay.sendMs) await new Promise((resolve) => setTimeout(resolve, delay.sendMs));
    if (!delay.acceptedFirst) record();
    return { delivery: "started" };
  });
  const card = f.card("Capped card");
  f.link(card, "thr_lead", { spawned: options.spawned ?? true, liveStatus: options.leadStatus ?? "idle" });
  f.bb.storage.database().prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE thread_id='thr_lead'").run();
  const call = (method: string, input: unknown) => f.harness.callRpc(method, input) as Promise<any>;
  await call("updateAttentionManager", { projectId: f.project.id, manager: "thr_manager" });
  const write = (baseVersion: number, body: string) =>
    call("saveTaskPlan", { taskId: card.id, op: "replace", baseVersion, author, summary: "Plan", body, ...(baseVersion > 0 ? { editKind: "defect" } : {}) });
  await write(0, "One");
  await write(1, "Two");
  await call("setTaskPlanState", { taskId: card.id, state: "approved", author: person });
  await write(2, "Three");
  expect(await write(3, "Held")).toMatchObject({ error: { code: "plan_iteration_limit" } });
  const [question] = ((await call("listQuestions", { taskId: card.id })) as { questions: TaskQuestion[] }).questions;
  const cancel = () => call("answerQuestion", { questionId: question!.id, revision: question!.revision, selectedOptionIds: [question!.options[3]!.id] });
  const notices = () => f.world.sent.filter((entry) => entry.text.includes("work-board-plan-iteration:"));
  const to = (threadId: string) => notices().filter((entry) => entry.threadId === threadId);
  const requests = (threadId: string) => events.filter((event) => event.threadId === threadId && event.type === "client/turn/requested");
  /** Another request the thread accepted, as an unrelated turn would. */
  const unrelated = (threadId: string) => {
    push(threadId, "client/turn/requested", { requestId: "req_other", input: [{ type: "text", text: "Something else" }] });
    push(threadId, "turn/input/accepted", { clientRequestId: "req_other" });
  };
  const lead = (closureId: string) => f.row(closureId, "thr_lead");
  return { ...f, hold, newCard: f.card, card, call, cancel, notices, to, requests, unrelated, lead, delay };
}

describe("a canceled card's lead is told before its session is archived", () => {
  it("tells the lead and the manager, keeps the row through the notice's own turn, and archives after it", async () => {
    const f = await setup();
    await f.cancel();
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    expect(f.to("thr_lead")).toHaveLength(1);
    expect(f.to("thr_lead")[0]!.text).toMatch(/canceled\. Stop work on it\./);
    await drainIterationNotices(f.bb);
    expect(f.to("thr_manager")).toHaveLength(1);
    expect(f.to("thr_manager")[0]!.text).toMatch(/Cancel the related work and clean up/);
    expect(f.world.archived).toEqual([]);
    expect(f.lead(closureId)).toMatchObject({ action: "on_idle", seenActive: false });
    // The turn the notice starts must not discard the row, and its idle archives the session.
    await f.emit("thread.active", "thr_lead");
    expect(f.lead(closureId)).toMatchObject({ action: "on_idle", seenActive: false });
    await f.emit("thread.idle", "thr_lead");
    expect(f.world.archived).toEqual(["thr_lead"]);
    expect(f.lead(closureId)?.action).toBe("archived");
    expect(f.to("thr_lead")).toHaveLength(1);
    expect(f.to("thr_manager")).toHaveLength(1);
  });

  it("keeps the lead when an unrelated turn ran, or its history cannot show that the turn was the notice's alone", async () => {
    const f = await setup();
    await f.cancel();
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    await f.emit("thread.active", "thr_lead");
    f.unrelated("thr_lead");
    await f.emit("thread.idle", "thr_lead");
    expect(f.world.archived).toEqual([]);
    expect(f.lead(closureId)).toMatchObject({ action: "kept", reason: "new turn after close" });

    const g = await setup();
    await g.cancel();
    const second = g.store.tasks.closures.currentId(g.card.id)!;
    // A second turn before the first one's idle is not the notice's alone.
    await g.emit("thread.active", "thr_lead");
    await g.emit("thread.active", "thr_lead");
    await g.emit("thread.idle", "thr_lead");
    expect(g.world.archived).toEqual([]);
    expect(g.lead(second)?.action).toBe("kept");
  });

  it("archives a lead whose notice is not accepted in time, and lets the notice go to whoever is reachable then", async () => {
    closeNoticeTimings.firstAttemptMs = 60;
    routing.fastReachMs = 20;
    const f = await setup();
    const hold = gate();
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_lead") await hold.promise;
      return f.thread(threadId);
    });
    setTimeout(() => hold.open(), 150);
    await f.cancel();
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    await vi_waitFor(() => f.lead(closureId)?.action === "archived");
    // Nothing was written to the lead before the deadline: its row went the ordinary way.
    expect(f.to("thr_lead")).toEqual([]);
    f.world.threads.set("thr_lead", { archivedAt: Date.now() });
    f.bb.storage.database().prepare("UPDATE plan_iteration_deliveries SET next_at=NULL").run();
    await drainIterationNotices(f.bb);
    await drainIterationNotices(f.bb);
    // Routed again with the roles as they are now: the manager had its own instruction at once and now also takes the lead's, which is gone.
    expect(f.to("thr_lead")).toEqual([]);
    expect(f.to("thr_manager")).toHaveLength(2);
    expect(f.to("thr_manager")[0]!.text).toMatch(/Cancel the related work/);
    expect(f.to("thr_manager")[1]!.text).toMatch(/Stop work on it\./);
  });

  it("does not hold up the manager's notice or other closure rows while the lead's first attempt is slow", async () => {
    closeNoticeTimings.firstAttemptMs = 600;
    routing.fastReachMs = 20;
    const f = await setup();
    f.link(f.card, "thr_executor", { spawned: true, liveStatus: "idle" });
    const hold = gate();
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_lead") await hold.promise;
      return f.thread(threadId);
    });
    const done = f.cancel();
    // The lead's read is still pending; the manager and the unrelated executor row are already decided.
    await vi_waitFor(() => f.to("thr_manager").length === 1 && f.world.archived.includes("thr_executor"));
    expect(f.to("thr_lead")).toEqual([]);
    hold.open();
    await done;
    await vi_waitFor(() => f.to("thr_lead").length === 1);
  });

  it("never repeats a write that started: a receipt that arrives after the deadline keeps the lead and settles through the receipt path", async () => {
    closeNoticeTimings.firstAttemptMs = 60;
    const f = await setup();
    f.delay.sendMs = 250;
    await f.cancel();
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    expect(f.lead(closureId)).toMatchObject({ action: "kept", reason: "archive outcome unknown" });
    await vi_waitFor(() => f.to("thr_lead").length === 1);
    await drainIterationNotices(f.bb);
    await f.emit("thread.active", "thr_lead");
    await f.emit("thread.idle", "thr_lead");
    expect(f.to("thr_lead")).toHaveLength(1);
    expect(f.world.archived).toEqual([]);
    const row = f.bb.storage.database().prepare<[], { state: string; attempts: number }>("SELECT state,attempts FROM plan_iteration_deliveries WHERE destination='thr_lead'").get()!;
    expect(row.attempts).toBe(1);
    expect(["sent", "unknown"]).toContain(row.state);
  });

  it("lets nothing write to the lead while the history baseline is paused, ordinary drain included", async () => {
    closeNoticeTimings.firstAttemptMs = 300;
    routing.fastReachMs = 20;
    const f = await setup();
    const baseline = gate();
    f.hold.baseline = baseline.promise;
    const done = f.cancel();
    await new Promise((resolve) => setTimeout(resolve, 150));
    // The ordinary drain has planned and could send; the reserved attempt has not started: no message may exist yet.
    expect(f.to("thr_lead")).toEqual([]);
    expect(f.to("thr_manager")).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(f.to("thr_lead")).toEqual([]);
    baseline.open();
    await done;
  });

  it("lets only the reserved attempt write before the shared deadline while the baseline and both recipient reads are paused", async () => {
    closeNoticeTimings.firstAttemptMs = 300;
    routing.fastReachMs = 20;
    const f = await setup();
    const baseline = gate(), reads = gate();
    f.hold.baseline = baseline.promise;
    f.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_lead") await reads.promise;
      return f.thread(threadId);
    });
    const done = f.cancel();
    await new Promise((resolve) => setTimeout(resolve, 150));
    // The ordinary drain has run and its read of the lead is pending; neither it nor the reserved attempt may have written.
    expect(f.to("thr_lead")).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(f.to("thr_lead")).toEqual([]);
    baseline.open();
    reads.open();
    await done;
    await drainIterationNotices(f.bb);
    const markers = f.to("thr_lead").map((entry) => entry.text.match(/work-board-plan-iteration:([^ ]+) -->/)![1]);
    expect(new Set(markers).size).toBe(markers.length);
    expect(markers.length).toBeLessThanOrEqual(1);
  });

  it("keeps the lead after an unrelated turn that ran while the attempt was blocked before writing", async () => {
    closeNoticeTimings.firstAttemptMs = 250;
    routing.fastReachMs = 20;
    const f = await setup();
    const baseline = gate();
    f.hold.baseline = baseline.promise;
    const done = f.cancel();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    // An unrelated turn starts and ends while the closure row is held back.
    await f.emit("thread.active", "thr_lead");
    await f.emit("thread.idle", "thr_lead");
    expect(f.lead(closureId)?.action).toBe("candidate");
    await done;
    baseline.open();
    // The attempt ran out of time without writing: the thread is idle and eligible again, but a new turn after the close keeps it.
    expect(f.to("thr_lead")).toEqual([]);
    expect(f.lead(closureId)).toMatchObject({ action: "kept", reason: "new turn after close" });
    expect(f.world.archived).toEqual([]);
  });

  /** Holds the delivery check of the lead's session: after the outbox claimed the row and before anything is written. */
  const holdPreflight = (f: Awaited<ReturnType<typeof setup>>) => {
    const preflight = gate();
    let checked = false;
    f.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => {
      // The first read is the delivery check; the archive check reads the environment later.
      if (environmentId === "env_thr_lead" && !checked) { checked = true; await preflight.promise; }
      return { status: "running" };
    });
    return preflight;
  };

  it("takes the normal no-write path when the delivery check is still pending at the deadline", async () => {
    closeNoticeTimings.firstAttemptMs = 150;
    routing.fastReachMs = 20;
    const f = await setup();
    const preflight = holdPreflight(f);
    const done = f.cancel();
    await vi_waitFor(() => f.world.archived.includes("thr_lead"));
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    // Nothing was written, so the eligible idle lead is archived like any other closure row.
    expect(f.lead(closureId)?.action).toBe("archived");
    expect(f.to("thr_lead")).toEqual([]);
    preflight.open();
    await done;
    await drainIterationNotices(f.bb);
    await drainIterationNotices(f.bb);
    // The expired guard withheld the write; the retry finds the lead gone and routes to the manager.
    expect(f.to("thr_lead")).toEqual([]);
  });

  it("does not send a reserved Close after the card was reopened with the same lead attached, nor on the ordinary retry", async () => {
    closeNoticeTimings.firstAttemptMs = 3000;
    routing.fastReachMs = 20;
    const f = await setup();
    const preflight = holdPreflight(f);
    const done = f.cancel();
    await vi_waitFor(() => f.bb.storage.database().prepare("SELECT 1 FROM plan_iteration_deliveries WHERE destination='thr_lead' AND state='sending'").get() !== undefined);
    f.store.tasks.updateTask(f.card.id, { status: "in_progress" });
    preflight.open();
    await done;
    await drainIterationNotices(f.bb);
    await drainIterationNotices(f.bb);
    expect(f.to("thr_lead")).toEqual([]);
    expect(f.to("thr_manager").filter((entry) => /Stop work|Cancel the related work/.test(entry.text)).length).toBeLessThanOrEqual(1);
    expect(f.bb.storage.database().prepare("SELECT 1 FROM plan_iteration_deliveries WHERE destination='thr_lead' AND state IN ('pending','sending','sent')").get()).toBeUndefined();
  });

  it("does not let the reserved attempt write after the same thread was detached and attached again", async () => {
    closeNoticeTimings.firstAttemptMs = 3000;
    routing.fastReachMs = 20;
    const f = await setup();
    const preflight = holdPreflight(f);
    const done = f.cancel();
    await vi_waitFor(() => f.bb.storage.database().prepare("SELECT 1 FROM plan_iteration_deliveries WHERE destination='thr_lead' AND state='sending'").get() !== undefined);
    const db = f.bb.storage.database();
    const old = db.prepare<[], { id: string }>("SELECT id FROM task_threads WHERE thread_id='thr_lead'").get()!;
    f.store.tasks.retireTaskThread(old.id, "released");
    f.link(f.card, "thr_lead", { spawned: true, liveStatus: "idle" });
    db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE thread_id='thr_lead'").run();
    preflight.open();
    await done;
    // The reservation belonged to the first link: no write from it. The ordinary retry may tell the lead that is attached now, once.
    expect(f.to("thr_lead")).toEqual([]);
    await drainIterationNotices(f.bb);
    await drainIterationNotices(f.bb);
    const markers = f.to("thr_lead").map((entry) => entry.text.match(/work-board-plan-iteration:([^ ]+) -->/)![1]);
    expect(new Set(markers).size).toBe(markers.length);
    expect(markers.length).toBeLessThanOrEqual(1);
  });

  it("keeps the turn's active and idle that arrive before the send result, and then archives after the notice", async () => {
    const f = await setup();
    f.delay.acceptedFirst = true;
    f.delay.sendMs = 150;
    const done = f.cancel();
    await vi_waitFor(() => f.to("thr_lead").length === 1);
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    // The turn started and ended while the result of the send was still on its way.
    await f.emit("thread.active", "thr_lead");
    await f.emit("thread.idle", "thr_lead");
    expect(f.world.archived).toEqual([]);
    await done;
    await vi_waitFor(() => f.world.archived.includes("thr_lead"));
    expect(f.lead(closureId)?.action).toBe("archived");
    expect(f.to("thr_lead")).toHaveLength(1);
  });

  it("keeps a lead that was in the middle of a turn when the card closed, also when the queued notice starts a later turn", async () => {
    const f = await setup({ leadStatus: "working" });
    f.delay.queued = true;
    f.world.threads.set("thr_lead", { status: "active", runtime: { displayStatus: "active" } } as never);
    await f.cancel();
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    // Not idle, so nothing is parked: the row waits for the turn's idle as usual, and the notice is queued behind that turn.
    expect(f.lead(closureId)?.action).toBe("on_idle");
    await drainIterationNotices(f.bb);
    expect(f.to("thr_lead")).toHaveLength(1);
    f.world.threads.delete("thr_lead");
    await f.emit("thread.idle", "thr_lead");
    // The queued notice is still waiting: the session is kept, not archived under it.
    expect(f.world.archived).toEqual([]);
    expect(f.lead(closureId)).toMatchObject({ action: "kept", reason: "has queued input" });
    // The queued notice then starts a later turn: it stays kept and is never archived by that turn's idle.
    f.world.queue.set("thr_lead", 0);
    await f.emit("thread.active", "thr_lead");
    await f.emit("thread.idle", "thr_lead");
    expect(f.world.archived).toEqual([]);
    expect(f.lead(closureId)?.action).toBe("kept");
    expect(f.to("thr_lead")).toHaveLength(1);
  });

  it("keeps a pinned lead after the notice, and leaves a lead shared with other open work to its existing path", async () => {
    const f = await setup();
    f.world.threads.set("thr_lead", { pinnedAt: Date.now() });
    await f.cancel();
    const closureId = f.store.tasks.closures.currentId(f.card.id)!;
    expect(f.to("thr_lead")).toHaveLength(1);
    await f.emit("thread.active", "thr_lead");
    await f.emit("thread.idle", "thr_lead");
    expect(f.world.archived).toEqual([]);
    expect(f.lead(closureId)).toMatchObject({ action: "kept", reason: "pinned" });

    const g = await setup();
    const other = g.newCard("Other open card");
    g.link(other, "thr_lead", { spawned: false, liveStatus: "idle" });
    await g.cancel();
    const shared = g.store.tasks.closures.currentId(g.card.id)!;
    // Not eligible to archive, so nothing is held back for it; it still hears the decision through the ordinary delivery.
    expect(g.lead(shared)).toMatchObject({ action: "kept" });
    await drainIterationNotices(g.bb);
    expect(g.to("thr_lead")).toHaveLength(1);
    expect(g.world.archived).toEqual([]);
  });
});

/** Polls a condition the way the fake timers of this file cannot: real time, short. */
async function vi_waitFor(condition: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
