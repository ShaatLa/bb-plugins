// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerAttention } from "../attention/rpc";
import { registerChecks } from "../checks/rpc";
import { tasksRpcContract } from "../shared/contract";

window.matchMedia ??= (media: string) => ({
  matches: false,
  media,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
});
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= () => {};
window.PointerEvent ??= window.MouseEvent as typeof PointerEvent;
Element.prototype.setPointerCapture ??= () => {};

const app = await loadPluginApp(() => import("../app"));
const waitUntil = async <T,>(check: () => Promise<T> | T, maxMs = 8_000): Promise<T> => {
  let lastError: unknown;
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 50) {
    try { return await check(); } catch (error) { lastError = error; }
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }
  throw lastError;
};
const wait = <T,>(check: () => Promise<T> | T, timeout = 8_000): Promise<T> =>
  vi.isFakeTimers() ? waitUntil(check, timeout) : waitFor(check, { timeout });
const tick = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};
const editStatuses = async (settings: ReturnType<typeof renderSlot>) => {
  fireEvent.click(await wait(() => settings.getByRole("button", { name: "Edit statuses" })));
};
it("loads shared storage statistics in General without maintenance, and performs maintenance on request", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    registerTasksApi(bb, createStore(bb));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    // Storage is a General card, open from the start: its usage loads at once, with no project at all.
    const general = settings.getByRole("region", { name: "General" });
    const storage = within(general).getByRole("region", { name: "Storage" });
    await within(storage).findByText("Missing attachment files");
    expect(settings.rpcCalls.filter(call => call.method === "getStorageStatus")).toHaveLength(1);
    expect(settings.rpcCalls.some(call => call.method === "maintainStorage")).toBe(false);
    // Database details sit in a nested, closed disclosure.
    const database = within(storage).getByText("Database details").closest("details")!;
    expect(database.open).toBe(false);
    expect(database.textContent).toContain("Database / WAL");
    fireEvent.click(within(storage).getByRole("button", { name: "Optimize storage" }));
    await within(storage).findByText(/Cleanup complete\./);
    expect(settings.rpcCalls.filter(call => call.method === "getStorageStatus")).toHaveLength(1);
    expect(settings.rpcCalls).toContainEqual({ method: "maintainStorage", input: { optimize: true } });
  } finally { cleanup(); await harness.dispose(); }
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
});

it("edits the project-wide limit from settings and from the board top bar", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    await harness.callRpc("updateActiveCardLimit", { projectId: project.id, limit: 5, expectedRevision: 0 });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const section = within(await settings.findByRole("region", { name: "Active cards" }));
    const settingsLimit = await section.findByRole<HTMLInputElement>("spinbutton", { name: "Project active card limit" });
    expect(settingsLimit.value).toBe("5");
    expect(settings.queryByRole("region", { name: "Card types — preparation" })).toBeNull();
    expect(section.queryByText(/Process cards/i)).toBeNull();
    expect(section.queryByRole("button", { name: "Add process card" })).toBeNull();
    expect(section.queryByRole("button", { name: "Save limit" })).toBeNull();
    fireEvent.change(settingsLimit, { target: { value: "0" } });
    fireEvent.blur(settingsLimit);
    expect(section.getByRole("alert").textContent).toContain("Use a whole number");
    expect(await harness.callRpc("getActiveCardLimit", { projectId: project.id })).toMatchObject({ limit: 5, revision: 1 });
    fireEvent.change(settingsLimit, { target: { value: "4" } });
    fireEvent.blur(settingsLimit);
    await waitFor(async () => expect(await harness.callRpc("getActiveCardLimit", { projectId: project.id })).toMatchObject({ limit: 4, revision: 2 }));
    settings.lifecycle.unmount();

    const board = renderSlot(app.navPanels[0]!, { subPath: project.id }, { rpc, sdk: { threads: { list: async () => [] } } });
    fireEvent.click(await board.findByRole("button", { name: "Active cards: 0 of 4 active" }));
    const boardLimit = await board.findByRole("spinbutton", { name: "Active card limit" });
    expect(boardLimit).toHaveProperty("value", "4");
    fireEvent.change(boardLimit, { target: { value: "" } });
    fireEvent.keyDown(boardLimit, { key: "Enter" });
    fireEvent.blur(boardLimit);
    await board.findByRole("button", { name: "Active cards: 0 active" });
    expect(await harness.callRpc("getActiveCardLimit", { projectId: project.id })).toMatchObject({ limit: null, revision: 3 });
    for (const method of ["getTypePreparation", "saveTypePreparation"]) {
      expect(tasksRpcContract).not.toHaveProperty(method);
      await expect(harness.callRpc(method, { projectId: project.id })).rejects.toMatchObject({ code: "unknown_method" });
    }
  } finally { cleanup(); await harness.dispose(); }
});

it("switches automation, statuses and Git settings together without changing the other project", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const first = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    const second = store.tasks.createProject({ name: "Beta", prefix: "B", color: "red" });
    store.tasks.updateProject(first.id, { autoArchiveAfterDays: "7", staleIdleMinutes: "30" });
    store.tasks.updateProject(second.id, { autoArchiveAfterDays: "14", staleIdleMinutes: "120" });
    const methods = ["getBoardPreferences", "listProjects", "updateProject", "getGitSyncConfig"];
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(
      methods.map((method) => [method, (input: unknown) => harness.callRpc(method, input)]),
    ) });
    const archiveSelect = () => settings.getByRole("combobox", { name: "Archive completed tasks after" });
    const idleSelect = () => settings.getByRole("combobox", { name: "Flag idle threads after" });
    await waitFor(() => expect(archiveSelect().textContent).toContain("7 days"));
    expect(idleSelect().textContent).toContain("30 minutes");
    fireEvent.click(settings.getByRole("combobox", { name: "Settings project" }));
    fireEvent.click(await settings.findByRole("option", { name: "Beta" }));
    await waitFor(() => expect(archiveSelect().textContent).toContain("14 days"));
    expect(idleSelect().textContent).toContain("2 hours");
    await waitFor(() => expect(settings.rpcCalls).toContainEqual(expect.objectContaining({ method: "getGitSyncConfig", input: { projectId: second.id } })));
    fireEvent.click(archiveSelect());
    fireEvent.click(await settings.findByRole("option", { name: "Off" }));
    await waitFor(() => expect(store.tasks.getProject(second.id)?.autoArchiveAfterDays).toBe("off"));
    expect(store.tasks.getProject(first.id)).toMatchObject({ autoArchiveAfterDays: "7", staleIdleMinutes: "30" });
    fireEvent.click(settings.getByRole("combobox", { name: "Settings project" }));
    fireEvent.click(await settings.findByRole("option", { name: "Alpha" }));
    await waitFor(() => expect(archiveSelect().textContent).toContain("7 days"));
    expect(settings.getAllByRole("combobox", { name: "Settings project" })).toHaveLength(1);
    expect(settings.queryByRole("combobox", { name: "Statuses project" })).toBeNull();
  } finally {
    cleanup();
    await harness.dispose();
  }
});

it.each([false, true])("creates a project directly in settings (existing project: %s)", async (hasProject) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    if (hasProject) {
      store.tasks.createProject({ name: "Existing", prefix: "EX", color: "blue" });
    }
    const methods = ["listProjects", "listFolders", "createProject", "getGitSyncConfig", "getBoardPreferences"];
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: {
        ...Object.fromEntries(methods.map((method) => [
          method, (input: unknown) => harness.callRpc(method, input),
        ])),
        listBbProjects: () => ({ bbProjects: [] }),
      },
    });
    fireEvent.click(await settings.findByRole("button", { name: "New project" }));
    await settings.findByRole("dialog", { name: "New project" });
    expect(settings.navigateCalls).toHaveLength(0);
    fireEvent.change(settings.getByPlaceholderText("e.g. Tasks Plugin"), {
      target: { value: "Home Lab" },
    });
    fireEvent.click(settings.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(store.tasks.listProjects().some(
      (project) => project.name === "Home Lab" && project.prefix === "HL",
    )).toBe(true));
    const project = store.tasks.listProjects().find((entry) => entry.prefix === "HL")!;
    await waitFor(() => expect(settings.getByRole("combobox", { name: "Settings project" }).textContent).toContain(project.name));
    expect(settings.navigateCalls).toHaveLength(0);
    expect(settings.queryByRole("dialog")).toBeNull();
    fireEvent.click(settings.getByRole("button", { name: "Manage labels and presets" }));
    expect(settings.navigateCalls).toContainEqual({
      method: "toPluginPanel", path: "work-board", options: { subPath: "manage" },
    });
    // The footer no longer repeats it.
    expect(settings.getAllByRole("button", { name: "Manage labels and presets" })).toHaveLength(1);
  } finally {
    cleanup();
    await harness.dispose();
  }
});

