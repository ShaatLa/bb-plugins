// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tasksRpcContract } from "../../shared/contract";
import { StartBlock, type StartBlockProps } from "./start-block";

const calls: [string, unknown][] = [];
let handlers: Record<string, (input: any) => unknown> = {};
const rpc = { call: async (method: string, input: unknown) => { calls.push([method, input]); const handler = handlers[method]; if (!handler) throw new Error(`no handler ${method}`); return handler(input); } };
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_Icon: () => null,
  experimental_ProviderModelPicker: ({ value, onChange }: { value: { providerId: string; model: string }; onChange: (value: unknown) => void }) => (
    <div data-testid="picker"><button type="button" onClick={() => onChange({ ...value, providerId: "codex", model: "gpt-5", reasoningLevel: "high" })}>Pick codex gpt-5</button></div>
  ),
}));
vi.mock("../../components/open-thread", () => ({ useOpenThread: () => () => {} }));
vi.mock("../../components/queue-chip", () => ({ useThreadName: (id: string) => `Name of ${id}`, isCurrent: (queue: { position: number; lanePosition?: number }) => (queue.lanePosition ?? queue.position) === 1 }));
vi.mock("./thread-chooser-dialog", () => ({ ThreadChooserDialog: ({ kind }: { kind: string }) => <div>chooser for {kind}</div> }));
vi.mock("../../shell/data", async () => {
  const React = await import("react");
  return {
    useTasksRpc: () => rpc,
    useTasksQuery: (fetcher: (client: typeof rpc) => Promise<unknown>, _channels: unknown, deps: unknown[] = [], options: { enabled?: boolean } = {}) => {
      const [state, setState] = React.useState<{ data?: unknown; error: string | null }>({ error: null });
      const run = React.useCallback(async () => { if (options.enabled === false) return; try { setState({ data: await fetcher(rpc), error: null }); } catch (cause) { setState({ error: String(cause) }); } }, [...deps, options.enabled]);
      React.useEffect(() => { void run(); }, [run]);
      return { data: state.data, isLoading: false, isFetching: false, error: state.error, refresh: run };
    },
  };
});

const entry = (taskId: string, position: number, extra: Record<string, unknown> = {}) => ({ taskId, key: `EXA-${position}`, title: "Card", status: "todo", position, threadId: null, addedBy: "owner", addedAt: "2026-11-29T00:00:00Z", ...extra });
const info = (extra: Record<string, unknown> = {}) => ({ id: "s1", taskId: "t1", at: new Date().toISOString(), mode: "spawn_gate", state: "launching", setter: "owner", ...extra });
const dispatch = (queueDispatchMode: "auto" | "remind") => ({ projectId: "proj_t", values: { queueDispatchMode } });
beforeEach(() => {
  calls.length = 0;
  handlers = {
    projectQueueList: () => ({ entries: [entry("t0", 1), entry("t1", 2)] }),
    getScheduledStart: () => ({ scheduledStart: null }),
    listTaskThreads: () => ({ taskThreads: [], retiredLeads: [] }),
    scheduleOptions: () => ({ mode: "spawn_gate" }),
    "config.get": () => dispatch("auto"),
    startNow: () => ({ scheduledStart: info({ state: "launched", threadId: "thr_new" }) }),
    queueAdd: () => ({}), queueMove: () => ({}), queueRemove: () => ({}),
  };
});
afterEach(cleanup);

const props = (extra: Partial<StartBlockProps> = {}): StartBlockProps => ({ taskId: "t1", projectId: "proj_t", taskKey: "EXA-1", closed: false, hasLead: false, ...extra });
const block = (extra: Partial<StartBlockProps> = {}) => render(<StartBlock {...props(extra)} />);
const section = () => screen.findByRole("region", { name: "Start" });
const says = async (pattern: RegExp) => { const found = await section(); await waitFor(() => expect(found.textContent).toMatch(pattern)); return found; };
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const started = () => calls.filter(([method]) => method === "startNow").map(([, input]) => input);
const press = async (name: string) => { const found = await screen.findByRole("button", { name }) as HTMLButtonElement; await waitFor(() => expect(found.disabled).toBe(false)); fireEvent.click(found); };

