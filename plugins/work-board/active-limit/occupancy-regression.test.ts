import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore } from "../api";
import { activityService } from "../activity";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { registerLifecycle } from "../lifecycle";
import { inspectAdmission, turnHoldText, turnStartCheck } from "./admission";

it("keeps recovery commands intact within the turn wait budget", () => {
  const blocker = { taskId: "task", key: "EXA-12", threadId: "thr_example", reasonCode: "focus_unavailable", reason: "x".repeat(180), recovery: "In that session run bb work-board activity start EXA-12" };
  const text = turnHoldText({ projectId: "project", occupied: 1, limit: 3, keys: ["EXA-13"], proof: true, blocker });
  expect(text.length).toBeLessThanOrEqual(200);
  expect(text).toContain(blocker.key);
  expect(text).toContain(blocker.threadId);
  expect(text).toContain(blocker.recovery);
});
import { writeLimit } from "./store";
import { dispatchMarker } from "../activity/dispatch";
import { activeThread, stubTurns } from "./focus-fixture";

it("validates a host sample with one link read and detects a later attachment", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const cards = Array.from({ length: 10 }, (_, index) => {
      const task = store.tasks.createTask({ projectId: project.id, title: `Card ${index}`, status: "in_progress" });
      store.tasks.upsertTaskThread({ taskId: task.id, threadId: `thr_example_${index}`, title: "Worker", presetName: "Attached", liveStatus: "idle" });
      return task;
    });
    harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => makeThreadResponse({ id, status: "idle" })) as never);
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    const db = bb.storage.database();
    const prepare = vi.spyOn(db, "prepare");
    computeOccupancy(db, project.id, facts, verified);
    computeOccupancy(db, project.id, facts, verified);
    expect(prepare.mock.calls.filter(([sql]) => String(sql).includes("FROM task_threads WHERE task_id IN (SELECT id FROM tasks WHERE project_id=?)"))).toHaveLength(2);
    const deliveryReads = () => prepare.mock.calls.filter(([sql]) => String(sql).includes("SELECT DISTINCT l.task_id FROM task_pr_links"));
    expect(deliveryReads()).toHaveLength(1);
    store.tasks.upsertTaskThread({ taskId: cards[0]!.id, threadId: "thr_new", title: "New", presetName: "Attached", liveStatus: "working" });
    const bulk = computeOccupancy(db, project.id, facts, verified);
    expect(deliveryReads()).toHaveLength(2);
    prepare.mockRestore();
    // Copying the map uses the original per-card validators, providing an independent comparison after the link change.
    const individual = computeOccupancy(db, project.id, new Map(facts), verified);
    expect({ holders: bulk.holders, unresolved: bulk.unresolvedTaskIds, verified: bulk.verified }).toEqual({ holders: individual.holders, unresolved: individual.unresolvedTaskIds, verified: individual.verified });
  } finally { await harness.dispose(); }
});

it("does not count a known idle worker when a queue read fails, and reports an unknown worker as unresolved, not as work", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const stale = store.tasks.createTask({ projectId: project.id, title: "Stale", status: "in_progress" });
    const unknown = store.tasks.createTask({ projectId: project.id, title: "Unknown", status: "in_progress" });
    for (const [task, threadId] of [[stale, "thr_idle"], [unknown, "thr_unknown"]] as const)
      store.tasks.upsertTaskThread({ taskId: task.id, threadId, title: "Worker", presetName: "Attached", liveStatus: "working" });
    activityService(bb, store).queued(stale.id, "thr_idle", "q1");
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_idle", status: "idle" })] as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("unavailable"); });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(verified).toBe(false);
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    // The unknown worker is never credited: it is only reported as unresolved. The known idle one is dropped.
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([unknown.id]);
  } finally { await harness.dispose(); }
});

