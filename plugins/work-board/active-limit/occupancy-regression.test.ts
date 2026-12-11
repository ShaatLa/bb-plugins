import { expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore } from "../api";
import { activityService } from "../activity";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { registerLifecycle } from "../lifecycle";
import { inspectAdmission, turnStartCheck } from "./admission";
import { writeLimit } from "./store";
import { dispatchMarker } from "../activity/dispatch";

it("does not count a known idle worker when a queue read fails, but retains an unknown worker", async () => {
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
    expect(result.holders.map((holder) => holder.key)).toEqual([unknown.key]);
  } finally { await harness.dispose(); }
});

it("keeps a working link if an active event arrives while its idle sample is in flight", async () => {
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
    expect(computeOccupancy(bb.storage.database(), project.id, facts, verified).holders.map(holder => holder.key)).toEqual([task.key]);
    expect(computeOccupancy(bb.storage.database(), project.id, undefined, false).holders.map(holder => holder.key)).toEqual([task.key]);
  } finally { await harness.dispose(); }
});

it("retains an unknown starting link after a complete host failure", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Waiting", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_starting", title: "Worker", presetName: "Attached", liveStatus: "starting" });
    harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(verified).toBe(false);
    expect(computeOccupancy(bb.storage.database(), project.id, facts, verified).holders.map(holder => holder.key)).toEqual([task.key]);
  } finally { await harness.dispose(); }
});

it.each(["idle", "capacity", "archived", "deleted"] as const)("corrects a known %s link beside an unknown link and keeps the card once", async (kind) => {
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
    expect(result.count).toBe(1);
    expect(result.holders).toMatchObject([{ key: task.key, reasons: ["work"] }]);
  } finally { await harness.dispose(); }
});

it.each(["idle", "archived", "deleted"] as const)("keeps omitted unknown work beside a known %s link", async (kind) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Mixed", status: "in_progress" });
    for (const id of ["thr_known", "thr_unknown"]) store.tasks.upsertTaskThread({ taskId: task.id, threadId: id, title: id, presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_known", status: "idle", ...(kind === "archived" ? { archivedAt: 1 } : {}), ...(kind === "deleted" ? { deletedAt: 1 } : {}) } as never)] as never);
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(computeOccupancy(bb.storage.database(), project.id, facts, verified).holders.map(holder => holder.key)).toEqual([task.key]);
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
    expect(computeOccupancy(bb.storage.database(), project.id, failed.facts, failed.verified).holders.map(holder => holder.key)).toEqual([task.key]);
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
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    expect(computeOccupancy(bb.storage.database(), project.id, facts, verified).holders.map(holder => holder.key)).toEqual([task.key]);
    store.tasks.deleteTaskThread(link.id);
    const after = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(after.verified).toBe(false);
    expect(after.holders).toEqual([]);
  } finally { await harness.dispose(); }
});

it("admits a new card when stale work is corrected, and refuses it when an unknown worker holds the limit", async () => {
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
    expect(inspectAdmission(db, next.id, second.facts, second.verified).kind).toBe("full");
    expect(inspectAdmission(db, stale.id, second.facts, second.verified).kind).toBe("holds");
  } finally { await harness.dispose(); }
});

it("keeps an active worker with unknown focus on every linked card while dropping a known idle worker", async () => {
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
    expect(result.holders.map(holder => holder.key)).toEqual([a.key, b.key]);
    expect(result.holders.map(holder => holder.reasons)).toEqual([["work"], ["work"]]);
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

it.each(["status", "replacement"] as const)("keeps current work when the %s changes during an idle read", async (kind) => {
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
    expect(computeOccupancy(bb.storage.database(), project.id, facts, verified).holders.map(holder => holder.key)).toEqual([task.key]);
  } finally { await harness.dispose(); }
});

it("lets a paused card receive a turn after stale work clears and holds it for a real unknown worker", async () => {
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
    harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds?: string[] }) => (threadIds ?? []).filter(id => id !== "thr_unknown").map(id => makeThreadResponse({ id, status: "idle" })) as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("offline"); });
    const first = await readWorkFacts(bb, store, project.id);
    expect(turnStartCheck(db, "thr_paused", () => first)).toBeNull();
    store.tasks.upsertTaskThread({ taskId: stale.id, threadId: "thr_unknown", title: "Unknown", presetName: "Attached", liveStatus: "working" });
    const second = await readWorkFacts(bb, store, project.id);
    expect(turnStartCheck(db, "thr_paused", () => second)).toMatchObject({ occupied: 1, limit: 1, keys: [paused.key] });
  } finally { await harness.dispose(); }
});
