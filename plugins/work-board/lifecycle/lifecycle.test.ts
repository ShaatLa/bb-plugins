import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { createStore } from "../api";
import type { TaskThreadLiveStatus } from "../db";
import { registerLifecycle } from ".";

interface TrackedThreadFixture {
  bb: ReturnType<typeof createFakePluginHost>["bb"];
  harness: ReturnType<typeof createFakePluginHost>["harness"];
  store: ReturnType<typeof createStore>;
  taskId: string;
  taskThreadId: string;
}

function trackedThreadFixture(
  liveStatus: TaskThreadLiveStatus,
  sdkStatus: "idle" | "starting" | "active" | "stopping" | "error",
): TrackedThreadFixture {
  const host = createFakePluginHost({
    pluginId: "work-board",
    sdk: {
      threads: {
        get: async () =>
          makeThreadResponse({
            id: "thr_worker",
            title: "Lifecycle worker",
            status: sdkStatus,
          }),
      },
    },
  });
  const store = createStore(host.bb);
  const project = store.tasks.createProject({
    name: "Tasks plugin",
    prefix: "TASK",
    color: "blue",
  });
  const task = store.tasks.createTask({
    projectId: project.id,
    title: "Track lifecycle",
  });
  const taskThread = store.tasks.upsertTaskThread({
    taskId: task.id,
    threadId: "thr_worker",
    presetName: "GPT-5.6 · high",
    title: "Lifecycle worker",
    liveStatus,
  });

  return {
    ...host,
    store,
    taskId: task.id,
    taskThreadId: taskThread.id,
  };
}

