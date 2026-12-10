// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { PICKER_CAP, PICKER_PAGE, ThreadPickerDialog } from "./thread-picker-dialog";

Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
  close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

type Row = { id: string; projectId: string; parentThreadId: string | null; title: string; status: string; deletedAt: number | null; archivedAt: number | null; visibility: string };
const thread = (projectId: string, id: string, title: string, parentThreadId: string | null = null, extra: Partial<Row> = {}): Row =>
  ({ id, projectId, parentThreadId, title, status: "idle", deletedAt: null, archivedAt: null, visibility: "visible", ...extra });
const many = (projectId: string, count: number, prefix = projectId) => Array.from({ length: count }, (_, i) => thread(projectId, `thr_${prefix}session${String(i + 1).padStart(5, "0")}`, `${prefix} session ${i + 1}`));
type Call = { projectId?: string; hasParent?: boolean; offset?: number; limit?: number; threadIds?: readonly string[]; archived?: boolean; signal?: AbortSignal };

/** A fake BB: pages of top-level and child sessions per project, every call recorded. `fail` and `hold` let a test break or stall one request. */
function bb(projects: { id: string; name: string; updatedAt: number }[], rows: Row[], hooks: { fail?: (call: Call) => boolean; hold?: (call: Call) => Promise<void> | undefined } = {}) {
  const calls: Call[] = [];
  const list = vi.fn(async (call: Call) => {
    calls.push(call);
    await hooks.hold?.(call);
    if (call.signal?.aborted) throw new DOMException("aborted", "AbortError");
    if (hooks.fail?.(call)) throw new Error("boom");
    if (call.threadIds) return rows.filter(row => call.threadIds!.includes(row.id));
    const matching = rows.filter(row => row.projectId === call.projectId && (call.hasParent ? row.parentThreadId !== null : row.parentThreadId === null));
    return matching.slice(call.offset ?? 0, (call.offset ?? 0) + (call.limit ?? 50));
  });
  const projectList = vi.fn(async (_args?: unknown) => projects);
  return { calls, list, projectList, sdk: { projects: { list: projectList }, threads: { list } } };
}
function open(fake: ReturnType<typeof bb>, onSelect: (id: string) => Promise<void> = async () => {}) {
  const onClose = vi.fn();
  const slot = renderSlot({ component: () => <ThreadPickerDialog onSelect={onSelect} onClose={onClose} /> }, {}, { sdk: fake.sdk as never });
  return { slot, onClose };
}
const filter = async (slot: ReturnType<typeof open>["slot"], text: string) => { await act(async () => { fireEvent.change(slot.getByRole("textbox", { name: "Filter sessions" }), { target: { value: text } }); }); };
const tops = (calls: Call[], projectId: string) => calls.filter(call => call.projectId === projectId && !call.hasParent && !call.threadIds).map(call => call.offset);
const A = { id: "proj_a", name: "Alpha Project", updatedAt: 20 }, B = { id: "proj_b", name: "Beta Project", updatedAt: 10 };

