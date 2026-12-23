// @vitest-environment jsdom
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract } from "../../shared/contract";
import { setReportGuidance, setReportRoute } from "../../config/report-notifications";
import { taskTab } from "../../test-fixtures.js";

window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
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
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
  await Promise.all(harnesses.splice(0).map((h) => h.dispose()));
});

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Health", prefix: "HLT", color: "blue", linkedBbProjectId: "proj_health" });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-28T08:00:00.000Z"));
  const failedTask = store.tasks.createTask({ projectId: project.id, title: "Failed work", status: "in_progress" });
  const idleTask = store.tasks.createTask({ projectId: project.id, title: "Idle work", status: "in_progress" });
  const reviewTask = store.tasks.createTask({ projectId: project.id, title: "In review", status: "in_review" });
  store.tasks.upsertTaskThread({ taskId: failedTask.id, threadId: "thr_failed", presetName: "p", title: "Broken worker", liveStatus: "failed" });
  store.tasks.upsertTaskThread({ taskId: idleTask.id, threadId: "thr_idle", presetName: "p", title: "Quiet worker", liveStatus: "idle" });
  store.tasks.upsertTaskThread({ taskId: reviewTask.id, threadId: "thr_review", presetName: "p", title: "Reviewer", liveStatus: "idle" });
  vi.setSystemTime(new Date("2026-10-28T08:52:00.000Z"));
  const rpc = Object.fromEntries(
    Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]),
  );
  const sdk = { threads: { get: async () => makeThreadResponse({ id: "thr_health", projectId: "proj_health" }) } };
  return { project, failedTask, idleTask, reviewTask, rpc, sdk, bb };
}

it.each(["main", "side"])("marks only failed threads on the %s board", async (surface) => {
  const { project, failedTask, idleTask, reviewTask, rpc, sdk } = setup();
  const options = { rpc, sdk };
  const slot =
    surface === "side"
      ? renderSlot(taskTab(app), { threadId: "thr_health", environment: null }, options)
      : renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=board` }, options);
  const card = (key: string) => slot.container.querySelector(`[data-task-key="${key}"]`)!;
  const failed = await slot.findByText("Error");
  expect(card(failedTask.key).contains(failed)).toBe(true);
  expect(failed.parentElement?.getAttribute("aria-label")).toContain("Thread Broken worker failed");
  // A long-idle thread on an untouched card is not marked.
  expect(card(idleTask.key).querySelector("[data-card-state]")).toBeNull();
  expect(card(reviewTask.key).querySelector("[data-card-state]")).toBeNull();
});

it("renders backend activity on a board card", async () => {
  const { project, failedTask, rpc, sdk } = setup();
  const original = rpc.listTaskCardMeta!;
  rpc.listTaskCardMeta = async (input: unknown) => {
    const result = await original(input) as { metadata: Array<{ taskId: string }> };
    return { metadata: result.metadata.map((row) => row.taskId === failedTask.id ? { ...row, threadHealth: { failed: [] }, activity: { state: "working", workingCount: 1, attachedCount: 1, sessions: [{ threadId: "thr_failed", title: "Worker", role: "worker", state: "working" }], terminalWarning: false, hasFailure: false } } : row) };
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=board` }, { rpc, sdk });
  const badge = await slot.findByText("Working");
  expect(slot.container.querySelector(`[data-task-key="${failedTask.key}"]`)?.contains(badge)).toBe(true);
});

