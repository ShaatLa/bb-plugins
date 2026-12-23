// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createStore, registerTasksApi } from "../api";
import { registerAttention } from "../attention/rpc";
import { tasksRpcContract } from "../shared/contract";

window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
window.PointerEvent ??= window.MouseEvent as typeof PointerEvent;
Element.prototype.setPointerCapture ??= () => {};

const app = await loadPluginApp(() => import("../app"));
afterEach(cleanup);

/** The name button of one report type's row. */
const typeRow = async (settings: ReturnType<typeof renderSlot>, label: string) => (await settings.findByRole("button", { name: `Remove ${label}` }))
  .closest<HTMLElement>(".border-t")!.querySelector<HTMLButtonElement>("button[aria-expanded][aria-controls]")!;

it("creates, updates and removes report types with independent keyed saves", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const mode = await settings.findByRole("combobox", { name: "READY delivery mode" });
    await waitFor(() => expect(mode).toHaveProperty("disabled", false));
    fireEvent.click(mode); fireEvent.click(await settings.findByRole("option", { name: "Steer" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "reportDeliveryModes.ready", value: "steer" } }));
    const ready = await settings.findByRole("combobox", { name: "READY recipient" });
    await waitFor(() => expect(ready).toHaveProperty("disabled", false));
    expect(settings.queryByText("Recipients")).toBeNull();
    expect(ready.hasAttribute("aria-describedby")).toBe(false);
    fireEvent.click(ready); fireEvent.click(await settings.findByRole("option", { name: "Nobody" }));
    await waitFor(() => expect(mode).toHaveProperty("disabled", true));
    fireEvent.click(ready); fireEvent.click(await settings.findByRole("option", { name: "Manager" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "reportTypes.ready", value: "manager" } }));
    fireEvent.click(ready); fireEvent.click(await settings.findByRole("option", { name: "Up" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "reportTypes.ready", value: "up" } }));
    fireEvent.click(settings.getByRole("button", { name: "Add type" }));
    fireEvent.change(settings.getByRole("textbox", { name: "Report type" }), { target: { value: "info" } });
    fireEvent.change(settings.getByRole("textbox", { name: "When to send" }), { target: { value: "Send an update." } });
    fireEvent.click(settings.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "reportTypes.info", value: "lead" } }));
    const remove = await settings.findByRole("button", { name: "Remove INFO" });
    expect(remove.getAttribute("aria-label")).toBe("Remove INFO");
    expect(remove.textContent).toBe("");
    fireEvent.click(remove);
    expect((await settings.findByRole("dialog")).textContent).toContain("Remove INFO?");
    fireEvent.click(await settings.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "reportTypes.info", value: null } }));
    await waitFor(() => expect(settings.queryByRole("combobox", { name: "INFO recipient" })).toBeNull());
  } finally { await harness.dispose(); }
});

it("validates type creation and refreshes a failed route save", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue" });
    let fail = true;
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => {
      if (method === "config.set" && (input as {key?: string}).key === "reportTypes.ready" && fail) { fail = false; throw new Error("save unavailable"); }
      return harness.callRpc(method, input);
    }]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const ready = await settings.findByRole("combobox", { name: "READY recipient" });
    await waitFor(() => expect(ready).toHaveProperty("disabled", false));
    fireEvent.click(ready); fireEvent.click(await settings.findByRole("option", { name: "Manager" }));
    await settings.findByText(/Failed: save unavailable/);
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "reportTypes.ready" })).toEqual({ projectId: project.id, values: { "reportTypes.ready": "lead" } });
    fireEvent.click(settings.getByRole("button", { name: "Retry" }));
    await waitFor(async () => expect(await harness.callRpc("config.get", { projectId: project.id, key: "reportTypes.ready" })).toEqual({ projectId: project.id, values: { "reportTypes.ready": "manager" } }));
    await waitFor(() => expect(ready.textContent).toContain("Manager"));
    fireEvent.click(settings.getByRole("button", { name: "Add type" }));
    fireEvent.change(settings.getByRole("textbox", { name: "Report type" }), { target: { value: "ready" } });
    fireEvent.click(settings.getByRole("button", { name: "Create" }));
    await settings.findByText("This type already exists.");
    fireEvent.change(settings.getByRole("textbox", { name: "Report type" }), { target: { value: "1invalid" } });
    fireEvent.click(settings.getByRole("button", { name: "Create" }));
    await settings.findByText(/Use 1–40 letters/);
    fireEvent.change(settings.getByRole("textbox", { name: "Report type" }), { target: { value: "InCiDeNt" } });
    fireEvent.click(settings.getByRole("button", { name: "Create" }));
    await settings.findByText(/reserved for incidents/);
    expect(settings.rpcCalls).toContainEqual({ method: "listReportTypes", input: { projectId: project.id } });
    expect(settings.rpcCalls).toContainEqual({ method: "config.get", input: { projectId: project.id, key: "reportDeliveryModes.ready" } });
  } finally { await harness.dispose(); }
});

