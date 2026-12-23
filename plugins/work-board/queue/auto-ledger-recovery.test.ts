import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createActiveCardLedger } from "../../spawn-gate/active-card-ledger";
import { createActiveCardRecovery } from "../../spawn-gate/active-card-recovery";
import { fixtures } from "../schedule/fixture";
import { BB_PROJECT, LEAD_A, MANAGER, autoFixture, resetAuto, restoreAuto } from "./auto-fixture";

beforeEach(() => resetAuto());
afterEach(async () => { restoreAuto(); await Promise.all(fixtures.splice(0).map((f) => f.dispose())); });

it("reconciles an archived bound child in both real ledgers", async () => {
  const f = autoFixture();
  f.world.capability = "present"; f.limit(null);
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  const card = f.card("Bound recovery", "todo");
  await f.addLeadless(card); f.auto(true);
  const sgDb = new Database(":memory:");
  try {
    const ledger = createActiveCardLedger(sgDb as never);
    const gateBb = { ...f.bb, sdk: { ...f.bb.sdk, threads: f.bb.sdk.threads, plugins: { ...f.bb.sdk.plugins,
      callRpc: async ({ method, input }: { method: string; input: unknown }) => f.gateCall(method, input),
    } } } as unknown as typeof f.bb;
    let failCommit = true;
    let recovery = createActiveCardRecovery(gateBb, { ...ledger, transition: (...args: Parameters<typeof ledger.transition>) => {
      if (failCommit && args[2] === "released") { failCommit = false; throw new Error("ledger commit failed"); }
      return ledger.transition(...args);
    } });
    let failRpc = true;
    f.world.reconcile = async ({ attemptId, reservationId }) => {
      if (failRpc) { failRpc = false; throw new Error("temporary RPC failure"); }
      return recovery.reconcile(attemptId, reservationId, AbortSignal.timeout(10_000), true);
    };
    f.world.startV2 = async (input) => {
      const attemptId = `att_${input.workBoardLaunchId}`;
      const receipt = await f.gateCall("activeCards.reserve.v1", { attemptId, taskId: card.id, bbProjectId: input.projectId, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId });
      ledger.bind({ localId: attemptId, attemptId, taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "lead", workBoardLaunchId: input.workBoardLaunchId, requestDigest: "digest", cardKey: card.key, sourceBranch: "main", sourceCommit: "abc" });
      ledger.recordAdmission(attemptId, receipt.reservationId, { sourceBranch: "main", sourceCommit: "abc" });
      ledger.claimDispatch(attemptId, new Date().toISOString(), "marker");
      ledger.recordChild(attemptId, "thr_child");
      f.hosts.set("thr_child", { project: BB_PROJECT, parent: MANAGER, status: "idle" });
      f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: LEAD_A, presetName: "Lead", title: "Lead", liveStatus: "idle", linkOrigin: "manual" });
      f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE task_id=? AND thread_id=?").run(card.id, LEAD_A);
      await f.gateCall("activeCards.settle.v1", { attemptId, reservationId: receipt.reservationId, outcome: "child_confirmed", threadId: "thr_child" });
      return { outcome: "success", result: { dryRun: false, threadId: "thr_child" } };
    };
    await f.dispatch();
    const attempt = f.db.prepare<[string], { attempt_id: string; reservation_id: string }>("SELECT attempt_id,reservation_id FROM active_card_gate_attempts WHERE task_id=?").get(card.id)!;
    expect(ledger.byReservation(attempt.attempt_id, attempt.reservation_id)?.phase).toBe("child_confirmed");
    f.hosts.set("thr_child", { project: BB_PROJECT, parent: MANAGER, archived: true });
    f.db.prepare("UPDATE scheduled_starts SET thread_id='thr_other' WHERE task_id=?").run(card.id);
    expect(await f.gateCall("activeCards.settle.v1", { attemptId: attempt.attempt_id, reservationId: attempt.reservation_id, outcome: "child_stopped", threadId: "thr_child" })).toMatchObject({ status: "held" });
    f.db.prepare("UPDATE scheduled_starts SET thread_id='thr_child' WHERE task_id=?").run(card.id);
    await expect(f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_child", actor: MANAGER })).rejects.toThrow(/temporary RPC failure/);
    await expect(f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_child", actor: MANAGER })).rejects.toThrow(/ledger commit failed/);
    expect(ledger.byReservation(attempt.attempt_id, attempt.reservation_id)?.phase).toBe("child_confirmed");
    // A later start can be refused by Spawn Gate's still-open ledger. It must not hide this exact receipt.
    const now = new Date().toISOString();
    f.db.prepare("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,setter,state,launch_id,error,created_at,updated_at) VALUES ('later_refusal',?,?,?,'spawn_gate',?,'refused','later_launch','gate unresolved',?,?)")
      .run(card.id, f.tracker.id, now, MANAGER, now, now);
    recovery = createActiveCardRecovery(gateBb, createActiveCardLedger(sgDb as never));
    await f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_child", actor: MANAGER });
    expect(f.world.reconciles).toHaveLength(3);
    expect(ledger.byReservation(attempt.attempt_id, attempt.reservation_id)?.phase).toBe("released");
    expect(ledger.unresolved(card.id, "another_attempt")).toBeUndefined();
    f.limit(2);
    expect(await f.gateCall("activeCards.reserve.v1", { attemptId: "att_next", taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "executor" })).toMatchObject({ status: "reserved" });
  } finally { sgDb.close(); }
});

