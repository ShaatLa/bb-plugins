import { readyPlace } from "../../shared/queue-place";
// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { registerTasksCli } from "../../cli";
import { tasksRpcContract } from "../../shared/contract";
import { createStructuredStore } from "../../structured/store";
import { rpcInput, taskTab } from "../../test-fixtures.js";
import { listPreferenceScope, loadListPreference, storeListPreference } from "../list/list-preference.js";

// The filter bar renders with every render of the board, and a card's priority icon with every render of that card.
const renders = vi.hoisted(() => ({ board: 0, cards: [] as string[] }));
vi.mock("../list/filter-bar.js", async (load) => {
  const actual = await load<typeof import("../list/filter-bar.js")>();
  return { ...actual, ListFilterBar: (props: Parameters<typeof actual.ListFilterBar>[0]) => { renders.board++; return <actual.ListFilterBar {...props} />; } };
});
vi.mock("../board/icons.js", async (load) => {
  const actual = await load<typeof import("../board/icons.js")>();
  return { ...actual, PriorityIcon: (props: Parameters<typeof actual.PriorityIcon>[0]) => { renders.cards.push(props.priority); return <actual.PriorityIcon {...props} />; } };
});

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];
afterEach(async () => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

async function mount(options: { day?: boolean; view?: "board" | "list" } = {}) {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board", sdk: { threads: { get: async ({ threadId }) => makeThreadResponse({ id: threadId, projectId: "proj_example" }) } } });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue", linkedBbProjectId: "proj_example" });
  const other = store.tasks.createProject({ name: "Other", prefix: "OTH", color: "red", linkedBbProjectId: "proj_other" });
  // One priority per card, so a render names its card.
  const first = store.tasks.createTask({ projectId: project.id, title: "First card", description: "A body that list rows leave out.", status: "todo", priority: "low" });
  const second = store.tasks.createTask({ projectId: project.id, title: "Second card", status: "todo", priority: "high" });
  const parent = store.tasks.createTask({ projectId: project.id, title: "Parent card", status: "todo", priority: "medium" });
  const child = store.tasks.createTask({ projectId: project.id, title: "Child card", status: "todo", parentTaskId: parent.id });
  const foreign = store.tasks.createTask({ projectId: other.id, title: "Foreign card", status: "todo" });
  const attachments = { count: 0 };
  const linked = { keys: [first.key] };
  const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(
    Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]),
  );
  Object.assign(rpc, {
    threadTasks: () => ({ tasks: linked.keys.map((key) => ({ key })) }),
    getActiveCardLimit: () => ({ auto: { enabled: false, min: null, max: null, change: null }, count: 0, limit: null, pending: 0, overLimit: false, verified: true, revision: 1, enablement: { allowed: true }, holders: [], gateAttempts: [] }),
    listStatusTransitions: () => ({ taskIds: [first.id, second.id, parent.id] }),
    listTaskCardMeta: async (input: unknown) => {
      const result = await harness.callRpc("listTaskCardMeta", input) as { metadata: { taskId: string; attachmentCount: number }[] };
      return { metadata: result.metadata.map((row) => row.taskId === first.id ? { ...row, attachmentCount: attachments.count } : row) };
    },
  });
  if (options.day) {
    const scope = listPreferenceScope(project.id, false);
    const preference = loadListPreference(scope);
    storeListPreference(scope, { ...preference, filters: { ...preference.filters, transitionDay: "today" } });
  }
  const sdk = { threads: { get: async () => makeThreadResponse({ id: "thr_example", projectId: "proj_example" }), list: async () => [] } };
  const slot = options.view
    ? renderSlot(app.navPanels[0]!, { subPath: `${project.id}?view=${options.view}` }, { rpc, sdk })
    : renderSlot(taskTab(app), { threadId: "thr_example", environment: null }, { rpc, sdk });
  await slot.findByText("Parent card");
  await settle();
  const card = (key: string) => slot.container.querySelector<HTMLElement>(`[data-task-key="${key}"]`)!;
  const reset = () => { renders.board = 0; renders.cards.length = 0; };
  const changed = async (...tasks: { id: string; projectId: string }[]) => {
    for (const task of tasks) await slot.emitRealtime("tasks:changed", { taskId: task.id, projectId: task.projectId });
  };
  /** Makes a server write and delivers to the board exactly what the write published. */
  const published = async (write: () => unknown) => {
    const from = harness.realtimeSignals.length;
    await write();
    const signals = harness.realtimeSignals.slice(from);
    for (const signal of signals) await slot.emitRealtime(signal.channel, signal.payload);
    await settle();
    return signals.filter((signal) => signal.channel === "tasks:changed").map((signal) => (signal.payload as { taskId: string }).taskId);
  };
  reset();
  return { slot, store, bb, harness, project, other, first, second, parent, child, foreign, attachments, linked, card, reset, changed, published };
}