it("shows the work queue mode next to the automatic pause control and switches it through the RPC", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const queue = await settings.findByRole("switch", { name: "Work queue" });
    const pause = settings.getByRole("switch", { name: "Automatic pause" });
    await waitFor(() => expect(queue).toHaveProperty("disabled", false));
    expect(queue.getAttribute("aria-checked")).toBe("true");
    expect(pause.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(queue);
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "updateQueueMode", input: { projectId: project.id, mode: "off" } }));
    await waitFor(() => expect(queue.getAttribute("aria-checked")).toBe("false"));
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "queueMode" })).toEqual({ projectId: project.id, values: { queueMode: "off" } });
  } finally {
    await harness.dispose();
  }
});

it("turns the repeating queue reminders on and sets their interval through the one-key setting", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const repeat = await settings.findByRole("switch", { name: "Repeat queue reminders" });
    await waitFor(() => expect(repeat).toHaveProperty("disabled", false));
    expect(repeat.getAttribute("aria-checked")).toBe("false");
    expect(settings.queryByLabelText("Queue reminder interval")).toBeNull();
    fireEvent.click(repeat);
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "queueReminderRepeat", value: true } }));
    const interval = await settings.findByRole("combobox", { name: "Queue reminder interval" });
    expect(interval.textContent).toBe("2 h");
    fireEvent.click(interval); fireEvent.click(await settings.findByRole("option", { name: "1 h" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "queueReminderIntervalMinutes", value: 60 } }));
    await waitFor(() => expect(settings.getByRole("combobox", { name: "Queue reminder interval" }).textContent).toBe("1 h"));
  } finally {
    await harness.dispose();
  }
});

it("selects the mode of the reminders for a session working on a not-started card, Off by default, through the one-key setting", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const other = store.tasks.createProject({ name: "Beta", prefix: "BET", color: "red" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const mode = await settings.findByRole("combobox", { name: "Working on a not-started card" });
    await waitFor(() => expect(mode).toHaveProperty("disabled", false));
    expect(mode.textContent).toBe("Off");
    fireEvent.click(mode);
    expect((await settings.findAllByRole("option")).map((option) => option.textContent)).toEqual(["Off", "Measure only", "Remind"]);
    fireEvent.click(settings.getByRole("option", { name: "Measure only" }));
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "workingNotStartedMode", value: "measure" } }));
    await waitFor(() => expect(mode.textContent).toBe("Measure only"));
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "workingNotStartedMode" })).toEqual({ projectId: project.id, values: { workingNotStartedMode: "measure" } });
    expect(await harness.callRpc("config.get", { projectId: other.id, key: "workingNotStartedMode" })).toEqual({ projectId: other.id, values: { workingNotStartedMode: "off" } });
    expect(other.id).not.toBe(project.id);
  } finally {
    await harness.dispose();
  }
});