it("saves a project workflow in compact settings and uses it in the list, board and task picker", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Workflow",
      prefix: "WF",
      color: "blue",
    });
    const other = store.tasks.createProject({
      name: "Z Other",
      prefix: "OTH",
      color: "blue",
    });
    const methods = [
      "getBoardPreferences",
      "getGitSyncConfig",
      "listProjects",
      "updateProject",
      "listFolders",
      "listPresets",
      "sidebarSummary",
      "listTasks",
      "listLabels",
      "getTask",
      "getTaskByKey",
      "listAttachments",
      "listTaskThreads",
      "listQuestions",
      "questionCounts",
      "listComments",
      "updateTask",
      "listTaskPullRequests",
    ];
    const rpc = Object.fromEntries(
      methods.map((method) => [
        method,
        (input: unknown) => harness.callRpc(method, input),
      ]),
    );
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    await editStatuses(settings);
    await settings.findByRole("textbox", { name: "Status name backlog" });
    expect(settings.getByRole("button", { name: "Open Work Board" })).toBeTruthy();
    expect(
      settings.queryByRole("textbox", { name: "New status ID" }),
    ).toBeNull();
    expect(
      settings.queryByRole("button", { name: "Save statuses" }),
    ).toBeNull();
    expect(
      settings.queryByRole("button", { name: "Reset changes" }),
    ).toBeNull();
    fireEvent.click(settings.getByRole("button", { name: "Add status" }));
    const newStatus = settings.getByRole("textbox", {
      name: "New status name",
    });
    fireEvent.change(newStatus, { target: { value: "In testing" } });
    fireEvent.keyDown(newStatus, { key: "Enter" });
    await waitFor(() =>
      expect(
        store.tasks
          .getProject(project.id)
          ?.statuses?.map((status) => status.id),
      ).toEqual([
        "backlog",
        "todo",
        "in_progress",
        "in_review",
        "in_testing",
        "done",
        "canceled",
      ]),
    );
    await waitFor(() =>
      expect(
        settings
          .getByRole("button", { name: "Move In testing" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    const handle = settings.getByRole("button", { name: "Move In testing" });
    const fieldset = handle.closest("fieldset")!;
    for (const [index, row] of Array.from(
      fieldset.querySelectorAll<HTMLElement>("[data-status-id]"),
    ).entries()) {
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
        const currentIndex = Array.from(
          fieldset.querySelectorAll("[data-status-id]"),
        ).indexOf(row);
        return { top: currentIndex * 40, height: 28 } as DOMRect;
      });
    }
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
    fireEvent.pointerMove(fieldset, { clientY: 134, pointerId: 1 });
    expect(store.tasks.getProject(project.id)?.statuses?.[3]?.id).toBe(
      "in_review",
    );
    fireEvent.pointerUp(fieldset, { pointerId: 1 });
    await waitFor(() =>
      expect(
        store.tasks
          .getProject(project.id)
          ?.statuses?.map((status) => status.id),
      ).toEqual([
        "backlog",
        "todo",
        "in_progress",
        "in_testing",
        "in_review",
        "done",
        "canceled",
      ]),
    );
    expect(store.tasks.getProject(other.id)?.statuses).toHaveLength(6);
    fireEvent.keyDown(settings.getByRole("combobox", { name: "Icon for In testing" }), { key: "ArrowDown" });
    fireEvent.click(await settings.findByRole("option", { name: "Testing" }));
    await waitFor(() => expect(
      store.tasks.getProject(project.id)?.statuses?.find((status) => status.id === "in_testing")?.icon,
    ).toBe("testing"));
    fireEvent.click(settings.getByRole("button", { name: "Color for In testing" }));
    expect(settings.queryByRole("button", { name: "Default" })).toBeNull();
    expect(settings.queryByRole("button", { name: "Teal" })).toBeNull();
    expect(settings.getByRole("dialog").querySelectorAll("button")).toHaveLength(10);
    fireEvent.click(await settings.findByRole("button", { name: "Red" }));
    await waitFor(() => expect(
      store.tasks.getProject(project.id)?.statuses?.find((status) => status.id === "in_testing"),
    ).toMatchObject({ icon: "testing", color: "indianred" }));
    settings.lifecycle.unmount();
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Check the build",
      status: "in_testing",
    });
    const list = renderSlot(
      app.navPanels[0]!,
      { subPath: `${project.id}?view=list` },
      { rpc },
    );
    await list.findByText(task.title);
    expect(list.getByText("In testing")).toBeTruthy();
    expect(list.container.querySelector('[data-status-icon="in_testing"][data-status-glyph="testing"]')).toBeTruthy();
    expect((list.container.querySelector('[data-status-icon="in_testing"]') as SVGElement).style.color).toBe("indianred");
    list.lifecycle.unmount();
    // The board is available in the main area.
    const board = renderSlot(
      app.navPanels[0]!,
      { subPath: project.id },
      { rpc },
    );
    await board.findByText(task.title);
    expect(board.container.querySelector('[data-status-icon="in_testing"][data-status-glyph="testing"]')).toBeTruthy();
    expect((board.container.querySelector('[data-status-icon="in_testing"]') as SVGElement).style.color).toBe("indianred");
    expect(
      board.getByRole("button", { name: "New In testing task" }),
    ).toBeTruthy();
    expect(
      board
        .getAllByRole("button", { name: /^New .+ task$/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
      "New Backlog task",
      "New Todo task",
      "New In Progress task",
      "New In testing task",
      "New In Review task",
      "New Done task",
    ]);
    // A board card opens its task in the main area.
    fireEvent.click(board.getByText(task.title));
    expect(board.navigateCalls).toContainEqual(expect.objectContaining({ method: "toPluginPanel", path: "work-board", options: expect.objectContaining({ subPath: `task/${task.key}` }) }));
    board.lifecycle.unmount();
    const detail = renderSlot(
      app.navPanels[0]!,
      { subPath: `task/${task.key}` },
      { rpc },
    );
    await detail.findByRole("textbox", { name: "Task title" });
    expect(detail.container.querySelector('[data-status-icon="in_testing"][data-status-glyph="testing"]')).toBeTruthy();
    expect((detail.container.querySelector('[data-status-icon="in_testing"]') as SVGElement).style.color).toBe("indianred");
    const status = await detail.findAllByRole("button", { name: "Change task status" });
    expect(status).toHaveLength(1);
    for (const trigger of status) expect(trigger.textContent).toContain("In testing");
    fireEvent.keyDown(status[0]!, { key: "ArrowDown" });
    expect(
      await detail.findByRole("menuitem", { name: "In testing" }),
    ).toBeTruthy();
  } finally {
    cleanup();
    await harness.dispose();
  }
});