test("lists sessions of every project with project, session and status; top-level first, sub-sessions collapsed and loaded on demand", async () => {
  const rows = [thread("proj_a", "thr_a_top", "Alpha lead"), thread("proj_a", "thr_a_child", "Alpha child", "thr_a_top"), thread("proj_b", "thr_b_top", "Beta manager", null, { status: "running" }), thread("proj_b", "thr_b_gone", "Archived one", null, { archivedAt: 1 })];
  const fake = bb([B, A], rows);
  const { slot } = open(fake);
  await slot.findByText("Alpha lead");
  expect(fake.projectList).toHaveBeenCalledWith(expect.objectContaining({ includePersonal: true }));
  // Groups follow project activity; each row carries the project name.
  expect(slot.getAllByRole("heading", { level: 3 }).map(heading => heading.textContent)).toEqual(["Alpha Project", "Beta Project"]);
  const dialog = slot.getByRole("dialog", { hidden: true });
  expect(within(dialog).getByText("Beta manager").closest("button")!.textContent).toBe("Beta ProjectBeta managerrunning");
  expect(within(dialog).queryByText("Archived one")).toBeNull();
  // Every first load asks for top-level sessions only, per project, with its own cursor.
  expect(fake.calls.every(call => call.hasParent === false && call.projectId)).toBe(true);
  expect(within(dialog).queryByText("Alpha child")).toBeNull();
  const summary = within(dialog).getAllByText("Sub-sessions")[0];
  expect(summary.closest("details")!.open).toBe(false);
  await act(async () => { summary.closest("details")!.open = true; fireEvent(summary.closest("details")!, new Event("toggle")); });
  expect(await within(dialog).findByText("Alpha child")).toBeTruthy();
  expect(fake.calls.at(-1)).toMatchObject({ projectId: "proj_a", hasParent: true, offset: 0 });
});

test("a session on the 55th line of its own project is reached by Load more, by project name and by id; the other project's cursor is separate", async () => {
  const rows = [...many("proj_a", 60, "a"), ...many("proj_b", 60, "b")];
  const target = rows.find(row => row.title === "b session 55")!;
  // Load more in B
  const first = bb([A, B], rows);
  const { slot } = open(first);
  await slot.findByText("a session 1");
  expect(slot.queryByText("b session 55")).toBeNull();
  const group = slot.getByRole("region", { name: "Beta Project", hidden: true });
  await act(async () => { fireEvent.click(within(group).getByRole("button", { name: "Load more sessions" })); });
  expect(await slot.findByText("b session 55")).toBeTruthy();
  expect(tops(first.calls, "proj_b")).toEqual([0, 50]);
  expect(tops(first.calls, "proj_a")).toEqual([0]);
  cleanup();
  // Filter by B's name: B's later pages are read in the background, A's session titles stay out.
  const second = bb([A, B], rows);
  const view = open(second);
  await view.slot.findByText("a session 1");
  await filter(view.slot, "BETA PROJECT");
  expect(await view.slot.findByText("b session 55")).toBeTruthy();
  expect(tops(second.calls, "proj_b")).toEqual([0, 50]);
  expect(view.slot.queryByText("a session 1")).toBeNull();
  cleanup();
  // Filter by id: asked for directly, however deep in its project.
  const third = bb([A, B], rows);
  const byId = open(third);
  await byId.slot.findByText("a session 1");
  await filter(byId.slot, target.id);
  const match = await byId.slot.findByRole("region", { name: "Matching id", hidden: true });
  expect(within(match).getByText("b session 55")).toBeTruthy();
  expect(third.calls.some(call => call.threadIds?.[0] === target.id)).toBe(true);
  await act(async () => { fireEvent.click(within(match).getByText("b session 55")); });
});

test("the filter matches project name, session title and id of the rows already loaded", async () => {
  const rows = [thread("proj_a", "thr_alpha0001", "Release notes"), thread("proj_b", "thr_beta00002", "Release notes"), thread("proj_b", "thr_beta00003", "Other")];
  const { slot } = open(bb([A, B], rows));
  await slot.findByText("Other");
  await filter(slot, "beta");
  expect(slot.getAllByText(/^(Release notes|Other)$/).length).toBe(2); // all of B, nothing of A
  await filter(slot, "alpha project release");
  expect(slot.getAllByText("Release notes").length).toBe(1);
  await filter(slot, "beta00003");
  expect(slot.queryByText("Release notes")).toBeNull();
  expect(slot.getByText("Other")).toBeTruthy();
  await filter(slot, "nothing like this");
  expect(await slot.findByText("No matching sessions.")).toBeTruthy();
});

