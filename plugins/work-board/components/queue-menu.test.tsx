// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QueueMenu } from "./queue-menu";
const state = vi.hoisted(() => ({ queues: [] as any[] | undefined, calls: [] as any[], failure: false, error: "", refresh: vi.fn(), go: vi.fn(), gate: null as Promise<void> | null, reads: [] as any[] }));
const sdk = { threads: { get: async ({ threadId }: { threadId: string }) => ({ title: threadId }), list: async () => [] } };
vi.mock("@get-bb/plugin-sdk/app", async (actual) => ({ ...await actual<object>(), useSdk: () => sdk, useRealtime: () => {} }));
vi.mock("../shell/data", () => ({
  useTasksQuery: (read: (client: unknown) => Promise<unknown>, _events: unknown, deps: unknown) => { state.reads.push([read, deps]); return { data: state.queues, error: state.error, refresh: state.refresh }; },
  useTasksRpc: () => ({ call: async (method: string, input: unknown) => { state.calls.push([method, input]); if (state.gate) await state.gate; if (state.failure) throw new Error("Order refused"); } }),
}));
vi.mock("../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));
vi.mock("../shell/task-statuses", () => ({ useTaskStatuses: () => ({ label: (status: string) => new Map([["todo", "Ready to start"], ["in_progress", "Building"], ["in_testing", "Verifying"]]).get(status) ?? status, icon: () => undefined, color: () => undefined }) }));
const entry = (n: number, position = n, threadId: string | null = null) => ({ taskId: `task${n}`, key: `EXA-${n}`, title: `Card ${n}`, status: "todo", position, threadId });
afterEach(() => { cleanup(); state.queues = []; state.calls = []; state.failure = false; state.error = ""; state.refresh.mockReset(); state.go.mockReset(); state.gate = null; state.reads = []; });
it("separates skipped cards and numbers eligible cards in queue order", async () => {
  state.queues = [
    { ...entry(1, 1, null), waiting: { reason: "blocked", detail: "blocked by EXA-9", blockers: [{ key: "EXA-9", status: "in_progress" }] } },
    { ...entry(2, 2, null), waiting: { reason: "auto_skipped", detail: "not started automatically: the card is paused" } },
    { ...entry(3, 3, null), waiting: { reason: "auto_skipped", detail: "not started automatically: the card waits for a decision" } },
    { ...entry(4, 4, null), waiting: { reason: "auto_refused", detail: "automatic start refused: example" } },
    { ...entry(5, 5, null), waiting: { reason: "behind_head", detail: "waiting behind EXA-4" } },
  ];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-4/ }), { button: 0, ctrlKey: false });
  const ready = await screen.findByRole("region", { name: "Ready to start" });
  const waiting = screen.getByRole("region", { name: "Waiting" });
  expect(within(ready).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([expect.stringContaining("EXA-4"), expect.stringContaining("EXA-5")]);
  expect(within(ready).getByText("1")).toBeTruthy();
  expect(within(ready).getAllByText("2")).toHaveLength(2);
  expect(within(ready).getByText(/automatic start refused/)).toBeTruthy();
  expect(within(ready).queryByText(/waiting behind/)).toBeNull();
  expect(within(waiting).getAllByRole("menuitem")).toHaveLength(3);
  expect(within(waiting).getByText(/EXA-9/)).toBeTruthy();
  expect(within(waiting).getByText(/card is paused/)).toBeTruthy();
  expect(within(waiting).getByText("Waits for your answer")).toBeTruthy();
  expect(within(waiting).queryByText("No lead")).toBeNull();
});
it("does not show a behind-head reason for the first ready unassigned card", async () => {
  state.queues = [{ ...entry(1), waiting: { reason: "auto_skipped", detail: "the card is paused" } }, { ...entry(2), waiting: { reason: "behind_head", detail: "waiting behind EXA-1" } }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-2/ }), { button: 0, ctrlKey: false });
  expect(await screen.findByRole("region", { name: "Ready to start" })).toBeTruthy();
  expect(screen.queryByText(/waiting behind/)).toBeNull();
});
it("shows nothing to start and the waiting count", async () => {
  state.queues = [{ ...entry(1, 1, null), waiting: { reason: "auto_skipped", detail: "the card is paused" } }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: nothing to start, 1 waiting" }), { button: 0, ctrlKey: false });
  expect(await screen.findByText(/Every card waits/)).toBeTruthy();
});
it("shows an empty queue without a waiting count", async () => {
  state.queues = [];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: empty" }), { button: 0, ctrlKey: false });
  expect(await screen.findByText("Queue is empty")).toBeTruthy();
});
it("formats the first limit reason", async () => {
  state.queues = [{ ...entry(2, 2, null), waiting: { reason: "project_limit", detail: "project active-card limit: 7 of 7 slots in use" } }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-2/ }), { button: 0, ctrlKey: false });
  expect(await screen.findByText("Next. Waits for a free place: 7 of 7 taken")).toBeTruthy();
});
it("moves to the adjacent member of its group using that card's underlying rank", async () => {
  state.queues = [entry(1, 1, null), { ...entry(2, 2, null), waiting: { reason: "auto_skipped", detail: "the card is paused" } }, entry(3, 3, null)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next/ }), { button: 0, ctrlKey: false });
  const item = await screen.findByRole("menuitem", { name: /EXA-3/ });
  fireEvent.keyDown(item, { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task3", position: 1, actor: "owner" }]));
  fireEvent.click(screen.getByRole("button", { name: "Remove EXA-2 from the queue" }));
  await waitFor(() => expect(state.calls).toContainEqual(["queueRemove", { taskId: "task2", actor: "owner" }]));
});
it("only allows dragging onto a card in the same group", async () => {
  state.queues = [entry(1, 1, null), { ...entry(2, 2, null), waiting: { reason: "auto_skipped", detail: "the card is paused" } }, entry(3, 3, null)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next/ }), { button: 0, ctrlKey: false });
  const row = async (n: number) => (await screen.findByRole("menuitem", { name: new RegExp(`EXA-${n}`) })).closest("[draggable]")!;
  const transfer = { effectAllowed: "move", setData: () => {}, getData: () => "" };
  fireEvent.dragStart(await row(3), { dataTransfer: transfer });
  fireEvent.drop(await row(2), { dataTransfer: transfer });
  expect(state.calls).toHaveLength(0);
  fireEvent.dragStart(await row(3), { dataTransfer: transfer });
  fireEvent.drop(await row(1), { dataTransfer: transfer });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task3", position: 1, actor: "owner" }]));
});