it("saves a name when its field is left, adds a status only on Enter, writes removals at once, hides system removal, and keeps rejected drafts editable", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Workflow",
      prefix: "WF",
      color: "blue",
    });
    const settings = renderSlot(
      app.settingsSections[0]!,
      {},
      {
        rpc: Object.fromEntries(
          ["config.get", "getBoardPreferences", "getGitSyncConfig", "getStorageStatus", "listProjects", "updateProject", "statusCardCounts"].map((method) => [
            method,
            (input: unknown) => harness.callRpc(method, input),
          ]),
        ),
      },
    );
    await editStatuses(settings);
    const backlog = await wait(() => settings.getByRole("textbox", {
      name: "Status name backlog",
    }));
    // No status is special: even Backlog can be removed.
    expect(
      settings.queryByRole("button", { name: "Remove Backlog" }),
    ).not.toBeNull();
    const moveBacklog = settings.getByRole("button", { name: "Move Backlog" });
    moveBacklog.focus();
    fireEvent.keyDown(moveBacklog, { key: " " });
    fireEvent.keyDown(moveBacklog, { key: "ArrowUp" });
    fireEvent.keyDown(moveBacklog, { key: "ArrowDown" });
    expect(store.tasks.getProject(project.id)?.statuses?.[0]?.id).toBe(
      "backlog",
    );
    fireEvent.keyDown(moveBacklog, { key: "Escape" });
    expect(
      within(settings.getByRole("region", { name: "Statuses" })).getAllByRole("textbox")[0]?.getAttribute("aria-label"),
    ).toBe("Status name backlog");
    fireEvent.keyDown(moveBacklog, { key: " " });
    fireEvent.keyDown(moveBacklog, { key: "ArrowDown" });
    fireEvent.keyDown(moveBacklog, { key: "Enter" });
    await wait(() =>
      expect(store.tasks.getProject(project.id)?.statuses?.[0]?.id).toBe(
        "todo",
      ),
    );
    const renamedBacklog = settings.getByRole("textbox", {
      name: "Status name backlog",
    });
    renamedBacklog.focus();
    fireEvent.change(renamedBacklog, { target: { value: "Incoming" } });
    // Leaving the field saves the name; nothing else is asked for.
    fireEvent.blur(renamedBacklog);
    await wait(() =>
      expect(
        store.tasks
          .getProject(project.id)
          ?.statuses?.find((status) => status.id === "backlog"),
      ).toEqual({
        id: "backlog",
        name: "Incoming",
      }),
    );
    expect(settings.queryByText("Unsaved names")).toBeNull();
    fireEvent.click(settings.getByRole("button", { name: "Add status" }));
    fireEvent.change(
      settings.getByRole("textbox", { name: "New status name" }),
      { target: { value: "Проверка" } },
    );
    // Leaving the field does not add the status: the row stays, marked "Not added".
    fireEvent.blur(settings.getByRole("textbox", { name: "New status name" }));
    await tick(50);
    expect(store.tasks.getProject(project.id)?.statuses?.some((s) => s.id === "status")).toBe(false);
    expect(settings.getByText("Not added")).toBeTruthy();
    fireEvent.keyDown(settings.getByRole("textbox", { name: "New status name" }), { key: "Enter" });
    await wait(() =>
      expect(
        store.tasks
          .getProject(project.id)
          ?.statuses?.find((s) => s.id === "status"),
      ).toEqual({ id: "status", name: "Проверка" }),
    );
    // The new status goes before Done.
    expect(store.tasks.getProject(project.id)?.statuses?.map((status) => status.id)).toEqual(["todo", "backlog", "in_progress", "in_review", "status", "done", "canceled"]);
    expect(settings.queryByText("Not added")).toBeNull();
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Used status",
      status: "status",
    });
    fireEvent.click(
      await wait(() => settings.getByRole("button", { name: "Remove Проверка" })),
    );
    // A status that still holds cards opens the dialog; Delete waits for the target.
    fireEvent.click(await wait(() => settings.getByRole("combobox", { name: "Move cards to" })));
    fireEvent.click(await wait(() => settings.getByRole("option", { name: "Todo" })));
    fireEvent.click(settings.getByRole("button", { name: "Delete" }));
    await wait(() => expect(store.tasks.getTask(task.id)?.status).toBe("todo"));
    await wait(() =>
      expect(store.tasks.getProject(project.id)?.statuses).toHaveLength(6),
    );
    await wait(() =>
      expect(
        settings.queryByRole("textbox", { name: "Status name status" }),
      ).toBeNull(),
    );

    fireEvent.click(settings.getByRole("button", { name: "Add status" }));
    fireEvent.change(
      settings.getByRole("textbox", { name: "New status name" }),
      { target: { value: "Todo" } },
    );
    fireEvent.click(settings.getByRole("button", { name: "Add new status" }));
    await wait(() => settings.getByRole("alert"));
    expect(store.tasks.getProject(project.id)?.statuses).toHaveLength(6);
    expect(
      (
        settings.getByRole("textbox", {
          name: "New status name",
        }) as HTMLInputElement
      ).value,
    ).toBe("Todo");
    fireEvent.click(
      settings.getByRole("button", { name: "Cancel new status" }),
    );
    expect(
      settings.queryByRole("textbox", { name: "New status name" }),
    ).toBeNull();
  } finally {
    cleanup();
    await harness.dispose();
  }
});

it("lets the owner pick each planning mode for the selected project, and the choice survives a reload", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    const beta = store.tasks.createProject({ name: "Beta", prefix: "B", color: "red" });
    registerTasksApi(bb, store);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const region = () => within(settings.getByRole("region", { name: "Planning" }));
    const mode = () => region().getByRole("combobox", { name: "Mode" });
    await settings.findByRole("combobox", { name: "Mode" });
    // The project cards come in this order, inside the Project group.
    const cards = (group: string) => within(settings.getByRole("region", { name: group })).getAllByRole("heading", { level: 3 }).map(node => node.textContent);
    const projectCardPatterns = [
      /statuses/i,
      /planning/i,
      /definition of done/i,
      /checks and review/i,
      /repository checks/i,
      /git.*pull requests/i,
      /manager/i,
      /^notifications$/i,
      /session roles/i,
      /staffing/i,
      /active cards/i,
      /archiving/i,
      /activity.*notifications/i,
    ];
    const projectCards = cards("Project");
    expect(projectCards).toHaveLength(projectCardPatterns.length);
    projectCardPatterns.forEach((pattern, index) => {
      expect(projectCards[index]).toMatch(pattern);
    });
    expect(region().getByRole("heading", { name: "Planning" })).toBeTruthy();
    // The owner-only line covers the mode and the gated statuses, not the reviewer switch; both sit behind the Mode info button.
    fireEvent.click(region().getByRole("button", { name: "About Mode" }));
    expect(await within(document.body).findByText(/only you.*planning mode.*agents cannot/i)).toBeTruthy();
    expect(within(document.body).getByText(/^Off hides plans/).textContent).not.toContain("agents cannot");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    const archiveBoxes = within(settings.getByRole("region", { name: "Archiving" })).getAllByRole("combobox");
    expect(archiveBoxes).toHaveLength(1);
    expect(archiveBoxes[0]!.getAttribute("aria-label")).toMatch(/archive.*after/i);
    const activityBoxes = within(settings.getByRole("region", { name: "Activity and notifications" })).getAllByRole("combobox");
    expect(activityBoxes).toHaveLength(2);
    expect(activityBoxes[0]!.getAttribute("aria-label")).toMatch(/idle.*after/i);
    expect(activityBoxes[1]!.getAttribute("aria-label")).toMatch(/notify.*status changes/i);
    expect(mode().textContent).toContain("Off");
    const review = () => within(settings.getByRole("region", { name: "Checks and review" }));
    fireEvent.click(review().getByRole("switch", { name: "Check readiness" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.checkReadiness).toBe("on"));
    fireEvent.click(review().getByRole("switch", { name: "Done after review" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.doneRequiresReview).toBe("on"));
    // The reviewer switch is shown only while planning is not Off.
    expect(region().queryByRole("switch", { name: "Archive the plan reviewer after approval" })).toBeNull();
    for (const [label, value] of [["Optional", "optional"], ["Required", "required"], ["Off", "off"], ["Required", "required"]] as const) {
      fireEvent.click(mode());
      fireEvent.click(await settings.findByRole("option", { name: label }));
      await waitFor(() => expect(store.tasks.getProject(alpha.id)?.planning).toBe(value));
      await waitFor(() => expect(region().queryByRole("switch", { name: "Archive the plan reviewer after approval" }) !== null).toBe(value !== "off"));
    }
    expect(store.tasks.getProject(beta.id)?.planning).toBe("off");
    // The mode has no "Changed … was …" line: the stored change time stays out of the page.
    expect(settings.queryByTestId("planning-changed")).toBeNull();
    expect(region().queryByText(/^Changed /)).toBeNull();
    // A fresh render (a reload) reads the saved mode back.
    cleanup();
    const reloaded = renderSlot(app.settingsSections[0]!, {}, { rpc });
    await waitFor(() => expect(reloaded.getByRole("combobox", { name: "Mode" }).textContent).toContain("Required"));
  } finally { cleanup(); await harness.dispose(); }
});

it("lets the owner turn Plan freeze on and off independently of Overview", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "optional" });
    registerTasksApi(bb, store);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const strict = () => within(settings.getByRole("region", { name: "Planning" })).getByRole("switch", { name: "Plan freeze" });
    await settings.findByRole("combobox", { name: "Mode" });
    expect(strict().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(strict());
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.strictPlanning).toBe("on"));
    await waitFor(() => expect(strict().getAttribute("aria-checked")).toBe("true"));
    const planning = within(settings.getByRole("region", { name: "Planning" }));
    expect(planning.getByRole("switch", { name: "Overview" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(planning.getByRole("combobox", { name: "Owner card text language" }));
    fireEvent.click(await settings.findByRole("option", { name: "Русский" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.ownerLanguage).toBe("ru"));
    const limit = await planning.findByRole("spinbutton", { name: "Max plan iterations" });
    expect(limit).toHaveProperty("value", "3");
    expect(planning.queryByRole("button", { name: "Save limit" })).toBeNull();
    fireEvent.change(limit, { target: { value: "2.5" } });
    fireEvent.keyDown(limit, { key: "Enter" });
    expect(planning.getByRole("alert").textContent).toContain("Use a whole number");
    expect(store.tasks.getProject(alpha.id)?.maxPlanIterations).toBe(3);
    fireEvent.change(limit, { target: { value: "4" } });
    fireEvent.keyDown(limit, { key: "Enter" });
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.maxPlanIterations).toBe(4));
    await waitFor(() => expect(planning.getByRole("spinbutton", { name: "Max plan iterations" })).toHaveProperty("value", "4"));
    fireEvent.change(planning.getByRole("spinbutton", { name: "Max plan iterations" }), { target: { value: "" } });
    fireEvent.blur(planning.getByRole("spinbutton", { name: "Max plan iterations" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.maxPlanIterations).toBeNull());
    expect(planning.getByPlaceholderText("No limit")).toHaveProperty("value", "");
    fireEvent.click(strict());
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.strictPlanning).toBe("off"));
  } finally { cleanup(); await harness.dispose(); }
});