test("filter paging stops at 1000 sessions per project and says so", async () => {
  const big = { id: "proj_big", name: "Huge", updatedAt: 5 };
  const fake = bb([big], many("proj_big", 1200, "h"));
  const { slot } = open(fake);
  await slot.findByText("h session 1");
  await filter(slot, "zzz-no-match");
  expect(await slot.findByText("Showing the first 1000 sessions of Huge", {}, { timeout: 8000 })).toBeTruthy();
  const offsets = tops(fake.calls, "proj_big") as number[];
  expect(offsets).toEqual(Array.from({ length: PICKER_CAP / PICKER_PAGE }, (_, i) => i * PICKER_PAGE));
  expect(slot.queryByText("Searching…")).toBeNull();
});

test("changing the filter aborts the page being read and leaves the cursor where it was", async () => {
  const rows = [...many("proj_a", 120, "a")];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = bb([A], rows, { hold: call => call.offset === 50 && call.signal ? gate : undefined });
  const { slot } = open(fake);
  await slot.findByText("a session 1");
  await filter(slot, "zzz");
  await vi.waitFor(() => expect(tops(fake.calls, "proj_a")).toEqual([0, 50]));
  const stalled = fake.calls.find(call => call.offset === 50)!;
  expect(stalled.signal!.aborted).toBe(false);
  await filter(slot, ""); // the filter changes: that page is abandoned
  expect(stalled.signal!.aborted).toBe(true);
  await act(async () => { release(); });
  // Nothing was applied or skipped: the next read starts at the same offset.
  await filter(slot, "zzz");
  await vi.waitFor(() => expect(tops(fake.calls, "proj_a").slice(0, 4)).toEqual([0, 50, 50, 100]));
  expect(await slot.findByText("No matching sessions.")).toBeTruthy();
});

test("closing the dialog aborts what is still being read", async () => {
  const fake = bb([A], many("proj_a", 10), { hold: () => new Promise<void>(() => {}) });
  const { slot } = open(fake);
  await vi.waitFor(() => expect(fake.calls.length).toBe(1));
  slot.unmount();
  expect(fake.calls[0].signal!.aborted).toBe(true);
});

test("a project that fails to load shows Retry in its own group and the others stay usable; retry does not skip a page", async () => {
  const rows = [...many("proj_a", 3, "a"), ...many("proj_b", 60, "b")];
  let bFails = true;
  const fake = bb([A, B], rows, { fail: call => call.projectId === "proj_b" && call.offset === 0 && bFails });
  const { slot, onClose } = open(fake, async () => { throw new Error("Slots leases only on the BB server host (local); thread is on host_example"); });
  await slot.findByText("a session 1");
  const group = await slot.findByRole("region", { name: "Beta Project", hidden: true });
  expect(within(group).getByRole("alert").textContent).toContain("Unable to load the sessions of Beta Project.");
  bFails = false;
  await act(async () => { fireEvent.click(within(group).getByRole("button", { name: "Retry" })); });
  expect(await slot.findByText("b session 1")).toBeTruthy();
  expect(tops(fake.calls, "proj_b")).toEqual([0, 0]);
  // A failing second page is retried at the same offset.
  cleanup();
  let second = true;
  const again = bb([B], rows, { fail: call => call.projectId === "proj_b" && call.offset === 50 && second });
  const view = open(again);
  await view.slot.findByText("b session 1");
  await act(async () => { fireEvent.click(view.slot.getByRole("button", { name: "Load more sessions" })); });
  const region = await view.slot.findByRole("region", { name: "Beta Project", hidden: true });
  expect(within(region).getByRole("alert")).toBeTruthy();
  second = false;
  await act(async () => { fireEvent.click(within(region).getByRole("button", { name: "Retry" })); });
  expect(await view.slot.findByText("b session 55")).toBeTruthy();
  expect(tops(again.calls, "proj_b")).toEqual([0, 50, 50]);
  expect(onClose).not.toHaveBeenCalled();
});

