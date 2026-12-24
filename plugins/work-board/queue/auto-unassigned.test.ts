import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { registerDispatchGate } from "../attention/dispatch-gate";
import { createPlanStore } from "../plans/store";
import { createStructuredStore } from "../structured/store";
import { fixtures } from "../schedule/fixture";
import { recoverScheduledStarts } from "../schedule/service";
import { getStartByLaunchId, startsForCards } from "../schedule/store";
import { BB_PROJECT, GATE, LEAD_A, LEAD_B, MANAGER, autoFixture, cli, resetAuto, restoreAuto } from "./auto-fixture";
import { AUTO_UNASSIGNED_RETRY_MS } from "./auto-eligibility";
import { invalidateHostCapacity, resetCapacityCache } from "./capacity";
import { inspectQueuedDigest, observeProject, resetReminderMemory, sweepIdleReminders } from "./idle-reminder";
import { dispatchProject } from "./auto-dispatch";
import { drainStartReminders, inspectQueuedStartReminder, startQueueWaiting, sweepStartQueues } from "./start-queue";
import { currentStay, START_QUEUE } from "./store";

type F = ReturnType<typeof autoFixture>;

function setupUnassigned(f: F) {
  f.world.capability = "present";
  f.limit(null);
  const hostsList = [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }];
  f.harness.sdk.stub("hosts.list", async () => hostsList);
  return { hostsList };
}

/** Wires `start.v2` to perform authentic `activeCards.reserve.v1` + `activeCards.settle.v1` callbacks before returning. */
function wireStartV2(f: F, handler?: (input: any, helpers: { reserve: (role?: string) => Promise<any>; settle: (res: any, outcome: "no_start" | "unknown" | "child_confirmed" | "child_stopped", threadId?: string) => Promise<any> }) => Promise<any>) {
  let seq = 0;
  f.world.startV2 = async (input) => {
    const task = f.db.prepare<[string], { id: string }>(
      "SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id WHERE p.prefix || '-' || t.number = ?",
    ).get(input.args[input.args.indexOf("--card") + 1]!)!;
    const attemptId = `att_${input.workBoardLaunchId}`;
    const reserve = (role = "lead") => f.gateCall("activeCards.reserve.v1", {
      attemptId, taskId: task.id, bbProjectId: input.projectId, parentThreadId: input.parentThreadId, role, workBoardLaunchId: input.workBoardLaunchId,
    });
    const settle = (res: any, outcome: "no_start" | "unknown" | "child_confirmed" | "child_stopped", threadId?: string) =>
      f.gateCall("activeCards.settle.v1", { attemptId: res.attemptId, reservationId: res.reservationId, outcome, ...(threadId ? { threadId } : {}) });
    if (handler) return handler(input, { reserve, settle });
    const res = await reserve("lead");
    if (res.status !== "reserved") {
      return { outcome: "refused", reasonCode: res.reasonCode ?? "scope_mismatch", retryable: Boolean(res.retryable), message: res.message ?? "held" };
    }
    const threadId = `thr_auto_${++seq}`;
    f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "idle" });
    const settled = await settle(res, "child_confirmed", threadId);
    if (settled.status !== "attached") {
      return { outcome: "success", result: { dryRun: false, threadId } };
    }
    return { outcome: "success", result: { dryRun: false, threadId } };
  };
}

beforeEach(() => { resetAuto(); resetReminderMemory(); });
afterEach(async () => {
  vi.useRealTimers();
  restoreAuto();
  await Promise.all(fixtures.splice(0).map((f) => f.dispose()));
});