it("lets the owner require Approve only when Overview is on", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "optional" });
    registerTasksApi(bb, store);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const region = () => within(settings.getByRole("region", { name: "Planning" }));
    await settings.findByRole("combobox", { name: "Mode" });
    expect(region().queryByRole("switch", { name: "Work waits for my Approve on the Overview" })).toBeNull();
    fireEvent.click(region().getByRole("switch", { name: "Overview" }));
    const gate = async () => region().findByRole("switch", { name: "Work waits for my Approve on the Overview" });
    expect((await gate()).getAttribute("aria-checked")).toBe("false");
    expect(store.tasks.getProject(alpha.id)?.requireRecapApproval).toBe("off");
    fireEvent.click(await gate());
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.requireRecapApproval).toBe("on"));
    fireEvent.click(await gate());
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.requireRecapApproval).toBe("off"));
  } finally { cleanup(); await harness.dispose(); }
});

it("lets the owner choose who may record a plan exemption, only while planning is required", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "optional" });
    registerTasksApi(bb, store);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const region = () => within(settings.getByRole("region", { name: "Planning" }));
    await settings.findByRole("combobox", { name: "Mode" });
    expect(region().queryByRole("combobox", { name: "Plan exemption" })).toBeNull();
    fireEvent.click(region().getByRole("combobox", { name: "Mode" }));
    fireEvent.click(await settings.findByRole("option", { name: "Required" }));
    const policy = async () => region().findByRole("combobox", { name: "Plan exemption" });
    expect((await policy()).textContent).toContain("Nobody");
    expect(store.tasks.getProject(alpha.id)?.planExemptionPolicy).toBe("off");
    for (const [label, value] of [["Lead or manager", "lead_or_manager"], ["Manager", "manager"], ["Nobody", "off"]] as const) {
      fireEvent.click(await policy());
      fireEvent.click(await settings.findByRole("option", { name: label }));
      await waitFor(() => expect(store.tasks.getProject(alpha.id)?.planExemptionPolicy).toBe(value));
    }
  } finally { cleanup(); await harness.dispose(); }
});

it("lets the owner switch the two thread-archive settings, each in its own section", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "optional" });
    registerTasksApi(bb, store);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    const archiveThreads = () => within(settings.getByRole("region", { name: "Archiving" })).getByRole("switch", { name: "Archive threads of closed tasks" });
    const archiveReviewer = () => within(settings.getByRole("region", { name: "Planning" })).getByRole("switch", { name: "Archive the plan reviewer after approval" });
    await settings.findByRole("combobox", { name: "Mode" });
    expect(archiveThreads().getAttribute("aria-checked")).toBe("true");
    expect(archiveReviewer().getAttribute("aria-checked")).toBe("true");
    fireEvent.click(archiveThreads());
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.archiveThreadsOnClose).toBe("off"));
    fireEvent.click(archiveReviewer());
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.archiveReviewerOnApproval).toBe("off"));
    expect(store.tasks.getProject(alpha.id)?.archiveThreadsOnClose).toBe("off");
    fireEvent.click(archiveReviewer());
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.archiveReviewerOnApproval).toBe("on"));
  } finally { cleanup(); await harness.dispose(); }
});

it("refuses an empty status name inline without writing, saves the corrected name on blur, and Done drops a blank draft", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    await editStatuses(settings);
    const name = await wait(() => settings.getByRole("textbox", { name: "Status name backlog" })) as HTMLInputElement;
    fireEvent.change(name, { target: { value: "" } });
    fireEvent.blur(name);
    expect((await wait(() => settings.getByRole("alert"))).textContent).toMatch(/Enter a name/);
    await tick(50);
    expect(settings.rpcCalls.filter((call) => call.method === "updateProject")).toHaveLength(0);
    expect(store.tasks.getProject(alpha.id)?.statuses?.[0]?.name ?? "Backlog").toBe("Backlog");
    // Correcting the name saves it and clears the error.
    fireEvent.change(settings.getByRole("textbox", { name: "Status name backlog" }), { target: { value: "Incoming" } });
    fireEvent.blur(settings.getByRole("textbox", { name: "Status name backlog" }));
    await wait(() => expect(store.tasks.getProject(alpha.id)?.statuses?.[0]?.name).toBe("Incoming"));
    await wait(() => expect(settings.queryByRole("alert")).toBeNull());
    // A blank name left behind holds nothing: Done closes the editor and drops it.
    fireEvent.change(settings.getByRole("textbox", { name: "Status name backlog" }), { target: { value: "" } });
    fireEvent.click(settings.getByRole("button", { name: "Done editing statuses" }));
    expect(settings.getByRole("list", { name: "Status order" })).toBeTruthy();
    await editStatuses(settings);
    expect((settings.getByRole("textbox", { name: "Status name backlog" }) as HTMLInputElement).value).not.toBe("");
    expect(settings.queryByRole("alert")).toBeNull();
  } finally { cleanup(); await harness.dispose(); }
});

it("keeps a rename draft across an immediate planning change, and leaving the field stores both", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "required" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    await editStatuses(settings);
    fireEvent.change(await settings.findByRole("textbox", { name: "Status name todo" }), { target: { value: "Ready" } });
    // The Planning chips write the flag at once and never carry the name draft.
    fireEvent.click(settings.getByRole("combobox", { name: "Add status" }));
    fireEvent.click(await settings.findByRole("option", { name: "Backlog" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "backlog")?.requiresApprovedPlan).toBe(true));
    expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "todo")?.name).toBe("Todo");
    await waitFor(() => expect((settings.getByRole("textbox", { name: "Status name todo" }) as HTMLInputElement).value).toBe("Ready"));
    fireEvent.blur(settings.getByRole("textbox", { name: "Status name todo" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "todo")?.name).toBe("Ready"));
    expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "backlog")?.requiresApprovedPlan).toBe(true);
  } finally { cleanup(); await harness.dispose(); }
});

it("never undoes a planning flag whose refresh has not reached the editor when the names are saved", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "required" });
    registerTasksApi(bb, store);
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    // The project refresh after the planning change is held until the name's save has been refused once.
    let holding = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let refused = 0;
    rpc.listProjects = async (input) => { if (holding) await held; return harness.callRpc("listProjects", input); };
    rpc.updateProject = async (input) => {
      try { return await harness.callRpc("updateProject", input); } catch (error) { refused++; release(); throw error; }
    };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    await editStatuses(settings);
    fireEvent.change(await settings.findByRole("textbox", { name: "Status name todo" }), { target: { value: "Ready" } });
    holding = true;
    fireEvent.click(settings.getByRole("combobox", { name: "Add status" }));
    fireEvent.click(await settings.findByRole("option", { name: "Backlog" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "backlog")?.requiresApprovedPlan).toBe(true));
    fireEvent.blur(settings.getByRole("textbox", { name: "Status name todo" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "todo")?.name).toBe("Ready"));
    expect(refused).toBe(1);
    expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "backlog")?.requiresApprovedPlan).toBe(true);
    await waitFor(() => expect(settings.queryByRole("alert")).toBeNull());
  } finally { cleanup(); await harness.dispose(); }
});

