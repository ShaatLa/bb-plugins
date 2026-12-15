import { expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore } from "../api";
import { activityService } from "../activity";
import { registerLifecycle } from "../lifecycle";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { inspectAdmission } from "./admission";
import { writeLimit } from "./store";

const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
};

it.each(["in flight", "cached"] as const)("does not relabel an older %s shared DTO after an active event", async (schedule) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const gate = deferred(), started = deferred();
  let board: Promise<unknown> | undefined;
  try {
    const store = createStore(bb);
    await registerLifecycle(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Worker", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => { started.release(); if (schedule === "in flight") await gate.promise; return [makeThreadResponse({ id: "thr_worker", status: "idle" })] as never; });
    board = readWorkFacts(bb, store, project.id);
    await started.promise;
    if (schedule === "cached") await board;
    await harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_worker", status: "active" }) });
    const pending = readWorkFacts(bb, store, project.id);
    gate.release();
    const { facts, verified } = await pending;
    // The older idle answer is not relabeled as current, and no work is credited from it: the card is unresolved.
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([task.id]);
    expect(harness.sdk.callsTo("threads.list")).toHaveLength(1);
    expect(computeOccupancy(bb.storage.database(), project.id, undefined, false).holders).toEqual([]);
  } finally { gate.release(); await board; await harness.dispose(); }
});

it("does not use a cached DTO sampled before a new attachment existed", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const old = store.tasks.createTask({ projectId: project.id, title: "Old", status: "in_progress" });
    const current = store.tasks.createTask({ projectId: project.id, title: "New", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: old.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "idle" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_worker", status: "idle" })] as never);
    await readWorkFacts(bb, store, project.id);
    store.tasks.upsertTaskThread({ taskId: current.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "working" });
    const { facts, verified } = await readWorkFacts(bb, store, project.id);
    const result = computeOccupancy(bb.storage.database(), project.id, facts, verified);
    expect(result.holders).toEqual([]);
    // Both links of the shared session are current qualifying ones whose evidence was invalidated, whatever their stored status says.
    expect([...result.unresolvedTaskIds].sort()).toEqual([old.id, current.id].sort());
    expect(harness.sdk.callsTo("threads.list")).toHaveLength(1);
  } finally { await harness.dispose(); }
});

it.each(["in flight", "cached"] as const)("occupancy independently reads a session shared by two cards after a %s board read", async (schedule) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const gate = deferred(), started = deferred();
  let board: Promise<unknown> | undefined;
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const cards = [0, 1].map(i => store.tasks.createTask({ projectId: project.id, title: `Card ${i}`, status: "in_progress" }));
    cards.forEach(task => store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_shared", title: "Worker", presetName: "Attached", liveStatus: "working" }));
    let calls = 0;
    harness.sdk.stub("threads.list", async () => { if (++calls === 1) { started.release(); if (schedule === "in flight") await gate.promise; } return [makeThreadResponse({ id: "thr_shared", status: "idle" })] as never; });
    board = activityService(bb, store).metadata([cards[0]!.id]);
    await started.promise;
    if (schedule === "cached") await board;
    const pending = readWorkFacts(bb, store, project.id);
    gate.release();
    const result = await pending;
    expect(result.verified).toBe(true);
    expect(computeOccupancy(bb.storage.database(), project.id, result.facts, result.verified).holders).toEqual([]);
    expect(calls).toBe(2);
  } finally { gate.release(); await board; await harness.dispose(); }
});