describe("candidate eligibility, order and limit Off", () => {
  it("passes an unproven higher lead only for an independently verified unassigned head when the limit is off", async () => {
    const f = autoFixture(); setupUnassigned(f); wireStartV2(f);
    f.active("BusyCheck", LEAD_B);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("activity unavailable"); });
    const lead = f.card("First", "todo"), head = f.card("Second", "todo");
    await f.addLead(lead, LEAD_A); await f.addLeadless(head); f.auto(true);
    await f.dispatch();
    expect(f.sentTo(LEAD_A)).toBe(0);
    expect(f.launches()).toHaveLength(1);
    expect(f.launches()[0]!.args).toContain(head.key);
  });

  it("skips work-phase, assigned, closed, archived, blocked, paused, owner/Oracle question cards, letting the next unassigned card become head", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    wireStartV2(f);
    const work = f.card("Work", "in_progress");
    const assigned = f.card("Assigned", "todo");
    f.store.tasks.upsertTaskThread({ taskId: assigned.id, threadId: LEAD_A, presetName: "Lead", title: "Lead", liveStatus: "idle", linkOrigin: "parent" });
    f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0, live_status='failed' WHERE task_id=?").run(assigned.id);
    const blocker = f.card("Blocker", "todo");
    const blocked = f.card("Blocked", "todo");
    f.db.prepare("INSERT INTO task_dependencies(task_id, blocking_task_id) VALUES (?,?)").run(blocked.id, blocker.id);
    const paused = f.card("Paused", "todo");
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,applied) VALUES ('p1',?,'manual','manual','owner','hold',?,1)").run(paused.id, new Date().toISOString());
    const ownerAsked = f.card("OwnerQ", "todo");
    await createStructuredStore(f.bb, f.store).handlers.createQuestion({ taskId: ownerAsked.id, kind: "decision", askedByThread: null, prompt: "Owner?", mode: "single", options: ["A", "B"] });
    const oracleAsked = f.card("OracleQ", "todo");
    const { question: oq } = await createStructuredStore(f.bb, f.store).handlers.createQuestion({ taskId: oracleAsked.id, kind: "decision", askedByThread: null, prompt: "Oracle?", mode: "single", options: ["A", "B"] });
    f.db.prepare("INSERT INTO oracle_routes(question_id,task_id,tracker_id,bb_project_id,thread_id,generation,revision,state,updated_at) VALUES (?,?,?,?,?,1,1,'assigned',?)").run(oq.id, oracleAsked.id, f.tracker.id, BB_PROJECT, "thr_oracle", new Date().toISOString());
    const ready = f.card("Ready", "todo");

    for (const c of [work, assigned, blocked, paused, ownerAsked, oracleAsked, ready]) await f.addLeadless(c);
    f.auto(true);
    const waiting = await startQueueWaiting(f.bb, f.tracker.id, f.store);
    expect(waiting.get(ready.id)?.reason).toBe("auto_start");
    expect(waiting.get(blocked.id)?.reason).toBe("blocked");
    for (const [card, detail] of [
      [work, "the card is already in work; move it to a not-started or planning status, or start it by hand"],
      [assigned, "the card already has a lead; detach that lead, or start it by hand"],
      [paused, "the card is paused"],
      [ownerAsked, "the card waits for a decision"],
    ] as const) expect(waiting.get(card.id)).toEqual({ reason: "auto_skipped", detail: `not started automatically: ${detail}` });

    await f.dispatch();
    expect(f.launches()).toHaveLength(1);
    expect(f.launches()[0]!.args).toEqual(["--card", ready.key, "--role", "lead"]);
    expect(f.queued().map((r) => r.task_id)).not.toContain(ready.id);
  });

  it("retains head place when blocked on wait/refusal/reconcile so later unassigned rows cannot pass, while lower existing-lead rows proceed and rescans honor rank", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    wireStartV2(f);
    const [head, tail, leadCard] = [f.card("Head", "todo"), f.card("Tail", "todo"), f.card("Lead", "todo")];
    await f.addLeadless(head);
    await f.addLeadless(tail);
    await f.addLead(leadCard, LEAD_A);
    f.auto(true);

    // Hold head on a missing manager; tail stays behind_head, lower-ranked leadCard proceeds.
    f.db.prepare("DELETE FROM attention_manager WHERE tracker_id=?").run(f.tracker.id);
    const w = await startQueueWaiting(f.bb, f.tracker.id, f.store);
    expect(w.get(head.id)?.reason).toBe("auto_manager_wait");
    expect(w.get(tail.id)?.reason).toBe("behind_head");
    await f.dispatch();
    expect(f.launches()).toHaveLength(0);
    expect(f.sentTo(LEAD_A)).toBe(1);

    // Rescan when a higher unassigned head becomes eligible while preparing a lower-ranked card.
    const [head2, leadCard2] = [f.card("Head2", "todo"), f.card("Lead2", "todo")];
    await f.call("queueRemove", { taskId: head.id, actor: "owner" });
    await f.call("queueRemove", { taskId: tail.id, actor: "owner" });
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(f.tracker.id, MANAGER, new Date().toISOString());
    await f.addLeadless(head2);
    await f.addLead(leadCard2, LEAD_B);
    f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,applied) VALUES ('p_rescan',?,'manual','manual','owner','pause',?,1)").run(head2.id, new Date().toISOString());
    f.limit(2);
    const held = f.holdNextRead(LEAD_B);
    const running = f.dispatch();
    await vi.waitFor(() => expect(held.reached()).toBe(true));
    f.db.prepare("DELETE FROM task_pauses WHERE id='p_rescan'").run();
    held.release();
    await running;
    // Head2 unpaused before Lead2 claimed the 1 slot -> rescanned and launched Head2 first!
    expect(f.launches()).toHaveLength(1);
    expect(f.launches()[0]!.args).toContain(head2.key);
    expect(f.sentTo(LEAD_B)).toBe(0);
  });

  it("launches an independently verified unassigned head with limit Off even when readWorkFacts fails", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    wireStartV2(f);
    f.limit(null);
    f.active("BusyCheck", LEAD_B);
    f.harness.sdk.stub("threads.list", async () => { throw new Error("activity unavailable"); });
    const [head, leadCard] = [f.card("Head", "todo"), f.card("Lead", "todo")];
    await f.addLeadless(head);
    await f.addLead(leadCard, LEAD_A);
    f.auto(true);
    await f.dispatch();
    expect(f.launches()).toHaveLength(1);
    expect(f.launches()[0]!.args).toContain(head.key);
    // Lower existing-lead card stops because host activity was unverified.
    expect(f.sentTo(LEAD_A)).toBe(0);
  });
});

