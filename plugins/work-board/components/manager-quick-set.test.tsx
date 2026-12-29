// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerAttention } from "../attention/rpc";
import { tasksRpcContract } from "../shared/contract";

window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../app"));
afterEach(() => { cleanup(); window.localStorage.clear(); });

const thread = (overrides: Parameters<typeof makeThreadResponse>[0]) => ({
  ...makeThreadResponse(overrides),
  activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
  environmentBranchName: null, environmentHostId: null, environmentIsWorktree: null,
  environmentName: null, environmentPath: null, environmentProviderId: null,
  environmentWorkspaceDisplayKind: "other" as const, hasPendingInteraction: false,
  runtime: { displayStatus: "idle" as const }, pinSortKey: null, queuedWork: "none" as const,
});

// The fake host is in-memory: the manager row below is a fixture, never a real project's setting.
async function setup(options: { manager?: string; activeRotation?: boolean; failedRotation?: boolean; linked?: boolean; extraThreads?: ReturnType<typeof thread>[] } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerAttention(bb);
  const project = store.tasks.createProject({ name: "Alpha", prefix: "EXA", color: "blue", ...(options.linked === false ? {} : { linkedBbProjectId: "proj_example" }) });
  const db = bb.storage.database();
  if (options.manager) db.prepare("INSERT INTO attention_manager(tracker_id, manager, changed_at, previous) VALUES (?, ?, ?, NULL)").run(project.id, options.manager, new Date().toISOString());
  if (options.activeRotation) db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, state, started_at, expires_at) VALUES (?, ?, ?, 'active', ?, ?)").run("rot_example", project.id, options.manager, new Date().toISOString(), new Date(Date.now() + 3600000).toISOString());
  if (options.failedRotation) db.prepare("INSERT INTO manager_rotations(id, tracker_id, manager, successor, state, reason, started_at, expires_at, ended_at, ended_revision) VALUES (?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?)").run("rot_example", project.id, options.manager, "thr_example_2", "Example failure", new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), 0);
  const listed = [thread({ id: "thr_example_2", title: "Second coordinator" }), thread({ id: "thr_example", title: "Release coordinator" }), thread({ id: "thr_hidden", title: "Archived coordinator", archivedAt: 1 })];
  const all = [...listed, ...(options.extraThreads ?? [])];
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
  const slot = renderSlot(app.navPanels[0]!, { subPath: project.id }, {
    rpc,
    sdk: { threads: { list: async (input) => input?.threadIds ? all.filter((item) => input.threadIds!.includes(item.id)) : input?.projectId === "proj_example" ? listed : [] } },
  });
  const stored = async () => ({ manager: ((await harness.callRpc("getAttentionSettings", { projectId: project.id })) as { manager: string | null }).manager });
  const writes = () => slot.rpcCalls.filter((call) => call.method === "updateAttentionManager");
  return { slot, project, harness, stored, writes, dispose: async () => { cleanup(); await harness.dispose(); } };
}
const rowNames = (dialog: HTMLElement) => within(dialog).getAllByRole("button").map((button) => button.textContent).filter((text) => /coordinator|No manager/.test(text ?? ""));

it("sets the manager from the header without a confirmation when none is set", async () => {
  const t = await setup();
  try {
    const unset = await t.slot.findByRole("button", { name: "Set manager" });
    expect(unset.textContent).toBe("Set manager");
    fireEvent.click(unset);
    const dialog = await t.slot.findByRole("dialog", { name: "Choose the manager thread" });
    await within(dialog).findByRole("button", { name: /Release coordinator/ });
    expect(rowNames(dialog)).toHaveLength(2);
    expect(within(dialog).queryByRole("button", { name: /Archived/ })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "No manager" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Release coordinator/ }));
    await waitFor(async () => expect(await t.stored()).toEqual({ manager: "thr_example" }));
    expect(t.writes()).toEqual([{ method: "updateAttentionManager", input: { projectId: t.project.id, manager: "thr_example" } }]);
    expect(t.slot.queryByRole("dialog")).toBeNull();
    expect((await t.slot.findByRole("button", { name: "Manager: Release coordinator" })).textContent).toBe("ManagerRelease coordinator");
  } finally { await t.dispose(); }
});