it("shows a compact status order and opens the full editor only on Edit", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    const edit = await settings.findByRole("button", { name: "Edit statuses" });
    const order = within(settings.getByRole("list", { name: "Status order" }));
    expect(order.getAllByRole("listitem").map(item => item.textContent)).toEqual(["Backlog", "Todo", "In Progress", "In Review", "Done", "Canceled"]);
    expect(settings.container.querySelectorAll('[aria-label="Status order"] [data-status-icon]')).toHaveLength(6);
    expect(edit.getAttribute("aria-expanded")).toBe("false");
    // The button sits in the Statuses card header beside the title, above the chips.
    const statusCard = settings.getByRole("region", { name: "Statuses" });
    const statusHeading = within(statusCard).getByRole("heading", { name: "Statuses" });
    const statusList = within(statusCard).getByRole("list", { name: "Status order" });
    expect(statusCard.contains(edit)).toBe(true);
    expect(statusHeading.compareDocumentPosition(edit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(edit.compareDocumentPosition(statusList) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(settings.queryByRole("textbox", { name: "Status name backlog" })).toBeNull();
    fireEvent.click(edit);
    expect(statusCard.contains(settings.getByRole("button", { name: "Done editing statuses" }))).toBe(true);
    expect(settings.getByRole("button", { name: "Done editing statuses" }).getAttribute("aria-expanded")).toBe("true");
    expect(settings.getByRole("textbox", { name: "Status name backlog" })).toBeTruthy();
    expect(settings.queryByRole("list", { name: "Status order" })).toBeNull();
    fireEvent.click(settings.getByRole("button", { name: "Done editing statuses" }));
    expect(settings.queryByRole("textbox", { name: "Status name backlog" })).toBeNull();
    expect(settings.getByRole("list", { name: "Status order" })).toBeTruthy();
  } finally { cleanup(); await harness.dispose(); }
});

it.each([false, true])("offers Manage labels and presets above the project sections (existing project: %s)", async (hasProject) => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    if (hasProject) store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    const manage = await settings.findByRole("button", { name: "Manage labels and presets" });
    if (hasProject) await settings.findByRole("region", { name: "Planning" });
    else await settings.findByText("Create a project to configure its workflow.");
    const sections = settings.queryByTestId("project-settings");
    expect(sections ? within(sections).getAllByRole("heading", { level: 3 }) : []).toHaveLength(hasProject ? 13 : 0);
    if (sections) expect(manage.compareDocumentPosition(sections) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(manage);
    expect(settings.navigateCalls).toContainEqual({ method: "toPluginPanel", path: "work-board", options: { subPath: "manage" } });
  } finally { cleanup(); await harness.dispose(); }
});

it("shows the plan-gated statuses only when planning is required, and the status editor has no plan checkbox or auto-save sentence", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    await settings.findByRole("combobox", { name: "Mode" });
    const block = () => within(settings.getByRole("region", { name: "Planning" })).queryByTestId("plan-gated-statuses");
    expect(block()).toBeNull();
    expect(settings.queryByText(/Changes save automatically/)).toBeNull();
    expect(settings.queryByText(/Any status can be deleted/)).toBeNull();
    await editStatuses(settings);
    fireEvent.click(settings.getByRole("button", { name: "About statuses" }));
    expect(await within(document.body).findByText(/Any status can be deleted/)).not.toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(settings.queryAllByRole("checkbox", { name: /approved plan/ })).toHaveLength(0);
    expect(settings.queryByText("Plan", { selector: "label" })).toBeNull();
    for (const [label, value] of [["Optional", "optional"], ["Required", "required"], ["Optional", "optional"]] as const) {
      fireEvent.click(settings.getByRole("combobox", { name: "Mode" }));
      fireEvent.click(await settings.findByRole("option", { name: label }));
      await waitFor(() => expect(store.tasks.getProject(alpha.id)?.planning).toBe(value));
      await waitFor(() => (value === "required" ? expect(block()).not.toBeNull() : expect(block()).toBeNull()));
    }
  } finally { cleanup(); await harness.dispose(); }
});

it("edits the plan-gated statuses as chips: add and remove save the flag, canceled is never offered, the complement line follows", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "required" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    const flag = (id: string) => store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === id)?.requiresApprovedPlan === true;
    const chips = () => within(settings.getByTestId("plan-gated-statuses")).queryAllByRole("button", { name: /^Remove / }).map(button => button.getAttribute("aria-label"));
    const free = () => settings.getByTestId("plan-free-statuses").textContent;
    await within(await settings.findByRole("region", { name: "Planning" })).findByTestId("plan-gated-statuses");
    expect(within(settings.getByRole("region", { name: "Archiving" })).queryByTestId("plan-gated-statuses")).toBeNull();
    // The first switch to required marked In progress and every later status; chips follow the project status order.
    expect(settings.getByRole("heading", { name: "Statuses that need an approved plan" })).toBeTruthy();
    expect(chips()).toEqual(["Remove In Progress", "Remove In Review", "Remove Done"]);
    expect(free()).toMatch(/without.*approved plan.*Backlog, Todo, Planning, Canceled/i);
    expect(settings.getByTestId("plan-gated-statuses").querySelectorAll("[data-status-icon]")).toHaveLength(3);
    // Adding offers the unmarked statuses except canceled.
    fireEvent.click(settings.getByRole("combobox", { name: "Add status" }));
    expect((await settings.findAllByRole("option")).map(option => option.textContent)).toEqual(["Backlog", "Todo", "Planning"]);
    fireEvent.click(settings.getByRole("option", { name: "Todo" }));
    await waitFor(() => expect(flag("todo")).toBe(true));
    await waitFor(() => expect(free()).toMatch(/without.*approved plan.*Backlog, Planning, Canceled/i));
    expect(chips()).toEqual(["Remove Todo", "Remove In Progress", "Remove In Review", "Remove Done"]);
    // Removing clears the flag and the status leaves the chips.
    fireEvent.click(settings.getByRole("button", { name: "Remove Done" }));
    await waitFor(() => expect(flag("done")).toBe(false));
    await waitFor(() => expect(free()).toMatch(/without.*approved plan.*Backlog, Planning, Done, Canceled/i));
    expect(chips()).toEqual(["Remove Todo", "Remove In Progress", "Remove In Review"]);
    expect(flag("canceled")).toBe(false);
  } finally { cleanup(); await harness.dispose(); }
});

it("shows a failed plan-gated status save like the other settings", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, { planning: "required" });
    registerTasksApi(bb, store);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    rpc.updateProject = async () => { throw new Error("Statuses are locked"); };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    fireEvent.click(await settings.findByRole("button", { name: "Remove Done" }));
    expect((await settings.findByRole("alert")).textContent).toMatch(/^Failed: Statuses are locked/);
    expect(store.tasks.getProject(alpha.id)?.statuses?.find(status => status.id === "done")?.requiresApprovedPlan).toBe(true);
  } finally { cleanup(); await harness.dispose(); }
});

it("saves notification modes independently for each selected project", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    const beta = store.tasks.createProject({ name: "Beta", prefix: "B", color: "red" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    const mode = () => settings.getByRole("combobox", { name: "Notify me of status changes" });
    await settings.findByRole("combobox", { name: "Notify me of status changes" });
    fireEvent.click(settings.getByRole("button", { name: "About Notify me of status changes" }));
    expect(await within(document.body).findByText(/Status changes you make yourself in the board are not notified\./)).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.click(mode());
    fireEvent.click(await settings.findByRole("option", { name: "Done only" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statusNotifications).toBe("done"));
    expect(store.tasks.getProject(beta.id)?.statusNotifications).toBe("off");
    fireEvent.click(settings.getByRole("combobox", { name: "Settings project" }));
    fireEvent.click(await settings.findByRole("option", { name: "Beta" }));
    await waitFor(() => expect(mode().textContent).toContain("Off"));
    fireEvent.click(mode());
    fireEvent.click(await settings.findByRole("option", { name: "All status changes" }));
    await waitFor(() => expect(store.tasks.getProject(beta.id)?.statusNotifications).toBe("all"));
    expect(store.tasks.getProject(alpha.id)?.statusNotifications).toBe("done");
  } finally { cleanup(); await harness.dispose(); }
});

it("refreshes only the checks and attention getters on a settings signal, whichever tracker it names, and the wider set on projects:changed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store); registerAttention(bb); registerChecks(bb);
    store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    await wait(() => settings.getByTestId("attention-sender"));
    await wait(() => settings.getByTestId("checks-status"));
    // The refreshes the signal must cause arrive (awaited, not timed), then a quiet period shows nothing more follows.
    const burst = async (channel: "settings:changed" | "projects:changed", projectId: string | null, expected: string[]) => {
      await tick(300);
      const from = settings.rpcCalls.length;
      const methods = () => settings.rpcCalls.slice(from).map((call) => call.method).sort();
      await settings.behavior.emitRealtime(channel, { projectId });
      await wait(() => expect(methods()).toEqual(expected), 5000);
      await tick(600);
      return methods();
    };
    expect(await burst("settings:changed", store.tasks.listProjects()[0]!.id, ["getAttentionSettings", "getChecksStatus"])).toEqual(["getAttentionSettings", "getChecksStatus"]);
    // A signal naming another tracker still refreshes both: a shared runner can change this tracker's status.
    expect(await burst("settings:changed", "tracker_other", ["getAttentionSettings", "getChecksStatus"])).toEqual(["getAttentionSettings", "getChecksStatus"]);
    expect(await burst("projects:changed", null, ["config.get", "config.get", "config.get", "config.get", "config.get", "config.get", "getActiveCardLimit", "getAttentionSettings", "getChecksStatus", "getGitSyncConfig", "getOracleSettings", "getSessionRoles", "getStaffingSetting", "listProjects"])).toEqual(["config.get", "config.get", "config.get", "config.get", "config.get", "config.get", "getActiveCardLimit", "getAttentionSettings", "getChecksStatus", "getGitSyncConfig", "getOracleSettings", "getSessionRoles", "getStaffingSetting", "listProjects"]);
  } finally { cleanup(); await harness.dispose(); }
});