describe("placement, builder args, manager verification and per-host serialization", () => {
  it("releases a provisional project slot when a waiting head becomes paused", async () => {
    const f = autoFixture(); setupUnassigned(f);
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red", linkedBbProjectId: BB_PROJECT });
    f.db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(other.id, MANAGER, new Date().toISOString());
    f.db.prepare("INSERT INTO project_active_card_limits(project_id,card_limit,revision,updated_at) VALUES (?,1,1,?)").run(other.id, new Date().toISOString());
    await f.call("config.set", { projectId: other.id, key: "queueDispatchMode", value: "auto" });
    const first = f.card("First", "todo"); await f.addLeadless(first); f.auto(true);
    const head = f.store.tasks.createTask({ projectId: other.id, title: "Head", status: "todo" });
    const lead = f.store.tasks.createTask({ projectId: other.id, title: "Lead", status: "todo" });
    await f.call("queueAdd", { taskId: head.id, start: true, actor: MANAGER });
    await f.call("queueAdd", { taskId: lead.id, threadId: LEAD_B, actor: MANAGER });
    let release!: () => void, entered = false;
    const deferred = new Promise<void>((resolve) => { release = resolve; });
    wireStartV2(f, async (input, { reserve, settle }) => {
      entered = true; await deferred;
      const receipt = await reserve();
      const threadId = "thr_lock_first";
      f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "idle" });
      await settle(receipt, "child_confirmed", threadId);
      return { outcome: "success", result: { dryRun: false, threadId } };
    });
    const firstPass = dispatchProject(f.bb, f.store, f.tracker.id);
    await vi.waitFor(() => expect(entered).toBe(true));
    const heldLead = f.holdNextRead(LEAD_B);
    const secondPass = dispatchProject(f.bb, f.store, other.id);
    try {
      await vi.waitFor(() => expect(heldLead.reached()).toBe(true));
      f.db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,applied) VALUES ('pause_waiting_head',?,'manual','manual','owner','pause',?,1)").run(head.id, new Date().toISOString());
      heldLead.release();
      await vi.waitFor(() => expect(f.sentTo(LEAD_B)).toBe(1));
      expect(f.launches()).toHaveLength(1);
    } finally { heldLead.release(); release(); await Promise.all([firstPass, secondPass]); }
  });

  it("sends an existing lead while another project's launch holds the host lock and rechecks a new higher head", async () => {
    const f = autoFixture(); setupUnassigned(f);
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red", linkedBbProjectId: BB_PROJECT });
    f.db.prepare("INSERT INTO attention_manager(tracker_id,manager,changed_at,previous) VALUES (?,?,?,NULL)").run(other.id, MANAGER, new Date().toISOString());
    await f.call("config.set", { projectId: other.id, key: "queueDispatchMode", value: "auto" });
    const first = f.card("First", "todo"); await f.addLeadless(first); f.auto(true);
    const otherHead = f.store.tasks.createTask({ projectId: other.id, title: "Other head", status: "todo" });
    const lead = f.store.tasks.createTask({ projectId: other.id, title: "Other lead", status: "todo" });
    await f.call("queueAdd", { taskId: otherHead.id, start: true, actor: MANAGER });
    await f.call("queueAdd", { taskId: lead.id, threadId: LEAD_B, actor: MANAGER });
    let release!: () => void, entered = false, number = 0;
    const deferred = new Promise<void>((resolve) => { release = resolve; });
    wireStartV2(f, async (input, { reserve, settle }) => {
      const current = ++number; entered = true;
      if (current === 1) await deferred;
      const receipt = await reserve();
      const threadId = `thr_host_lock_${current}`;
      f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "idle" });
      await settle(receipt, "child_confirmed", threadId);
      return { outcome: "success", result: { dryRun: false, threadId } };
    });
    const firstPass = dispatchProject(f.bb, f.store, f.tracker.id);
    await vi.waitFor(() => expect(entered).toBe(true));
    const secondPass = dispatchProject(f.bb, f.store, other.id);
    try {
      await vi.waitFor(() => expect(f.sentTo(LEAD_B)).toBe(1));
      expect(f.launches()).toHaveLength(1);
      const higher = f.store.tasks.createTask({ projectId: other.id, title: "Higher", status: "todo" });
      await f.call("queueAdd", { taskId: higher.id, start: true, actor: MANAGER, position: 1 });
      release(); await Promise.all([firstPass, secondPass]);
      expect(f.launches()[1]!.args).toContain(higher.key);
    } finally { release(); await Promise.all([firstPass, secondPass]); }
  });

  it.each([null, 2])("keeps lower existing leads moving during a deferred launch with limit %s while fencing another unassigned card", async (limit) => {
    const f = autoFixture(); setupUnassigned(f); f.limit(limit);
    const head = f.card("First", "todo"), lead = f.card("Lead", "todo"), tail = f.card("Tail", "todo");
    await f.addLeadless(head); await f.addLead(lead, LEAD_A); await f.addLeadless(tail); f.auto(true);
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => { release = resolve; });
    wireStartV2(f, async (input, { reserve, settle }) => {
      const receipt = await reserve();
      await deferred;
      const threadId = "thr_pending_child";
      f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "idle" });
      await settle(receipt, "child_confirmed", threadId);
      return { outcome: "success", result: { dryRun: false, threadId } };
    });
    const dispatch = f.dispatch();
    try {
      await vi.waitFor(() => expect(f.sentTo(LEAD_A)).toBe(1));
      expect(f.launches()).toHaveLength(1);
      expect(f.launches()[0]!.args).toContain(head.key);
      expect(f.queued().some((row) => row.task_id === tail.id)).toBe(true);
    } finally { release(); await dispatch; }
  });

  it("sends a free lead's card queued during a launch before the launch ends, even when it arrives in the middle of a pass", async () => {
    const f = autoFixture(); setupUnassigned(f);
    const head = f.card("First", "todo"), busy = f.card("Busy lead", "todo"), late = f.card("Late", "todo");
    f.active("Current", LEAD_B);
    await f.addLeadless(head); await f.addLead(busy, LEAD_B); f.auto(true);
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => { release = resolve; });
    wireStartV2(f, async (input, { reserve, settle }) => {
      const receipt = await reserve();
      await deferred;
      f.hosts.set("thr_pending_child", { project: input.projectId, parent: input.parentThreadId, status: "idle" });
      await settle(receipt, "child_confirmed", "thr_pending_child");
      return { outcome: "success", result: { dryRun: false, threadId: "thr_pending_child" } };
    });
    const read = f.holdNextRead(LEAD_B);
    const dispatch = f.dispatch();
    try {
      await vi.waitFor(() => expect(read.reached()).toBe(true));
      await f.addLead(late, LEAD_A);
      void f.dispatch();
      read.release();
      await vi.waitFor(() => expect(f.sentTo(LEAD_A)).toBe(1));
    } finally { read.release(); release(); await dispatch; }
  });

  it("holds a lower lead when an in-flight automatic launch has taken the only project slot", async () => {
    const f = autoFixture(); setupUnassigned(f); f.limit(1);
    const head = f.card("Head", "todo"), lead = f.card("Lead", "todo");
    await f.addLeadless(head); await f.addLead(lead, LEAD_A); f.auto(true);
    const heldLead = f.holdNextRead(LEAD_A);
    let release!: () => void, entered = false;
    const deferred = new Promise<void>((resolve) => { release = resolve; });
    wireStartV2(f, async (_input, { reserve }) => {
      await reserve(); entered = true; await deferred;
      return { outcome: "refused", reasonCode: "test", retryable: false, message: "test" };
    });
    const dispatch = f.dispatch();
    try {
      await vi.waitFor(() => expect(entered && heldLead.reached()).toBe(true));
      heldLead.release();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.sentTo(LEAD_A)).toBe(0);
      expect(f.launches()).toHaveLength(1);
    } finally { heldLead.release(); release(); await dispatch; }
  });

  it("includes starting and hidden sessions in automatic host capacity", async () => {
    const f = autoFixture(); setupUnassigned(f);
    const { bbCli } = await import("./capacity");
    const original = bbCli.run;
    const counts: string[][] = [];
    let archivedPending = false;
    bbCli.run = async (args) => {
      if (args[0] === "thread") {
        counts.push([...args]);
        const total = archivedPending
          ? args[3] === "pending" && args.includes("--include-archived") ? 8 : args[3] === "active" ? 1 : 0
          : args[3] === "pending" || args[3] === "starting" ? 1 : 0;
        return JSON.stringify({ total, groups: [] });
      }
      return original(args);
    };
    cli.limit = 2;
    const card = f.card("Capacity", "todo"); await f.addLeadless(card); f.auto(true);
    await f.dispatch();
    expect(f.launches()).toHaveLength(0);
    expect(counts.some((call) => call[3] === "starting" && call.includes("--include-hidden") && call.includes("--include-archived"))).toBe(true);
    expect(counts.some((call) => call[3] === "pending" && call.includes("--include-hidden") && !call.includes("--include-archived"))).toBe(true);
    archivedPending = true;
    wireStartV2(f);
    await f.dispatch();
    expect(f.launches()).toHaveLength(1);
  });

  it("counts a pending session without an environment in both the launch and the waiting line, and not one of another machine", async () => {
    const f = autoFixture(); setupUnassigned(f); wireStartV2(f);
    const { bbCli, hostCapacity } = await import("./capacity");
    let pendingElsewhere = false, running = 7;
    let holdStatus: "" | "reminder" | "line" = "";
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached = false;
    const original = bbCli.run;
    bbCli.run = async (args) => {
      if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Example Mac", effectiveLimit: 8 }, { id: "host_b", name: "Other Mac", effectiveLimit: 8 }] });
      if (args[0] !== "thread") return original(args);
      // The reminder's count is the only one without hidden sessions.
      const reminder = !args.includes("--include-hidden");
      const total = args[3] === "active" ? running : args[3] === "pending" ? 1 : 0;
      const answer = JSON.stringify({ total, groups: args[3] === "pending" && pendingElsewhere ? [{ key: "host_b", count: 1 }] : [] });
      if ((holdStatus === "reminder" && reminder) || (holdStatus === "line" && args[3] === "active")) { holdStatus = ""; reached = true; await held; }
      return answer;
    };
    const card = f.card("Full", "todo"); await f.addLeadless(card); f.auto(true);
    const line = async () => (await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason;

    holdStatus = "reminder";
    const reminder = hostCapacity(f.bb, f.tracker.id);
    await vi.waitFor(() => expect(reached).toBe(true));
    expect(await line()).toBe("capacity_full");
    await f.dispatch();
    expect(f.launches()).toHaveLength(0);
    release();
    await reminder;

    pendingElsewhere = true;
    await f.dispatch();
    expect(f.launches()).toHaveLength(1);
  });

  it("keeps the dispatcher's fresh count over an older waiting-line read that ends later", async () => {
    const f = autoFixture(); setupUnassigned(f); wireStartV2(f);
    const { bbCli, readFreshHostCapacity, resetCapacityCache: reset } = await import("./capacity");
    let running = 1, hold = true, reached = false;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const original = bbCli.run;
    bbCli.run = async (args) => {
      if (args[0] !== "thread" || args[3] !== "active") return original(args);
      const answer = JSON.stringify({ total: running });
      if (hold) { hold = false; reached = true; await held; }
      return answer;
    };
    reset();
    const card = f.card("Late", "todo"); await f.addLeadless(card); f.auto(true);
    const line = async () => (await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason;
    const older = line();
    await vi.waitFor(() => expect(reached).toBe(true));
    running = 8;
    await readFreshHostCapacity({ bbProjectId: BB_PROJECT, hostId: "host_a" });
    release();
    await older;
    expect(await line()).toBe("capacity_full");
  });

  it("transforms builder args, validates malformed selectors, resolves remote machine by ID/name and refreshes host capacity after start", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    wireStartV2(f);
    f.harness.sdk.stub("hosts.list", async () => [
      { id: "host_a", name: "Primary Mac", status: "connected", lifecycle: { phase: "active" } },
      { id: "host_m1", name: "M1 Build", status: "connected", lifecycle: { phase: "active" } },
      { id: "host_dup1", name: "DupName", status: "connected", lifecycle: { phase: "active" } },
      { id: "host_dup2", name: "DupName", status: "connected", lifecycle: { phase: "active" } },
      { id: "host_down", name: "Down Mac", status: "disconnected", lifecycle: { phase: "active" } },
    ]);
    const origRun = (await import("./capacity")).bbCli.run;
    (await import("./capacity")).bbCli.run = async (args) => {
      if (args[0] === "project") return JSON.stringify({ sources: [{ isDefault: true, hostId: "host_a" }] });
      if (args[0] === "concurrency-limit") return JSON.stringify({ hosts: [{ id: "host_a", name: "Primary Mac", effectiveLimit: 4 }, { id: "host_m1", name: "M1 Build", effectiveLimit: 4 }] });
      if (args[0] === "thread") return JSON.stringify({ total: args[3] === "active" ? 1 : 0, groups: [] });
      return origRun(args);
    };

    const card = f.card("ArgsCard", "todo");
    await f.addLeadless(card);
    f.auto(true);

    // Malformed selector syntax holds locally as auto_gate_wait and never calls start.v2 or legacy start.
    await f.call("config.set", { projectId: f.tracker.id, key: "scheduledStartArgs", value: "--card {key} --role" });
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_gate_wait");
    await f.dispatch();
    expect(f.world.starts).toHaveLength(0);

    // Ambiguous machine name -> auto_gate_wait; disconnected machine -> capacity_unknown.
    await f.call("config.set", { projectId: f.tracker.id, key: "scheduledStartArgs", value: "--card {key} --role=impl --tier fast -- --extra {key}" });
    let gateMachine = "DupName";
    f.harness.sdk.stub("plugins.callRpc", async (args: { pluginId: string; method: string; input: any; outputSchema: { parse: (v: unknown) => unknown } }) => {
      if (args.method === "config.get") return args.outputSchema.parse({ enabled: true, method: "script", machine: gateMachine });
      if (args.method === "activeCards.capabilities.v1") return args.outputSchema.parse({ protocol: 1, cardStarts: "required" });
      f.world.starts.push(args.input);
      return args.outputSchema.parse(await f.world.startV2!(args.input));
    });
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_gate_wait");
    gateMachine = "host_down";
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("capacity_unknown");

    // Unique remote machine name resolves to host_m1 and passes machine="host_m1" to start.v2 with transformed args.
    gateMachine = "M1 Build";
    await f.dispatch();
    expect(f.launches()).toHaveLength(1);
    const sent = f.launches()[0] as any;
    expect(sent).toMatchObject({
      projectId: BB_PROJECT,
      parentThreadId: MANAGER,
      machine: "host_m1",
      args: ["--card", card.key, "--role", "lead", "--tier", "fast", "--", "--extra", card.key],
    });
    expect(sent.workBoardLaunchId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refreshes host room after an accepted start and serializes concurrent projects sharing a host", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    cli.limit = 2;
    cli.total = 1;
    let runningCount = 1;
    const origRun = (await import("./capacity")).bbCli.run;
    (await import("./capacity")).bbCli.run = async (args) => {
      if (args[0] === "thread") return JSON.stringify({ total: args[3] === "active" ? runningCount : 0, groups: [] });
      return origRun(args);
    };
    const other = f.store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red", linkedBbProjectId: "proj_other" });
    f.db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(other.id, MANAGER, new Date().toISOString());
    await f.call("config.set", { projectId: other.id, key: "queueDispatchMode", value: "auto" });
    f.auto(true);

    const [a1, a2] = [f.card("A1", "todo"), f.card("A2", "todo")];
    const b1 = f.store.tasks.createTask({ projectId: other.id, title: "B1", status: "todo" });
    await f.addLeadless(a1);
    await f.addLeadless(a2);
    await f.call("queueAdd", { taskId: b1.id, start: true, actor: MANAGER });

    let activeStarts = 0, maxConcurrent = 0;
    wireStartV2(f, async (input, { reserve, settle }) => {
      activeStarts++;
      maxConcurrent = Math.max(maxConcurrent, activeStarts);
      await new Promise((r) => setTimeout(r, 15));
      const res = await reserve("lead");
      const threadId = `thr_serial_${runningCount}`;
      f.hosts.set(threadId, { project: input.projectId, parent: input.parentThreadId, status: "idle" });
      await settle(res, "child_confirmed", threadId);
      runningCount++;
      activeStarts--;
      return { outcome: "success", result: { dryRun: false, threadId } };
    });

    await Promise.all([dispatchProject(f.bb, f.store, f.tracker.id), dispatchProject(f.bb, f.store, other.id)]);
    // Only 1 slot free across both projects on host_a (2 - 1 = 1), serialized so maxConcurrent === 1 and only 1 start launched!
    expect(maxConcurrent).toBe(1);
    expect(f.launches()).toHaveLength(1);
    // Refreshed host room sees total=2 -> capacity_full!
    const remainingId = f.queued()[0]!.task_id;
    const remProj = remainingId === b1.id ? other.id : f.tracker.id;
    expect((await startQueueWaiting(f.bb, remProj, f.store)).get(remainingId)?.reason).toBe("capacity_full");
  });

  it("holds on archived, wrong-project, or unreadable manager without ancestor fallback", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    wireStartV2(f);
    const card = f.card("MgrCheck", "todo");
    await f.addLeadless(card);
    f.auto(true);

    f.hosts.set(MANAGER, { parent: "thr_ancestor", archived: true });
    f.hosts.set("thr_ancestor", { parent: null, status: "idle" });
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_manager_wait");
    await f.dispatch();
    expect(f.launches()).toHaveLength(0);

    f.hosts.set(MANAGER, { parent: null, project: "proj_different" });
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_manager_wait");
    await f.dispatch();
    expect(f.launches()).toHaveLength(0);
  });
});

