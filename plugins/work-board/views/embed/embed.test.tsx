// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { makeTask, rpcInput, taskTab } from "../../test-fixtures.js";
import { resetTaskDatasetCachesForTest, taskDatasetSnapshot } from "../../shell/task-dataset";
import { claimQuerySnapshotRevision, writeQuerySnapshot } from "../../shell/query-snapshot";
import * as planOpen from "../plan/open";
import { setupPlanHost } from "../plan/test-setup.js";
import { loadListPreference, storeListPreference } from "../list/list-preference.js";

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
}
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
if (!window.matchMedia) {
  window.matchMedia = (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
    dispatchEvent: () => false,
  });
}

const app = await loadPluginApp(() => import("../../app"));

afterEach(() => { cleanup(); window.localStorage.clear(); });

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const TASK_ID = "01HZZZZZZZZZZZZZZZZZZZZZT1";

const task = makeTask({
  id: TASK_ID,
  projectId: PROJECT_ID,
  number: 4,
  key: "TSK-4",
  title: "Ship task embeds",
  status: "in_progress",
  priority: "high",
  position: 100,
});

function directiveProps(attributes: Record<string, string>) {
  return {
    attributes,
    source: `::task{key="${attributes.key ?? ""}"}`,
    message: {
      id: "msg_1",
      threadId: "thr_1",
      turnId: "turn_1",
      projectId: null,
    },
    openWorkspaceFile: null,
  };
}

function taskDetailRpc(getTaskByKey: () => { task: typeof task }) {
  return {
    dodShow: () => ({ dod: null }),
    "config.get": (raw: unknown) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
    getTaskByKey,
    listProjects: () => ({ projects: [] }),
    getTask: () => ({ task: null }),
    listTasks: () => ({ tasks: [] }),
    listLabels: () => ({ labels: [] }),
    listAttachments: () => ({ attachments: [] }),
    listTaskThreads: () => ({ taskThreads: [] }),
    listPresets: () => ({ presets: [] }),
    listQuestions: () => ({ questions: [] }),
    listComments: () => ({ comments: [] }),
    searchThreads: () => ({ threads: [] }),
  };
}

describe("Task directive card", () => {
  it("renders live task data with a complete accessible name", async () => {
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task }) },
      },
    );

    const main = await slot.findByRole("button", {
      name: "TSK-4 — Ship task embeds, in progress, high priority — open task tab",
    });
    expect(main).toBeTruthy();
    expect(slot.rpcCalls).toContainEqual({
      method: "getTaskByKey",
      input: { taskKey: "TSK-4" },
    });
    expect(slot.getByText("TSK-4").closest("[aria-hidden]")).toBeTruthy();
  });

  it("omits the priority glyph and spoken priority when priority is none", async () => {
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task: { ...task, priority: "none" } }) },
      },
    );
    const main = await slot.findByRole("button", {
      name: "TSK-4 — Ship task embeds, in progress — open task tab",
    });
    expect(main.querySelectorAll("svg")).toHaveLength(1);
  });

  it("opens the thread task tab on primary click", async () => {
    const openTab = vi.fn(() => true);
    const slot = renderSlot(app.messageDirectives[0]!, directiveProps({ key: "TSK-4" }), { experimental_panel: { openTab }, rpc: { getTaskByKey: () => ({ task }) } });
    fireEvent.click(await slot.findByText("Ship task embeds"));
    expect(openTab).toHaveBeenCalledWith({ tab: expect.objectContaining({ id: "task-detail" }), params: { taskKey: "TSK-4" }, title: "TSK-4" });
  });

  it("falls back to the Tasks app when no side panel is available", async () => {
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task }) },
      },
    );
    fireEvent.click(await slot.findByText("Ship task embeds"));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: { subPath: "task/TSK-4" },
    });
  });

  it("shows the title fallback while loading and keeps it when not found", async () => {
    let resolveFetch: (value: { task: null }) => void;
    const pending = new Promise<{ task: null }>((resolve) => {
      resolveFetch = resolve;
    });
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-9", title: "Old embed work" }),
      { rpc: { getTaskByKey: () => pending } },
    );

    const loading = slot.getByRole("status", { name: "Loading task TSK-9" });
    expect(loading.textContent).toContain("Old embed work");

    resolveFetch!({ task: null });
    await slot.findByText(/Old embed work.*not found/i);
    fireEvent.click(slot.getByRole("button", { name: "Open Work Board" }));
    expect(slot.navigateCalls).toContainEqual({
      method: "toPluginPanel",
      path: "work-board",
      options: {},
    });
  });

  it("renders the generic not-found copy without a title fallback", async () => {
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-9" }),
      {
        rpc: { getTaskByKey: () => ({ task: null }) },
      },
    );
    await slot.findByText(/not found/i);
  });

  it("rejects malformed keys without calling the backend", () => {
    const malformed: Record<string, string>[] = [
      {},
      { key: "  " },
      { key: "not a key" },
    ];
    for (const attributes of malformed) {
      const slot = renderSlot(
        app.messageDirectives[0]!,
        directiveProps(attributes),
        {
          rpc: {},
        },
      );
      slot.getByText(/invalid task link/i);
      expect(slot.rpcCalls).toHaveLength(0);
      cleanup();
    }
  });

  it("offers a retry that refetches after a transport error", async () => {
    let fail = true;
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-4" }),
      {
        rpc: {
          getTaskByKey: () => {
            if (fail) throw new Error("boom");
            return { task };
          },
        },
      },
    );
    const retry = await slot.findByRole("button", { name: "Retry" });
    fail = false;
    fireEvent.click(retry);
    await slot.findByText("Ship task embeds");
  });

  it("refetches on matching realtime payloads and ignores unrelated ones", async () => {
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task }) },
      },
    );
    await slot.findByText("Ship task embeds");
    const calls = () =>
      slot.rpcCalls.filter((call) => call.method === "getTaskByKey").length;
    const baseline = calls();

    await slot.emitRealtime("tasks:changed", {
      taskId: "01HZZZZZZZZZZZZZZZZZZZZZT9",
      projectId: PROJECT_ID,
    });
    await slot.emitRealtime("projects:changed", {
      projectId: "01HZZZZZZZZZZZZZZZZZZZZZP9",
    });
    expect(calls()).toBe(baseline);

    await slot.emitRealtime("tasks:changed", {
      taskId: TASK_ID,
      projectId: PROJECT_ID,
    });
    await waitFor(() => expect(calls()).toBe(baseline + 1));

    await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
    await waitFor(() => expect(calls()).toBe(baseline + 2));
  });

  it("refetches an unresolved card on any tasks event so new tasks appear", async () => {
    let created = false;
    const slot = renderSlot(
      app.messageDirectives[0]!,
      directiveProps({ key: "TSK-4" }),
      {
        rpc: { getTaskByKey: () => ({ task: created ? task : null }) },
      },
    );
    await slot.findByText(/not found/i);
    created = true;
    await slot.emitRealtime("tasks:changed", {
      taskId: TASK_ID,
      projectId: PROJECT_ID,
    });
    await slot.findByText("Ship task embeds");
  });
});