it("credits no work from an idle sample that an active event overtook, and counts the next fresh read", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    await registerLifecycle(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Worker", status: "in_progress" });
    const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "working" });
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const began = new Promise<void>(resolve => { started = resolve; });
    harness.sdk.stub("threads.list", async () => { started(); await waiting; return [makeThreadResponse({ id: "thr_worker", status: "idle" })] as never; });
    const pending = readWorkFacts(bb, store, project.id);
    await began;
    await harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_worker", status: "active" }) });
    release();
    const { facts, verified } = await pending;
    expect(store.tasks.getTaskThread(link.id)?.liveStatus).toBe("working");
    // The overtaken idle answer proves nothing, and a link state alone is no work: the card is unresolved, never a holder.
    const raced = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(raced.holders).toEqual([]);
    expect(raced.unresolvedTaskIds).toEqual([task.id]);
    expect(computeOccupancy(bb.storage.database(), project.id, undefined, false).holders).toEqual([]);
    harness.sdk.stub("threads.list", async () => [activeThread("thr_worker")] as never);
    stubTurns(harness, { thr_worker: { card: task.id } });
    vi.setSystemTime(Date.now() + 1_100);
    const fresh = await readWorkFacts(bb, store, project.id);
    expect(computeOccupancy(bb.storage.database(), project.id, fresh.facts, fresh.verified).holders).toMatchObject([{ key: task.key, reasons: ["work"] }]);
  } finally { vi.useRealTimers(); await harness.dispose(); }
});

it("credits no work to an unknown starting link after a complete host failure, and reports it unresolved", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Waiting", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_starting", title: "Worker", presetName: "Attached", liveStatus: "starting" });
    harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(verified).toBe(false);
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([task.id]);
    expect(result.verified).toBe(false);
  } finally { await harness.dispose(); }
});

it.each(["idle", "capacity", "archived", "deleted"] as const)("corrects a known %s link beside an unknown link and reports the card once, unresolved", async (kind) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Mixed", status: "in_progress" });
    const stale = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_stale", title: "Stale", presetName: "Attached", liveStatus: kind === "capacity" ? "starting" : "working" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_unknown", title: "Unknown", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_stale", status: "idle", ...(kind === "capacity" ? { queuedWork: "waiting" } : {}), ...(kind === "archived" ? { archivedAt: 1 } : {}), ...(kind === "deleted" ? { deletedAt: 1 } : {}) } as never)] as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("unavailable"); });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(verified).toBe(false);
    expect(store.tasks.getTaskThread(stale.id)?.liveStatus).toBe(kind === "capacity" ? "starting" : "working");
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result.count).toBe(0);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([task.id]);
  } finally { await harness.dispose(); }
});

it.each(["idle", "archived", "deleted"] as const)("reports omitted unknown work beside a known %s link as unresolved", async (kind) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Mixed", status: "in_progress" });
    for (const id of ["thr_known", "thr_unknown"]) store.tasks.upsertTaskThread({ taskId: task.id, threadId: id, title: id, presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_known", status: "idle", ...(kind === "archived" ? { archivedAt: 1 } : {}), ...(kind === "deleted" ? { deletedAt: 1 } : {}) } as never)] as never);
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([task.id]);
    expect(verified).toBe(false);
  } finally { await harness.dispose(); }
});

it("does not count a lone capacity-wait starting link when the queue read fails", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Waiting", status: "in_progress" });
    const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_wait", title: "Wait", presetName: "Attached", liveStatus: "starting" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_wait", status: "pending", queuedWork: "waiting" } as never)] as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("offline"); });
    const result = await readWorkFacts(bb, store, project.id);
    expect(result.verified).toBe(false);
    expect(store.tasks.getTaskThread(link.id)?.liveStatus).toBe("starting");
    expect(computeOccupancy(bb.storage.database(), project.id, result.facts, result.verified).count).toBe(0);
  } finally { await harness.dispose(); }
});

it("keeps negative evidence when the next host read fails", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Stale", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_idle", title: "Worker", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_idle", status: "idle" })] as never);
    await readWorkFacts(bb, store, project.id);
    expect(harness.sdk.callsTo("threads.list")).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1_100);
    harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    const failed = await readWorkFacts(bb, store, project.id);
    expect(harness.sdk.callsTo("threads.list")).toHaveLength(2);
    expect(failed.verified).toBe(false);
    expect(computeOccupancy(bb.storage.database(), project.id, failed.facts, failed.verified).holders).toEqual([]);
  } finally { vi.useRealTimers(); await harness.dispose(); }
});