it("is not there on a closed card, with a working lead, or before the sessions are read", () => {
  for (const extra of [{ closed: true }, { hasLead: true }, { hasLead: undefined }, { hasLead: true, queue: { kind: "start" as const, threadId: null, position: 1 } }]) {
    block(extra);
    expect(screen.queryByRole("region", { name: "Start" })).toBeNull();
    cleanup();
  }
  expect(calls).toEqual([]);
});

it("says a card out of the queue needs a lead and does not start by itself, with no arrows", async () => {
  block();
  await says(/Needs a lead.*Not in the queue, so it does not start by itself\./);
  expect(button("Start lead")).toBeTruthy();
  expect(button("Add to queue")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Move up" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Take out of the queue" })).toBeNull();
});

it("starts a lead with one press and no input, and shows that it is starting meanwhile", async () => {
  let answer: (value: unknown) => void = () => {};
  handlers.startNow = () => new Promise((resolve) => { answer = resolve; });
  block();
  await press("Start lead");
  await says(/Starting a lead.*Spawn Gate chooses the model\./);
  expect(screen.queryByRole("button", { name: "Start lead" })).toBeNull();
  expect(started()).toEqual([{ taskId: "t1", launch: { kind: "lead" }, actor: "owner" }]);
  expect(() => tasksRpcContract.startNow.input.parse({ ...(started()[0] as object), taskId: "01HZZZZZZZZZZZZZZZZZZZZZT5" })).not.toThrow();
  answer({});
});

it("shows a stored or automatic launch as starting, with no button", async () => {
  handlers.getScheduledStart = () => ({ scheduledStart: info() });
  block({ start: { at: "2026-01-01T00:00:00.000Z", mode: "spawn_gate", state: "launching", setter: "owner" } });
  await says(/Starting a lead/);
  expect(screen.queryByRole("button", { name: "Start lead" })).toBeNull();
  cleanup();
  handlers.getScheduledStart = () => ({ scheduledStart: null });
  block({ queue: { kind: "start", threadId: null, position: 1, waiting: { reason: "auto_launching", detail: "starting" } } });
  await says(/Starting a lead/);
  expect(screen.queryByRole("button", { name: "Start lead" })).toBeNull();
});