it.each([false, true])("does not render the board or read it on a task event of another project (status day: %s)", async (day) => {
  const { slot, foreign, changed } = await mount({ day });
  const before = slot.rpcCalls.length;
  await changed(foreign);
  await settle();
  expect(renders).toEqual({ board: 0, cards: [] });
  // The thread's highlight, its queue panel and the header's queue menu span projects.
  expect(slot.rpcCalls.slice(before).map((call) => call.method).sort()).toEqual(["projectQueueList", "queueList", "threadTasks"]);
});

it("renders only the card that changed, and shows its new metadata, question and sub-task", async () => {
  const { slot, store, bb, first, second, parent, child, attachments, reset, changed } = await mount();
  fireEvent.click(slot.getByRole("button", { name: `Sub-tasks of ${parent.key}` }));
  await settle();

  reset();
  store.tasks.updateTask(first.id, { title: "First card renamed" });
  await changed(first);
  await slot.findByText("First card renamed");
  await settle();
  expect(new Set(renders.cards)).toEqual(new Set(["low"]));

  reset();
  attachments.count = 2;
  await changed(first);
  await slot.findByLabelText("2 attachments");
  await settle();
  expect(new Set(renders.cards)).toEqual(new Set(["low"]));

  reset();
  await createStructuredStore(bb, store).handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: second.id, prompt: "Which one?", mode: "single", options: ["A", "B"] });
  await changed(second);
  await slot.findByText("Waiting for you");
  await settle();
  expect(new Set(renders.cards)).toEqual(new Set(["high"]));

  reset();
  store.tasks.updateTask(child.id, { title: "Child card renamed" });
  await changed(child, parent);
  await slot.findByText("Child card renamed");
  await settle();
  expect(new Set(renders.cards)).toEqual(new Set(["medium"]));
});

it("clicks and drags a card that did not render again with the current board", async () => {
  const { slot, store, project, first, card, reset, changed } = await mount();
  const added = store.tasks.createTask({ projectId: project.id, title: "Added later", status: "backlog", priority: "urgent" });
  await changed(added);
  await slot.findByText("Added later");
  await settle();
  expect(renders.cards).not.toContain("low");
  reset();

  // jsdom has no layout: the point (0, 0) is the top of the first column, the backlog.
  fireEvent.pointerDown(card(first.key), { button: 0, clientX: 100, clientY: 100 });
  fireEvent.pointerMove(window, { clientX: 0, clientY: 0 });
  fireEvent.pointerUp(window, { clientX: 0, clientY: 0 });
  await waitFor(() => expect(slot.rpcCalls.find((call) => call.method === "boardMove")).toBeDefined());
  expect(rpcInput(slot.rpcCalls.find((call) => call.method === "boardMove")!.input)).toMatchObject({ taskId: first.id, status: "backlog", beforeTaskId: null, afterTaskId: added.id });

  await settle();
  fireEvent.click(card(first.key));
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "getTaskByKey", input: { taskKey: first.key } }));
});

