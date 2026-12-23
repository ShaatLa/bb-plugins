import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createStore } from ".";
import { tasksRpcContract } from "../shared/contract";
import plugin from "../server";

const hosts: ReturnType<typeof createFakePluginHost>[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((host) => host.harness.dispose()));
});
function clock(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

async function setup() {
  const host = createFakePluginHost({ pluginId: "work-board" });
  hosts.push(host);
  await plugin(host.bb);
  const store = createStore(host.bb);
  const project = store.tasks.createProject({ name: "Health", prefix: "HLT", color: "blue" });
  const meta = async (taskId: string) =>
    tasksRpcContract.listTaskCardMeta.output.parse(await host.harness.callRpc("listTaskCardMeta", { taskIds: [taskId] })).metadata[0]!;
  return { ...host, store, project, meta };
}

it("derives failed state from stored links", async () => {
  const f = await setup();
  clock("2026-10-28T08:00:00.000Z");
  const task = f.store.tasks.createTask({ projectId: f.project.id, title: "Work", status: "in_progress" });
  const link = f.store.tasks.upsertTaskThread({ taskId: task.id, threadId: "thr_worker", presetName: "p", title: "Worker", liveStatus: "idle" });
  expect((await f.meta(task.id)).threadHealth).toEqual({ failed: [] });

  f.store.tasks.updateTaskThreadStatus(link.id, "failed");
  expect((await f.meta(task.id)).threadHealth).toEqual({ failed: [{ threadId: "thr_worker", title: "Worker", failedAt: expect.any(String) }] });
  f.store.tasks.updateTaskThreadStatus(link.id, "working");
  expect((await f.meta(task.id)).threadHealth.failed).toEqual([]);
  f.store.tasks.deleteTaskThread(link.id);
  expect((await f.meta(task.id)).threadHealth).toEqual({ failed: [] });
});
