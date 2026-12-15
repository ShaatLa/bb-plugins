// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";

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
window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView ??= () => {};

const app = await loadPluginApp(() => import("../../app"));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const PROJECT_ID = "01HZZZZZZZZZZZZZZZZZZZZZP1";
const project = { id: PROJECT_ID, name: "Tasks Plugin", prefix: "TSK", nextTaskNumber: 5, color: "blue", folderId: null, linkedBbProjectId: null, createdAt: "2026-07-15T00:00:00.000Z" };

it("refreshes the unattached row advisory on a policy signal without polling", async () => {
  const task = makeTask({ id: "01HZT7", projectId: PROJECT_ID, number: 7, key: "TSK-7", title: "Exempt task", position: 1 });
  const otherProject = "01HZZZZZZZZZZZZZZZZZZZZZP2";
  const other = makeTask({ id: "01HZT8", projectId: otherProject, number: 8, key: "OTH-8", title: "Other task", position: 2 });
  const reads: string[][] = [];
  let debt = false;
  let releaseInitial!: () => void;
  const initialGate = new Promise<void>((resolve) => { releaseInitial = resolve; });
  let held = false;
  let holdNext = false;
  let releaseOlder!: () => void;
  const olderGate = new Promise<void>((resolve) => { releaseOlder = resolve; });
  let olderHeld = false;
  let olderDone = false;
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: {
    listProjects: () => ({ projects: [project, { ...project, id: otherProject, prefix: "OTH" }] }), listFolders: () => ({ folders: [] }),
    listPresets: () => ({ presets: [] }), sidebarSummary: () => ({ projects: [] }),
    listLabels: () => ({ labels: [] }), listTasks: () => ({ tasks: [task, other] }), listQuestions: () => ({ questions: [] }),
    listTaskCardMeta: async (input: unknown) => {
      const ids = rpcInput(input).taskIds as string[];
      reads.push(ids);
      const snapshot = debt;
      if (!held && ids.includes(task.id)) { held = true; await initialGate; }
      else if (holdNext && ids.includes(task.id)) { holdNext = false; olderHeld = true; await olderGate; olderDone = true; }
      return { metadata: ids.map((id) => ({ taskId: id, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [], idle: null }, advisories: snapshot && id === task.id ? [{ kind: "plan-debt", taskKey: task.key, since: "2026-01-01T00:00:00.000Z", checkedAt: "2026-01-01T00:00:00.000Z", validUntil: "2099-01-01T00:00:00.000Z", planVersion: null, planState: null }] : [] })) };
    },
  } });
  await slot.findByText("Exempt task");
  const count = () => slot.rpcCalls.filter(({ method }) => method === "listTaskCardMeta").length;
  await waitFor(() => expect(held).toBe(true));
  debt = true;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await new Promise((resolve) => setTimeout(resolve, 200));
  releaseInitial();
  await waitFor(() => expect(slot.container.querySelector('[aria-label^="Plan debt"]')).not.toBeNull());
  debt = false;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await waitFor(() => expect(slot.container.querySelector('[aria-label^="Plan debt"]')).toBeNull());
  debt = true;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await waitFor(() => expect(slot.container.querySelector('[aria-label^="Plan debt"]')).not.toBeNull());
  debt = false;
  holdNext = true;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await waitFor(() => expect(olderHeld).toBe(true));
  debt = true;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await new Promise((resolve) => setTimeout(resolve, 200));
  releaseOlder();
  await waitFor(() => expect(olderDone).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 100));
  await waitFor(() => expect(slot.container.querySelector('[aria-label^="Plan debt"]')).not.toBeNull());
  const before = count();
  await slot.behavior.emitRealtime("projects:changed", { projectId: "another" });
  expect(count()).toBe(before);
  debt = true;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await waitFor(() => expect(slot.container.querySelector('[aria-label^="Plan debt"]')).not.toBeNull());
  expect(reads.at(-1)).toEqual([task.id]);
  debt = false;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await waitFor(() => expect(slot.container.querySelector('[aria-label^="Plan debt"]')).toBeNull());
  await slot.behavior.emitRealtime("projects:changed", {});
  await waitFor(() => expect(reads.at(-1)?.slice().sort()).toEqual([task.id, other.id].sort()));
});

