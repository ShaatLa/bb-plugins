// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COMPACT_VIEWPORT_QUERY } from "@/components/ui/hooks/use-compact-viewport";
import { createFakePluginHost, type FakePluginHarness } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { createStore, registerTasksApi } from "../../api";
import { tasksRpcContract } from "../../shared/contract";
import { setReportRoute } from "../../config/report-notifications";
import { createStructuredStore } from "../../structured/store";
import { LIST_PREFERENCE_STORAGE_KEY } from "./list-preference.js";

window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
window.matchMedia = (query: string) => ({ matches: query === COMPACT_VIEWPORT_QUERY, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
Element.prototype.scrollIntoView ??= () => {};
const app = await loadPluginApp(() => import("../../app"));
const harnesses: FakePluginHarness[] = [];

const NOW = new Date(2026, 11, 9, 12, 0, 0);
const TODAY_MORNING = new Date(2026, 11, 9, 9, 0, 0);
const YESTERDAY = new Date(2026, 11, 8, 15, 0, 0);
const at = (date: Date) => vi.setSystemTime(date);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOW);
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
  await Promise.all(harnesses.splice(0).map((harness) => harness.dispose()));
});

function world() {
  const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
  harnesses.push(harness);
  const store = createStore(bb);
  registerTasksApi(bb, store);
  const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
  const other = store.tasks.createProject({ name: "Other", prefix: "OTH", color: "green" });
  const card = (title: string, status = "todo", extra: Record<string, unknown> = {}, projectId = project.id) =>
    store.tasks.createTask({ projectId, title, status, ...extra });
  const move = (id: string, status: string, when: Date) => { at(when); store.tasks.updateTask(id, { status, statusLog: { by: "Owner" } }); at(NOW); };
  const rpc: Record<string, (input: unknown) => unknown> = Object.fromEntries(
    Object.keys(tasksRpcContract).map((method) => [method, (input: unknown) => harness.callRpc(method, input)]),
  );
  return { bb, store, project, other, card, move, rpc };
}
type World = ReturnType<typeof world>;

const prefer = (scope: string, filters: Record<string, unknown>) =>
  window.localStorage.setItem(LIST_PREFERENCE_STORAGE_KEY, JSON.stringify({ version: 1, scopes: { [scope]: { sort: "manual", filters: { statuses: [], priorities: [], labelNames: [], ...filters } } } }));
const keys = (slot: ReturnType<typeof renderSlot>) => [...slot.container.querySelectorAll("[data-task-key]")].map((element) => element.getAttribute("data-task-key")).sort();
const options = (w: World) => ({ rpc: w.rpc });
const listOf = (w: World, subPath: string) => renderSlot(app.navPanels[0]!, { subPath }, options(w));
const boardOf = (w: World, surface: "main" | "side") => surface === "main"
  ? renderSlot(app.navPanels[0]!, { subPath: `${w.project.id}?view=board` }, options(w))
  : renderSlot(app.navPanels[0]!, { subPath: w.project.id }, options(w));
const settle = (slot: ReturnType<typeof renderSlot>, expected: string[]) => waitFor(() => expect(keys(slot)).toEqual([...expected].sort()), { timeout: 3000 });

function cards(w: World) {
  const entered = w.card("Entered Done today", "in_progress");
  w.move(entered.id, "done", TODAY_MORNING);
  const reopened = w.card("Done then reopened today", "in_progress");
  w.move(reopened.id, "done", new Date(2026, 11, 9, 8, 0));
  w.move(reopened.id, "in_progress", new Date(2026, 11, 9, 10, 0));
  const reviewToday = w.card("Entered review today", "in_progress");
  w.move(reviewToday.id, "in_review", TODAY_MORNING);
  const wasDoneBefore = w.card("In Done since yesterday", "in_progress");
  w.move(wasDoneBefore.id, "done", YESTERDAY);
  w.move(wasDoneBefore.id, "in_review", TODAY_MORNING);
  w.move(wasDoneBefore.id, "done", new Date(2026, 11, 9, 11, 0));
  const doneOnlyToday = w.card("Review yesterday, Done now", "in_review");
  w.move(doneOnlyToday.id, "canceled", TODAY_MORNING);
  const untouched = w.card("Never moved", "done");
  return { entered, reopened, reviewToday, wasDoneBefore, doneOnlyToday, untouched };
}

