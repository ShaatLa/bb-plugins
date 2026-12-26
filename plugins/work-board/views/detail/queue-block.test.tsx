// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueueBlock } from "./queue-block";

const calls: [string, unknown][] = [];
let handlers: Record<string, (input: any) => unknown> = {};
const rpc = { call: async (method: string, input: unknown) => { calls.push([method, input]); const handler = handlers[method]; if (!handler) throw new Error(`no handler ${method}`); return handler(input); } };
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({ ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()), experimental_Icon: () => null }));
vi.mock("../../components/open-thread", () => ({ useOpenThread: () => () => {} }));
vi.mock("../../components/queue-chip", () => ({ useThreadName: (id: string) => `Name of ${id}`, isCurrent: (queue: { position: number; lanePosition?: number }) => (queue.lanePosition ?? queue.position) === 1 }));
vi.mock("./thread-chooser-dialog", () => ({ ThreadChooserDialog: () => <div>chooser</div> }));
vi.mock("../../shell/data", async () => {
  const React = await import("react");
  return {
    useTasksRpc: () => rpc,
    useTasksQuery: (fetcher: (client: typeof rpc) => Promise<unknown>, _channels: unknown, deps: unknown[] = [], options: { enabled?: boolean } = {}) => {
      const [state, setState] = React.useState<{ data?: unknown; error: string | null }>({ error: null });
      const run = React.useCallback(async () => { if (options.enabled === false) return; try { setState({ data: await fetcher(rpc), error: null }); } catch (cause) { setState({ error: String(cause) }); } }, deps);
      React.useEffect(() => { void run(); }, [run]);
      return { data: state.data, isLoading: false, isFetching: false, error: state.error, refresh: run };
    },
  };
});
const entry = (taskId: string, position: number, extra: Record<string, unknown> = {}) => ({ taskId, key: `EXA-${position}`, title: "Card", status: "todo", position, threadId: null, addedBy: "owner", addedAt: "2026-11-29T00:00:00Z", ...extra });
beforeEach(() => {
  calls.length = 0;
  handlers = {
    projectQueueList: () => ({ entries: [entry("t0", 1), entry("t1", 2, { waiting: { reason: "behind_head", detail: "waiting behind EXA-1" } })] }),
    queueMove: () => ({}), queueRemove: () => ({}), queueAdd: () => ({}),
  };
});
afterEach(cleanup);
const waitingHead = { reason: "capacity_full", detail: "machine capacity full on Example Mac (8 of 8 active threads)", readAt: "2026-11-29T10:00:00.000Z" } as const;

it("shows the place of a card with no lead and why it waits, with the time the capacity was read", async () => {
  render(<QueueBlock taskId="t0" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "start", threadId: null, position: 1, waiting: waitingHead }} />);
  const section = await screen.findByRole("region", { name: "Queue" });
  await waitFor(() => expect(section.textContent).toContain("Queue · 1 of 2 · No lead"));
  expect(section.textContent).toMatch(/capacity full.*Example Mac \(8 of 8 active threads\).*read /i);
  expect(section.textContent).not.toMatch(/thr_|Name of/);
});