it("stops using negative evidence after its bounded lifetime", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Worker", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_idle", title: "Worker", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_idle", status: "idle" })] as never);
    await readWorkFacts(bb, store, project.id);
    expect(computeOccupancy(bb.storage.database(), project.id, undefined, false).holders).toEqual([]);
    vi.setSystemTime(Date.now() + 60_001);
    harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    const failed = await readWorkFacts(bb, store, project.id);
    expect(failed.verified).toBe(false);
    // The expired disproof no longer shields the link, but the link is still no work: it is unresolved.
    const after = computeOccupancy(bb.storage.database(), project.id, failed.facts, failed.verified);
    expect(after.holders).toEqual([]);
    expect(after.unresolvedTaskIds).toEqual([task.id]);
  } finally { vi.useRealTimers(); await harness.dispose(); }
});

it("does not reuse positive work facts after the working attachment is removed", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Worker", status: "in_progress" });
    const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_worker", status: "active", runtime: { displayStatus: "active" } })] as never);
    stubTurns(harness, { thr_worker: { card: task.id } });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(computeOccupancy(bb.storage.database(), project.id, facts, verified).holders.map(holder => holder.key)).toEqual([task.key]);
    store.tasks.deleteTaskThread(link.id);
    const after = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(after.verified).toBe(false);
    expect(after.holders).toEqual([]);
  } finally { await harness.dispose(); }
});

it("admits a new card when stale work is corrected, and holds it as unproven while an unknown worker might fill the limit", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const db = bb.storage.database();
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    writeLimit(db, project.id, 1, 0);
    const stale = store.tasks.createTask({ projectId: project.id, title: "Stale", status: "in_progress" });
    const next = store.tasks.createTask({ projectId: project.id, title: "Next", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: stale.id, threadId: "thr_idle", title: "Worker", presetName: "Attached", liveStatus: "working" });
    activityService(bb, store).queued(stale.id, "thr_idle", "q1");
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_idle", status: "idle" })] as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("offline"); });
    const first = await readWorkFacts(bb, store, project.id);
    expect(inspectAdmission(db, next.id, first.facts, first.verified).kind).toBe("admitted");
    store.tasks.upsertTaskThread({ taskId: stale.id, threadId: "thr_unknown", title: "Unknown", presetName: "Attached", liveStatus: "working" });
    const second = await readWorkFacts(bb, store, project.id);
    expect(inspectAdmission(db, next.id, second.facts, second.verified).kind).toBe("unproven");
    // Its own unresolved session leaves the card's own admission unproven too: complete attribution is needed for any new slot.
    expect(inspectAdmission(db, stale.id, second.facts, second.verified).kind).toBe("unproven");
  } finally { await harness.dispose(); }
});

it("credits no card for an active worker whose focus cannot be read, reports every linked card unresolved and drops a known idle worker", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const a = store.tasks.createTask({ projectId: project.id, title: "A", status: "in_progress" });
    const b = store.tasks.createTask({ projectId: project.id, title: "B", status: "in_progress" });
    const idle = store.tasks.createTask({ projectId: project.id, title: "Idle", status: "in_progress" });
    for (const task of [a, b]) store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_active", title: "Active", presetName: "Attached", liveStatus: "working" });
    bb.storage.database().prepare("UPDATE task_threads SET last_working_at='2000-01-01T00:00:00.000Z' WHERE thread_id='thr_active'").run();
    store.tasks.upsertTaskThread({ taskId: idle.id, threadId: "thr_idle", title: "Idle", presetName: "Attached", liveStatus: "working" });
    activityService(bb, store).queued(idle.id, "thr_idle", "q1");
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_active", status: "active", runtime: { displayStatus: "active" } }), makeThreadResponse({ id: "thr_idle", status: "idle" })] as never);
    harness.sdk.stub("threads.events.list", async () => { throw new Error("focus unavailable"); });
    harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("queue unavailable"); });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([a.id, b.id]);
    expect(result.verified).toBe(false);
  } finally { await harness.dispose(); }
});