test("a refused session shows the server's message beside its row and keeps the dialog open", async () => {
  const rows = [thread("proj_a", "thr_ok0000001", "Near"), thread("proj_a", "thr_far000001", "Far")];
  const onSelect = vi.fn(async (id: string) => { if (id === "thr_far000001") throw new Error("Slots leases only on the BB server host (local); thread thr_far000001 is on host_example"); });
  const { slot, onClose } = open(bb([A], rows), onSelect);
  const far = await slot.findByText("Far");
  await act(async () => { fireEvent.click(far); });
  const alert = await slot.findByRole("alert", { hidden: true });
  expect(alert.textContent).toContain("thread thr_far000001 is on host_example");
  // The refusal sits in the same box as the session it belongs to.
  expect(alert.parentElement!.querySelector("button")!.textContent).toContain("Far");
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(slot.getByText("Near")); });
  expect(onSelect).toHaveBeenLastCalledWith("thr_ok0000001");
  expect(onClose).toHaveBeenCalledTimes(1);
});

const kids = (projectId: string, count: number, prefix: string) => Array.from({ length: count }, (_, i) => thread(projectId, `thr_${prefix}child${String(i + 1).padStart(5, "0")}`, `${prefix} child ${i + 1}`, "thr_parent000001"));

test("a project with no visible top-level session keeps its Sub-sessions: an empty page and a page of hidden or archived ones", async () => {
  const rows = [
    thread("proj_a", "thr_archived0001", "Archived lead", null, { archivedAt: 1 }), thread("proj_a", "thr_hidden000001", "Hidden lead", null, { visibility: "hidden" }),
    thread("proj_a", "thr_activechild1", "Active child of an archived lead", "thr_archived0001"),
    thread("proj_b", "thr_onlychild001", "Child with no listed parent", "thr_elsewhere001"),
  ];
  const { slot } = open(bb([A, B], rows));
  await slot.findByRole("region", { name: "Alpha Project", hidden: true });
  for (const [project, child] of [["Alpha Project", "Active child of an archived lead"], ["Beta Project", "Child with no listed parent"]]) {
    const region = slot.getByRole("region", { name: project, hidden: true });
    expect(within(region).queryByText("Archived lead")).toBeNull();
    const details = within(region).getByText("Sub-sessions").closest("details")!;
    await act(async () => { details.open = true; fireEvent(details, new Event("toggle")); });
    expect(await within(region).findByText(child)).toBeTruthy();
  }
  // A filter still hides the groups with nothing to show.
  await filter(slot, "no such thing");
  expect(slot.queryByRole("region", { name: "Alpha Project", hidden: true })).toBeNull();
});

test("a lookup by thread id shows its result only while that id is in the filter, even when the next lookup is slow", async () => {
  const rows = [thread("proj_a", "thr_first0000001", "First session"), thread("proj_b", "thr_second000001", "Second session")];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fake = bb([A, B], rows, { hold: call => call.threadIds?.[0] === "thr_second000001" ? gate : undefined });
  const onSelect = vi.fn(async () => {});
  const { slot } = open(fake, onSelect);
  await slot.findByText("First session");
  await filter(slot, "thr_first0000001");
  const first = await slot.findByRole("region", { name: "Matching id", hidden: true });
  expect(within(first).getByText("First session")).toBeTruthy();
  await filter(slot, "thr_second000001");
  // The second lookup is still held: the first id's row must not stay selectable under the second id.
  await vi.waitFor(() => expect(fake.calls.some(call => call.threadIds?.[0] === "thr_second000001")).toBe(true));
  expect(slot.queryByRole("region", { name: "Matching id", hidden: true })).toBeNull();
  expect(slot.queryByText("First session")).toBeNull();
  await act(async () => { release(); });
  const second = await slot.findByRole("region", { name: "Matching id", hidden: true });
  expect(within(second).getByText("Second session")).toBeTruthy();
  expect(onSelect).not.toHaveBeenCalled();
});

