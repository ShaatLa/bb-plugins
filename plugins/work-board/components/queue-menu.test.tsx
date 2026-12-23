// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QueueMenu } from "./queue-menu";
const state = vi.hoisted(() => ({ queues: [] as any[] | undefined, calls: [] as any[], failure: false, error: "", refresh: vi.fn(), go: vi.fn(), gate: null as Promise<void> | null, reads: [] as any[] }));
const sdk = { threads: { get: async ({ threadId }: { threadId: string }) => ({ title: threadId }), list: async () => [] } };
vi.mock("@get-bb/plugin-sdk/app", async (actual) => ({ ...await actual<object>(), useSdk: () => sdk, useRealtime: () => {}, experimental_useAppPanel: () => ({ getTabs: () => ({ open: false, selectedKey: null, tabs: [] }) }) }));
vi.mock("../shell/data", () => ({
  useTasksQuery: (read: (client: unknown) => Promise<unknown>, _events: unknown, deps: unknown) => { state.reads.push([read, deps]); return { data: state.queues, error: state.error, refresh: state.refresh }; },
  useTasksRpc: () => ({ call: async (method: string, input: unknown) => { state.calls.push([method, input]); if (state.gate) await state.gate; if (state.failure) throw new Error("Order refused"); } }),
}));
vi.mock("../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));
vi.mock("../shell/task-statuses", () => ({ useTaskStatuses: () => ({ label: (status: string) => new Map([["todo", "Ready to start"], ["in_progress", "Building"], ["in_testing", "Verifying"]]).get(status) ?? status, icon: () => undefined, color: () => undefined }) }));
const entry = (n: number, position = n, threadId: string | null = "thr_example") => ({ taskId: `task${n}`, key: `EXA-${n}`, title: `Card ${n}`, status: "todo", position, threadId });
afterEach(() => { cleanup(); state.queues = []; state.calls = []; state.failure = false; state.error = ""; state.refresh.mockReset(); state.go.mockReset(); state.gate = null; state.reads = []; });
it("reads the project's one queue and opens a card, closing the menu", async () => {
  state.queues = [entry(1)];
  render(<QueueMenu projectId="proj_example" />);
  const call = vi.fn(async () => ({ entries: [] }));
  await state.reads[0][0]({ call });
  expect(call).toHaveBeenCalledWith("projectQueueList", { projectId: "proj_example" });
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: current EXA-1 Card 1" }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name: /EXA-1 · Card 1/ }));
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-1" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});
it("keeps the trigger visible from loading to an empty queue and shows new entries", async () => {
  state.queues = undefined;
  const { rerender } = render(<QueueMenu projectId="proj_example" />);
  const trigger = screen.getByRole("button", { name: "Queue: loading…" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  expect((await screen.findByRole("status")).textContent).toMatch(/loading/i);
  state.queues = [];
  rerender(<QueueMenu projectId="proj_example" />);
  expect(trigger.getAttribute("aria-label")).toBe("Queue: empty");
  expect(screen.getByRole("status").textContent).toMatch(/empty/i);
  state.queues = [entry(1)];
  rerender(<QueueMenu projectId="proj_example" />);
  expect(await screen.findByRole("menuitem", { name: /EXA-1 · Card 1/ })).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});
it("exposes an initial read error and retries on opening", async () => {
  state.error = "Read failed";
  const { rerender } = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: unavailable" }), { button: 0, ctrlKey: false });
  expect((await screen.findByRole("alert")).textContent).toBe("Read failed");
  expect(state.refresh).toHaveBeenCalledOnce();
  state.error = "";
  state.queues = [entry(1, 1, "thr_retry")];
  rerender(<QueueMenu projectId="proj_example" />);
  expect(await screen.findByRole("menuitem", { name: /EXA-1 · Card 1/ })).toBeTruthy();
});
it("shows the first waiting card and how many more cards the one list holds", () => {
  state.queues = [entry(1, 1, "thr_first"), entry(2, 2, "thr_first"), entry(3, 3, "thr_second")];
  render(<QueueMenu projectId="proj_example" />);
  expect(screen.getByRole("button", { name: "Queue: next EXA-2 Card 2, 2 more cards" })).toBeTruthy();
  state.queues = [entry(1, 1, "thr_first"), entry(2, 2, "thr_first")];
  cleanup();
  render(<QueueMenu projectId="proj_example" />);
  expect(screen.getByRole("button", { name: "Queue: next EXA-2 Card 2, 1 more cards" }).textContent).toContain("EXA-2 · Card 2");
  expect(screen.getByText("+1")).toBeTruthy();
});
it("shows every lead's cards as one numbered list with a lead label on each card", async () => {
  state.queues = [entry(1, 1, "thr_first"), entry(2, 2, "thr_second"), entry(3, 3, "thr_first"), entry(4, 4, null)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue:/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  expect(menu.querySelectorAll("section")).toHaveLength(1);
  expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.slice(0, 5))).toEqual(["EXA-1", "EXA-2", "EXA-3", "EXA-4"]);
  const row = (n: number) => within(menu).getByRole("menuitem", { name: new RegExp(`EXA-${n}`) });
  expect(await within(row(1)).findByText("thr_first · idle")).toBeTruthy();
  expect(await within(row(2)).findByText("thr_second · idle")).toBeTruthy();
  expect(within(row(3)).getByText("thr_first · idle")).toBeTruthy();
  expect(within(row(4)).getByText("No lead")).toBeTruthy();
  // Each lead's first card is its current one, whatever its place; every row keeps its project-wide rank, which move and keyboard reorder use.
  expect(menu.querySelectorAll('[data-icon="Play"]')).toHaveLength(2);
  for (const rank of ["1", "2", "3", "4"]) expect(within(menu).getByText(rank)).toBeTruthy();
  expect(row(1).parentElement!.querySelector('[data-icon="Play"]')).toBeTruthy();
  expect(row(3).parentElement!.querySelector('[data-icon="Play"]')).toBeNull();
});
it("moves, removes, and reports refused moves", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: next EXA-2 Card 2, 2 more cards" }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const item = within(menu).getByRole("menuitem", { name: /EXA-3/ });
  fireEvent.keyDown(item, { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task3", position: 2, actor: "owner" }]));
  fireEvent.click(within(menu).getByRole("button", { name: "Remove EXA-1 from the queue" }));
  await waitFor(() => expect(state.calls).toContainEqual(["queueRemove", { taskId: "task1", actor: "owner" }]));
  state.failure = true;
  fireEvent.keyDown(item, { key: "ArrowUp", altKey: true });
  expect((await within(menu).findByRole("alert")).textContent).toContain("Order refused");
  expect(screen.getByRole("menu")).toBeTruthy();
});
it("drags a card across lead boundaries to the project-wide rank of the card it is dropped on", async () => {
  state.queues = [entry(1, 1, "thr_first"), entry(2, 2, "thr_second"), entry(3, 3, "thr_first"), entry(4, 4, null)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue:/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const row = (n: number) => within(menu).getByRole("menuitem", { name: new RegExp(`EXA-${n}`) }).closest("[draggable]")!;
  const transfer = { effectAllowed: "" };
  fireEvent.dragStart(row(4), { dataTransfer: transfer });
  expect(row(4).getAttribute("data-state")).toBe("dragging");
  fireEvent.dragOver(row(2), { dataTransfer: transfer });
  expect(row(2).getAttribute("data-state")).toBe("drop-before");
  fireEvent.drop(row(2), { dataTransfer: transfer });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task4", position: 2, actor: "owner" }]));
  fireEvent.dragStart(row(1), { dataTransfer: transfer });
  fireEvent.dragOver(row(3), { dataTransfer: transfer });
  expect(row(3).getAttribute("data-state")).toBe("drop-after");
  fireEvent.drop(row(3), { dataTransfer: transfer });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task1", position: 3, actor: "owner" }]));
  // Dropping a card on itself changes nothing.
  const before = state.calls.length;
  fireEvent.dragStart(row(2), { dataTransfer: transfer });
  fireEvent.dragOver(row(2), { dataTransfer: transfer });
  fireEvent.drop(row(2), { dataTransfer: transfer });
  expect(state.calls).toHaveLength(before);
  expect(screen.getByRole("menu")).toBeTruthy();
});
it("restores focus after keyboard move and removal", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-2/ }), { button: 0, ctrlKey: false });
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
it("moves a card with the keyboard across another lead's card", async () => {
  state.queues = [entry(1, 1, "thr_first"), entry(2, 2, "thr_second"), entry(3, 3, "thr_first")];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue:/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  fireEvent.keyDown(within(menu).getByRole("menuitem", { name: /EXA-3/ }), { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task3", position: 2, actor: "owner" }]));
  // The first card cannot move up and the last cannot move down.
  fireEvent.keyDown(within(menu).getByRole("menuitem", { name: /EXA-1/ }), { key: "ArrowUp", altKey: true });
  fireEvent.keyDown(within(menu).getByRole("menuitem", { name: /EXA-3/ }), { key: "ArrowDown", altKey: true });
  expect(state.calls).toHaveLength(1);
});
it("does not move focus after a refused keyboard move", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-2/ }), { button: 0, ctrlKey: false });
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
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-2/ }), { button: 0, ctrlKey: false });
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
it("shows the current icon and next card label", () => {
  state.queues = [entry(1)];
  const view = render(<QueueMenu projectId="proj_example" />);
  expect(screen.getByText("Queue")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Queue: current EXA-1 Card 1" }).querySelector('[data-icon="Play"]')).toBeTruthy();
  state.queues = [entry(1), entry(2)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(screen.getByRole("button", { name: "Queue: next EXA-2 Card 2, 1 more cards" }).textContent).toContain("EXA-2 · Card 2");
});
it("renders numbered rows and trash actions", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  expect(menu.querySelector('[data-icon="Play"]')).toBeTruthy();
  expect(within(menu).getByText("2")).toBeTruthy();
  expect(within(menu).getByText("3")).toBeTruthy();
  for (let n = 1; n <= 3; n++) {
    const button = within(menu).getByRole("button", { name: `Remove EXA-${n} from the queue` });
    expect(button.querySelector('[data-icon="Trash2"]')).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(state.calls).toContainEqual(["queueRemove", { taskId: `task${n}`, actor: "owner" }]));
  }
  expect(menu.textContent).not.toMatch(/[↑↓×]/);
});
it("drops upward and reports refusal without changing order", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const row = (n: number) => within(menu).getByRole("menuitem", { name: new RegExp(`EXA-${n}`) }).closest("[draggable]")!;
  const transfer = { effectAllowed: "" };
  fireEvent.dragStart(row(3), { dataTransfer: transfer });
  fireEvent.dragOver(row(1), { dataTransfer: transfer });
  fireEvent.drop(row(1), { dataTransfer: transfer });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task3", position: 1, actor: "owner" }]));
  state.failure = true;
  fireEvent.dragStart(row(3), { dataTransfer: transfer });
  fireEvent.dragOver(row(1), { dataTransfer: transfer });
  fireEvent.drop(row(1), { dataTransfer: transfer });
  expect((await within(menu).findByRole("alert")).textContent).toContain("Order refused");
  expect(within(menu).getAllByRole("menuitem").map((e) => e.textContent?.slice(0, 5))).toEqual(["EXA-1", "EXA-2", "EXA-3"]);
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

it("shows project status labels and icons for the queued card and every blocker", async () => {
  state.queues = [{
    ...entry(1, 1, null),
    waiting: {
      detail: "blocked by EXA-2 (in_progress), EXA-3 (in_testing)",
      blockers: [{ key: "EXA-2", status: "in_progress" }, { key: "EXA-3", status: "in_testing" }],
    },
  }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: next EXA-1 Card 1" }), { button: 0, ctrlKey: false });
  const row = await screen.findByRole("menuitem", { name: /EXA-1/ });
  expect(within(row).getByText("Ready to start")).toBeTruthy();
  expect(within(row).getByText("EXA-2 · Building")).toBeTruthy();
  expect(within(row).getByText("EXA-3 · Verifying")).toBeTruthy();
  expect(Array.from(row.querySelectorAll("[data-status-icon]"), (icon) => icon.getAttribute("data-status-icon"))).toEqual(["todo", "in_progress", "in_testing"]);
  expect(row.textContent).not.toContain("(in_progress)");
});