it("keeps only the focused card when interaction reads fail", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const a = store.tasks.createTask({ projectId: project.id, title: "A", status: "in_progress" });
    const b = store.tasks.createTask({ projectId: project.id, title: "B", status: "in_progress" });
    for (const task of [a, b]) store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_active", title: "Active", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_active", status: "active", runtime: { displayStatus: "active" } })] as never);
    harness.sdk.stub("threads.events.list", async ({ types }: { types?: readonly string[] }) => (types?.includes("client/turn/requested") ? [{ type: "client/turn/requested", seq: 9, data: { requestId: "req", input: [{ type: "text", text: dispatchMarker(a.id) + "\nWork" }] } }] : [{ type: "turn/input/accepted", seq: 10, scope: { kind: "turn", turnId: "turn" }, data: { clientRequestId: "req" } }]) as never);
    harness.sdk.stub("threads.interactions.list", async () => { throw new Error("offline"); });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(verified).toBe(false);
    expect(computeOccupancy(bb.storage.database(), project.id, facts, verified).holders.map(holder => holder.key)).toEqual([a.key]);
  } finally { await harness.dispose(); }
});

it.each(["status", "replacement"] as const)("reports the card unresolved when the %s changes during an idle read", async (kind) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Worker", status: "in_progress" });
    const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "working" });
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const began = new Promise<void>(resolve => { started = resolve; });
    harness.sdk.stub("threads.list", async () => { started(); await waiting; return [makeThreadResponse({ id: "thr_worker", status: "idle" })] as never; });
    const pending = readWorkFacts(bb, store, project.id);
    await began;
    if (kind === "status") {
      store.tasks.updateTaskThreadStatus(link.id, "idle");
      store.tasks.updateTaskThreadStatus(link.id, "working");
    } else {
      store.tasks.deleteTaskThread(link.id);
      store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_new", title: "New", presetName: "Attached", liveStatus: "working" });
    }
    release();
    const { facts, verified } = await pending;
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([task.id]);
  } finally { await harness.dispose(); }
});

it("lets a paused card receive a turn after stale work clears and holds it for a real worker on the card", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const db = bb.storage.database();
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    writeLimit(db, project.id, 1, 0);
    const stale = store.tasks.createTask({ projectId: project.id, title: "Stale", status: "in_progress" });
    const paused = store.tasks.createTask({ projectId: project.id, title: "Paused", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: stale.id, threadId: "thr_idle", title: "Idle", presetName: "Attached", liveStatus: "working" });
    store.tasks.upsertTaskThread({ taskId: paused.id, threadId: "thr_paused", title: "Paused", presetName: "Attached", liveStatus: "idle" });
    db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,applied) VALUES (?,?, 'manual','manual','owner','test',?,1)").run("pause", paused.id, new Date().toISOString());
    activityService(bb, store).queued(stale.id, "thr_idle", "q1");
    harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map(id => id === "thr_real" ? activeThread(id) : makeThreadResponse({ id, status: "idle" })) as never);
    stubTurns(harness, { thr_real: { card: stale.id } });
    harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("offline"); });
    const first = await readWorkFacts(bb, store, project.id);
    expect(turnStartCheck(db, "thr_paused", () => first)).toBeNull();
    store.tasks.upsertTaskThread({ taskId: stale.id, threadId: "thr_real", title: "Real", presetName: "Attached", liveStatus: "working" });
    const second = await readWorkFacts(bb, store, project.id);
    expect(turnStartCheck(db, "thr_paused", () => second)).toMatchObject({ occupied: 1, limit: 1, keys: [paused.key] });
  } finally { await harness.dispose(); }
});