it.each(["project", "all"])("lists the cards that moved into Done today in the %s list, with a reopened one under its current status", async (scope) => {
  const w = world();
  const c = cards(w);
  const outside = w.card("Other tracker, Done today", "todo", {}, w.other.id);
  w.move(outside.id, "done", TODAY_MORNING);
  const hidden = w.card("Other tracker, never moved", "todo", {}, w.other.id);
  prefer(scope === "project" ? `project:${w.project.id}` : "all", { statuses: ["done"], transitionDay: "today" });
  const slot = listOf(w, scope === "project" ? `${w.project.id}?view=list` : "all");
  // Moving into Done today: the entered card, the reopened one and the one that came back to Done after a review stop; a card only in Done now is not.
  const expected = [c.entered.key, c.reopened.key, c.wasDoneBefore.key, ...(scope === "all" ? [outside.key] : [])];
  await settle(slot, expected);
  expect(slot.queryByText(c.untouched.title)).toBeNull();
  expect(slot.queryByText(hidden.title)).toBeNull();
  expect(slot.getByRole("button", { name: /^Moved to/ }).textContent).toContain("Done");
  expect(slot.getByRole("button", { name: /^Moved on/ }).textContent).toContain("Today");
  const reopenedRow = slot.container.querySelector(`[data-task-key="${c.reopened.key}"]`)!;
  expect(reopenedRow.closest("section")?.querySelector("[data-status-group-header]")?.getAttribute("data-status-group-header")).toBe("in_progress");
});

it("shows yesterday and an explicit date, and any move when no status is picked", async () => {
  const w = world();
  const c = cards(w);
  prefer(`project:${w.project.id}`, { statuses: ["done"], transitionDay: "yesterday" });
  const yesterday = listOf(w, `${w.project.id}?view=list`);
  await settle(yesterday, [c.wasDoneBefore.key]);
  yesterday.lifecycle.unmount();
  prefer(`project:${w.project.id}`, { statuses: [], transitionDay: "2026-12-09" });
  const anyMove = listOf(w, `${w.project.id}?view=list`);
  await settle(anyMove, [c.entered.key, c.reopened.key, c.reviewToday.key, c.wasDoneBefore.key, c.doneOnlyToday.key]);
  anyMove.lifecycle.unmount();
  prefer(`project:${w.project.id}`, { statuses: [], transitionDay: "2026-12-01" });
  const empty = listOf(w, `${w.project.id}?view=list`);
  await empty.findByText("No tasks match these filters");
});

it("keeps the ordinary Status filter when no day is chosen", async () => {
  const w = world();
  const c = cards(w);
  prefer(`project:${w.project.id}`, { statuses: ["done"] });
  const slot = listOf(w, `${w.project.id}?view=list`);
  await settle(slot, [c.wasDoneBefore.key, c.untouched.key, c.entered.key]);
});

it("finds a match beyond the first page and picks a day from the filter menu", async () => {
  const w = world();
  const first = w.card("Page one"), second = w.card("Page two"), match = w.card("Page three", "in_progress");
  w.move(match.id, "done", TODAY_MORNING);
  const list = w.rpc.listTasks!;
  w.rpc.listTasks = (input) => list({ ...(input as object), limit: 1 });
  const slot = listOf(w, `${w.project.id}?view=list`);
  await settle(slot, [first.key, second.key, match.key]);
  fireEvent.click(slot.getByRole("button", { name: /^Moved on/ }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "Today" }));
  await settle(slot, [match.key]);
  expect(JSON.parse(window.localStorage.getItem(LIST_PREFERENCE_STORAGE_KEY)!).scopes[`project:${w.project.id}`].filters.transitionDay).toBe("today");
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await settle(slot, [first.key, second.key, match.key]);
});

