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
  const author = { kind: "agent", threadId: "thr_example", name: "agent (thr_example)" };
  const use = { path: "other/use.ts", line: 7 };
  const pack = { scope: ["src"], files: [{ path: "src/a/index.ts", mode: "change", contracts: [{ name: "run", consumers: [{ path: "other/use.ts", line: 9 }, use] }] }, { path: "src/b.ts", mode: "read", contracts: [] }], uiComponents: [], sources: [] };
  await harness.callRpc("saveContextPack", { taskId: task.id, pack, author });
  await harness.callRpc("saveContextPack", { taskId: task.id, pack: { ...pack, scope: [], uiComponents: ["Card"], sources: ["source"] }, author });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc, sdk: { threads: { list: async () => [{ id: "thr_example", title: "Example discovery" }] as never } } });
  const region = within(await slot.findByRole("region", { name: "Context Pack" }));
  expect(await region.findByRole("button", { name: "Open thread Example discovery" })).toBeTruthy();
  expect(region.queryByText(/thr_example/)).toBeNull();
  await region.findByText(/1 file to change, 1 to read/);
  expect(region.getByText(/since v1/)).toBeTruthy();
  expect(region.getByText("2 uses outside scope")).toBeTruthy();
  const timestamp = region.getByText((_, element) => element?.tagName === "TIME");
  expect(timestamp.getAttribute("datetime")).toBeTruthy();
  // Collapsed: the version is a plain label and no file is listed.
  const toggle = region.getByRole("button", { name: "Context Pack details" });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(region.queryByRole("button", { name: "Context Pack version" })).toBeNull();
  expect(region.queryByText("To change")).toBeNull();
  fireEvent.click(toggle);
  expect(region.getByText("To change")).toBeTruthy();
  expect(region.getByText("UI components")).toBeTruthy();
  expect(region.getByText("Card")).toBeTruthy();
  expect(region.getByText("Sources")).toBeTruthy();
  fireEvent.pointerDown(region.getByRole("button", { name: "Context Pack version" }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: /^v1/ }));
  // Version 1 names a folder, has nothing to compare with and no empty sections.
  await region.findByText(/1 file in src\//);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(region.queryByText("UI components")).toBeNull();
  expect(region.queryByText("Sources")).toBeNull();
  expect(region.queryByText(/since v/)).toBeNull();
  expect(region.getByTitle("src/a/index.ts").textContent).toBe("a/index.ts");
  expect(region.getByTitle("other/use.ts (outside scope)").textContent).toBe("../other/use.ts:7, 9 (outside scope)");
  const state = await slot.findByRole("region", { name: "Current state" });
  expect(slot.getByRole("region", { name: "Context Pack" }).compareDocumentPosition(state) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("counts both kinds of file, keeps an empty section hidden and anchors the version list on a narrow screen", async () => {
  const matchMedia = window.matchMedia;
  window.matchMedia = (query: string) => ({ matches: query === "(max-width: 767px)", media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  try {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    harnesses.push(harness);
    const store = createStore(bb); registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "State", prefix: "STA", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
    const author = { kind: "person", threadId: null, name: "Owner" };
    const pack = (mode: string) => ({ scope: ["src"], files: [{ path: "src/a.ts", mode, contracts: [] }], uiComponents: [], sources: [] });
    await harness.callRpc("saveContextPack", { taskId: task.id, pack: pack("change"), author });
    await harness.callRpc("saveContextPack", { taskId: task.id, pack: pack("read"), author });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
    const region = within(await slot.findByRole("region", { name: "Context Pack" }));
    await region.findByText(/0 files to change, 1 to read/);
    fireEvent.click(region.getByRole("button", { name: "Context Pack details" }));
    expect(region.queryByText("To change")).toBeNull();
    fireEvent.pointerDown(region.getByRole("button", { name: "Context Pack version" }), { button: 0, ctrlKey: false });
    // A menu next to its button; the compact drawer is a dialog.
    expect(await slot.findByRole("menu")).toBeTruthy();
    expect(slot.queryByRole("dialog")).toBeNull();
    fireEvent.click(slot.getByRole("menuitem", { name: /^v1/ }));
    await region.findByText(/1 file to change, 0 to read/);
    expect(region.queryByText("To read")).toBeNull();
  } finally {
    window.matchMedia = matchMedia;
  }
});

it("labels repository files apart from files of the same name in the card's folder", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb); registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "State", prefix: "STA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
  const files = ["README.md", "plugins/other/README.md", "plugins/work-board/README.md"].map(path => ({ path, mode: "read", contracts: [] }));
  const pack = { scope: ["plugins/work-board"], files, uiComponents: [], sources: [] };
  await harness.callRpc("saveContextPack", { taskId: task.id, pack, author: { kind: "agent", threadId: "thr_example", name: "agent" } });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const region = within(await slot.findByRole("region", { name: "Context Pack" }));
  await region.findByText(/3 to read/);
  fireEvent.click(region.getByRole("button", { name: "Context Pack details" }));
  expect(files.map(file => region.getByTitle(file.path).textContent)).toEqual(["../../README.md", "../other/README.md", "README.md"]);
});

it("labels a nested scope from the plugin folder and names it in a read-only pack", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb); registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "State", prefix: "STA", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Task" });
  const file = "plugins/work-board/views/detail/dod.tsx";
  const use = "plugins/work-board/components/thread-chip.tsx";
  const pack = { scope: ["plugins/work-board/views/detail"], files: [{ path: file, mode: "read", contracts: [{ name: "Dod", consumers: [{ path: use, line: 3 }] }] }], uiComponents: [], sources: [] };
  await harness.callRpc("saveContextPack", { taskId: task.id, pack, author: { kind: "agent", threadId: "thr_gone", name: "Example planner (thr_gone)" } });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `task/${task.key}` }, { rpc });
  const region = within(await slot.findByRole("region", { name: "Context Pack" }));
  // The thread cannot be resolved, so the saved name stands in for its title.
  expect(await region.findByRole("button", { name: "Open thread Example planner" })).toBeTruthy();
  await region.findByText(/1 to read/);
  fireEvent.click(region.getByRole("button", { name: "Context Pack details" }));
  expect(region.getByText(/1 file in plugins\/work-board\//)).toBeTruthy();
  expect(region.getByTitle(file).textContent).toBe("views/detail/dod.tsx");
  expect(region.getByTitle(`${use} (outside scope)`).textContent).toBe("components/thread-chip.tsx:3 (outside scope)");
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
