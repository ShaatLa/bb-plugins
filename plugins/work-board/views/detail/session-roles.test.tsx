// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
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

it("edits the session roles in the settings with a revision-checked save", async () => {
  const slot = renderSlot({ component: Settings }, {}, {
    rpc: { getSessionRoles: () => catalog, updateSessionRoles: (input: unknown) => ({ ...catalog, roles: rpcInput(input).roles, revision: 3 }) },
  });
  const label = await slot.findByLabelText("Label of executor");
  const save = slot.getByRole("button", { name: "Save roles" });
  expect(save).toHaveProperty("disabled", true);
  fireEvent.change(label, { target: { value: "Implementer" } });
  expect(slot.getByLabelText("Label of executor")).toHaveProperty("value", "Implementer");
  fireEvent.change(slot.getByLabelText("New role key"), { target: { value: "Bad Key" } });
  expect(slot.getByRole("button", { name: "Add role" })).toHaveProperty("disabled", true);
  fireEvent.change(slot.getByLabelText("New role key"), { target: { value: "auditor" } });
  fireEvent.change(slot.getByLabelText("New role label"), { target: { value: "Auditor" } });
  fireEvent.click(slot.getByRole("button", { name: "Add role" }));
  fireEvent.click(slot.getByRole("button", { name: "Remove lead" }));
  fireEvent.keyDown(slot.getByRole("button", { name: /^Move auditor/ }), { key: "ArrowUp", altKey: true });
  expect(save).toHaveProperty("disabled", false);
  fireEvent.click(save);
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "updateSessionRoles", input: { projectId: task.projectId, expectedRevision: 2, roles: [{ key: "auditor", label: "Auditor" }, { key: "executor", label: "Implementer" }] } }));
});

it("reorders the settings roles by drag and drop and by Alt+Arrow, and saves the reordered list", async () => {
  const three = { roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Executor" }, { key: "scout", label: "Scout" }], revision: 5, explicit: true };
  const slot = renderSlot({ component: Settings }, {}, { rpc: { getSessionRoles: () => three, updateSessionRoles: (input: unknown) => ({ ...three, roles: rpcInput(input).roles, revision: 6 }) } });
  await slot.findByLabelText("Label of lead");
  const order = () => Array.from(slot.container.querySelectorAll("[data-role-handle]")).map((node) => (node as HTMLElement).dataset.roleHandle);
  const handle = (key: string) => slot.getByRole("button", { name: new RegExp(`^Move ${key} `) });
  const row = (key: string) => handle(key).closest("li")!;
  const said = () => slot.getByRole("status").textContent;
  const dataTransfer = { effectAllowed: "", setData() {} };
  for (const li of slot.container.querySelectorAll("li")) li.getBoundingClientRect = () => ({ top: 0, height: 40 } as DOMRect);
  expect(slot.queryByRole("button", { name: "Move executor up" })).toBeNull();
  expect(handle("lead").getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
  const save = slot.getByRole("button", { name: "Save roles" });
  // Dropping on the lower half of the last row puts the role last; a drop at its own boundary changes nothing.
  fireEvent.dragStart(handle("lead"), { dataTransfer });
  fireEvent.dragOver(row("scout"), { clientY: 30, dataTransfer });
  expect(row("scout").getAttribute("data-state")).toBe("drop-after");
  fireEvent.drop(row("scout"), { dataTransfer });
  expect(order()).toEqual(["executor", "scout", "lead"]);
  fireEvent.dragStart(handle("lead"), { dataTransfer });
  fireEvent.dragOver(row("executor"), { clientY: 30, dataTransfer }); // the lower half of executor: between executor and scout
  fireEvent.drop(row("executor"), { dataTransfer });
  expect(order()).toEqual(["executor", "lead", "scout"]);
  fireEvent.dragStart(handle("lead"), { dataTransfer });
  fireEvent.dragOver(row("executor"), { clientY: 30, dataTransfer }); // the boundary right above lead itself
  fireEvent.drop(row("executor"), { dataTransfer });
  expect(order()).toEqual(["executor", "lead", "scout"]);
  expect(slot.container.querySelector('[data-state="drop-before"], [data-state="drop-after"]')).toBeNull();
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
  expect(save).toHaveProperty("disabled", false);
  fireEvent.click(save);
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "updateSessionRoles", input: { projectId: task.projectId, expectedRevision: 5, roles: [{ key: "lead", label: "Lead" }, { key: "scout", label: "Scout" }, { key: "executor", label: "Executor" }] } }));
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

it("keeps the owner's edits when the roles change elsewhere, pauses saving, and reloads only on request", async () => {
  let current = { roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Executor" }], revision: 2, explicit: true };
  const slot = renderSlot({ component: Settings }, {}, {
    rpc: { getSessionRoles: () => current, updateSessionRoles: () => { throw new Error("The session roles changed since they were read"); } },
  });
  await slot.findByLabelText("Label of executor");
  fireEvent.change(slot.getByLabelText("Label of executor"), { target: { value: "Implementer" } });
  await waitFor(() => expect(slot.getByRole("button", { name: "Save roles" })).toHaveProperty("disabled", false));
  // The manager saves another catalog meanwhile: the edits stay, saving pauses, and the page says why.
  current = { roles: [{ key: "lead", label: "Boss" }, { key: "qa", label: "QA" }], revision: 3, explicit: true };
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await waitFor(() => expect(slot.getByText(/changed elsewhere/)).toBeTruthy());
  expect((slot.getByLabelText("Label of executor") as HTMLInputElement).value).toBe("Implementer");
  expect(slot.getByRole("button", { name: "Save roles" })).toHaveProperty("disabled", true);
  expect(slot.rpcCalls.some((call) => call.method === "updateSessionRoles")).toBe(false);
  // The explicit reload takes the current roles, discarding the edits.
  fireEvent.click(slot.getByRole("button", { name: "Discard edits and reload" }));
  await waitFor(() => expect((slot.getByLabelText("Label of lead") as HTMLInputElement).value).toBe("Boss"));
  expect(slot.queryByLabelText("Label of executor")).toBeNull();
  expect(slot.queryByText(/changed elsewhere/)).toBeNull();
  expect(slot.getByRole("button", { name: "Save roles" })).toHaveProperty("disabled", true);
});

it("takes a catalog saved elsewhere into an untouched editor, and checks a save against the revision it was edited from", async () => {
  let current = { roles: [{ key: "lead", label: "Lead" }, { key: "executor", label: "Executor" }], revision: 2, explicit: true };
  const slot = renderSlot({ component: Settings }, {}, { rpc: { getSessionRoles: () => current, updateSessionRoles: (input: unknown) => ({ ...current, roles: rpcInput(input).roles, revision: 4 }) } });
  await slot.findByLabelText("Label of executor");
  current = { roles: [{ key: "lead", label: "Boss" }], revision: 3, explicit: true };
  await slot.emitRealtime("projects:changed", { projectId: task.projectId });
  await waitFor(() => expect((slot.getByLabelText("Label of lead") as HTMLInputElement).value).toBe("Boss")); // untouched: replaced without a prompt
  fireEvent.change(slot.getByLabelText("Label of lead"), { target: { value: "Chief" } });
  fireEvent.click(slot.getByRole("button", { name: "Save roles" }));
  await waitFor(() => expect(slot.rpcCalls).toContainEqual({ method: "updateSessionRoles", input: { projectId: task.projectId, expectedRevision: 3, roles: [{ key: "lead", label: "Chief" }] } }));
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