describe("Task embed panel", () => {
  it("keeps long refusal items in a scrollable keyboard-dismissable dialog", async () => {
    const items = Array.from({ length: 10 }, (_, index) => ({ id: `item_${index}`, text: `${index}: ${"Long requirement ".repeat(30)}` }));
    const slot = renderSlot(taskTab(app), { threadId: "thr_viewed", environment: null }, {
      experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-4" } },
      rpc: { ...taskDetailRpc(() => ({ task })), updateTask: () => ({ ok: false, error: { code: "dod_incomplete", message: "Incomplete", unchecked: items, expectedDodContext: "context" } }) },
    });
    fireEvent.keyDown(await slot.findByRole("button", { name: "Change task status" }), { key: "ArrowDown" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Done" }));
    const prompt = await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
    expect(prompt.className).toContain("overflow-y-auto");
    expect(within(prompt).getAllByRole("listitem")).toHaveLength(10);
    expect(within(prompt).getByLabelText("Reason for override")).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(slot.queryByRole("dialog", { name: "Incomplete Definition of done" })).toBeNull());
  });
  it("asks for an override after a structured refusal and sends its context", async () => {
    const updates: Record<string, unknown>[] = [];
    const slot = renderSlot(taskTab(app), { threadId: "thr_viewed", environment: null }, {
      experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-4" } },
      rpc: { ...taskDetailRpc(() => ({ task })), listProjects: () => ({ projects: [{ id: PROJECT_ID, name: "Example", prefix: "TSK", nextTaskNumber: 5, color: "blue", folderId: null, linkedBbProjectId: null, createdAt: task.createdAt }] }),
        updateTask: (raw: unknown) => { const input = rpcInput(raw); updates.push(input); return input.dodOverrideReason ? { ok: false, error: { code: "dod_context_changed", message: "Context changed" } } : { ok: false, error: { code: "dod_incomplete", message: "Unchecked", unchecked: [{ id: "item_example", text: "Review result" }], expectedDodContext: "context_example" } }; },
      },
    });
    fireEvent.keyDown(await slot.findByRole("button", { name: "Change task status" }), { key: "ArrowDown" });
    fireEvent.click(await slot.findByRole("menuitem", { name: "Done" }));
    const prompt = await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
    expect(within(prompt).getByText("Review result")).toBeTruthy();
    expect(within(prompt).getByRole("button", { name: "Confirm override" })).toHaveProperty("disabled", true);
    fireEvent.change(within(prompt).getByLabelText("Reason for override"), { target: { value: "Accepted" } });
    fireEvent.click(within(prompt).getByRole("button", { name: "Confirm override" }));
    await waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]).toMatchObject({ taskId: task.id, status: "done", dodOverrideReason: "Accepted", expectedDodContext: "context_example" });
    expect(await slot.findByText("Context changed")).toBeTruthy();
  });
  it("marks an item with evidence as the owner without using the viewed thread identity", async () => {
    let checked = false;
    const mark = vi.fn(() => { checked = true; return { dod: { frozen: true, items: [{ id: "item_example", text: "Review result", checked }] } }; });
    const slot = renderSlot(taskTab(app), { threadId: "thr_viewed", environment: null }, {
      experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-4" } },
      rpc: { ...taskDetailRpc(() => ({ task })), listProjects: () => ({ projects: [{ id: PROJECT_ID, name: "Example", prefix: "TSK", nextTaskNumber: 5, color: "blue", folderId: null, linkedBbProjectId: null, createdAt: task.createdAt }] }), dodShow: () => ({ dod: { frozen: true, items: [{ id: "item_example", text: "Review result", checked }] } }), dodSetChecked: mark },
    });
    fireEvent.click(await slot.findByRole("checkbox", { name: "Review result" }));
    const save = slot.getByRole("button", { name: "Save" });
    expect(save).toHaveProperty("disabled", true);
    fireEvent.change(slot.getByLabelText("Evidence"), { target: { value: "https://example.com/evidence" } });
    fireEvent.click(save);
    await waitFor(() => expect(mark).toHaveBeenCalledTimes(1));
    expect(mark.mock.calls[0]).toEqual([{ key: task.id, id: "item_example", checked: true, detail: "https://example.com/evidence", expectedItemText: "Review result", expectedChecked: false }]);
    await waitFor(() => expect(slot.getByRole("checkbox", { name: "Review result" })).toHaveProperty("checked", true));
  });
  it("shows the linked project's active card limit in the thread board", async () => {
    const slot = renderSlot(taskTab(app), { threadId: "thr_limit", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_limit", projectId: "proj_thread" }) } },
      rpc: { ...boardRpc(), projectQueueList: () => ({ entries: [] }), getActiveCardLimit: () => ({ startCap: { started: 1, cap: 10, datePaused: 0 }, auto: { enabled: false, min: null, max: null, change: null }, count: 1, limit: 5, pending: 0, overLimit: false, verified: true, revision: 1, enablement: { allowed: true }, holders: [{ taskId: task.id, key: task.key, title: task.title, reasons: ["lead"] }], gateAttempts: [] }) },
    });
    const trigger = await slot.findByRole("button", { name: "Active cards 1 of 5, queue empty" });
    expect(slot.rpcCalls).toContainEqual({ method: "getActiveCardLimit", input: { projectId: PROJECT_ID } });
    fireEvent.click(trigger);
    expect(await slot.findByRole("list", { name: "Cards holding a slot" })).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Limit: manual" }));
    expect(slot.getByRole("spinbutton", { name: "Cards" })).toBeTruthy();
  });
  it("remembers the panel's last task per thread instead of replaying the open request", async () => {
    sessionStorage.clear();
    const first = renderSlot(taskTab(app), { threadId: "thr_mem", environment: null }, { rpc: taskDetailRpc(() => ({ task })), experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "OLD-4" } } });
    await first.findByRole("textbox", { name: "Task title" });
    cleanup();

    const reopened = renderSlot(taskTab(app), { threadId: "thr_mem", environment: null }, { rpc: taskDetailRpc(() => ({ task })) });
    await reopened.findByRole("textbox", { name: "Task title" });
    expect(reopened.rpcCalls.some((call) => call.method === "getTaskByKey" && rpcInput(call.input).taskKey === "OLD-4")).toBe(true);
    cleanup();

    const switched = renderSlot(taskTab(app), { threadId: "thr_mem", environment: null }, { rpc: taskDetailRpc(() => ({ task })), experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-4" } } });
    await switched.findByRole("textbox", { name: "Task title" });
    cleanup();

    const again = renderSlot(taskTab(app), { threadId: "thr_mem", environment: null }, { rpc: taskDetailRpc(() => ({ task })) });
    await again.findByRole("textbox", { name: "Task title" });
    expect(again.rpcCalls.some((call) => call.method === "getTaskByKey" && rpcInput(call.input).taskKey === "TSK-4")).toBe(true);
    sessionStorage.clear();
  });

  it("keeps an aliased task in the side panel until the user opens Tasks", async () => {
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, { rpc: taskDetailRpc(() => ({ task })), experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "OLD-4" } } });
    await slot.findByRole("textbox", { name: "Task title" });
    expect(slot.navigateCalls).toEqual([]);
    fireEvent.click(slot.getByRole("button", { name: "Open OLD-4 in Tasks" }));
    expect(slot.navigateCalls).toEqual([
      {
        method: "toPluginPanel",
        path: "work-board",
        options: { subPath: "task/OLD-4" },
      },
    ]);
  });

  it("resyncs the embedded task detail after reconnect", async () => {
    let title = "Stale embedded detail";
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
        realtimeConnectionState: "connected",
        rpc: taskDetailRpc(() => ({ task: { ...task, title } })), experimental_fixedTabTarget: { tabId: "task", target: { taskKey: "TSK-4" } } });
    await slot.findByText("Stale embedded detail");

    title = "Recovered embedded detail";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    expect(slot.queryByText("Recovered embedded detail")).toBeNull();
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Recovered embedded detail");
  });

  it("shows the board linked to the panel's thread, regardless of the current route or last project", async () => {
    const getThread = vi.fn(async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }));
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      context: { projectId: "proj_unrelated", threadId: "thr_unrelated" },
      sdk: { threads: { get: getThread } },
      rpc: boardRpc(),
    });
    await slot.findByText("Linked project board");
    await slot.findByRole("button", { name: "New Todo task" });
    expect(getThread).toHaveBeenCalledWith({ threadId: "thr_1" });
    expect(slot.rpcCalls.filter((call) => call.method === "listTasks").every((call) => rpcInput(call.input).projectId === PROJECT_ID)).toBe(true);
    expect(slot.navigateCalls).toEqual([]);
    expect(taskTab(app).layout).toBe("flush");
  });

  it("opens a board card in this panel and returns to its board", async () => {
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: boardRpc(),
    });
    fireEvent.click(await slot.findByText(task.title));
    await slot.findByRole("textbox", { name: "Task title" });
    expect(slot.navigateCalls).toEqual([]);
    const heading = slot
      .getByRole("button", { name: "Back to project board" })
      .closest("header")!;
    expect(heading.getAttribute("aria-label")).toBe("Task heading");
    expect(
      heading.contains(
        slot.getByRole("button", { name: "Copy task link" }),
      ),
    ).toBe(true);
    expect(slot.getAllByText(task.key)).toHaveLength(1);
    fireEvent.click(slot.getByRole("button", { name: "Back to project board" }));
    await slot.findByRole("button", { name: "New Todo task" });
    expect(slot.navigateCalls).toEqual([]);
    fireEvent.click(slot.getByRole("button", { name: "Open board in Tasks" }));
    expect(slot.navigateCalls).toEqual([{ method: "toPluginPanel", path: "work-board", options: { subPath: `${PROJECT_ID}?view=board` } }]);
  });

  it("filters the thread board by type, status, priority and label, preserving filters after opening a task", async () => {
    const label = { id: "01HZZZZZZZZZZZZZZZZZZZZZL1", projectId: PROJECT_ID, name: "Bug", color: "red" };
    const selected = { ...task, labelIds: [label.id] };
    const epic = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT2", key: "TSK-2", projectId: PROJECT_ID, title: "Epic milestone", type: "epic", status: "todo", priority: "low" });
    const other = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT3", key: "TSK-3", projectId: PROJECT_ID, title: "Other work", status: "todo", priority: "low" });
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: {
        ...boardRpc(),
        listLabels: () => ({ labels: [label] }),
        listTasks: (raw: unknown) => ({ tasks: rpcInput(raw).activeOnly ? [] : [selected, epic, other], nextCursor: null }),
      },
    });
    await slot.findByText(epic.title);
    const choose = async (name: string, option: string) => {
      fireEvent.keyDown(slot.getByRole("button", { name: new RegExp(`^${name}`) }), { key: "ArrowDown" });
      fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: option }));
      fireEvent.keyDown(slot.container.ownerDocument, { key: "Escape" });
    };
    await choose("Type", "Epic");
    expect(slot.queryByText(selected.title)).toBeNull();
    expect(slot.queryByText(other.title)).toBeNull();
    await choose("Type", "All");
    expect(slot.getByText(selected.title)).toBeTruthy();
    expect(slot.getByText(other.title)).toBeTruthy();
    expect(slot.getByText(epic.title)).toBeTruthy();
    expect(loadListPreference(`project:${PROJECT_ID}`).filters.type).toBeUndefined();
    await choose("Status", "In Progress");
    expect(slot.queryByText(other.title)).toBeNull();
    await choose("Type", "Epic");
    expect(slot.queryByText(selected.title)).toBeNull();
    await choose("Type", "All");
    expect(slot.getByText(selected.title)).toBeTruthy();
    expect(slot.queryByText(other.title)).toBeNull();
    expect(loadListPreference(`project:${PROJECT_ID}`).filters.statuses).toEqual(["in_progress"]);
    fireEvent.click(slot.getByRole("button", { name: "Clear" }));
    await choose("Priority", "High");
    expect(slot.queryByText(epic.title)).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Clear" }));
    await choose("Label", "Bug");
    expect(slot.queryByText(other.title)).toBeNull();
    expect(slot.queryByText(epic.title)).toBeNull();
    expect(slot.getByText("1 task")).toBeTruthy();
    fireEvent.click(slot.getByText(selected.title));
    await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.click(slot.getByRole("button", { name: "Back to project board" }));
    await slot.findByRole("button", { name: /^Label.*Bug/ });
    await slot.findByText(selected.title);
    expect(slot.queryByText(other.title)).toBeNull();
    expect(loadListPreference(`project:${PROJECT_ID}`).filters.labelNames).toEqual(["Bug"]);
    fireEvent.click(slot.getByRole("button", { name: "Clear" }));
    await slot.findByText(other.title);
    await slot.findByText(epic.title);
    expect(slot.navigateCalls).toEqual([]);
  });

  it("hides every card for a saved label that is no longer available", async () => {
    storeListPreference(`project:${PROJECT_ID}`, {
      filters: { statuses: [], priorities: [], labelNames: ["Removed label"] }, sort: "manual",
    });
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: boardRpc(),
    });
    await slot.findByRole("button", { name: /^Label.*Removed label/ });
    expect(slot.queryByText(task.title)).toBeNull();
    expect(slot.getByText("0 tasks")).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Clear" }));
    await slot.findByText(task.title);
  });

  it("uses visible neighbors for a filtered drag and retains hidden cards", async () => {
    storeListPreference(`project:${PROJECT_ID}`, {
      filters: { statuses: [], priorities: ["high"], labelNames: [] }, sort: "manual",
    });
    const hidden = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT2", projectId: PROJECT_ID, key: "TSK-2", title: "Hidden low priority", status: "todo", priority: "low", position: 100 });
    const target = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT3", projectId: PROJECT_ID, key: "TSK-3", title: "Visible high priority", status: "todo", priority: "high", position: 200 });
    const boardMove = vi.fn(() => ({ ok: true, task: { ...task, status: "todo" } }));
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: {
        ...boardRpc(), boardMove,
        listTasks: (raw: unknown) => ({ tasks: rpcInput(raw).activeOnly ? [] : [hidden, target, task], nextCursor: null }),
      },
    });
    const dragged = (await slot.findByText(task.title)).closest<HTMLElement>("[data-task-key]")!;
    const targetCard = slot.getByText(target.title).closest<HTMLElement>("[data-task-key]")!;
    const column = slot.container.querySelector<HTMLElement>('[data-board-column="todo"]')!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-board-column") && this !== column) return { ...rect, left: 300, right: 530 };
      return this === targetCard ? { ...rect, top: 80, bottom: 120, height: 40 } : rect;
    });
    try {
      fireEvent.pointerDown(dragged, { button: 0, clientX: 10, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
      expect(boardMove.mock.calls[0]).toEqual([{
        taskId: task.id, status: "todo", beforeTaskId: null, afterTaskId: target.id, authorName: "You", reportDodRefusal: true,
      }]);
      expect(Array.from(column.querySelectorAll("[data-task-key]"), (card) => card.getAttribute("data-task-key"))).toEqual([task.key, target.key]);
      fireEvent.click(slot.getByRole("button", { name: "Clear" }));
      expect(Array.from(column.querySelectorAll("[data-task-key]"), (card) => card.getAttribute("data-task-key"))).toEqual([hidden.key, task.key, target.key]);
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("restores a card whose move was refused and shows the reason, for example an unapproved plan", async () => {
    const reason = "TSK-1 plan v2 is draft; with planning required a card enters In Progress only after its plan is approved (`bb work-board plan show TSK-1`)";
    const target = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT3", projectId: PROJECT_ID, key: "TSK-3", title: "Neighbour", status: "todo", priority: "high", position: 200 });
    const boardMove = vi.fn(async () => { throw new Error(reason); });
    const listTasks = vi.fn((raw: unknown) => ({ tasks: rpcInput(raw).activeOnly ? [] : [target, task], nextCursor: null }));
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: { ...boardRpc(), boardMove, listTasks },
    });
    const dragged = (await slot.findByText(task.title)).closest<HTMLElement>("[data-task-key]")!;
    const targetCard = slot.getByText(target.title).closest<HTMLElement>("[data-task-key]")!;
    const column = slot.container.querySelector<HTMLElement>('[data-board-column="todo"]')!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-board-column") && this !== column) return { ...rect, left: 300, right: 530 };
      return this === targetCard ? { ...rect, top: 80, bottom: 120, height: 40 } : rect;
    });
    try {
      fireEvent.pointerDown(dragged, { button: 0, clientX: 10, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
      await slot.findByText(reason);
      // The card was moved on screen first; the board is read again, so it is back where the server has it.
      await waitFor(() => expect(Array.from(column.querySelectorAll("[data-task-key]"), (card) => card.getAttribute("data-task-key"))).toEqual([target.key]));
      expect(slot.container.querySelector(`[data-board-column="${task.status}"] [data-task-key="${task.key}"]`)).not.toBeNull();
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("undoes a refused drag even if the board refresh fails", async () => {
    let failReads = false;
    const target = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT3", projectId: PROJECT_ID, key: "TSK-3", title: "Neighbour", status: "todo", position: 200 });
    const boardMove = vi.fn(() => { failReads = true; return { ok: false, error: { code: "dod_incomplete", message: "Incomplete", unchecked: [{ id: "item", text: "Review" }], expectedDodContext: "context" } }; });
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: { ...boardRpc(), boardMove, listTasks: (raw: unknown) => { if (failReads) throw new Error("Unavailable"); return { tasks: rpcInput(raw).activeOnly ? [] : [target, task], nextCursor: null }; } },
    });
    const dragged = (await slot.findByText(task.title)).closest<HTMLElement>("[data-task-key]")!;
    const targetCard = slot.getByText(target.title).closest<HTMLElement>("[data-task-key]")!;
    const column = slot.container.querySelector<HTMLElement>('[data-board-column="todo"]')!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-board-column") && this !== column) return { ...rect, left: 300, right: 530 };
      return this === targetCard ? { ...rect, top: 80, bottom: 120, height: 40 } : rect;
    });
    try {
      fireEvent.pointerDown(dragged, { button: 0, clientX: 10, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
      await waitFor(() => expect(slot.container.querySelector(`[data-board-column="${task.status}"] [data-task-key="${task.key}"]`)).not.toBeNull());
    } finally { spy.mockRestore(); }
  });

  it("keeps a newer drag when an older drag is refused", async () => {
    let rejectFirst!: (result: unknown) => void;
    const first = new Promise(resolve => { rejectFirst = resolve; });
    let calls = 0;
    const boardMove = vi.fn(() => ++calls === 1 ? first : new Promise(() => {}));
    const target = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT3", projectId: PROJECT_ID, key: "TSK-3", title: "Neighbour", status: "todo", position: 200 });
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: { ...boardRpc(), boardMove, listTasks: (raw: unknown) => ({ tasks: rpcInput(raw).activeOnly ? [] : [target, task], nextCursor: null }) },
    });
    const dragged = (await slot.findByText(task.title)).closest<HTMLElement>("[data-task-key]")!;
    const todo = slot.container.querySelector<HTMLElement>('[data-board-column="todo"]')!;
    const original = slot.container.querySelector<HTMLElement>(`[data-board-column="${task.status}"]`)!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === todo.parentElement?.parentElement) return { ...rect, right: 900, width: 900 };
      if (this === todo) return rect;
      if (this === original) return { ...rect, x: 300, left: 300, right: 530 };
      if (this.hasAttribute("data-board-column")) return { ...rect, x: 600, left: 600, right: 830 };
      return rect;
    });
    try {
      fireEvent.pointerDown(dragged, { button: 0, clientX: 310, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
      const moved = await waitFor(() => { const node = todo.querySelector<HTMLElement>(`[data-task-key="${task.key}"]`); expect(node).not.toBeNull(); return node!; });
      fireEvent.pointerDown(moved, { button: 0, clientX: 10, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 310, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 310, clientY: 40 });
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(2));
      rejectFirst({ ok: false, error: { code: "dod_incomplete", message: "Incomplete", unchecked: [{ id: "item", text: "Review" }], expectedDodContext: "context" } });
      await waitFor(() => expect(original.querySelector(`[data-task-key="${task.key}"]`)).not.toBeNull());
      expect(slot.queryByRole("dialog", { name: "Incomplete Definition of done" })).toBeNull();
    } finally { spy.mockRestore(); }
  });

  it("restores the confirmed placement after two refused drags and a failed reload", async () => {
    let rejectFirst!: (result: unknown) => void;
    const first = new Promise(resolve => { rejectFirst = resolve; });
    let rejectSecond!: (result: unknown) => void;
    const second = new Promise(resolve => { rejectSecond = resolve; });
    let failReads = false;
    let calls = 0;
    const boardMove = vi.fn(() => ++calls === 1 ? first : second);
    const target = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT3", projectId: PROJECT_ID, key: "TSK-3", title: "Neighbour", status: "todo", position: 200 });
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: { ...boardRpc(), boardMove, listTasks: (raw: unknown) => { if (failReads) throw new Error("Unavailable"); return { tasks: rpcInput(raw).activeOnly ? [] : [target, task], nextCursor: null }; } },
    });
    const dragged = (await slot.findByText(task.title)).closest<HTMLElement>("[data-task-key]")!;
    const todo = slot.container.querySelector<HTMLElement>('[data-board-column="todo"]')!;
    const original = slot.container.querySelector<HTMLElement>(`[data-board-column="${task.status}"]`)!;
    const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === todo.parentElement?.parentElement) return { ...rect, right: 900, width: 900 };
      if (this === todo) return rect;
      if (this === original) return { ...rect, x: 300, left: 300, right: 530 };
      if (this.hasAttribute("data-board-column")) return { ...rect, x: 600, left: 600, right: 830 };
      return rect;
    });
    try {
      fireEvent.pointerDown(dragged, { button: 0, clientX: 310, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
      const moved = await waitFor(() => { const node = todo.querySelector<HTMLElement>(`[data-task-key="${task.key}"]`); expect(node).not.toBeNull(); return node!; });
      failReads = true;
      fireEvent.pointerDown(moved, { button: 0, clientX: 10, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 40 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 40 });
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(todo.querySelector(`[data-task-key="${task.key}"]`)).not.toBeNull());
      expect(original.querySelector(`[data-task-key="${task.key}"]`)).toBeNull();
      rejectFirst({ ok: false, error: { code: "dod_incomplete", message: "Incomplete", unchecked: [{ id: "item", text: "Review" }], expectedDodContext: "context" } });
      await new Promise(resolve => setTimeout(resolve, 0));
      resetTaskDatasetCachesForTest();
      rejectSecond({ ok: false, error: { code: "dod_incomplete", message: "Incomplete", unchecked: [{ id: "item", text: "Review" }], expectedDodContext: "context" } });
      const dialog = await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(original.querySelector(`[data-task-key="${task.key}"]`)).not.toBeNull());
    } finally { spy.mockRestore(); }
  });

  describe("the board after a refused move", () => {
    const refusal = { ok: false, error: { code: "dod_incomplete", message: "Incomplete", unchecked: [{ id: "item", text: "Review" }], expectedDodContext: "context" } };
    const card = (n: number, overrides: Partial<typeof task>) => makeTask({ id: `01HZZZZZZZZZZZZZZZZZZZZZ${String(n).padStart(2, "0")}`, projectId: PROJECT_ID, key: `TSK-${n}`, title: `Card ${n}`, ...overrides });
    const keysIn = (slot: { container: HTMLElement }, status: string) => Array.from(slot.container.querySelectorAll(`[data-board-column="${status}"] [data-task-key]`), (node) => node.getAttribute("data-task-key"));
    const holdReply = () => {
      let release!: (result: unknown) => void;
      let done = false;
      const promise = new Promise(resolve => { release = (result) => { done = true; resolve(result); }; });
      return { promise, release, settled: () => done };
    };
    const droppedAt = (slot: { container: HTMLElement }, from: HTMLElement, x: number, y: number, startX: number) => {
      fireEvent.pointerDown(from, { button: 0, clientX: startX, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: x, clientY: y });
      fireEvent.pointerUp(window, { clientX: x, clientY: y });
    };
    /** Every column has its own horizontal band, so a drop at x lands in the column that owns it. */
    const mockColumns = (slot: { container: HTMLElement }, bands: Record<string, number>) => {
      const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
      const board = slot.container.querySelector<HTMLElement>("[data-board-column]")!.parentElement!.parentElement!;
      return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this === board) return { ...rect, right: 5000, width: 5000 };
        const status = this.getAttribute("data-board-column");
        if (status) { const left = bands[status] ?? 3000; return { ...rect, x: left, left, right: left + 230 }; }
        return rect;
      });
    };
    const bands = { canceled: 0, in_progress: 300, done: 600 };
    /** The shell's own search keeps the persisted rows current as patches arrive: put the rows from before the moves back, so the next reload publishes stale ones. */
    const persistStale = async (rows: unknown[]) => {
      const snapshot = taskDatasetSnapshot(PROJECT_ID);
      writeQuerySnapshot(snapshot.name, rows, claimQuerySnapshotRevision(snapshot.name));
      await new Promise(resolve => setTimeout(resolve, 40));
    };

    /** In Progress → Canceled succeeds on the server with its reply held; the same card is then sent to Done, refused, and the board read fails. */
    async function lateSuccess(options: { persistedRows: boolean; partial?: boolean; holdReply?: boolean }) {
      storeListPreference(`project:${PROJECT_ID}`, { filters: { statuses: [], priorities: ["high"], labelNames: [] }, sort: "manual" });
      const moved = card(4, { status: "in_progress", priority: "high", position: 100 });
      const visible = card(5, { status: "canceled", priority: "high", position: 100 });
      const hidden = card(6, { status: "canceled", priority: "low", position: 200 });
      const unrelated = card(7, { status: "todo", priority: "high", position: 100 });
      const rows = [visible, hidden, moved, unrelated];
      const read = { failing: false, partial: false, calls: 0, tasks: new Map(rows.map(row => [row.id, row])) };
      const held = holdReply();
      let calls = 0;
      const boardMove = vi.fn(() => ++calls === 1 ? held.promise : refusal);
      const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
        sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
        rpc: {
          ...boardRpc(), boardMove,
          getTask: (raw: unknown) => ({ task: read.tasks.get(String(rpcInput(raw).taskId)) ?? null }),
          listTasks: (input: unknown) => {
            read.calls++;
            if (read.failing) {
              // A first page that leaves the moved card out, then a second page that fails.
              if (read.partial && rpcInput(input).cursor === undefined) return { tasks: rpcInput(input).activeOnly ? [] : [...read.tasks.values()].filter(row => row.id !== moved.id), nextCursor: "page-2" };
              throw new Error("Unavailable");
            }
            return { tasks: rpcInput(input).activeOnly ? [] : [...read.tasks.values()], nextCursor: null };
          },
        },
      });
      const dragged = (await slot.findByText(moved.title)).closest<HTMLElement>("[data-task-key]")!;
      if (options.persistedRows) {
        const snapshot = taskDatasetSnapshot(PROJECT_ID);
        writeQuerySnapshot(snapshot.name, rows, claimQuerySnapshotRevision(snapshot.name));
        await new Promise(resolve => setTimeout(resolve, 40));
      } else resetTaskDatasetCachesForTest();
      const spy = mockColumns(slot, bands);
      // Drop after the visible card: the optimistic order of the whole column is visible, moved, hidden.
      droppedAt(slot, dragged, 10, 150, 310);
      await waitFor(() => expect(keysIn(slot, "canceled")).toEqual([visible.key, moved.key]));
      read.failing = true;
      read.partial = options.partial === true;
      const inCanceled = await waitFor(() => { const node = slot.container.querySelector<HTMLElement>(`[data-board-column="canceled"] [data-task-key="${moved.key}"]`); expect(node).not.toBeNull(); return node!; });
      droppedAt(slot, inCanceled, 610, 40, 10);
      const dialog = await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
      await waitFor(() => expect(keysIn(slot, "in_progress")).toEqual([moved.key]));
      // The reply that is held can stay held: the card is then shown in In Progress, where the refusal put it.
      if (options.holdReply !== true) {
        held.release({ ok: true, task: { ...moved, status: "canceled", position: 1124 } });
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      return { slot, spy, moved, visible, hidden, unrelated, read, boardMove, held };
    }
    it.each([false, true])("shows the placement a late success saved after a newer refusal and a failed reload (persisted rows: %s)", async (persistedRows) => {
      const { slot, spy, moved, visible, hidden } = await lateSuccess({ persistedRows });
      try {
        // A stale publication after the late success and the settled moves must not undo it either.
        await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
        await new Promise(resolve => setTimeout(resolve, 80));
        fireEvent.click(slot.getByRole("button", { name: "Clear" }));
        await waitFor(() => expect(keysIn(slot, "canceled")).toEqual([visible.key, hidden.key, moved.key]));
        expect(keysIn(slot, "in_progress")).toEqual([]);
        expect(slot.container.querySelectorAll(`[data-task-key="${moved.key}"]`)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    });

    it("keeps the confirmed placement through a patch of another card and replaces it by a newer read of the card", async () => {
      const { slot, spy, moved, visible, hidden, unrelated, read } = await lateSuccess({ persistedRows: true });
      try {
        fireEvent.click(slot.getByRole("button", { name: "Clear" }));
        const order = [visible.key, hidden.key, moved.key];
        await waitFor(() => expect(keysIn(slot, "canceled")).toEqual(order));
        read.tasks.set(unrelated.id, { ...unrelated, title: "Renamed" });
        await slot.emitRealtime("tasks:changed", { taskId: unrelated.id, projectId: PROJECT_ID });
        await slot.findByText("Renamed");
        expect(keysIn(slot, "canceled")).toEqual(order);
        expect(keysIn(slot, "in_progress")).toEqual([]);
        // A newer read of the card itself, without a full reload, is what the board then shows.
        read.tasks.set(moved.id, { ...moved, status: "in_review", position: 5 });
        await slot.emitRealtime("tasks:changed", { taskId: moved.id, projectId: PROJECT_ID });
        await waitFor(() => expect(keysIn(slot, "in_review")).toEqual([moved.key]));
        expect(slot.container.querySelectorAll(`[data-task-key="${moved.key}"]`)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    });

    // The first authoritative read of the card is the one that reports it gone, so the pin is still active when removal is tested:
    // the card is on screen at its confirmed place (from the stale rows, or from the confirmed row when a page left it out) just before.
    it.each([false, true])("removes the pinned card when the first authoritative read of it reports it archived (first page omits it: %s)", async (partial) => {
      const { slot, spy, moved, read } = await lateSuccess({ persistedRows: !partial, partial });
      try {
        await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
        await new Promise(resolve => setTimeout(resolve, 80));
        fireEvent.click(slot.getByRole("button", { name: "Clear" }));
        await waitFor(() => expect(keysIn(slot, "canceled")).toContain(moved.key));
        expect(slot.container.querySelectorAll(`[data-task-key="${moved.key}"]`)).toHaveLength(1);
        read.tasks.set(moved.id, { ...moved, status: "canceled", position: 1124, archivedAt: "2026-07-16T00:00:00.000Z" });
        await slot.emitRealtime("tasks:changed", { taskId: moved.id, projectId: PROJECT_ID });
        await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${moved.key}"]`)).toBeNull());
      } finally { spy.mockRestore(); }
    });

    it("keeps the confirmed card through a first page that omits it and a second page that fails", async () => {
      // The refusal's reload shows the partial page before the reply arrives; a second reload shows it after.
      const { slot, spy, moved, visible, hidden } = await lateSuccess({ persistedRows: false, partial: true });
      try {
        await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
        await new Promise(resolve => setTimeout(resolve, 80));
        fireEvent.click(slot.getByRole("button", { name: "Clear" }));
        await waitFor(() => expect(keysIn(slot, "canceled")).toEqual([visible.key, hidden.key, moved.key]));
        expect(keysIn(slot, "in_progress")).toEqual([]);
        expect(slot.container.querySelectorAll(`[data-task-key="${moved.key}"]`)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    });

    it.each(["before", "after"])("keeps the surviving placement of a refused third move when a stale publication comes %s its refusal while the first reply is pending", async (order) => {
      const moved = card(4, { status: "in_progress", priority: "high", position: 100 });
      const visible = card(5, { status: "canceled", priority: "high", position: 100 });
      const rows = [visible, moved];
      const read = { failing: false, calls: 0 };
      const first = holdReply();
      const third = holdReply();
      let calls = 0;
      const boardMove = vi.fn(() => ++calls === 1 ? first.promise : calls === 2 ? { ok: true, task: { ...moved, status: "in_review", position: 500 } } : third.promise);
      const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
        sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
        rpc: { ...boardRpc(), boardMove, listTasks: (input: unknown) => { read.calls++; if (read.failing) throw new Error("Unavailable"); return { tasks: rpcInput(input).activeOnly ? [] : rows, nextCursor: null }; } },
      });
      const dragged = (await slot.findByText(moved.title)).closest<HTMLElement>("[data-task-key]")!;
      const snapshot = taskDatasetSnapshot(PROJECT_ID);
      writeQuerySnapshot(snapshot.name, rows, claimQuerySnapshotRevision(snapshot.name));
      await new Promise(resolve => setTimeout(resolve, 40));
      resetTaskDatasetCachesForTest();
      const spy = mockColumns(slot, { canceled: 0, in_progress: 300, done: 600, in_review: 900 });
      const cardIn = (status: string) => waitFor(() => { const node = slot.container.querySelector<HTMLElement>(`[data-board-column="${status}"] [data-task-key="${moved.key}"]`); expect(node).not.toBeNull(); return node!; });
      // A stale publication: the reload shows the persisted pre-move rows, then fails. It has to have happened, with reply 1 still unreleased.
      const stale = async () => {
        const before = read.calls;
        await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
        await waitFor(() => expect(read.calls).toBeGreaterThan(before));
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(first.settled()).toBe(false);
      };
      try {
        droppedAt(slot, dragged, 10, 150, 310);
        droppedAt(slot, await cardIn("canceled"), 910, 40, 10);
        await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(2));
        read.failing = true;
        droppedAt(slot, await cardIn("in_review"), 610, 40, 910);
        await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(3));
        if (order === "before") {
          await stale();
          // The newest move has no reply yet: it stays where it was dropped.
          expect(keysIn(slot, "done")).toEqual([moved.key]);
        }
        third.release(refusal);
        const dialog = await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
        await waitFor(() => expect(keysIn(slot, "in_review")).toEqual([moved.key]));
        if (order === "after") await stale();
        expect(keysIn(slot, "in_review")).toEqual([moved.key]);
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
        // The older reply comes last and is older than the confirmation that survived.
        first.release({ ok: true, task: { ...moved, status: "canceled", position: 1124 } });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(keysIn(slot, "in_review")).toEqual([moved.key]);
        expect(slot.container.querySelectorAll(`[data-task-key="${moved.key}"]`)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    });

    it("shows what a complete reload read after the write, even from a read shared before it", async () => {
      const { slot, spy, moved, read } = await lateSuccess({ persistedRows: true });
      try {
        fireEvent.click(slot.getByRole("button", { name: "Clear" }));
        await waitFor(() => expect(keysIn(slot, "canceled")).toContain(moved.key));
        read.failing = false;
        read.tasks.set(moved.id, { ...moved, status: "done", position: 7 });
        await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
        await waitFor(() => expect(keysIn(slot, "done")).toEqual([moved.key]));
        expect(keysIn(slot, "canceled")).not.toContain(moved.key);
        expect(slot.container.querySelectorAll(`[data-task-key="${moved.key}"]`)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    });

    it("keeps a fresh authoritative placement of the card over a stale reload that then fails", async () => {
      const { slot, spy, moved, visible, hidden, unrelated, read } = await lateSuccess({ persistedRows: true });
      try {
        fireEvent.click(slot.getByRole("button", { name: "Clear" }));
        await waitFor(() => expect(keysIn(slot, "canceled")).toContain(moved.key));
        // The fresh read of the card puts it in In Review; the reload that follows shows the persisted pre-move rows and fails.
        read.tasks.set(moved.id, { ...moved, status: "in_review", position: 5 });
        await slot.emitRealtime("tasks:changed", { taskId: moved.id, projectId: PROJECT_ID });
        await waitFor(() => expect(keysIn(slot, "in_review")).toEqual([moved.key]));
        await persistStale([visible, hidden, moved, unrelated]);
        const reads = read.calls;
        await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
        await waitFor(() => expect(read.calls).toBeGreaterThan(reads));
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(keysIn(slot, "in_review")).toEqual([moved.key]);
        expect(keysIn(slot, "in_progress")).toEqual([]);
        expect(slot.container.querySelectorAll(`[data-task-key="${moved.key}"]`)).toHaveLength(1);
      } finally { spy.mockRestore(); }
    });

    /** Move 1 to Canceled is held, move 2 to In Review succeeds, move 3 to Done is refused: the card shows In Review with reply 1 still out. */
    async function threeMoves() {
      const moved = card(4, { status: "in_progress", priority: "high", position: 100 });
      const visible = card(5, { status: "canceled", priority: "high", position: 100 });
      const rows = [visible, moved];
      const read = { failing: false, calls: 0, fresh: new Map<string, ReturnType<typeof card>>(rows.map(row => [row.id, row])) };
      const first = holdReply();
      const third = holdReply();
      let calls = 0;
      const boardMove = vi.fn(() => { calls++; return calls === 1 ? first.promise : calls === 2 ? { ok: true, task: { ...moved, status: "in_review", position: 500 } } : calls === 3 ? third.promise : refusal; });
      const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
        sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
        rpc: {
          ...boardRpc(), boardMove,
          getTask: (raw: unknown) => ({ task: read.fresh.get(String(rpcInput(raw).taskId)) ?? null }),
          listTasks: (input: unknown) => { read.calls++; if (read.failing) throw new Error("Unavailable"); return { tasks: rpcInput(input).activeOnly ? [] : rows, nextCursor: null }; },
        },
      });
      const dragged = (await slot.findByText(moved.title)).closest<HTMLElement>("[data-task-key]")!;
      const snapshot = taskDatasetSnapshot(PROJECT_ID);
      writeQuerySnapshot(snapshot.name, rows, claimQuerySnapshotRevision(snapshot.name));
      await new Promise(resolve => setTimeout(resolve, 40));
      resetTaskDatasetCachesForTest();
      const spy = mockColumns(slot, { canceled: 0, in_progress: 300, done: 600, in_review: 900, todo: 1200 });
      const cardIn = (status: string) => waitFor(() => { const node = slot.container.querySelector<HTMLElement>(`[data-board-column="${status}"] [data-task-key="${moved.key}"]`); expect(node).not.toBeNull(); return node!; });
      const stale = async () => {
        await persistStale(rows);
        const before = read.calls;
        await slot.emitRealtime("projects:changed", { projectId: PROJECT_ID });
        await waitFor(() => expect(read.calls).toBeGreaterThan(before));
        await new Promise(resolve => setTimeout(resolve, 80));
      };
      droppedAt(slot, dragged, 10, 150, 310);
      droppedAt(slot, await cardIn("canceled"), 910, 40, 10);
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(2));
      read.failing = true;
      droppedAt(slot, await cardIn("in_review"), 610, 40, 910);
      await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(3));
      third.release(refusal);
      const dialog = await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
      await waitFor(() => expect(keysIn(slot, "in_review")).toEqual([moved.key]));
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      return { slot, spy, moved, read, first, cardIn, stale, boardMove };
    }

    it("removes the card on an authoritative archive while an older reply is out and keeps it removed", async () => {
      const { slot, spy, moved, read, first, stale } = await threeMoves();
      try {
        expect(first.settled()).toBe(false);
        read.fresh.set(moved.id, { ...moved, status: "in_review", position: 500, archivedAt: "2026-07-16T00:00:00.000Z" });
        await slot.emitRealtime("tasks:changed", { taskId: moved.id, projectId: PROJECT_ID });
        await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${moved.key}"]`)).toBeNull());
        await stale();
        expect(slot.container.querySelector(`[data-task-key="${moved.key}"]`)).toBeNull();
        first.release({ ok: true, task: { ...moved, status: "canceled", position: 1124 } });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(slot.container.querySelector(`[data-task-key="${moved.key}"]`)).toBeNull();
      } finally { spy.mockRestore(); }
    });

    it("keeps an authoritative archive of the card when the delayed success of an earlier move arrives", async () => {
      // Move 1 to Canceled commits and its reply is held; move 2 to Done is refused and the reload fails; no other move succeeds.
      const { slot, spy, moved, read, held } = await lateSuccess({ persistedRows: true, holdReply: true });
      try {
        expect(keysIn(slot, "in_progress")).toEqual([moved.key]);
        read.tasks.set(moved.id, { ...moved, status: "canceled", position: 1124, archivedAt: "2026-07-16T00:00:00.000Z" });
        await slot.emitRealtime("tasks:changed", { taskId: moved.id, projectId: PROJECT_ID });
        await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${moved.key}"]`)).toBeNull());
        expect(held.settled()).toBe(false);
        held.release({ ok: true, task: { ...moved, status: "canceled", position: 1124 } });
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(slot.container.querySelector(`[data-task-key="${moved.key}"]`)).toBeNull();
        fireEvent.click(slot.getByRole("button", { name: "Clear" }));
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(slot.container.querySelector(`[data-task-key="${moved.key}"]`)).toBeNull();
      } finally { spy.mockRestore(); }
    });

    it("restores a refused move to the placement a fresh read of the card found, not to the write it superseded", async () => {
      const { slot, spy, moved, read, first, cardIn, stale } = await threeMoves();
      try {
        read.fresh.set(moved.id, { ...moved, status: "done", position: 9 });
        await slot.emitRealtime("tasks:changed", { taskId: moved.id, projectId: PROJECT_ID });
        await waitFor(() => expect(keysIn(slot, "done")).toEqual([moved.key]));
        await stale();
        expect(keysIn(slot, "done")).toEqual([moved.key]);
        // A newer move of the card is refused while reply 1 is still out.
        droppedAt(slot, await cardIn("done"), 1210, 40, 610);
        await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
        await waitFor(() => expect(keysIn(slot, "done")).toEqual([moved.key]));
        expect(keysIn(slot, "in_review")).toEqual([]);
        expect(keysIn(slot, "todo")).toEqual([]);
        expect(first.settled()).toBe(false);
      } finally { spy.mockRestore(); }
    });

    it("keeps a card restored after a refused reorder through a first page that omits its neighbour and a failed second page", async () => {
      const [a, b, c, d] = [1, 2, 3, 4].map(n => card(10 + n, { status: "todo", position: n * 100 }));
      let failing = false;
      const boardMove = vi.fn(() => { failing = true; return refusal; });
      const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
        sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
        rpc: {
          ...boardRpc(), boardMove,
          listTasks: (input: unknown) => {
            if (failing) {
              // The first page holds only A and B; the second fails.
              if (rpcInput(input).cursor === undefined) return { tasks: rpcInput(input).activeOnly ? [] : [a, b], nextCursor: "page-2" };
              throw new Error("Unavailable");
            }
            return { tasks: rpcInput(input).activeOnly ? [] : [a, b, c, d], nextCursor: null };
          },
        },
      });
      const dragged = (await slot.findByText(c.title)).closest<HTMLElement>("[data-task-key]")!;
      resetTaskDatasetCachesForTest();
      const spy = mockColumns(slot, { todo: 0 });
      try {
        droppedAt(slot, dragged, 10, 2, 10);
        await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
        await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
        await new Promise(resolve => setTimeout(resolve, 80));
        expect(keysIn(slot, "todo")).toEqual([a.key, b.key, c.key]);
      } finally { spy.mockRestore(); }
    });

    it("restores the whole order of a refused reorder when the reload fails", async () => {
      const [a, b, c, d] = [1, 2, 3, 4].map(n => card(10 + n, { status: "todo", position: n * 100 }));
      let failing = false;
      const boardMove = vi.fn(() => { failing = true; return refusal; });
      const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
        sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
        rpc: { ...boardRpc(), boardMove, listTasks: (input: unknown) => { if (failing) throw new Error("Unavailable"); return { tasks: rpcInput(input).activeOnly ? [] : [a, b, c, d], nextCursor: null }; } },
      });
      const dragged = (await slot.findByText(c.title)).closest<HTMLElement>("[data-task-key]")!;
      // A read that just finished is shared for a moment: drop it so the reload after the refusal really fails.
      resetTaskDatasetCachesForTest();
      const spy = mockColumns(slot, { todo: 0 });
      try {
        droppedAt(slot, dragged, 10, 2, 10);
        await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
        await slot.findByRole("dialog", { name: "Incomplete Definition of done" });
        await waitFor(() => expect(keysIn(slot, "todo")).toEqual([a.key, b.key, c.key, d.key]));
      } finally { spy.mockRestore(); }
    });

    it("keeps a newer confirmed placement when an older reply arrives late", async () => {
      const first = holdReply();
      const moved = card(4, { status: "in_progress", priority: "high", position: 100 });
      let calls = 0;
      const boardMove = vi.fn(() => ++calls === 1 ? first.promise : { ok: true, task: { ...moved, status: "done", position: 900 } });
      const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
        sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
        rpc: { ...boardRpc(), boardMove, listTasks: (input: unknown) => ({ tasks: rpcInput(input).activeOnly ? [] : [moved], nextCursor: null }) },
      });
      const dragged = (await slot.findByText(moved.title)).closest<HTMLElement>("[data-task-key]")!;
      const spy = mockColumns(slot, { todo: 0, in_progress: 300, done: 600 });
      try {
        droppedAt(slot, dragged, 10, 40, 310);
        const inTodo = await waitFor(() => { const node = slot.container.querySelector<HTMLElement>(`[data-board-column="todo"] [data-task-key="${moved.key}"]`); expect(node).not.toBeNull(); return node!; });
        droppedAt(slot, inTodo, 610, 40, 10);
        await waitFor(() => expect(keysIn(slot, "done")).toEqual([moved.key]));
        await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(2));
        first.release({ ok: true, task: { ...moved, status: "todo", position: 50 } });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(keysIn(slot, "done")).toEqual([moved.key]);
        expect(keysIn(slot, "todo")).toEqual([]);
      } finally { spy.mockRestore(); }
    });
  });


  it("keeps task links from messages working and offers a return to the thread's board", async () => {
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: boardRpc(), experimental_fixedTabTarget: { tabId: "task", target: { taskKey: task.key } } });
    await slot.findByRole("textbox", { name: "Task title" });
    fireEvent.click(slot.getByRole("button", { name: "Back to project board" }));
    await slot.findByRole("button", { name: "New Todo task" });
    expect(slot.navigateCalls).toEqual([]);
  });

  it("opens newly created tasks in this panel", async () => {
    const creates: Record<string, unknown>[] = [];
    const created = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT9", key: "TSK-9", title: "Created in the thread board" });
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: {
        ...boardRpc(),
        createTask: (raw: unknown) => { creates.push(rpcInput(raw)); return { ok: true, task: created }; },
        getTaskByKey: () => ({ task: created }),
      },
    });
    fireEvent.click(await slot.findByRole("button", { name: "New Todo task" }));
    expect((await slot.findByRole("dialog")).closest("[data-dialog-scope]")).toBeTruthy();
    // The New task dialog opens on a kind chooser; pick plain Task.
    fireEvent.click(await slot.findByRole("button", { name: "Task" }));
    fireEvent.change(await slot.findByLabelText("Task title"), { target: { value: created.title } });
    const submit = slot.getByRole("button", { name: "Create task" });
    await waitFor(() => expect(submit).toHaveProperty("disabled", false));
    fireEvent.click(submit);
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0]).toMatchObject({ projectId: PROJECT_ID, title: created.title });
    await slot.findByRole("button", { name: "Open TSK-9 in Tasks" });
    expect(slot.navigateCalls).toEqual([]);
  });

  it("explains a missing project link instead of showing another project's board", async () => {
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_unlinked" }) } },
      rpc: boardRpc(),
    });
    await slot.findByText(/no.*project.*linked/i);
    expect(slot.rpcCalls.filter((call) => call.method === "listTasks")).toHaveLength(0);
    fireEvent.click(slot.getByRole("button", { name: "Manage projects" }));
    expect(slot.navigateCalls).toEqual([{ method: "toPluginPanel", path: "work-board", options: { subPath: "manage" } }]);
  });

  it("retries a failed thread lookup without blocking task links", async () => {
    let failed = true;
    const slot = renderSlot(taskTab(app), { threadId: "thr_1", environment: null }, {
      sdk: { threads: { get: async () => {
        if (failed) throw new Error("Thread temporarily unavailable");
        return makeThreadResponse({ id: "thr_1", projectId: "proj_thread" });
      } } },
      rpc: boardRpc(),
    });
    expect((await slot.findByRole("alert")).textContent).toBe("Thread temporarily unavailable");
    failed = false;
    fireEvent.click(slot.getByRole("button", { name: "Retry" }));
    await slot.findByRole("button", { name: "New Todo task" });
  });
});


