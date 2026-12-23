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

async function setup(options: { withChild?: boolean } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  store.tasks.updateProject(project.id, { planning: "optional", strictPlanning: "on" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Planned work", status: "todo" });
  const quiet = store.tasks.createTask({ projectId: project.id, title: "Quiet work", status: "todo" });
  // A parent whose sub-task has the request: the card then has a question-count button for its sub-tasks.
  const parent = store.tasks.createTask({ projectId: project.id, title: "Parent work", status: "todo" });
  const child = store.tasks.createTask({ projectId: project.id, title: "Child work", status: "todo", parentTaskId: parent.id });
  const requesting = options.withChild === false ? [task] : [task, child];
  const plans = createPlanStore(bb.storage.database(), store.tasks);
  const owner = { kind: "person" as const, threadId: null, name: "Owner" };
  for (const target of requesting) {
    plans.save({ taskId: target.id, op: "replace", baseVersion: 0, body: "# Plan\n\n## Steps\n- one\n", summary: "Plan", author: AGENT });
    // Approved, with a Recap the owner has not read: the card waits on him.
    plans.setState(target.id, "approved", owner);
    plans.setRecap(target.id, "You get one table.", AGENT);
  }
  const rpc = Object.fromEntries(Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]));
  const sdk = { threads: { get: async () => makeThreadResponse({ id: "thr_example", projectId: "proj_example" }) } };
  return { project, task, quiet, parent, child, rpc, sdk, harness, bb };
}

it.each(["board", "list"])("shows the reason and a link to the Plan card for an unread Overview on the %s, and the card is in Waiting on me", async (surface) => {
  const { project, task, quiet, rpc, sdk } = await setup({ withChild: false });
  const slot = surface === "board"
    ? renderSlot(app.navPanels[0]!, { subPath: project.id }, { rpc, sdk })
    : renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=list` }, { rpc, sdk });
  const link = await slot.findByTestId("recap-request");
  expect(link.textContent).toBe("Read the Overview");
  expect(link.getAttribute("href")).toBe(`/plugins/work-board/work-board/task/${task.key}/plan`);
  // The Recap is not a question: no "1 unanswered question" badge next to it.
  expect(slot.queryByRole("img", { name: /unanswered question/ })).toBeNull();
  expect(slot.getAllByTestId("recap-request").length).toBeGreaterThan(0);
  expect(slot.container.querySelectorAll("button a")).toHaveLength(0);
  fireEvent.click(slot.getByRole("button", { name: "Waiting on me" }));
  await waitFor(() => expect(slot.queryByText(quiet.title)).toBeNull());
  expect(slot.getByText(task.title)).toBeTruthy();
});

it.each(["board", "list"])("shows a critical plan awaiting the owner under Waiting on me on the %s, not as a question", async (surface) => {
  const { project, task, quiet, rpc, sdk, bb } = await setup({ withChild: false });
  const db = bb.storage.database();
  // The reviewer approved a critical card's plan: it sits in the owner's review.
  db.prepare("UPDATE projects SET triage_enabled=1 WHERE id=?").run(project.id);
  db.prepare("INSERT INTO task_triage (task_id, route, critical, reason, by_thread_id, at) VALUES (?, 'planning', 1, 'Risky', 'thr_example', ?)").run(task.id, new Date().toISOString());
  db.prepare("UPDATE task_plans SET state='in_review', reviewer_kind='owner', approved_version=NULL, recap_body=NULL WHERE task_id=?").run(task.id);
  const slot = renderSlot(app.navPanels[0]!, { subPath: surface === "board" ? project.id : `${project.id}?view=list` }, { rpc, sdk });
  await slot.findByRole("img", { name: "1 plan awaiting your approval" });
  expect(slot.queryByRole("img", { name: /unanswered question/ })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Waiting on me" }));
  await waitFor(() => expect(slot.queryByText(quiet.title)).toBeNull());
  expect(slot.getByText(task.title)).toBeTruthy();
});

it("keeps the recap link out of every button: the sub-question toggle on the board card and the epic's task rows", async () => {
  const { project, parent, child, rpc, sdk } = await setup();
  // The board card of the parent has a button for the questions of its sub-tasks, and the child's link must be a sibling of it.
  const board = renderSlot(app.navPanels[0]!, { subPath: project.id }, { rpc, sdk });
  await board.findByTestId("recap-request");
  const toggle = await board.findByRole("button", { name: `Show sub-task questions for ${parent.key}` });
  expect(toggle.querySelector("a")).toBeNull();
  expect(board.container.querySelectorAll("button a")).toHaveLength(0);
  cleanup();
  // An epic lists its tasks as rows: each row is a button, and the link sits beside it.
  const epic = renderSlot(app.navPanels[0]!, { subPath: `task/${parent.key}` }, { rpc, sdk, experimental_panel: { openTab: () => true } });
  const link = await epic.findByTestId("recap-request");
  expect(link.getAttribute("href")).toBe(`/plugins/work-board/work-board/task/${child.key}/plan`);
  expect(link.closest("button")).toBeNull();
  expect(epic.container.querySelectorAll("button a")).toHaveLength(0);
  expect(epic.getByRole("button", { name: new RegExp(child.title) })).toBeTruthy();
});


it("shows the typed Current state label on the board card", async () => {
  const { project, task, rpc, sdk, bb } = await setup({ withChild: false });
  bb.storage.database().prepare("UPDATE tasks SET progress_note='Done',progress_kind='ready' WHERE id=?").run(task.id);
  const slot = renderSlot(app.navPanels[0]!, { subPath: project.id }, { rpc, sdk });
  await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${task.key}"]`)?.textContent).toContain("READY"));
});