it("shows the error of the read with a retry, and never a stale answer after the day changes", async () => {
  const w = world();
  const entered = w.card("Moved today", "in_progress");
  w.move(entered.id, "done", TODAY_MORNING);
  const read = w.rpc.listStatusTransitions!;
  let failing = true;
  w.rpc.listStatusTransitions = (input) => failing ? Promise.reject(new Error("history unavailable")) : read(input);
  prefer(`project:${w.project.id}`, { transitionDay: "today" });
  const slot = listOf(w, `${w.project.id}?view=list`);
  await slot.findByText("Couldn't load status changes");
  expect(keys(slot)).toEqual([]);
  failing = false;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await settle(slot, [entered.key]);
  // A slow answer for the old day is not shown for the new one.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  w.rpc.listStatusTransitions = async (input) => { await gate; return read(input); };
  fireEvent.click(slot.getByRole("button", { name: /^Moved on/ }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "Yesterday" }));
  await waitFor(() => expect(keys(slot)).toEqual([]));
  release();
  await slot.findByText("No tasks match these filters");
});

it("shows a moved sub-task on its own and nests again after the day is cleared (list)", async () => {
  const w = world();
  const parent = w.card("Parent, not moved", "todo");
  const child = w.card("Child, moved", "todo", { parentTaskId: parent.id });
  const quiet = w.card("Child, not moved", "todo", { parentTaskId: parent.id });
  w.move(child.id, "done", TODAY_MORNING);
  const movedParent = w.card("Parent, moved", "todo");
  const movedChild = w.card("Child of a moved parent, not moved", "todo", { parentTaskId: movedParent.id });
  w.move(movedParent.id, "done", TODAY_MORNING);
  const both = w.card("Parent and child moved", "todo");
  const bothChild = w.card("Child moved with it", "todo", { parentTaskId: both.id });
  w.move(both.id, "done", TODAY_MORNING);
  w.move(bothChild.id, "done", TODAY_MORNING);
  prefer(`project:${w.project.id}`, { statuses: ["done"], transitionDay: "today" });
  const slot = listOf(w, `${w.project.id}?view=list`);
  await settle(slot, [child.key, movedParent.key, both.key, bothChild.key]);
  expect(slot.queryByText(parent.title)).toBeNull();
  expect(slot.queryByText(quiet.title)).toBeNull();
  expect(slot.queryByText(movedChild.title)).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await settle(slot, [parent.key, movedParent.key, both.key]);
});

it("keeps a moved sub-task's report and a moved parent's sub-task questions on the filtered board", async () => {
  const w = world();
  const db = w.bb.storage.database();
  setReportRoute(db, w.project.id, "ready", "manager");
  const parent = w.card("Parent, not moved");
  const child = w.card("Child, moved", "todo", { parentTaskId: parent.id });
  w.move(child.id, "done", TODAY_MORNING);
  // A closed card shows no report, so the sub-task moves on to a later status.
  w.move(child.id, "in_review", new Date(2026, 11, 9, 10, 0));
  db.prepare("UPDATE tasks SET progress_kind='ready', pending_report_id='report' WHERE id=?").run(child.id);
  const asked = w.card("Parent, moved");
  const asking = w.card("Child with a question", "todo", { parentTaskId: asked.id });
  w.move(asked.id, "in_review", TODAY_MORNING);
  await createStructuredStore(w.bb, w.store).handlers.createQuestion({ kind: "decision", askedByThread: null, taskId: asking.id, prompt: "Which option?", mode: "single", options: ["A", "B"] });
  prefer(`project:${w.project.id}`, { statuses: ["in_review"], transitionDay: "today" });
  const slot = boardOf(w, "main");
  await settle(slot, [child.key, asked.key]);
  const onCard = (key: string) => slot.container.querySelector(`[data-task-key="${key}"]`)!;
  await waitFor(() => expect(onCard(child.key).querySelector("[data-card-state]")?.textContent).toBe("Ready"));
  await waitFor(() => expect(onCard(asked.key).querySelector('[title="1 in sub-tasks"]')).not.toBeNull());
});

