// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { createPlanStore } from "../../plans/store";
import { tasksRpcContract } from "../../shared/contract";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

const AGENT = { kind: "agent" as const, threadId: "thr_example", name: "agent (thr_example)" };

async function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  store.tasks.updateProject(project.id, { planning: "optional" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Planned work", status: "todo" });
  const quiet = store.tasks.createTask({ projectId: project.id, title: "Quiet work", status: "todo" });
  createPlanStore(bb.storage.database(), store.tasks).save({ taskId: task.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\n- one\n", summary: "Plan", author: AGENT });
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
  const sdk = { threads: { get: async () => makeThreadResponse({ id: "thr_example", projectId: "proj_example" }) } };
  return { project, task, quiet, rpc, sdk, bb };
}

it.each(["board", "list"])("shows a critical plan awaiting the owner under Waiting on me on the %s, not as a question", async (surface) => {
  const { project, task, quiet, rpc, sdk, bb } = await setup();
  const db = bb.storage.database();
  // The reviewer approved a critical card's plan: it sits in the owner's review.
  db.prepare("UPDATE projects SET triage_enabled=1 WHERE id=?").run(project.id);
  db.prepare("INSERT INTO task_triage (task_id, route, critical, reason, by_thread_id, at) VALUES (?, 'planning', 1, 'Risky', 'thr_example', ?)").run(task.id, new Date().toISOString());
  db.prepare("UPDATE task_plans SET state='in_review', reviewer_kind='owner' WHERE task_id=?").run(task.id);
  const slot = renderSlot(app.navPanels[0]!, { subPath: surface === "board" ? project.id : `${project.id}?view=list` }, { rpc, sdk });
  const state = await slot.findByText("Waiting for you");
  expect(state.parentElement?.getAttribute("aria-label")).toBe("Waiting for you: 1 plan awaiting your approval");
  expect(slot.queryByRole("img", { name: /unanswered question/ })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Waiting on me" }));
  await waitFor(() => expect(slot.queryByText(quiet.title)).toBeNull());
  expect(slot.getByText(task.title)).toBeTruthy();
});