it("moves and removes a card with no lead as the owner and joins the queue with no lead from None", async () => {
  render(<QueueBlock taskId="t1" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "start", threadId: null, position: 2 }} />);
  expect((await screen.findByRole("region", { name: "Queue" })).textContent).toContain("waiting behind EXA-1");
  fireEvent.click(screen.getByRole("button", { name: "Move up in the queue" }));
  await waitFor(() => expect(calls).toContainEqual(["queueMove", { taskId: "t1", position: 1, actor: "owner" }]));
  expect((screen.getByRole("button", { name: "Move down in the queue" }) as HTMLButtonElement).disabled).toBe(true);
  // The buttons stay disabled while the move and the refresh after it are in flight.
  await waitFor(() => expect((screen.getByRole("button", { name: "Remove from queue" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Remove from queue" }));
  await waitFor(() => expect(calls).toContainEqual(["queueRemove", { taskId: "t1", actor: "owner" }]));
  cleanup();
  render(<QueueBlock taskId="t9" projectId="proj_t" taskKey="EXA-1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Add to the queue with no lead" }));
  await waitFor(() => expect(calls).toContainEqual(["queueAdd", { taskId: "t9", start: true, actor: "owner" }]));
});

it("shows a refusal of the add inline", async () => {
  handlers.queueAdd = () => { throw new Error("t9 is in in_progress: only a card that has not started can wait in the start queue"); };
  render(<QueueBlock taskId="t9" projectId="proj_t" taskKey="EXA-1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Add to the queue with no lead" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/not started/i);
});

it("offers Start now for a lead's current card that can start, and sends it to the session as the owner", async () => {
  handlers.projectQueueList = () => ({ entries: [entry("t0", 1, { threadId: "thr_exec", waiting: { reason: "ready", detail: "ready — start it with bb work-board start EXA-1" } }), entry("t1", 2, { threadId: "thr_exec", waiting: { reason: "behind_head", detail: "waiting behind EXA-1" } })] });
  handlers.startNow = () => ({ queueStart: { id: "qs", taskId: "t0", threadId: "thr_exec", state: "sent" } });
  render(<QueueBlock taskId="t0" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "executor", threadId: "thr_exec", position: 1, waiting: { reason: "ready", detail: "ready — start it with bb work-board start EXA-1" } }} />);
  await waitFor(() => expect(screen.getByRole("region", { name: "Queue" }).textContent).toMatch(/ready.*bb work-board start EXA-1/i));
  fireEvent.click(screen.getByRole("button", { name: "Start now" }));
  await waitFor(() => expect(calls).toContainEqual(["startNow", { taskId: "t0", launch: { kind: "thread" }, actor: "owner" }]));
});

it("offers Start now to a lead's current card at a high project rank, and none to a card behind it", async () => {
  handlers.startNow = () => ({ queueStart: { id: "qs", taskId: "t0", threadId: "thr_exec", state: "sent" } });
  const waiting = { reason: "ready", detail: "ready — start it with bb work-board start EXA-5" } as const;
  render(<QueueBlock taskId="t0" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "executor", threadId: "thr_exec", position: 5, lanePosition: 1, waiting }} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Start now" })).toBeTruthy());
  cleanup();
  for (const [position, lanePosition, waiting] of [[1, 1, undefined], [1, 1, { reason: "blocked", detail: "blocked by EXA-9 (in_progress)" }], [2, 2, { reason: "behind_head", detail: "waiting behind EXA-1" }], [5, 2, { reason: "behind_head", detail: "waiting behind EXA-1" }]] as const) {
    const view = render(<QueueBlock taskId="t0" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "executor", threadId: "thr_exec", position, lanePosition, ...(waiting ? { waiting } : {}) }} />);
    await waitFor(() => expect(view.container.textContent).toContain("Name of thr_exec"));
    expect(screen.queryByRole("button", { name: "Start now" })).toBeNull();
    cleanup();
  }
});

it("moves by the rank in the card's current metadata after other cards left the queue", async () => {
  handlers.projectQueueList = () => ({ entries: [entry("t0", 1, { threadId: "thr_a" }), entry("t1", 2, { threadId: "thr_exec" }), entry("t2", 3, { threadId: "thr_exec" })] });
  const view = render(<QueueBlock taskId="t2" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "executor", threadId: "thr_exec", position: 3, lanePosition: 2 }} />);
  await waitFor(() => expect(view.container.textContent).toContain("3 of 3"));
  // A removal elsewhere moved the card up; the refreshed metadata names the new rank, and Move up asks for the rank above it.
  handlers.projectQueueList = () => ({ entries: [entry("t1", 1, { threadId: "thr_exec" }), entry("t2", 2, { threadId: "thr_exec" })] });
  view.rerender(<QueueBlock taskId="t2" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "executor", threadId: "thr_exec", position: 2, lanePosition: 2 }} />);
  await waitFor(() => expect(view.container.textContent).toContain("2 of 2"));
  fireEvent.click(screen.getByRole("button", { name: "Move up in the queue" }));
  await waitFor(() => expect(calls).toContainEqual(["queueMove", { taskId: "t2", position: 1, actor: "owner" }]));
});

const paused = { reason: "auto_skipped", detail: "not started automatically: the card is paused" };
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

