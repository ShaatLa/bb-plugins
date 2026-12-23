// @vitest-environment jsdom
import { appendFileSync } from "node:fs";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHarness,
} from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract } from "../../shared/contract";
import { createStructuredStore } from "../../structured/store";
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
  window.localStorage.clear();
  await Promise.all(harnesses.splice(0).map((h) => h.dispose()));
});

async function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({
    name: "Sub-task decisions",
    prefix: "SUB",
    color: "blue",
    linkedBbProjectId: "proj_subtasks",
  });
  const parent = store.tasks.createTask({
    projectId: project.id,
    title: "Parent task",
    status: "todo",
  });
  const child = store.tasks.createTask({
    projectId: project.id,
    title: "Child with a decision",
    parentTaskId: parent.id,
    status: "todo",
  });
  const quietChild = store.tasks.createTask({
    projectId: project.id,
    title: "Quiet child",
    parentTaskId: parent.id,
  });
  const unrelated = store.tasks.createTask({
    projectId: project.id,
    title: "Unrelated task",
  });
  const structured = createStructuredStore(bb, store);
  const { question } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
    taskId: child.id,
    prompt: "Which option should we ship?",
    mode: "single",
    options: ["A", "B"],
  });
  const rpc = Object.fromEntries(
    Object.keys(tasksRpcContract).map((method) => [
      method,
      (input: unknown) => harness.callRpc(method, input),
    ]),
  );
  const sdk = {
    threads: {
      get: async () =>
        makeThreadResponse({ id: "thr_subtasks", projectId: "proj_subtasks" }),
    },
  };
  return {
    store,
    harness,
    project,
    parent,
    child,
    quietChild,
    unrelated,
    structured,
    question,
    rpc,
    sdk,
  };
}

it.each(["side", "board"])(
  "finds sub-task questions from the parent on the %s board and opens the child",
  async (surface) => {
    const {
      project,
      parent,
      child,
      quietChild,
      unrelated,
      rpc,
      sdk,
      structured,
      question,
    } = await setup();
    const slot =
      surface === "side"
        ? renderSlot(taskTab(app), { threadId: "thr_subtasks", environment: null }, { rpc, sdk })
        : renderSlot(
            {
              component: app.navPanels[0]!.component,
            },
            { subPath: project.id },
            { rpc, sdk },
          );
    const badge = await slot.findByRole("img", {
      name: "1 unanswered question",
    });
    expect(badge.getAttribute("title")).toBe("1 in sub-tasks");
    expect(
      slot.container.querySelector(`[data-task-key="${child.key}"]`),
    ).toBeNull();
    expect(slot.queryByText(child.title)).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Waiting on me" }));
    await waitFor(() => expect(slot.queryByText(unrelated.title)).toBeNull());
    expect(slot.getByText(parent.title)).toBeTruthy();
    const childList = await slot.findByRole("list", {
      name: `Sub-tasks of ${parent.key}`,
    });
    expect(
      within(childList).getByRole("button", {
        name: `Open sub-task ${child.key}: ${child.title}`,
      }),
    ).toBeTruthy();
    expect(within(childList).queryByText(quietChild.title)).toBeNull();
    expect(
      slot.container.querySelector(`[data-task-key="${child.key}"]`),
    ).toBeNull();
    fireEvent.click(
      within(childList).getByRole("button", {
        name: `Open sub-task ${child.key}: ${child.title}`,
      }),
    );
    if (surface === "board") {
      expect(slot.navigateCalls).toContainEqual(expect.objectContaining({ method: "toPluginPanel", path: "work-board", options: expect.objectContaining({ subPath: `task/${child.key}` }) }));
      return;
    }
    await slot.findByRole("group", { name: question.prompt });
    expect(slot.navigateCalls).toEqual([]);
    fireEvent.click(
      slot.getByRole("button", { name: surface === "side" ? "Back to project board" : "Back to board" }),
    );
    await slot.findByRole("list", { name: `Sub-tasks of ${parent.key}` });
    await structured.handlers.answerQuestion({
      questionId: question.id,
      revision: question.revision,
      selectedOptionIds: [question.options[0]!.id],
      authorName: "Owner",
    });
    await slot.behavior.emitRealtime("tasks:changed", {
      taskId: child.id,
      projectId: project.id,
    });
    await waitFor(() => expect(slot.queryByText(parent.title)).toBeNull());
  },
);