describe("Board hosts in other plugins' UI", () => {
  it("renders the thread's board into a host node, outlines the thread's own cards and marks the host ready", async () => {
    const host = document.createElement("div");
    host.setAttribute("data-work-board-host", "board");
    host.setAttribute("data-thread-id", "thr_1");
    document.body.appendChild(host);
    try {
      const overlay = app.appOverlays.find((registration) => registration.id === "board-hosts")!;
      renderSlot(overlay, {}, {
        sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
        rpc: {
          ...boardRpc(),
          questionCounts: (raw: unknown) => ({ counts: (raw as { taskIds: string[] }).taskIds.map((taskId) => ({ taskId, unanswered: 1, decisions: 0, checks: 1, waitingOnOwner: true, newestUnansweredAt: task.createdAt })) }),
          threadTasks: () => ({ tasks: [{
            key: task.key, title: task.title, projectName: "Linked project board", archived: false, linkName: "Attached", linkedAt: task.createdAt,
            url: `/plugins/work-board/work-board/task/${task.key}`,
            status: { id: "in_progress", name: "In Progress", iconName: "work-board/status-in_progress", cssColor: "var(--attention)" },
          }] }),
        },
      });
      await waitFor(() => expect(host.getAttribute("data-work-board-ready")).toBe("true"));
      expect(host.querySelector('[data-bb-plugin="work-board"]')).not.toBeNull();
      await waitFor(() => expect(host.querySelector(`[data-task-key="${task.key}"]`)).not.toBeNull());
      // The thread's own card is highlighted, and the same card waits on the owner: both states show on it, independently.
      await waitFor(() => expect(host.querySelector(`[data-task-key="${task.key}"]`)?.matches('[data-state~="warning"]')).toBe(true));
      expect(host.querySelector(`[data-task-key="${task.key}"]`)?.matches('[data-state~="highlighted"]')).toBe(true);
      expect(host.textContent).toContain("Linked project board");

      // A web link click goes to the host's surface when the host takes it, and stays a plain click otherwise.
      const root = host.querySelector<HTMLElement>('[data-bb-plugin="work-board"]')!;
      const link = root.appendChild(Object.assign(document.createElement("a"), { href: "https://example.com/doc", textContent: "Doc" }));
      const opened: string[] = [];
      const take = (event: Event) => { opened.push((event as CustomEvent<{ url: string }>).detail.url); event.preventDefault(); };
      host.addEventListener("work-board:open-url", take);
      expect(fireEvent.click(link)).toBe(false);
      expect(opened).toEqual(["https://example.com/doc"]);
      host.removeEventListener("work-board:open-url", take);
      expect(fireEvent.click(link)).toBe(true);
      expect(fireEvent.click(link, { metaKey: true })).toBe(true);
      expect(opened).toHaveLength(1);
    } finally {
      host.remove();
    }
  });
});