it("only refreshes displayed rows in a filtered mixed-project list and loads a row when it becomes visible", async () => {
  const task = makeTask({ id: "01HZT10", projectId: PROJECT_ID, number: 10, key: "TSK-10", title: "Visible", position: 1 });
  const hidden = makeTask({ id: "01HZT11", projectId: PROJECT_ID, number: 11, key: "TSK-11", title: "Hidden", position: 2 });
  const otherProject = "01HZZZZZZZZZZZZZZZZZZZZZP2";
  const other = makeTask({ id: "01HZT12", projectId: otherProject, number: 12, key: "OTH-12", title: "Other", position: 3 });
  const reads: string[][] = [];
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: {
    listProjects: () => ({ projects: [project, { ...project, id: otherProject, prefix: "OTH" }] }),
    listFolders: () => ({ folders: [] }), listPresets: () => ({ presets: [] }), sidebarSummary: () => ({ projects: [] }),
    listLabels: () => ({ labels: [] }), listTasks: () => ({ tasks: [task, hidden, other] }), listQuestions: () => ({ questions: [] }),
    questionCounts: () => ({ counts: [task, hidden, other].map((item) => ({ taskId: item.id, unanswered: item.id === hidden.id ? 0 : 1 })) }),
    listTaskCardMeta: (input: unknown) => {
      const ids = rpcInput(input).taskIds as string[];
      reads.push(ids);
      return { metadata: ids.map((id) => ({ taskId: id, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [], idle: null }, advisories: [] })) };
    },
  } });
  await slot.findByText("Hidden");
  await waitFor(() => expect(reads.some(ids => ids.includes(hidden.id))).toBe(true));
  fireEvent.click(slot.getByRole("button", { name: /Waiting on me/ }));
  await waitFor(() => expect(slot.queryByText("Hidden")).toBeNull());
  const before = reads.length;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await waitFor(() => expect(reads.length).toBeGreaterThan(before));
  expect(reads.at(-1)).toEqual([task.id]);
  const beforeVisible = reads.length;
  fireEvent.click(slot.getByRole("button", { name: /Waiting on me/ }));
  await slot.findByText("Hidden");
  await waitFor(() => expect(reads.length).toBeGreaterThan(beforeVisible));
  expect(reads.slice(beforeVisible)).toEqual([[hidden.id]]);
});

it("marks failed and stale-idle tasks in the list", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-28T08:52:00.000Z"));
  const failed = makeTask({ id: "01HZT1", projectId: PROJECT_ID, number: 1, key: "TSK-1", title: "Failed", position: 1 });
  const idle = makeTask({ id: "01HZT2", projectId: PROJECT_ID, number: 2, key: "TSK-2", title: "Idle", position: 2 });
  const quiet = makeTask({ id: "01HZT3", projectId: PROJECT_ID, number: 3, key: "TSK-3", title: "Quiet", position: 3 });
  const meta = (taskId: string, threadHealth: unknown) => ({ taskId, attachmentCount: 0, taskThreads: [], threadHealth });
  const slot = renderSlot(app.navPanels[0]!, { subPath: PROJECT_ID }, { rpc: {
    listProjects: () => ({ projects: [project] }),
    listFolders: () => ({ folders: [] }),
    listPresets: () => ({ presets: [] }),
    sidebarSummary: () => ({ projects: [] }),
    listLabels: () => ({ labels: [] }),
    listTasks: () => ({ tasks: [failed, idle, quiet] }),
    listQuestions: () => ({ questions: [] }),
    listTaskCardMeta: () => ({ metadata: [
      meta(failed.id, { failed: [{ threadId: "thr_f", title: "Broken worker", failedAt: "2026-10-28T08:40:00.000Z" }], idle: null }),
      meta(idle.id, { failed: [], idle: { threadId: "thr_i", since: "2026-10-28T08:00:00.000Z", thresholdMinutes: 45 } }),
      meta(quiet.id, { failed: [], idle: null }),
    ] }),
  } });
  const row = (key: string) => slot.container.querySelector(`[data-task-key="${key}"]`)!;
  await slot.findByRole("img", { name: /^Thread Broken worker failed/ });
  expect(row("TSK-1").querySelector('[data-thread-health="failed"]')).not.toBeNull();
  const idleMarker = await slot.findByRole("img", { name: "Thread idle 52 min, task not updated" });
  expect(row("TSK-2").contains(idleMarker)).toBe(true);
  expect(idleMarker.querySelector("svg")).not.toBeNull();
  expect(row("TSK-3").querySelector("[data-thread-health]")).toBeNull();
});

it("renders activity on a list row", async () => {
  const task = makeTask({ id: "01HZT4", projectId: PROJECT_ID, number: 4, key: "TSK-4", title: "Queued task", position: 1 });
  const slot = renderSlot(app.navPanels[0]!, { subPath: PROJECT_ID }, { rpc: {
    listProjects: () => ({ projects: [project] }), listFolders: () => ({ folders: [] }),
    listPresets: () => ({ presets: [] }), sidebarSummary: () => ({ projects: [] }),
    listLabels: () => ({ labels: [] }), listTasks: () => ({ tasks: [task] }), listQuestions: () => ({ questions: [] }),
    listTaskCardMeta: () => ({ metadata: [{ taskId: task.id, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [], idle: null }, activity: { state: "queued", workingCount: 0, attachedCount: 1, sessions: [{ threadId: "t", title: "Worker", role: "worker", state: "queued" }], terminalWarning: false, hasFailure: false } }] }),
  } });
  const badge = await slot.findByText("Queued");
  expect(slot.container.querySelector('[data-task-key="TSK-4"]')?.contains(badge)).toBe(true);
});