test("the 1000 cap stops only the filter's own paging: Load more goes on past it, for top-level sessions and sub-sessions", async () => {
  const big = { id: "proj_big", name: "Huge", updatedAt: 5 };
  const fake = bb([big], [...many("proj_big", 1100, "h"), ...kids("proj_big", 1100, "h")]);
  const { slot } = open(fake);
  await slot.findByText("h session 1");
  const group = slot.getByRole("region", { name: "Huge", hidden: true });
  const subRequests = () => fake.calls.filter(call => call.hasParent && !call.threadIds).map(call => call.offset);
  const pages = (last: number) => Array.from({ length: last / PICKER_PAGE + 1 }, (_, i) => i * PICKER_PAGE);
  // A filter that few rows match keeps the dialog small while the background reads every page up to the cap.
  await filter(slot, "h session 10");
  expect(await within(group).findByText("Showing the first 1000 sessions of Huge", {}, { timeout: 8000 })).toBeTruthy();
  expect(tops(fake.calls, "proj_big")).toEqual(pages(950)); // the background stops after offset 950
  expect(within(group).queryByText("h session 1001")).toBeNull();
  // Load more is still offered at the cap: a manual request at offset 1000 shows rows past it.
  await act(async () => { fireEvent.click(within(group).getByRole("button", { name: "Load more sessions" })); });
  expect(await within(group).findByText("h session 1001")).toBeTruthy();
  expect(tops(fake.calls, "proj_big")).toEqual(pages(1000));
  expect(within(group).queryByText("Showing the first 1000 sessions of Huge")).toBeNull();
  // Sub-sessions: no filter pages them, so a manual Load more passes 1000 as well.
  const details = within(group).getByText("Sub-sessions").closest("details")!;
  await act(async () => { details.open = true; fireEvent(details, new Event("toggle")); });
  for (let page = 1; page <= 1000 / PICKER_PAGE; page++) {
    const more = await within(details).findByRole("button", { name: "Load more sessions" });
    await act(async () => { fireEvent.click(more); });
  }
  await filter(slot, "h child 10"); // the group stays: a sub-session matches, and the 20th page is on screen
  expect(await within(group).findByText("h child 1001")).toBeTruthy();
  expect(subRequests()).toEqual(pages(1000));
  expect(tops(fake.calls, "proj_big")).toEqual(pages(1000)); // the new filter paged no top-level sessions: the cap holds
}, 30000);

const orphanFixture = () => [
  thread("proj_a", "thr_archived0001", "Archived lead", null, { archivedAt: 1 }),
  thread("proj_a", "thr_childonly0001", "Active child of an archived lead", "thr_archived0001"),
  thread("proj_b", "thr_betalead0001", "Beta lead"),
];

test("a lookup by id keeps pending, failed and empty apart: Looking up while it runs, Retry after a failure, the recipient after the retry", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let lookups = 0; // counts id lookups; the first is held, then fails
  const fake = bb([A, B], orphanFixture(), { hold: call => call.threadIds && ++lookups === 1 ? gate : undefined, fail: call => !!call.threadIds && lookups === 1 });
  const { slot } = open(fake);
  await slot.findByText("Beta lead");
  await filter(slot, "thr_childonly0001");
  await vi.waitFor(() => expect(lookups).toBe(1));
  // The lookup is running: it is neither "no match" nor a result.
  expect(slot.getByText("Looking up…")).toBeTruthy();
  expect(slot.queryByText("No matching sessions.")).toBeNull();
  await act(async () => { release(); });
  const failed = await slot.findByText("Unable to look up this id.");
  expect(slot.queryByText("No matching sessions.")).toBeNull();
  expect(slot.queryByText("Looking up…")).toBeNull();
  await act(async () => { fireEvent.click(within(failed.closest("p")!).getByRole("button", { name: "Retry" })); });
  const match = await slot.findByRole("region", { name: "Matching id", hidden: true });
  expect(within(match).getByText("Active child of an archived lead")).toBeTruthy();
  expect(slot.queryByText("Unable to look up this id.")).toBeNull();
  // A real empty result is still "No matching sessions".
  await filter(slot, "thr_nosuchthread01");
  expect(await slot.findByText("No matching sessions.")).toBeTruthy();
});

