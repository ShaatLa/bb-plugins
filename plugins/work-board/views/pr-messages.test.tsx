// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerAttention } from "../attention/rpc";
import { prEventSettings, setPrEventSetting } from "../git-sync/events";
import { createGitSyncStore } from "../git-sync/store";
import { tasksRpcContract } from "../shared/contract";

window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
window.PointerEvent ??= window.MouseEvent as typeof PointerEvent;
Element.prototype.setPointerCapture ??= () => {};

const app = await loadPluginApp(() => import("../app"));
afterEach(() => { cleanup(); window.localStorage.clear(); });

it("switches the two PR message settings one key at a time, survives a reload and a rejection, and never applies a write to another project", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const beta = store.tasks.createProject({ name: "Beta", prefix: "BET", color: "red" });
    const db = bb.storage.database();
    setPrEventSetting(db, beta.id, "prEvents", "on");
    let gate: Promise<void> | null = null;
    let reject = false;
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    rpc["config.set"] = async (input) => {
      await gate;
      if (reject) throw new Error("Setting refused");
      return harness.callRpc("config.set", input);
    };
    const options = { rpc, sdk: { threads: { list: async () => [] } } };
    let settings = renderSlot(app.settingsSections[0]!, {}, options);
    const lifecycle = () => settings.getByRole("switch", { name: "PR lifecycle messages" });
    const copy = () => settings.getByRole("switch", { name: "Copy PR messages to the manager" });
    // Defaults: lifecycle messages on, the manager copy off; each switch is described by its hint.
    await waitFor(() => expect(lifecycle().hasAttribute("disabled")).toBe(false));
    expect(lifecycle().getAttribute("aria-checked")).toBe("true");
    expect(copy().getAttribute("aria-checked")).toBe("false");
    expect(document.getElementById(lifecycle().getAttribute("aria-describedby")!)?.textContent).toMatch(/pull request/);
    fireEvent.click(copy());
    await waitFor(() => expect(prEventSettings(db, alpha.id).manager).toBe("on"));
    await waitFor(() => expect(copy().getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(lifecycle());
    await waitFor(() => expect(prEventSettings(db, alpha.id).events).toBe("off"));
    await waitFor(() => expect(lifecycle().getAttribute("aria-checked")).toBe("false"));
    expect(settings.rpcCalls.filter((call) => call.method === "config.set").map((call) => call.input)).toEqual([
      { projectId: alpha.id, key: "prEventsManager", value: "on" },
      { projectId: alpha.id, key: "prEvents", value: "off" },
    ]);
    // Copies need the messages themselves: the copy switch waits for the lifecycle switch and says so.
    expect(copy()).toHaveProperty("disabled", true);
    expect(document.getElementById(copy().getAttribute("aria-describedby")!)?.textContent).toBe("Turn on PR lifecycle messages to copy them to the manager.");
    // A rejection keeps the stored value, says why and offers Retry.
    reject = true;
    fireEvent.click(lifecycle());
    expect((await settings.findByRole("alert")).textContent).toMatch(/^Failed: Setting refused/);
    expect(lifecycle().getAttribute("aria-checked")).toBe("false");
    expect(prEventSettings(db, alpha.id).events).toBe("off");
    reject = false;
    fireEvent.click(within(settings.getByRole("region", { name: "Git and pull requests" })).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(prEventSettings(db, alpha.id).events).toBe("on"));
    await waitFor(() => expect(copy()).toHaveProperty("disabled", false));
    // A reload reads the stored values back.
    cleanup();
    settings = renderSlot(app.settingsSections[0]!, {}, options);
    await waitFor(() => expect(lifecycle().hasAttribute("disabled")).toBe(false));
    expect(lifecycle().getAttribute("aria-checked")).toBe("true");
    expect(copy().getAttribute("aria-checked")).toBe("true");
    // A write still pending when the project changes lands on its own project and never shows on the next one.
    let open!: () => void;
    gate = new Promise((resolve) => { open = resolve; });
    fireEvent.click(lifecycle());
    fireEvent.click(settings.getByRole("combobox", { name: "Settings project" }));
    fireEvent.click(await settings.findByRole("option", { name: "Beta" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.get", input: { projectId: beta.id } }));
    await waitFor(() => expect(lifecycle().hasAttribute("disabled")).toBe(false));
    open();
    await waitFor(() => expect(prEventSettings(db, alpha.id).events).toBe("off"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lifecycle().getAttribute("aria-checked")).toBe("true");
    expect(prEventSettings(db, beta.id).events).toBe("on");
  } finally { cleanup(); await harness.dispose(); }
});

it("never lets a PR settings read that started before a write reverse the switch", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    let hold: Promise<void> | null = null;
    // The read takes its values first and answers late, like a request already in flight.
    rpc["config.get"] = async (input) => { const result = await harness.callRpc("config.get", input); const gate = hold; if (gate) await gate; return result; };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const lifecycle = () => settings.getByRole("switch", { name: "PR lifecycle messages" });
    await waitFor(() => expect(lifecycle().hasAttribute("disabled")).toBe(false));
    let release!: () => void;
    hold = new Promise((resolve) => { release = resolve; });
    await settings.behavior.emitRealtime("projects:changed", { projectId: project.id });
    await waitFor(() => expect(settings.rpcCalls.filter((call) => call.method === "config.get")).toHaveLength(2));
    hold = null;
    fireEvent.click(lifecycle());
    await waitFor(() => expect(prEventSettings(bb.storage.database(), project.id).events).toBe("off"));
    await waitFor(() => expect(lifecycle().getAttribute("aria-checked")).toBe("false"));
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lifecycle().getAttribute("aria-checked")).toBe("false");
  } finally { cleanup(); await harness.dispose(); }
});

it("drops a failed copy of PR messages on Retry once PR lifecycle messages were turned off, instead of writing it", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
    rpc["config.set"] = async (input) => {
      if ((input as { key: string }).key === "prEventsManager") throw new Error("Setting refused");
      return harness.callRpc("config.set", input);
    };
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const section = await settings.findByRole("region", { name: "Git and pull requests" });
    const lifecycle = () => within(section).getByRole("switch", { name: "PR lifecycle messages" });
    const copy = () => within(section).getByRole("switch", { name: "Copy PR messages to the manager" });
    await waitFor(() => expect(copy().hasAttribute("disabled")).toBe(false));
    fireEvent.click(copy());
    const status = () => within(section).getByTestId("pr-save-status");
    await waitFor(() => expect(status().textContent).toMatch(/^Failed: Setting refused/));
    fireEvent.click(lifecycle());
    await waitFor(() => expect(prEventSettings(bb.storage.database(), project.id).events).toBe("off"));
    await waitFor(() => expect(copy()).toHaveProperty("disabled", true));
    const managerWrites = () => settings.rpcCalls.filter((call) => call.method === "config.set" && (call.input as { key: string }).key === "prEventsManager");
    expect(managerWrites()).toHaveLength(1);
    fireEvent.click(within(status()).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(status().textContent).toBe("Saved"));
    expect(managerWrites()).toHaveLength(1);
    expect(prEventSettings(bb.storage.database(), project.id).manager).toBe("off");
  } finally { cleanup(); await harness.dispose(); }
});