it("renders only the enqueued card, with its place in the queue", async () => {
  const { slot, harness, first, second, parent, reset, published } = await mount();
  const enqueue = async (task: typeof first) => {
    reset();
    const ids = await published(() => harness.callRpc("queueAdd", { taskId: task.id, threadId: "thr_lead", actor: "owner" }));
    return { published: ids, rendered: new Set(renders.cards) };
  };
  expect((await enqueue(first)).rendered).toEqual(new Set(["low"]));
  // The server publishes every queued card, so the current one is read again and shows the same.
  const appended = await enqueue(second);
  expect(appended.published).toContain(first.id);
  expect(appended.rendered).toEqual(new Set(["high"]));
  slot.getByText(`waiting behind ${first.key}`);
  // No card shows the length of the queue, so the one ahead stays as it is.
  expect((await enqueue(parent)).rendered).toEqual(new Set(["medium"]));
  expect(slot.getAllByText(`waiting behind ${first.key}`)).toHaveLength(2);
});

it("renders only the renamed card, not the predecessors published with it", async () => {
  const { slot, harness, store, first, second, child, reset, published } = await mount();
  // One predecessor is a card, the other a sub-task, whose row its parent's card holds.
  for (const blockingTaskId of [first.id, child.id]) await published(() => harness.callRpc("addTaskDependency", { taskId: second.id, blockingTaskId }));
  reset();
  const ids = await published(() => harness.callRpc("updateTask", { taskId: second.id, title: "Second card renamed" }));
  expect(ids).toEqual(expect.arrayContaining([first.id, child.id, second.id]));
  slot.getByText("Second card renamed");
  expect(store.tasks.getTask(first.id)!.title).toBe("First card");
  expect(new Set(renders.cards)).toEqual(new Set(["high"]));
});

it("keeps the board still when another project's highlight goes, and follows its own and a switched project's", async () => {
  const { slot, store, project, other, second, foreign, linked, card, reset, changed } = await mount();
  linked.keys = [...linked.keys, foreign.key];
  await changed(foreign);
  await settle();
  reset();
  linked.keys = linked.keys.filter((key) => key !== foreign.key);
  await changed(foreign);
  await settle();
  expect(renders).toEqual({ board: 0, cards: [] });

  linked.keys = [...linked.keys, second.key];
  await changed(second);
  await waitFor(() => expect(card(second.key).dataset.state).toContain("highlighted"));
  expect(new Set(renders.cards)).toEqual(new Set(["high"]));

  // A key linked while the other project's board was not shown is highlighted as soon as it is.
  linked.keys = [...linked.keys, foreign.key];
  await changed(foreign);
  await settle();
  store.tasks.updateProject(project.id, { linkedBbProjectId: null });
  store.tasks.updateProject(other.id, { linkedBbProjectId: "proj_example" });
  await slot.emitRealtime("projects:changed", { projectId: other.id });
  await slot.findByText("Foreign card");
  await waitFor(() => expect(card(foreign.key).dataset.state).toContain("highlighted"));
});


