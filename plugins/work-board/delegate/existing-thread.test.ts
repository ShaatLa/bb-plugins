import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { createStore } from "../api";
import { registerDelegation } from ".";
import { registerTasksCli } from "../cli";
import { getWorkflowPolicy } from "../shared/workflow-policy";
import { writeLimit } from "../active-limit/store";

describe("dispatch to an existing thread", () => {
  it("keeps a successful send and attachment when the workflow changes during send", async () => {
    let changeWorkflow = () => {};
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: {
      get: async () => makeThreadResponse({ id: "thr_existing", title: "Worker", status: "active" }),
      send: async () => { changeWorkflow(); return {}; },
    } } });
    try {
      const store = createStore(bb);
      const project = store.tasks.createProject({ name: "Project", prefix: "EXA", color: "blue" });
      store.tasks.updateProject(project.id, { dodEnabled: "on" });
      writeLimit(bb.storage.database(), project.id, 3, 0);
      harness.sdk.stub("threads.list", async () => []);
      const task = store.tasks.createTask({ projectId: project.id, title: "Task", status: "todo", dodItems: ["finish"] });
      changeWorkflow = () => { store.tasks.updateProject(project.id, { workflowPolicy: { ...getWorkflowPolicy(project), closedStatuses: ["in_progress", "done", "canceled"] } }); };
      registerDelegation(bb, store);
      await harness.callRpc("delegateToThread", { taskId: task.id, threadId: "thr_existing" });
      expect(store.tasks.getTask(task.id)?.status).toBe("todo");
      expect(store.tasks.listTaskThreads(task.id)).toHaveLength(1);
      expect(store.tasks.listComments(task.id).some(comment => comment.body.includes("Automatic status move skipped") && comment.body.includes("finish"))).toBe(true);
      expect(bb.storage.database().prepare("SELECT state,thread_id FROM active_card_reservations WHERE task_id=?").all(task.id)).toEqual([{ state: "attached", thread_id: "thr_existing" }]);
      expect(bb.storage.database().prepare("SELECT * FROM task_closures WHERE task_id=?").all(task.id)).toHaveLength(0);
      expect(harness.realtimeSignals.map(signal => signal.channel)).toEqual(expect.arrayContaining(["threads:changed", "tasks:changed", "comments:changed"]));
      expect(JSON.stringify(harness.sdk.callsTo("threads.send"))).toContain("Automatic status move skipped");
    } finally { await harness.dispose(); }
  });
  it.each(["active", "idle"] as const)("sends context to a %s thread without a preset or linked project", async (status) => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: { threads: {
        get: async () => makeThreadResponse({ id: "thr_existing", title: "Current work", status }),
        send: async () => ({}),
      } },
    });
    try {
      const store = createStore(bb);
      const project = store.tasks.createProject({ name: "Personal", prefix: "TSK", color: "blue" });
      const task = store.tasks.createTask({ projectId: project.id, title: "Fix queue", description: "Keep current settings", status: "todo" });
      registerDelegation(bb, store);
      registerTasksCli(bb, store, { name: "Work Board", version: "test" });
      const result = await harness.runCli(["dispatch", task.key, "--thread", "thr_existing", "--instructions", "Verify the result", "--json"]);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).threadId).toBe("thr_existing");
      expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);
      expect(harness.sdk.callsTo("threads.send")).toEqual([[{
        threadId: "thr_existing",
        mode: "queue-if-active",
        input: [{ type: "text", text: expect.stringContaining("Keep current settings"), mentions: [] }],
      }]]);
      const sent = JSON.stringify(harness.sdk.callsTo("threads.send"));
      expect(sent).toContain("Verify the result");
      expect(sent).toContain("Report-back contract");
      expect(store.tasks.getTask(task.id)?.status).toBe("in_progress");
      expect(store.tasks.listTaskThreads(task.id)).toEqual([expect.objectContaining({ threadId: "thr_existing", title: "Current work" })]);
      expect(store.tasks.listComments(task.id).map((comment) => [comment.authorName, comment.body])).toEqual([
        ["Work Board", "Status changed to In Progress by Work Board (dispatched to an existing thread)"],
        ["Work Board", expect.stringContaining("Dispatched to existing thread")],
      ]);
      expect(harness.realtimeSignals.map((event) => event.channel)).toEqual(["threads:changed", "tasks:changed", "comments:changed"]);
      for (const [args, message] of [[[], "--thread"], [["--preset", "worker", "--thread", "thr_existing"], "Agent presets were removed"]] as const) {
        const invalid = await harness.runCli(["dispatch", task.key, ...args]);
        expect(invalid.exitCode).toBe(1);
        expect(invalid.stderr).toContain(message);
      }
      await expect(harness.callRpc("delegate", { taskId: task.id, presetId: "01J00000000000000000000003" })).rejects.toThrow("bb work-board start KEY");
      expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);
    } finally { await harness.dispose(); }
  });

  it.each(["send failed", "archived", "deleted", "stopping"])("leaves task records unchanged when %s", async (failure) => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "work-board",
      sdk: { threads: {
        get: async () => makeThreadResponse({ id: "thr_existing", archivedAt: failure === "archived" ? 1 : null, deletedAt: failure === "deleted" ? 1 : null, status: failure === "stopping" ? "stopping" : "active" }),
        send: async () => { throw new Error("send failed"); },
      } },
    });
    try {
      const store = createStore(bb);
      const project = store.tasks.createProject({ name: "Personal", prefix: "TSK", color: "blue" });
      const task = store.tasks.createTask({ projectId: project.id, title: "Keep task", status: "todo" });
      registerDelegation(bb, store);
      await expect(harness.callRpc("delegateToThread", { taskId: task.id, threadId: "thr_existing" })).rejects.toThrow();
      expect(store.tasks.getTask(task.id)?.status).toBe("todo");
      expect(store.tasks.listTaskThreads(task.id)).toEqual([]);
      expect(store.tasks.listComments(task.id)).toEqual([]);
      expect(harness.sdk.callsTo("threads.send")).toHaveLength(failure === "send failed" ? 1 : 0);
    } finally { await harness.dispose(); }
  });
});