it("shows the plan scope notice switch on by default and writes the one-key setting both ways", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const notice = await settings.findByRole("switch", { name: "Tell the manager about plan scope changes" });
    await waitFor(() => expect(notice).toHaveProperty("disabled", false));
    expect(notice.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(notice);
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "notifyManagerOnPlanScopeChange", value: "off" } }));
    await waitFor(() => expect(notice.getAttribute("aria-checked")).toBe("false"));
    expect(store.tasks.getProject(project.id)?.notifyManagerOnPlanScopeChange).toBe("off");
    fireEvent.click(notice);
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "notifyManagerOnPlanScopeChange", value: "on" } }));
    await waitFor(() => expect(notice.getAttribute("aria-checked")).toBe("true"));
  } finally {
    await harness.dispose();
  }
});

it("shows the verdict steering switch off by default and writes the one-key setting both ways", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    const steer = await settings.findByRole("switch", { name: "Steer plan reviewer verdicts into the recipient's running turn" });
    await waitFor(() => expect(steer).toHaveProperty("disabled", false));
    expect(steer.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(steer);
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "steerReviewerVerdicts", value: "on" } }));
    await waitFor(() => expect(steer.getAttribute("aria-checked")).toBe("true"));
    expect(store.tasks.getProject(project.id)?.steerReviewerVerdicts).toBe("on");
    fireEvent.click(steer);
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "steerReviewerVerdicts", value: "off" } }));
    await waitFor(() => expect(steer.getAttribute("aria-checked")).toBe("false"));
  } finally {
    await harness.dispose();
  }
});

it("shows Queue dispatch mode as Remind the manager by default, saves only that field on change and keeps the stored value when the write fails", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue", linkedBbProjectId: "proj_example" });
    const other = store.tasks.createProject({ name: "Beta", prefix: "BET", color: "red" });
    let fail = true;
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => {
        if (method === "config.set" && (input as { key?: string }).key === "queueDispatchMode" && fail) { fail = false; throw new Error("save unavailable"); }
        return harness.callRpc(method, input);
      }])),
      sdk: { threads: { list: async () => [] } },
    });
    const control = await settings.findByRole("combobox", { name: "Queue dispatch mode" });
    await waitFor(() => expect(control).toHaveProperty("disabled", false));
    expect(control.textContent).toContain("Remind the manager");
    expect(settings.getByText("Choose whether ready queued cards remind the manager or start automatically.")).toBeTruthy();
    // A failed write is shown in the row and the select keeps the stored value.
    fireEvent.click(control);
    fireEvent.click(await settings.findByRole("option", { name: "Start automatically" }));
    await settings.findByText(/Failed: save unavailable/);
    expect(control.textContent).toContain("Remind the manager");
    fireEvent.click(control);
    fireEvent.click(await settings.findByRole("option", { name: "Start automatically" }));
    await waitFor(() => expect(settings.rpcCalls.filter((call) => call.method === "config.set")).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "queueDispatchMode", value: "auto" } }));
    await waitFor(() => expect(control.textContent).toContain("Start automatically"));
    expect(settings.queryByText(/Failed: save unavailable/)).toBeNull();
    // The write is that one key of that one project: nothing else was written.
    expect(settings.rpcCalls.filter((call) => ["config.set", "updateProject", "updateQueueMode"].includes(call.method) && (call.input as { key?: string }).key !== "queueDispatchMode")).toEqual([]);
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "queueDispatchMode" })).toEqual({ projectId: project.id, values: { queueDispatchMode: "auto" } });
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "queueAutoDispatch" })).toEqual({ projectId: project.id, values: { queueAutoDispatch: true } });
    expect(await harness.callRpc("config.get", { projectId: other.id, key: "queueDispatchMode" })).toEqual({ projectId: other.id, values: { queueDispatchMode: "remind" } });
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "queueMode" })).toEqual({ projectId: project.id, values: { queueMode: "on" } });
  } finally {
    await harness.dispose();
  }
});