it.each(["board", "list"] as const)("matches the window when a queued lead is already working on the %s", async (view) => {
  const { slot, store, harness, project, first, second, parent, published } = await mount({ view });
  await published(() => harness.callRpc("queueAdd", { taskId: first.id, threadId: "thr_lead", actor: "owner" }));
  await published(() => harness.callRpc("queueAdd", { taskId: second.id, threadId: "thr_other", actor: "owner" }));
  await published(() => harness.callRpc("queueAdd", { taskId: parent.id, start: true, actor: "owner" }));
  store.tasks.updateTask(first.id, { status: "in_progress" });
  await slot.emitRealtime("tasks:changed", { taskId: first.id, projectId: project.id });
  const entries = tasksRpcContract.projectQueueList.output.parse(await harness.callRpc("projectQueueList", { projectId: project.id })).entries;
  expect(entries.find((entry: { taskId: string }) => entry.taskId === first.id)?.waiting?.reason).toBe("auto_skipped");
  const metadata = tasksRpcContract.listTaskCardMeta.output.parse(await harness.callRpc("listTaskCardMeta", { taskIds: [first.id] })).metadata[0]!;
  expect(metadata.queue?.waiting).toBeUndefined();
  await waitFor(() => {
    const card = slot.container.querySelector(`[data-task-key="${first.key}"]`)!;
    const target = view === "board" ? card : card.querySelector('button[aria-label^="Open "]')!;
    expect(card.querySelector("[data-card-state]")).toBeNull();
    expect(target.getAttribute("title")).toContain("Current card of its queue");
    expect(target.getAttribute("title")).not.toContain("not started automatically");
  });
  for (const task of [second, parent]) {
    const expected = readyPlace(entries, task.id)!;
    expect(expected.waiting).toBe(false);
    await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${task.key}"] [data-card-state]`)?.textContent).toBe(`#${expected.place} in queue`));
  }
});

it.each(["board", "list"] as const)("shows the newer of a report and a pause on the %s", async (view) => {
  const { slot, bb, store, harness, first, published } = await mount({ view });
  registerTasksCli(bb, store, { name: "Work Board", version: "test" });
  bb.storage.database().prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?,'blocked','manager')").run(first.projectId);
  const state = () => slot.container.querySelector(`[data-task-key="${first.key}"] [data-card-state]`)?.textContent;
  // The two times must differ by at least a millisecond.
  const later = () => new Promise((resolve) => setTimeout(resolve, 5));
  // The command exits with 1, as no manager is there to receive it; the report stays on the card.
  const report = () => published(() => harness.runCli(["report", first.key, "--kind", "blocked", "--body", "Waits for a release"], { threadId: "thr_example" }));
  await report();
  await waitFor(() => expect(state()).toBe("Blocked"));
  await later();
  await published(() => harness.callRpc("pauseTask", { taskId: first.id, reason: "Waits for a release", durationMs: 4 * 24 * 3600000, actor: "thr_example" }));
  await waitFor(() => expect(state()).toMatch(/^Paused · \d+ h left$/));
  await later();
  await report();
  await waitFor(() => expect(state()).toBe("Blocked"));
});

it.each(["board", "list"] as const)("refreshes numbers behind a dependency that becomes Done on the %s", async (view) => {
  const { slot, store, harness, project, first, second, parent, published } = await mount({ view });
  const predecessor = store.tasks.createTask({ projectId: project.id, title: "Predecessor", status: "todo" });
  await published(() => harness.callRpc("addTaskDependency", { taskId: first.id, blockingTaskId: predecessor.id }));
  for (const task of [first, second, parent]) await published(() => harness.callRpc("queueAdd", { taskId: task.id, start: true, actor: "owner" }));
  const read = async () => tasksRpcContract.projectQueueList.output.parse(await harness.callRpc("projectQueueList", { projectId: project.id })).entries;
  let entries = await read();
  expect(readyPlace(entries, first.id)?.waiting).toBe(true);
  await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${second.key}"] [data-card-state]`)?.textContent).toBe(`#${readyPlace(entries, second.id)!.place} in queue`));
  store.tasks.updateTask(predecessor.id, { status: "done" });
  await slot.emitRealtime("tasks:changed", { taskId: predecessor.id, projectId: project.id });
  await slot.emitRealtime("tasks:changed", { taskId: first.id, projectId: project.id });
  entries = await read();
  for (const task of [first, second, parent]) {
    expect(readyPlace(entries, task.id)?.waiting).toBe(false);
    await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${task.key}"] [data-card-state]`)?.textContent).toBe(`#${readyPlace(entries, task.id)!.place} in queue`));
  }
});