it.each(["main", "side"] as const)("filters the %s board by the day and keeps sub-tasks out of their parents while it is on", async (surface) => {
  const w = world();
  const c = cards(w);
  const parent = w.card("Parent, not moved", "todo");
  const child = w.card("Child, moved", "todo", { parentTaskId: parent.id });
  w.move(child.id, "done", TODAY_MORNING);
  prefer(`project:${w.project.id}`, { statuses: ["done"], transitionDay: "today" });
  const slot = boardOf(w, surface);
  await settle(slot, [c.entered.key, c.reopened.key, c.wasDoneBefore.key, child.key]);
  const inColumn = (status: string, key: string) => slot.container.querySelector(`[data-board-column="${status}"] [data-task-key="${key}"]`) !== null;
  expect(inColumn("in_progress", c.reopened.key)).toBe(true);
  expect(inColumn("done", child.key)).toBe(true);
  expect(slot.getByRole("button", { name: /^Moved to/ }).textContent).toContain("Done");
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${parent.key}"]`)).not.toBeNull());
  expect(slot.container.querySelector(`[data-task-key="${child.key}"]`)).toBeNull();
  expect(slot.getByRole("button", { name: `Sub-tasks of ${parent.key}` })).toBeDefined();
});

it("picks the day from the filter menu on the board and shows the read error with a retry", async () => {
  const w = world();
  const entered = w.card("Moved today", "in_progress");
  w.move(entered.id, "done", TODAY_MORNING);
  const read = w.rpc.listStatusTransitions!;
  let failing = true;
  w.rpc.listStatusTransitions = (input) => failing ? Promise.reject(new Error("history unavailable")) : read(input);
  const slot = boardOf(w, "side");
  await waitFor(() => expect(keys(slot)).toContain(entered.key));
  fireEvent.click(slot.getByRole("button", { name: /^Moved on/ }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "Today" }));
  await slot.findByText(/Couldn't load status changes/);
  failing = false;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await settle(slot, [entered.key]);
});

it("shows a moved sub-task in the Active list when its parent did not move, asking for sub-tasks only while a day is on", async () => {
  const w = world();
  const parent = w.card("Active parent, not moved", "in_progress");
  const child = w.card("Active child, moved", "in_progress", { parentTaskId: parent.id });
  const quiet = w.card("Active child, not moved", "in_progress", { parentTaskId: parent.id });
  w.move(child.id, "done", TODAY_MORNING);
  // Stands in for the store's active-only read, which needs live thread links: the same three cards are "active".
  const listCalls: Record<string, unknown>[] = [];
  const real = w.rpc.listTasks!;
  const active = new Set([parent.id, child.id, quiet.id]);
  w.rpc.listTasks = async (raw) => {
    const input = raw as Record<string, unknown>;
    listCalls.push(input);
    if (input.activeOnly !== true) return real(input);
    const { activeOnly: _active, ...rest } = input;
    const page = (await real(rest)) as { tasks: { id: string }[] };
    return { ...page, tasks: page.tasks.filter((item) => active.has(item.id)) };
  };
  const activeCalls = () => listCalls.filter((call) => call.activeOnly === true);
  const slot = listOf(w, "active");
  await settle(slot, [parent.key]);
  expect(activeCalls().length).toBeGreaterThan(0);
  expect(activeCalls().every((call) => call.parentTaskId === null)).toBe(true);
  listCalls.length = 0;
  fireEvent.click(slot.getByRole("button", { name: /^Moved on/ }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: "Today" }));
  await settle(slot, [child.key]);
  expect(activeCalls().length).toBeGreaterThan(0);
  expect(activeCalls().every((call) => !("parentTaskId" in call))).toBe(true);
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await settle(slot, [parent.key]);
});