it("adds own and child question counts, prioritizes children needing answers and keeps disclosure clicks off parent navigation", async () => {
  const { project, parent, child, quietChild, store, structured, rpc } =
    await setup();
  const { question: own } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
    taskId: parent.id,
    prompt: "Parent decision?",
    mode: "single",
    options: ["Yes", "No"],
  });
  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: project.id },
    { rpc },
  );
  // The parent's own question is its state; the counter on the right is the sub-tasks' only.
  const badge = await slot.findByRole("img", {
    name: "1 unanswered question",
  });
  expect(badge.getAttribute("title")).toBe("1 in sub-tasks");
  await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${parent.key}"] [data-card-state]`)?.textContent).toBe("Waiting for you"));
  fireEvent.click(
    slot.getByRole("button", {
      name: `Show sub-task questions for ${parent.key}`,
    }),
  );
  const list = await slot.findByRole("list", {
    name: `Sub-tasks of ${parent.key}`,
  });
  expect(
    within(list)
      .getAllByRole("listitem")
      .map((row) => row.getAttribute("data-subtask-key")),
  ).toEqual([child.key, quietChild.key]);
  expect(slot.navigateCalls).toEqual([]);
  const toggle = slot.getByRole("button", {
    name: `Sub-tasks of ${parent.key}`,
  });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(
    slot.queryByRole("list", { name: `Sub-tasks of ${parent.key}` }),
  ).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Waiting on me" }));
  await slot.findByRole("list", { name: `Sub-tasks of ${parent.key}` });
  store.tasks.updateTask(child.id, { parentTaskId: null });
  await slot.behavior.emitRealtime("tasks:changed", {
    taskId: child.id,
    projectId: project.id,
  });
  await waitFor(() =>
    expect(
      slot.queryByRole("button", {
        name: `Show sub-task questions for ${parent.key}`,
      }),
    ).toBeNull(),
  );
  expect(
    slot.container.querySelector(`[data-task-key="${parent.key}"]`),
  ).toBeTruthy();
  await waitFor(() =>
    expect(
      slot.container.querySelector(`[data-task-key="${child.key}"]`),
    ).toBeTruthy(),
  );
  expect(own.selectedOptionIds).toEqual([]);
});

it.each(["main", "side"])(
  "marks the exact sub-task needing an answer inside the %s task detail",
  async (surface) => {
    const {
      parent,
      child,
      quietChild,
      rpc,
      sdk,
      structured,
      question,
      project,
    } = await setup();
    const slot =
      surface === "side"
        ? renderSlot(taskTab(app), { threadId: "thr_subtasks", environment: null }, { rpc, sdk, experimental_fixedTabTarget: { tabId: "task", target: { taskKey: parent.key } } })
        : renderSlot(
            app.navPanels[0]!,
            { subPath: `task/${parent.key}` },
            { rpc },
          );
    const childRow = (await slot.findByText(child.title)).closest("button")!;
    await within(childRow).findByRole("img", { name: "1 unanswered question" });
    const quietRow = slot.getByText(quietChild.title).closest("button")!;
    expect(
      within(quietRow).queryByRole("img", { name: /unanswered/ }),
    ).toBeNull();
    await structured.handlers.answerQuestion({
      questionId: question.id,
      revision: question.revision,
      selectedOptionIds: [question.options[0]!.id],
      authorName: "Owner",
    });
    await slot.behavior.emitRealtime("tasks:changed", {
      taskId: child.id,
      projectId: project.id,
    });
    await waitFor(() =>
      expect(
        within(childRow).queryByRole("img", { name: /unanswered/ }),
      ).toBeNull(),
    );
    const { question: next } = await structured.handlers.createQuestion({ kind: "decision", askedByThread: null,
      taskId: child.id,
      prompt: "One more decision?",
      mode: "single",
      options: ["Yes", "No"],
    });
    await slot.behavior.emitRealtime("tasks:changed", {
      taskId: child.id,
      projectId: project.id,
    });
    await within(childRow).findByRole("img", { name: "1 unanswered question" });
    fireEvent.click(childRow);
    if (surface === "side") {
      await slot.findByRole("group", { name: next.prompt });
      expect(slot.navigateCalls).toEqual([]);
    } else {
      expect(slot.navigateCalls).toContainEqual({
        method: "toPluginPanel",
        path: "work-board",
        options: { subPath: `task/${child.key}` },
      });
    }
  },
);