it("shows an unknown outcome with the command that resolves it, and the automatic one with its detail", async () => {
  handlers.getScheduledStart = () => ({ scheduledStart: info({ state: "unknown", error: "request timed out" }) });
  block();
  await says(/Start outcome unknown.*request timed out/);
  expect(screen.getByText("bb work-board start EXA-1 --launched thr_… | --not-launched")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start lead" })).toBeNull();
  cleanup();
  handlers.getScheduledStart = () => ({ scheduledStart: null });
  block({ queue: { kind: "start", threadId: null, position: 1, waiting: { reason: "auto_reconcile", detail: "an automatic start needs reconciling" } } });
  expect((await screen.findByRole("status")).textContent).toContain("needs reconciling");
  expect(screen.queryByRole("button", { name: "Start lead" })).toBeNull();
});

it("shows a refused start with Try again, stored or answered to this press", async () => {
  handlers.getScheduledStart = () => ({ scheduledStart: info({ state: "refused", error: "not now: Provider pace is over its limit" }) });
  block();
  await says(/Start refused.*Provider pace/);
  await press("Try again");
  await waitFor(() => expect(started()).toHaveLength(1));
  cleanup(); calls.length = 0;
  handlers.getScheduledStart = () => ({ scheduledStart: null });
  handlers.startNow = () => { throw new Error("The builder refuses these arguments (missing_scope): no Scope line"); };
  block();
  await press("Start lead");
  await says(/Start refused.*no Scope line/);
  await press("Try again");
  await waitFor(() => expect(started()).toHaveLength(2));
});

it("offers a new lead when the last one is gone, and no queue for a card that has started", async () => {
  handlers.listTaskThreads = () => ({ taskThreads: [], retiredLeads: [{ reason: "archived", retiredAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }] });
  block();
  await says(/Needs a new lead.*The last one was archived 2h ago\. The branch, the plan and the comments stay\./);
  expect(screen.queryByRole("button", { name: "Add to queue" })).toBeNull();
  await press("Start lead");
  await waitFor(() => expect(started()).toEqual([{ taskId: "t1", launch: { kind: "lead" }, actor: "owner" }]));
});

const waitingFull = { reason: "project_limit", detail: "project active-card limit: 12 of 11 slots in use" } as const;

it("shows the queue place and why it waits, and moves and takes the card out with the three labels", async () => {
  block({ queue: { kind: "start", threadId: null, position: 2, waiting: waitingFull } });
  await says(/Needs a lead.*Queue · 2 of 2\. Starts by itself when a slot is free\. Project active-card limit: 12 of 11 slots in use\./);
  expect(screen.queryByRole("button", { name: "Add to queue" })).toBeNull();
  expect(button("Move up").title).toBe("Move up");
  expect(button("Move down").title).toBe("Move down");
  expect(button("Move down").disabled).toBe(true);
  expect(button("Take out of the queue").title).toBe("Take out of the queue. The card stays on the board.");
  fireEvent.click(button("Move up"));
  await waitFor(() => expect(calls).toContainEqual(["queueMove", { taskId: "t1", position: 1, actor: "owner" }]));
  await waitFor(() => expect(button("Take out of the queue").disabled).toBe(false));
  fireEvent.click(button("Take out of the queue"));
  await waitFor(() => expect(calls).toContainEqual(["queueRemove", { taskId: "t1", actor: "owner" }]));
});

it.each([
  ["the project only reminds", "remind", "spawn_gate"],
  ["automatic dispatch has no Spawn Gate to launch through", "auto", "preset"],
] as const)("promises no automatic start when %s, in the menu and the queue lines", async (_case, queueDispatchMode, mode) => {
  handlers["config.get"] = () => dispatch(queueDispatchMode);
  handlers.scheduleOptions = () => ({ mode });
  block();
  fireEvent.pointerDown(await screen.findByRole("button", { name: "Add to queue" }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.textContent).toContain("Place 3, after the cards before it."));
  expect(menu.textContent).toContain("Place 1.");
  expect(menu.textContent).toContain("Choose an open session to queue the card for.");
  expect(menu.textContent).not.toMatch(/by itself|when .* free|when the next/);
  cleanup();
  block({ queue: { kind: "start", threadId: null, position: 2, waiting: waitingFull } });
  const queued = await says(/Queue · 2 of 2\. project active-card limit: 12 of 11 slots in use\./);
  expect(queued.textContent).not.toContain("by itself");
  cleanup();
  handlers.projectQueueList = () => ({ entries: [entry("t1", 1, { threadId: "thr_exec" })] });
  block({ queue: { kind: "executor", threadId: "thr_exec", position: 1 } });
  const sent = await says(/Waits for its lead.*Queue · 1 of 1 · Name of thr_exec\./);
  await waitFor(() => expect(calls.some(([method]) => method === "scheduleOptions")).toBe(true));
  expect(sent.textContent).not.toContain("Goes there");
});

it("keeps Add to queue after a refused start and shows a current blocker beside the earlier error", async () => {
  handlers.getScheduledStart = () => ({ scheduledStart: info({ state: "refused", error: "The description has no Scope line." }) });
  block({ blockedBy: [{ id: "b", projectId: "proj_t", key: "EXA-29", title: "Other", status: "in_progress" }] });
  await says(/Start refused.*no Scope line.*Waits for EXA-29 \(In Progress\)\./);
  expect(button("Try again").disabled).toBe(true);
  expect(button("Add to queue").disabled).toBe(false);
});

const other = { id: "b", projectId: "proj_t", key: "EXA-29", title: "Other", status: "in_progress" };
it.each([
  ["has an unfinished predecessor", [other], null],
  ["was refused", undefined, info({ state: "refused", error: "The description has no Scope line." })],
])("promises no automatic start, though dispatch is automatic, for a card that %s", async (_case, blockedBy, scheduledStart) => {
  handlers.getScheduledStart = () => ({ scheduledStart });
  block({ blockedBy });
  await says(blockedBy ? /Waits for EXA-29/ : /Start refused/);
  fireEvent.pointerDown(await screen.findByRole("button", { name: "Add to queue" }), { button: 0, ctrlKey: false });
  const menu = await screen.findByRole("menu");
  await waitFor(() => expect(menu.textContent).toContain("Place 3, after the cards before it."));
  expect(menu.textContent).not.toMatch(/by itself|gets the card when|when the next/);
});

it("says which number a waiting card takes when free", async () => {
  handlers.projectQueueList = () => ({ entries: [entry("t1", 1, { waiting: { reason: "auto_skipped", detail: "the card is paused" } }), entry("t2", 2)] });
  block({ queue: { kind: "start", threadId: null, position: 1 } });
  await says(/Queue · takes place 1 when free/);
});

it("disables the button of a blocked card and names the blocker", async () => {
  const blockedBy = [{ id: "b", projectId: "proj_t", key: "EXA-29", title: "Other", status: "in_progress" }];
  block({ blockedBy });
  await says(/Waits for EXA-29 \(In Progress\)\./);
  expect(button("Start lead").disabled).toBe(true);
  cleanup();
  block({ queue: { kind: "start", threadId: null, position: 2, waiting: { reason: "blocked", detail: "blocked by EXA-29", blockers: [{ key: "EXA-29", status: "in_progress" }] } } });
  await says(/Waits for EXA-29 \(In Progress\)\./);
  expect(button("Start lead").disabled).toBe(true);
});

const executorQueue = (extra: Record<string, unknown> = {}) => ({ kind: "executor" as const, threadId: "thr_exec", position: 1, ...extra });
const ready = { reason: "ready", detail: "ready — start it with bb work-board start EXA-1" } as const;

it("waits for its lead when queued to a session, also with a lead on the card, and sends it now", async () => {
  handlers.projectQueueList = () => ({ entries: [entry("t1", 1, { threadId: "thr_exec", waiting: ready }), entry("t2", 2)] });
  handlers.startNow = () => ({ queueStart: { id: "qs", taskId: "t1", threadId: "thr_exec", state: "sent" } });
  block({ hasLead: true, queue: executorQueue({ waiting: ready }) });
  await says(/Waits for its lead.*Queue · 1 of 2 · Name of thr_exec\. ready/);
  expect(screen.queryByRole("button", { name: "Start lead" })).toBeNull();
  await press("Send now");
  await waitFor(() => expect(started()).toEqual([{ taskId: "t1", launch: { kind: "thread" }, actor: "owner" }]));
});

it("has no Send now for a card behind its lead's current one or one that cannot go", async () => {
  for (const queue of [executorQueue(), executorQueue({ waiting: { reason: "blocked", detail: "blocked by EXA-9" } }), executorQueue({ position: 5, lanePosition: 2, waiting: ready })]) {
    block({ queue });
    await says(/Waits for its lead/);
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    cleanup();
  }
});

it("asks in a window when the limit is full, and repeats the same lead start above it", async () => {
  handlers.startNow = (input) => {
    if (input.overLimitConfirmation) return { scheduledStart: info({ state: "launched", threadId: "thr_new" }) };
    throw new Error("project_active_card_limit: EXA-1 cannot take a new active-card slot: 6 of 5 are in use in this project.");
  };
  handlers.getActiveCardLimit = () => ({ limit: 5, count: 6 });
  block();
  await press("Start lead");
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("6 of 5 active cards. Start EXA-1 above the limit?");
  fireEvent.click(within(dialog).getByRole("button", { name: "Start above the limit" }));
  await waitFor(() => expect(started().at(-1)).toEqual({ taskId: "t1", launch: { kind: "lead" }, actor: "owner", overLimitConfirmation: { allowOverLimit: true, projectId: "proj_t" } }));
});

it("opens three choices for the queue, each with a line, and sends each as the contract takes it", async () => {
  block();
  const openMenu = async () => { fireEvent.pointerDown(await screen.findByRole("button", { name: "Add to queue" }), { button: 0, ctrlKey: false }); return screen.findByRole("menu"); };
  let menu = await openMenu();
  await waitFor(() => expect(menu.textContent).toContain("Place 3. Starts by itself after the cards before it."));
  expect(within(menu).getAllByRole("menuitem").map((item) => item.firstElementChild!.textContent)).toEqual(["To the end", "To the top", "To a session…"]);
  expect(menu.textContent).toContain("Place 1. Starts by itself when the next slot is free.");
  expect(menu.textContent).toContain("Choose an open session. It gets the card when it is free.");
  fireEvent.click(within(menu).getByRole("menuitem", { name: /To the end/ }));
  await waitFor(() => expect(calls).toContainEqual(["queueAdd", { taskId: "t1", start: true, actor: "owner" }]));
  await waitFor(() => expect(button("Add to queue").disabled).toBe(false));
  menu = await openMenu();
  fireEvent.click(within(menu).getByRole("menuitem", { name: /To the top/ }));
  await waitFor(() => expect(calls).toContainEqual(["queueAdd", { taskId: "t1", start: true, position: 1, actor: "owner" }]));
  for (const [method, input] of calls) if (method === "queueAdd") expect(() => tasksRpcContract.queueAdd.input.parse({ ...(input as object), taskId: "01HZZZZZZZZZZZZZZZZZZZZZT5" })).not.toThrow();
  await waitFor(() => expect(button("Add to queue").disabled).toBe(false));
  menu = await openMenu();
  fireEvent.click(within(menu).getByRole("menuitem", { name: /To a session/ }));
  expect(await screen.findByText("chooser for queue")).toBeTruthy();
});

it("shows a refusal of the queue inline", async () => {
  handlers.queueAdd = () => { throw new Error("only a card that has not started can wait in the start queue"); };
  block();
  fireEvent.pointerDown(await screen.findByRole("button", { name: "Add to queue" }), { button: 0, ctrlKey: false });
  fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: /To the end/ }));
  expect((await screen.findByRole("alert")).textContent).toContain("not started");
});