it("drags a top-level card past a moved sub-task while a day is on, and reorders and nests the ordinary way after Clear", async () => {
  const w = world();
  const owner = w.card("Parent, not moved", "todo");
  const near = w.card("Top-level, moved first", "todo");
  const dragged = w.card("Top-level, moved second", "todo");
  const sub = w.card("Sub-task, moved", "todo", { parentTaskId: owner.id });
  for (const item of [near, dragged, sub]) w.move(item.id, "in_progress", TODAY_MORNING);
  const realMove = w.rpc.boardMove!;
  const boardMove = vi.fn((input: unknown) => realMove(input));
  w.rpc.boardMove = boardMove;
  prefer(`project:${w.project.id}`, { transitionDay: "today" });
  const slot = boardOf(w, "side");
  const column = () => slot.container.querySelector<HTMLElement>('[data-board-column="in_progress"]')!;
  const order = () => [...column().querySelectorAll("[data-task-key]")].map((card) => card.getAttribute("data-task-key"));
  await waitFor(() => expect(order()).toEqual([near.key, dragged.key, sub.key]));
  const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
  const drag = async (key: string, toY: number) => {
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-board-column") && this !== column() ? { ...rect, left: 300, right: 530 } : rect;
    });
    try {
      fireEvent.pointerDown(slot.container.querySelector(`[data-task-key="${key}"]`)!, { button: 0, clientX: 10, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: toY });
      fireEvent.pointerUp(window, { clientX: 10, clientY: toY });
    } finally { spy.mockRestore(); }
  };
  // The sub-task shown on its own cannot start a drag.
  await drag(sub.key, 290);
  expect(boardMove).not.toHaveBeenCalled();
  // Dropped at the bottom, the neighbour above is the last top-level card, not the sub-task.
  await drag(near.key, 290);
  await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
  expect(boardMove.mock.calls[0]![0]).toMatchObject({ taskId: near.id, status: "in_progress", beforeTaskId: dragged.id, afterTaskId: null });
  boardMove.mockClear();
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await waitFor(() => expect(slot.container.querySelector(`[data-task-key="${owner.key}"]`)).not.toBeNull());
  expect(slot.container.querySelector(`[data-task-key="${sub.key}"]`)).toBeNull();
  expect(slot.getByRole("button", { name: `Sub-tasks of ${owner.key}` })).toBeDefined();
  expect(order()).toEqual([dragged.key, near.key]);
  // Ordinary reorder again.
  await drag(dragged.key, 290);
  await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
  expect(boardMove.mock.calls[0]![0]).toMatchObject({ taskId: dragged.id, beforeTaskId: near.id, afterTaskId: null });
});

/** A history read the test answers by hand, one call at a time. */
function heldHistory(w: World) {
  const calls: { input: Record<string, unknown>; resolve: (ids: string[]) => void; reject: (message: string) => void }[] = [];
  w.rpc.listStatusTransitions = (input) => new Promise((resolve, reject) => {
    calls.push({ input: input as Record<string, unknown>, resolve: (ids) => resolve({ taskIds: ids }), reject: (message) => reject(new Error(message)) });
  });
  return calls;
}
const pickDay = async (slot: ReturnType<typeof renderSlot>, name: string) => {
  fireEvent.click(slot.getByRole("button", { name: /^Moved on/ }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name }));
};
const settleTime = () => new Promise((resolve) => setTimeout(resolve, 60));