it("reopens every receipt policy field saved for the project", async () => {
  const {bb,harness}=createFakePluginHost({pluginId:"work-board"});
  const dir = mkdtempSync(join(os.tmpdir(), "receipt-settings-"));
  const home = vi.spyOn(os, "homedir").mockReturnValue(dir);
  try {
    mkdirSync(join(dir, ".bb"));
    writeFileSync(join(dir, ".bb", "work-board-receipt-validators.json"), JSON.stringify({
      preview: { argv: ["/opt/validation/check"], cwd: "/opt/validation" },
    }));
    const store=createStore(bb);
    const project=store.tasks.createProject({name:"Example",prefix:"EXA",color:"blue"});
    registerTasksApi(bb,store);
    const rpc=Object.fromEntries(Object.keys(tasksRpcContract).map(method=>[method,(input:unknown)=>harness.callRpc(method,input)]));
    const show=()=>renderSlot(app.settingsSections[0]!,{},{rpc});
    const fields={"Registered validator ID":"preview","Receipt timeout (seconds)":"45","Receipt production hint":"make receipt","Link path pattern":"^/canvas/"};
    const add=(noun:string,value:string)=>{ fireEvent.change(panel.getByLabelText(`New ${noun}`),{target:{value}}); fireEvent.click(panel.getByRole("button",{name:`Add ${noun}`})); };
    const panel=show();
    fireEvent.click(await panel.findByRole("switch",{name:"Check receipt"}));
    for(const [name,value] of Object.entries(fields)) fireEvent.change(panel.getByLabelText(name),{target:{value}});
    for(const [noun,value] of [["wrapper","/_frame?src"],["wrapper","/view?url"],["host","127.0.0.1"],["host","localhost"]] as const) add(noun,value);
    fireEvent.click(panel.getByRole("button",{name:"Save check receipt"}));
    await waitFor(()=>expect(store.tasks.getProject(project.id)?.checkReceipt?.linkWrappers).toEqual(["/_frame?src","/view?url"]));
    expect(store.tasks.getProject(project.id)?.checkReceipt?.linkHosts).toEqual(["127.0.0.1","localhost"]);
    cleanup();
    const reloaded=show();
    for(const [name,value] of Object.entries(fields)) expect(((await reloaded.findByLabelText(name)) as HTMLInputElement).value).toBe(value);
    for(const [name,value] of [["Link wrappers 1","/_frame?src"],["Link wrappers 2","/view?url"],["Link hosts 1","127.0.0.1"],["Link hosts 2","localhost"]]) expect(((await reloaded.findByLabelText(name)) as HTMLInputElement).value).toBe(value);
  } finally {
    home.mockRestore();
    rmSync(dir, { recursive: true, force: true });
    cleanup();
    await harness.dispose();
  }
});

it.each([["wrapper", "Link wrappers", "linkWrappers"], ["host", "Link hosts", "linkHosts"]] as const)("keeps the %s rows exactly as saved: Save waits for a pending, empty or duplicate value, and × is the only way to drop one", async (noun, label, field) => {
  // A wrapper is a path with a query parameter; a host is a bare name.
  const [one, two] = noun === "wrapper" ? ["/one?src", "/two?url"] : ["one.example", "two.example"];
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const dir = mkdtempSync(join(os.tmpdir(), "receipt-rows-"));
  const home = vi.spyOn(os, "homedir").mockReturnValue(dir);
  try {
    mkdirSync(join(dir, ".bb"));
    writeFileSync(join(dir, ".bb", "work-board-receipt-validators.json"), JSON.stringify({ preview: { argv: ["/opt/validation/check"], cwd: "/opt/validation" } }));
    const store = createStore(bb);
    const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
    registerTasksApi(bb, store);
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const panel = renderSlot(app.settingsSections[0]!, {}, { rpc });
    fireEvent.click(await panel.findByRole("switch", { name: "Check receipt" }));
    fireEvent.change(panel.getByLabelText("Registered validator ID"), { target: { value: "preview" } });
    fireEvent.change(panel.getByLabelText("Receipt production hint"), { target: { value: "make receipt" } });
    const save = () => panel.getByRole("button", { name: "Save check receipt" }) as HTMLButtonElement;
    const note = () => panel.queryByTestId(`${noun}-list-note`)?.textContent ?? null;
    const draft = () => panel.getByLabelText(`New ${noun}`) as HTMLInputElement;
    const row = (index: number) => panel.getByLabelText(`${label} ${index}`) as HTMLInputElement;
    const stored = () => store.tasks.getProject(project.id)?.checkReceipt?.[field];
    expect(save().disabled).toBe(false);
    // A value typed in the add row but not added is never left out silently.
    fireEvent.change(draft(), { target: { value: one } });
    expect(save().disabled).toBe(true);
    expect(note()).toMatch(new RegExp(`add or clear.*${noun}`, "i"));
    fireEvent.keyDown(draft(), { key: "Enter" });
    expect(row(1).value).toBe(one);
    expect(draft().value).toBe("");
    expect(save().disabled).toBe(false);
    expect(note()).toBeNull();
    // A duplicate is not added and says why; clearing the add row lets Save through again.
    fireEvent.change(draft(), { target: { value: ` ${one} ` } });
    fireEvent.click(panel.getByRole("button", { name: `Add ${noun}` }));
    expect(note()).toMatch(/already/i);
    expect(panel.queryByLabelText(`${label} 2`)).toBeNull();
    expect(save().disabled).toBe(true);
    // Once the matching row is gone the refusal no longer holds: the note is the pending-add reason.
    fireEvent.click(panel.getByRole("button", { name: `Remove ${one}` }));
    expect(note()).toMatch(new RegExp(`add or clear.*${noun}`, "i"));
    fireEvent.click(panel.getByRole("button", { name: `Add ${noun}` }));
    expect(row(1).value).toBe(one);
    expect(note()).toBeNull();
    fireEvent.change(draft(), { target: { value: " "+one+" " } });
    fireEvent.click(panel.getByRole("button", { name: `Add ${noun}` }));
    expect(note()).toMatch(/already/i);
    fireEvent.change(draft(), { target: { value: "" } });
    expect(save().disabled).toBe(false);
    // An empty value is not added either.
    fireEvent.keyDown(draft(), { key: "Enter" });
    expect(note()).toBe(`Enter a ${noun} first`);
    fireEvent.change(draft(), { target: { value: two } });
    fireEvent.click(panel.getByRole("button", { name: `Add ${noun}` }));
    expect(row(2).value).toBe(two);
    // A row edited to empty, or to a copy of another, blocks Save until it is fixed.
    fireEvent.change(row(2), { target: { value: "  " } });
    expect(save().disabled).toBe(true);
    expect(note()).toMatch(/empty row|enter a value/i);
    fireEvent.change(row(2), { target: { value: ` ${one}` } });
    expect(save().disabled).toBe(true);
    expect(note()).toBe(`Duplicate ${noun}: ${one}`);
    fireEvent.change(row(2), { target: { value: ` ${two} ` } });
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await waitFor(() => expect(stored()).toEqual([one, two]));
    // × is the only way to drop a value: removing both leaves the list out of the saved receipt.
    fireEvent.click(await panel.findByRole("button", { name: `Remove ${one}` }));
    fireEvent.click(panel.getByRole("button", { name: `Remove ${two}` }));
    fireEvent.click(save());
    await waitFor(() => expect(stored()).toBeUndefined());
  } finally {
    home.mockRestore();
    rmSync(dir, { recursive: true, force: true });
    cleanup();
    await harness.dispose();
  }
});

const rpcOf = (harness: { callRpc: (method: string, input: unknown) => Promise<unknown> }) => ({ rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])) });