it("disables creation until types load and displays creation errors inside the dialog", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue" });
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, async (input: unknown) => {
      const key = (input as {key?: string}).key;
      if (method === "listReportTypes") await gate;
      if (method === "config.set" && key === "reportTypes.extra") throw new Error("creation failed");
      if (method === "config.set" && key === "reportTypes.ready" && (input as {value?: unknown}).value === null) throw new Error("removal failed");
      return harness.callRpc(method, input);
    }]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const add = await settings.findByRole("button", { name: "Add type" });
    expect(add).toHaveProperty("disabled", true);
    release();
    await waitFor(() => expect(add).toHaveProperty("disabled", false));
    fireEvent.click(add);
    fireEvent.change(settings.getByRole("textbox", { name: "Report type" }), { target: { value: "extra" } });
    fireEvent.change(settings.getByRole("textbox", { name: "When to send" }), { target: { value: "Send an update." } });
    fireEvent.click(settings.getByRole("button", { name: "Create" }));
    const dialog = await settings.findByRole("dialog");
    await waitFor(() => expect(dialog.textContent).toContain("creation failed"));
    await waitFor(async () => expect(await harness.callRpc("config.get", { projectId: project.id, key: "reportWhen.extra" })).toEqual({projectId: project.id, values: {"reportWhen.extra": null}}));
    fireEvent.click(settings.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await settings.findByRole("button", { name: "Remove READY" }));
    fireEvent.click(settings.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(settings.getByRole("dialog").textContent).toContain("removal failed"));
  } finally { release(); await harness.dispose(); }
});

it("saves guidance independently, preserves invalid drafts and clears errors on revert", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    const project = store.tasks.createProject({name: "Alpha", prefix: "ALP", color: "blue"});
    const db = bb.storage.database();
    db.prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?,?,?)").run(project.id, "legacy", "none");
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, {rpc, sdk: {threads: {list: async () => []}}});
    const row = await typeRow(settings, "LEGACY");
    expect(row.textContent).toContain("No “When to send” text");
    expect(settings.queryByRole("textbox", {name: "LEGACY when to send"})).toBeNull();
    fireEvent.click(row);
    const sender = await settings.findByRole("textbox", {name: "LEGACY when to send"}) as HTMLInputElement;
    const action = await settings.findByRole("textbox", {name: "LEGACY what to do"}) as HTMLInputElement;
    expect(sender.placeholder).toBe("Missing guidance");
    fireEvent.change(sender, {target: {value: "Send when ready."}}); fireEvent.blur(sender);
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({method: "config.set", input: {projectId: project.id, key: "reportWhen.legacy", value: "Send when ready."}}));
    action.focus(); fireEvent.change(action, {target: {value: "Review the result."}}); fireEvent.keyDown(action, {key: "Enter"});
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({method: "config.set", input: {projectId: project.id, key: "reportAction.legacy", value: "Review the result."}}));
    const invalid = "x".repeat(501); fireEvent.change(sender, {target: {value: invalid}}); fireEvent.blur(sender);
    await settings.findByText("Enter guidance up to 500 characters.");
    expect(sender.value).toBe(invalid);
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(settings.rpcCalls).not.toContainEqual({method: "config.set", input: {projectId: project.id, key: "reportWhen.legacy", value: invalid}});
    fireEvent.change(sender, {target: {value: "Send when ready."}}); fireEvent.blur(sender);
    await waitFor(() => expect(settings.queryByText("Enter guidance up to 500 characters.")).toBeNull());
    fireEvent.change(action, {target: {value: "sk-proj-" + "a".repeat(30)}}); fireEvent.blur(action);
    await settings.findByText(/Cannot save report guidance/);
    fireEvent.change(action, {target: {value: "Review the result."}}); fireEvent.blur(action);
    await waitFor(() => expect(settings.queryByText(/Cannot save report guidance/)).toBeNull());
    expect(settings.queryByRole("button", {name: "Retry"})).toBeNull();
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.textContent).toContain("Send when ready.");
    expect(settings.queryByRole("textbox", {name: "LEGACY when to send"})).toBeNull();
  } finally { await harness.dispose(); }
});

