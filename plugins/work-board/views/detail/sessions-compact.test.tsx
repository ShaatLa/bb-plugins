// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask } from "../../test-fixtures.js";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });

installTestPluginRuntime();
const { TaskSessions } = await import("./sessions");
const { TasksRefreshProvider } = await import("../../shell/refresh");

afterEach(cleanup);

const task = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT1", projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1", key: "EXA-12" });
type Status = "starting" | "working" | "idle" | "completed" | "failed";
const link = (n: number, title: string, role: string | null, liveStatus: Status = "idle", extra: object = {}) => ({ id: `01HZZZZZZZZZZZZZZZZZZZ${String(n).padStart(4, "0")}`, taskId: task.id, threadId: `thr_${n}`, presetName: "Preset", title, liveStatus, attachedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", role, historicalLead: false, ...extra });
type Link = ReturnType<typeof link>;
const catalog = { roles: [{ key: "lead", label: "Lead" }, { key: "reader", label: "Reader" }, { key: "critic", label: "Critic" }], revision: 1, explicit: true };
const model = (threadId: string) => ({ model: `model-${threadId}`, reasoningLevel: "high", permissionMode: "auto", serviceTier: "default", source: "client/turn/start" });

const pullRequest = { url: "https://github.com/acme/bb/pull/12", number: 12, title: "Ship the PR pill", state: "merged" as const, updatedAt: "2026-07-16T10:00:00.000Z", threadIds: ["thr_1"] };
function Sessions({ threads, retired = [], current = task, pullRequests }: { threads: Link[]; retired?: object[]; current?: typeof task; pullRequests?: (typeof pullRequest)[] }) {
  return <TasksRefreshProvider><TaskSessions task={current} threads={threads} pullRequests={pullRequests} unavailableThreadIds={[]} /><span data-retired={retired.length} /><button type="button">After</button></TasksRefreshProvider>;
}
const mount = (threads: Link[], options: { oracle?: object[]; retired?: object[]; task?: typeof task; pullRequests?: (typeof pullRequest)[]; rolesLoading?: boolean; defaults?: (args: { threadId: string; signal?: AbortSignal }) => unknown } = {}) => {
  const defaultExecutionOptions = vi.fn(options.defaults ?? (async ({ threadId }: { threadId: string }) => model(threadId)));
  const slot = renderSlot({ component: Sessions }, { threads, retired: options.retired, current: options.task, pullRequests: options.pullRequests }, {
    sdk: { threads: { defaultExecutionOptions } } as never,
    openUrl: () => true,
    rpc: { getSessionRoles: () => (options.rolesLoading ? new Promise(() => {}) : catalog), listTaskThreads: () => ({ taskThreads: threads, retiredLeads: options.retired ?? [], ...(options.oracle ? { oracleSessions: options.oracle } : {}) }) },
  });
  return { slot, defaultExecutionOptions };
};
const retiredLead = (n: number) => ({ id: `01HZZZZZZZZZZZZZZZZZZR${String(n).padStart(4, "0")}`, taskId: task.id, threadId: `thr_r${n}`, presetName: "Preset", title: `Retired ${n}`, attachedAt: "2026-01-01T00:00:00.000Z", retiredAt: "2026-01-03T00:00:00.000Z", reason: "archived", role: "lead", historicalLead: true });
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));
const opens = (slot: { queryAllByRole: (role: string, options: object) => HTMLElement[] }) => slot.queryAllByRole("button", { name: /^Open thread/ }).map((button) => button.getAttribute("aria-label"));

it("shows two lines per session: role and status, then model, short title and time, with the full title in the tooltip", async () => {
  const { slot } = mount([link(1, "EXA-12 Reader: Inspect logs", "reader", "working")]);
  const open = await slot.findByRole("button", { name: "Open thread EXA-12 Reader: Inspect logs" });
  expect(open.textContent).toBe("Inspect logs");
  const row = open.closest("[data-thread-status]")!;
  expect((within(row as HTMLElement).getByLabelText("Role of EXA-12 Reader: Inspect logs") as HTMLSelectElement).selectedOptions[0]!.textContent).toBe("Reader");
  expect(row.textContent).toContain("Working");
  await waitFor(() => expect(row.textContent).toContain("model-thr_1 · high"));
  expect(row.textContent).toMatch(/\d\d?\/\d\d?\/\d{4}|ago|just now/);
  expect(row.querySelectorAll("p, br, [class*=whitespace-normal]")).toHaveLength(0);
  expect(open.className).toContain("truncate");
  // The first line holds the role and the state; the second the model, the title and the time.
  const [state, detail] = [...row.querySelectorAll<HTMLElement>("[data-session-line]")];
  expect(row.querySelectorAll("[data-session-line]")).toHaveLength(2);
  expect(state!.getAttribute("data-session-line")).toBe("state");
  expect(state!.querySelector("select")).toBeTruthy();
  expect(state!.textContent).toContain("Working");
  expect(state!.contains(open)).toBe(false);
  expect(detail!.getAttribute("data-session-line")).toBe("detail");
  expect(detail!.contains(open)).toBe(true);
  expect(detail!.textContent).toMatch(/^model-thr_1 · high.*(\d\d?\/\d\d?\/\d{4}|ago|just now)$/);
  expect(detail!.querySelector("select")).toBeNull();
  // The role has room for its whole label: it is not held to a fixed narrow box.
  expect((state!.querySelector("select") as HTMLElement).className).not.toMatch(/w-\[4\.5rem\]/);
  // Keyboard focus shows the full title.
  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => open.focus());
  expect((await slot.findAllByText("EXA-12 Reader: Inspect logs")).some((node) => node.closest("[role=tooltip], [data-radix-popper-content-wrapper]"))).toBe(true);
});