it("waits for a fresh answer when the same day is chosen again after Clear, for results and for errors", async () => {
  const w = world();
  const entered = w.card("Moved today", "in_progress");
  const other = w.card("Not moved", "in_progress");
  w.move(entered.id, "done", TODAY_MORNING);
  const calls = heldHistory(w);
  prefer(`project:${w.project.id}`, { transitionDay: "today" });
  const slot = listOf(w, `${w.project.id}?view=list`);
  await waitFor(() => expect(calls.length).toBe(1));
  calls[0]!.resolve([entered.id]);
  await settle(slot, [entered.key]);
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await settle(slot, [entered.key, other.key]);
  // The same day again: the earlier answer is not shown while the new read is out.
  await pickDay(slot, "Today");
  await waitFor(() => expect(calls.length).toBe(2));
  await settleTime();
  expect(keys(slot)).toEqual([]);
  calls[1]!.resolve([other.id]);
  await settle(slot, [other.key]);
  // An error is scoped the same way: after Clear and the same day again, the old error is gone until the new read fails.
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await settle(slot, [entered.key, other.key]);
  await pickDay(slot, "Today");
  await waitFor(() => expect(calls.length).toBe(3));
  calls[2]!.reject("history unavailable");
  await slot.findByText("Couldn't load status changes");
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await settle(slot, [entered.key, other.key]);
  await pickDay(slot, "Today");
  await waitFor(() => expect(calls.length).toBe(4));
  await settleTime();
  expect(slot.queryByText("Couldn't load status changes")).toBeNull();
  calls[3]!.resolve([entered.id]);
  await settle(slot, [entered.key]);
});

it("keeps the destination in the attempt: the same day and status chosen again waits for its own read", async () => {
  const w = world();
  const entered = w.card("Moved today", "in_progress");
  w.move(entered.id, "done", TODAY_MORNING);
  const calls = heldHistory(w);
  prefer(`project:${w.project.id}`, { statuses: ["done"], transitionDay: "today" });
  const slot = listOf(w, `${w.project.id}?view=list`);
  await waitFor(() => expect(calls.length).toBe(1));
  expect(calls[0]!.input.statuses).toEqual(["done"]);
  calls[0]!.resolve([entered.id]);
  await settle(slot, [entered.key]);
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await pickDay(slot, "Today");
  fireEvent.click(slot.getByRole("button", { name: /^Moved to/ }));
  fireEvent.click(await slot.findByRole("menuitemcheckbox", { name: /Done/ }));
  await waitFor(() => expect(calls.length).toBe(3));
  expect(calls[2]!.input.statuses).toEqual(["done"]);
  await settleTime();
  expect(keys(slot)).toEqual([]);
  calls[2]!.resolve([entered.id]);
  await settle(slot, [entered.key]);
});

it("does not show the previous selection's error after the selection changes, and ignores late answers", async () => {
  const w = world();
  const a = w.card("Moved today", "in_progress");
  const b = w.card("Moved yesterday", "in_progress");
  w.move(a.id, "done", TODAY_MORNING);
  w.move(b.id, "done", YESTERDAY);
  const calls = heldHistory(w);
  prefer(`project:${w.project.id}`, { transitionDay: "today" });
  const slot = listOf(w, `${w.project.id}?view=list`);
  await waitFor(() => expect(calls.length).toBe(1));
  calls[0]!.reject("history unavailable");
  await slot.findByText("Couldn't load status changes");
  // Another day: the error of "today" is not shown while "yesterday" is out.
  await pickDay(slot, "Yesterday");
  await waitFor(() => expect(calls.length).toBe(2));
  await settleTime();
  expect(slot.queryByText("Couldn't load status changes")).toBeNull();
  expect(keys(slot)).toEqual([]);
  // A late answer for "today" arrives after the user moved on to "yesterday", then back: neither shows.
  await pickDay(slot, "Today");
  await waitFor(() => expect(calls.length).toBe(3));
  calls[1]!.resolve([b.id]);
  await settleTime();
  expect(keys(slot)).toEqual([]);
  await pickDay(slot, "Yesterday");
  await waitFor(() => expect(calls.length).toBe(4));
  calls[2]!.reject("late failure");
  await settleTime();
  expect(slot.queryByText("Couldn't load status changes")).toBeNull();
  calls[3]!.resolve([b.id]);
  await settle(slot, [b.key]);
  // And a late answer to an older attempt of the same selection, after it was cleared and chosen again.
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await pickDay(slot, "Yesterday");
  await waitFor(() => expect(calls.length).toBe(5));
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await pickDay(slot, "Yesterday");
  await waitFor(() => expect(calls.length).toBe(6));
  calls[4]!.resolve([a.id]);
  await settleTime();
  expect(keys(slot)).toEqual([]);
  calls[5]!.resolve([b.id]);
  await settle(slot, [b.key]);
});