test("filtering by a project's name keeps its group, so a child of an archived lead can still be opened", async () => {
  const { slot } = open(bb([A, B], orphanFixture()));
  await slot.findByText("Beta lead");
  await filter(slot, "alpha project");
  const region = await slot.findByRole("region", { name: "Alpha Project", hidden: true });
  expect(slot.queryByRole("region", { name: "Beta Project", hidden: true })).toBeNull();
  const details = within(region).getByText(/Sub-sessions/).closest("details")!;
  await act(async () => { details.open = true; fireEvent(details, new Event("toggle")); });
  expect(await within(region).findByText("Active child of an archived lead")).toBeTruthy();
});

test("the chosen session stays on screen with the server's refusal while the filter changes and while its Sub-sessions group is closed", async () => {
  const rows = [thread("proj_a", "thr_near0000001", "Near lead"), thread("proj_a", "thr_far00000001", "Far lead"), thread("proj_a", "thr_farchild0001", "Far child", "thr_far00000001")];
  for (const target of ["top", "child"]) {
    let reject!: (cause: Error) => void;
    const onSelect = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    const { slot, onClose } = open(bb([A], rows), onSelect);
    await slot.findByText("Near lead");
    if (target === "child") {
      const details = slot.getByText(/Sub-sessions/).closest("details")!;
      await act(async () => { details.open = true; fireEvent(details, new Event("toggle")); });
      const childRow = await slot.findByText("Far child");
      await act(async () => { fireEvent.click(childRow); });
      await act(async () => { details.open = false; fireEvent(details, new Event("toggle")); }); // closed while the write runs
    } else await act(async () => { fireEvent.click(slot.getByText("Far lead")); });
    const label = target === "child" ? "Far child" : "Far lead";
    await filter(slot, "something that matches nothing"); // the filter hides every list row while the write runs
    const pinned = slot.getByRole("region", { name: "Selected session", hidden: true });
    expect(within(pinned).getByText(label)).toBeTruthy();
    expect(within(pinned).getByText(/Selecting…/) || pinned).toBeTruthy();
    await act(async () => { reject(new Error("Slots leases only on the BB server host (local); that thread is on host_example")); });
    const alert = await within(pinned).findByRole("alert");
    expect(alert.textContent).toContain("that thread is on host_example");
    expect(onClose).not.toHaveBeenCalled();
    // Still there after another filter change, and gone only when dismissed.
    await filter(slot, "other text");
    expect(within(slot.getByRole("region", { name: "Selected session", hidden: true })).getByRole("alert")).toBeTruthy();
    await act(async () => { fireEvent.click(within(pinned).getByRole("button", { name: "Dismiss" })); });
    expect(slot.queryByRole("region", { name: "Selected session", hidden: true })).toBeNull();
    cleanup();
  }
});

test("a failed Sub-sessions load stays visible when the filter would hide the group", async () => {
  const rows = [thread("proj_a", "thr_lead00000001", "Lead"), thread("proj_a", "thr_child0000001", "Child", "thr_lead00000001")];
  const { slot } = open(bb([A], rows, { fail: call => call.hasParent === true }));
  await slot.findByText("Lead");
  const details = slot.getByText(/Sub-sessions/).closest("details")!;
  await act(async () => { details.open = true; fireEvent(details, new Event("toggle")); });
  expect(await slot.findByText("Unable to load the sessions of Alpha Project.")).toBeTruthy();
  await filter(slot, "nothing matches this");
  expect(slot.getByText("Unable to load the sessions of Alpha Project.")).toBeTruthy();
  expect(slot.getByText(/Sub-sessions · failed to load/)).toBeTruthy();
});