it("deletes a status in one request: the cards' move and the roles pointing at it come from one dialog", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Workflow", prefix: "WF", color: "blue" });
    const card = store.tasks.createTask({ projectId: project.id, title: "In review", status: "in_review" });
    const settings = renderSlot(app.settingsSections[0]!, {}, rpcOf(harness));
    await editStatuses(settings);
    fireEvent.click(await settings.findByRole("button", { name: "Remove In Review" }));
    // The cards and the review role both point at it: both pickers show, and the info line names the early statuses only when they hold it.
    await settings.findByRole("combobox", { name: "Move cards to" });
    const roleSelect = settings.getByRole("combobox", { name: "Review status" });
    expect(settings.getByText(/1 card is in In Review/)).toBeTruthy();
    const deleteButton = () => settings.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    expect(deleteButton().disabled).toBe(true);
    fireEvent.click(settings.getByRole("combobox", { name: "Move cards to" }));
    fireEvent.click(await settings.findByRole("option", { name: "In Progress" }));
    expect(deleteButton().disabled).toBe(true);
    fireEvent.click(roleSelect);
    // None is offered: the review role is nullable.
    fireEvent.click(await settings.findByRole("option", { name: "None" }));
    expect(deleteButton().disabled).toBe(false);
    const before = settings.rpcCalls.filter((call) => call.method === "updateProject").length;
    fireEvent.click(deleteButton());
    await waitFor(() => expect(store.tasks.getTask(card.id)?.status).toBe("in_progress"));
    const updates = settings.rpcCalls.filter((call) => call.method === "updateProject").slice(before);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.input).toMatchObject({ statusMoves: { in_review: "in_progress" }, workflowPolicy: { reviewStatus: null }, authorName: "You" });
    expect((updates[0]!.input as { statuses: Array<{ id: string }> }).statuses.map((status) => status.id)).not.toContain("in_review");
    expect(store.tasks.getProject(project.id)?.statuses?.map((status) => status.id)).not.toContain("in_review");
  } finally { cleanup(); await harness.dispose(); }
});

it("asks only for the role when an empty status is referenced, and deletes an unreferenced empty status at once", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Workflow", prefix: "WF", color: "blue" });
    const settings = renderSlot(app.settingsSections[0]!, {}, rpcOf(harness));
    await editStatuses(settings);
    fireEvent.click(await settings.findByRole("button", { name: "Remove Done" }));
    await settings.findByRole("combobox", { name: "Done status" });
    expect(settings.queryByRole("combobox", { name: "Move cards to" })).toBeNull();
    fireEvent.click(settings.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(settings.queryByRole("combobox", { name: "Done status" })).toBeNull());
    expect(store.tasks.getProject(project.id)?.statuses?.map((status) => status.id)).toContain("done");
    // Todo is empty and no role names it: it goes without a dialog (the early statuses drop it on their own).
    fireEvent.click(settings.getByRole("button", { name: "Remove Todo" }));
    await waitFor(() => expect(store.tasks.getProject(project.id)?.statuses?.map((status) => status.id)).not.toContain("todo"));
    expect(settings.queryByRole("button", { name: "Delete" })).toBeNull();
  } finally { cleanup(); await harness.dispose(); }
});

it("picks the statuses an agent's Done may come from: the picker shows only while the switch is on, saves each change, names the real statuses, and never offers closed ones", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    store.tasks.updateProject(alpha.id, {
      statuses: [{ id: "backlog", name: "Ideas" }, { id: "in_progress", name: "Doing" }, { id: "in_review", name: "Checking" }, { id: "in_testing", name: "QA" }, { id: "done", name: "Shipped" }, { id: "canceled", name: "Dropped" }],
      workflowPolicy: { doneStatus: "done", canceledStatus: "canceled", inProgressStatus: "in_progress", newCardStatus: "backlog", reviewStatus: "in_review", testingStatus: "in_testing" } as never,
    });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])) });
    const region = () => within(settings.getByRole("region", { name: "Checks and review" }));
    const saved = () => store.tasks.getProject(alpha.id)?.doneFromStatuses;
    await settings.findByRole("combobox", { name: "Mode" });
    expect(settings.queryByTestId("done-from-statuses")).toBeNull();
    fireEvent.click(region().getByRole("switch", { name: "Done after review" }));
    const picker = await settings.findByTestId("done-from-statuses");
    expect(within(picker).getByTestId("done-from-any").textContent).toBe("Any status");
    // The full sentence sits behind the row's ⓘ button; it is opened whenever it is not showing.
    const hint = () => {
      const sentence = /^An agent can move a card to Done only from/;
      if (!within(document.body).queryByText(sentence)) fireEvent.click(region().getByRole("button", { name: "About Done after review" }));
      return within(document.body).getByText(sentence).textContent!;
    };
    expect(hint()).toMatch(/Done.*any status.*approving review.*Doing.*never blocked/i);
    // Closed statuses are never offered.
    fireEvent.click(within(picker).getByRole("combobox", { name: "Add status" }));
    expect((await settings.findAllByRole("option")).map(option => option.textContent)).toEqual(["Ideas", "Doing", "Checking", "QA"]);
    fireEvent.click(settings.getByRole("option", { name: "QA" }));
    await waitFor(() => expect(saved()).toEqual(["in_testing"]));
    fireEvent.click(within(settings.getByTestId("done-from-statuses")).getByRole("combobox", { name: "Add status" }));
    fireEvent.click(await settings.findByRole("option", { name: "Checking" }));
    await waitFor(() => expect(saved()).toEqual(["in_review", "in_testing"]));
    await waitFor(() => expect(hint()).toMatch(/Checking or QA/));
    expect(within(settings.getByTestId("done-from-statuses")).queryByTestId("done-from-any")).toBeNull();
    fireEvent.click(within(settings.getByTestId("done-from-statuses")).getByRole("button", { name: "Remove Checking" }));
    await waitFor(() => expect(saved()).toEqual(["in_testing"]));
    fireEvent.click(within(settings.getByTestId("done-from-statuses")).getByRole("button", { name: "Remove QA" }));
    await waitFor(() => expect(saved()).toEqual([]));
    await waitFor(() => expect(hint()).toMatch(/any status/i));
    // Turning the switch off hides the picker.
    fireEvent.click(region().getByRole("switch", { name: "Done after review" }));
    await waitFor(() => expect(settings.queryByTestId("done-from-statuses")).toBeNull());
  } finally { cleanup(); await harness.dispose(); }
});

const unloadGuarded = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

it("saves a status name on Enter, reverts it on Escape, and has no Save button", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, rpcOf(harness));
    await editStatuses(settings);
    const name = () => settings.getByRole("textbox", { name: "Status name todo" }) as HTMLInputElement;
    await wait(() => settings.getByRole("textbox", { name: "Status name todo" }));
    expect(within(settings.getByRole("region", { name: "Statuses" })).queryByRole("button", { name: /^(Save|Discard)/ })).toBeNull();
    fireEvent.change(name(), { target: { value: "Ready" } });
    expect(unloadGuarded()).toBe(true);
    fireEvent.keyDown(name(), { key: "Escape" });
    expect(name().value).toBe("Todo");
    expect(unloadGuarded()).toBe(false);
    fireEvent.blur(name());
    await tick(50);
    expect(settings.rpcCalls.filter((call) => call.method === "updateProject")).toHaveLength(0);
    fireEvent.change(name(), { target: { value: "Ready" } });
    fireEvent.keyDown(name(), { key: "Enter" });
    await wait(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find((status) => status.id === "todo")?.name).toBe("Ready"));
    await wait(() => expect(unloadGuarded()).toBe(false));
  } finally { cleanup(); await harness.dispose(); }
});

it("serializes two quick renames: the second is built on the first's result", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, rpcOf(harness));
    await editStatuses(settings);
    const field = async (id: string) => await settings.findByRole("textbox", { name: `Status name ${id}` });
    fireEvent.change(await field("todo"), { target: { value: "Ready" } });
    fireEvent.blur(await field("todo"));
    fireEvent.change(await field("backlog"), { target: { value: "Incoming" } });
    fireEvent.blur(await field("backlog"));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find((status) => status.id === "backlog")?.name).toBe("Incoming"));
    const writes = settings.rpcCalls.filter((call) => call.method === "updateProject").map((call) => call.input as { baseStatuses: { id: string; name: string }[] });
    expect(writes).toHaveLength(2);
    expect(writes[1]!.baseStatuses.find((status) => status.id === "todo")?.name).toBe("Ready");
    expect(store.tasks.getProject(alpha.id)?.statuses?.find((status) => status.id === "todo")?.name).toBe("Ready");
  } finally { cleanup(); await harness.dispose(); }
});

