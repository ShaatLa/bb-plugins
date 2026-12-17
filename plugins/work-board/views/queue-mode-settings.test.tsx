// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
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

it("autosaves each report notification switch for the selected project", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue" });
    const settings = renderSlot(app.settingsSections[0]!, {}, {
      rpc: Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => harness.callRpc(method, input)])),
      sdk: { threads: { list: async () => [] } },
    });
    for (const [label, key] of [["READY reports", "notifyReadyReports"], ["QUESTION reports", "notifyQuestionReports"], ["BLOCKER reports", "notifyBlockerReports"]] as const) {
      const control = await settings.findByRole("switch", { name: label });
      await waitFor(() => expect(control).toHaveProperty("disabled", false));
      expect(settings.rpcCalls).toContainEqual({ method: "config.get", input: { projectId: project.id, key } });
      expect(control.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(control);
      await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key, value: "off" } }));
      await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("false"));
      await waitFor(() => expect(settings.rpcCalls.filter(call => call.method === "config.get" && (call.input as { key?: string }).key === key).length).toBeGreaterThanOrEqual(2));
    }
  } finally { await harness.dispose(); }
});

it("keeps other report settings intact and retries a failed notification save", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  try {
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttention(bb);
    const project = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue" });
    let fail = true;
    const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map(method => [method, (input: unknown) => {
      const request = input as { key?: string };
      if (method === "config.set" && request.key === "notifyReadyReports" && fail) { fail = false; throw new Error("save unavailable"); }
      return harness.callRpc(method, input);
    }]));
    const settings = renderSlot(app.settingsSections[0]!, {}, { rpc, sdk: { threads: { list: async () => [] } } });
    const ready = await settings.findByRole("switch", { name: "READY reports" });
    await waitFor(() => expect(ready).toHaveProperty("disabled", false));
    fireEvent.click(ready);
    await settings.findByText(/Failed: save unavailable/);
    expect(ready.getAttribute("aria-checked")).toBe("true");
    expect(settings.getByRole("switch", { name: "QUESTION reports" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(settings.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(ready.getAttribute("aria-checked")).toBe("false"));
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "notifyQuestionReports" })).toEqual({ projectId: project.id, values: { notifyQuestionReports: "on" } });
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
    const interval = await settings.findByLabelText("Queue reminder interval") as HTMLSelectElement;
    expect(interval.value).toBe("120");
    fireEvent.change(interval, { target: { value: "60" } });
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "queueReminderIntervalMinutes", value: 60 } }));
    await waitFor(() => expect((settings.getByLabelText("Queue reminder interval") as HTMLSelectElement).value).toBe("60"));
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
    const mode = await settings.findByLabelText("Working on a not-started card") as HTMLSelectElement;
    await waitFor(() => expect(mode.disabled).toBe(false));
    expect(mode.value).toBe("off");
    expect([...mode.options].map((option) => option.textContent)).toEqual(["Off", "Measure only", "Remind"]);
    fireEvent.change(mode, { target: { value: "measure" } });
    await waitFor(() => expect(settings.rpcCalls).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "workingNotStartedMode", value: "measure" } }));
    await waitFor(() => expect((settings.getByLabelText("Working on a not-started card") as HTMLSelectElement).value).toBe("measure"));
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
    const steer = await settings.findByRole("switch", { name: "Steer reviewer verdicts into the lead's running turn" });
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

it("shows Automatically start queued cards off by default, saves only that field on change and keeps the stored value when the write fails", async () => {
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
        if (method === "config.set" && (input as { key?: string }).key === "queueAutoDispatch" && fail) { fail = false; throw new Error("save unavailable"); }
        return harness.callRpc(method, input);
      }])),
      sdk: { threads: { list: async () => [] } },
    });
    const control = await settings.findByRole("switch", { name: "Automatically start queued cards" });
    await waitFor(() => expect(control).toHaveProperty("disabled", false));
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(settings.getByText("When a slot is free, send the next card to its lead.")).toBeTruthy();
    // A failed write is shown in the row and the switch keeps the stored value.
    fireEvent.click(control);
    await settings.findByText(/Failed: save unavailable/);
    expect(control.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(control);
    await waitFor(() => expect(settings.rpcCalls.filter((call) => call.method === "config.set")).toContainEqual({ method: "config.set", input: { projectId: project.id, key: "queueAutoDispatch", value: true } }));
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));
    expect(settings.queryByText(/Failed: save unavailable/)).toBeNull();
    // The write is that one key of that one project: nothing else was written.
    expect(settings.rpcCalls.filter((call) => ["config.set", "updateProject", "updateQueueMode"].includes(call.method) && (call.input as { key?: string }).key !== "queueAutoDispatch")).toEqual([]);
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "queueAutoDispatch" })).toEqual({ projectId: project.id, values: { queueAutoDispatch: true } });
    expect(await harness.callRpc("config.get", { projectId: other.id, key: "queueAutoDispatch" })).toEqual({ projectId: other.id, values: { queueAutoDispatch: false } });
    expect(await harness.callRpc("config.get", { projectId: project.id, key: "queueMode" })).toEqual({ projectId: project.id, values: { queueMode: "on" } });
  } finally {
    await harness.dispose();
  }
});
