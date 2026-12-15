import { expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore } from "../api";
import { registerLifecycle } from "../lifecycle";
import { computeOccupancy, readWorkFacts } from "./occupancy";
import { capacityCandidates, checkCapacityCandidates } from "../attention/capacity-wait";

it.each(["idle", "error"] as const)("occupancy sampling preserves the lifecycle %s transition", async (kind) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Worker", status: "in_progress" });
    const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "thr_worker", status: "active" }));
    await registerLifecycle(bb, store);
    if (kind === "idle") store.tasks.updateTask(task.id, { status: "done" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_worker", status: kind })] as never);
    await readWorkFacts(bb, store, project.id);
    if (kind === "idle") {
      await harness.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_worker", status: "idle" }), lastAssistantText: null });
      expect(store.tasks.getTaskThread(link.id)).toBeUndefined();
      expect(store.tasks.listComments(task.id).some(comment => comment.body.includes("finished its turn"))).toBe(true);
    } else {
      await harness.emitThreadEvent("thread.failed", { thread: makeThreadResponse({ id: "thr_worker", status: "error" }), error: null });
      expect(store.tasks.getTaskThread(link.id)?.liveStatus).toBe("failed");
      expect(store.tasks.listComments(task.id).some(comment => comment.body.includes("failed"))).toBe(true);
    }
  } finally { await harness.dispose(); }
});

it("keeps capacity-wait starting unchanged across occupancy and capacity sampling", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Wait", status: "in_progress" });
    const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_wait", title: "Wait", presetName: "Attached", liveStatus: "starting" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_wait", status: "pending", queuedWork: "waiting" } as never)] as never);
    harness.sdk.stub("threads.queuedMessages.list", async () => [{ state: "waiting", waitingOn: { kind: "plugin", pluginId: "concurrency-limit", reason: "full" } }] as never);
    const facts = await readWorkFacts(bb, store, project.id);
    expect(store.tasks.getTaskThread(link.id)?.liveStatus).toBe("starting");
    await checkCapacityCandidates(bb, store.tasks, capacityCandidates(bb, project.id), true);
    expect(store.tasks.getTaskThread(link.id)?.liveStatus).toBe("starting");
    expect(computeOccupancy(bb.storage.database(), project.id, facts.facts, facts.verified).holders).toEqual([]);
  } finally { await harness.dispose(); }
});

it("invalidates an idle sample on a same-status active event before a complete failure", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    await registerLifecycle(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Worker", status: "in_progress" });
    const link = store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", title: "Worker", presetName: "Attached", liveStatus: "working" });
    harness.sdk.stub("threads.list", async () => [makeThreadResponse({ id: "thr_worker", status: "idle" })] as never);
    const first = await readWorkFacts(bb, store, project.id);
    expect(computeOccupancy(bb.storage.database(), project.id, first.facts, first.verified).holders).toEqual([]);
    await harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_worker", status: "active" }) });
    expect(store.tasks.getTaskThread(link.id)?.liveStatus).toBe("working");
    harness.sdk.stub("threads.list", async () => { throw new Error("offline"); });
    const failed = await readWorkFacts(bb, store, project.id);
    expect(failed.verified).toBe(false);
    const result = computeOccupancy(bb.storage.database(), project.id, failed.facts, failed.verified);
    expect(result.holders).toEqual([]);
    expect(result.unresolvedTaskIds).toEqual([task.id]);
  } finally { await harness.dispose(); }
});