describe("authenticated reservation, attachment guards, recovery and resolution", () => {
  it.each(["setting", "manager"] as const)("retries a transient %s change at reserve", async (change) => {
    const f = autoFixture(); setupUnassigned(f);
    const card = f.card("Race", "todo"); await f.addLeadless(card); f.auto(true);
    wireStartV2(f, async (_input, { reserve }) => {
      if (change === "setting") f.auto(false);
      else f.db.prepare("DELETE FROM attention_manager WHERE tracker_id=?").run(f.tracker.id);
      const res = await reserve();
      expect(res).toMatchObject({ status: "held", retryable: true });
      return { outcome: "refused", reasonCode: res.reasonCode, retryable: res.retryable, message: res.message };
    });
    await f.dispatch();
    const row = f.db.prepare<[string], { state: string; retry_after: string | null }>("SELECT state,retry_after FROM scheduled_starts WHERE task_id=?").get(card.id)!;
    expect(row.state).toBe("refused"); expect(row.retry_after).toBeTruthy();
  });

  it("reconciles an unbound exact child only with positive stopped host proof", async () => {
    const f = autoFixture(); setupUnassigned(f);
    const card = f.card("Delayed", "todo"); await f.addLeadless(card); f.auto(true);
    let launch = "";
    wireStartV2(f, async (input, { reserve, settle }) => {
      launch = input.workBoardLaunchId!;
      const receipt = await reserve();
      expect((await settle(receipt, "child_confirmed", "thr_delayed_stop")).status).toBe("held");
      return { outcome: "success", result: { dryRun: false, threadId: "thr_delayed_stop" } };
    });
    await f.dispatch();
    f.world.reconcile = async ({ attemptId, reservationId }) => f.gateCall("activeCards.settle.v1", { attemptId, reservationId, outcome: "child_stopped", threadId: "thr_delayed_stop" });
    await expect(f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_delayed_stop", actor: MANAGER })).rejects.toThrow();
    f.hosts.set("thr_delayed_stop", { project: BB_PROJECT, parent: MANAGER, archived: true });
    const result = await f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_delayed_stop", actor: MANAGER });
    expect(result.scheduledStart).toMatchObject({ state: "refused", reasonCode: "child_stopped", threadId: "thr_delayed_stop" });
    expect(getStartByLaunchId(f.db, launch)?.state).toBe("refused");
    expect(f.queued()).toHaveLength(1);
  });

  it.each([true, false])("retains a late no-start refusal (retryable=%s)", async (retryable) => {
    const f = autoFixture(); setupUnassigned(f);
    const card = f.card("Late", "todo"); await f.addLeadless(card); f.auto(true);
    let receipt: any; let launch = "";
    wireStartV2(f, async (input, { reserve }) => {
      launch = input.workBoardLaunchId!; receipt = await reserve();
      return { outcome: "refused", reasonCode: "example_refusal", retryable, message: "provider refused" };
    });
    await f.dispatch();
    expect(getStartByLaunchId(f.db, launch)?.state).toBe("unknown");
    await f.gateCall("activeCards.settle.v1", { attemptId: receipt.attemptId, reservationId: receipt.reservationId, outcome: "no_start" });
    const row = getStartByLaunchId(f.db, launch)!;
    expect(row).toMatchObject({ state: "refused", reasonCode: "example_refusal", error: "provider refused" });
    expect(row.retryAfter === null).toBe(!retryable);
    if (row.retryAfter) expect(Date.parse(row.retryAfter)).toBeGreaterThanOrEqual(Date.now() + 59_000);
  });

  it("uses authenticated reserve/settle even with limit Off while existing cap-Off callers still receive off", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    f.limit(null);
    const manualCard = f.card("Manual", "todo");
    const ordinary = await f.gateCall("activeCards.reserve.v1", {
      attemptId: "att_manual", taskId: manualCard.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "executor",
    });
    expect(ordinary.status).toBe("off");

    const autoCard = f.card("AutoOff", "todo");
    await f.addLeadless(autoCard);
    f.auto(true);
    let reservedStatus = "";
    wireStartV2(f, async (input, { reserve, settle }) => {
      const res = await reserve("lead");
      reservedStatus = res.status;
      const threadId = "thr_off_lead";
      f.hosts.set(threadId, { project: BB_PROJECT, parent: MANAGER, status: "idle" });
      await settle(res, "child_confirmed", threadId);
      return { outcome: "success", result: { dryRun: false, threadId } };
    });
    await f.dispatch();
    expect(reservedStatus).toBe("reserved");
    expect(f.queued()).toEqual([]);
  });

  it("blocks uncorrelated taskThreadsAttach lead, prevents premature queue removal, and records sticky auto_attach_blocked on structural refusal", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    const card = f.card("Structural", "todo");
    await f.addLeadless(card);
    f.auto(true);

    let captureLaunchId = "";
    wireStartV2(f, async (input, { reserve, settle }) => {
      captureLaunchId = input.workBoardLaunchId!;
      const res = await reserve("lead");
      const threadId = "thr_unsafe";
      f.hosts.set(threadId, { project: BB_PROJECT, parent: MANAGER, status: "idle" });
      // Uncorrelated taskThreadsAttach lead from spawn-gate is refused while launching!
      await expect(f.call("taskThreadsAttach", { taskId: card.id, threadId, role: "lead" }, GATE)).rejects.toThrow(/uncorrelated lead attachment is refused/);
      // Simulate incumbent lead winning the race before settle.v1.
      f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: LEAD_A, presetName: "Other", title: "Other", liveStatus: "idle", linkOrigin: "manual" });
      f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE task_id=? AND thread_id=?").run(card.id, LEAD_A);
      await settle(res, "child_confirmed", threadId);
      return { outcome: "success", result: { dryRun: false, threadId } };
    });

    await f.dispatch();
    const row = getStartByLaunchId(f.db, captureLaunchId)!;
    expect(row.state).toBe("unknown");
    expect(row.threadId).toBe("thr_unsafe");
    expect(row.autoAttachBlocked).toMatch(/current lead/);
    // Card stay was NOT removed and no second launch can start.
    expect(f.queued()).toHaveLength(1);
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_reconcile");
    // Uncorrelated attach of non-lead roles still works on other cards, while unsafe child as lead is rejected even after obstacle clears.
    f.db.prepare("DELETE FROM task_threads WHERE task_id=? AND thread_id=?").run(card.id, LEAD_A);
    await expect(f.call("taskThreadsAttach", { taskId: card.id, threadId: "thr_unsafe", role: "lead" }, GATE)).rejects.toThrow(/refused|blocked/);
    // Subsequent child_confirmed callback on same reservation is STILL blocked by sticky auto_attach_blocked.
    const att = f.db.prepare<[string], { attempt_id: string; reservation_id: string }>("SELECT attempt_id, reservation_id FROM active_card_gate_attempts WHERE launch_id=?").get(captureLaunchId)!;
    const replay = await f.gateCall("activeCards.settle.v1", { attemptId: att.attempt_id, reservationId: att.reservation_id, outcome: "child_confirmed", threadId: "thr_unsafe" });
    expect(replay).toMatchObject({ status: "held", reasonCode: "card_ineligible" });
    // --launched refuses to force an unsafe attachment.
    await expect(f.call("resolveScheduledStart", { taskId: card.id, launchedThreadId: "thr_unsafe", actor: MANAGER })).rejects.toThrow(/Archive or delete/);

    // Operator archives the unsafe child and resolves with --stopped thr_unsafe.
    f.hosts.set("thr_unsafe", { project: BB_PROJECT, parent: MANAGER, archived: true });
    f.world.reconcile = async ({ attemptId, reservationId }) => f.gateCall("activeCards.settle.v1", { attemptId, reservationId, outcome: "child_stopped", threadId: "thr_unsafe" });
    const resolved = await f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_unsafe", actor: MANAGER });
    expect(resolved.scheduledStart.state).toBe("refused");
    expect(resolved.scheduledStart.reasonCode).toBe("child_stopped");
    // Stay is marked permanently refused so dispatcher cannot silently replace it.
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_refused");
    await f.dispatch();
    expect(f.launches()).toHaveLength(1);
  });

  it("handles transient attachment hold via reconcile/--launched without second launch claim, and preserves hold when auto is turned off", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    const card = f.card("Transient", "todo");
    await f.addLeadless(card);
    f.auto(true);

    let captureLaunchId = "";
    wireStartV2(f, async (input, { reserve, settle }) => {
      captureLaunchId = input.workBoardLaunchId!;
      const res = await reserve("lead");
      // Child not visible on host yet during settle -> transient absent pendingHold!
      await settle(res, "child_confirmed", "thr_delayed");
      return { outcome: "success", result: { dryRun: false, threadId: "thr_delayed" } };
    });

    await f.dispatch();
    const row = getStartByLaunchId(f.db, captureLaunchId)!;
    expect(row.state).toBe("unknown");
    expect(row.autoAttachBlocked).toBeNull();
    // Disable auto via either setting: visible auto_reconcile hold and log remain.
    await f.call("config.set", { projectId: f.tracker.id, key: "queueDispatchMode", value: "remind" });
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)?.reason).toBe("auto_reconcile");
    expect((await f.call("getScheduledStart", { taskId: card.id })).scheduledStart).toBeNull();
    expect(startsForCards(f.db, [card.id]).size).toBe(0);
    expect(f.db.prepare<[string], { origin: string }>("SELECT origin FROM scheduled_starts WHERE task_id=?").all(card.id)).toEqual([{ origin: "auto_unassigned" }]);

    // Child becomes visible; Spawn Gate's settle (via --launched or reconcile) completes attachment and removes queue stay!
    f.hosts.set("thr_delayed", { project: BB_PROJECT, parent: MANAGER, status: "idle" });
    const att = f.db.prepare<[string], { attempt_id: string; reservation_id: string }>("SELECT attempt_id, reservation_id FROM active_card_gate_attempts WHERE launch_id=?").get(captureLaunchId)!;
    await f.gateCall("activeCards.settle.v1", { attemptId: att.attempt_id, reservationId: att.reservation_id, outcome: "unknown", threadId: "thr_delayed" });
    f.world.reconcile = async ({ attemptId, reservationId }) => f.gateCall("activeCards.settle.v1", { attemptId, reservationId, outcome: "child_confirmed", threadId: "thr_delayed" });
    const res = await f.call("resolveScheduledStart", { taskId: card.id, launchedThreadId: "thr_delayed", actor: MANAGER });
    expect(res.scheduledStart.state).toBe("launched");
    expect(res.scheduledStart.threadId).toBe("thr_delayed");
    expect(f.queued()).toEqual([]);
    expect(f.launches()).toHaveLength(1);
  });

  it("handles --not-launched safely when no reservation exists and blocks late reserve, and recovers interrupted launch quietly", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    const card = f.card("Lost", "todo");
    await f.addLeadless(card);
    f.auto(true);

    let captureLaunchId = "";
    f.world.startV2 = async (input) => {
      captureLaunchId = input.workBoardLaunchId!;
      throw new Error("socket closed");
    };
    await f.dispatch();
    expect(getStartByLaunchId(f.db, captureLaunchId)?.state).toBe("unknown");
    const resolved = await f.call("resolveScheduledStart", { taskId: card.id, notLaunched: true, actor: MANAGER });
    expect(resolved.scheduledStart.state).toBe("canceled");
    // A late reserve for the closed UUID is refused.
    expect(await f.gateCall("activeCards.reserve.v1", {
      attemptId: "att_late", taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "lead", workBoardLaunchId: captureLaunchId,
    })).toMatchObject({ status: "held", reasonCode: "scope_mismatch" });

    // Interrupted launching row recovers to unknown quietly with no scheduled_start_notices or card comment.
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,setter,state,launch_id,parent_thread_id,queue_stay,origin,created_at,updated_at) VALUES ('s_int',?,?,?,'spawn_gate','[]','Work Board','launching','launch_int',?,?,'auto_unassigned',?,?)")
      .run(card.id, f.tracker.id, new Date().toISOString(), MANAGER, currentStay(f.db, card.id)!.stay, new Date().toISOString(), new Date().toISOString());
    expect(recoverScheduledStarts(f.db)).toBe(1);
    expect(f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM scheduled_start_notices").get()!.n).toBe(0);
    expect(f.store.tasks.listComments(card.id)).toHaveLength(0);
  });
});