it.each(["stopped", "launched"] as const)("reconciles an unrecorded child through the exact real ledger as %s", async (choice) => {
  const f = autoFixture(); f.world.capability = "present"; f.limit(null);
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  const card = f.card("Unknown child", "todo"); await f.addLeadless(card); f.auto(true);
  const sgDb = new Database(":memory:");
  try {
    const ledger = createActiveCardLedger(sgDb as never);
    const gateBb = { ...f.bb, sdk: { ...f.bb.sdk, threads: f.bb.sdk.threads, plugins: { ...f.bb.sdk.plugins,
      callRpc: async ({ method, input }: { method: string; input: unknown }) => f.gateCall(method, input),
    } } } as unknown as typeof f.bb;
    const recovery = createActiveCardRecovery(gateBb, ledger);
    f.world.reconcile = async ({ attemptId, reservationId }) => recovery.reconcile(attemptId, reservationId, AbortSignal.timeout(10_000), true);
    f.world.startV2 = async (input) => {
      const attemptId = `att_${input.workBoardLaunchId}`;
      const receipt = await f.gateCall("activeCards.reserve.v1", { attemptId, taskId: card.id, bbProjectId: input.projectId, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId });
      ledger.bind({ localId: attemptId, attemptId, taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "lead", workBoardLaunchId: input.workBoardLaunchId, requestDigest: "digest", cardKey: card.key, sourceBranch: "main", sourceCommit: "abc" });
      ledger.recordAdmission(attemptId, receipt.reservationId, { sourceBranch: "main", sourceCommit: "abc" });
      ledger.claimDispatch(attemptId, new Date().toISOString(), "marker"); ledger.recordChild(attemptId, "thr_exact");
      throw new Error("lost start response");
    };
    await f.dispatch();
    f.hosts.set("thr_exact", { project: BB_PROJECT, parent: MANAGER, ...(choice === "stopped" ? { archived: true } : { status: "idle" }) });
    const argument = choice === "stopped" ? "stoppedThreadId" : "launchedThreadId";
    // A wrong requested child must not release or attach the real child.
    await expect(f.call("resolveScheduledStart", { taskId: card.id, [argument]: "thr_wrong", actor: MANAGER })).rejects.toThrow();
    expect(ledger.unresolved(card.id, "another_attempt")).toBeDefined();
    f.hosts.set("thr_exact", { project: "proj_other", parent: MANAGER, ...(choice === "stopped" ? { archived: true } : { status: "idle" }) });
    await expect(f.call("resolveScheduledStart", { taskId: card.id, [argument]: "thr_exact", actor: MANAGER })).rejects.toThrow();
    expect(ledger.unresolved(card.id, "another_attempt")).toBeDefined();
    f.hosts.set("thr_exact", { project: BB_PROJECT, parent: MANAGER, ...(choice === "stopped" ? { archived: true } : { status: "idle" }) });
    const result = await f.call("resolveScheduledStart", { taskId: card.id, [argument]: "thr_exact", actor: MANAGER });
    expect(result.scheduledStart).toMatchObject({ state: choice === "stopped" ? "refused" : "launched", threadId: "thr_exact" });
    expect(ledger.unresolved(card.id, "another_attempt")).toBeUndefined();
    expect(f.world.reconciles).toHaveLength(3);
  } finally { sgDb.close(); }
});

