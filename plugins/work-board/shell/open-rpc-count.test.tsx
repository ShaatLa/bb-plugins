// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../api";
import { tasksRpcContract } from "../shared/contract";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
const app = await loadPluginApp(() => import("../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

const QUIET_MS = 300;

/** Opens a page of a project with a few cards and counts what the page asks the server for while it opens. */
async function openAndCount(subPath: (projectId: string, taskKey: string) => string) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Open work", status: "todo" });
  store.tasks.createTask({ projectId: project.id, title: "More work", status: "todo" });
  const calls: { method: string; key: string }[] = [];
  let pending = 0;
  let lastCallAt = Date.now();
  // A server answers in milliseconds, not instantly: components that mount together overlap on the same read.
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, async (input: unknown) => {
    calls.push({ method, key: JSON.stringify([method, input]) });
    lastCallAt = Date.now();
    pending++;
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return await harness.callRpc(method, input);
    } finally {
      pending--;
      lastCallAt = Date.now();
    }
  }]));
  const sdk = { threads: { get: async () => makeThreadResponse({ id: "thr_example", projectId: "proj_example" }), list: async () => [] } };
  const slot = renderSlot(app.navPanels[0]!, { subPath: subPath(project.id, task.key) }, { rpc, sdk, experimental_panel: { openTab: () => true } });
  await slot.findAllByText("Open work");
  // The open is over when nothing is in flight and nothing has been asked or answered for a quiet period: later reads wait for earlier ones.
  const deadline = Date.now() + 15_000;
  while (pending > 0 || Date.now() - lastCallAt < QUIET_MS) {
    if (Date.now() > deadline) throw new Error(`the open did not settle: ${pending} reads pending`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return calls;
}

const sameReads = (calls: { method: string; key: string }[]) => {
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.key, (counts.get(call.key) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([key, count]) => `${count}x ${key}`);
};

it.each([
  // The board asks for the queue once: the board and its header menu share one read. A task opened without a queue asks for none.
  ["board", (projectId: string) => `${projectId}?view=board`, 1],
  ["task panel", (_projectId: string, taskKey: string) => `task/${taskKey}`, 0],
])("opening the %s asks for each read once", async (_name, subPath, queueReads) => {
  const calls = await openAndCount(subPath);
  expect(calls.filter((call) => call.method === "projectQueueList").length).toBe(queueReads);
  // A task list is read once per query.
  expect(sameReads(calls.filter((call) => call.method === "projectQueueList" || call.method === "listTasks"))).toEqual([]);
});