it("resets canceled create drafts and reports failed rollback", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    store.tasks.createProject({name: "Alpha", prefix: "ALP", color: "blue"});
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => {
      const v = input as {key?: string; value?: unknown};
      if (method === "config.set" && (v.key === "reportTypes.extra" || (v.key === "reportWhen.extra" && v.value === null))) throw new Error("write refused");
      return harness.callRpc(method, input);
    }]));
    const settings = renderSlot(app.settingsSections[0]!, {}, {rpc, sdk: {threads: {list: async () => []}}});
    const add = await settings.findByRole("button", {name: "Add type"}); await waitFor(() => expect(add).toHaveProperty("disabled", false));
    fireEvent.click(add);
    fireEvent.change(settings.getByRole("textbox", {name: "When to send"}), {target: {value: "Old draft"}});
    fireEvent.change(settings.getByRole("textbox", {name: "What to do (optional)"}), {target: {value: "Old action"}});
    fireEvent.click(settings.getByRole("button", {name: "Cancel"})); fireEvent.click(add);
    expect((settings.getByRole("textbox", {name: "When to send"}) as HTMLInputElement).value).toBe("");
    expect((settings.getByRole("textbox", {name: "What to do (optional)"}) as HTMLInputElement).value).toBe("");
    fireEvent.change(settings.getByRole("textbox", {name: "Report type"}), {target: {value: "extra"}});
    fireEvent.change(settings.getByRole("textbox", {name: "When to send"}), {target: {value: "Send an update."}});
    fireEvent.click(settings.getByRole("button", {name: "Create"}));
    await settings.findByText("Creation failed and staged guidance could not be cleared.");
    expect(settings.queryByRole("button", {name: "Retry"})).toBeNull();
    expect(settings.rpcCalls).not.toContainEqual({method: "config.set", input: {projectId: store.tasks.listProjects()[0]!.id, key: "reportAction.extra", value: null}});
  } finally { await harness.dispose(); }
});

it("clears both staged fields if the action write fails after being applied", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    const project = store.tasks.createProject({name: "Alpha", prefix: "ALP", color: "blue"});
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, async (input: unknown) => {
      const v = input as {key?: string; value?: unknown};
      const result = await harness.callRpc(method, input);
      if (method === "config.set" && v.key === "reportAction.extra" && v.value !== null) throw new Error("response lost");
      return result;
    }]));
    const settings = renderSlot(app.settingsSections[0]!, {}, {rpc, sdk: {threads: {list: async () => []}}});
    const add = await settings.findByRole("button", {name: "Add type"}); await waitFor(() => expect(add).toHaveProperty("disabled", false));
    fireEvent.click(add);
    fireEvent.change(settings.getByRole("textbox", {name: "Report type"}), {target: {value: "extra"}});
    fireEvent.change(settings.getByRole("textbox", {name: "When to send"}), {target: {value: "Send an update."}});
    fireEvent.change(settings.getByRole("textbox", {name: "What to do (optional)"}), {target: {value: "Review it."}});
    fireEvent.click(settings.getByRole("button", {name: "Create"}));
    await settings.findByText("response lost");
    await waitFor(async () => {
      for (const key of ["reportWhen.extra", "reportAction.extra"]) expect(await harness.callRpc("config.get", {projectId: project.id, key})).toEqual({projectId: project.id, values: {[key]: null}});
    });
    expect(settings.queryByRole("button", {name: "Retry"})).toBeNull();
  } finally { await harness.dispose(); }
});

