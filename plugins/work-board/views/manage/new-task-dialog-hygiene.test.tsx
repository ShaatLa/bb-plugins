// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";
import { NEW_TASK_DRAFT_STORAGE_KEY } from "./new-task-draft.js";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
const app = await loadPluginApp(() => import("../../app"));
afterEach(() => { cleanup(); vi.useRealTimers(); window.localStorage.clear(); });

const waitUntil = async <T,>(check: () => T, maxMs = 8_000): Promise<T> => {
  let lastError: unknown;
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 50) {
    try { return check(); } catch (error) { lastError = error; }
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  }
  throw lastError;
};

const Panel = app.navPanels[0]!.component;
const ID_A = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const ID_B = "01HZZZZZZZZZZZZZZZZZZZZZP2";
const base = { prefix: "EXA", nextTaskNumber: 5, color: "blue", folderId: null, linkedBbProjectId: null, createdAt: "2026-07-15T00:00:00.000Z" };
const projectA = { ...base, id: ID_A, name: "Alpha" };
const projectB = { ...base, id: ID_B, name: "Beta", prefix: "BET" };

function rpcWith(extra: Record<string, (input: unknown) => unknown>, calls: string[] = []) {
  const handlers: Record<string, (input: unknown) => unknown> = {
    "config.get": (raw) => ({ projectId: rpcInput(raw).projectId, values: { dodEnabled: "off" } }),
    listProjects: () => ({ projects: [projectA] }),
    listFolders: () => ({ folders: [] }),
    listPresets: () => ({ presets: [] }),
    sidebarSummary: () => ({ projects: [] }),
    listTasks: () => ({ tasks: [] }),
    listLabels: () => ({ labels: [] }),
    listBbProjects: () => ({ bbProjects: [] }),
    ...extra,
  };
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, (input: unknown) => { calls.push(method); return handler(input); }]));
}

const EXPECTED_DELTA = { projects: 3, labels: 1 };
const created = (input: Record<string, unknown>) => makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT1", projectId: String(input.projectId), key: "EXA-5", title: String(input.title) });