// A project with the Git card and the PR block, over the real RPCs; `overrides` replaces single methods.
async function openCards(overrides: Record<string, (input: unknown, call: (input: unknown) => unknown) => unknown> = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  const store = createStore(bb);
  registerTasksApi(bb, store);
  registerAttention(bb);
  const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
  const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
  for (const [method, replacement] of Object.entries(overrides)) {
    const original = rpc[method]!;
    rpc[method] = (input) => replacement(input, original);
  }
  const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
  const card = await settings.findByRole("region", { name: "Git and pull requests" });
  const git = within(card);
  const interval = () => git.getByRole("spinbutton", { name: "Interval (minutes)" }) as HTMLInputElement;
  await waitFor(() => expect((interval().closest("fieldset") as HTMLFieldSetElement).disabled).toBe(false));
  const lifecycle = () => git.getByRole("switch", { name: "PR lifecycle messages" });
  const copy = () => git.getByRole("switch", { name: "Copy PR messages to the manager" });
  await waitFor(() => expect(lifecycle().hasAttribute("disabled")).toBe(false));
  const calls = (method: string) => settings.rpcCalls.filter((call) => call.method === method);
  return { bb, harness, store, project, settings, card, git, interval, lifecycle, copy, calls, db: bb.storage.database() };
}
// Leaving the interval for `next` as a click does: the pointer goes down on it, the field blurs, then it takes focus.
const clickFrom = (field: HTMLElement, next: HTMLElement) => {
  fireEvent.focus(field);
  fireEvent.pointerDown(next);
  fireEvent.blur(field, { relatedTarget: next });
  fireEvent.focus(next);
  fireEvent.click(next);
};

it("keeps the pull request switches in the Git card and only the pause and queue controls in the Manager card", async () => {
  const f = await openCards();
  try {
    const manager = within(await f.settings.findByRole("region", { name: "Manager" }));
    await waitFor(() => expect(manager.getByRole("combobox", { name: "Automatic pause" }).hasAttribute("disabled")).toBe(false));
    expect(manager.getByRole("combobox", { name: "Work queue" })).toBeTruthy();
    expect(manager.queryByRole("switch", { name: /PR/ })).toBeNull();
    expect(manager.queryByText("Pull request messages")).toBeNull();
    expect(f.git.getByRole("heading", { name: "Pull request messages" })).toBeTruthy();
    expect(f.copy()).toBeTruthy();
  } finally { cleanup(); await f.harness.dispose(); }
});