it.each([{ count: 250, surface: "board" }, { count: 250, surface: "side" }, { count: 2500, surface: "board" }, { count: 2500, surface: "side" }])("shows $count cards before metadata, bounds DOM, scrolls and reopens ($surface)", async ({ count, surface }) => {
  const f = await setup();
  const statuses = ["backlog", "todo", "in_progress", "in_review", "done"] as const;
  let lastBacklog = f.unrelated;
  f.store.transaction(() => {
    for (let index = 0; index < count - 2; index++) {
      const task = f.store.tasks.createTask({ projectId: f.project.id, title: `Bulk card ${index}`, status: statuses[index % 5] });
      if (task.status === "backlog") lastBacklog = task;
    }
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const pending = new Promise<never>(() => {});
  const list = f.rpc.listTasks!;
  f.rpc.listTasks = async (input) => {
    if ((input as { cursor?: string }).cursor) await gate;
    return list(input);
  };
  for (const method of ["listTaskCardMeta", "listLabels", "questionCounts", "prSummaries"]) f.rpc[method] = () => pending;
  const options = { rpc: f.rpc, sdk: f.sdk };
  const mount = () => surface === "board"
    ? renderSlot(app.navPanels[0]!, { subPath: f.project.id }, options)
    : renderSlot(taskTab(app), { threadId: "thr_subtasks", environment: null }, options);
  // A loose wall-clock budget: the suite runs files in parallel workers sharing the CPU; the blocked RPCs prove nothing waits on them.
  const started = performance.now();
  const slot = mount();
  await waitFor(() => expect(slot.container.querySelectorAll("[data-task-key]").length).toBeGreaterThan(0), { timeout: 2000 });
  const coldReadyMs = performance.now() - started;
  expect(coldReadyMs).toBeLessThan(2000);
  expect(slot.queryByText("Updating board…")).toBeNull();
  expect(slot.container.querySelectorAll("[data-task-key]").length).toBeLessThan(120);
  release();
  await slot.findByText(`${count} tasks`);
  expect(slot.container.querySelectorAll("[data-task-key]").length).toBeLessThan(120);
  const backlog = slot.container.querySelector('[data-board-column="backlog"]')!;
  fireEvent.scroll(backlog, { target: { scrollTop: 1_000_000 } });
  await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${lastBacklog.key}"]`)).not.toBeNull());
  expect(slot.container.querySelectorAll("[data-task-key]").length).toBeLessThan(120);
  if (count === 250 && surface === "board") {
    f.store.tasks.updateTask(lastBacklog.id, { title: "Changed while metadata is blocked" });
    await slot.behavior.emitRealtime("tasks:changed", { taskId: lastBacklog.id, projectId: f.project.id });
    await slot.findByText("Changed while metadata is blocked", {}, { timeout: 2000 });
    expect(slot.queryByText("Updating board…")).toBeNull();
    const todo = slot.container.querySelector('[data-board-column="todo"]')!;
    fireEvent.click(slot.getByRole("button", { name: `Sub-tasks of ${f.parent.key}` }));
    await slot.findByRole("list", { name: `Sub-tasks of ${f.parent.key}` });
    fireEvent.scroll(todo, { target: { scrollTop: 1_000_000 } });
    await waitFor(() => expect(slot.queryByRole("button", { name: `Sub-tasks of ${f.parent.key}` })).toBeNull());
    fireEvent.scroll(todo, { target: { scrollTop: 0 } });
    expect((await slot.findByRole("button", { name: `Sub-tasks of ${f.parent.key}` })).getAttribute("aria-expanded")).toBe("true");
  }
  slot.lifecycle.unmount();
  f.rpc.listTasks = () => pending;
  const reopenedAt = performance.now();
  const reopened = mount();
  await reopened.findByText(`${count} tasks`, {}, { timeout: 2000 });
  const warmReadyMs = performance.now() - reopenedAt;
  expect(warmReadyMs).toBeLessThan(2000);
  const measurement = { count, surface, coldReadyMs, warmReadyMs, mountedCards: reopened.container.querySelectorAll("[data-task-key]").length };
  if (process.env.WORK_BOARD_PERF_OUT) appendFileSync(process.env.WORK_BOARD_PERF_OUT, JSON.stringify(measurement) + "\n");
  expect(reopened.container.querySelectorAll("[data-task-key]").length).toBeLessThan(120);
});

it.each([["board", "manual"], ["list", "manual"], ["board", "priority"], ["list", "priority"]])("marks typed questions and orders waiting tasks on %s (%s), preserving the legacy filter", async (view, sort) => {
  const f = await setup();
  const owner = f.store.tasks.createTask({ projectId: f.project.id, title: "Owner action", status: "todo", priority: "urgent", });
  await f.structured.handlers.createQuestion({ kind: "check", askedByThread: null, taskId: owner.id, prompt: "Validate?", options: [], mode: "single" });
  const older = f.store.tasks.createTask({ projectId: f.project.id, title: "Older decision", status: "todo" });
  const newer = f.store.tasks.createTask({ projectId: f.project.id, title: "Newest decision", status: "todo" });
  for (const task of [older, newer]) await f.structured.handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: task.id, prompt: "Proceed?", options: ["Yes", "No"], mode: "single" });
  // Legacy preferences retain their meaning without changing the persisted key.
  window.localStorage.setItem("bb-work-board:list-preferences", JSON.stringify({ version: 1, scopes: { [`project:${f.project.id}`]: { sort, filters: { unansweredOnly: true } } } }));
  const slot = renderSlot(app.navPanels[0]!, { subPath: `${f.project.id}?view=${view}` }, { rpc: f.rpc });
  expect((await slot.findByRole("button", { name: "Waiting on me" })).getAttribute("aria-pressed")).toBe("true");
  await waitFor(() => {
    const row = slot.container.querySelector(`[data-task-key="${owner.key}"]`);
    expect(({ list: row?.querySelector(`button[aria-label^="Open ${owner.key}"]`), board: row })[view as "list" | "board"]?.matches('[data-state~="warning"]')).toBe(true);
    if (view === "list") expect(row?.getAttribute("data-state")).toBe("closed");
    expect(row?.textContent).not.toContain("Waiting on you");
    const keys = [...slot.container.querySelectorAll("[data-task-key]")].map(el => el.getAttribute("data-task-key"));
    if (sort === "manual") {
      expect(keys.indexOf(newer.key)).toBeLessThan(keys.indexOf(older.key));
      expect(keys.indexOf(older.key)).toBeLessThan(keys.indexOf(owner.key));
    } else {
      expect(keys.indexOf(owner.key)).toBeLessThan(keys.indexOf(newer.key));
      expect(keys.indexOf(owner.key)).toBeLessThan(keys.indexOf(older.key));
    }
    const newerRow = slot.container.querySelector(`[data-task-key="${newer.key}"]`);
    expect(({ list: newerRow?.querySelector(`button[aria-label^="Open ${newer.key}"]`), board: newerRow })[view as "list" | "board"]?.matches('[data-state~="warning"]')).toBe(true);
  });
});

it.each(["project", "all"])("lists a sub-task waiting on the owner under Waiting on me in the %s list", async (scope) => {
  const { project, child, rpc, sdk } = await setup();
  const slot = renderSlot(app.navPanels[0]!, { subPath: scope === "project" ? `${project.id}?view=list` : "all" }, { rpc, sdk });
  await slot.findByText("Parent task");
  expect(slot.queryByText(child.title)).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Waiting on me" }));
  await slot.findByText(child.title);
  await waitFor(() => expect(slot.queryByText("Parent task")).toBeNull());
  expect(slot.queryByText("Unrelated task")).toBeNull();
});