describe("a refusal only an edit of the card can fix", () => {
  const refusal = { outcome: "refused" as const, reasonCode: "builder:invalid_scope", retryable: false, message: "Add one card line such as Scope: plugins/example/." };
  const told = (f: F) => f.sendBodies(MANAGER).filter((body) => body.includes(refusal.message.slice(0, -1)));
  const notices = (f: F) => f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM scheduled_start_notices").get()!.n;
  const edit = async (f: F, taskId: string) => {
    // Later than the claim of the refused launch.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await f.call("updateTask", { taskId, description: "Scope: plugins/example/" });
  };

  it("tells the manager once, starts the next card and retries after the description is edited", async () => {
    const f = autoFixture(); setupUnassigned(f); wireStartV2(f);
    const [bad, next] = [f.card("No scope", "todo"), f.card("Next", "todo")];
    await f.addLeadless(bad); await f.addLeadless(next); f.auto(true);
    const launch = f.world.startV2!;
    let refuse = true;
    f.world.startV2 = async (input) => refuse && input.args.includes(bad.key) ? refusal : launch(input);
    await f.dispatch();
    // The next card started; the refused one keeps its rank and says why.
    expect(f.launches()).toHaveLength(2);
    expect(f.queued()).toEqual([{ task_id: bad.id, thread_id: START_QUEUE }]);
    const held = f.card("Behind", "todo"); await f.addLeadless(held);
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(bad.id)).toMatchObject({ reason: "auto_skipped", detail: expect.stringContaining(refusal.message) });
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(held.id)?.reason).toBe("auto_start");
    await f.call("queueRemove", { taskId: held.id, actor: MANAGER });
    await f.sweep(); await f.sweep();
    expect(f.launches()).toHaveLength(2);
    expect(told(f)).toHaveLength(1);
    expect(notices(f)).toBe(1);

    refuse = false;
    await edit(f, bad.id);
    await f.sweep();
    expect(f.launches()).toHaveLength(3);
    expect(f.launches()[2]!.args).toContain(bad.key);
    expect(f.queued()).toEqual([]);
    expect(told(f)).toHaveLength(1);
  });

  it("skips the card and names the reason code when the refusal has no message", async () => {
    const f = autoFixture(); setupUnassigned(f); wireStartV2(f);
    const card = f.card("No scope", "todo"); await f.addLeadless(card); f.auto(true);
    f.world.startV2 = async () => ({ ...refusal, message: "" });
    await f.dispatch();
    await f.sweep();
    expect(f.launches()).toHaveLength(1);
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)).toMatchObject({ reason: "auto_skipped", detail: expect.stringContaining(refusal.reasonCode) });
    expect(f.sendBodies(MANAGER).filter((body) => body.includes(refusal.reasonCode))).toHaveLength(1);
  });

  it("retries at once when the description was edited while the refusal was in flight", async () => {
    const f = autoFixture(); setupUnassigned(f); wireStartV2(f);
    const card = f.card("No scope", "todo"); await f.addLeadless(card); f.auto(true);
    const launch = f.world.startV2!;
    let calls = 0;
    f.world.startV2 = async (input) => {
      if (++calls > 1) return launch(input);
      await edit(f, card.id);
      return refusal;
    };
    await f.dispatch();
    expect(f.launches()).toHaveLength(2);
    expect(f.queued()).toEqual([]);
  });

  it("tells the manager when an unresolved attempt is confirmed as no-start", async () => {
    const f = autoFixture(); setupUnassigned(f);
    const card = f.card("Late", "todo"); await f.addLeadless(card); f.auto(true);
    let receipt: any;
    wireStartV2(f, async (_input, { reserve }) => { receipt = await reserve(); return refusal; });
    await f.dispatch();
    expect(notices(f)).toBe(0);
    await f.gateCall("activeCards.settle.v1", { attemptId: receipt.attemptId, reservationId: receipt.reservationId, outcome: "no_start" });
    expect(notices(f)).toBe(1);
    await f.sweep(); await f.sweep();
    expect(told(f)).toHaveLength(1);
    expect(f.launches()).toHaveLength(1);
  });
});