it("pins the manager first, asks before replacing or removing it, and does nothing on the same pick", async () => {
  const t = await setup({ manager: "thr_example" });
  try {
    const open = async () => {
      fireEvent.click(await t.slot.findByRole("button", { name: "Manager: Release coordinator" }));
      const dialog = await t.slot.findByRole("dialog", { name: "Choose the manager thread" });
      await within(dialog).findByRole("button", { name: /Second coordinator/ });
      return dialog;
    };
    let dialog = await open();
    expect(rowNames(dialog)).toEqual(["No manager", "Release coordinatorManageridle", "Second coordinatoridle"]);
    // Picking the current manager again closes the chooser and writes nothing.
    fireEvent.click(within(dialog).getByRole("button", { name: /Release coordinator/ }));
    await waitFor(() => expect(t.slot.queryByRole("dialog")).toBeNull());
    expect(t.writes()).toHaveLength(0);
    dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: /Second coordinator/ }));
    const confirm = await t.slot.findByRole("dialog", { name: "Replace the manager thread?" });
    expect(confirm.textContent).toMatch(/Release coordinator.*Second coordinator/);
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(t.slot.queryByRole("dialog")).toBeNull());
    expect(t.writes()).toHaveLength(0);
    expect(await t.stored()).toEqual({ manager: "thr_example" });
    dialog = await open();
    fireEvent.click(within(dialog).getByRole("button", { name: /Second coordinator/ }));
    fireEvent.click(await t.slot.findByRole("button", { name: "Replace manager" }));
    await waitFor(async () => expect(await t.stored()).toEqual({ manager: "thr_example_2" }));
    expect(await t.slot.findByRole("button", { name: "Manager: Second coordinator" })).toBeTruthy();
    expect(t.writes()).toHaveLength(1);
    fireEvent.click(t.slot.getByRole("button", { name: "Manager: Second coordinator" }));
    fireEvent.click(await t.slot.findByRole("button", { name: "No manager" }));
    expect((await t.slot.findByRole("dialog", { name: "Remove the manager thread?" })).textContent).toMatch(/Second coordinator.*No manager/);
    fireEvent.click(t.slot.getByRole("button", { name: "Remove manager" }));
    await waitFor(async () => expect(await t.stored()).toEqual({ manager: null }));
    expect(await t.slot.findByRole("button", { name: "Set manager" })).toBeTruthy();
  } finally { await t.dispose(); }
});

it("fetches a manager outside the project's thread list by its id", async () => {
  const t = await setup({ manager: "thr_elsewhere", extraThreads: [thread({ id: "thr_elsewhere", title: "Other-project coordinator" })] });
  try {
    fireEvent.click(await t.slot.findByRole("button", { name: /^Manager:/ }));
    const dialog = await t.slot.findByRole("dialog", { name: "Choose the manager thread" });
    await waitFor(() => expect(rowNames(dialog)[1]).toBe("Other-project coordinatorManageridle"));
  } finally { await t.dispose(); }
});

it("is disabled with a hint when the project is not linked to a BB project", async () => {
  const t = await setup({ linked: false });
  try {
    const button = await t.slot.findByRole("button", { name: "Set manager" });
    expect(button).toHaveProperty("disabled", true);
    expect(button.closest("[title]")?.getAttribute("title")).toMatch(/link.*BB project/i);
  } finally { await t.dispose(); }
});


it("renders the circular Refresh04 icon at rest and spins the same icon during rotation", async () => {
  const resting = await setup({ manager: "thr_example" });
  let restPaths: string[] = [];
  try {
    const button = await resting.slot.findByRole("button", { name: "Rotate manager" });
    expect(button).toHaveProperty("disabled", false);
    const svg = button.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg?.classList.contains("size-3.5")).toBe(true);
    expect(button.querySelector(".animate-spin")).toBeNull();
    expect(button.querySelector("[data-icon='ArrowReloadHorizontal']")).toBeNull();
    restPaths = Array.from(svg!.querySelectorAll("path")).map((path) => path.getAttribute("d") ?? "");
    expect(restPaths).toHaveLength(3);
  } finally { await resting.dispose(); }

  const active = await setup({ manager: "thr_example", activeRotation: true });
  try {
    const button = await active.slot.findByRole("button", { name: "Rotate manager" });
    expect(button).toHaveProperty("disabled", true);
    const svg = button.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.classList.contains("animate-spin")).toBe(true);
    expect(Array.from(svg!.querySelectorAll("path")).map((path) => path.getAttribute("d") ?? "")).toEqual(restPaths);
  } finally { await active.dispose(); }
});