it("counts a ready card's place among the ready ones, as the queue window does, and moves it past the next ready card", async () => {
  handlers.projectQueueList = () => ({ entries: [entry("t0", 1), entry("t1", 2, { waiting: paused }), entry("t2", 3), entry("t3", 4, { waiting: paused }), entry("t4", 5)] });
  render(<QueueBlock taskId="t2" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "start", threadId: null, position: 3 }} />);
  const section = await screen.findByRole("region", { name: "Queue" });
  await waitFor(() => expect(section.textContent).toContain("Queue · 2 of 3 · No lead"));
  expect(section.textContent).not.toContain("when free");
  fireEvent.click(button("Move up in the queue"));
  await waitFor(() => expect(calls).toContainEqual(["queueMove", { taskId: "t2", position: 1, actor: "owner" }]));
  await waitFor(() => expect(button("Move down in the queue").disabled).toBe(false));
  fireEvent.click(button("Move down in the queue"));
  await waitFor(() => expect(calls).toContainEqual(["queueMove", { taskId: "t2", position: 5, actor: "owner" }]));
});

it("says which number a waiting card takes when free, and the arrows change it", async () => {
  let entries = [entry("t0", 1), entry("t1", 2, { threadId: "thr_exec", waiting: paused }), entry("t2", 3)];
  handlers.projectQueueList = () => ({ entries });
  handlers.queueMove = ({ position }) => { entries = [entry("t1", 1, { threadId: "thr_exec", waiting: paused }), entry("t0", 2), entry("t2", 3)]; return { position }; };
  render(<QueueBlock taskId="t1" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "executor", threadId: "thr_exec", position: 2 }} />);
  const section = await screen.findByRole("region", { name: "Queue" });
  await waitFor(() => expect(section.textContent).toContain("the card is paused · Takes place 2 when free"));
  expect(section.textContent).not.toMatch(/\d of \d/);
  fireEvent.click(button("Move up in the queue"));
  await waitFor(() => expect(section.textContent).toContain("Takes place 1 when free"));
  expect(calls).toContainEqual(["queueMove", { taskId: "t1", position: 1, actor: "owner" }]);
  // No ready card is ahead of it now.
  await waitFor(() => expect(button("Move down in the queue").disabled).toBe(false));
  expect(button("Move up in the queue").disabled).toBe(true);
});

it("disables the arrow with no ready neighbour on its side", async () => {
  handlers.projectQueueList = () => ({ entries: [entry("t0", 1, { waiting: paused }), entry("t1", 2), entry("t2", 3, { waiting: paused })] });
  render(<QueueBlock taskId="t1" projectId="proj_t" taskKey="EXA-1" queue={{ kind: "start", threadId: null, position: 2 }} />);
  const section = await screen.findByRole("region", { name: "Queue" });
  await waitFor(() => expect(section.textContent).toContain("1 of 1"));
  expect(button("Move up in the queue").disabled).toBe(true);
  expect(button("Move down in the queue").disabled).toBe(true);
});

const executor = { kind: "executor", threadId: "thr_exec", position: 1, waiting: { reason: "capacity_full", detail: "project active-card limit: 6 of 5 slots in use" } } as const;
const limitRefusal = () => { throw new Error("project_active_card_limit: EXA-1 cannot take a new active-card slot: 6 of 5 are in use in this project."); };

it("asks in a window when Start now meets the full limit; Cancel starts nothing and Start above the limit repeats the start with the confirmation", async () => {
  handlers.startNow = (input) => input.overLimitConfirmation ? { queueStart: {} } : limitRefusal();
  handlers.getActiveCardLimit = () => ({ limit: 5, count: 6 });
  render(<QueueBlock taskId="t0" projectId="proj_t" taskKey="EXA-1" queue={executor} />);
  fireEvent.click(await screen.findByRole("button", { name: "Start now" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("The active-card limit is full");
  expect(dialog.textContent).toContain("6 of 5 active cards. Start EXA-1 above the limit?");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(calls.filter(([method]) => method === "startNow")).toHaveLength(1);

  await waitFor(() => expect(button("Start now").disabled).toBe(false));
  fireEvent.click(button("Start now"));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Start above the limit" }));
  await waitFor(() => expect(calls).toContainEqual(["startNow", { taskId: "t0", launch: { kind: "thread" }, actor: "owner", overLimitConfirmation: { allowOverLimit: true, projectId: "proj_t" } }]));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("shows the refusal as it came when the limit has room", async () => {
  handlers.startNow = limitRefusal;
  handlers.getActiveCardLimit = () => ({ limit: 5, count: 4 });
  render(<QueueBlock taskId="t0" projectId="proj_t" taskKey="EXA-1" queue={executor} />);
  fireEvent.click(await screen.findByRole("button", { name: "Start now" }));
  expect((await screen.findByRole("alert")).textContent).toContain("project_active_card_limit");
  expect(screen.queryByRole("dialog")).toBeNull();
});