describe("Task requests from a board host", () => {
  const overlay = () => app.appOverlays.find((registration) => registration.id === "board-hosts")!;
  function mount(attributes: Record<string, string>, rpc: Record<string, unknown> = {}) {
    sessionStorage.clear();
    const host = document.createElement("div");
    host.setAttribute("data-work-board-host", "board");
    for (const [name, value] of Object.entries(attributes)) host.setAttribute(name, value);
    document.body.appendChild(host);
    const view = renderSlot(overlay(), {}, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_1", projectId: "proj_thread" }) } },
      rpc: { ...boardRpc(), threadTasks: () => ({ tasks: [] }), listTaskPlanVersions: () => ({ plan: null, versions: [] }), ...rpc },
    });
    const set = (next: Record<string, string | null>) => {
      for (const [name, value] of Object.entries(next)) value === null ? host.removeAttribute(name) : host.setAttribute(name, value);
    };
    return { host, view, set, cleanup: () => { view.unmount(); host.remove(); } };
  }
  const showsTask = (host: HTMLElement) => !!host.querySelector('[aria-label="Back to project board"]');
  const showsPlan = (host: HTMLElement) => [...host.querySelectorAll("button")].some((button) => button.textContent === `Back to ${task.key}`);
  const showsBoard = (host: HTMLElement) => !showsTask(host) && !showsPlan(host) && host.textContent!.includes("Linked project board");

  it("isolates Write plan between two actual hosted boards for the same task", async () => {
    const harnesses: import("@get-bb/plugin-sdk/testing").FakePluginHarness[] = [];
    const fixture = setupPlanHost(harnesses);
    const hosts = ["task", "plan"].map((view, index) => {
      const node = document.createElement("div");
      node.setAttribute("data-work-board-host", "board");
      node.setAttribute("data-thread-id", `thr_host_${index}`);
      node.setAttribute("data-task-key", fixture.task.key);
      node.setAttribute("data-task-request", "1");
      if (view === "plan") node.setAttribute("data-task-view", "plan");
      document.body.appendChild(node);
      return node;
    });
    const view = renderSlot(overlay(), {}, {
      sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_host_0", projectId: "proj_thread" }) } },
      rpc: { ...fixture.rpc, threadTasks: () => ({ tasks: [] }) },
    });
    try {
      const first = within(hosts[0]!);
      const second = within(hosts[1]!);
      await second.findByText("No plan yet");
      fireEvent.click(await first.findByRole("button", { name: "Write plan" }));
      await first.findByRole("textbox", { name: "Plan Markdown" });
      expect(second.queryByRole("textbox", { name: "Plan Markdown" })).toBeNull();
    } finally {
      view.unmount();
      hosts.forEach(host => host.remove());
      await Promise.all(harnesses.map(harness => harness.dispose()));
    }
  });

  it.each(["task", "overview"] as const)("discards hosted Write intent after a same-key read during delayed %s lookup", async delayed => {
    const harnesses: import("@get-bb/plugin-sdk/testing").FakePluginHarness[] = [];
    const invalidate = vi.spyOn(planOpen, "invalidateHostedPlanIntent");
    const fixture = setupPlanHost(harnesses);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let delay = false, blocked = 0;
    const rpc = { ...fixture.rpc, threadTasks: () => ({ tasks: [] }), listTaskPlanVersions: async (input: unknown) => {
      if (delay && delayed === "overview") { blocked++; await gate; }
      return fixture.rpc.listTaskPlanVersions!(input);
    }, getTaskByKey: async (input: unknown) => {
      if (delay && delayed === "task") { blocked++; await gate; }
      return fixture.rpc.getTaskByKey!(input);
    } };
    const { host, set, cleanup } = mount({ "data-thread-id": "thr_1", "data-task-key": fixture.task.key, "data-task-request": "1" }, rpc);
    try {
      const inside = within(host);
      await inside.findByText("No plan yet");
      await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
      delay = true;
      fireEvent.click(await inside.findByRole("button", { name: "Write plan" }));
      await waitFor(() => expect(blocked).toBeGreaterThan(0));
      set({ "data-task-request": "2", "data-task-view": "plan" });
      await inside.findByRole("button", { name: `Back to ${fixture.task.key}` });
      await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
      release();
      await inside.findByText("No plan yet");
      expect(inside.queryByRole("textbox", { name: "Plan Markdown" })).toBeNull();
    } finally { release(); cleanup(); invalidate.mockRestore(); await Promise.all(harnesses.map(harness => harness.dispose())); }
  });

  it("preserves text already being edited when a host reopens the same plan", async () => {
    const harnesses: import("@get-bb/plugin-sdk/testing").FakePluginHarness[] = [];
    const invalidate = vi.spyOn(planOpen, "invalidateHostedPlanIntent");
    const fixture = setupPlanHost(harnesses);
    const { host, set, cleanup } = mount({ "data-thread-id": "thr_1", "data-task-key": fixture.task.key, "data-task-request": "1" }, { ...fixture.rpc, threadTasks: () => ({ tasks: [] }) });
    try {
      const inside = within(host);
      fireEvent.click(await inside.findByRole("button", { name: "Write plan" }));
      const editor = await inside.findByRole("textbox", { name: "Plan Markdown" }) as HTMLTextAreaElement;
      fireEvent.change(editor, { target: { value: "A draft worth keeping" } });
      await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
      set({ "data-task-request": "2", "data-task-view": "plan" });
      await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2));
      expect((inside.getByRole("textbox", { name: "Plan Markdown" }) as HTMLTextAreaElement).value).toBe("A draft worth keeping");
    } finally { cleanup(); invalidate.mockRestore(); await Promise.all(harnesses.map(harness => harness.dispose())); }
  });

  it("opens a requested task or plan at mount and on every changed request, and ignores removal and thread changes", async () => {
    const { host, set, cleanup } = mount({ "data-thread-id": "thr_1", "data-task-key": task.key, "data-task-request": "1" });
    try {
      await waitFor(() => expect(showsTask(host)).toBe(true));
      fireEvent.click(host.querySelector('[aria-label="Back to project board"]')!);
      await waitFor(() => expect(showsBoard(host)).toBe(true));
      set({ "data-task-request": "2" });
      await waitFor(() => expect(showsTask(host)).toBe(true));
      set({ "data-task-request": "3", "data-task-view": "plan" });
      await waitFor(() => expect(showsPlan(host)).toBe(true));
      set({ "data-task-request": "4", "data-task-view": null });
      await waitFor(() => expect(showsTask(host)).toBe(true));
      // Removing the request is no navigation: the task stays.
      set({ "data-task-key": null, "data-task-request": null });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(showsTask(host)).toBe(true);
      // A chat change remounts on the new chat's own route; the old request is not replayed.
      set({ "data-thread-id": "thr_2" });
      await waitFor(() => expect(showsBoard(host)).toBe(true));
    } finally { cleanup(); }
  });

  it("returns from the plan view to the task and ignores an invalid key", async () => {
    const first = mount({ "data-thread-id": "thr_1", "data-task-key": task.key, "data-task-request": "1", "data-task-view": "plan" });
    try {
      await waitFor(() => expect(showsPlan(first.host)).toBe(true));
      fireEvent.click([...first.host.querySelectorAll("button")].find((button) => button.textContent === `Back to ${task.key}`)!);
      await waitFor(() => expect(showsTask(first.host)).toBe(true));
    } finally { first.cleanup(); }
    const second = mount({ "data-thread-id": "thr_1", "data-task-key": "not a key", "data-task-request": "1" });
    try {
      await waitFor(() => expect(showsBoard(second.host)).toBe(true));
    } finally { second.cleanup(); }
  });

  it("opens non-route links separately inside the thread overlay", async () => {
    const { host, cleanup } = mount({ "data-thread-id": "thr_1" });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const initialUrl = window.location.href;
    try {
      await waitFor(() => expect(showsBoard(host)).toBe(true));
      const root = host.querySelector<HTMLElement>('[data-bb-plugin="work-board"]')!;
      for (const href of ["/api/v1/plugins/work-board/http/attachments/download?attachmentId=example", "/foo"]) {
        const link = root.appendChild(Object.assign(document.createElement("a"), { href, textContent: "link" }));
        expect(fireEvent.click(link)).toBe(false);
        expect(open).toHaveBeenLastCalledWith(new URL(href, initialUrl).href, "_blank", "noopener");
      }
      expect(open).toHaveBeenCalledTimes(2);
      expect(window.location.href).toBe(initialUrl);
      expect(showsBoard(host)).toBe(true);
    } finally { open.mockRestore(); cleanup(); }
  });

  it("opens task and plan links clicked inside the board in place, and the Plan card's plan too", async () => {
    const { host, cleanup } = mount({ "data-thread-id": "thr_1" }, {
      listProjects: () => ({ projects: boardRpc().listProjects().projects.map((project) => ({ ...project, planning: "required" })) }),
    });
    try {
      await waitFor(() => expect(showsBoard(host)).toBe(true));
      const root = host.querySelector<HTMLElement>('[data-bb-plugin="work-board"]')!;
      const link = (href: string) => root.appendChild(Object.assign(document.createElement("a"), { href, textContent: "link" }));
      expect(fireEvent.click(link(`/plugins/work-board/work-board/task/${task.key}`), { metaKey: true })).toBe(true);
      expect(showsTask(host)).toBe(false);
      expect(fireEvent.click(link(`/plugins/work-board/work-board/task/${task.key}`))).toBe(false);
      await waitFor(() => expect(showsTask(host)).toBe(true));
      const write = await waitFor(() => {
        const button = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === "Write plan");
        expect(button).toBeDefined();
        return button!;
      });
      fireEvent.click(write);
      await waitFor(() => expect(showsPlan(host)).toBe(true));
      fireEvent.click([...host.querySelectorAll("button")].find((button) => button.textContent === `Back to ${task.key}`)!);
      await waitFor(() => expect(showsTask(host)).toBe(true));
      expect(fireEvent.click(link(`/plugins/work-board/work-board/task/${task.key}/plan`))).toBe(false);
      await waitFor(() => expect(showsPlan(host)).toBe(true));
    } finally { cleanup(); }
  });
});