it("preserves multiline guidance when editing and creating types", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    const project = store.tasks.createProject({name: "Alpha", prefix: "ALP", color: "blue"});
    await harness.callRpc("config.set", {projectId: project.id, key: "reportAction.ready", value: "Check the tag.\nInstall it."});
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, {rpc, sdk: {threads: {list: async () => []}}});
    fireEvent.click(await typeRow(settings, "READY"));
    const action = await settings.findByRole("textbox", {name: "READY what to do"}) as HTMLTextAreaElement;
    await waitFor(() => expect(action.value).toBe("Check the tag.\nInstall it."));
    action.focus(); fireEvent.change(action, {target: {value: "Check the tag.\nInstall it. Then reply."}});
    fireEvent.keyDown(action, {key: "Enter", shiftKey: true});
    expect(document.activeElement).toBe(action);
    fireEvent.keyDown(action, {key: "Enter"});
    await waitFor(async () => expect(await harness.callRpc("config.get", {projectId: project.id, key: "reportAction.ready"})).toEqual({projectId: project.id, values: {"reportAction.ready": "Check the tag.\nInstall it. Then reply."}}));
    fireEvent.click(await settings.findByRole("button", {name: "Add type"}));
    fireEvent.change(settings.getByRole("textbox", {name: "Report type"}), {target: {value: "extra"}});
    fireEvent.change(settings.getByRole("textbox", {name: "When to send"}), {target: {value: "First line\nSecond line"}});
    fireEvent.change(settings.getByRole("textbox", {name: "What to do (optional)"}), {target: {value: "Review\nThen reply"}});
    fireEvent.click(settings.getByRole("button", {name: "Create"}));
    await waitFor(async () => expect(await harness.callRpc("config.get", {projectId: project.id, key: "reportWhen.extra"})).toEqual({projectId: project.id, values: {"reportWhen.extra": "First line\nSecond line"}}));
    expect(await harness.callRpc("config.get", {projectId: project.id, key: "reportAction.extra"})).toEqual({projectId: project.id, values: {"reportAction.extra": "Review\nThen reply"}});
  } finally { await harness.dispose(); }
});

it("shows why a report is hidden and saves each appearance choice from the picker", async () => {
  const {bb, harness} = createFakePluginHost({pluginId: "work-board"});
  try {
    const store = createStore(bb); registerTasksApi(bb, store); registerAttention(bb);
    const project = store.tasks.createProject({name: "Example", prefix: "EXA", color: "blue"});
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)]));
    const settings = renderSlot(app.settingsSections[0]!, {}, {rpc, sdk: {threads: {list: async () => []}}});
    const trigger = await settings.findByRole("button", {name: "Appearance for READY"});
    const row = trigger.closest<HTMLElement>(".border-t")!;
    await waitFor(() => expect(row.textContent).toContain("Hidden by default"));
    expect(trigger.querySelector("svg path")?.getAttribute("d")).toContain("M2 8");
    fireEvent.click(trigger);
    const icons = await settings.findByRole("group", {name: "READY icon"});
    const colors = settings.getByRole("group", {name: "READY color"});
    expect(within(icons).getByRole("button", {name: "Default"}).getAttribute("aria-pressed")).toBe("true");
    expect(within(colors).getAllByRole("button")).toHaveLength(10);
    expect(within(colors).getByRole("button", {name: "Blue"}).parentElement?.getAttribute("title")).toBe("Blue");
    fireEvent.click(within(icons).getByRole("button", {name: "Release"}));
    await waitFor(() => expect(row.textContent).not.toContain("Hidden by default"));
    await waitFor(() => expect(within(icons).getByRole("button", {name: "Release"}).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(within(colors).getByRole("button", {name: "Blue"}));
    await waitFor(() => expect(within(colors).getByRole("button", {name: "Blue"}).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(within(icons).getByRole("button", {name: "Do not show on cards"}));
    await waitFor(() => expect(row.textContent).toContain("Hidden on cards"));
    expect(settings.rpcCalls).toContainEqual({method: "config.set", input: {projectId: project.id, key: "reportIcon.ready", value: "hidden"}});
    expect(settings.rpcCalls).toContainEqual({method: "config.set", input: {projectId: project.id, key: "reportColor.ready", value: "steelblue"}});
  } finally { await harness.dispose(); }
});
