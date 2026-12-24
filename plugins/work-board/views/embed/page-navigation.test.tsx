// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract } from "../../shared/contract";
import { navTab } from "../../test-fixtures.js";
import { setupPlanHost } from "../plan/test-setup";

vi.unmock("../../shell/task-keys"); // card keys in plan text become links
window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
const media = (compact: boolean) => (query: string) => ({ matches: compact && query === "(max-width: 767px)", media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
window.matchMedia = media(false);
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  window.matchMedia = media(false);
  window.localStorage.clear();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

const panelOptions = () => ({
  experimental_panel: { openTab: () => true, closeTab: () => true },
  experimental_panelTabs: { open: true, selectedKey: null, tabs: [] },
});

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  const first = store.tasks.createTask({ projectId: project.id, title: "First card", status: "todo" });
  const child = store.tasks.createTask({ projectId: project.id, title: "Child card", status: "todo", parentTaskId: first.id });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
  const sdk = { threads: { list: async () => [] } };
  return { project, first, child, options: { rpc, sdk } };
}

describe.each(["board", "list"] as const)("a card picked in the %s", (view) => {
  async function open(panel: ReturnType<typeof panelOptions>, click: MouseEventInit = {}) {
    const { project, first, options } = setup();
    const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=${view}` }, { ...options, ...panel });
    const title = await slot.findByText(first.title);
    fireEvent.click(view === "board" ? title : slot.getByRole("button", { name: `Open ${first.key}: ${first.title}` }), click);
    return { slot, key: first.key };
  }

  it("opens in the main view when the side panel is open", async () => {
    const { slot, key } = await open(panelOptions());
    expect(slot.experimental_panelCalls).toEqual([]);
    expect(slot.navigateCalls).toMatchObject([{ method: "toPluginPanel", options: { subPath: `task/${key}` } }]);
  });
});

it("opens a queued card in the main view with the side panel open", async () => {
  const { project, first, options } = setup();
  const entry = { taskId: first.id, key: first.key, title: first.title, status: "todo", position: 1, threadId: null, addedBy: "owner", addedAt: "2026-01-01T00:00:00.000Z" };
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=board` }, { ...options, rpc: { ...options.rpc, projectQueueList: () => ({ entries: [entry] }) }, ...panelOptions() });
  fireEvent.pointerDown(await slot.findByRole("button", { name: new RegExp(`Queue: .*${first.key}`) }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: new RegExp(first.key) }));
  await waitFor(() => expect(slot.navigateCalls).toMatchObject([{ method: "toPluginPanel", options: { subPath: `task/${first.key}` } }]));
  expect(slot.experimental_panelCalls).toEqual([]);
});

describe("the page Plan tab with the side panel open", () => {
  async function openPlan(body: string) {
    const host = setupPlanHost(harnesses);
    host.store.tasks.createTask({ projectId: host.project.id, title: "Linked card" });
    await host.save({ baseVersion: 0, body });
    const tab = navTab(app, "plan");
    return renderSlot({ ...tab, component: tab.component as never }, { subPath: "", params: { taskKey: "EXA-1" } } as never, { rpc: host.rpc, ...panelOptions() });
  }

  it("opens the task in the main view", async () => {
    const slot = await openPlan("# Plan");
    fireEvent.keyDown(await slot.findByRole("button", { name: "Plan actions" }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Open task" }));
    expect(slot.experimental_panelCalls).toEqual([]);
    expect(slot.navigateCalls).toMatchObject([{ method: "toPluginPanel", options: { subPath: "task/EXA-1" } }]);
  });

  it("opens a linked card in the main view", async () => {
    const slot = await openPlan("See EXA-2.");
    const link = await waitFor(() => {
      const found = slot.container.querySelector('a[data-task-key="EXA-2"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const { view } = (link.closest(".ProseMirror") as unknown as { editor: { view: any } }).editor;
    const event = new MouseEvent("click", { button: 0, cancelable: true });
    Object.defineProperty(event, "target", { value: link });
    view.someProp("handleClick", (handle: (view: unknown, pos: number, event: MouseEvent) => unknown) => handle(view, 1, event));
    expect(slot.experimental_panelCalls).toEqual([]);
    expect(slot.navigateCalls).toMatchObject([{ method: "toPluginPanel", options: { subPath: "task/EXA-2" } }]);
  });
});