it("adds a new status by its ✓ button or Enter only, and cancels an unadded row", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, rpcOf(harness));
    await editStatuses(settings);
    fireEvent.click(await wait(() => settings.getByRole("button", { name: "Add status" })));
    const add = () => settings.getByRole("button", { name: "Add new status" });
    expect(add().hasAttribute("disabled")).toBe(true);
    fireEvent.change(settings.getByRole("textbox", { name: "New status name" }), { target: { value: "Review later" } });
    fireEvent.blur(settings.getByRole("textbox", { name: "New status name" }));
    await tick(50);
    expect(store.tasks.getProject(alpha.id)?.statuses?.some((status) => status.name === "Review later")).toBe(false);
    expect(unloadGuarded()).toBe(true);
    fireEvent.click(settings.getByRole("button", { name: "Cancel new status" }));
    expect(settings.queryByText("Not added")).toBeNull();
    expect(unloadGuarded()).toBe(false);
    fireEvent.click(settings.getByRole("button", { name: "Add status" }));
    fireEvent.change(settings.getByRole("textbox", { name: "New status name" }), { target: { value: "Review later" } });
    fireEvent.click(add());
    await wait(() => expect(store.tasks.getProject(alpha.id)?.statuses?.some((status) => status.name === "Review later")).toBe(true));
    await wait(() => expect(settings.queryByRole("textbox", { name: "New status name" })).toBeNull());
  } finally { cleanup(); await harness.dispose(); }
});

it("asks before Done closes the editor over an unadded status, and keeps the row across leaving the page", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const opts = rpcOf(harness);
    let settings = renderSlot(app.settingsSections[0]!, {}, opts);
    await editStatuses(settings);
    fireEvent.click(await settings.findByRole("button", { name: "Add status" }));
    fireEvent.change(settings.getByRole("textbox", { name: "New status name" }), { target: { value: "Review later" } });
    // Leaving the page and coming back reopens the editor with the row still marked "Not added".
    cleanup();
    settings = renderSlot(app.settingsSections[0]!, {}, opts);
    expect((await settings.findByRole("textbox", { name: "New status name" }) as HTMLInputElement).value).toBe("Review later");
    expect(settings.getByText("Not added")).toBeTruthy();
    // Done keeps the editor open and asks; Discard drops the row and closes.
    fireEvent.click(settings.getByRole("button", { name: "Done editing statuses" }));
    const prompt = within(await settings.findByRole("group", { name: "Statuses not added" }));
    expect(prompt.getByText("1 status not added")).toBeTruthy();
    expect(settings.queryByRole("textbox", { name: "New status name" })).not.toBeNull();
    fireEvent.click(prompt.getByRole("button", { name: "Discard" }));
    expect(settings.getByRole("list", { name: "Status order" })).toBeTruthy();
    expect(store.tasks.getProject(alpha.id)?.statuses?.some((status) => status.name === "Review later")).toBe(false);
    expect(unloadGuarded()).toBe(false);
    // Add stores the row, then closes.
    await editStatuses(settings);
    fireEvent.click(await settings.findByRole("button", { name: "Add status" }));
    fireEvent.change(settings.getByRole("textbox", { name: "New status name" }), { target: { value: "Review later" } });
    fireEvent.click(settings.getByRole("button", { name: "Done editing statuses" }));
    fireEvent.click(within(await settings.findByRole("group", { name: "Statuses not added" })).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.some((status) => status.name === "Review later")).toBe(true));
    await waitFor(() => expect(settings.getByRole("list", { name: "Status order" })).toBeTruthy());
  } finally { cleanup(); await harness.dispose(); }
});

// State lines report or ask for something; every other muted text under a control is a short hint, the rest sits behind its ⓘ button.
const STATE_LINES = [/^Without an approved plan a task stays in:/, /^Work Board could not confirm/, /^Enter the new rule's pattern/, /^Settings changed elsewhere/, /^Could not find a GitHub repository/];
const HINT_WORDS = 12;

it("keeps every visible settings hint to one short line; the explanations sit behind the ⓘ buttons", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue", linkedBbProjectId: "proj_example" });
    store.tasks.updateProject(alpha.id, { planning: "required" });
    registerTasksApi(bb, store);
    registerChecks(bb);
    const settings = renderSlot(app.settingsSections[0]!, {}, rpcOf(harness));
    await settings.findByRole("combobox", { name: "Mode" });
    await settings.findByRole("region", { name: "Repository checks" }).then((card) => within(card).findByLabelText("Branch"));
    await settings.findByRole("region", { name: "Manager" }).then((card) => within(card).findByRole("button", { name: /^Manager thread:/ }));
    const hints = [...settings.container.querySelectorAll<HTMLElement>("section p")]
      .filter((node) => !node.closest("details:not([open])"))
      .map((node) => (node.textContent ?? "").trim().replace(/\s+/g, " "))
      .filter((text) => text && !STATE_LINES.some((state) => state.test(text)));
    expect(hints.length).toBeGreaterThan(20);
    expect(hints.filter((text) => text.split(" ").length > HINT_WORDS)).toEqual([]);
    // Every card's explanation is reachable: the ⓘ buttons exist and carry their subject.
    const infos = settings.getAllByRole("button", { name: /^About / }).map((node) => node.getAttribute("aria-label"));
    expect(infos.length).toBeGreaterThan(15);
    expect(infos).toEqual(expect.arrayContaining(["About Mode", "About Check readiness", "About Check receipt", "About Done after review", "About Repository checks", "About Archive completed tasks after"]));
  } finally { cleanup(); await harness.dispose(); }
});

it("sends a status rename that is still being edited when the whole settings tree is unmounted", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const settings = renderSlot(app.settingsSections[0]!, {}, rpcOf(harness));
    await editStatuses(settings);
    const name = await settings.findByRole("textbox", { name: "Status name todo" });
    name.focus();
    fireEvent.change(name, { target: { value: "Ready" } });
    expect(settings.rpcCalls.filter((call) => call.method === "updateProject")).toHaveLength(0);
    // Navigating away removes the focused field without a blur.
    cleanup();
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find((status) => status.id === "todo")?.name).toBe("Ready"));
  } finally { cleanup(); await harness.dispose(); }
});

it("sends a status name reverted to its old stored value while a write of another name is in flight", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const { rpc } = rpcOf(harness) as { rpc: Record<string, (input: unknown) => unknown> };
    const writes: { input: { statuses: { id: string; name: string }[] }; release: () => void }[] = [];
    const real = rpc.updateProject!;
    rpc.updateProject = (input) => new Promise((resolve) => { writes.push({ input: input as never, release: () => resolve(real(input)) }); });
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    await editStatuses(settings);
    const name = async () => await settings.findByRole("textbox", { name: "Status name todo" }) as HTMLInputElement;
    fireEvent.change(await name(), { target: { value: "Ready" } });
    fireEvent.blur(await name());
    await waitFor(() => expect(writes).toHaveLength(1));
    fireEvent.change(await name(), { target: { value: "Todo" } });
    fireEvent.blur(await name());
    expect(unloadGuarded()).toBe(true);
    writes[0]!.release();
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.input.statuses.find((status) => status.id === "todo")?.name).toBe("Todo");
    writes[1]!.release();
    await waitFor(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find((status) => status.id === "todo")?.name).toBe("Todo"));
    await waitFor(() => expect(unloadGuarded()).toBe(false));
    expect((await name()).value).toBe("Todo");
    expect(settings.queryByRole("alert")).toBeNull();
  } finally { cleanup(); await harness.dispose(); }
});

it("sends a status name reverted while a write is in flight even when the settings tree is gone before the write settles, and shows it saved on return", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "A", color: "blue" });
    registerTasksApi(bb, store);
    const { rpc } = rpcOf(harness) as { rpc: Record<string, (input: unknown) => unknown> };
    const writes: { input: { statuses: { id: string; name: string }[] }; release: () => void }[] = [];
    const real = rpc.updateProject!;
    rpc.updateProject = (input) => new Promise((resolve) => { writes.push({ input: input as never, release: () => resolve(real(input)) }); });
    let settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    await editStatuses(settings);
    const name = async () => await wait(() => settings.getByRole("textbox", { name: "Status name todo" })) as HTMLInputElement;
    fireEvent.change(await name(), { target: { value: "Ready" } });
    fireEvent.blur(await name());
    await wait(() => expect(writes).toHaveLength(1));
    fireEvent.change(await name(), { target: { value: "Todo" } });
    cleanup();
    await tick(50);
    expect(writes).toHaveLength(1);
    writes[0]!.release();
    await wait(() => expect(writes).toHaveLength(2));
    expect(writes[1]!.input.statuses.find((status) => status.id === "todo")?.name).toBe("Todo");
    writes[1]!.release();
    await wait(() => expect(store.tasks.getProject(alpha.id)?.statuses?.find((status) => status.id === "todo")?.name).toBe("Todo"));
    await wait(() => expect(unloadGuarded()).toBe(false));
    settings = renderSlot(app.settingsSections[0]!, {}, { rpc });
    await editStatuses(settings);
    expect((await name()).value).toBe("Todo");
    expect(settings.queryByRole("alert")).toBeNull();
    expect(writes).toHaveLength(2);
  } finally { cleanup(); await harness.dispose(); }
});
