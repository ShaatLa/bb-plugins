// @vitest-environment jsdom
import { cleanup, fireEvent, within, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract } from "../../shared/contract";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => { cleanup(); await Promise.all(harnesses.splice(0).map(h => h.dispose())); });

it("renders current state and edits it through updateTask", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "State", prefix: "STA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Current state" });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const section = within(await slot.findByRole("region", { name: "Current state" }));
  expect(section.getByText(/no current state/i)).toBeTruthy();
  fireEvent.click(section.getByRole("button", { name: "Edit" }));
  fireEvent.change(section.getByRole("textbox", { name: "Current state note" }), { target: { value: "Ready for review" } });
  fireEvent.click(section.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(store.tasks.getTask(task.id)?.progressNote).toBe("Ready for review"));
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: project.id });
  await section.findByText("Ready for review");
  expect(section.getByText(/updated .* by You/)).toBeTruthy();
  expect(slot.inspection.rpcCalls).toContainEqual(expect.objectContaining({ method: "updateTask", input: expect.objectContaining({ taskId: task.id, progressNote: "Ready for review" }) }));
  fireEvent.click(section.getByRole("button", { name: "Edit" }));
  fireEvent.change(section.getByRole("textbox"), { target: { value: "Discard" } });
  fireEvent.click(section.getByRole("button", { name: "Cancel" }));
  expect(section.getByText("Ready for review")).toBeTruthy();
});


it("renders the Current state report type", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb); registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "State", prefix: "STA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Current state" });
  bb.storage.database().prepare("UPDATE tasks SET progress_note='Done',progress_kind='ready' WHERE id=?").run(task.id);
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const section = within(await slot.findByRole("region", { name: "Current state" }));
  expect(await section.findByText("READY")).toBeTruthy();
});

it("shows Context Pack versions before current state", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb); registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "State", prefix: "STA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
  const author = { kind: "person", threadId: null, name: "Owner" };
  const pack = { scope: ["src"], files: [{ path: "src/index.ts", mode: "change", contracts: [{ name: "run", consumers: [{ path: "other/use.ts", line: 7 }] }] }], uiComponents: ["Card"], sources: ["source"] };
  await harness.callRpc("saveContextPack", { taskId: task.id, pack, author });
  await harness.callRpc("saveContextPack", { taskId: task.id, pack: { ...pack, scope: ["other"] }, author });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const region = within(await slot.findByRole("region", { name: "Context Pack" }));
  await region.findByText(/1 files/);
  expect(region.getByText(/0 outside scope/)).toBeTruthy();
  const timestamp = region.getByText((_, element) => element?.tagName === "TIME");
  const iso = timestamp.getAttribute("datetime")!;
  expect(timestamp.textContent).toBe(new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }));
  const details = (await region.findByText("Show Context Pack")).parentElement as HTMLDetailsElement;
  expect(details.open).toBe(false);
  fireEvent.change(region.getByRole("combobox", { name: "Context Pack version" }), { target: { value: "1" } });
  expect(region.getByText(/1 outside scope/)).toBeTruthy();
  fireEvent.click(await region.findByText("Show Context Pack"));
  expect(await region.findByText(/other\/use.ts:7 \(outside scope\)/)).toBeTruthy();
  expect(region.getByText("Card")).toBeTruthy();
  fireEvent.change(region.getByRole("combobox", { name: "Context Pack version" }), { target: { value: "2" } });
  await waitFor(() => expect(details.open).toBe(true));
  expect(await region.findByText("Card")).toBeTruthy();
  const state = await slot.findByRole("region", { name: "Current state" });
  expect(slot.getByRole("region", { name: "Context Pack" }).compareDocumentPosition(state) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("shows no Context Pack section on a card without a pack", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb); registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "State", prefix: "STA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  await slot.findByRole("region", { name: "Current state" });
  await waitFor(() => expect(slot.queryByRole("region", { name: "Context Pack" })).toBeNull());
  expect(slot.inspection.rpcCalls).toContainEqual(expect.objectContaining({ method: "listContextPacks" }));
});