it("keeps the pull request pill reachable after the title, in the original tab order, and opens it", async () => {
  const { slot } = mount([link(1, "Alpha", "reader", "working")], { pullRequests: [pullRequest] });
  const pill = (await slot.findByRole("link", { name: "Pull request #12: Ship the PR pill (Merged)" })) as HTMLAnchorElement;
  const open = slot.getByRole("button", { name: "Open thread Alpha" });
  expect(pill.closest("[data-session-pill]")!.parentElement).toBe(open.closest("[data-thread-status]")); // a row's own child: shown at the right of the first line, last in the tab order
  expect(open.compareDocumentPosition(pill) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(pill.href).toBe("https://github.com/acme/bb/pull/12");
  fireEvent.click(pill);
  expect(slot.navigateCalls).toContainEqual({ method: "openUrl", url: "https://github.com/acme/bb/pull/12" });
});

it.each([["starting", "Starting"], ["working", "Working"], ["idle", "Idle"], ["completed", "Completed"], ["failed", "Failed"]] as const)("names the %s status in visible text beside its dot", async (status, label) => {
  const { slot } = mount([link(1, "Alpha", null, status)]);
  const open = await slot.findByRole("button", { name: "Open thread Alpha" });
  const row = open.closest("[data-thread-status]") as HTMLElement;
  expect(row.getAttribute("data-thread-status")).toBe(status);
  const text = within(row).getByText(label);
  expect(text.textContent).toBe(label);
  expect(text.querySelector("[aria-hidden]")).toBeTruthy(); // the dot only adds to the text
});

it("shows the failed time as the last status change and keeps the failure marking", async () => {
  const { slot } = mount([link(1, "Broken", "reader", "failed", { attachedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-02-02T00:00:00.000Z" })]);
  const row = (await slot.findByRole("button", { name: "Open thread Broken" })).closest("[data-thread-status]") as HTMLElement;
  expect(row.className).toContain("border-destructive");
  expect(row.querySelector('[title^="Failed "]')?.getAttribute("title")).toBe(`Failed ${new Date("2026-02-02T00:00:00.000Z").toLocaleDateString()}`);
});

it("gives the failed row the usual inner space and bleeds its box outward, so its content stays on the sibling rows' edge", async () => {
  const { slot } = mount([link(1, "Broken", "reader", "failed"), link(2, "Busy", "reader", "working")]);
  const failed = (await slot.findByRole("button", { name: "Open thread Broken" })).closest("[data-thread-status]") as HTMLElement;
  const sibling = (await slot.findByRole("button", { name: "Open thread Busy" })).closest("[data-thread-status]") as HTMLElement;
  const classes = (row: HTMLElement) => row.className.split(/\s+/);
  expect(classes(failed)).toEqual(expect.arrayContaining(["px-2", "-mx-2", "border", "rounded"]));
  expect(classes(failed)).not.toContain("px-1");
  // The two-line layout is the same as a sibling's: a column of the same lines.
  expect(classes(failed)).toEqual(expect.arrayContaining(["flex", "min-w-0", "flex-col"]));
  expect(failed.querySelectorAll("[data-session-line]")).toHaveLength(2);
  expect(classes(sibling).some((name) => /^(-mx|px)-/.test(name))).toBe(false);
});

it("shows the lead, the working, failed, starting and role-less sessions at once and the rest behind a counted button", async () => {
  const threads = [link(1, "Idle A", "reader"), link(2, "Lead", "lead", "completed"), link(3, "Busy", "reader", "working"), link(4, "Roleless", null, "completed"), link(5, "Idle B", "critic", "completed"), link(6, "Broke", "critic", "failed"), link(7, "Boot", "critic", "starting")];
  const { slot } = mount(threads, { retired: [retiredLead(1)] });
  await slot.findByRole("group", { name: "Current lead" });
  expect(opens(slot)).toEqual(["Open thread Lead", "Open thread Busy", "Open thread Roleless", "Open thread Broke", "Open thread Boot"]);
  const more = slot.getByRole("button", { name: "3 more sessions" }); // two idle or completed sessions and one leader in history
  expect(more.getAttribute("aria-expanded")).toBe("false");
  expect(slot.queryByText("Retired 1")).toBeNull();
  fireEvent.click(more);
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect(slot.getByRole("button", { name: "3 more sessions" })).toBe(more); // the count does not change when opened
  expect(document.getElementById(more.getAttribute("aria-controls")!)).toBeTruthy();
  expect(opens(slot)).toEqual(["Open thread Lead", "Open thread Busy", "Open thread Roleless", "Open thread Broke", "Open thread Boot", "Open thread Idle A", "Open thread Idle B"]);
  expect(slot.getByText("Retired 1").closest("[data-retired-lead]")!.querySelectorAll("button, select, a")).toHaveLength(0);
});

it("shows a single hidden row at once, without a button", async () => {
  const { slot } = mount([link(1, "Busy", "reader", "working"), link(2, "Quiet", "reader", "idle", { title: "Quiet" })]);
  await slot.findByRole("button", { name: "Open thread Quiet" });
  expect(slot.queryByRole("button", { name: /more session/ })).toBeNull();
  cleanup();
  const history = mount([link(1, "Busy", "reader", "working")], { retired: [retiredLead(2)] });
  await history.slot.findByText("Retired 2");
  expect(history.slot.queryByRole("button", { name: /more session/ })).toBeNull();
});

it("counts all, working and failed sessions in the header while the list is collapsed, and counts zero", async () => {
  const { slot } = mount([link(1, "A", "reader", "idle"), link(2, "B", "reader", "working"), link(3, "C", "reader", "starting"), link(4, "D", "critic", "failed"), link(5, "E", "critic", "completed"), link(6, "F", "critic", "idle")], { retired: [retiredLead(1)] });
  const sessions = await slot.findByRole("region", { name: "Sessions" });
  expect(within(sessions).getByText("6 total")).toBeTruthy(); // the history of leaders is not counted
  expect(within(sessions).getByText("1 working")).toBeTruthy(); // starting is not working
  expect(within(sessions).getByText("1 failed")).toBeTruthy();
  cleanup();
  const empty = mount([]);
  const none = await empty.slot.findByRole("region", { name: "Sessions" });
  expect(within(none).getByText("0 total")).toBeTruthy();
  expect(within(none).queryByText(/working|failed/)).toBeNull();
});

it("folds the same role and original title into one row, expands it, and shows the members with the single-session row", async () => {
  const same = "EXA-12 Reader: Inspect logs";
  const threads = [link(1, same, "reader", "idle"), link(2, same, "reader", "completed"), link(3, same, "reader", "idle"), link(4, "Inspect logs", "reader", "idle"), link(5, same, "critic", "idle")];
  const { slot } = mount(threads);
  fireEvent.click(await slot.findByRole("button", { name: /more sessions/ }));
  const group = slot.getByRole("button", { name: "Reader ×3" });
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(slot.getAllByRole("button", { name: `Open thread ${same}` })).toHaveLength(1); // the critic with the same title is a row of its own, not a member
  expect(slot.getAllByRole("button", { name: "Open thread Inspect logs" })).toHaveLength(1);
  fireEvent.click(group);
  expect(group.getAttribute("aria-expanded")).toBe("true");
  const panel = document.getElementById(group.getAttribute("aria-controls")!)!;
  expect(within(panel).getAllByRole("button", { name: `Open thread ${same}` })).toHaveLength(3);
  expect(within(panel).getAllByRole("combobox")).toHaveLength(3);
  expect(panel.contains(group)).toBe(false); // no control sits inside the trigger
  expect(group.querySelector("button, select, a")).toBeNull();
});

it("opens a group that holds a working session by default, keeps the attention on its row when closed, and reopens it for a new one", async () => {
  const same = "Review";
  const threads = [link(1, same, "reader", "working"), link(2, same, "reader", "idle"), link(3, same, "reader", "failed")];
  const { slot } = mount(threads);
  const group = await slot.findByRole("button", { name: /^Reader ×3/ });
  expect(group.getAttribute("aria-expanded")).toBe("true");
  expect(slot.getAllByRole("button", { name: `Open thread ${same}` })).toHaveLength(3);
  fireEvent.click(group);
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(group.textContent).toContain("1 working");
  expect(group.textContent).toContain("1 failed");
  expect(slot.queryAllByRole("button", { name: `Open thread ${same}` })).toHaveLength(0);
  expect(slot.queryByRole("button", { name: /more session/ })).toBeNull(); // the group sits before the disclosure

  const quiet = [link(1, same, "reader", "idle"), link(2, same, "reader", "idle"), link(3, "Other", "critic", "idle")];
  cleanup();
  const next = mount(quiet);
  fireEvent.click(await next.slot.findByRole("button", { name: /more sessions/ }));
  const closed = next.slot.getByRole("button", { name: "Reader ×2" });
  expect(closed.getAttribute("aria-expanded")).toBe("false");
  next.slot.rerender(<Sessions threads={[link(1, same, "reader", "working"), quiet[1]!, quiet[2]!]} />);
  await waitFor(() => expect(next.slot.getByRole("button", { name: /^Reader ×2/ }).getAttribute("aria-expanded")).toBe("true"));
});

it("keeps a row where it is while one of its controls has focus after it lost attention, then lets focus move on before hiding it", async () => {
  const idle = [link(1, "Alpha", "reader", "working"), link(2, "Beta", "reader", "idle"), link(3, "Gamma", "reader", "idle")];
  const { slot } = mount(idle);
  const select = await slot.findByLabelText("Role of Alpha");
  const next = slot.getByRole("button", { name: /more sessions/ });
  act(() => select.focus());
  slot.rerender(<Sessions threads={[link(1, "Alpha", "reader", "idle"), idle[1]!, idle[2]!]} />);
  await settle();
  expect(slot.getByLabelText("Role of Alpha")).toBe(select); // not remounted
  expect(document.activeElement).toBe(select);
  expect(slot.getByRole("button", { name: /more sessions/ }).textContent).toContain("2 more sessions");
  // Focus moves to the next control; only then does the row go behind the button.
  fireEvent.blur(select, { relatedTarget: next });
  act(() => next.focus());
  await waitFor(() => expect(slot.queryByLabelText("Role of Alpha")).toBeNull());
  expect(document.activeElement).toBe(slot.getByRole("button", { name: /more sessions/ }));
});

it("puts a session that becomes working in the rows shown at once without opening the list", async () => {
  const quiet = [link(1, "Alpha", "reader", "idle"), link(2, "Beta", "reader", "idle")];
  const { slot } = mount(quiet);
  await slot.findByRole("button", { name: "2 more sessions" });
  slot.rerender(<Sessions threads={[link(1, "Alpha", "reader", "working"), quiet[1]!]} />);
  await slot.findByRole("button", { name: "Open thread Alpha" });
  expect(slot.queryByRole("button", { name: /more session/ })).toBeNull(); // one row left behind: shown at once
});

it("leaves no hidden interactive row in the tab order", async () => {
  const { slot } = mount([link(1, "Alpha", "reader", "working"), link(2, "Beta", "reader", "idle"), link(3, "Gamma", "critic", "idle"), link(4, "S", "reader", "idle"), link(5, "S", "reader", "idle")]);
  await slot.findByRole("button", { name: "Open thread Alpha" });
  const section = slot.getByRole("region", { name: "Sessions" });
  const tabbable = () => [...section.querySelectorAll<HTMLElement>("button, select, a[href]")].filter((node) => !node.closest("[hidden]")).map((node) => node.getAttribute("aria-label") ?? node.textContent);
  expect(tabbable()).toEqual(["Send to another thread", "Role of Alpha", "Open thread Alpha", "4 more sessions"]);
  expect(tabbable().some((name) => /Beta|Gamma/.test(name ?? ""))).toBe(false);
});

it("reads the model of visible rows only, once, with at most four reads at once", async () => {
  let running = 0;
  let peak = 0;
  const release: (() => void)[] = [];
  const threads = Array.from({ length: 7 }, (_, index) => link(index + 1, `Busy ${index + 1}`, null, "working")).concat([link(8, "Hidden 1", "reader", "idle"), link(9, "Hidden 2", "reader", "idle")]);
  const { slot, defaultExecutionOptions } = mount(threads, { defaults: ({ threadId }) => new Promise((resolve) => { running++; peak = Math.max(peak, running); release.push(() => { running--; resolve(model(threadId)); }); }) });
  await waitFor(() => expect(defaultExecutionOptions).toHaveBeenCalledTimes(4));
  expect(peak).toBe(4);
  while (release.length) { act(() => release.shift()!()); await settle(); }
  expect(peak).toBe(4);
  expect(defaultExecutionOptions.mock.calls.map(([args]) => args.threadId).sort()).toEqual(threads.slice(0, 7).map((item) => item.threadId).sort());
  slot.rerender(<Sessions threads={threads.map((item) => ({ ...item }))} />); // a poll with the same statuses reads nothing
  await settle();
  expect(defaultExecutionOptions).toHaveBeenCalledTimes(7);
});

it("reads a row's model again when its status changes, and shows the stored label when the read fails", async () => {
  let fail = true;
  const { slot, defaultExecutionOptions } = mount([link(1, "Alpha", null, "working")], { defaults: async ({ threadId }) => { if (fail) throw new Error("unreadable"); return model(threadId); } });
  const row = (await slot.findByRole("button", { name: "Open thread Alpha" })).closest("[data-thread-status]") as HTMLElement;
  await waitFor(() => expect(defaultExecutionOptions).toHaveBeenCalledTimes(1));
  await settle();
  expect(row.textContent).toContain("Preset"); // the row was drawn at once and still works
  expect(row.textContent).not.toContain("model-");
  fail = false;
  slot.rerender(<Sessions threads={[link(1, "Alpha", null, "idle")]} />);
  await waitFor(() => expect(row.textContent).toContain("model-thr_1 · high"));
  expect(defaultExecutionOptions).toHaveBeenCalledTimes(2);
});

it("aborts the reads and ignores late answers when the card closes", async () => {
  let signal: AbortSignal | undefined;
  let finish: (() => void) | undefined;
  const { slot, defaultExecutionOptions } = mount([link(1, "Alpha", null, "working")], { defaults: ({ threadId, signal: given }) => new Promise((resolve) => { signal = given; finish = () => resolve(model(threadId)); }) });
  await waitFor(() => expect(defaultExecutionOptions).toHaveBeenCalledTimes(1));
  slot.unmount();
  expect(signal?.aborted).toBe(true);
  expect(() => finish?.()).not.toThrow();
  await settle();
});

// Reads the test answers by hand: each call waits for `resolve`, and an aborted call rejects.
function controlled() {
  const calls: { threadId: string; signal: AbortSignal | undefined; done: boolean; resolve: (modelName: string) => void }[] = [];
  const defaults = ({ threadId, signal }: { threadId: string; signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const call = { threadId, signal, done: false, resolve: (modelName: string) => { call.done = true; resolve({ ...model(threadId), model: modelName }); } };
    calls.push(call);
    signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
  return { calls, defaults };
}
const inTooltip = (nodes: HTMLElement[]) => nodes.some((node) => node.closest("[role=tooltip], [data-radix-popper-content-wrapper]"));

it("keeps the focused member of a group on screen when the group stops needing attention, and hands focus on", async () => {
  const same = "Review";
  const start = [link(1, same, "reader", "working"), link(2, same, "reader", "idle"), link(3, "Other", "critic", "idle")];
  const { slot } = mount(start);
  const group = await slot.findByRole("button", { name: /^Reader ×2/ });
  expect(group.getAttribute("aria-expanded")).toBe("true");
  const first = slot.getAllByRole("button", { name: `Open thread ${same}` })[0]!;
  act(() => first.focus());
  slot.rerender(<Sessions threads={[link(1, same, "reader", "idle"), start[1]!, start[2]!]} />);
  await settle();
  expect(first.isConnected).toBe(true);
  expect(document.activeElement).toBe(first);
  expect(slot.getByRole("button", { name: /^Reader ×2/ }).getAttribute("aria-expanded")).toBe("true");
  // Tab on to the other member: the group stays open around it.
  const second = slot.getAllByRole("button", { name: `Open thread ${same}` })[1]!;
  act(() => second.focus());
  await settle();
  expect(second.isConnected).toBe(true);
  expect(document.activeElement).toBe(second);
  // Tab on to the row shown beside the group: the group closes behind focus, which stays on that row's control.
  const other = slot.getByLabelText("Role of Other");
  act(() => other.focus());
  await waitFor(() => expect(slot.queryAllByRole("button", { name: `Open thread ${same}` })).toHaveLength(0));
  expect(other.isConnected).toBe(true);
  expect(document.activeElement).toBe(other);
  // Tab out of the list: everything folds behind the counted button, and focus is where it went.
  const after = slot.getByRole("button", { name: "After" });
  act(() => after.focus());
  await waitFor(() => expect(slot.getByRole("button", { name: "3 more sessions" })).toBeTruthy());
  expect(document.activeElement).toBe(after);
});

it("lets Tab reach the single row shown beside a row that stopped needing attention, and folds both only once focus has left", async () => {
  const start = [link(1, "Alpha", "reader", "working"), link(2, "Beta", "reader", "idle")];
  const { slot } = mount(start);
  const alpha = await slot.findByRole("button", { name: "Open thread Alpha" });
  expect(slot.queryByRole("button", { name: /more session/ })).toBeNull(); // the one hidden row is shown at once
  act(() => alpha.focus());
  slot.rerender(<Sessions threads={[link(1, "Alpha", "reader", "idle"), start[1]!]} />);
  await settle();
  expect(document.activeElement).toBe(alpha); // held: still among the rows shown at once
  // Tab: the exception for one hidden row stops applying, but the row focus is going to must stay.
  const beta = slot.getByLabelText("Role of Beta");
  act(() => beta.focus());
  await settle();
  expect(beta.isConnected).toBe(true);
  expect(document.activeElement).toBe(beta);
  expect(slot.queryByRole("button", { name: /more session/ })).toBeNull();
  // Shift+Tab back to the row that went idle.
  const alphaAgain = slot.getByRole("button", { name: "Open thread Alpha" });
  act(() => alphaAgain.focus());
  await settle();
  expect(alphaAgain.isConnected).toBe(true);
  expect(document.activeElement).toBe(alphaAgain);
  expect(slot.getByLabelText("Role of Beta").isConnected).toBe(true);
  // Tab out: both fold behind the counted button and focus stays on the control it reached.
  const after = slot.getByRole("button", { name: "After" });
  act(() => after.focus());
  await waitFor(() => expect(slot.getByRole("button", { name: "2 more sessions" })).toBeTruthy());
  expect(slot.queryByRole("button", { name: "Open thread Alpha" })).toBeNull();
  expect(document.activeElement).toBe(after);
});

it("shows the whole role name of a session whose role cannot be changed, on keyboard focus: archived card and roles still loading", async () => {
  const archived = makeTask({ id: task.id, projectId: task.projectId, key: "EXA-12", archivedAt: "2026-01-05T00:00:00.000Z" });
  const { slot } = mount([link(1, "Alpha", "lead", "working")], { task: archived });
  const select = (await slot.findByLabelText("Role of Alpha")) as HTMLSelectElement;
  expect(select.disabled).toBe(true);
  const stop = select.parentElement!;
  expect(stop.tabIndex).toBe(0);
  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => stop.focus());
  expect(inTooltip(await slot.findAllByText("Active lead"))).toBe(true);
  cleanup();

  const loading = mount([link(1, "Beta", "reader", "working")], { rolesLoading: true });
  const row = (await loading.slot.findByRole("button", { name: "Open thread Beta" })).closest("[data-thread-status]") as HTMLElement;
  expect(row.querySelector("select")).toBeNull();
  const wait = row.querySelector<HTMLElement>('[tabindex="0"]')!;
  expect(wait.textContent).toBe("reader");
  fireEvent.keyDown(document.body, { key: "Tab" });
  act(() => wait.focus());
  expect(inTooltip(await loading.slot.findAllByText("reader"))).toBe(true);
  cleanup();

  // A list that can be changed shows its name when opened and takes no extra tab stop.
  const live = mount([link(1, "Gamma", "reader", "working")]);
  const liveRow = (await live.slot.findByRole("button", { name: "Open thread Gamma" })).closest("[data-thread-status]") as HTMLElement;
  expect(liveRow.querySelector('[tabindex="0"]')).toBeNull();
});

it("reads again after the answer when the status changed while the read ran, one read per session at a time", async () => {
  const { calls, defaults } = controlled();
  const { slot } = mount([link(1, "Alpha", null, "working")], { defaults });
  const row = (await slot.findByRole("button", { name: "Open thread Alpha" })).closest("[data-thread-status]") as HTMLElement;
  await waitFor(() => expect(calls).toHaveLength(1));
  slot.rerender(<Sessions threads={[link(1, "Alpha", null, "starting")]} />);
  await settle();
  expect(calls).toHaveLength(1);
  act(() => calls[0]!.resolve("first"));
  await waitFor(() => expect(calls).toHaveLength(2));
  act(() => calls[1]!.resolve("second"));
  await waitFor(() => expect(row.textContent).toContain("second · high"));
  expect(calls).toHaveLength(2);
});

it("restarts the read of a row that moved behind the list while it ran, and shows only the newest answer", async () => {
  const { calls, defaults } = controlled();
  const { slot } = mount([link(1, "Alpha", "reader", "working")], { defaults });
  await waitFor(() => expect(calls).toHaveLength(1));
  slot.rerender(<Sessions threads={[link(1, "Alpha", "reader", "idle")]} />);
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[0]!.signal!.aborted).toBe(true);
  act(() => calls[0]!.resolve("stale"));
  act(() => calls[1]!.resolve("newest"));
  const row = (await slot.findByRole("button", { name: "Open thread Alpha" })).closest("[data-thread-status]") as HTMLElement;
  await waitFor(() => expect(row.textContent).toContain("newest · high"));
  expect(row.textContent).not.toContain("stale");
});

it("reads a queued row once, for the status it has when its turn comes", async () => {
  const { calls, defaults } = controlled();
  const five = Array.from({ length: 5 }, (_, index) => link(index + 1, `Busy ${index + 1}`, null, "working"));
  const { slot } = mount(five, { defaults });
  await waitFor(() => expect(calls).toHaveLength(4));
  slot.rerender(<Sessions threads={[...five.slice(0, 4), link(5, "Busy 5", null, "starting")]} />);
  await settle();
  expect(calls).toHaveLength(4);
  act(() => calls[0]!.resolve("done"));
  await waitFor(() => expect(calls).toHaveLength(5));
  expect(calls[4]!.threadId).toBe("thr_5");
  act(() => calls[4]!.resolve("fifth"));
  await settle();
  expect(calls.filter((call) => call.threadId === "thr_5")).toHaveLength(1);
  const row = slot.getByRole("button", { name: "Open thread Busy 5" }).closest("[data-thread-status]") as HTMLElement;
  expect(row.textContent).toContain("fifth · high");
});

it("reads a visible row again after a minute, on the next update with the same status and timestamp", async () => {
  let now = Date.parse("2026-02-01T00:00:00.000Z");
  const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const same = () => [link(1, "Alpha", null, "working")];
    const { slot, defaultExecutionOptions } = mount(same());
    await waitFor(() => expect(defaultExecutionOptions).toHaveBeenCalledTimes(1));
    await settle();
    now += 30_000;
    slot.rerender(<Sessions threads={same()} />);
    await settle();
    expect(defaultExecutionOptions).toHaveBeenCalledTimes(1);
    now += 31_000;
    slot.rerender(<Sessions threads={same()} />);
    await waitFor(() => expect(defaultExecutionOptions).toHaveBeenCalledTimes(2));
  } finally {
    spy.mockRestore();
  }
});

it("gives up the reads of rows that were collapsed, queued or running, so none starts for them while the pool is full", async () => {
  const { calls, defaults } = controlled();
  const quiet = Array.from({ length: 6 }, (_, index) => link(index + 2, `Quiet ${index + 1}`, "reader", "idle"));
  const { slot } = mount([link(1, "Busy", "reader", "working"), ...quiet], { defaults });
  await waitFor(() => expect(calls).toHaveLength(1)); // only the visible row so far
  const more = await slot.findByRole("button", { name: "6 more sessions" });
  fireEvent.click(more);
  await waitFor(() => expect(calls).toHaveLength(4)); // the visible row and three of six: the pool is full, three wait
  fireEvent.click(more);
  await waitFor(() => expect(calls.filter((call) => call.signal!.aborted)).toHaveLength(3));
  expect(calls[0]!.signal!.aborted).toBe(false); // the visible row keeps its read
  act(() => calls[0]!.resolve("busy"));
  await settle();
  expect(calls).toHaveLength(4); // finishing it started nothing for the hidden rows
  fireEvent.click(more);
  await waitFor(() => expect(calls).toHaveLength(8)); // a row shown again is read again, four at a time
  expect(calls.filter((call) => !call.done && !call.signal!.aborted)).toHaveLength(4);
});

it("keeps focus on a row in the opened list when a promotion leaves one hidden row, and folds only after focus left", async () => {
  const quiet = [link(1, "Alpha", "reader", "idle"), link(2, "Beta", "reader", "idle")];
  const { slot } = mount(quiet);
  const more = await slot.findByRole("button", { name: "2 more sessions" });
  fireEvent.click(more);
  const beta = slot.getByRole("button", { name: "Open thread Beta" });
  act(() => beta.focus());
  slot.rerender(<Sessions threads={[link(1, "Alpha", "reader", "working"), quiet[1]!]} />);
  await settle();
  expect(beta.isConnected).toBe(true);
  expect(document.activeElement).toBe(beta); // the one-row exception does not replace the list under it
  expect(slot.getByRole("button", { name: "1 more session" })).toBe(more);
  // Focus on to the control after the list: the one hidden row is then shown at once, and focus stays where it went.
  const after = slot.getByRole("button", { name: "After" });
  act(() => after.focus());
  await waitFor(() => expect(slot.queryByRole("button", { name: /more session/ })).toBeNull());
  expect(slot.getByRole("button", { name: "Open thread Beta" })).toBeTruthy();
  expect(slot.getByRole("button", { name: "Open thread Alpha" })).toBeTruthy();
  expect(document.activeElement).toBe(after);
});

it("keeps focus on the counted button when promotions leave one or no hidden row, and lets Tab go on into the list", async () => {
  const quiet = [link(1, "Alpha", "reader", "idle"), link(2, "Beta", "reader", "idle")];
  const { slot } = mount(quiet);
  const more = await slot.findByRole("button", { name: "2 more sessions" });
  act(() => more.focus());
  slot.rerender(<Sessions threads={[link(1, "Alpha", "reader", "working"), quiet[1]!]} />);
  await settle();
  expect(slot.getByRole("button", { name: "1 more session" })).toBe(more);
  expect(document.activeElement).toBe(more);
  slot.rerender(<Sessions threads={[link(1, "Alpha", "reader", "working"), link(2, "Beta", "reader", "working")]} />);
  await settle();
  expect(slot.getByRole("button", { name: "0 more sessions" })).toBe(more);
  expect(document.activeElement).toBe(more);
  // Tab from the button: the first control after it is outside the list.
  const after = slot.getByRole("button", { name: "After" });
  act(() => after.focus());
  await waitFor(() => expect(slot.queryByRole("button", { name: /more session/ })).toBeNull());
  expect(document.activeElement).toBe(after);
  // Shift+Tab back: nothing hidden is left, so the button does not return.
  const lastRow = slot.getAllByRole("button", { name: /^Open thread/ }).at(-1)!;
  act(() => lastRow.focus());
  await settle();
  expect(document.activeElement).toBe(lastRow);
  expect(slot.queryByRole("button", { name: /more session/ })).toBeNull();
});

it("keeps the focused row inside the opened list when it becomes working, and moves it up after focus left", async () => {
  const quiet = [link(1, "Alpha", "reader", "idle"), link(2, "Beta", "reader", "idle"), link(3, "Gamma", "critic", "idle")];
  const { slot } = mount(quiet);
  const more = await slot.findByRole("button", { name: "3 more sessions" });
  fireEvent.click(more);
  const beta = slot.getByRole("button", { name: "Open thread Beta" });
  act(() => beta.focus());
  slot.rerender(<Sessions threads={[quiet[0]!, link(2, "Beta", "reader", "working"), quiet[2]!]} />);
  await settle();
  expect(beta.isConnected).toBe(true); // not carried to the rows shown at once while it has focus
  expect(document.activeElement).toBe(beta);
  expect(slot.getByRole("button", { name: "3 more sessions" })).toBe(more);
  // Tab to the next row of the list: its control keeps focus too.
  const gamma = slot.getByLabelText("Role of Gamma");
  act(() => gamma.focus());
  await settle();
  expect(gamma.isConnected).toBe(true);
  expect(document.activeElement).toBe(gamma);
  const after = slot.getByRole("button", { name: "After" });
  act(() => after.focus());
  await waitFor(() => expect(slot.getByRole("button", { name: "2 more sessions" })).toBeTruthy());
  expect(document.activeElement).toBe(after);
  const section = slot.getByRole("region", { name: "Sessions" });
  expect(within(section).getByRole("button", { name: "Open thread Beta" }).closest("[data-thread-status]")!.getAttribute("data-thread-status")).toBe("working");
});

it("does not let a read from before working, idle, working vouch for the returned status, with an unchanged timestamp", async () => {
  const { calls, defaults } = controlled();
  const at = (liveStatus: Status) => [link(1, "Alpha", null, liveStatus)]; // the same updatedAt every time
  const { slot } = mount(at("working"), { defaults });
  const row = (await slot.findByRole("button", { name: "Open thread Alpha" })).closest("[data-thread-status]") as HTMLElement;
  await waitFor(() => expect(calls).toHaveLength(1));
  slot.rerender(<Sessions threads={at("idle")} />);
  await settle();
  slot.rerender(<Sessions threads={at("working")} />);
  await settle();
  expect(calls).toHaveLength(1); // one read at a time
  act(() => calls[0]!.resolve("older"));
  await waitFor(() => expect(calls).toHaveLength(2)); // the answer from before the two changes does not stand for the present
  act(() => calls[1]!.resolve("newest"));
  await waitFor(() => expect(row.textContent).toContain("newest · high"));
  expect(calls).toHaveLength(2);
});

it.each([["started", null], ["ended", "2026-01-03T00:00:00.000Z"]] as const)("shows the card's Oracle, %s, with its chat and no role picker, outside the counted rest", async (word, endedAt) => {
  const threads = [link(1, "A", "reader", "idle"), link(2, "B", "reader", "idle"), link(3, "C", "critic", "completed")];
  const { slot } = mount(threads, { oracle: [{ threadId: "thr_oracle", role: "oracle", startedAt: "2026-01-01T00:00:00.000Z", endedAt }] });
  const open = await slot.findByRole("button", { name: "Open thread Oracle · EXA-12" });
  const row = open.closest("[data-oracle-session]") as HTMLElement;
  expect(row.textContent).toMatch(new RegExp(`^Oracle.*${word} `));
  expect(row.querySelector("select")).toBeNull();
  expect(slot.getByRole("button", { name: /more sessions/ }).textContent).toContain("3 more sessions");
  expect(within(slot.getByRole("region", { name: "Sessions" })).getByText("4 total")).toBeTruthy();
  fireEvent.click(open);
  await waitFor(() => expect(JSON.stringify(slot.navigateCalls)).toContain("thr_oracle"));
});

it("does not offer the oracle role, even from a catalog that lists it", async () => {
  catalog.roles.push({ key: "oracle", label: "Oracle" });
  try {
    const { slot } = mount([link(1, "Alpha", "reader")]);
    const picker = (await slot.findByLabelText("Role of Alpha")) as HTMLSelectElement;
    expect([...picker.options].map((option) => option.value)).toEqual(["", "lead", "reader", "critic"]);
  } finally { catalog.roles.pop(); }
});