describe("task thread lifecycle", () => {
  it("releases a closed card's thread when it starts new work, but keeps one that works across the close until its turn ends", async () => {
    // The startup snapshot reports the thread idle, so the next turn starts after the card was closed.
    const fixture = trackedThreadFixture("idle", "idle");
    await registerLifecycle(fixture.bb, fixture.store);
    const key = fixture.store.tasks.getTask(fixture.taskId)!.key;
    fixture.store.tasks.updateTask(fixture.taskId, { status: "done" });
    await fixture.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_worker", status: "active" }) });
    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)).toBeFalsy();
    expect(fixture.store.tasks.listComments(fixture.taskId).map((comment) => comment.body)).toContain(`Thread detached (automatic): @thread:thr_worker started new work after ${key} was closed`);

    const working = trackedThreadFixture("working", "active");
    await registerLifecycle(working.bb, working.store);
    working.store.tasks.updateTask(working.taskId, { status: "canceled" });
    await working.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_worker", status: "active" }) });
    expect(working.store.tasks.getTaskThread(working.taskThreadId)?.liveStatus).toBe("working");
    await working.harness.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "thr_worker", status: "idle" }), lastAssistantText: null });
    expect(working.store.tasks.getTaskThread(working.taskThreadId)).toBeFalsy();
    expect(working.store.tasks.listComments(working.taskId).map((comment) => comment.body)).toContain("Thread detached (automatic): @thread:thr_worker finished its turn after TASK-1 was closed; not archived: new turn after close");

    const open = trackedThreadFixture("idle", "active");
    await registerLifecycle(open.bb, open.store);
    await open.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_worker", status: "active" }) });
    expect(open.store.tasks.getTaskThread(open.taskThreadId)?.liveStatus).toBe("working");
    await Promise.all([fixture.harness.dispose(), working.harness.dispose(), open.harness.dispose()]);
  });

  it("does not overwrite a newer lifecycle event with a delayed startup snapshot", async () => {
    const fixture = trackedThreadFixture("idle", "idle");
    let resolve!: (thread: ReturnType<typeof makeThreadResponse>) => void;
    fixture.harness.sdk.stub("threads.get", () => new Promise((done) => { resolve = done; }));
    const startup = registerLifecycle(fixture.bb, fixture.store);
    await fixture.harness.emitThreadEvent("thread.active", { thread: makeThreadResponse({ id: "thr_worker", status: "active" }) });
    resolve(makeThreadResponse({ id: "thr_worker", status: "idle" }));
    await startup;
    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("working");
    await fixture.harness.dispose();
  });
  it("reads a shared thread once and reconciles every linked task", async () => {
    const fixture = trackedThreadFixture("working", "idle");
    const first = fixture.store.tasks.getTask(fixture.taskId)!;
    const second = fixture.store.tasks.createTask({ projectId: first.projectId, title: "Second" });
    const link = fixture.store.tasks.upsertTaskThread({ taskId: second.id, threadId: "thr_worker", presetName: "Attached", title: "Worker", liveStatus: "working" });

    await registerLifecycle(fixture.bb, fixture.store);

    expect(fixture.harness.sdk.callsTo("threads.get")).toHaveLength(1);
    expect(fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus).toBe("idle");
    expect(fixture.store.tasks.getTaskThread(link.id)?.liveStatus).toBe("idle");
    await fixture.harness.dispose();
  });
  it("reconciles each non-terminal task thread once during startup", async () => {
    const fixture = trackedThreadFixture("working", "active");

    await registerLifecycle(fixture.bb, fixture.store);

    expect(fixture.harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_worker" }],
    ]);

    await fixture.harness.dispose();
  });

  it("moves a working thread to completed, comments, and publishes", async () => {
    const fixture = trackedThreadFixture("working", "active");
    await registerLifecycle(fixture.bb, fixture.store);

    await fixture.harness.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({
        id: "thr_worker",
        title: "Lifecycle worker",
        deletedAt: Date.now(),
      }),
    });
    await fixture.harness.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_worker", deletedAt: Date.now() }),
    });

    expect(
      fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus,
    ).toBe("completed");
    expect(fixture.store.tasks.listComments(fixture.taskId)).toContainEqual(
      expect.objectContaining({
        kind: "system",
        authorName: "Work Board",
        presetName: "GPT-5.6 · high",
        threadId: "thr_worker",
        body: 'Thread "Lifecycle worker" completed — final message posted · thr_worker',
      }),
    );
    expect(fixture.store.tasks.listComments(fixture.taskId)).toHaveLength(1);
    expect(fixture.harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: fixture.taskId } },
      { channel: "comments:changed", payload: { taskId: fixture.taskId } },
    ]);

    await fixture.harness.dispose();
  });

  it("recovers a failed thread without recording failure as terminal", async () => {
    const fixture = trackedThreadFixture("working", "active");
    await registerLifecycle(fixture.bb, fixture.store);

    await fixture.harness.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({
        id: "thr_worker",
        title: "Lifecycle worker",
        status: "error",
      }),
      error: "provider exited",
    });

    expect(
      fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus,
    ).toBe("failed");
    const commentsAfterFailure = fixture.store.tasks.listComments(
      fixture.taskId,
    );
    expect(commentsAfterFailure).toContainEqual(
      expect.objectContaining({
        kind: "system",
        body: 'Thread "Lifecycle worker" failed · thr_worker',
      }),
    );
    expect(fixture.harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: fixture.taskId } },
      { channel: "comments:changed", payload: { taskId: fixture.taskId } },
    ]);

    await fixture.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_worker",
        title: "Lifecycle worker",
        status: "active",
      }),
    });
    expect(
      fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus,
    ).toBe("working");
    expect(fixture.store.tasks.listComments(fixture.taskId)).toEqual(
      commentsAfterFailure,
    );

    await fixture.harness.dispose();
  });

  it("records a repeated failure once per task and publishes comments only when written", async () => {
    const fixture = trackedThreadFixture("working", "active");
    const second = fixture.store.tasks.createTask({
      projectId: fixture.store.tasks.getTask(fixture.taskId)!.projectId,
      title: "Second",
    });
    fixture.store.tasks.upsertTaskThread({
      taskId: second.id, threadId: "thr_worker", presetName: "Attached",
      title: "Lifecycle worker", liveStatus: "working",
    });
    await registerLifecycle(fixture.bb, fixture.store);
    const emit = (type: "thread.failed" | "thread.active", status: "error" | "active") =>
      fixture.harness.emitThreadEvent(type, {
        thread: makeThreadResponse({ id: "thr_worker", title: "Lifecycle worker", status }),
        ...(type === "thread.failed" ? { error: "boom" } : {}),
      } as never);
    const failedCount = (taskId: string) =>
      fixture.store.tasks.listComments(taskId).filter((c) => c.body.endsWith("failed · thr_worker")).length;

    for (let i = 0; i < 5; i++) {
      await emit("thread.failed", "error");
      await emit("thread.active", "active");
    }

    expect(failedCount(fixture.taskId)).toBe(1);
    expect(failedCount(second.id)).toBe(1);
    const comments = fixture.harness.realtimeSignals.filter((s) => s.channel === "comments:changed");
    expect(comments).toHaveLength(2); // first failure only, one per task
    const threads = fixture.harness.realtimeSignals.filter((s) => s.channel === "threads:changed");
    expect(threads).toHaveLength(2 * 10); // every visible status flip still publishes
    await fixture.harness.dispose();
  });

  it("logs one reconcile warning per sweep with a count", async () => {
    const host = createFakePluginHost({
      pluginId: "work-board",
      sdk: { threads: { get: async () => { throw new Error("stale API handle"); } } },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({ name: "P", prefix: "TASK", color: "blue" });
    for (let i = 0; i < 6; i++) {
      const task = store.tasks.createTask({ projectId: project.id, title: `T${i}` });
      store.tasks.upsertTaskThread({
        taskId: task.id, threadId: `thr_other${i}`, presetName: "P", title: "O", liveStatus: "working",
      });
    }
    const warn = vi.spyOn(host.bb.log, "warn");

    await registerLifecycle(host.bb, store);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Could not reconcile 6 task thread(s): stale API handle");
    await host.harness.dispose();
  });

  it("reconciles a stale non-terminal row on load", async () => {
    const fixture = trackedThreadFixture("starting", "idle");

    await registerLifecycle(fixture.bb, fixture.store);

    expect(fixture.harness.sdk.callsTo("threads.get")).toEqual([
      [{ threadId: "thr_worker" }],
    ]);
    expect(
      fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus,
    ).toBe("idle");
    expect(fixture.harness.realtimeSignals).toEqual([
      { channel: "threads:changed", payload: { taskId: fixture.taskId } },
    ]);

    await fixture.harness.dispose();
  });

  it("registers all lifecycle listeners before startup reconciliation", async () => {
    let handlersAtFirstRead:
      | ReturnType<
          typeof createFakePluginHost
        >["harness"]["registrations"]["threadEventHandlers"]
      | undefined;
    const host = createFakePluginHost({
      pluginId: "work-board",
      sdk: {
        threads: {
          get: async () => {
            handlersAtFirstRead =
              host.harness.registrations.threadEventHandlers;
            return makeThreadResponse({
              id: "thr_fast",
              status: "starting",
            });
          },
        },
      },
    });
    const store = createStore(host.bb);
    const project = store.tasks.createProject({
      name: "Fast lifecycle",
      prefix: "FAST",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Catch active",
    });
    const tracked = store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: "thr_fast",
      presetName: "Default",
      title: "Fast worker",
      liveStatus: "starting",
    });

    await registerLifecycle(host.bb, store);

    expect(handlersAtFirstRead).toMatchObject({
      "thread.created": 1,
      "thread.active": 1,
      "thread.idle": 1,
      "thread.failed": 1,
      "thread.deleted": 1,
      "interaction.pending": 0,
      "message.queued": 0,
      "message.dispatched": 0,
      "turn.failed": 0,
      "message.cancelled": 0,
      "thread.unarchived": 1,
    });
    expect(host.harness.sdk.callsTo("threads.get")).toHaveLength(1);
    expect(store.tasks.getTaskThread(tracked.id)?.liveStatus).toBe("starting");

    await host.harness.dispose();
  });

  it("moves a starting thread to working from thread.active without an SDK subscription", async () => {
    const fixture = trackedThreadFixture("starting", "starting");
    await registerLifecycle(fixture.bb, fixture.store);

    await fixture.harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_worker",
        title: "Lifecycle worker",
        status: "active",
      }),
    });

    expect(
      fixture.store.tasks.getTaskThread(fixture.taskThreadId)?.liveStatus,
    ).toBe("working");
    expect(fixture.harness.sdk.callsTo("threads.get")).toHaveLength(1);
    expect(fixture.harness.sdk.callsTo("subscribe")).toEqual([]);

    await fixture.harness.dispose();
  });
});