describe("closed New task / New project dialogs", () => {
  it("fire no dialog-only reads until opened", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const calls: string[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: ID_A }, { rpc: rpcWith({}, calls) });
    await waitUntil(() => expect(slot.getAllByRole("button", { name: /New task/ }).length).toBeGreaterThan(0));
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(calls).not.toContain("listBbProjects");
    const labelReads = calls.filter((call) => call === "listLabels").length;
    fireEvent.click(slot.getAllByRole("button", { name: /New task/ })[0]!);
    await waitUntil(() => slot.getByRole("button", { name: /^Task\b/ }));
    await waitUntil(() => expect(calls.filter((call) => call === "listLabels").length).toBeGreaterThan(labelReads));
  });

  it("a dialog mounted late adds no project or label reads on projects:changed while closed, and opens on the renamed project", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const calls: string[] = [];
    let listed = [projectA];
    const task = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT9", projectId: ID_A, key: "EXA-9", title: "A task", number: 9 });
    const slot = renderSlot(app.navPanels[0]!, { subPath: `${ID_A}?view=board` }, { rpc: rpcWith({
      listProjects: () => ({ projects: listed }),
      listTasks: () => ({ tasks: [task] }),
    }, calls) });
    await waitUntil(() => slot.getByText("A task"));
    // The list view (and its own New task dialog) mounts only now, after the shell has settled.
    slot.lifecycle.rerender(<Panel subPath={`${ID_A}?view=list`} />);
    await waitUntil(() => slot.getByText("1 task"));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    const reads = () => ({ projects: calls.filter((call) => call === "listProjects").length, labels: calls.filter((call) => call === "listLabels").length });
    const before = reads();
    listed = [{ ...projectA, name: "Renamed while closed" }];
    await slot.behavior.emitRealtime("projects:changed", {});
    // The refresh's reads arrive (awaited, not timed); the quiet period then shows the closed dialogs add none.
    await waitUntil(() => expect({ projects: reads().projects - before.projects, labels: reads().labels - before.labels }).toEqual(EXPECTED_DELTA), 5000);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    const after = reads();
    // Reads by the shell, top bar and list themselves; the closed dialogs add none (calibrated on the fixed code).
    expect({ projects: after.projects - before.projects, labels: after.labels - before.labels }).toEqual(EXPECTED_DELTA);
    fireEvent.click(slot.getAllByRole("button", { name: /New task/ })[0]!);
    fireEvent.click(await waitUntil(() => slot.getByRole("button", { name: /^Task\b/ })));
    // The dialog header names the project the draft will be created in.
    const dialog = await waitUntil(() => slot.getByRole("dialog"));
    expect(within(dialog).getAllByText(/Renamed while closed/).length).toBeGreaterThan(0);
    await waitUntil(() => expect(reads().labels).toBeGreaterThan(after.labels));
  });

  it("keeps Create more across dismiss and reopen of the same dialog, and still submits", async () => {
    const creates: Record<string, unknown>[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: ID_A }, { rpc: rpcWith({ createTask: (raw) => { const input = rpcInput(raw); creates.push(input); return { ok: true, task: created(input) }; } }) });
    const open = async () => { fireEvent.click((await slot.findAllByRole("button", { name: /New task/ }))[0]!); fireEvent.click(await slot.findByRole("button", { name: /^Task\b/ })); };
    await open();
    fireEvent.click(await slot.findByRole("checkbox", { name: "Create more" }));
    fireEvent.keyDown(slot.getByLabelText("Task title"), { key: "Escape" });
    await waitFor(() => expect(slot.queryByLabelText("Task title")).toBeNull());
    await open();
    expect((await slot.findByRole("checkbox", { name: "Create more" })).getAttribute("aria-checked") ?? (slot.getByRole("checkbox", { name: "Create more" }) as HTMLInputElement).checked).toSatisfy((value: unknown) => value === true || value === "true");
    fireEvent.change(slot.getByLabelText("Task title"), { target: { value: "Again" } });
    fireEvent.click(slot.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(slot.getByLabelText("Task title")).toBeTruthy();
  });

  it("purges a legacy persisted draft on shell entry without opening the dialog", async () => {
    window.localStorage.setItem(NEW_TASK_DRAFT_STORAGE_KEY, JSON.stringify({ title: "legacy" }));
    const slot = renderSlot(app.navPanels[0]!, { subPath: ID_A }, { rpc: rpcWith({}) });
    await slot.findAllByRole("button", { name: /New task/ });
    expect(window.localStorage.getItem(NEW_TASK_DRAFT_STORAGE_KEY)).toBeNull();
  });

  it("keeps the caller's project while the project list does not hold it yet", async () => {
    const creates: Record<string, unknown>[] = [];
    let listed = [projectA];
    const slot = renderSlot(app.navPanels[0]!, { subPath: ID_B }, { rpc: rpcWith({
      listProjects: () => ({ projects: listed }),
      createTask: (raw) => { const input = rpcInput(raw); creates.push(input); return { ok: true, task: created(input) }; },
    }) });
    fireEvent.click((await slot.findAllByRole("button", { name: /New task/ }))[0]!);
    fireEvent.click(await slot.findByRole("button", { name: /^Task\b/ }));
    // Typing before the list holds the route's project must not retarget the draft to the first project.
    fireEvent.change(await slot.findByLabelText("Task title"), { target: { value: "Before B arrives" } });
    listed = [projectA, projectB];
    await slot.behavior.emitRealtime("projects:changed", {});
    fireEvent.click(slot.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0]!.projectId).toBe(ID_B);
  });
});

describe("the New task form", () => {
  it("offers no timed start and reads no launch options", async () => {
    const calls: string[] = [];
    const slot = renderSlot(app.navPanels[0]!, { subPath: ID_A }, { rpc: rpcWith({}, calls) });
    fireEvent.click((await slot.findAllByRole("button", { name: /New task/ }))[0]!);
    fireEvent.click(await slot.findByRole("button", { name: /^Task\b/ }));
    await slot.findByRole("checkbox", { name: "Create more" });
    expect(slot.queryByRole("checkbox", { name: "Start later" })).toBeNull();
    expect(slot.queryByLabelText("Start time")).toBeNull();
    expect(calls).not.toContain("scheduleOptions");
  });
});