it("reads the project's one queue and opens a card, closing the menu", async () => {
  state.queues = [entry(1)];
  render(<QueueMenu projectId="proj_example" />);
  const call = vi.fn(async () => ({ entries: [] }));
  await state.reads[0][0]({ call });
  expect(call).toHaveBeenCalledWith("projectQueueList", { projectId: "proj_example" });
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: next EXA-1 Card 1" }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name: /EXA-1 · Card 1/ }));
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-1" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});
it("exposes an initial read error and retries on opening", async () => {
  state.error = "Read failed";
  const { rerender } = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: unavailable" }), { button: 0, ctrlKey: false });
  expect((await screen.findByRole("alert")).textContent).toBe("Read failed");
  expect(state.refresh).toHaveBeenCalledOnce();
  state.error = "";
  state.queues = [entry(1, 1, null)];
  rerender(<QueueMenu projectId="proj_example" />);
  expect(await screen.findByRole("menuitem", { name: /EXA-1 · Card 1/ })).toBeTruthy();
});
it("restores focus after keyboard move and removal", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-1/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const item = (key: string) => within(menu).getByRole("menuitem", { name: new RegExp(key) });
  item("EXA-3").focus();
  fireEvent.keyDown(item("EXA-3"), { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(2));
  state.queues = [entry(1), entry(3, 2), entry(2, 3)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-3"));
  fireEvent.keyDown(item("EXA-3"), { key: "Delete" });
  await waitFor(() => expect(state.calls).toContainEqual(["queueRemove", { taskId: "task3", actor: "owner" }]));
  state.queues = [entry(1), entry(2, 2)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-2"));
  expect(item("EXA-2").getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown Delete");
});
it("does not move focus after a refused keyboard move", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-1/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const item = (key: string) => within(menu).getByRole("menuitem", { name: new RegExp(key) });
  state.failure = true;
  item("EXA-3").focus();
  fireEvent.keyDown(item("EXA-3"), { key: "ArrowUp", altKey: true });
  expect(await within(menu).findByRole("alert")).toBeTruthy();
  item("EXA-1").focus();
  // A later refresh (tasks:changed) brings new data while the menu is open.
  state.queues = [entry(1), entry(2), entry(3)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-1"));
});
it("restores focus only after the removal completes, not on a refresh while it is pending", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-1/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const item = (key: string) => within(menu).getByRole("menuitem", { name: new RegExp(key) });
  let release!: () => void;
  state.gate = new Promise((resolve) => { release = resolve; });
  item("EXA-2").focus();
  fireEvent.keyDown(item("EXA-2"), { key: "Delete" });
  // An unrelated refresh lands while the removal is pending.
  state.queues = [entry(1), entry(2), entry(3)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-2"));
  release(); state.gate = null;
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(2));
  // A read that started before the removal resolves after it, still with the removed card.
  state.queues = [entry(1), entry(2), entry(3)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-2"));
  state.queues = [entry(1), entry(3, 2)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-3"));
});
it("keeps Radix arrow navigation and Enter selection", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const items = within(menu).getAllByRole("menuitem");
  items[0]!.focus();
  fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement).toBe(items[1]));
  items[2]!.focus();
  fireEvent.keyDown(items[2]!, { key: "ArrowDown", altKey: true });
  expect(state.calls).toHaveLength(0);
  items.forEach((item) => expect(item.getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown Delete"));
  fireEvent.keyDown(items[2]!, { key: "Enter" });
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-3" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});