function boardRpc() {
  const project = {
    id: PROJECT_ID, name: "Linked project board", prefix: "TSK", nextTaskNumber: 5,
    color: "purple", folderId: null, linkedBbProjectId: "proj_thread", createdAt: task.createdAt,
  };
  return {
    ...taskDetailRpc(() => ({ task })),
    listProjects: () => ({ projects: [
      { ...project, id: "01HZZZZZZZZZZZZZZZZZZZZZP2", name: "Unrelated project", prefix: "OTHER", linkedBbProjectId: "proj_other" },
      project,
    ] }),
    listTasks: (raw: unknown) => {
      const input = rpcInput(raw);
      return { tasks: input.activeOnly || input.parentTaskId || input.type === "epic" ? [] : [task], nextCursor: null };
    },
    listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
    listBbProjects: () => ({ bbProjects: [] }),
  };
}
it("places the queue after the manager in the embedded board header", async () => {
  const slot = renderSlot(taskTab(app), { threadId: "thr_example", environment: null }, {
    sdk: { threads: { get: async () => makeThreadResponse({ id: "thr_example", projectId: "proj_thread" }), list: async () => [] } },
    rpc: { ...boardRpc(), getAttentionSettings: () => ({ manager: null, linkedBbProjectId: null }), projectQueueList: () => ({ entries: [{ taskId: "task_example", key: "EXA-1", title: "Example", status: "todo", position: 1, threadId: "thr_example", next: true }] }) },
  });
  const queue = await slot.findByRole("button", { name: /^Active cards .*, next EXA-1$/ });
  const header = queue.closest("header")!;
  expect((await within(header).findByText("Manager")).compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
