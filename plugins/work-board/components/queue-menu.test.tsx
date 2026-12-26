// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
const paused = { reason: "auto_skipped", detail: "not started automatically: the card is paused" };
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
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: nothing to start, 5 waiting" }), { button: 0, ctrlKey: false });
  const ready = await screen.findByRole("region", { name: "Ready to start" });
  const waiting = screen.getByRole("region", { name: "Waiting" });
  expect(within(ready).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([expect.stringContaining("EXA-4"), expect.stringContaining("EXA-5")]);
  expect(within(ready).getByText("1")).toBeTruthy();
  expect(within(ready).getAllByText("2")).toHaveLength(2);
  expect(within(ready).getByText(/^Start refused/)).toBeTruthy();
  expect(within(ready).queryByText(/waits behind/i)).toBeNull();
  expect(within(waiting).getAllByRole("menuitem")).toHaveLength(3);
  expect(within(waiting).getByText(/EXA-9/)).toBeTruthy();
  expect(within(waiting).getByText(/card is paused/)).toBeTruthy();
  expect(within(waiting).getByText(/^Waits for your answer/)).toBeTruthy();
  expect(within(waiting).getAllByText(/ · Takes place 1 when free$/)).toHaveLength(3);
  expect(within(waiting).queryByText("No lead")).toBeNull();
});
it("does not show a behind-head reason for the first ready unassigned card", async () => {
  state.queues = [{ ...entry(1), waiting: { reason: "auto_skipped", detail: "the card is paused" } }, { ...entry(2), waiting: { reason: "behind_head", detail: "waiting behind EXA-1" } }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: nothing to start, 2 waiting" }), { button: 0, ctrlKey: false });
  expect(await screen.findByRole("region", { name: "Ready to start" })).toBeTruthy();
  expect(screen.queryByText(/waits behind/i)).toBeNull();
});
it("shows nothing to start and the waiting count", async () => {
  state.queues = [{ ...entry(1, 1, null), waiting: { reason: "auto_skipped", detail: "the card is paused" } }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: nothing to start, 1 waiting" }), { button: 0, ctrlKey: false });
  expect(await screen.findByText(/Every card waits/)).toBeTruthy();
});
it.each(["auto_refused", "auto_retry_wait"])("names no next card when the only card is held (%s)", (reason) => {
  state.queues = [{ ...entry(1), waiting: { reason, detail: "automatic start refused: example" } }];
  render(<QueueMenu projectId="proj_example" />);
  expect(screen.getByRole("button", { name: "Queue: nothing to start, 1 waiting" })).toBeTruthy();
});
it("keeps the waiting count truncatable and the ready count separate while exposing the full queue description", () => {
  state.queues = Array.from({ length: 5 }, (_, i) => ({ ...entry(i + 1), waiting: { reason: "auto_skipped", detail: "the card is paused" } }));
  const view = render(<QueueMenu projectId="proj_example" />);
  const waitingButton = screen.getByRole("button", { name: "Queue: nothing to start, 5 waiting" });
  const waitingCount = within(waitingButton).getByText("5 waiting");
  expect(waitingCount.parentElement?.className).toContain("truncate");
  expect(waitingCount.parentElement?.className).toContain("min-w-0");
  state.queues = [entry(1), entry(2)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  const readyButton = screen.getByRole("button", { name: "Queue: next EXA-1 Card 1, 1 more cards" });
  const readyCount = within(readyButton).getByText("+1");
  expect(readyCount.className).toContain("shrink-0");
  expect(readyCount.parentElement).toBe(readyButton);
});
it("shows an empty queue without a waiting count", async () => {
  state.queues = [];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: empty" }), { button: 0, ctrlKey: false });
  expect(await screen.findByText("Queue is empty")).toBeTruthy();
});
it("formats the first limit reason", async () => {
  state.queues = [{ ...entry(2, 2, null), next: true, waiting: { reason: "project_limit", detail: "project active-card limit: 7 of 7 slots in use" } }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next EXA-2/ }), { button: 0, ctrlKey: false });
  expect(await screen.findByText("Next. Waits for a free place: 7 of 7 taken")).toBeTruthy();
});
it("tags urgent cards, names the next one in the trigger and keeps a capped card among the waiting", async () => {
  const capped = { reason: "project_limit", cap: true, detail: "project started-card cap: 14 of 14 started (2× limit; 5 on date pause not counted)" };
  const full = { reason: "project_limit", detail: "project active-card limit: 7 of 7 slots in use" };
  state.queues = [{ ...entry(1, 1, null), waiting: capped }, { ...entry(2, 2, null), waiting: { reason: "behind_head", detail: "waiting behind EXA-3" } }, { ...entry(3, 3, null), urgent: true, next: true, waiting: { ...full, detail: `${full.detail} (Urgent — takes the next free place)` } }];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Queue: next EXA-3 Card 3, 2 more cards" }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  expect(order(menu)).toEqual(["EXA-2", "EXA-3"]);
  expect(order(menu, "Waiting")).toEqual(["EXA-1"]);
  const cap = within(menu).getByText(/^Waits for a card to finish: 14 of 14 started \(2× limit; 5 on date pause not counted\)/);
  expect(cap.parentElement!.parentElement!.className).toMatch(/\btext-warning\b/);
  expect(within(menu).getByText("Next. Waits for a free place: 7 of 7 taken (Urgent — takes the next free place)")).toBeTruthy();
  expect(within(menu).getAllByText("Urgent")).toHaveLength(1);
});
it("sets each status apart under its title, with an icon and a color for a refusal and an owner answer", async () => {
  state.queues = [
    { ...entry(1), waiting: { reason: "auto_refused", detail: "automatic start refused: example" } },
    { ...entry(2), waiting: { reason: "auto_skipped", detail: "not started automatically: the card waits for an owner decision" } },
    { ...entry(3), waiting: paused },
  ];
  render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue:/ }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  const status = (text: RegExp) => within(menu).getByText(text).parentElement!.parentElement!;
  for (const [text, icon, tone] of [[/^Start refused/, "bad", "text-destructive"], [/^Waits for your answer/, "ask", "text-warning"], [/^The card is paused/, "wait", "text-muted-foreground"]] as const) {
    expect(status(text).querySelector("svg")!.getAttribute("data-reason-icon")).toBe(icon);
    expect(status(text).className).toContain(tone);
    expect(status(text).className).toContain("text-[11px]");
  }
  expect(within(menu).getByText("EXA-1 · Card 1").className).toContain("font-medium");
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
const openQueue = async () => {
  const view = render(<QueueMenu projectId="proj_example" />);
  fireEvent.pointerDown(screen.getByRole("button", { name: /Queue: next/ }), { button: 0, ctrlKey: false });
  return { view, menu: await screen.findByRole("menu") };
};
const order = (menu: HTMLElement, region = "Ready to start") => within(within(menu).getByRole("region", { name: region })).getAllByRole("menuitem").map((item) => item.textContent!.match(/EXA-\d+/)![0]);
/** Drags a ready row by its handle onto the place of another; jsdom has no layout, so each row is 40px tall in DOM order. */
async function drag(menu: HTMLElement, from: number, to: number, releaseOver?: Element, past = 0) {
  const rows = Array.from(menu.querySelectorAll("[data-handle]"), (handle) => handle.parentElement!);
  rows.forEach((row, index) => { row.getBoundingClientRect = () => ({ top: index * 40, bottom: index * 40 + 40, height: 40, left: 0, right: 200, width: 200, x: 0, y: index * 40, toJSON: () => ({}) }); });
  const handle = within(menu).getByRole("button", { name: `Reorder EXA-${from}` });
  const source = rows.indexOf(handle.parentElement!) * 40, target = rows.indexOf(within(menu).getByRole("button", { name: `Reorder EXA-${to}` }).parentElement!) * 40;
  fireEvent.pointerDown(handle, { button: 0, isPrimary: true, clientX: 5, clientY: source + 10 });
  fireEvent.pointerMove(document, { isPrimary: true, clientX: 5, clientY: source + 20 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  fireEvent.pointerMove(document, { isPrimary: true, clientX: 5, clientY: target + 10 + past });
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  fireEvent.pointerUp(releaseOver ?? handle, { isPrimary: true, clientX: 5, clientY: target + 10 + past });
}
it("gives a waiting card no icon and no way to reorder it, and says which number it takes when free", async () => {
  state.queues = [entry(1), { ...entry(2), waiting: paused }, entry(3), { ...entry(4), waiting: paused }, { ...entry(5), waiting: paused }];
  const { menu } = await openQueue();
  const waiting = within(menu).getByRole("region", { name: "Waiting" });
  const items = within(waiting).getAllByRole("menuitem");
  expect(items.map((item) => item.textContent!.match(/Takes place (\d+) when free/)![1])).toEqual(["2", "3", "3"]);
  expect(waiting.querySelector("[data-handle], [draggable], svg[data-icon-root]")).toBeNull();
  expect(within(waiting).queryByRole("button", { name: /Reorder/ })).toBeNull();
  expect(within(waiting).queryByText(/keeps its place/)).toBeNull();
  for (const item of items) { expect(item.getAttribute("aria-keyshortcuts")).toBe("Delete"); fireEvent.keyDown(item, { key: "ArrowUp", altKey: true }); fireEvent.keyDown(item, { key: "ArrowDown", altKey: true }); }
  expect(state.calls).toHaveLength(0);
  fireEvent.keyDown(items[0]!, { key: "Delete" });
  fireEvent.click(within(waiting).getByRole("button", { name: "Remove EXA-4 from the queue" }));
  await waitFor(() => expect(state.calls).toEqual([["queueRemove", { taskId: "task2", actor: "owner" }], ["queueRemove", { taskId: "task4", actor: "owner" }]]));
  fireEvent.click(items[2]!);
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-5" });
});
it("drags a ready card by its handle and keeps the dropped order until the server's read shows it", async () => {
  state.queues = [entry(1), { ...entry(2), waiting: paused }, entry(3), entry(4)];
  const { view, menu } = await openQueue();
  await drag(menu, 1, 4, within(menu).getByRole("menuitem", { name: /EXA-3 · Card 3/ }));
  expect(order(menu)).toEqual(["EXA-3", "EXA-4", "EXA-1"]);
  expect(state.calls).toEqual([["queueMove", { taskId: "task1", position: 4, actor: "owner" }]]);
  // The release that ended the drag picked no card.
  expect(state.go).not.toHaveBeenCalled();
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(2));
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(order(menu)).toEqual(["EXA-3", "EXA-4", "EXA-1"]);
  state.queues = [{ ...entry(2, 1), waiting: paused }, entry(3, 2), entry(4, 3), entry(1, 4)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(order(menu)).toEqual(["EXA-3", "EXA-4", "EXA-1"]);
  // The read replaced the dropped order: a later one is shown as it is.
  state.queues = [entry(1), entry(3, 2)];
  view.rerender(<QueueMenu projectId="proj_example" />);
  expect(order(menu)).toEqual(["EXA-1", "EXA-3"]);
});
it("drops a card dragged past the ready group at its end", async () => {
  state.queues = [entry(1), entry(2), entry(3), { ...entry(4), waiting: paused }];
  const { menu } = await openQueue();
  // Far below the last ready row, over the Waiting group.
  await drag(menu, 1, 3, undefined, 300);
  expect(state.calls).toEqual([["queueMove", { taskId: "task1", position: 3, actor: "owner" }]]);
});
it("puts the order back with the server's error when it refuses the move", async () => {
  state.queues = [entry(1), entry(2)];
  state.failure = true;
  let release!: () => void;
  state.gate = new Promise((resolve) => { release = resolve; });
  const { menu } = await openQueue();
  await drag(menu, 2, 1);
  expect(order(menu)).toEqual(["EXA-2", "EXA-1"]);
  release();
  expect((await within(menu).findByRole("alert")).textContent).toBe("Order refused");
  expect(order(menu)).toEqual(["EXA-1", "EXA-2"]);
});
it("reaches a handle with keys from the Queue button, moves the card and keeps the focus there", async () => {
  state.queues = [entry(1), { ...entry(2), waiting: paused }, entry(3)];
  render(<QueueMenu projectId="proj_example" />);
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  screen.getByRole("button", { name: /Queue: next/ }).focus();
  press("Enter");
  const menu = await screen.findByRole("menu");
  const item = (key: string) => within(menu).getByRole("menuitem", { name: new RegExp(`${key} ·`) });
  const handle = () => within(menu).getByRole("button", { name: "Reorder EXA-3" });
  await waitFor(() => expect(document.activeElement).toBe(item("EXA-1")));
  press("ArrowDown");
  await waitFor(() => expect(document.activeElement).toBe(item("EXA-3")));
  press("ArrowLeft");
  expect(document.activeElement).toBe(handle());
  press("ArrowUp");
  expect(order(menu)).toEqual(["EXA-3", "EXA-1"]);
  expect(document.activeElement).toBe(handle());
  await waitFor(() => expect(state.calls).toEqual([["queueMove", { taskId: "task3", position: 1, actor: "owner" }]]));
  press("ArrowRight");
  expect(document.activeElement).toBe(item("EXA-3"));
});
it("gives the only ready card no handle", async () => {
  state.queues = [entry(1), { ...entry(2), waiting: paused }];
  const { menu } = await openQueue();
  expect(within(menu).queryByRole("button", { name: /Reorder/ })).toBeNull();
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
  expect(item("EXA-2").getAttribute("aria-keyshortcuts")).toBe("ArrowLeft Alt+ArrowUp Alt+ArrowDown Delete");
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
  items.forEach((item) => expect(item.getAttribute("aria-keyshortcuts")).toBe("ArrowLeft Alt+ArrowUp Alt+ArrowDown Delete"));
  fireEvent.keyDown(items[2]!, { key: "Enter" });
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-3" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
});