it("shows a paused card as Paused with its reasons in the tooltip, and no Paused: text", async () => {
  const { project, idleTask, rpc, sdk } = setup();
  const original = rpc.listTaskCardMeta!;
  rpc.listTaskCardMeta = async (input: unknown) => {
    const result = await original(input) as { metadata: Array<{ taskId: string }> };
    return { metadata: result.metadata.map((row) => row.taskId === idleTask.id ? { ...row,
      activity: { state: "paused", workingCount: 0, attachedCount: 0, sessions: [], terminalWarning: false, hasFailure: false },
      pauses: [{ signal: "manual", reason: "Waiting on EXA-2", until: null }] } : row) };
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=board` }, { rpc, sdk });
  const label = await slot.findByText("Paused · Waiting on EXA-2");
  const card = slot.container.querySelector(`[data-task-key="${idleTask.key}"]`)!;
  expect(card.contains(label)).toBe(true);
  expect(card.textContent).not.toContain("Paused:");
  expect(card.querySelector('[aria-label^="Paused"]')?.getAttribute("aria-label")).toContain("Waiting on EXA-2");
});

it.each(["board", "list"])("shows a report on the %s only when its type reaches the manager and the card is open", async (view) => {
  const { project, failedTask, idleTask, reviewTask, rpc, sdk, bb } = setup();
  const db = bb.storage.database();
  const done = createStore(bb).tasks.createTask({ projectId: project.id, title: "Closed work", status: "done" });
  setReportGuidance(db, project.id, "ready-install", "when", "Released, waits for the install");
  setReportGuidance(db, project.id, "working", "when", "Progress");
  setReportRoute(db, project.id, "ready-install", "manager");
  setReportRoute(db, project.id, "working", "none");
  const report = db.prepare("UPDATE tasks SET progress_kind=?, pending_report_id='pending' WHERE id=?");
  report.run("ready-install", idleTask.id);
  report.run("working", reviewTask.id);
  report.run("ready-install", done.id);
  // A failed session outranks the report.
  report.run("ready-install", failedTask.id);
  const meta = await rpc.listTaskCardMeta!({ taskIds: [failedTask.id, idleTask.id, reviewTask.id, done.id] }) as { metadata: Array<{ report?: { kind: string; icon: string; color: string } }> };
  expect(meta.metadata.map((row) => row.report?.kind)).toEqual(["ready-install", "ready-install", undefined, undefined]);
  // The default route of "blocker" is the lead alone.
  report.run("blocker", reviewTask.id);
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=${view}` }, { rpc, sdk });
  const card = (key: string) => slot.container.querySelector(`[data-task-key="${key}"]`)!;
  await waitFor(() => expect(card(idleTask.key).querySelector("[data-card-state]")?.textContent).toBe("Ready install"));
  expect(card(failedTask.key).querySelector("[data-card-state]")?.textContent).toBe("Error");
  expect(card(reviewTask.key).querySelector("[data-card-state]")).toBeNull();
  // A hidden report and a closed card have no report in their hover text.
  const hover = (key: string) => (view === "board" ? card(key) : card(key).querySelector('button[aria-label^="Open "]')!).getAttribute("title") ?? "";
  await waitFor(() => expect(hover(reviewTask.key)).not.toContain("Report: Blocker"));
  expect(hover(done.key)).not.toContain("Report:");
});

it.each(["board", "list"])("names the lead whose queue a card waits in, on the %s", async (view) => {
  const { project, idleTask, rpc, sdk } = setup();
  const original = rpc.listTaskCardMeta!;
  rpc.listTaskCardMeta = async (input: unknown) => {
    const result = await original(input) as { metadata: Array<{ taskId: string }> };
    return { metadata: result.metadata.map((row) => row.taskId === idleTask.id ? { ...row, queue: { kind: "executor", threadId: "thr_queue_lead", position: 7, lanePosition: 2 } } : row) };
  };
  const get = async () => makeThreadResponse({ id: "thr_queue_lead", title: "HLT-1 lead: reports" });
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=${view}` }, { rpc, sdk: { threads: { ...sdk.threads, get } } });
  const state = () => slot.container.querySelector(`[data-task-key="${idleTask.key}"] [data-card-state]`);
  await waitFor(() => expect(state()?.getAttribute("aria-label")).toContain("Queue of HLT-1 lead: reports"));
  expect(state()?.textContent).toBe("#7 in queue");
});

it.each(["board", "list"])("refreshes report appearance on the %s after its project changes, even without a session", async view => {
  const { project, rpc, sdk, bb } = setup();
  const store = createStore(bb), db = bb.storage.database();
  const task = store.tasks.createTask({projectId: project.id, title: "Unassigned report", status: "todo"});
  setReportRoute(db, project.id, "ready", "manager");
  db.prepare("UPDATE tasks SET progress_kind='ready', pending_report_id='report' WHERE id=?").run(task.id);
  const slot = renderSlot(app.navPanels[0]!, {subPath: `${project.id}?view=${view}`}, {rpc, sdk});
  const state = () => slot.container.querySelector<HTMLElement>(`[data-task-key="${task.key}"] [data-card-state="report"]`);
  await waitFor(() => expect(state()?.textContent).toBe("Ready"));
  await rpc["config.set"]!({projectId: project.id, key: "reportIcon.ready", value: "rocket"});
  await rpc["config.set"]!({projectId: project.id, key: "reportColor.ready", value: "steelblue"});
  await slot.emitRealtime("projects:changed", {projectId: project.id});
  await waitFor(() => expect(state()?.querySelector('[data-status-glyph="rocket"]')).not.toBeNull());
  expect(state()?.style.color).toBe("steelblue");
  await rpc["config.set"]!({projectId: project.id, key: "reportIcon.ready", value: "hidden"});
  await slot.emitRealtime("projects:changed", {projectId: project.id});
  await waitFor(() => expect(state()).toBeNull());
});