it("asks for the model first in a project without Spawn Gate, and starts that agent as the lead", async () => {
  handlers.scheduleOptions = () => ({ mode: "preset" });
  block();
  await press("Start lead");
  await screen.findByTestId("picker");
  expect(started()).toEqual([]);
  expect(button("Start").disabled).toBe(true);
  fireEvent.click(button("Cancel"));
  expect(screen.queryByTestId("picker")).toBeNull();
  await press("Start lead");
  fireEvent.click(await screen.findByRole("button", { name: "Pick codex gpt-5" }));
  await press("Start");
  await waitFor(() => expect(started()).toEqual([{ taskId: "t1", actor: "owner", launch: { kind: "agent", lead: true, providerId: "codex", model: "gpt-5", reasoningLevel: "high", permissionMode: "auto" } }]));
  expect(() => tasksRpcContract.startNow.input.parse({ ...(started()[0] as object), taskId: "01HZZZZZZZZZZZZZZZZZZZZZT5" })).not.toThrow();
  await waitFor(() => expect(screen.queryByTestId("picker")).toBeNull());
});

it("starts nothing when the launch policy cannot be read", async () => {
  handlers.scheduleOptions = () => ({ mode: null, error: "could not read the Spawn Gate launch policy (timeout); try again" });
  block();
  await press("Start lead");
  await says(/Start refused.*could not read the Spawn Gate launch policy/);
  expect(started()).toEqual([]);
});