it("shows a pause on a list row: its reasons on the Paused state, and a Paused chip when another state wins", async () => {
  const paused = makeTask({ id: "01HZT5", projectId: PROJECT_ID, number: 5, key: "TSK-5", title: "Paused task", position: 1 });
  const working = makeTask({ id: "01HZT6", projectId: PROJECT_ID, number: 6, key: "TSK-6", title: "Working task", position: 2 });
  const pauses = [{ signal: "manual", reason: "Waiting on EXA-2", until: null }];
  const activity = (state: string, workingCount: number) => ({ state, workingCount, attachedCount: workingCount, sessions: workingCount ? [{ threadId: "t", title: "Worker", role: "worker", state: "working" }] : [], terminalWarning: false, hasFailure: false });
  const slot = renderSlot(app.navPanels[0]!, { subPath: PROJECT_ID }, { rpc: {
    listProjects: () => ({ projects: [project] }), listFolders: () => ({ folders: [] }),
    listPresets: () => ({ presets: [] }), sidebarSummary: () => ({ projects: [] }),
    listLabels: () => ({ labels: [] }), listTasks: () => ({ tasks: [paused, working] }), listQuestions: () => ({ questions: [] }),
    listTaskCardMeta: () => ({ metadata: [
      { taskId: paused.id, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [], idle: null }, activity: activity("paused", 0), pauses },
      { taskId: working.id, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [], idle: null }, activity: activity("working", 1), pauses },
    ] }),
  } });
  const row = (key: string) => slot.container.querySelector(`[data-task-key="${key}"]`)!;
  await slot.findAllByText("Paused");
  expect(row("TSK-5").querySelector('[aria-label^="Paused"]')?.getAttribute("aria-label")).toContain("Waiting on EXA-2");
  expect(row("TSK-6").textContent).toContain("Working");
  const chip = [...row("TSK-6").querySelectorAll("span")].find((span) => span.textContent === "Paused");
  expect(chip?.getAttribute("title")).toContain("EXA-2");
  expect(row("TSK-5").textContent).not.toContain("Paused:");
});

it("recovers a failed metadata read with a scoped project signal", async () => {
  const task = makeTask({ id: "01HZT20", projectId: PROJECT_ID, number: 20, key: "TSK-20", title: "Recovery", position: 1 });
  const otherProject = "01HZZZZZZZZZZZZZZZZZZZZZP2";
  const other = makeTask({ id: "01HZT21", projectId: otherProject, number: 21, key: "OTH-21", title: "Other recovery", position: 2 });
  const reads: string[][] = [];
  let rejectFirst!: () => void;
  let failed = false;
  const first = new Promise<void>((_, reject) => { rejectFirst = () => { failed = true; reject(new Error("offline")); }; });
  const slot = renderSlot(app.navPanels[0]!, { subPath: "all" }, { rpc: {
    listProjects: () => ({ projects: [project, { ...project, id: otherProject, prefix: "OTH" }] }), listFolders: () => ({ folders: [] }), listPresets: () => ({ presets: [] }), sidebarSummary: () => ({ projects: [] }), listLabels: () => ({ labels: [] }), listTasks: () => ({ tasks: [task, other] }), listQuestions: () => ({ questions: [] }),
    listTaskCardMeta: async (input: unknown) => {
      const ids = rpcInput(input).taskIds as string[];
      reads.push(ids);
      if (reads.length === 1) await first;
      return { metadata: ids.map(id => ({ taskId: id, attachmentCount: 0, taskThreads: [], threadHealth: { failed: [], idle: null }, advisories: id === task.id ? [{ kind: "plan-debt", taskKey: task.key, since: "2026-01-01T00:00:00.000Z", checkedAt: "2026-01-01T00:00:00.000Z", validUntil: "2099-01-01T00:00:00.000Z", planVersion: null, planState: null }] : [] })) };
    },
  } });
  await slot.findByText("Recovery");
  await waitFor(() => expect(reads.length).toBe(1));
  await act(async () => { rejectFirst(); await first.catch(() => undefined); });
  expect(failed).toBe(true);
  const before = reads.length;
  await slot.behavior.emitRealtime("projects:changed", { projectId: PROJECT_ID });
  await waitFor(() => expect(reads.length).toBeGreaterThan(before));
  expect(reads.slice(before)).toEqual([[task.id]]);
  await waitFor(() => expect(slot.container.querySelector('[aria-label^="Plan debt"]')).not.toBeNull());
});