it("saves the edited Git field once when a PR switch is clicked next, then sends the PR write", async () => {
  const f = await openCards();
  try {
    fireEvent.change(f.interval(), { target: { value: "9" } });
    clickFrom(f.interval(), f.lifecycle());
    await waitFor(() => expect(createGitSyncStore(f.db).config(f.project.id).pollMinutes).toBe(9));
    await waitFor(() => expect(prEventSettings(f.db, f.project.id).events).toBe("off"));
    expect(f.calls("setGitSyncConfig")).toHaveLength(1);
    expect(f.calls("config.set").map((call) => call.input)).toEqual([{ projectId: f.project.id, key: "prEvents", value: "off" }]);
  } finally { cleanup(); await f.harness.dispose(); }
});

it("keeps the PR switches writable while a Git save is in flight and while the Git conflict shows", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const f = await openCards({ setGitSyncConfig: async (input, call) => { await held; return call(input); } });
  try {
    fireEvent.change(f.interval(), { target: { value: "9" } });
    fireEvent.blur(f.interval());
    await waitFor(() => expect((f.interval().closest("fieldset") as HTMLFieldSetElement).disabled).toBe(true));
    // The Git form is locked; the PR switches are not.
    expect(f.lifecycle().hasAttribute("disabled")).toBe(false);
    fireEvent.click(f.lifecycle());
    await waitFor(() => expect(prEventSettings(f.db, f.project.id).events).toBe("off"));
    release();
    await waitFor(() => expect(createGitSyncStore(f.db).config(f.project.id).pollMinutes).toBe(9));
    // Another editor changes the Git settings: the draft is refused and the conflict stays, yet the PR switches write.
    fireEvent.change(f.interval(), { target: { value: "7" } });
    await f.harness.callRpc("config.set", { projectId: f.project.id, key: "git.repositories", value: ["example/service"] });
    await f.settings.behavior.emitRealtime("projects:changed", { projectId: f.project.id });
    await waitFor(() => expect(f.calls("getGitSyncConfig").length).toBeGreaterThan(1));
    fireEvent.blur(f.interval());
    await f.git.findByTestId("git-conflict");
    await waitFor(() => expect(f.lifecycle().hasAttribute("disabled")).toBe(false));
    fireEvent.click(f.lifecycle());
    await waitFor(() => expect(prEventSettings(f.db, f.project.id).events).toBe("on"));
    expect(f.git.queryByTestId("git-conflict")).toBeTruthy();
  } finally { cleanup(); await f.harness.dispose(); }
});

it("shows a refused PR write in the PR block only, and Retry resends just that key", async () => {
  let refuse = true;
  const f = await openCards({ "config.set": (input, call) => { if (refuse) throw new Error("Setting refused"); return call(input); } });
  try {
    fireEvent.click(f.lifecycle());
    const status = await f.git.findByTestId("pr-save-status");
    expect(status.textContent).toMatch(/^Failed: Setting refused/);
    // The Git card header shows nothing of it, and the failure sits under the PR heading.
    expect(f.git.queryByTestId("save-status")).toBeNull();
    expect(prEventSettings(f.db, f.project.id).events).toBe("on");
    refuse = false;
    fireEvent.click(within(status).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(prEventSettings(f.db, f.project.id).events).toBe("off"));
    expect(f.calls("config.set").map((call) => (call.input as { key: string }).key)).toEqual(["prEvents", "prEvents"]);
    await waitFor(() => expect(f.git.getByTestId("pr-save-status").textContent).toBe("Saved"));
    expect(f.git.queryByTestId("save-status")).toBeNull();
  } finally { cleanup(); await f.harness.dispose(); }
});

it("keeps a Git save failure out of the PR block, and Git Reload leaves the PR switches and their read alone", async () => {
  let fail = true;
  const f = await openCards({ setGitSyncConfig: (input, call) => { if (fail) throw new Error("Storage is busy"); return call(input); } });
  try {
    fireEvent.click(f.lifecycle());
    await waitFor(() => expect(f.lifecycle().getAttribute("aria-checked")).toBe("false"));
    await f.git.findByTestId("pr-save-status");
    fireEvent.change(f.interval(), { target: { value: "9" } });
    fireEvent.blur(f.interval());
    await waitFor(() => expect(f.git.getByTestId("save-status").textContent).toMatch(/^Failed: Storage is busy/));
    expect(f.git.getByTestId("pr-save-status").textContent).toBe("Saved");
    // A conflict ends in Reload, which rereads the Git settings only.
    fail = false;
    await f.harness.callRpc("config.set", { projectId: f.project.id, key: "git.repositories", value: ["example/service"] });
    await f.settings.behavior.emitRealtime("projects:changed", { projectId: f.project.id });
    await waitFor(() => expect(f.calls("getGitSyncConfig").length).toBeGreaterThan(1));
    fireEvent.click(f.git.getByRole("button", { name: "Retry" }));
    const conflict = await f.git.findByTestId("git-conflict");
    const reads = f.calls("config.get").length;
    fireEvent.click(within(conflict).getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(f.git.queryByTestId("git-conflict")).toBeNull());
    expect(f.calls("config.get")).toHaveLength(reads);
    expect(f.lifecycle().getAttribute("aria-checked")).toBe("false");
  } finally { cleanup(); await f.harness.dispose(); }
});