it("accepts an authenticated no-start despite an operator's mistaken child expectation", async () => {
  const f = autoFixture(); f.world.capability = "present"; f.limit(null);
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  const card = f.card("No child", "todo"); await f.addLeadless(card); f.auto(true);
  const sgDb = new Database(":memory:");
  try {
    const ledger = createActiveCardLedger(sgDb as never);
    const gateBb = { ...f.bb, sdk: { ...f.bb.sdk, threads: f.bb.sdk.threads, plugins: { ...f.bb.sdk.plugins,
      callRpc: async ({ method, input }: { method: string; input: unknown }) => f.gateCall(method, input),
    } } } as unknown as typeof f.bb;
    const recovery = createActiveCardRecovery(gateBb, ledger);
    f.world.reconcile = async ({ attemptId, reservationId }) => recovery.reconcile(attemptId, reservationId, AbortSignal.timeout(10_000), true);
    f.world.startV2 = async (input) => {
      const attemptId = `att_${input.workBoardLaunchId}`;
      const receipt = await f.gateCall("activeCards.reserve.v1", { attemptId, taskId: card.id, bbProjectId: input.projectId, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId });
      ledger.bind({ localId: attemptId, attemptId, taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "lead", workBoardLaunchId: input.workBoardLaunchId, requestDigest: "digest", cardKey: card.key, sourceBranch: "main", sourceCommit: "abc" });
      ledger.recordAdmission(attemptId, receipt.reservationId, { sourceBranch: "main", sourceCommit: "abc" });
      throw new Error("lost response before dispatch");
    };
    await f.dispatch();
    await expect(f.call("resolveScheduledStart", { taskId: card.id, launchedThreadId: "thr_imaginary", actor: MANAGER })).rejects.toThrow();
    expect(ledger.unresolved(card.id, "another_attempt")).toBeUndefined();
    expect(f.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM auto_reconcile_expectations").get()!.n).toBe(0);
    expect(f.db.prepare<[string], { state: string }>("SELECT state FROM scheduled_starts WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(card.id)?.state).toBe("canceled");
  } finally { sgDb.close(); }
});

it("releases a structurally blocked child after a failed launched reconciliation", async () => {
  const f = autoFixture(); f.world.capability = "present"; f.limit(null);
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  const card = f.card("Blocked recovery", "todo"); await f.addLeadless(card); f.auto(true);
  const sgDb = new Database(":memory:");
  try {
    const ledger = createActiveCardLedger(sgDb as never);
    const gateBb = { ...f.bb, sdk: { ...f.bb.sdk, threads: f.bb.sdk.threads, plugins: { ...f.bb.sdk.plugins,
      callRpc: async ({ method, input }: { method: string; input: unknown }) => f.gateCall(method, input),
    } } } as unknown as typeof f.bb;
    const recovery = createActiveCardRecovery(gateBb, ledger);
    f.world.reconcile = async ({ attemptId, reservationId }) => recovery.reconcile(attemptId, reservationId, AbortSignal.timeout(10_000), true);
    f.world.startV2 = async (input) => {
      const attemptId = `att_${input.workBoardLaunchId}`;
      const receipt = await f.gateCall("activeCards.reserve.v1", { attemptId, taskId: card.id, bbProjectId: input.projectId, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId });
      ledger.bind({ localId: attemptId, attemptId, taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "lead", workBoardLaunchId: input.workBoardLaunchId, requestDigest: "digest", cardKey: card.key, sourceBranch: "main", sourceCommit: "abc" });
      ledger.recordAdmission(attemptId, receipt.reservationId, { sourceBranch: "main", sourceCommit: "abc" });
      ledger.claimDispatch(attemptId, new Date().toISOString(), "marker"); ledger.recordChild(attemptId, "thr_child");
      f.hosts.set("thr_child", { fail: true });
      expect(await f.gateCall("activeCards.settle.v1", { attemptId, reservationId: receipt.reservationId, outcome: "child_confirmed", threadId: "thr_child" })).toMatchObject({ status: "held" });
      return { outcome: "success", result: { dryRun: false, threadId: "thr_child" } };
    };
    await f.dispatch();
    const attempt = f.db.prepare<[string], { attempt_id: string; reservation_id: string }>("SELECT attempt_id,reservation_id FROM active_card_gate_attempts WHERE task_id=?").get(card.id)!;
    f.hosts.set("thr_child", { project: BB_PROJECT, parent: MANAGER, status: "idle" });
    f.store.tasks.upsertTaskThread({ taskId: card.id, threadId: LEAD_A, presetName: "Lead", title: "Lead", liveStatus: "idle", linkOrigin: "manual" });
    f.db.prepare("UPDATE task_threads SET role='lead', historical_lead=0 WHERE task_id=? AND thread_id=?").run(card.id, LEAD_A);
    await expect(f.call("resolveScheduledStart", { taskId: card.id, launchedThreadId: "thr_child", actor: MANAGER })).rejects.toThrow();
    expect(f.db.prepare<[string], { auto_attach_blocked: string }>("SELECT auto_attach_blocked FROM scheduled_starts WHERE task_id=?").get(card.id)?.auto_attach_blocked).toMatch(/current lead/);
    f.hosts.set("thr_child", { project: BB_PROJECT, parent: MANAGER, archived: true });
    await expect(f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_wrong", actor: MANAGER })).rejects.toThrow();
    await f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_child", actor: MANAGER });
    expect(ledger.byReservation(attempt.attempt_id, attempt.reservation_id)?.phase).toBe("released");
    expect(f.db.prepare<[string], { state: string }>("SELECT state FROM active_card_gate_attempts WHERE attempt_id=?").get(attempt.attempt_id)?.state).toBe("released");
    await f.call("queueRemove", { taskId: card.id, actor: MANAGER });
    const next = f.card("Next", "todo"); await f.addLeadless(next);
    f.world.startV2 = async () => ({ outcome: "refused", reasonCode: "test", message: "test" } as never);
    await f.dispatch();
    expect(f.launches()).toHaveLength(2);
  } finally { sgDb.close(); }
});

it("attaches a live child after it was mistakenly resolved as stopped, and still refuses another child", async () => {
  const f = autoFixture(); f.world.capability = "present"; f.limit(null);
  f.harness.sdk.stub("hosts.list", async () => [{ id: "host_a", name: "Example Mac", status: "connected", lifecycle: { phase: "active" } }]);
  const card = f.card("Live child", "todo"); await f.addLeadless(card); f.auto(true);
  const sgDb = new Database(":memory:");
  try {
    const ledger = createActiveCardLedger(sgDb as never);
    const gateBb = { ...f.bb, sdk: { ...f.bb.sdk, threads: f.bb.sdk.threads, plugins: { ...f.bb.sdk.plugins,
      callRpc: async ({ method, input }: { method: string; input: unknown }) => f.gateCall(method, input),
    } } } as unknown as typeof f.bb;
    const recovery = createActiveCardRecovery(gateBb, ledger);
    // The first request is lost before Spawn Gate reports anything, so only the operator's expectation is left.
    let lost = true;
    f.world.reconcile = async ({ attemptId, reservationId }) => {
      if (lost) { lost = false; throw new Error("temporary RPC failure"); }
      return recovery.reconcile(attemptId, reservationId, AbortSignal.timeout(10_000), true);
    };
    f.world.startV2 = async (input) => {
      const attemptId = `att_${input.workBoardLaunchId}`;
      const receipt = await f.gateCall("activeCards.reserve.v1", { attemptId, taskId: card.id, bbProjectId: input.projectId, parentThreadId: input.parentThreadId, role: "lead", workBoardLaunchId: input.workBoardLaunchId });
      ledger.bind({ localId: attemptId, attemptId, taskId: card.id, bbProjectId: BB_PROJECT, parentThreadId: MANAGER, role: "lead", workBoardLaunchId: input.workBoardLaunchId, requestDigest: "digest", cardKey: card.key, sourceBranch: "main", sourceCommit: "abc" });
      ledger.recordAdmission(attemptId, receipt.reservationId, { sourceBranch: "main", sourceCommit: "abc" });
      ledger.claimDispatch(attemptId, new Date().toISOString(), "marker"); ledger.recordChild(attemptId, "thr_live");
      throw new Error("lost start response");
    };
    await f.dispatch();
    f.hosts.set("thr_live", { project: BB_PROJECT, parent: MANAGER, status: "idle" });
    await expect(f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_live", actor: MANAGER })).rejects.toThrow(/temporary RPC failure/);
    await expect(f.call("resolveScheduledStart", { taskId: card.id, stoppedThreadId: "thr_other", actor: MANAGER })).rejects.toThrow(/Another exact child/);
    const attempt = f.db.prepare<[string], { attempt_id: string; reservation_id: string }>("SELECT attempt_id,reservation_id FROM active_card_gate_attempts WHERE task_id=?").get(card.id)!;
    expect(await recovery.reconcile(attempt.attempt_id, attempt.reservation_id, AbortSignal.timeout(10_000), true)).toMatchObject({ status: "attached", threadId: "thr_live" });
    expect(f.db.prepare<[string], { state: string; thread_id: string }>("SELECT state,thread_id FROM scheduled_starts WHERE task_id=?").get(card.id)).toEqual({ state: "launched", thread_id: "thr_live" });
  } finally { sgDb.close(); }
});
