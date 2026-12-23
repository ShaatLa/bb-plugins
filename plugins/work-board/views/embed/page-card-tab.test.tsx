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

const cardTab = { id: "task-detail", context: { kind: "nav-panel", panelId: "work-board" }, availability: "action" } as const;
const openCall = (taskKey: string) => ({ method: "openTab", options: { tab: cardTab, params: { taskKey }, title: taskKey } });
const shownCard = (taskKey: string) => ({ key: `tab-${taskKey}`, title: taskKey, status: null, closable: true, detail: { kind: "plugin" as const, pluginId: "work-board", tab: cardTab, params: { taskKey } } });
const panelOptions = (open: boolean, shown: string[] = []) => ({
  experimental_panel: { openTab: () => true, closeTab: () => true },
  experimental_panelTabs: { open, selectedKey: null, tabs: shown.map(shownCard) },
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

  it("opens in the open side panel and leaves the main view", async () => {
    const { slot, key } = await open(panelOptions(true));
    expect(slot.experimental_panelCalls).toEqual([openCall(key)]);
    expect(slot.navigateCalls).toEqual([]);
  });

  it("replaces the card tab already there", async () => {
    const { slot, key } = await open(panelOptions(true, ["EXA-9"]));
    expect(slot.experimental_panelCalls).toEqual([openCall(key), { method: "closeTab", key: "tab-EXA-9" }]);
  });

  it.each([
    ["the panel is closed", false, {}, false],
    ["a modifier key is held", true, { metaKey: true }, false],
    ["the panel covers a compact viewport", true, {}, true],
  ])("opens in the main view when %s", async (_name, panelOpen, click, compact) => {
    window.matchMedia = media(compact);
    const { slot, key } = await open(panelOptions(panelOpen), click);
    expect(slot.experimental_panelCalls).toEqual([]);
    expect(slot.navigateCalls).toMatchObject([{ method: "toPluginPanel", options: { subPath: `task/${key}` } }]);
  });
});

it("opens a queued card in the open side panel", async () => {
  const { project, first, options } = setup();
  const entry = { taskId: first.id, key: first.key, title: first.title, status: "todo", position: 1, threadId: null, addedBy: "owner", addedAt: "2026-01-01T00:00:00.000Z" };
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=board` }, { ...options, rpc: { ...options.rpc, projectQueueList: () => ({ entries: [entry] }) }, ...panelOptions(true) });
  fireEvent.pointerDown(await slot.findByRole("button", { name: new RegExp(`Queue: .*${first.key}`) }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: new RegExp(first.key) }));
  await waitFor(() => expect(slot.experimental_panelCalls).toEqual([openCall(first.key)]));
  expect(slot.navigateCalls).toEqual([]);
});

it("opens a queued card in the main view on a modifier click", async () => {
  const { project, first, options } = setup();
  const entry = { taskId: first.id, key: first.key, title: first.title, status: "todo", position: 1, threadId: null, addedBy: "owner", addedAt: "2026-01-01T00:00:00.000Z" };
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=board` }, { ...options, rpc: { ...options.rpc, projectQueueList: () => ({ entries: [entry] }) }, ...panelOptions(true) });
  fireEvent.pointerDown(await slot.findByRole("button", { name: new RegExp(`Queue: .*${first.key}`) }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: new RegExp(first.key) }), { metaKey: true });
  await waitFor(() => expect(slot.navigateCalls).toMatchObject([{ method: "toPluginPanel", options: { subPath: `task/${first.key}` } }]));
  expect(slot.experimental_panelCalls).toEqual([]);
});

describe("the page Plan tab beside a Task tab showing another card", () => {
  async function openPlan(body: string) {
    const host = setupPlanHost(harnesses);
    host.store.tasks.createTask({ projectId: host.project.id, title: "Linked card" });
    await host.save({ baseVersion: 0, body });
    const tab = navTab(app, "plan");
    return renderSlot({ ...tab, component: tab.component as never }, { subPath: "", params: { taskKey: "EXA-1" } } as never, { rpc: host.rpc, ...panelOptions(true, ["EXA-9"]) });
  }
  const replaced = (taskKey: string) => [openCall(taskKey), { method: "closeTab", key: "tab-EXA-9" }];

  it("replaces it from Open task", async () => {
    const slot = await openPlan("# Plan");
    fireEvent.keyDown(await slot.findByRole("button", { name: "Plan actions" }), { key: "Enter" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Open task" }));
    expect(slot.experimental_panelCalls).toEqual(replaced("EXA-1"));
    expect(slot.navigateCalls).toEqual([]);
  });

  it("replaces it from a card key in the plan", async () => {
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
    expect(slot.experimental_panelCalls).toEqual(replaced("EXA-2"));
    expect(slot.navigateCalls).toEqual([]);
  });
});

it("keeps a sub-task picked in the panel card in the same tab", async () => {
  const { first, child, options } = setup();
  const tab = navTab(app, "task-detail");
  const slot = renderSlot({ ...tab, component: tab.component as never }, { subPath: "", params: { taskKey: first.key } } as never, { ...options, ...panelOptions(true, [first.key]) });
  fireEvent.click((await slot.findByText(child.title)).closest("button")!);
  expect(slot.experimental_panelCalls).toEqual([openCall(child.key), { method: "closeTab", key: `tab-${first.key}` }]);
  expect(slot.navigateCalls).toEqual([]);
});

it("closes only the card tab from Close task", async () => {
  const { first, child, options } = setup();
  const tab = navTab(app, "task-detail");
  const slot = renderSlot({ ...tab, component: tab.component as never }, { subPath: "", params: { taskKey: first.key } } as never, { ...options, ...panelOptions(true, ["EXA-9", first.key]) });
  await slot.findByText(child.title); // the loaded card replaces the loading header and its button
  fireEvent.click(slot.getByRole("button", { name: "Close task" }));
  expect(slot.experimental_panelCalls).toEqual([{ method: "closeTab", key: `tab-${first.key}` }]);
});