it("admits an idle project's card while the board holds all detailed-read slots", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const gate = deferred(), occupied = deferred();
  let detailed = 0;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let board: Promise<unknown> | undefined;
  let pending: Promise<unknown> | undefined;
  try {
    const store = createStore(bb);
    const busy = store.tasks.createProject({ name: "Busy", prefix: "BSY", color: "blue" });
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const tasks = [0, 1].map(i => store.tasks.createTask({ projectId: busy.id, title: `Busy ${i}`, status: "in_progress" }));
    tasks.forEach((task, i) => store.tasks.upsertTaskThread({ taskId: task.id, threadId: `thr_busy_${i}`, title: "Busy", presetName: "Attached", liveStatus: "working" }));
    const stale = store.tasks.createTask({ projectId: project.id, title: "Idle", status: "in_progress" });
    const target = store.tasks.createTask({ projectId: project.id, title: "Next", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: stale.id, threadId: "thr_idle", title: "Idle", presetName: "Attached", liveStatus: "working" });
    writeLimit(bb.storage.database(), project.id, 1, 0);
    harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds: string[] }) => threadIds.map(id => makeThreadResponse(id === "thr_idle" ? { id, status: "idle" } : { id, status: "active", runtime: { displayStatus: "active" } })) as never);
    const hold = async () => { if (++detailed === 4) occupied.release(); await gate.promise; return [] as never; };
    harness.sdk.stub("threads.events.list", hold);
    harness.sdk.stub("threads.interactions.list", hold);
    board = activityService(bb, store).metadata(tasks.map(task => task.id));
    await occupied.promise;
    pending = readWorkFacts(bb, store, project.id).then(result => inspectAdmission(bb.storage.database(), target.id, result.facts, result.verified).kind);
    const outcome = await Promise.race([pending, new Promise<string>(resolve => { deadline = setTimeout(() => resolve("blocked"), 2_000); })]);
    expect(outcome).toBe("admitted");
    expect(detailed).toBe(4);
  } finally { if (deadline) clearTimeout(deadline); gate.release(); await board; await pending; await harness.dispose(); }
});

it("bounds simultaneous list reads and list batch sizes", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const gate = deferred(), occupied = deferred();
  let running = 0, peak = 0;
  const batches: string[][] = [];
  let first: Promise<unknown> | undefined;
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Bulk", status: "in_progress" });
    store.transaction(() => {
      for (let i = 0; i < 801; i++) store.tasks.upsertTaskThread({ taskId: task.id, threadId: `thr_${i}`, title: "Worker", presetName: "Attached", liveStatus: "idle" });
    });
    harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds: string[] }) => {
      batches.push(threadIds); peak = Math.max(peak, ++running);
      if (running === 4) occupied.release();
      try { await gate.promise; return threadIds.map(id => makeThreadResponse({ id, status: "idle" })) as never; }
      finally { running--; }
    });
    const service = activityService(bb, store);
    first = service.metadata([task.id]);
    await occupied.promise;
    expect(batches).toHaveLength(4);
    gate.release();
    await first;
    expect(batches).toHaveLength(5);
    expect(peak).toBe(4);
    expect(Math.max(...batches.map(batch => batch.length))).toBe(200);
    expect(new Set(batches.flat()).size).toBe(801);
  } finally { gate.release(); await first; await harness.dispose(); }
}, 60_000);

it("keeps disproved work through an outage until bounded evidence is evicted", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const other = store.tasks.createProject({ name: "Other", prefix: "OTH", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "First", status: "in_progress" });
    const bulk = store.tasks.createTask({ projectId: other.id, title: "Bulk", status: "in_progress" });
    store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_first", title: "First", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds: string[] }) => threadIds.map(id => makeThreadResponse({ id, status: "idle" })) as never);
    await readWorkFacts(bb, store, project.id);
    vi.setSystemTime(Date.now() + 1_100);
    harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    const firstFailure = await readWorkFacts(bb, store, project.id);
    expect(firstFailure.verified).toBe(false);
    expect(computeOccupancy(bb.storage.database(), project.id, firstFailure.facts, firstFailure.verified).holders).toEqual([]);
    store.transaction(() => {
      for (let i = 0; i < 4096; i++) store.tasks.upsertTaskThread({ taskId: bulk.id, threadId: `thr_bulk_${i}`, title: "Worker", presetName: "Attached", liveStatus: "working" });
    });
    harness.sdk.stub("threads.list", async ({ threadIds }: { threadIds: string[] }) => threadIds.map(id => makeThreadResponse({ id, status: "idle" })) as never);
    await readWorkFacts(bb, store, other.id);
    harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    const afterEviction = await readWorkFacts(bb, store, project.id);
    expect(afterEviction.verified).toBe(false);
    const after = computeOccupancy(bb.storage.database(), project.id, afterEviction.facts, afterEviction.verified);
    expect(after.holders).toEqual([]);
    expect(after.unresolvedTaskIds).toEqual([task.id]);
  } finally { vi.useRealTimers(); await harness.dispose(); }
}, 60_000);
