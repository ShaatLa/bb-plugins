import { createHash } from "node:crypto";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createActiveCardLedger } from "./active-card-ledger";
import { createActiveCardRecovery } from "./active-card-recovery";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); });
const binding = { localId: "attempt", attemptId: "attempt", taskId: "task", bbProjectId: "proj_example", parentThreadId: "thr_parent",
  role: "executor", requestDigest: "binding", cardKey: "EXA-1", sourceBranch: "main", sourceCommit: "a".repeat(40) };

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "spawn-gate" });
  cleanup.push(() => harness.lifecycle.dispose());
  const ledger = createActiveCardLedger(bb.storage.database());
  ledger.bind(binding);
  ledger.recordAdmission(binding.attemptId, "reservation", binding);
  const recover = createActiveCardRecovery(bb, ledger);
  const scope = { projectId: binding.bbProjectId, parentThreadId: binding.parentThreadId };
  return { harness, ledger, recover, scope, signal: new AbortController().signal };
}

it("holds an interrupted dispatch claim even if it crashed before mint or spawn", async () => {
  const f = setup();
  expect(f.ledger.claimDispatch("attempt", new Date().toISOString(), "marker")).toBe(true);
  const call = vi.fn();
  f.harness.sdk.stub("plugins.callRpc", call);
  expect(await f.recover.reconcile("attempt", "reservation", f.signal, true)).toMatchObject({
    status: "held", reasonCode: "reconciliation_pending",
  });
  expect(call).not.toHaveBeenCalled();
  expect(f.ledger.get("attempt")).toMatchObject({ phase: "dispatching", reservationId: "reservation" });
});

it("checks hidden and archived candidates and matches the first host request and original token", async () => {
  const f = setup();
  const marker = "spawn-gate-attempt marker";
  const token = "b".repeat(64);
  const thread = makeThreadResponse({ ...f.scope, id: "thr_child", createdAt: Date.now() });
  f.ledger.claimDispatch("attempt", new Date(thread.createdAt - 1000).toISOString(), marker);
  f.ledger.linkToken("attempt", createHash("sha256").update(token).digest("hex"));
  const list = vi.fn(async ({ archived }: { archived: boolean }) => archived ? [] : [thread]);
  const events = vi.fn(async () => [{ data: { input: [{ type: "text", text: `Brief\nagent-admission v1 token=${token}\n${marker}` }] } }]);
  f.harness.sdk.stub("threads.list", list);
  f.harness.sdk.stub("threads.events.list", events);
  f.harness.sdk.stub("threads.get", async () => thread);
  const receipt = { status: "attached", attemptId: "attempt", reservationId: "reservation", taskId: "task",
    workBoardProjectId: "tracker", bbProjectId: f.scope.projectId, slot: "new", threadId: thread.id };
  const settle = vi.fn(async () => receipt);
  f.harness.sdk.stub("plugins.callRpc", settle);
  expect(await f.recover.reconcile("attempt", "reservation", f.signal)).toEqual(receipt);
  for (const archived of [false, true]) {
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ ...f.scope, archived, includeHidden: true, offset: 0 }));
  }
  expect(events).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    types: ["client/turn/requested"], order: "asc", limit: "1", threadId: thread.id,
  }));
  expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    input: { attemptId: "attempt", reservationId: "reservation", outcome: "child_confirmed", threadId: thread.id },
  }));
  expect(f.ledger.get("attempt")).toMatchObject({ phase: "attached", childId: thread.id });
});

it("replays an attached receipt without rescanning the host or invoking another attachment route", async () => {
  const f = setup();
  f.ledger.claimDispatch("attempt", new Date().toISOString(), "marker");
  f.ledger.recordChild("attempt", "thr_child");
  f.ledger.transition("attempt", "child_confirmed", "attached");
  const host = vi.fn();
  f.harness.sdk.stub("threads.get", host);
  const settle = vi.fn(async () => ({ status: "attached", attemptId: "attempt", reservationId: "reservation",
    taskId: "task", workBoardProjectId: "tracker", bbProjectId: f.scope.projectId, slot: "new", threadId: "thr_child" }));
  f.harness.sdk.stub("plugins.callRpc", settle);
  expect(await f.recover.reconcile("attempt", "reservation", f.signal)).toMatchObject({ status: "attached" });
  expect(host).not.toHaveBeenCalled();
  expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "activeCards.settle.v1" }));
});

it("releases a fenced reservation that never entered dispatch", async () => {
  const f = setup();
  const settle = vi.fn(async () => ({ status: "released", attemptId: "attempt", reservationId: "reservation",
    taskId: "task", workBoardProjectId: "tracker", bbProjectId: f.scope.projectId, slot: "new", threadId: null }));
  f.harness.sdk.stub("plugins.callRpc", settle);
  expect(await f.recover.reconcile("attempt", "reservation", f.signal, true)).toMatchObject({ status: "released" });
  expect(settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    input: { attemptId: "attempt", reservationId: "reservation", outcome: "no_start" },
  }));
  expect(f.ledger.claimDispatch("attempt", new Date().toISOString(), "marker")).toBe(false);
});

it("retires a verified archived Off child without contacting Work Board", async () => {
  const f = setup();
  const localId = "ordinary:off";
  f.ledger.bind({ ...binding, localId, attemptId: "off" });
  f.ledger.recordAdmission(localId, null, binding);
  f.ledger.claimDispatch(localId, new Date().toISOString(), "marker");
  f.ledger.recordChild(localId, "thr_child");
  f.harness.sdk.stub("threads.get", async () => makeThreadResponse({ ...f.scope, id: "thr_child", archivedAt: Date.now() }));
  const rpc = vi.fn();
  f.harness.sdk.stub("plugins.callRpc", rpc);
  await f.recover.recoverOff(f.ledger.get(localId)!, f.signal);
  expect(f.ledger.get(localId)).toMatchObject({ phase: "released", childId: "thr_child" });
  expect(rpc).not.toHaveBeenCalled();
});

it("keeps local attempt namespaces independent even with identical wire IDs", () => {
  const f = setup();
  const localId = "staffing:attempt";
  f.ledger.bind({ ...binding, localId, requestDigest: "staffed binding" });
  f.ledger.recordAdmission(localId, "staffed-reservation", binding);
  expect(f.ledger.byReservation("attempt", "staffed-reservation")?.localId).toBe(localId);
  expect(f.ledger.byReservation("attempt", "reservation")?.localId).toBe(binding.localId);
});