test("a refused session chosen from the id lookup shows once, in the Selected session section", async () => {
  const onSelect = vi.fn(async () => { throw new Error("Slots leases only on the BB server host (local); that thread is on host_example"); });
  const { slot } = open(bb([A, B], orphanFixture()), onSelect);
  await slot.findByText("Beta lead");
  await filter(slot, "thr_childonly0001");
  const match = await slot.findByRole("region", { name: "Matching id", hidden: true });
  await act(async () => { fireEvent.click(within(match).getByText("Active child of an archived lead")); });
  await slot.findByRole("alert", { hidden: true });
  expect(slot.getAllByText("Active child of an archived lead")).toHaveLength(1);
  expect(slot.getAllByRole("alert", { hidden: true })).toHaveLength(1);
  expect(slot.getAllByRole("button", { name: "Dismiss", hidden: true })).toHaveLength(1);
  expect(slot.queryByRole("region", { name: "Matching id", hidden: true })).toBeNull();
  expect(within(slot.getByRole("region", { name: "Selected session", hidden: true })).getByRole("alert")).toBeTruthy();
});

test("choosing a row far down the list brings the pinned row into view and moves focus to it, then to Dismiss after a refusal", async () => {
  const scrolled: Element[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  try {
    let reject!: (cause: Error) => void;
    const onSelect = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
    const { slot } = open(bb([A], many("proj_a", 40, "a")), onSelect);
    const row = await slot.findByText("a session 35");
    scrolled.length = 0;
    await act(async () => { fireEvent.click(row); });
    const pinned = slot.getByRole("region", { name: "Selected session", hidden: true });
    expect(scrolled).toContain(pinned);
    expect(document.activeElement).toBe(pinned); // while the write runs
    scrolled.length = 0;
    await act(async () => { reject(new Error("refused by the server")); });
    const dismiss = await within(pinned).findByRole("button", { name: "Dismiss" });
    expect(document.activeElement).toBe(dismiss);
    expect(scrolled).toContain(pinned);
    await act(async () => { fireEvent.click(dismiss); });
    expect(document.activeElement).toBe(slot.getByRole("textbox", { name: "Filter sessions" }));
  } finally { Element.prototype.scrollIntoView = original; }
});

test("an uppercased thread id is looked up in lowercase and finds a row that is not loaded", async () => {
  const fake = bb([A, B], orphanFixture());
  const { slot } = open(fake);
  await slot.findByText("Beta lead");
  await filter(slot, "THR_CHILDONLY0001");
  const match = await slot.findByRole("region", { name: "Matching id", hidden: true });
  expect(within(match).getByText("Active child of an archived lead")).toBeTruthy();
  const lookups = fake.calls.filter(call => call.threadIds).map(call => call.threadIds![0]);
  expect(lookups).toEqual(["thr_childonly0001"]);
});

test("a row shows the project and the session title on separate lines, so a long project name cannot hide the title", async () => {
  const longProject = { id: "proj_long", name: "A-very-long-project-name-".repeat(6), updatedAt: 30 };
  const { slot } = open(bb([longProject], [thread("proj_long", "thr_long00000001", "Release review"), thread("proj_long", "thr_long00000002", "Planning")]));
  const release = await slot.findByText("Release review");
  const button = release.closest("button")!;
  const lines = Array.from(button.querySelectorAll("span.block"));
  expect(lines.map(line => line.textContent)).toEqual([longProject.name, "Release review"]);
  expect(lines.every(line => line.className.includes("truncate"))).toBe(true);
  // The two rows of this project differ in the title line, whatever the project name.
  expect(slot.getByText("Planning").closest("button")!.querySelectorAll("span.block")[1].textContent).toBe("Planning");
});