/** Two cards read one per page; the history names the card of the second page, which is also held or made to fail by the test. */
function pagedWorld() {
  const w = world();
  const x = w.card("First page card", "in_progress");
  const y = w.card("Second page card", "in_progress");
  w.move(x.id, "done", YESTERDAY);
  w.move(y.id, "done", TODAY_MORNING);
  const page = { mode: "hold" as "hold" | "fail" | "pass", firstIds: undefined as string[] | undefined, release: () => {} };
  const gate = new Promise<void>((resolve) => { page.release = resolve; });
  const real = w.rpc.listTasks!;
  w.rpc.listTasks = async (raw) => {
    const input: Record<string, unknown> = { ...(raw as Record<string, unknown>), limit: 1 };
    if (input.cursor) {
      if (page.mode === "hold") await gate;
      if (page.mode === "fail") throw new Error("page two unavailable");
    }
    const result = (await real(input)) as { tasks: { id: string }[] };
    if (!input.cursor && !input.activeOnly) page.firstIds ??= result.tasks.map((task) => task.id);
    return result;
  };
  w.rpc.listStatusTransitions = async () => {
    await waitFor(() => expect(page.firstIds).toBeDefined());
    return { taskIds: [x.id, y.id].filter((id) => !page.firstIds!.includes(id)) };
  };
  return { w, page, matchKey: () => (page.firstIds!.includes(x.id) ? y : x).key };
}

