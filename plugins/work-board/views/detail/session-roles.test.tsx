// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, expect, it } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeTask, rpcInput } from "../../test-fixtures.js";

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });

installTestPluginRuntime();
const { TaskSessions } = await import("./sessions");
const { SessionRolesSettings } = await import("../session-roles-settings");
const { TasksRefreshProvider } = await import("../../shell/refresh");

afterEach(cleanup);

const task = makeTask({ id: "01HZZZZZZZZZZZZZZZZZZZZZT1", projectId: "01HZZZZZZZZZZZZZZZZZZZZZP1" });
const link = (threadId: string, title: string, role: string | null) => ({ id: `01HZZZZZZZZZZZZZZZZZZZZ${threadId.slice(-3).toUpperCase().padEnd(3, "0")}`, taskId: task.id, threadId, presetName: "Preset", title, liveStatus: "working" as const, attachedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", role, historicalLead: false });
const catalog = { roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Executor" }], revision: 2, explicit: true };

function Sessions(props: Partial<ComponentProps<typeof TaskSessions>>) {
  return <TasksRefreshProvider><TaskSessions task={task} threads={[]} unavailableThreadIds={[]} {...props} /></TasksRefreshProvider>;
}
function Settings() {
  return <TasksRefreshProvider><SessionRolesSettings instructions="" projectId={task.projectId} /></TasksRefreshProvider>;
}

it("shows each session's role on the card, marks a removed one, and changes it through the owner route", async () => {
  const slot = renderSlot({ component: Sessions }, { threads: [link("thr_aaa", "Lead session", "lead"), link("thr_bbb", "Old session", "auditor"), link("thr_ccc", "New session", null)] }, {
    rpc: { getSessionRoles: () => catalog, updateTaskThreadRole: (input: unknown) => ({ taskThread: { ...link("thr_ccc", "New session", rpcInput(input).role as string | null) } }) },
  });
  const lead = await slot.findByLabelText("Role of Lead session") as HTMLSelectElement;
  expect(lead.value).toBe("lead");
  expect((await slot.findByLabelText("Role of Old session") as HTMLSelectElement).selectedOptions[0]!.textContent).toBe("auditor (removed)");
  const fresh = slot.getByLabelText("Role of New session") as HTMLSelectElement;
  expect(fresh.value).toBe("");
  expect([...fresh.options].map((option) => option.textContent)).toEqual(["No role", "Lead", "Executor"]);
  expect(lead.selectedOptions[0]!.textContent).toBe("Active lead");
  fireEvent.change(fresh, { target: { value: "executor" } });
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "updateTaskThreadRole", input: { taskId: task.id, threadId: "thr_ccc", role: "executor", expected: { role: null, historicalLead: false } } }));
});

it("labels a replaced lead Former lead beside the Active lead, and offers to make it active again", async () => {
  const former = { ...link("thr_aaa", "Old lead", "lead"), historicalLead: true };
  const slot = renderSlot({ component: Sessions }, { threads: [former, link("thr_bbb", "New lead", "lead")] }, {
    rpc: { getSessionRoles: () => catalog, updateTaskThreadRole: () => ({ taskThread: former }) },
  });
  const old = await slot.findByLabelText("Role of Old lead") as HTMLSelectElement;
  const leadSection = slot.getByRole("group", { name: "Current lead" });
  expect(within(leadSection).getByRole("button", { name: "Open thread New lead" })).toBeTruthy();
  expect(leadSection.contains(old)).toBe(false);
  expect(old.selectedOptions[0]!.textContent).toBe("Former lead");
  expect((slot.getByLabelText("Role of New lead") as HTMLSelectElement).selectedOptions[0]!.textContent).toBe("Active lead");
  expect(slot.queryAllByText("Lead")).toHaveLength(0);
  fireEvent.change(old, { target: { value: "__reactivate-lead" } });
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "updateTaskThreadRole", input: { taskId: task.id, threadId: "thr_aaa", role: "lead", expected: { role: "lead", historicalLead: true } } }));
});

it("shows a refusal of a role change on the card", async () => {
  const slot = renderSlot({ component: Sessions }, { threads: [link("thr_ccc", "New session", null)] }, {
    rpc: { getSessionRoles: () => catalog, updateTaskThreadRole: () => { throw new Error("Role lead is not one of the project's session roles"); } },
  });
  fireEvent.change(await slot.findByLabelText("Role of New session"), { target: { value: "lead" } });
  expect((await slot.findByRole("alert")).textContent).toContain("not one of");
});

const FULL = "project_active_card_limit: EXA-1 cannot take a new active-card slot: 2 of 2 are in use in this project";
const limitState = (count: number, limit: number | null) => ({ count, limit });
/** A picker whose first role write the full limit refuses and whose repeat the owner's confirmation lets through. */
function fullLimit(over: { first?: () => unknown; limit?: () => unknown } = {}) {
  return {
    getSessionRoles: () => catalog,
    getActiveCardLimit: over.limit ?? (() => limitState(2, 2)),
    updateTaskThreadRole: (input: unknown) => {
      if ((input as { overLimitConfirmation?: unknown }).overLimitConfirmation) return { taskThread: link("thr_ccc", "New session", rpcInput(input).role as string | null) };
      return (over.first ?? (() => { throw new Error(FULL); }))();
    },
  };
}
const roleWrites = (slot: { rpcCalls: { method: string; input: unknown }[] }) => slot.rpcCalls.filter((call) => call.method === "updateTaskThreadRole");