it("shows a persisted rotation as disabled and spinning on mount", async () => {
  const t = await setup({ manager: "thr_example", activeRotation: true });
  try {
    const button = await t.slot.findByRole("button", { name: "Rotate manager" });
    expect(button).toHaveProperty("disabled", true);
    expect(button.querySelector(".animate-spin")).toBeTruthy();
    // One hint only: no native title on or around the button, or it would show beside the tooltip.
    expect(button.closest("[title]")).toBeNull();
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => button.parentElement!.focus());
    expect((await t.slot.findByRole("tooltip")).textContent).toBe("Rotating the manager…");
    expect(button.className).toContain("disabled:opacity-100");
  } finally { await t.dispose(); }
});


it("shows the failure details, matches square/full hover sizing, and dismisses across reloads", async () => {
  const t = await setup({ manager: "thr_example", failedRotation: true });
  try {
    const rotate = await t.slot.findByRole("button", { name: "Rotate manager" });
    expect(rotate).toHaveProperty("disabled", false);
    const failed = await t.slot.findByRole("button", { name: "Rotation failed" });
    expect(failed.className).toContain("size-7");
    expect(failed.className).toContain("p-0");
    expect(failed.className).toContain("@[1280px]:w-auto");
    expect(failed.className).toContain("@[1280px]:px-2");
    expect(failed.className).not.toContain("px-0");

    fireEvent.click(failed);
    expect(await t.slot.findByText("Example failure")).toBeTruthy();
    expect(await t.slot.findByText("Second coordinator")).toBeTruthy();
    expect(await t.slot.findByText(/stays the manager/)).toBeTruthy();
    expect(await t.slot.findByText(/Still open:/)).toBeTruthy();

    fireEvent.click(await t.slot.findByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(t.slot.queryByRole("button", { name: "Rotation failed" })).toBeNull());
    expect(t.slot.rpcCalls.filter((call) => call.method === "dismissRotationFailure")).toEqual([{ method: "dismissRotationFailure", input: { projectId: t.project.id } }]);
    expect(await t.harness.callRpc("getAttentionSettings", { projectId: t.project.id })).toMatchObject({ rotation: null });
  } finally { await t.dispose(); }
});

it("keeps the failure popover open and shows an error if dismiss fails", async () => {
  const t = await setup({ manager: "thr_example", failedRotation: true });
  try {
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [
      method,
      method === "dismissRotationFailure" ? async () => { throw new Error("Server offline"); } : (input: unknown) => t.harness.callRpc(method, input),
    ]));
    cleanup();
    const retrySlot = renderSlot(app.navPanels[0]!, { subPath: t.project.id }, {
      rpc,
      sdk: { threads: { list: async () => [] } },
    });
    fireEvent.click(await retrySlot.findByRole("button", { name: "Rotation failed" }));
    fireEvent.click(await retrySlot.findByRole("button", { name: "Dismiss" }));
    expect((await retrySlot.findByRole("alert")).textContent).toContain("Server offline");
    expect(retrySlot.queryByRole("button", { name: "Rotation failed" })).toBeTruthy();
  } finally { await t.dispose(); }
});

it("requires confirmation before starting rotation", async () => {
  const t = await setup({ manager: "thr_example" });
  try {
    fireEvent.click(await t.slot.findByRole("button", { name: "Rotate manager" }));
    const dialog = await t.slot.findByRole("dialog", { name: "Rotate the manager?" });
    expect(dialog.textContent).toMatch(/same folder.*If anything fails.*stays/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(t.slot.rpcCalls.filter(call => call.method === "rotateManager")).toHaveLength(0);
  } finally { await t.dispose(); }
});