it("holds a non-owner turn that would return a paused card while an unattributed session could take the room, and lets it through once attribution is verified", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const db = bb.storage.database();
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    writeLimit(db, project.id, 2, 0);
    const holder = store.tasks.createTask({ projectId: project.id, title: "Holder", status: "in_progress" });
    const paused = store.tasks.createTask({ projectId: project.id, title: "Paused", status: "in_progress" });
    const other = store.tasks.createTask({ projectId: project.id, title: "Other", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: holder.id, threadId: "thr_holder", title: "Holder", presetName: "Attached", liveStatus: "idle" });
    db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(holder.id);
    store.tasks.upsertTaskThread({ taskId: paused.id, threadId: "thr_paused", title: "Paused", presetName: "Attached", liveStatus: "idle" });
    db.prepare("UPDATE task_threads SET role='lead' WHERE task_id=?").run(paused.id);
    db.prepare("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,applied) VALUES (?,?, 'manual','manual','owner','test',?,1)").run("pause", paused.id, new Date().toISOString());
    store.tasks.upsertTaskThread({ taskId: other.id, threadId: "thr_unknown", title: "Unknown", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", (async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).map((id) => id === "thr_unknown" ? activeThread(id) : makeThreadResponse({ id, status: "idle" }))) as never);
    harness.sdk.stub("threads.interactions.list", (async () => []) as never);
    harness.sdk.stub("threads.queuedMessages.list", (async () => []) as never);
    const turns = { thr_unknown: { fail: "events" as const } };
    stubTurns(harness, turns);
    const unreadable = await readWorkFacts(bb, store, project.id);
    // One durable holder, one paused card, one session nobody could attribute: the count (1 of 2) seems to leave room.
    expect(computeOccupancy(db, project.id, unreadable.facts, unreadable.verified)).toMatchObject({ count: 1, unresolvedTaskIds: [other.id] });
    const hold = turnStartCheck(db, "thr_paused", () => unreadable);
    expect(hold).toMatchObject({ limit: 2, occupied: 1, keys: [paused.key], proof: true });
    expect(turnHoldText(hold!)).toMatch(/Work focus unavailable/);
    // Verified off-card attribution: the turn may take the slot.
    turns.thr_unknown = { card: null } as never;
    vi.setSystemTime(Date.now() + 2_000);
    const verifiedHost = await readWorkFacts(bb, store, project.id);
    expect(turnStartCheck(db, "thr_paused", () => verifiedHost)).toBeNull();
  } finally { vi.useRealTimers(); await harness.dispose(); }
});

describe("a fresh slot after an invalidated or unreadable view of a qualifying link", () => {
  async function world() {
    vi.useFakeTimers({ toFake: ["Date"] });
    const host = createFakePluginHost({ pluginId: "work-board" });
    const { bb, harness } = host;
    await registerLifecycle(bb, createStore(bb));
    const store = createStore(bb);
    const db = bb.storage.database();
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    writeLimit(db, project.id, 1, 0);
    const card = store.tasks.createTask({ projectId: project.id, title: "Roleless", status: "in_progress" });
    const next = store.tasks.createTask({ projectId: project.id, title: "Next", status: "todo" });
    store.tasks.upsertTaskThread({ taskId: card.id, threadId: "thr_idle", title: "Idle", presetName: "Attached", liveStatus: "idle" });
    harness.sdk.stub("threads.interactions.list", (async () => []) as never);
    harness.sdk.stub("threads.queuedMessages.list", (async () => []) as never);
    return { host, bb, harness, store, db, project, card, next };
  }

  it("books the slot from a valid idle sample, and holds it once a focused turn overtakes that sample", async () => {
    const w = await world();
    try {
      w.harness.sdk.stub("threads.list", (async () => [makeThreadResponse({ id: "thr_idle", status: "idle" })]) as never);
      const sampled = await readWorkFacts(w.bb, w.store, w.project.id);
      expect(inspectAdmission(w.db, w.next.id, sampled.facts, sampled.verified).kind).toBe("admitted");
      // A turn starts on the idle worker before the competing reserve commits (the sampled link row itself changes with it).
      await w.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_idle", status: "active" }) });
      expect(sampled.facts.get(w.card.id)!.valid!()).toBe(false);
      expect(inspectAdmission(w.db, w.next.id, sampled.facts, sampled.verified).kind).toBe("unproven");
    } finally { vi.useRealTimers(); await w.host.harness.dispose(); }
  });

  it("holds the slot when a qualifying idle-hint worker cannot be read, and books it once it can", async () => {
    const w = await world();
    try {
      w.harness.sdk.stub("threads.list", (async () => []) as never);
      const unreadable = await readWorkFacts(w.bb, w.store, w.project.id);
      expect(computeOccupancy(w.db, w.project.id, unreadable.facts, unreadable.verified)).toMatchObject({ unresolvedTaskIds: [w.card.id], verified: false });
      expect(inspectAdmission(w.db, w.next.id, unreadable.facts, unreadable.verified).kind).toBe("unproven");
      w.harness.sdk.stub("threads.list", (async () => [makeThreadResponse({ id: "thr_idle", status: "idle" })]) as never);
      vi.setSystemTime(Date.now() + 2_000);
      const readable = await readWorkFacts(w.bb, w.store, w.project.id);
      expect(inspectAdmission(w.db, w.next.id, readable.facts, readable.verified).kind).toBe("admitted");
    } finally { vi.useRealTimers(); await w.host.harness.dispose(); }
  });
});
