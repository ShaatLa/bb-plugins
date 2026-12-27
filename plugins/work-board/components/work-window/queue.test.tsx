// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkWindow } from "./index";
const state = vi.hoisted(() => ({ queues: [] as any[] | undefined, calls: [] as any[], failure: false, error: "", refresh: vi.fn(), go: vi.fn(), gate: null as Promise<void> | null, reads: [] as any[], returning: [] as any[] }));
const sdk = { threads: { get: async ({ threadId }: { threadId: string }) => ({ title: threadId }), list: async () => [] } };
vi.mock("@get-bb/plugin-sdk/app", async (actual) => ({ ...await actual<object>(), useSdk: () => sdk, useRealtime: () => {} }));
vi.mock("../../shell/data", () => ({
  useTasksQuery: (read: (client: unknown) => unknown, _events: unknown, deps: unknown) => {
    // The window reads the limit and the queue: the read names itself by the method it calls.
    if (read({ call: (method: string) => method }) === "getActiveCardLimit") return { data: limit, error: "", refresh: async () => {} };
    state.reads.push([read, deps]);
    return { data: state.queues && { entries: state.queues, returning: state.returning }, error: state.error, refresh: state.refresh };
  },
  useTasksRpc: () => ({ call: async (method: string, input: unknown) => { state.calls.push([method, input]); if (state.gate) await state.gate; if (state.failure) throw new Error("Order refused"); } }),
}));
vi.mock("../../shell/routes", () => ({ useTasksNavigation: () => ({ go: state.go }) }));
vi.mock("../../shell/task-statuses", () => ({ useTaskStatuses: () => ({ label: (status: string) => new Map([["todo", "Ready to start"], ["in_progress", "Building"], ["in_testing", "Verifying"]]).get(status) ?? status, icon: () => undefined, color: () => undefined }) }));
const limit = { count: 4, limit: 4, overLimit: false, pending: 0, verified: true, revision: 1, unresolved: [], gateAttempts: [], enablement: { allowed: true }, auto: { enabled: false, min: null, max: null, slotsCut: 0, check: null }, startCap: { started: 5, cap: 8, datePaused: 0 }, holders: [] };
const entry = (n: number, position = n, threadId: string | null = null) => ({ taskId: `task${n}`, key: `EXA-${n}`, title: `Card ${n}`, status: "todo", position, threadId });
const paused = { reason: "auto_skipped", detail: "not started automatically: the card is paused" };
afterEach(async () => {
  cleanup(); state.queues = []; state.calls = []; state.failure = false; state.error = ""; state.refresh.mockReset(); state.go.mockReset(); state.gate = null; state.reads = []; state.returning = [];
  // @dnd-kit swallows clicks for 50ms after a drag.
  await new Promise((resolve) => setTimeout(resolve, 60));
});
/** Marks the card the server names as the one to take the next free place. */
const next = <T,>(card: T) => ({ ...card, next: true as const });
const trigger = (name: string | RegExp = /^Active cards/) => screen.getByRole("button", { name });
const open = async (name?: string | RegExp) => { fireEvent.click(trigger(name)); return screen.findByRole("dialog"); };
const cards = (within_: HTMLElement) => Array.from(within_.querySelectorAll<HTMLElement>("[data-card]"));
const card = (menu: HTMLElement, key: string) => cards(menu).find((node) => node.textContent!.startsWith(`${key} `))!;
it("separates skipped cards and numbers eligible cards in queue order", async () => {
  state.queues = [
    { ...entry(1, 1, null), waiting: { reason: "blocked", detail: "blocked by EXA-9", blockers: [{ key: "EXA-9", status: "in_progress" }] } },
    { ...entry(2, 2, null), waiting: { reason: "auto_skipped", detail: "not started automatically: the card is paused" } },
    { ...entry(3, 3, null), waiting: { reason: "auto_skipped", detail: "not started automatically: the card waits for a decision" } },
    { ...entry(4, 4, null), waiting: { reason: "auto_refused", detail: "automatic start refused: example" } },
    { ...entry(5, 5, null), waiting: { reason: "behind_head", detail: "waiting behind EXA-4" } },
  ];
  render(<WorkWindow projectId="proj_example" />);
  await open("Active cards 4 of 4, 5 waiting");
  const ready = screen.getByRole("region", { name: "Ready to start" });
  const waiting = screen.getByRole("region", { name: "Waiting" });
  expect(cards(ready).map((item) => item.textContent)).toEqual(["EXA-4 Card 4", "EXA-5 Card 5"]);
  expect(within(ready).getByText("1")).toBeTruthy();
  expect(within(ready).getAllByText("2")).toHaveLength(2);
  expect(within(ready).getByText(/^Start refused/)).toBeTruthy();
  expect(within(ready).queryByText(/waits behind/i)).toBeNull();
  expect(cards(waiting)).toHaveLength(3);
  expect(within(waiting).getByText(/EXA-9/)).toBeTruthy();
  expect(within(waiting).getByText(/card is paused/)).toBeTruthy();
  expect(within(waiting).getByText(/^Waits for your answer/)).toBeTruthy();
  expect(within(waiting).getAllByText(/ · Takes place 1 when free$/)).toHaveLength(3);
  expect(within(waiting).queryByText("No lead")).toBeNull();
});
it("does not show a behind-head reason for the first ready unassigned card", async () => {
  state.queues = [{ ...entry(1), waiting: { reason: "auto_skipped", detail: "the card is paused" } }, { ...entry(2), waiting: { reason: "behind_head", detail: "waiting behind EXA-1" } }];
  render(<WorkWindow projectId="proj_example" />);
  await open("Active cards 4 of 4, 2 waiting");
  expect(screen.getByRole("region", { name: "Ready to start" })).toBeTruthy();
  expect(screen.queryByText(/waits behind/i)).toBeNull();
});
it("says every card waits when none is ready", async () => {
  state.queues = [{ ...entry(1, 1, null), waiting: { reason: "auto_skipped", detail: "the card is paused" } }];
  render(<WorkWindow projectId="proj_example" />);
  await open("Active cards 4 of 4, 1 waiting");
  expect(screen.getByText(/Every card waits/)).toBeTruthy();
});
it("names the next card and counts the others in the button, and never clips its values", () => {
  state.queues = [next(entry(1)), entry(2), { ...entry(3), waiting: paused }];
  render(<WorkWindow projectId="proj_example" />);
  const button = trigger("Active cards 4 of 4, next EXA-1");
  expect(button.textContent).toBe("Active4 of 4NextEXA-1+2");
  expect(button.innerHTML).not.toMatch(/truncate|overflow-hidden/);
  expect(button.parentElement!.title).toBe("Next: EXA-1 · Card 1");
});
it("shows an empty queue in the button and the window", async () => {
  state.queues = [];
  render(<WorkWindow projectId="proj_example" />);
  await open("Active cards 4 of 4, queue empty");
  expect(screen.getByText("Queue is empty")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "Returning" })).toBeNull();
});
it("lists returning cards above the ready ones with why each is back, and marks the next one there", async () => {
  state.returning = [next({ taskId: "task9", key: "EXA-9", title: "Card 9", cause: "pause_ended", at: "2026-01-02T03:04:05.000Z" }), { taskId: "task8", key: "EXA-8", title: "Card 8", cause: "background_ended", at: "2026-01-02T03:04:05.000Z", urgent: true }];
  state.queues = [entry(1), { ...entry(8, 2), waiting: paused }];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open("Active cards 4 of 4, next EXA-9");
  expect(trigger("Active cards 4 of 4, next EXA-9").textContent).toBe("Active4 of 4NextEXA-9+2");
  expect(within(menu).getAllByRole("region").map((region) => region.getAttribute("aria-label"))).toEqual(["Active", "Returning", "Ready to start", "Waiting"]);
  const returning = within(menu).getByRole("region", { name: "Returning" });
  expect(cards(returning).map((item) => item.textContent)).toEqual(["EXA-9 Card 9", "EXA-8 Card 8"]);
  expect(within(returning).getByText(/^Pause ended at /)).toBeTruthy();
  expect(within(returning).getByText(/^Background run ended at /)).toBeTruthy();
  expect(within(card(returning, "EXA-9").closest<HTMLElement>("[data-row]")!).getByText("Next")).toBeTruthy();
  // A queued card that is back from a pause is listed once, and can still leave the queue.
  expect(order(menu, "Waiting")).toEqual([]);
  fireEvent.click(within(returning).getByRole("button", { name: "Take EXA-8 out of the queue" }));
  await waitFor(() => expect(state.calls).toEqual([["queueRemove", { taskId: "task8", actor: "owner" }]]));
});
it("marks the next card instead of saying that it waits for a free place", async () => {
  state.queues = [next({ ...entry(2, 2, null), waiting: { reason: "project_limit", detail: "project active-card limit: 7 of 7 slots in use" } })];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open("Active cards 4 of 4, next EXA-2");
  expect(within(menu).getByText("Next")).toBeTruthy();
  expect(within(menu).queryByText(/free place:/)).toBeNull();
});
it("tags urgent cards, names the next one in the trigger and keeps a capped card among the waiting", async () => {
  const capped = { reason: "project_limit", cap: true, detail: "project started-card cap: 14 of 14 started (2× limit; 5 on date pause not counted)" };
  const full = { reason: "project_limit", detail: "project active-card limit: 7 of 7 slots in use" };
  state.queues = [{ ...entry(1, 1, null), waiting: capped }, { ...entry(2, 2, null), waiting: { reason: "behind_head", detail: "waiting behind EXA-3" } }, next({ ...entry(3, 3, null), urgent: true, waiting: full })];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open("Active cards 4 of 4, next EXA-3");
  expect(order(menu)).toEqual(["EXA-2", "EXA-3"]);
  expect(order(menu, "Waiting")).toEqual(["EXA-1"]);
  const cap = within(menu).getByText(/^Waits for a card to finish: 14 of 14 started \(2× limit; 5 on date pause not counted\)/);
  expect(cap.parentElement!.parentElement!.className).toMatch(/\btext-warning\b/);
  expect(within(menu).getAllByText("Urgent")).toHaveLength(1);
});
it("sets each status apart under its title, with an icon and a color for a refusal and an owner answer", async () => {
  state.queues = [
    { ...entry(1), waiting: { reason: "auto_refused", detail: "automatic start refused: example" } },
    { ...entry(2), waiting: { reason: "auto_skipped", detail: "not started automatically: the card waits for an owner decision" } },
    { ...entry(3), waiting: paused },
  ];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  const status = (text: RegExp) => within(menu).getByText(text).parentElement!.parentElement!;
  for (const [text, icon, tone] of [[/^Start refused/, "bad", "text-destructive"], [/^Waits for your answer/, "ask", "text-warning"], [/^The card is paused/, "wait", "text-muted-foreground"]] as const) {
    expect(status(text).querySelector("svg")!.getAttribute("data-reason-icon")).toBe(icon);
    expect(status(text).className).toContain(tone);
    expect(status(text).className).toContain("text-[11px]");
  }
  expect(card(menu, "EXA-1").getAttribute("title")).toBe("EXA-1 · Card 1");
});
it("keeps the remove button's column in every row, centred and hidden, with no number column outside Ready to start", async () => {
  state.returning = [{ taskId: "task8", key: "EXA-8", title: "Card 8", cause: "background_ended", at: "2026-01-02T03:04:05.000Z" }];
  state.queues = [entry(1), { ...entry(8, 2), waiting: paused }, { ...entry(3), waiting: paused }];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  for (const [region, columns, titleColumn] of [["Ready to start", "grid-cols-[20px_minmax(0,1fr)_auto_20px]", "col-start-2"], ["Waiting", "grid-cols-[minmax(0,1fr)_auto_20px]", "col-start-1"], ["Returning", "grid-cols-[minmax(0,1fr)_auto_20px]", "col-start-1"]] as const) {
    const row = within(menu).getByRole("region", { name: region }).querySelector<HTMLElement>("[data-row]")!;
    expect(row.className).toContain(columns);
    expect(row.querySelector("[data-card]")!.parentElement!.className.split(" ")).toContain(titleColumn);
    const remove = within(row).getByRole("button", { name: /out of the queue/, hidden: true });
    expect(remove.title).toBe("Take out of the queue. The card stays on the board.");
    expect(remove.className.split(" ")).toEqual(expect.arrayContaining(["invisible", "group-hover/row:visible", "col-start-[-2]", "row-span-2", "self-center"]));
    expect(remove.className.split(" ")).not.toContain("hidden");
  }
});
it("moves to the adjacent member of its group using that card's underlying rank", async () => {
  state.queues = [entry(1, 1, null), { ...entry(2, 2, null), waiting: { reason: "auto_skipped", detail: "the card is paused" } }, entry(3, 3, null)];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  fireEvent.keyDown(card(menu, "EXA-3"), { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(state.calls).toContainEqual(["queueMove", { taskId: "task3", position: 1, actor: "owner" }]));
  fireEvent.click(screen.getByRole("button", { name: "Take EXA-2 out of the queue" }));
  await waitFor(() => expect(state.calls).toContainEqual(["queueRemove", { taskId: "task2", actor: "owner" }]));
});
const openQueue = async () => {
  const view = render(<WorkWindow projectId="proj_example" />);
  fireEvent.click(trigger());
  return { view, menu: await screen.findByRole("dialog") };
};
const order = (menu: HTMLElement, region = "Ready to start") => cards(within(menu).getByRole("region", { name: region })).map((item) => item.textContent!.match(/EXA-\d+/)![0]);
/** Drags a ready row by its handle onto the place of another; jsdom has no layout, so each row is 40px tall in DOM order. */
async function drag(menu: HTMLElement, from: number, to: number, releaseOver?: Element, past = 0) {
  const rows = Array.from(menu.querySelectorAll("[data-handle]"), (handle) => handle.closest("[data-row]") as HTMLElement);
  rows.forEach((row, index) => { row.getBoundingClientRect = () => ({ top: index * 40, bottom: index * 40 + 40, height: 40, left: 0, right: 200, width: 200, x: 0, y: index * 40, toJSON: () => ({}) }); });
  const handle = within(menu).getByRole("button", { name: `Reorder EXA-${from}` });
  const source = rows.indexOf(handle.closest("[data-row]") as HTMLElement) * 40, target = rows.indexOf(within(menu).getByRole("button", { name: `Reorder EXA-${to}` }).closest("[data-row]") as HTMLElement) * 40;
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
  const items = cards(waiting);
  expect(items.map((item) => item.closest("[data-row]")!.textContent!.match(/Takes place (\d+) when free/)![1])).toEqual(["2", "3", "3"]);
  expect(waiting.querySelector("[data-handle], [draggable], svg[data-icon-root]")).toBeNull();
  expect(within(waiting).queryByRole("button", { name: /Reorder/ })).toBeNull();
  expect(within(waiting).queryByText(/keeps its place/)).toBeNull();
  for (const item of items) { expect(item.getAttribute("aria-keyshortcuts")).toBe("Delete"); fireEvent.keyDown(item, { key: "ArrowUp", altKey: true }); fireEvent.keyDown(item, { key: "ArrowDown", altKey: true }); }
  expect(state.calls).toHaveLength(0);
  fireEvent.keyDown(items[0]!, { key: "Delete" });
  fireEvent.click(within(waiting).getByRole("button", { name: "Take EXA-4 out of the queue" }));
  await waitFor(() => expect(state.calls).toEqual([["queueRemove", { taskId: "task2", actor: "owner" }], ["queueRemove", { taskId: "task4", actor: "owner" }]]));
  fireEvent.click(items[2]!);
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-5" });
});
it("drags a ready card by its handle and keeps the dropped order until the server's read shows it", async () => {
  state.queues = [entry(1), { ...entry(2), waiting: paused }, entry(3), entry(4)];
  const { view, menu } = await openQueue();
  await drag(menu, 1, 4, card(menu, "EXA-3"));
  expect(order(menu)).toEqual(["EXA-3", "EXA-4", "EXA-1"]);
  expect(state.calls).toEqual([["queueMove", { taskId: "task1", position: 4, actor: "owner" }]]);
  // The release that ended the drag picked no card.
  expect(state.go).not.toHaveBeenCalled();
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(2));
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(order(menu)).toEqual(["EXA-3", "EXA-4", "EXA-1"]);
  state.queues = [{ ...entry(2, 1), waiting: paused }, entry(3, 2), entry(4, 3), entry(1, 4)];
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(order(menu)).toEqual(["EXA-3", "EXA-4", "EXA-1"]);
  // The read replaced the dropped order: a later one is shown as it is.
  state.queues = [entry(1), entry(3, 2)];
  view.rerender(<WorkWindow projectId="proj_example" />);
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
it("reaches a handle with keys from the window's button, moves the card and keeps the focus there", async () => {
  state.queues = [entry(1), { ...entry(2), waiting: paused }, entry(3)];
  render(<WorkWindow projectId="proj_example" />);
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  trigger().focus();
  // A click from the keyboard carries no pointer detail: the focus goes to the first card.
  const menu = await open();
  const handle = () => within(menu).getByRole("button", { name: "Reorder EXA-3" });
  await waitFor(() => expect(document.activeElement).toBe(card(menu, "EXA-1")));
  press("ArrowDown");
  expect(document.activeElement).toBe(card(menu, "EXA-3"));
  press("ArrowLeft");
  expect(document.activeElement).toBe(handle());
  press("ArrowUp");
  expect(order(menu)).toEqual(["EXA-3", "EXA-1"]);
  expect(document.activeElement).toBe(handle());
  await waitFor(() => expect(state.calls).toEqual([["queueMove", { taskId: "task3", position: 1, actor: "owner" }]]));
  press("ArrowRight");
  expect(document.activeElement).toBe(card(menu, "EXA-3"));
});
it("opens with the Down key on the button, and leaves the focus on the window after a pointer", async () => {
  state.queues = [entry(1)];
  render(<WorkWindow projectId="proj_example" />);
  fireEvent.keyDown(trigger(), { key: "ArrowDown" });
  const menu = await screen.findByRole("dialog");
  await waitFor(() => expect(document.activeElement).toBe(card(menu, "EXA-1")));
  cleanup();
  render(<WorkWindow projectId="proj_example" />);
  fireEvent.click(trigger(), { detail: 1 });
  const again = await screen.findByRole("dialog");
  await waitFor(() => expect(document.activeElement).toBe(again));
});
it("gives the only ready card no handle", async () => {
  state.queues = [entry(1), { ...entry(2), waiting: paused }];
  const { menu } = await openQueue();
  expect(within(menu).queryByRole("button", { name: /Reorder/ })).toBeNull();
});

it("reads the project's one queue and opens a card, closing the window", async () => {
  state.queues = [next(entry(1))];
  render(<WorkWindow projectId="proj_example" />);
  const call = vi.fn(async () => ({ entries: [], returning: [] }));
  await state.reads[0][0]({ call });
  expect(call).toHaveBeenCalledWith("projectQueueList", { projectId: "proj_example" });
  const menu = await open("Active cards 4 of 4, next EXA-1");
  fireEvent.click(card(menu, "EXA-1"));
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-1" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
it("exposes an initial read error and retries on opening", async () => {
  state.error = "Read failed";
  state.queues = undefined;
  const { rerender } = render(<WorkWindow projectId="proj_example" />);
  await open("Active cards 4 of 4, unavailable");
  expect(screen.getByRole("alert").textContent).toBe("Read failed");
  expect(state.refresh).toHaveBeenCalledOnce();
  state.error = "";
  state.queues = [entry(1, 1, null)];
  rerender(<WorkWindow projectId="proj_example" />);
  expect(card(screen.getByRole("dialog"), "EXA-1")).toBeTruthy();
});
it("restores focus after keyboard move and removal", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  const item = (key: string) => card(menu, key);
  item("EXA-3").focus();
  fireEvent.keyDown(item("EXA-3"), { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(2));
  state.queues = [entry(1), entry(3, 2), entry(2, 3)];
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-3"));
  fireEvent.keyDown(item("EXA-3"), { key: "Delete" });
  await waitFor(() => expect(state.calls).toContainEqual(["queueRemove", { taskId: "task3", actor: "owner" }]));
  state.queues = [entry(1), entry(2, 2)];
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-2"));
  expect(item("EXA-2").getAttribute("aria-keyshortcuts")).toBe("ArrowLeft Alt+ArrowUp Alt+ArrowDown Delete");
});
it("does not move focus after a refused keyboard move", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  const item = (key: string) => card(menu, key);
  state.failure = true;
  item("EXA-3").focus();
  fireEvent.keyDown(item("EXA-3"), { key: "ArrowUp", altKey: true });
  expect(await within(menu).findByRole("alert")).toBeTruthy();
  item("EXA-1").focus();
  // A later refresh (tasks:changed) brings new data while the window is open.
  state.queues = [entry(1), entry(2), entry(3)];
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-1"));
});
it("restores focus only after the removal completes, not on a refresh while it is pending", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  const view = render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  const item = (key: string) => card(menu, key);
  let release!: () => void;
  state.gate = new Promise((resolve) => { release = resolve; });
  item("EXA-2").focus();
  fireEvent.keyDown(item("EXA-2"), { key: "Delete" });
  // An unrelated refresh lands while the removal is pending.
  state.queues = [entry(1), entry(2), entry(3)];
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-2"));
  release(); state.gate = null;
  await waitFor(() => expect(state.refresh).toHaveBeenCalledTimes(2));
  // A read that started before the removal resolves after it, still with the removed card.
  state.queues = [entry(1), entry(2), entry(3)];
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-2"));
  state.queues = [entry(1), entry(3, 2)];
  view.rerender(<WorkWindow projectId="proj_example" />);
  expect(document.activeElement).toBe(item("EXA-3"));
});
it("walks the cards of every section with the arrow keys and opens one", async () => {
  state.queues = [entry(1), entry(2), entry(3)];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  const items = cards(menu);
  items[0]!.focus();
  fireEvent.keyDown(items[0]!, { key: "ArrowDown" });
  expect(document.activeElement).toBe(items[1]);
  fireEvent.keyDown(items[1]!, { key: "End" });
  expect(document.activeElement).toBe(items[2]);
  fireEvent.keyDown(items[2]!, { key: "Home" });
  expect(document.activeElement).toBe(items[0]);
  fireEvent.keyDown(items[2]!, { key: "ArrowDown", altKey: true });
  expect(state.calls).toHaveLength(0);
  items.forEach((item) => expect(item.getAttribute("aria-keyshortcuts")).toBe("ArrowLeft Alt+ArrowUp Alt+ArrowDown Delete"));
  fireEvent.click(items[2]!);
  expect(state.go).toHaveBeenCalledWith({ kind: "task", taskKey: "EXA-3" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("shows the fast track mark only for currently exempt queue cards", async () => {
  state.queues = [{ ...entry(1), fastTrack: true }, { ...entry(2), fastTrack: false }];
  render(<WorkWindow projectId="proj_example" />);
  const menu = await open();
  const ready = within(menu).getByRole("region", { name: "Ready to start" });
  const first = card(ready, "EXA-1").closest<HTMLElement>("[data-row]")!;
  const second = card(ready, "EXA-2").closest<HTMLElement>("[data-row]")!;
  const mark = within(first).getByLabelText("Fast Track");
  expect(mark.tabIndex).toBe(0);
  const key = within(first).getByText("EXA-1");
  const title = within(first).getByText("Card 1");
  expect(key.nextElementSibling).toBe(mark);
  expect(mark.nextElementSibling).toBe(title);
  expect(mark.parentElement?.className).toContain("flex");
  expect(within(second).queryByLabelText("Fast Track")).toBeNull();
  fireEvent.keyDown(document, { key: "Tab" });
  fireEvent.focus(mark);
  expect((await screen.findByRole("tooltip")).textContent).toContain("Fast Track: goes to development without a separate plan");
  fireEvent.keyDown(mark, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
});