it.each(["list", "main board", "side board"])("waits for every task page in the %s before showing the day's result, and shows a failed page as an error", async (surface) => {
  const open = (w: World) => surface === "list" ? listOf(w, `${w.project.id}?view=list`) : boardOf(w, surface === "main board" ? "main" : "side");
  // A held second page that holds the only match: no premature empty or zero result.
  const held = pagedWorld();
  prefer(`project:${held.w.project.id}`, { transitionDay: "2026-12-09" });
  const slot = open(held.w);
  await waitFor(() => expect(held.page.firstIds).toBeDefined());
  await settleTime();
  await settleTime();
  expect(keys(slot)).toEqual([]);
  expect(slot.queryByText("No tasks match these filters")).toBeNull();
  expect(slot.queryByText("0 tasks")).toBeNull();
  held.page.release();
  await settle(slot, [held.matchKey()]);
  slot.lifecycle.unmount();
  window.localStorage.clear();

  // A failing second page is an error with a retry, never a complete short result.
  const failing = pagedWorld();
  failing.page.mode = "fail";
  prefer(`project:${failing.w.project.id}`, { transitionDay: "2026-12-09" });
  const failed = open(failing.w);
  await failed.findByText(surface === "list" ? "Couldn't load tasks" : /Couldn't finish updating the board/);
  expect(keys(failed)).toEqual([]);
  expect(failed.queryByText("No tasks match these filters")).toBeNull();
  expect(failed.queryByText("0 tasks")).toBeNull();
  failing.page.mode = "pass";
  fireEvent.click(failed.getByRole("button", { name: "Retry" }));
  await settle(failed, [failing.matchKey()]);
});

it("anchors a drop between visible cards on the real RPC when an unmatched top-level card lies between them", async () => {
  const w = world();
  const a = w.card("Visible first", "todo");
  w.move(a.id, "in_progress", TODAY_MORNING);
  const hidden = w.card("Hidden between", "in_progress");
  const b = w.card("Visible second", "todo");
  w.move(b.id, "in_progress", TODAY_MORNING);
  const dragged = w.card("Dragged", "todo");
  w.move(dragged.id, "in_progress", TODAY_MORNING);
  const position = (id: string) => w.store.tasks.getTask(id)!.position;
  expect([position(a.id), position(hidden.id), position(b.id), position(dragged.id)].every((value, index, all) => index === 0 || all[index - 1]! < value)).toBe(true);
  const realMove = w.rpc.boardMove!;
  const boardMove = vi.fn((input: unknown) => realMove(input));
  w.rpc.boardMove = boardMove;
  prefer(`project:${w.project.id}`, { transitionDay: "today" });
  const slot = boardOf(w, "side");
  const column = () => slot.container.querySelector<HTMLElement>('[data-board-column="in_progress"]')!;
  const order = () => [...column().querySelectorAll("[data-task-key]")].map((card) => card.getAttribute("data-task-key"));
  await waitFor(() => expect(order()).toEqual([a.key, b.key, dragged.key]));
  const rect = { x: 0, y: 0, left: 0, top: 0, right: 230, bottom: 300, width: 230, height: 300, toJSON() {} };
  const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-board-column") && this !== column() ? { ...rect, left: 300, right: 530 } : rect;
  });
  try {
    fireEvent.pointerDown(slot.container.querySelector(`[data-task-key="${dragged.key}"]`)!, { button: 0, clientX: 10, clientY: 250 });
    fireEvent.pointerMove(window, { clientX: 10, clientY: 104 });
    fireEvent.pointerUp(window, { clientX: 10, clientY: 104 });
  } finally { spy.mockRestore(); }
  await waitFor(() => expect(boardMove).toHaveBeenCalledTimes(1));
  expect(boardMove.mock.calls[0]![0]).toMatchObject({ taskId: dragged.id, status: "in_progress", beforeTaskId: a.id, afterTaskId: b.id });
  await waitFor(() => expect(position(dragged.id)).toBeLessThan(position(b.id)));
  // Between its visible anchors on the server, wherever the hidden card sits relative to it (the midpoint may equal the hidden card's
  // position, as for any filtered drag, so the order of the two is not asserted); the hidden card keeps its own place.
  expect(position(dragged.id)).toBeGreaterThan(position(a.id));
  expect(position(hidden.id)).toBeGreaterThan(position(a.id));
  expect(position(hidden.id)).toBeLessThan(position(b.id));
  fireEvent.click(slot.getByRole("button", { name: "Clear" }));
  await waitFor(() => expect(order()).toContain(hidden.key));
  const shown = order();
  expect(shown.indexOf(a.key)).toBeLessThan(shown.indexOf(dragged.key));
  expect(shown.indexOf(dragged.key)).toBeLessThan(shown.indexOf(b.key));
});

it("keeps metadata scoped during a held dataset reload with moved-on filtering", async () => {
  const w = world();
  const one = w.card("Scoped", "todo");
  const two = w.card("Other scoped", "todo", {}, w.other.id);
  w.move(one.id, "in_progress", TODAY_MORNING);
  w.move(two.id, "in_progress", TODAY_MORNING);
  prefer("all", { transitionDay: "today" });
  const reads: string[][] = [];
  const readMeta = w.rpc.listTaskCardMeta!;
  w.rpc.listTaskCardMeta = (input) => { reads.push((input as { taskIds: string[] }).taskIds); return readMeta(input); };
  const readTasks = w.rpc.listTasks!;
  let hold = false;
  let entered = false;
  let completed = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  w.rpc.listTasks = async (input) => { if (hold) { entered = true; await gate; } const result = await readTasks(input); completed = true; return result; };
  const slot = listOf(w, "all");
  await settle(slot, [one.key, two.key]);
  await waitFor(() => expect(reads.length).toBeGreaterThan(0));
  reads.length = 0;
  hold = true;
  completed = false;
  await slot.behavior.emitRealtime("projects:changed", { projectId: w.project.id });
  await waitFor(() => expect(entered).toBe(true));
  await waitFor(() => expect(reads.some(ids => ids.includes(one.id))).toBe(true));
  release();
  await waitFor(() => expect(completed).toBe(true));
  await settle(slot, [one.key, two.key]);
  expect(reads).toEqual([[one.id]]);
});
