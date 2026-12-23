// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract } from "../../shared/contract";
import { createDependencyStore } from "../../dependencies/store";
import { DEFAULT_TASK_STATUSES } from "../../shared/statuses";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => { cleanup(); localStorage.clear(); await Promise.all(harnesses.splice(0).map(h => h.dispose())); });
function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Dependencies", prefix: "DEP", color: "blue" });
  const a = store.tasks.createTask({ projectId: project.id, title: "Predecessor" });
  const b = store.tasks.createTask({ projectId: project.id, title: "Dependent" });
  const dependencies = createDependencyStore(bb.storage.database(), store.tasks);
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  return { bb, harness, store, project, a, b, dependencies, rpc };
}

it("lets the owner add, inspect, open and remove dependencies inside the task", async () => {
  const h = setup();
  h.store.tasks.updateProject(h.project.id, { statuses: DEFAULT_TASK_STATUSES.map(status => status.id === "in_review" ? { ...status, name: "Ready for QA", icon: "testing", color: "palevioletred" } : status) });
  h.store.tasks.updateTask(h.a.id, { status: "in_review" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${h.b.key}` }, { rpc: h.rpc });
  const section = await slot.findByRole("region", { name: "Task dependencies" });
  fireEvent.click(within(section).getByRole("button", { name: "Add linked task" }));
  fireEvent.click(await slot.findByRole("radio", { name: "Blocked by" }));
  fireEvent.click(await slot.findByRole("option", { name: new RegExp(h.a.key) }));
  await within(section).findByText("Blocked");
  expect(h.dependencies.list(h.b.id).blockedBy[0]?.id).toBe(h.a.id);
  const dependencyLink = within(section).getByRole("button", { name: `Ready for QA ${h.a.key} · Predecessor` });
  const status = within(dependencyLink).getByText("Ready for QA");
  const icon = dependencyLink.querySelector('[data-status-glyph="testing"]')!;
  expect(icon).toBeTruthy();
  expect(icon.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(status.compareDocumentPosition(within(dependencyLink).getByText(new RegExp(h.a.key))) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(dependencyLink.querySelectorAll("[data-status-icon]")).toHaveLength(1);
  expect(within(section).queryByText("Waiting for Done")).toBeNull();
  expect(within(section).getByText(/predecessors.*Done.*still allowed/i)).toBeTruthy();
  fireEvent.click(within(section).getByRole("button", { name: `Remove dependency on ${h.a.key}` }));
  await waitFor(() => expect(h.dependencies.list(h.b.id).blockedBy).toHaveLength(0));
  await waitFor(() => expect(within(section).queryByText("Blocked")).toBeNull());
  fireEvent.click(within(section).getByRole("button", { name: "Add linked task" }));
  fireEvent.click(await slot.findByRole("radio", { name: "Blocks" }));
  fireEvent.click(await slot.findByRole("option", { name: new RegExp(h.a.key) }));
  await waitFor(() => expect(h.dependencies.list(h.a.id).blockedBy[0]?.id).toBe(h.b.id));
  expect(within(section).getByText("Blocks")).toBeTruthy();
  fireEvent.click(within(section).getByRole("button", { name: "Add linked task" }));
  expect((await slot.findByRole("radio", { name: "Related" })).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(await slot.findByRole("option", { name: new RegExp(h.a.key) }));
  await waitFor(() => expect(h.dependencies.list(h.b.id).related[0]?.id).toBe(h.a.id));
  expect(within(section).getAllByRole("button", { name: new RegExp(`${h.a.key} · Predecessor`) })).toHaveLength(2);
  fireEvent.click(within(section).getByRole("button", { name: `Remove related link to ${h.a.key}` }));
  await waitFor(() => expect(h.dependencies.list(h.b.id).related).toHaveLength(0));
  await waitFor(() => expect(h.dependencies.list(h.a.id).blockedBy[0]?.id).toBe(h.b.id));
  expect(within(section).getByText("Ready for QA")).toBeTruthy();
  expect(within(section).queryByText("Dependent task")).toBeNull();
  fireEvent.click(within(section).getByRole("button", { name: new RegExp(`${h.a.key} · Predecessor`) }));
  expect(slot.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: `task/${h.a.key}` } });
});

it.each(["board", "list"])("shows blockers on the %s and refreshes after a predecessor reaches Done", async view => {
  const h = setup();
  h.dependencies.add(h.b.id, h.a.id);
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${h.project.id}?view=${view}` }, { rpc: h.rpc });
  const badge = await slot.findByText(`Waits for ${h.a.key}`);
  expect(slot.container.querySelector(`[data-task-key="${h.b.key}"]`)?.contains(badge)).toBe(true);
  expect(badge.parentElement?.getAttribute("aria-label")).toContain("Waiting for Done:");
  h.store.tasks.updateTask(h.a.id, { status: "done" });
  // The real backend fans out tasks:changed to dependency neighbours; the UI runtime consumes that signal.
  await slot.behavior.emitRealtime("tasks:changed", { taskId: h.b.id, projectId: h.project.id });
  await waitFor(() => expect(slot.queryByText(`Waits for ${h.a.key}`)).toBeNull());
});