describe("retryable quota/provider refusals, permanent refusals and reminder/digest suppression", () => {
  it("retries retryable refusals with fresh UUID after cooldown and restart, isolates stays, and skips chips/notices", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const startMs = Date.parse("2026-12-22T10:00:00.000Z");
    vi.setSystemTime(startMs);
    const f = autoFixture();
    setupUnassigned(f);
    const card = f.card("RetryCard", "todo");
    await f.addLeadless(card);
    f.auto(true);

    let calls = 0;
    wireStartV2(f, async (input, { reserve, settle }) => {
      calls++;
      if (calls === 1) {
        const res = await reserve("lead");
        await settle(res, "no_start");
        return { outcome: "refused", reasonCode: "quota_exhausted", retryable: true, message: "All providers quota exhausted" };
      }
      const res = await reserve("lead");
      const threadId = "thr_retry_ok";
      f.hosts.set(threadId, { project: BB_PROJECT, parent: MANAGER, status: "idle" });
      await settle(res, "child_confirmed", threadId);
      return { outcome: "success", result: { dryRun: false, threadId } };
    });

    await f.dispatch();
    expect(f.launches()).toHaveLength(1);
    const firstId = f.launches()[0]!.workBoardLaunchId;
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(card.id)).toMatchObject({ reason: "auto_retry_wait", detail: expect.stringContaining("All providers quota exhausted") });
    expect((await f.call("getScheduledStart", { taskId: card.id })).scheduledStart).toBeNull();
    expect(startsForCards(f.db, [card.id]).size).toBe(0);
    expect(f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM scheduled_start_notices").get()!.n).toBe(0);

    // Before cooldown elapses: nothing launches.
    vi.setSystemTime(startMs + AUTO_UNASSIGNED_RETRY_MS - 5_000);
    await f.dispatch();
    expect(f.launches()).toHaveLength(1);

    // After cooldown elapses: fresh UUID launches and succeeds!
    vi.setSystemTime(startMs + AUTO_UNASSIGNED_RETRY_MS + 1_000);
    invalidateHostCapacity("host_a");
    resetCapacityCache();
    await f.dispatch();
    expect(f.launches()).toHaveLength(2);
    expect(f.launches()[1]!.workBoardLaunchId).not.toBe(firstId);
    expect(f.queued()).toEqual([]);

    // Permanent refusal holds current stay, while a later stay never inherits it.
    const perm = f.card("PermCard", "todo");
    await f.addLeadless(perm);
    wireStartV2(f, async (input, { reserve, settle }) => {
      const res = await reserve("lead");
      await settle(res, "no_start");
      return { outcome: "refused", reasonCode: "invalid_builder_config", retryable: false, message: "Bad builder config" };
    });
    await f.dispatch();
    expect((await startQueueWaiting(f.bb, f.tracker.id, f.store)).get(perm.id)).toMatchObject({ reason: "auto_refused", detail: expect.stringContaining("Bad builder config") });
    await f.call("queueRemove", { taskId: perm.id, actor: MANAGER });
    await f.addLeadless(perm);
    wireStartV2(f);
    resetCapacityCache();
    await f.dispatch();
    expect(f.queued()).toEqual([]);
    expect(f.db.prepare<[string], { state: string }>("SELECT state FROM scheduled_starts WHERE task_id=? ORDER BY created_at, rowid").all(perm.id).map((row) => row.state)).toEqual(["refused", "launched"]);
  });

  it("withdraws stale START_QUEUE reminders and trims unassigned entries from mixed digests while keeping existing-lead entries", async () => {
    const f = autoFixture();
    setupUnassigned(f);
    f.threads.sendMode = "queue";
    const [leadless, leadCard] = [f.card("Unassigned", "todo"), f.card("Assigned", "todo")];
    await f.addLeadless(leadless);

    // Single per-stay reminder queued in remind mode, then auto turns on -> invalidated in drainStartReminders & inspectQueuedStartReminder.
    await sweepStartQueues(f.bb, () => undefined, Date.now, f.store);
    const startReminder = f.threads.rows.find((r) => r.content[0]?.text.includes("work-board-start-reminder:") && r.content[0]?.text.includes(leadless.key))!;
    expect(startReminder).toBeDefined();
    f.auto(true);
    expect(await inspectQueuedStartReminder(f.bb, startReminder.content[0]!.text)).toMatchObject({ state: "stale", key: leadless.key });
    f.db.prepare("UPDATE task_start_reminders SET state='pending' WHERE task_id=?").run(leadless.id);
    await drainStartReminders(f.bb);
    expect(f.db.prepare<[string], { state: string }>("SELECT state FROM task_start_reminders WHERE task_id=?").get(leadless.id)?.state).toBe("canceled");

    // Mixed repeating digest created in remind mode, then auto turns on -> idle-reminder excludes unassigned & trims mixed digest!
    f.auto(false);
    await f.addLead(leadCard, LEAD_A);
    f.threads.rows.length = 0;
    await f.call("config.set", { projectId: f.tracker.id, key: "queueReminderRepeat", value: true });
    await sweepIdleReminders(f.bb, f.store);
    const digestRow = f.threads.rows.find((r) => r.content[0]?.text.includes("work-board-queue-digest:"))!;
    expect(digestRow.content[0]!.text).toContain(leadless.key);
    expect(digestRow.content[0]!.text).toContain(leadCard.key);

    f.auto(true);
    const seen = await observeProject(f.bb, f.store, f.tracker.id);
    expect(seen).toMatchObject({ state: "idle", heads: [{ key: leadCard.key }] });

    // Dispatch gate trims the queued mixed digest cleanly and delivers only the existing-lead entry on recheck.
    registerDispatchGate(f.bb, f.store);
    const decide = f.harness.registrations.hooks["message.dispatch"]!;
    const ctx = () => makeMessageDispatchHookContext({
      thread: { id: MANAGER },
      queuedMessages: f.threads.rows.map((r) => ({ id: r.id, content: r.content, originPluginId: r.originPluginId, senderThreadId: null })),
    });
    const firstDecision = await decide(ctx());
    expect(firstDecision).toMatchObject({ action: "wait", reason: "updating a Work Board queue reminder" });
    expect(digestRow.content[0]!.text).not.toContain(leadless.key);
    expect(digestRow.content[0]!.text).toContain(leadCard.key);
    expect(await inspectQueuedDigest(f.bb, digestRow.content[0]!.text, MANAGER)).toMatchObject({ state: "valid" });
    expect(await decide(ctx())).toEqual({ action: "proceed" });
  });
});