it("asks before assigning a role above a full limit: the first request carries no confirmation, cancel changes nothing", async () => {
  const slot = renderSlot({ component: Sessions }, { threads: [link("thr_ccc", "New session", null)] }, { rpc: fullLimit() });
  const picker = await slot.findByLabelText("Role of New session") as HTMLSelectElement;
  fireEvent.change(picker, { target: { value: "lead" } });
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("The active-card limit is full");
  expect(dialog.textContent).toContain("2 of 2 active cards");
  expect(dialog.textContent).toContain("Assign Lead to New session above the limit?");
  expect(dialog.textContent).toContain("exception");
  expect(dialog.textContent).toContain("new starts wait while no slot is free");
  expect(roleWrites(slot)).toEqual([{ method: "updateTaskThreadRole", input: { taskId: task.id, threadId: "thr_ccc", role: "lead", expected: { role: null, historicalLead: false } } }]);
  expect(slot.rpcCalls.filter((call) => call.method === "getActiveCardLimit")).toEqual([{ method: "getActiveCardLimit", input: { projectId: task.projectId } }]);
  expect(picker.disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(roleWrites(slot)).toHaveLength(1);
  expect(picker.value).toBe("");
  expect(picker.disabled).toBe(false);
  expect(slot.queryByRole("alert")).toBeNull();
});

it("repeats the same request once with the confirmation for the tracker whose count was shown", async () => {
  const slot = renderSlot({ component: Sessions }, { threads: [link("thr_ccc", "New session", null)] }, { rpc: fullLimit() });
  fireEvent.change(await slot.findByLabelText("Role of New session"), { target: { value: "executor" } });
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Assign Executor to New session above the limit?");
  fireEvent.click(within(dialog).getByRole("button", { name: "Assign above the limit" }));
  await waitFor(() => expect(roleWrites(slot)).toHaveLength(2));
  const base = { taskId: task.id, threadId: "thr_ccc", role: "executor", expected: { role: null, historicalLead: false } };
  expect(roleWrites(slot).map((call) => call.input)).toEqual([base, { ...base, overLimitConfirmation: { allowOverLimit: true, projectId: task.projectId } }]);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(slot.queryByRole("alert")).toBeNull();
});

it("shows a refused confirmation and never repeats it", async () => {
  const slot = renderSlot({ component: Sessions }, { threads: [link("thr_ccc", "New session", null)] }, {
    rpc: { ...fullLimit(), updateTaskThreadRole: (input: unknown) => { throw new Error((input as { overLimitConfirmation?: unknown }).overLimitConfirmation ? "not in the tracker whose full limit was confirmed" : FULL); } },
  });
  fireEvent.change(await slot.findByLabelText("Role of New session"), { target: { value: "lead" } });
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Assign above the limit" }));
  expect((await slot.findByRole("alert")).textContent).toContain("not in the tracker");
  await settle();
  expect(roleWrites(slot)).toHaveLength(2);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("does not open the confirmation for another error, for a limit with room again or for a count it cannot read", async () => {
  const other = renderSlot({ component: Sessions }, { threads: [link("thr_ccc", "New session", null)] }, { rpc: fullLimit({ first: () => { throw new Error("The role of this session changed since the card was loaded"); } }) });
  fireEvent.change(await other.findByLabelText("Role of New session"), { target: { value: "lead" } });
  expect((await other.findByRole("alert")).textContent).toContain("changed since the card was loaded");
  expect(other.rpcCalls.some((call) => call.method === "getActiveCardLimit")).toBe(false);
  expect(screen.queryByRole("dialog")).toBeNull();
  cleanup();

  const room = renderSlot({ component: Sessions }, { threads: [link("thr_ccc", "New session", null)] }, { rpc: fullLimit({ limit: () => limitState(1, 2) }) });
  fireEvent.change(await room.findByLabelText("Role of New session"), { target: { value: "lead" } });
  expect((await room.findByRole("alert")).textContent).toContain("has room again");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(roleWrites(room)).toHaveLength(1);
  cleanup();

  const unreadable = renderSlot({ component: Sessions }, { threads: [link("thr_ccc", "New session", null)] }, { rpc: fullLimit({ limit: () => { throw new Error("offline"); } }) });
  fireEvent.change(await unreadable.findByLabelText("Role of New session"), { target: { value: "lead" } });
  expect((await unreadable.findByRole("alert")).textContent).toMatch(/count could not be read \(offline\)/);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(roleWrites(unreadable)).toHaveLength(1);
});

it("drops a pending confirmation when the card moves to another tracker", async () => {
  function Moving() {
    const [moved, setMoved] = useState(false);
    return <><button type="button" onClick={() => setMoved(true)}>Move card</button><Sessions task={moved ? { ...task, projectId: "01HZZZZZZZZZZZZZZZZZZZZZP2" } : task} threads={[link("thr_ccc", "New session", null)]} /></>;
  }
  const slot = renderSlot({ component: Moving }, {}, { rpc: fullLimit() });
  fireEvent.change(await slot.findByLabelText("Role of New session"), { target: { value: "lead" } });
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByText("Move card"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(roleWrites(slot)).toHaveLength(1);
});

const writes = (slot: { rpcCalls: { method: string; input: unknown }[] }) => slot.rpcCalls.filter((call) => call.method === "updateSessionRoles");
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** A catalog store whose writes bump the revision, as the real one does. */
function store(initial = catalog) {
  const state = { current: initial };
  return { state, rpc: { getSessionRoles: () => state.current, updateSessionRoles: (input: unknown) => (state.current = { ...state.current, roles: rpcInput(input).roles as typeof catalog.roles, revision: state.current.revision + 1 }) } };
}

it("saves a rename on blur or Enter, once, and writes nothing for an unchanged or invalid label", async () => {
  const roles = store();
  const slot = renderSlot({ component: Settings }, {}, { rpc: roles.rpc });
  const label = await slot.findByLabelText("Label of executor");
  expect(slot.queryByRole("button", { name: /^Save/ })).toBeNull();
  fireEvent.change(label, { target: { value: "Implementer" } });
  expect(writes(slot)).toHaveLength(0); // typing alone saves nothing
  fireEvent.blur(label);
  await waitFor(() => expect(writes(slot)).toEqual([{ method: "updateSessionRoles", input: { projectId: task.projectId, expectedRevision: 2, roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Implementer" }] } }]));
  fireEvent.change(label, { target: { value: "Builder" } });
  fireEvent.keyDown(label, { key: "Enter" });
  fireEvent.blur(label); // the blur after Enter is not a second write
  await waitFor(() => expect(writes(slot)).toHaveLength(2));
  await settle();
  expect(writes(slot)).toHaveLength(2);
  expect(writes(slot)[1]!.input).toMatchObject({ expectedRevision: 3, roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Builder" }] });
  fireEvent.blur(label);
  fireEvent.change(label, { target: { value: "  Builder  " } }); // only spaces around the current label: shown trimmed, nothing written
  fireEvent.blur(label);
  await settle();
  expect((label as HTMLInputElement).value).toBe("Builder");
  fireEvent.change(label, { target: { value: "   " } });
  fireEvent.blur(label);
  expect((await slot.findByRole("alert")).textContent).toContain("1-64");
  expect(label.getAttribute("aria-invalid")).toBe("true");
  fireEvent.change(slot.getByLabelText("Label of lead"), { target: { value: "Chief" } }); // another row is not blocked by it
  fireEvent.blur(slot.getByLabelText("Label of lead"));
  await waitFor(() => expect(writes(slot)).toHaveLength(3));
  expect(writes(slot)[2]!.input).toMatchObject({ roles: [{ key: "lead", label: "Chief" }, { key: "executor", label: "Builder" }] });
});

it("saves adding, removing and a keyboard move as they happen, with no Save button", async () => {
  const roles = store();
  const slot = renderSlot({ component: Settings }, {}, { rpc: roles.rpc });
  await slot.findByLabelText("Label of executor");
  fireEvent.change(slot.getByLabelText("New role key"), { target: { value: "Bad Key" } });
  expect(slot.getByRole("button", { name: "Add role" })).toHaveProperty("disabled", true);
  fireEvent.change(slot.getByLabelText("New role key"), { target: { value: "auditor" } });
  fireEvent.change(slot.getByLabelText("New role label"), { target: { value: "Auditor" } });
  fireEvent.click(slot.getByRole("button", { name: "Add role" }));
  await waitFor(() => expect(writes(slot)).toHaveLength(1));
  expect(writes(slot)[0]!.input).toMatchObject({ expectedRevision: 2, roles: [{ key: "lead" }, { key: "executor" }, { key: "auditor", label: "Auditor" }] });
  fireEvent.click(slot.getByRole("button", { name: "Remove lead" }));
  await waitFor(() => expect(writes(slot)).toHaveLength(2));
  expect(writes(slot)[1]!.input).toMatchObject({ expectedRevision: 3, roles: [{ key: "executor" }, { key: "auditor" }] });
  fireEvent.keyDown(slot.getByRole("button", { name: /^Move auditor/ }), { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(writes(slot)).toHaveLength(3));
  expect(writes(slot)[2]!.input).toMatchObject({ expectedRevision: 4, roles: [{ key: "auditor" }, { key: "executor" }] });
  expect(slot.queryByRole("button", { name: /^Save/ })).toBeNull();
});

it("reorders the settings roles by drag and drop and by Alt+Arrow, saving each move", async () => {
  const three = { roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Executor" }, { key: "scout", label: "Scout" }], revision: 5, explicit: true };
  const slot = renderSlot({ component: Settings }, {}, { rpc: store(three).rpc });
  await slot.findByLabelText("Label of lead");
  const order = () => Array.from(slot.container.querySelectorAll("[data-role-handle]")).map((node) => (node as HTMLElement).dataset.roleHandle);
  const handle = (key: string) => slot.getByRole("button", { name: new RegExp(`^Move ${key} `) });
  const row = (key: string) => handle(key).closest("li")!;
  const said = () => slot.container.querySelector("p.sr-only")!.textContent;
  const dataTransfer = { effectAllowed: "", setData() {} };
  for (const li of slot.container.querySelectorAll("li")) li.getBoundingClientRect = () => ({ top: 0, height: 40 } as DOMRect);
  expect(slot.queryByRole("button", { name: "Move executor up" })).toBeNull();
  expect(handle("lead").getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
  // Dropping on the lower half of the last row puts the role last; a drop at its own boundary changes nothing.
  fireEvent.dragStart(handle("lead"), { dataTransfer });
  fireEvent.dragOver(row("scout"), { clientY: 30, dataTransfer });
  expect(row("scout").getAttribute("data-state")).toBe("drop-after");
  fireEvent.drop(row("scout"), { dataTransfer });
  expect(order()).toEqual(["executor", "scout", "lead"]);
  await waitFor(() => expect(writes(slot)).toHaveLength(1));
  expect(writes(slot)[0]!.input).toMatchObject({ expectedRevision: 5, roles: [{ key: "executor" }, { key: "scout" }, { key: "lead" }] });
  fireEvent.dragStart(handle("lead"), { dataTransfer });
  fireEvent.dragOver(row("executor"), { clientY: 30, dataTransfer }); // the lower half of executor: between executor and scout
  fireEvent.drop(row("executor"), { dataTransfer });
  expect(order()).toEqual(["executor", "lead", "scout"]);
  fireEvent.dragStart(handle("lead"), { dataTransfer });
  fireEvent.dragOver(row("executor"), { clientY: 30, dataTransfer }); // the boundary right above lead itself
  fireEvent.drop(row("executor"), { dataTransfer });
  expect(order()).toEqual(["executor", "lead", "scout"]);
  expect(slot.container.querySelector('[data-state="drop-before"], [data-state="drop-after"]')).toBeNull();
  await waitFor(() => expect(writes(slot)).toHaveLength(2)); // the no-op drop wrote nothing
  // Keyboard: Alt+Up moves, announces and keeps focus; at the top it is a no-op.
  fireEvent.keyDown(handle("lead"), { key: "ArrowUp", altKey: true });
  expect(order()).toEqual(["lead", "executor", "scout"]);
  expect(said()).toMatch(/lead.*1 of 3/i);
  await waitFor(() => expect(document.activeElement).toBe(handle("lead")));
  fireEvent.keyDown(handle("lead"), { key: "ArrowUp", altKey: true });
  expect(order()).toEqual(["lead", "executor", "scout"]);
  expect(said()).toMatch(/lead.*first/i);
  fireEvent.keyDown(handle("lead"), { key: "ArrowDown" }); // without Alt nothing moves
  expect(order()).toEqual(["lead", "executor", "scout"]);
  fireEvent.keyDown(handle("scout"), { key: "ArrowUp", altKey: true });
  await waitFor(() => expect(writes(slot).at(-1)!.input).toMatchObject({ roles: [{ key: "lead" }, { key: "scout" }, { key: "executor" }] }));
  expect(writes(slot)).toHaveLength(4);
  expect(slot.queryByRole("button", { name: /^Save/ })).toBeNull();
});

it("asks before restoring the defaults, and saves them only when confirmed", async () => {
  const roles = store();
  const slot = renderSlot({ component: Settings }, {}, { rpc: roles.rpc });
  await slot.findByLabelText("Label of executor");
  fireEvent.click(slot.getByRole("button", { name: "Restore defaults" }));
  expect(slot.getByRole("group", { name: "Restore default roles" }).textContent).toContain("replaces the whole list and its order");
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  await settle();
  expect(writes(slot)).toHaveLength(0);
  expect(slot.queryByRole("group", { name: "Restore default roles" })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Restore defaults" }));
  fireEvent.click(slot.getByRole("button", { name: "Replace roles" }));
  await waitFor(() => expect(writes(slot)).toHaveLength(1));
  expect(writes(slot)[0]!.input).toMatchObject({ expectedRevision: 2, roles: expect.arrayContaining([{ key: "planner", label: "Planner" }]) });
});

it("chains quick changes on the revision the last answer confirmed, and writes nothing for a change undone before the answer", async () => {
  const roles = store();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const slot = renderSlot({ component: Settings }, {}, { rpc: { ...roles.rpc, updateSessionRoles: async (input: unknown) => { if (++calls === 1) await gate; return roles.rpc.updateSessionRoles(input); } } });
  const label = await slot.findByLabelText("Label of executor");
  fireEvent.change(label, { target: { value: "Implementer" } });
  fireEvent.blur(label);
  fireEvent.change(slot.getByLabelText("New role key"), { target: { value: "auditor" } });
  fireEvent.change(slot.getByLabelText("New role label"), { target: { value: "Auditor" } });
  fireEvent.click(slot.getByRole("button", { name: "Add role" }));
  fireEvent.click(slot.getByRole("button", { name: "Remove lead" }));
  await settle();
  expect(writes(slot)).toHaveLength(1); // one write in flight; the rest wait for its answer
  release();
  await waitFor(() => expect(writes(slot)).toHaveLength(2));
  expect(writes(slot)[1]!.input).toEqual({ projectId: task.projectId, expectedRevision: 3, roles: [{ key: "executor", label: "Implementer" }, { key: "auditor", label: "Auditor" }] });
  await waitFor(() => expect(slot.getByLabelText("Label of auditor")).toBeTruthy());
});

it("builds each action on the latest list when several run before a render", async () => {
  const roles = store({ roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Executor" }, { key: "constructor", label: "Ctor" }], revision: 2, explicit: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const slot = renderSlot({ component: Settings }, {}, { rpc: { ...roles.rpc, updateSessionRoles: async (input: unknown) => { if (++calls === 1) await gate; return roles.rpc.updateSessionRoles(input); } } });
  const label = await slot.findByLabelText("Label of executor");
  const ctor = slot.getByLabelText("Label of constructor"); // a key that is also an inherited object property
  const addKey = slot.getByLabelText("New role key");
  const addLabel = slot.getByLabelText("New role label");
  act(() => {
    fireEvent.change(label, { target: { value: "Implementer" } });
    fireEvent.change(ctor, { target: { value: "Builder" } });
    fireEvent.blur(label); // a rename, a second rename, a removal, an addition and a move in one batch
    fireEvent.blur(ctor);
    fireEvent.click(slot.getByRole("button", { name: "Remove lead" }));
    fireEvent.change(addKey, { target: { value: "auditor" } });
    fireEvent.change(addLabel, { target: { value: "Auditor" } });
  });
  act(() => {
    fireEvent.click(slot.getByRole("button", { name: "Add role" }));
    fireEvent.keyDown(slot.getByRole("button", { name: /^Move constructor/ }), { key: "ArrowUp", altKey: true });
  });
  release();
  await waitFor(() => expect(roles.state.current.revision).toBe(4));
  expect(writes(slot).at(-1)!.input).toEqual({ projectId: task.projectId, expectedRevision: 3, roles: [{ key: "constructor", label: "Builder" }, { key: "executor", label: "Implementer" }, { key: "auditor", label: "Auditor" }] });
  expect(writes(slot)).toHaveLength(2);
});

it("writes nothing more when quick changes end back on the list already in flight", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const roles = store();
  const slot = renderSlot({ component: Settings }, {}, { rpc: { ...roles.rpc, updateSessionRoles: async (input: unknown) => { await gate; return roles.rpc.updateSessionRoles(input); } } });
  const label = await slot.findByLabelText("Label of executor");
  fireEvent.change(label, { target: { value: "Implementer" } });
  fireEvent.blur(label);
  fireEvent.change(slot.getByLabelText("New role key"), { target: { value: "extra" } });
  fireEvent.change(slot.getByLabelText("New role label"), { target: { value: "Extra" } });
  fireEvent.click(slot.getByRole("button", { name: "Add role" }));
  fireEvent.click(slot.getByRole("button", { name: "Remove extra" }));
  release();
  await waitFor(() => expect(roles.state.current.revision).toBe(3));
  await settle();
  expect(writes(slot)).toHaveLength(1);
});

it("lists a retired lead as a former lead with its reason, without a role picker or any action", async () => {
  const retired = { id: "01HZZZZZZZZZZZZZZZZZZZZZR1", taskId: task.id, threadId: "thr_old", presetName: "Preset", title: "Archived lead", attachedAt: "2026-01-01T00:00:00.000Z", retiredAt: "2026-01-02T00:00:00.000Z", reason: "archived", role: "lead", historicalLead: true };
  const slot = renderSlot({ component: Sessions }, { threads: [link("thr_bbb", "New lead", "lead")] }, {
    rpc: { getSessionRoles: () => catalog, listTaskThreads: () => ({ taskThreads: [], retiredLeads: [retired] }) },
  });
  const row = await waitFor(() => { const found = slot.container.querySelector("[data-retired-lead]"); if (!found) throw new Error("no retired lead yet"); return found; });
  expect(row.getAttribute("data-retired-lead")).toBe("archived");
  expect(slot.getByRole("group", { name: "Current lead" }).compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(slot.queryByText("None")).toBeNull();
  expect(row.textContent).toContain("Former lead");
  expect(row.textContent).toContain("Archived lead");
  expect(row.textContent).toContain("retired (archived)");
  expect(slot.queryByLabelText("Role of Archived lead")).toBeNull();
  expect(row.querySelector("button, select")).toBeNull();
  expect(slot.rpcCalls.filter((call) => call.method === "listTaskThreads")).toEqual([{ method: "listTaskThreads", input: { taskId: task.id, reconcile: false } }]);
});

it("takes an outside change into the editor while a rename is being typed, and keeps the rename on the revision it was made over", async () => {
  const roles = store();
  const slot = renderSlot({ component: Settings }, {}, { rpc: roles.rpc });
  const label = await slot.findByLabelText("Label of executor");
  fireEvent.change(label, { target: { value: "Implementer" } });
  roles.state.current = { roles: [{ key: "lead", label: "Boss" }, { key: "executor", label: "Executor" }], revision: 3, explicit: true };
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await waitFor(() => expect((slot.getByLabelText("Label of lead") as HTMLInputElement).value).toBe("Boss"));
  expect((label as HTMLInputElement).value).toBe("Implementer"); // the draft survives the new snapshot
  fireEvent.blur(label);
  await waitFor(() => expect(writes(slot)).toEqual([{ method: "updateSessionRoles", input: { projectId: task.projectId, expectedRevision: 3, roles: [{ key: "lead", label: "Boss" }, { key: "executor", label: "Implementer" }] } }]));
  // An outside change of the very row being typed is not overwritten.
  fireEvent.change(label, { target: { value: "Mine" } });
  roles.state.current = { roles: [{ key: "lead", label: "Boss" }, { key: "executor", label: "Theirs" }], revision: 9, explicit: true };
  roles.state.current.roles[0]!.label = "Chief";
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await waitFor(() => expect((slot.getByLabelText("Label of lead") as HTMLInputElement).value).toBe("Chief"));
  fireEvent.blur(label);
  expect((await slot.findByRole("alert")).textContent).toContain("changed elsewhere");
  expect((label as HTMLInputElement).value).toBe("Theirs");
  expect(writes(slot)).toHaveLength(1);
});

it("shows a refused save at its row, reloads the winning catalog and never writes over it again", async () => {
  const state = { current: { roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Executor" }], revision: 2, explicit: true } };
  const slot = renderSlot({ component: Settings }, {}, {
    rpc: { getSessionRoles: () => state.current, updateSessionRoles: () => { state.current = { roles: [{ key: "lead", label: "Boss" }, { key: "executor", label: "Executor" }], revision: 3, explicit: true }; throw new Error("The session roles changed since they were read"); } },
  });
  const label = await slot.findByLabelText("Label of executor");
  fireEvent.change(label, { target: { value: "Implementer" } });
  fireEvent.blur(label);
  await waitFor(() => expect(slot.getAllByRole("alert").some((node) => node.id === "role-error-executor" && /changed since they were read/.test(node.textContent ?? ""))).toBe(true));
  await waitFor(() => expect((slot.getByLabelText("Label of lead") as HTMLInputElement).value).toBe("Boss"));
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await settle();
  expect(writes(slot)).toHaveLength(1);
  expect(slot.queryByRole("button", { name: "Reload roles" })).toBeNull();
});

it("keeps a refusal visible when the reload fails, writes nothing meanwhile, and offers Reload roles", async () => {
  let reads = 0;
  const slot = renderSlot({ component: Settings }, {}, {
    rpc: { getSessionRoles: () => { if (++reads === 2) throw new Error("offline"); return { ...catalog, revision: reads === 1 ? 2 : 4 }; }, updateSessionRoles: () => { throw new Error("conflict"); } },
  });
  await slot.findByLabelText("Label of lead");
  fireEvent.click(slot.getByRole("button", { name: "Restore defaults" })); // the confirmation stays open while the refusal arrives
  fireEvent.click(slot.getByRole("button", { name: "Remove lead" }));
  const reload = await slot.findByRole("button", { name: "Reload roles" });
  const shown = (await slot.findAllByRole("alert")).map((node) => node.textContent).join(" ");
  expect(shown).toMatch(/conflict/);
  expect(shown).toMatch(/offline/);
  expect(slot.getByLabelText("Label of executor")).toHaveProperty("disabled", true);
  expect(slot.getByRole("button", { name: "Restore defaults" })).toHaveProperty("disabled", true);
  expect(slot.getByRole("button", { name: "Replace roles" })).toHaveProperty("disabled", true);
  expect(slot.getByRole("button", { name: /^Move executor/ })).toHaveProperty("disabled", true);
  expect(slot.getByRole("button", { name: /^Move executor/ }).getAttribute("draggable")).toBe("false");
  fireEvent.click(reload);
  await waitFor(() => expect(slot.getByLabelText("Label of executor")).toHaveProperty("disabled", false));
  expect(slot.queryByRole("button", { name: "Reload roles" })).toBeNull();
  expect(writes(slot)).toHaveLength(1);
});

it("saves the role guidance on blur, keeps Enter for new lines, and never over a change seen elsewhere", async () => {
  function Guidance() {
    const [text, setText] = useState("base");
    return <TasksRefreshProvider><button onClick={() => setText("changed")}>outside edit</button><SessionRolesSettings instructions={text} projectId={task.projectId} /></TasksRefreshProvider>;
  }
  const slot = renderSlot({ component: Guidance }, {}, { rpc: { getSessionRoles: () => catalog, updateProject: () => ({}) } });
  const area = await slot.findByLabelText("Project role guidance");
  const saves = () => slot.rpcCalls.filter((call) => call.method === "updateProject");
  expect(slot.queryByRole("button", { name: "Save role guidance" })).toBeNull();
  fireEvent.change(area, { target: { value: "base\nmore" } });
  fireEvent.keyDown(area, { key: "Enter" });
  expect(saves()).toHaveLength(0);
  fireEvent.blur(area);
  await waitFor(() => expect(saves()).toEqual([{ method: "updateProject", input: { projectId: task.projectId, sessionRoleInstructions: "base\nmore" } }]));
  fireEvent.change(area, { target: { value: "é".repeat(600) } }); // 1,200 bytes
  expect((await slot.findByRole("alert")).textContent).toContain("1,000");
  fireEvent.blur(area);
  await settle();
  expect(saves()).toHaveLength(1);
  fireEvent.change(area, { target: { value: "mine" } });
  fireEvent.click(slot.getByRole("button", { name: "outside edit" }));
  expect(await slot.findByText(/Guidance changed elsewhere/)).toBeTruthy();
  fireEvent.blur(area);
  await settle();
  expect(saves()).toHaveLength(1);
});

it("shows what a delayed refusal left unconfirmed, drops the queued edit, reloads the winner and leaves no Failed or Retry", async () => {
  const state = { current: catalog };
  let rejectFirst!: () => void;
  const gate = new Promise<void>((_resolve, reject) => { rejectFirst = () => reject(new Error("The session roles changed since they were read")); });
  gate.catch(() => {});
  const slot = renderSlot({ component: Settings }, {}, { rpc: { getSessionRoles: () => state.current, updateSessionRoles: async () => { await gate; return state.current; } } });
  const label = await slot.findByLabelText("Label of executor");
  fireEvent.change(label, { target: { value: "Implementer" } });
  fireEvent.blur(label); // in flight
  fireEvent.click(slot.getByRole("button", { name: "Remove lead" })); // pending behind it
  state.current = { roles: [{ key: "lead", label: "Boss" }, { key: "executor", label: "Executor" }, { key: "qa", label: "QA" }], revision: 3, explicit: true };
  rejectFirst();
  await waitFor(() => expect((slot.getByLabelText("Label of lead") as HTMLInputElement).value).toBe("Boss"));
  const alerts = slot.getAllByRole("alert").map((node) => node.textContent ?? "");
  expect(alerts.some((text) => /changed since they were read/.test(text))).toBe(true); // the removal left the list unconfirmed: the error is at the list
  expect(alerts.some((text) => /This change was not saved/.test(text))).toBe(true); // and the rename at its row
  expect(slot.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(slot.queryByText(/^Failed/)).toBeNull();
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await settle();
  expect(writes(slot)).toHaveLength(1); // the pending snapshot was never sent
  expect((slot.getByLabelText("Label of qa") as HTMLInputElement).value).toBe("QA");
});

it("drops a row's draft and error when the defaults are restored, when the role is removed and when it is gone from a new snapshot", async () => {
  const roles = store({ roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Old" }, { key: "scout", label: "Scout" }], revision: 2, explicit: true });
  const slot = renderSlot({ component: Settings }, {}, { rpc: roles.rpc });
  const field = (key: string) => slot.getByLabelText(`Label of ${key}`) as HTMLInputElement;
  const invalid = (key: string) => { fireEvent.change(field(key), { target: { value: "   " } }); fireEvent.blur(field(key)); expect(field(key).getAttribute("aria-invalid")).toBe("true"); };
  await slot.findByLabelText("Label of executor");
  invalid("executor"); // restore defaults
  fireEvent.click(slot.getByRole("button", { name: "Restore defaults" }));
  fireEvent.click(slot.getByRole("button", { name: "Replace roles" }));
  await waitFor(() => expect(field("executor").value).toBe("Executor"));
  expect(field("executor").getAttribute("aria-invalid")).toBeNull();
  await waitFor(() => expect(roles.state.current.revision).toBe(3));
  invalid("scout"); // remove, then add the same key again
  fireEvent.click(slot.getByRole("button", { name: "Remove scout" }));
  await waitFor(() => expect(roles.state.current.revision).toBe(4));
  fireEvent.change(slot.getByLabelText("New role key"), { target: { value: "scout" } });
  fireEvent.change(slot.getByLabelText("New role label"), { target: { value: "Again" } });
  fireEvent.click(slot.getByRole("button", { name: "Add role" }));
  await waitFor(() => expect(field("scout").value).toBe("Again"));
  expect(field("scout").getAttribute("aria-invalid")).toBeNull();
  await waitFor(() => expect(roles.state.current.revision).toBe(5));
  invalid("qa"); // removed elsewhere, then back from outside
  roles.state.current = { ...roles.state.current, roles: roles.state.current.roles.filter((role) => role.key !== "qa"), revision: 6 };
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await waitFor(() => expect(slot.queryByLabelText("Label of qa")).toBeNull());
  roles.state.current = { ...roles.state.current, roles: [...roles.state.current.roles, { key: "qa", label: "Back" }], revision: 7 };
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await waitFor(() => expect(field("qa").value).toBe("Back"));
  expect(field("qa").getAttribute("aria-invalid")).toBeNull();
});

it("retries a failed guidance save with the current draft behind the same guards, and clears the failure on Reload guidance", async () => {
  function Guidance() {
    const [text, setText] = useState("base");
    return <TasksRefreshProvider><button onClick={() => setText((current) => `${current}!`)}>outside edit</button><SessionRolesSettings instructions={text} projectId={task.projectId} /></TasksRefreshProvider>;
  }
  let fail = true;
  const slot = renderSlot({ component: Guidance }, {}, { rpc: { getSessionRoles: () => catalog, updateProject: () => { if (fail) throw new Error("offline"); return {}; } } });
  const saves = () => slot.rpcCalls.filter((call) => call.method === "updateProject");
  const area = await slot.findByLabelText("Project role guidance");
  fireEvent.change(area, { target: { value: "first" } });
  fireEvent.blur(area);
  fireEvent.click(await slot.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(saves()).toHaveLength(2)); // the retry still fails
  fail = false;
  fireEvent.change(area, { target: { value: "second" } });
  fireEvent.click(await slot.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(saves()).toHaveLength(3));
  expect(saves()[2]!.input).toMatchObject({ sessionRoleInstructions: "second" });
  await waitFor(() => expect(slot.queryByRole("button", { name: "Retry" })).toBeNull());
  // After a seen outside change a failed save's Retry writes nothing and clears the failure.
  fail = true;
  fireEvent.change(area, { target: { value: "third" } });
  fireEvent.blur(area);
  const retry = await slot.findByRole("button", { name: "Retry" });
  expect(saves()).toHaveLength(4);
  fireEvent.click(slot.getByRole("button", { name: "outside edit" }));
  fireEvent.click(retry);
  await settle();
  expect(saves()).toHaveLength(4);
  expect(slot.queryByRole("button", { name: "Retry" })).toBeNull();
  // Reload guidance drops a failure that was there when the outside change arrived.
  fireEvent.click(slot.getByRole("button", { name: "Reload guidance" }));
  fireEvent.change(area, { target: { value: "fifth" } });
  fireEvent.blur(area);
  await slot.findByRole("button", { name: "Retry" });
  fireEvent.click(slot.getByRole("button", { name: "outside edit" }));
  fireEvent.click(await slot.findByRole("button", { name: "Reload guidance" }));
  expect(slot.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(saves()).toHaveLength(5);
});

it("keeps a write in flight with the project it was made for when the project changes", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const other = { roles: [{ key: "scout", label: "Scout" }], revision: 7, explicit: true };
  function Switching() {
    const [id, setId] = useState(task.projectId);
    return <TasksRefreshProvider><button onClick={() => setId("proj_other")}>switch project</button><SessionRolesSettings instructions="" projectId={id} /></TasksRefreshProvider>;
  }
  const slot = renderSlot({ component: Switching }, {}, {
    rpc: { getSessionRoles: (input: unknown) => (rpcInput(input).projectId === "proj_other" ? other : catalog), updateSessionRoles: async () => { await gate; return { ...catalog, revision: 3 }; } },
  });
  fireEvent.click(await slot.findByRole("button", { name: "Remove lead" }));
  await waitFor(() => expect(writes(slot)).toHaveLength(1));
  fireEvent.click(slot.getByRole("button", { name: "switch project" }));
  await waitFor(() => expect((slot.getByLabelText("Label of scout") as HTMLInputElement).value).toBe("Scout"));
  release();
  await settle();
  expect(writes(slot)).toHaveLength(1);
  expect(writes(slot)[0]!.input).toMatchObject({ projectId: task.projectId });
  expect(slot.queryByLabelText("Label of executor")).toBeNull();
});


it("puts the lead first, keeps the remaining order, and puts PR metadata below the full name", async () => {
  const title = "Example executor with a long title " + "LongToken".repeat(12);
  const slot = renderSlot({ component: Sessions }, {
    threads: [link("thr_aaa", title, "executor"), link("thr_bbb", "Reader session", null), link("thr_ccc", "Lead session", "lead")],
    pullRequests: [{ url: "https://github.com/example/service/pull/42", number: 42, title: "Example change", state: "open", updatedAt: task.updatedAt, threadIds: ["thr_aaa"] }],
  }, {
    rpc: { getSessionRoles: () => catalog, updateTaskThreadRole: () => ({}) },
  });
  const caption = await slot.findByLabelText(`Role of ${title}`);
  const name = slot.getByRole("button", { name: `Open thread ${title}` });
  const pr = slot.getByRole("link", { name: /Pull request #42/ });
  expect(slot.getAllByRole("button", { name: /^Open thread / }).map((node) => node.textContent)).toEqual(["Lead session", title, "Reader session"]);
  expect(caption.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(name.textContent).toBe(title);
  expect(name.compareDocumentPosition(pr) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  caption.focus();
  expect(document.activeElement).toBe(caption);
  fireEvent.change(caption, { target: { value: "" } });
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "updateTaskThreadRole", input: { taskId: task.id, threadId: "thr_aaa", role: null, expected: { role: "executor", historicalLead: false } } }));
});

it.each([true, false])("shows the lead group only if a current lead exists (%s)", async (hasLead) => {
  const slot = renderSlot({ component: Sessions }, { threads: [link("thr_aaa", "Example session", hasLead ? "lead" : null)] }, {
    rpc: { getSessionRoles: () => catalog },
  });
  const caption = await slot.findByLabelText("Role of Example session") as HTMLSelectElement;
  expect(Boolean(slot.queryByRole("group", { name: "Current lead" }))).toBe(hasLead);
  expect(caption.selectedOptions[0]!.textContent).toBe(hasLead ? "Active lead" : "No role");
  expect(slot.queryByText("None")).toBeNull();
});

it("lays every session row out in one list, whatever its status, role availability or lead state", async () => {
  const failed = (threadId: string, title: string, role: string | null, extra = {}) => ({ ...link(threadId, title, role), liveStatus: "failed" as const, ...extra });
  const threads = [
    link("thr_wrk", "Working session", null),
    failed("thr_fa1", "Failed lead", "lead"),
    failed("thr_fa2", "Failed unknown", null, { roleAvailability: "unknown" as const }),
    failed("thr_fa3", "Failed unavailable", null, { roleAvailability: "unavailable" as const }),
    failed("thr_fa4", "Failed former lead", "lead", { historicalLead: true }),
  ];
  const slot = renderSlot({ component: Sessions }, { threads }, { rpc: { getSessionRoles: () => catalog } });
  await slot.findByLabelText("Role of Working session");
  const rows = slot.container.querySelectorAll("[data-thread-status]");
  expect([...rows].map((row) => row.getAttribute("data-thread-status"))).toEqual(["failed", "working", "failed", "failed", "failed"]);
  const list = rows[0]!.parentElement!;
  expect([...list.children]).toEqual([...rows]);
});
