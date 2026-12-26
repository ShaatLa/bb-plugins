// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TasksRefreshProvider } from "../../shell/refresh";
import { makeTask } from "../../test-fixtures";
import { DefinitionOfDone, DodColumns } from "./dod";
import { useState } from "react";

afterEach(cleanup);
const task = makeTask();
const view = { frozen: true, items: [{ id: "item_example", text: "Review", checked: false }] };
for (const gutter of [false, true]) it(`uses the same checkbox column for rows and Add ${gutter ? "with" : "without"} a gutter`, () => {
  const { getByRole } = render(<>
    <DodColumns gutter={gutter ? <span>Handle</span> : null} control={<input type="checkbox" aria-label="Item" />} />
    <DodColumns gutter={gutter ? <span /> : null} control={<button type="button">Add item</button>} />
  </>);
  const checkboxColumn = getByRole("checkbox").parentElement!;
  const addColumn = getByRole("button").parentElement!;
  expect(checkboxColumn.className).toBe(addColumn.className);
  expect(checkboxColumn.previousElementSibling === null).toBe(!gutter);
  expect(addColumn.previousElementSibling === null).toBe(!gutter);
  if (gutter) expect(checkboxColumn.previousElementSibling!.className).toBe(addColumn.previousElementSibling!.className);
});
for (const session of [false, true]) it(`shows a ${session ? "session" : "read-only"} checklist without mutation controls`, async () => {
  const writes = vi.fn();
  const registration = { component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable={false} session={session} /></TasksRefreshProvider> };
  const slot = renderSlot(registration, {}, { rpc: { dodShow: () => ({ dod: view }), dodChange: writes, dodSetChecked: writes } });
  const checkbox = await slot.findByRole("checkbox", { name: "Review" });
  expect(checkbox).toHaveProperty("disabled", true);
  fireEvent.click(checkbox);
  expect(slot.queryByRole("button", { name: "Edit" })).toBeNull();
  await waitFor(() => expect(writes).not.toHaveBeenCalled());
  if (session) expect(slot.getByText(/work_board_authorize_dod/)).toBeTruthy();
});

it("does not submit evidence drafted for text changed by another session", async () => {
  let current = { frozen: true, items: [{ id: "item_example", text: "Original", checked: false }] };
  const writes = vi.fn();
  const registration = { component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> };
  const slot = renderSlot(registration, {}, { rpc: { dodShow: () => ({ dod: current }), dodSetChecked: writes } });
  fireEvent.click(await slot.findByRole("checkbox", { name: "Original" }));
  fireEvent.change(slot.getByLabelText("Evidence"), { target: { value: "https://example.com/evidence" } });
  current = { ...current, items: [{ id: "item_example", text: "Changed", checked: false }] };
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id, projectId: task.projectId });
  await slot.findByRole("checkbox", { name: "Changed" });
  const save = slot.queryByRole("button", { name: "Save" });
  if (save && !save.hasAttribute("disabled")) fireEvent.click(save);
  expect(writes).not.toHaveBeenCalled();
});

it("invalidates evidence when the prior check state changes", async () => {
  let current = { frozen: true, items: [{ id: "item_example", text: "Review", checked: false }] };
  const writes = vi.fn();
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodSetChecked: writes } });
  fireEvent.click(await slot.findByRole("checkbox", { name: "Review" }));
  fireEvent.change(slot.getByLabelText("Evidence"), { target: { value: "https://example.com/evidence" } });
  current = { ...current, items: [{ ...current.items[0]!, checked: true }] };
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id });
  await waitFor(() => expect(slot.getByRole("checkbox", { name: "Review" })).toHaveProperty("checked", true));
  expect(slot.queryByLabelText("Evidence")).toBeNull();
  expect(writes).not.toHaveBeenCalled();
});

it("refreshes and requires a fresh confirmation after a transactional stale refusal", async () => {
  let text = "Original";
  const writes = vi.fn(() => { text = "Changed"; return { error: { code: "dod_item_stale", message: "Item changed" } }; });
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: { frozen: true, items: [{ id: "item_example", text, checked: false }] } }), dodSetChecked: writes } });
  fireEvent.click(await slot.findByRole("checkbox", { name: "Original" }));
  fireEvent.change(slot.getByLabelText("Evidence"), { target: { value: "https://example.com/evidence" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await slot.findByText("Item changed");
  await slot.findByRole("checkbox", { name: "Changed" });
  expect(slot.queryByLabelText("Evidence")).toBeNull();
  expect(writes).toHaveBeenCalledTimes(1);
});

it("hides open mark and edit controls when permission or freeze changes", async () => {
  let frozen = false;
  const writes = vi.fn();
  function Wrapper() {
    const [editable, setEditable] = useState(true);
    return <TasksRefreshProvider><button onClick={() => setEditable(false)}>Revoke</button><DefinitionOfDone task={task} editable={editable} session={false} /></TasksRefreshProvider>;
  }
  const slot = renderSlot({ component: Wrapper }, {}, { rpc: { dodShow: () => ({ dod: { ...view, frozen } }), dodChange: writes, dodSetChecked: writes } });
  fireEvent.pointerDown(await slot.findByRole("button", { name: "Actions for Review" }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit" }));
  expect(slot.getByLabelText("Edit item")).toBeTruthy();
  frozen = true;
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id });
  await waitFor(() => expect(slot.queryByLabelText("Edit item")).toBeNull());
  fireEvent.click(slot.getByRole("checkbox", { name: "Review" }));
  expect(slot.getByLabelText("Evidence")).toBeTruthy();
  fireEvent.click(slot.getByRole("button", { name: "Revoke" }));
  expect(slot.queryByLabelText("Evidence")).toBeNull();
  expect(writes).not.toHaveBeenCalled();
});


it("cancels a keyboard drag if realtime changes the same IDs in a different order", async () => {
  let current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const writes = vi.fn();
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move First" });
  fireEvent.keyDown(handle, { key: " " });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  current = { ...current, items: [current.items[1]!, current.items[0]!] };
  await slot.behavior.emitRealtime("tasks:changed", { taskId: task.id });
  await waitFor(() => expect(slot.getByRole("button", { name: "Move First" }).getAttribute("aria-pressed")).toBe("false"));
  fireEvent.keyDown(slot.getByRole("button", { name: "Move First" }), { key: "Enter" });
  expect(slot.getByRole("button", { name: "Move First" }).getAttribute("aria-pressed")).toBe("false");
  expect(writes).not.toHaveBeenCalled();
});

it("commits keyboard reordering once and ignores a no-op", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move First" });
  fireEvent.keyDown(handle, { key: " " });
  fireEvent.keyDown(handle, { key: "Enter" });
  expect(writes).not.toHaveBeenCalled();
  fireEvent.keyDown(handle, { key: " " });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(slot.getByRole("button", { name: "Move First" }), { key: "Enter" });
  await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
  expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "reorder", ids: ["b", "a"] } }));
});

it("validates contextual add and edit actions", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const add = await slot.findByRole("button", { name: "Add item" });
  expect(add.textContent).toBe("Add item");
  expect(add.hasAttribute("title")).toBe(false);
  fireEvent.click(add);
  expect(slot.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
  fireEvent.change(slot.getByLabelText("New item"), { target: { value: "Third" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "add", text: "Third" } })));
  await waitFor(() => expect(document.activeElement).toBe(slot.getByRole("button", { name: "Add item" })));
  fireEvent.pointerDown(slot.getByRole("button", { name: "Actions for First" }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit" }));
  fireEvent.change(slot.getByLabelText("Edit item"), { target: { value: "" } });
  expect(slot.getByRole("button", { name: "Save" })).toHaveProperty("disabled", true);
  fireEvent.change(slot.getByLabelText("Edit item"), { target: { value: "Changed" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "edit", id: "a", text: "Changed" } })));
  await waitFor(() => expect(document.activeElement).toBe(slot.getByRole("button", { name: "Actions for First" })));
});

it("aligns add and edit forms with the item text column", async () => {
  const text = "A long item that can wrap across several lines in a narrow panel";
  const current = { frozen: false, items: [{ id: "a", text, checked: false }] };
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }) } });
  const checkbox = await slot.findByRole("checkbox", { name: text });
  expect(checkbox.classList.contains("mt-1")).toBe(false);
  const row = checkbox.parentElement!.parentElement!;
  fireEvent.click(slot.getByRole("button", { name: "Add item" }));
  const form = slot.getByLabelText("New item").parentElement!;
  expect(form.className).toBe(row.querySelector("span.break-words")!.className.replace(" break-words [overflow-wrap:anywhere]", ""));
  expect(form.previousElementSibling!.className).toBe(checkbox.parentElement!.className);
  expect(form.parentElement!.className).toBe(row.className);
  expect(form.closest("[data-dod-add-row]")!.previousElementSibling!.tagName).toBe("OL");
  expect(form.closest("[data-dod-add-row]")!.className).toContain("mt-2");
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  fireEvent.pointerDown(slot.getByRole("button", { name: `Actions for ${text}` }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit" }));
  expect(slot.getByLabelText("Edit item").parentElement!.previousElementSibling!.className).toBe(checkbox.parentElement!.className);
  expect(checkbox.classList.contains("mt-1")).toBe(true);
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  expect(checkbox.classList.contains("mt-1")).toBe(false);
});

it.each(["Save", "Cancel"])("keeps spacing on the add row after %s", async action => {
  let items = [{ id: "a", text: "A long synthetic item that wraps in a narrow checklist panel", checked: false }];
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: {
    dodShow: () => ({ dod: { frozen: false, items } }),
    dodChange: () => { items = [...items, { id: "b", text: "Added item", checked: false }]; return {}; },
  } });
  const add = await slot.findByRole("button", { name: "Add item" });
  const row = add.closest("[data-dod-add-row]")!;
  expect(row.className).toContain("mt-2");
  fireEvent.click(add);
  expect(slot.getByLabelText("New item").closest("[data-dod-add-row]")).toBe(row);
  expect(slot.getByRole("button", { name: "Save" }).parentElement!.className).toBe("pt-4");
  if (action === "Save") fireEvent.change(slot.getByLabelText("New item"), { target: { value: "Added item" } });
  fireEvent.click(slot.getByRole("button", { name: action }));
  await waitFor(() => expect(slot.getByRole("button", { name: "Add item" }).closest("[data-dod-add-row]")).toBe(row));
  if (action === "Save") expect(await slot.findByRole("checkbox", { name: "Added item" })).toBeTruthy();
});

it.each(["Save", "Cancel"])("keeps edit action spacing and restores the normal row after %s", async action => {
  let items = [{ id: "a", text: "Original item", checked: false }];
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: {
    dodShow: () => ({ dod: { frozen: false, items } }),
    dodChange: () => { items = [{ id: "a", text: "Changed item", checked: false }]; return {}; },
  } });
  fireEvent.pointerDown(await slot.findByRole("button", { name: "Actions for Original item" }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit" }));
  const input = slot.getByLabelText("Edit item");
  expect(slot.getByRole("button", { name: "Save" }).parentElement!.className).toBe("pt-4");
  if (action === "Save") fireEvent.change(input, { target: { value: "Changed item" } });
  fireEvent.click(slot.getByRole("button", { name: action }));
  const text = action === "Save" ? "Changed item" : "Original item";
  const checkbox = await slot.findByRole("checkbox", { name: text });
  await waitFor(() => expect(slot.queryByLabelText("Edit item")).toBeNull());
  expect(checkbox.classList.contains("mt-1")).toBe(false);
  expect(slot.getByRole("button", { name: `Actions for ${text}` })).toBeTruthy();
});

it("shows reorder failure and restores the server order", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const writes = vi.fn(() => { throw new Error("Unable to reorder"); });
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move First" });
  fireEvent.keyDown(handle, { key: " " });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(slot.getByRole("button", { name: "Move First" }), { key: "Enter" });
  expect(await slot.findByRole("alert")).toHaveProperty("textContent", "Unable to reorder");
  const boxes = slot.getAllByRole("checkbox");
  expect(boxes.map(box => box.getAttribute("aria-label"))).toEqual(["First", "Second"]);
});

it("cancels a keyboard drag without writing", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const writes = vi.fn();
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move First" });
  fireEvent.keyDown(handle, { key: " " });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(slot.getByRole("button", { name: "Move First" }), { key: "Escape" });
  expect(slot.getAllByRole("checkbox").map(box => box.getAttribute("aria-label"))).toEqual(["First", "Second"]);
  expect(writes).not.toHaveBeenCalled();
});

it("commits a pointer drop at its new position", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move First" });
  const list = handle.closest("ol")!;
  list.setPointerCapture = vi.fn();
  const rows = list.querySelectorAll("li");
  vi.spyOn(rows[0]!, "getBoundingClientRect").mockReturnValue({ top: 0, height: 20 } as DOMRect);
  vi.spyOn(rows[1]!, "getBoundingClientRect").mockReturnValue({ top: 30, height: 20 } as DOMRect);
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
  fireEvent.pointerMove(list, { pointerId: 1, clientY: 40 });
  fireEvent.pointerUp(list, { pointerId: 1 });
  await waitFor(() => expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "reorder", ids: ["b", "a"] } })));
});

it.each([false, true])("submits %s checklist state with required detail", async checked => {
  const current = { frozen: true, items: [{ id: "a", text: "First", checked }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodSetChecked: writes } });
  fireEvent.click(await slot.findByRole("checkbox", { name: "First" }));
  fireEvent.change(slot.getByLabelText(checked ? "Reason" : "Evidence"), { target: { value: "Example detail" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toHaveBeenCalledWith(expect.objectContaining({ id: "a", checked: !checked, detail: "Example detail", expectedChecked: checked, expectedItemText: "First" })));
});

it("removes an item through the overflow menu", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  fireEvent.pointerDown(await slot.findByRole("button", { name: "Actions for First" }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Remove" }));
  await waitFor(() => expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "remove", id: "a" } })));
});


it("keeps a pointer drop stable at the same height across unequal rows", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "Short", checked: false }, { id: "b", text: "Long wrapped item", checked: false }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move Short" });
  const list = handle.closest("ol")!;
  list.setPointerCapture = vi.fn();
  const rows = Array.from(list.querySelectorAll("li"));
  for (const row of rows) vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
    const order = Array.from(list.querySelectorAll("li"));
    const first = order[0]!;
    const top = first === row ? 0 : (first.dataset.dodId === "a" ? 20 : 100) + 8;
    return { top, height: row.dataset.dodId === "a" ? 20 : 100 } as DOMRect;
  });
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1 });
  fireEvent.pointerMove(list, { pointerId: 1, clientY: 45 });
  expect(slot.getAllByRole("checkbox").map(box => box.getAttribute("aria-label"))).toEqual(["Long wrapped item", "Short"]);
  fireEvent.pointerMove(list, { pointerId: 1, clientY: 45 });
  expect(slot.getAllByRole("checkbox").map(box => box.getAttribute("aria-label"))).toEqual(["Long wrapped item", "Short"]);
  fireEvent.pointerUp(list, { pointerId: 1 });
  await waitFor(() => expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "reorder", ids: ["b", "a"] } })));
});

it("focuses add and edit fields and restores their triggers after cancel", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }) } });
  const add = await slot.findByRole("button", { name: "Add item" });
  add.focus(); fireEvent.click(add);
  expect(document.activeElement).toBe(slot.getByLabelText("New item"));
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  expect(document.activeElement).toBe(slot.getByRole("button", { name: "Add item" }));
  const trigger = slot.getByRole("button", { name: "Actions for First" });
  trigger.focus(); fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit" }));
  await waitFor(() => expect(document.activeElement).toBe(slot.getByLabelText("Edit item")));
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(slot.getByRole("button", { name: "Actions for First" })));
});

it("focuses the edit field and restores its menu trigger after cancel", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }) } });
  const trigger = await slot.findByRole("button", { name: "Actions for First" });
  trigger.focus(); fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole("menuitem", { name: "Edit" }));
  await waitFor(() => expect(document.activeElement).toBe(slot.getByLabelText("Edit item")));
  fireEvent.click(slot.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(slot.getByRole("button", { name: "Actions for First" })));
});

it("does not reorder when a tall second row is picked up and moved sideways", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "Short", checked: false }, { id: "b", text: "Long wrapped item", checked: false }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move Long wrapped item" });
  const list = handle.closest("ol")!;
  list.setPointerCapture = vi.fn();
  const rows = list.querySelectorAll("li");
  vi.spyOn(rows[0]!, "getBoundingClientRect").mockReturnValue({ top: 0, height: 20 } as DOMRect);
  vi.spyOn(rows[1]!, "getBoundingClientRect").mockReturnValue({ top: 28, height: 100 } as DOMRect);
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 42, clientX: 10 });
  fireEvent.pointerMove(list, { pointerId: 1, clientY: 42, clientX: 30 });
  expect(slot.getAllByRole("checkbox").map(box => box.getAttribute("aria-label"))).toEqual(["Short", "Long wrapped item"]);
  fireEvent.pointerUp(list, { pointerId: 1, clientY: 42 });
  expect(writes).not.toHaveBeenCalled();
  fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientY: 42 });
  fireEvent.pointerMove(list, { pointerId: 2, clientY: -30 });
  fireEvent.pointerUp(list, { pointerId: 2, clientY: -30 });
  await waitFor(() => expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "reorder", ids: ["b", "a"] } })));
});

it("restores focus to a checklist control after adding the tenth item", async () => {
  let items = Array.from({ length: 9 }, (_, i) => ({ id: `item_${i}`, text: `Item ${i}`, checked: false }));
  const writes = vi.fn(() => { items = [...items, { id: "item_9", text: "Tenth item", checked: false }]; return { dod: { frozen: false, items } }; });
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: { frozen: false, items } }), dodChange: writes } });
  fireEvent.click(await slot.findByRole("button", { name: "Add item" }));
  fireEvent.change(slot.getByLabelText("New item"), { target: { value: "Tenth item" } });
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  const added = await slot.findByRole("checkbox", { name: "Tenth item" });
  await waitFor(() => expect(document.activeElement).toBe(added));
  expect(slot.queryByRole("button", { name: "Add item" })).toBeNull();
});


it("drops a 300px row onto the short preceding row while sideways pickup is a no-op", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "Short", checked: false }, { id: "b", text: "Tall", checked: false }] };
  const writes = vi.fn(() => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move Tall" });
  const list = handle.closest("ol")!;
  list.setPointerCapture = vi.fn();
  const rows = list.querySelectorAll("li");
  vi.spyOn(rows[0]!, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 20, height: 20 } as DOMRect);
  vi.spyOn(rows[1]!, "getBoundingClientRect").mockReturnValue({ top: 28, bottom: 328, height: 300 } as DOMRect);
  fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 42 });
  fireEvent.pointerMove(list, { pointerId: 1, clientY: 42, clientX: 40 });
  fireEvent.pointerUp(list, { pointerId: 1, clientY: 42 });
  expect(writes).not.toHaveBeenCalled();
  fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientY: 42 });
  fireEvent.pointerMove(list, { pointerId: 2, clientY: 10 });
  fireEvent.pointerUp(list, { pointerId: 2, clientY: 10 });
  await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
  expect(writes).toHaveBeenCalledWith(expect.objectContaining({ change: { operation: "reorder", ids: ["b", "a"] } }));
});

it.each(["success", "failure"])("restores keyboard handle focus after reorder %s", async outcome => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  let settle!: () => void;
  const writes = vi.fn(() => new Promise((resolve, reject) => { settle = () => outcome === "success" ? resolve({ dod: current }) : reject(new Error("Reorder failed")); }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move First" });
  handle.focus();
  fireEvent.keyDown(handle, { key: " " });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(slot.getByRole("button", { name: "Move First" }), { key: "Enter" });
  await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
  const pendingHandle = slot.getByRole("button", { name: "Move First" }) as HTMLButtonElement;
  expect(pendingHandle.disabled).toBe(true);
  // jsdom refuses blur() on a disabled button, unlike a browser disabling its active element.
  pendingHandle.disabled = false;
  pendingHandle.blur();
  pendingHandle.disabled = true;
  expect(document.activeElement).not.toBe(pendingHandle);
  await act(async () => { settle(); });
  await waitFor(() => expect((slot.getByRole("button", { name: "Move First" }) as HTMLButtonElement).disabled).toBe(false));
  expect(document.activeElement).toBe(slot.getByRole("button", { name: "Move First" }));
  if (outcome === "failure") expect(slot.getByRole("alert").textContent).toBe("Reorder failed");
});

it("does not steal focus moved elsewhere during a keyboard reorder save", async () => {
  const current = { frozen: false, items: [{ id: "a", text: "First", checked: false }, { id: "b", text: "Second", checked: false }] };
  let finish!: () => void;
  const writes = vi.fn(() => new Promise(resolve => { finish = () => resolve({ dod: current }); }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><button>Outside checklist</button><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole("button", { name: "Move First" });
  handle.focus();
  fireEvent.keyDown(handle, { key: " " });
  fireEvent.keyDown(handle, { key: "ArrowDown" });
  fireEvent.keyDown(slot.getByRole("button", { name: "Move First" }), { key: "Enter" });
  await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
  const outside = slot.getByRole("button", { name: "Outside checklist" });
  outside.focus();
  await act(async () => { finish(); });
  await waitFor(() => expect((slot.getByRole("button", { name: "Move First" }) as HTMLButtonElement).disabled).toBe(false));
  expect(document.activeElement).toBe(outside);
});

it.each(['add', 'edit'] as const)('keeps focus on delayed %s failure and does not steal it on success', async kind => {
  const current = { frozen: false, items: [{ id: 'a', text: 'First', checked: false }] };
  let settle!: (ok: boolean) => void;
  const writes = vi.fn(() => new Promise((resolve, reject) => { settle = ok => ok ? resolve({ dod: current }) : reject(new Error('Save failed')); }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><button>Outside checklist</button><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const open = async () => {
    if (kind === 'add') fireEvent.click(await slot.findByRole('button', { name: 'Add item' }));
    else { fireEvent.pointerDown(await slot.findByRole('button', { name: 'Actions for First' }), { button: 0, ctrlKey: false }); fireEvent.click(await slot.findByRole('menuitem', { name: 'Edit' })); }
    const input = slot.getByLabelText(kind === 'add' ? 'New item' : 'Edit item');
    fireEvent.change(input, { target: { value: 'New text' } });
    const save = slot.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    save.focus(); fireEvent.click(save);
    save.disabled = false; save.blur(); save.disabled = true;
    return input;
  };
  const input = await open();
  await act(async () => settle(false));
  await waitFor(() => expect(document.activeElement).toBe(input));
  const save = slot.getByRole('button', { name: 'Save' });
  save.focus(); fireEvent.click(save);
  const outside = slot.getByRole('button', { name: 'Outside checklist' }); outside.focus();
  await act(async () => settle(true));
  await waitFor(() => expect(slot.queryByLabelText(kind === 'add' ? 'New item' : 'Edit item')).toBeNull());
  expect(document.activeElement).toBe(outside);
});

it('scrolls a captured touch at the edge until an offscreen slot is reachable and stops on cancel', async () => {
  const current = { frozen: false, items: Array.from({length: 5}, (_, i) => ({ id: `${i}`, text: `Item ${i}`, checked: false })) };
  const writes = vi.fn((_input: unknown) => ({ dod: current }));
  const slot = renderSlot({ component: () => <TasksRefreshProvider><div data-panel style={{ overflowY: 'auto' }}><DefinitionOfDone task={task} editable session={false} /></div></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }), dodChange: writes } });
  const handle = await slot.findByRole('button', { name: 'Move Item 0' });
  const list = handle.closest('ol')!;
  const panel = handle.closest<HTMLElement>('[data-panel]')!;
  list.setPointerCapture = vi.fn();
  Object.defineProperties(panel, { scrollHeight: { value: 300 }, clientHeight: { value: 100 } });
  vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 100, left: 0, right: 100 } as DOMRect);
  vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => ({ top: -panel.scrollTop } as DOMRect));
  list.querySelectorAll('li').forEach((row, i) => vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => ({ top: i * 40 - panel.scrollTop, height: 40 } as DOMRect)));
  let frame: FrameRequestCallback | undefined;
  const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frame = cb; return 1; });
  const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { frame = undefined; });
  fireEvent.pointerDown(handle, { button: 0, pointerId: 3, pointerType: 'touch', clientY: 10 });
  fireEvent.pointerMove(list, { pointerId: 3, pointerType: 'touch', clientY: 90 });
  for (let i = 0; i < 10; i++) { const next = frame; frame = undefined; act(() => next?.(i * 16)); }
  expect(panel.scrollTop).toBeGreaterThan(0);
  fireEvent.pointerUp(list, { pointerId: 3 });
  await waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
  expect(writes.mock.calls[0]![0]).toEqual(expect.objectContaining({ change: { operation: 'reorder', ids: ['1', '2', '3', '4', '0'] } }));
  await waitFor(() => expect((slot.getByRole('button', { name: 'Move Item 0' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.pointerDown(slot.getByRole('button', { name: 'Move Item 0' }), { button: 0, pointerId: 4, pointerType: 'touch', clientY: 10 });
  fireEvent.pointerMove(list, { pointerId: 4, pointerType: 'touch', clientY: 90 });
  fireEvent.pointerCancel(list, { pointerId: 4 });
  const position = panel.scrollTop;
  if (frame) act(() => frame?.(200));
  expect(panel.scrollTop).toBe(position);
  expect(writes).toHaveBeenCalledTimes(1);
  request.mockRestore(); cancel.mockRestore();
});

it.each([
  ['editable', true, false, false, false, null],
  ['frozen', true, true, false, false, 'List is frozen after plan approval or entry into work'],
  ['archived', true, true, true, false, 'Archived card: list cannot be edited'],
  ['closed', false, false, false, true, 'Closed card: list cannot be edited'],
  ['unauthorized', false, false, false, false, 'You do not have permission to edit this list'],
] as const)('shows editability for %s', async (_name, editable, frozen, archived, closed, reason) => {
  const itemTask = { ...task, archivedAt: archived ? '2025-01-01' : null };
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={itemTask} editable={editable} closed={closed} session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: { frozen, items: [{ id: 'a', text: 'First', checked: false }] } }) } });
  await slot.findByRole('checkbox', { name: 'First' });
  if (reason) expect(slot.getByRole('button', { name: reason })).toBeTruthy();
  else expect(slot.queryByRole('button', { name: /cannot be edited|frozen|permission|can be edited/ })).toBeNull();
  expect(slot.queryByText('Frozen after plan approval or entry into work.')).toBeNull();
  expect(!!slot.queryByRole('button', { name: 'Move First' })).toBe(editable && !frozen && !archived);
});

it('places the accessible handle before the checkbox and keeps it visible', async () => {
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: { frozen: false, items: [{ id: 'a', text: 'First', checked: false }] } }) } });
  const handle = await slot.findByRole('button', { name: 'Move First' });
  const checkbox = slot.getByRole('checkbox', { name: 'First' });
  expect(handle.compareDocumentPosition(checkbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(handle.classList).toContain('opacity-35');
  expect(handle.classList).toContain('hover:opacity-100');
  expect(handle.classList).toContain('focus-visible:opacity-100');
  expect(handle.classList).toContain('size-5');
  expect(handle.className).not.toContain('opacity-0');
  handle.focus();
  expect(document.activeElement).toBe(handle);
});

it('reserves a square row action column after the item text', async () => {
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: { frozen: false, items: [{ id: 'a', text: 'First', checked: false }] } }) } });
  const actions = await slot.findByRole('button', { name: 'Actions for First' });
  expect(actions.classList).toContain('size-5');
  expect(actions.classList).toContain('focus-visible:bg-state-hover');
  expect(actions.classList).toContain('before:-inset-1');
  expect(actions.parentElement!.classList).toContain('shrink-0');
  expect(actions.parentElement!.classList).not.toContain('absolute');
  expect(actions.closest('li')!.textContent).toContain('First');
  fireEvent.pointerDown(actions, { button: 0, ctrlKey: false });
  expect(await slot.findByRole('menuitem', { name: 'Edit' })).toBeTruthy();
  expect(slot.getByRole('menuitem', { name: 'Remove' })).toBeTruthy();
});

it('stops queued edge scrolling after a captured touch leaves sideways', async () => {
  const current = { frozen: false, items: Array.from({ length: 5 }, (_, i) => ({ id: `${i}`, text: `Item ${i}`, checked: false })) };
  const slot = renderSlot({ component: () => <TasksRefreshProvider><div data-panel style={{ overflowY: 'auto' }}><DefinitionOfDone task={task} editable session={false} /></div></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }) } });
  const handle = await slot.findByRole('button', { name: 'Move Item 0' });
  const list = handle.closest('ol')!;
  const panel = handle.closest<HTMLElement>('[data-panel]')!;
  list.setPointerCapture = vi.fn();
  Object.defineProperties(panel, { scrollHeight: { value: 300 }, clientHeight: { value: 100 } });
  vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 100, left: 0, right: 100 } as DOMRect);
  vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => ({ top: -panel.scrollTop } as DOMRect));
  list.querySelectorAll('li').forEach((row, i) => vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => ({ top: i * 40 - panel.scrollTop, height: 40 } as DOMRect)));
  let frame: FrameRequestCallback | undefined;
  const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { frame = cb; return 1; });
  const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { frame = undefined; });
  fireEvent.pointerDown(handle, { button: 0, pointerId: 7, pointerType: 'touch', clientX: 50, clientY: 10 });
  fireEvent.pointerMove(list, { pointerId: 7, pointerType: 'touch', clientX: 50, clientY: 90 });
  fireEvent.pointerMove(list, { pointerId: 7, pointerType: 'touch', clientX: 120, clientY: 90 });
  const before = slot.getAllByRole('checkbox').map(box => box.getAttribute('aria-label'));
  const queued = frame; frame = undefined; act(() => queued?.(16));
  expect(panel.scrollTop).toBe(0);
  expect(slot.getAllByRole('checkbox').map(box => box.getAttribute('aria-label'))).toEqual(before);
  fireEvent.pointerCancel(list, { pointerId: 7 });
  request.mockRestore(); cancel.mockRestore();
});

it.each(['add', 'edit'] as const)('does not reclaim %s focus after outside focus is dismissed while refresh is pending', async kind => {
  const current = { frozen: false, items: [{ id: 'a', text: 'First', checked: false }] };
  let resolveRefresh!: (value: { dod: typeof current }) => void;
  let reads = 0;
  const slot = renderSlot({ component: () => <TasksRefreshProvider><button>Outside checklist</button><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: {
    dodShow: () => ++reads === 1 ? { dod: current } : new Promise(resolve => { resolveRefresh = resolve; }),
    dodChange: () => ({ dod: current }),
  } });
  if (kind === 'add') fireEvent.click(await slot.findByRole('button', { name: 'Add item' }));
  else { fireEvent.pointerDown(await slot.findByRole('button', { name: 'Actions for First' }), { button: 0, ctrlKey: false }); fireEvent.click(await slot.findByRole('menuitem', { name: 'Edit' })); }
  fireEvent.change(slot.getByLabelText(kind === 'add' ? 'New item' : 'Edit item'), { target: { value: 'New text' } });
  const save = slot.getByRole('button', { name: 'Save' }); save.focus(); fireEvent.click(save);
  await waitFor(() => expect(resolveRefresh).toBeTypeOf('function'));
  const outside = slot.getByRole('button', { name: 'Outside checklist' }); outside.focus(); outside.blur();
  expect(document.activeElement).toBe(document.body);
  await act(async () => resolveRefresh({ dod: current }));
  await waitFor(() => expect(slot.queryByLabelText(kind === 'add' ? 'New item' : 'Edit item')).toBeNull());
  expect(document.activeElement).toBe(document.body);
});

it.each([['add', 'success'], ['add', 'failure'], ['edit', 'success'], ['edit', 'failure']] as const)('does not reclaim %s focus after pointer departure during delayed %s', async (kind, outcome) => {
  const current = { frozen: false, items: [{ id: 'a', text: 'First', checked: false }] };
  let settle!: () => void;
  const slot = renderSlot({ component: () => <TasksRefreshProvider><div data-outside>Outside</div><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: {
    dodShow: () => ({ dod: current }),
    dodChange: () => new Promise((resolve, reject) => { settle = () => outcome === 'success' ? resolve({ dod: current }) : reject(new Error('Save failed')); }),
  } });
  if (kind === 'add') fireEvent.click(await slot.findByRole('button', { name: 'Add item' }));
  else { fireEvent.pointerDown(await slot.findByRole('button', { name: 'Actions for First' }), { button: 0, ctrlKey: false }); fireEvent.click(await slot.findByRole('menuitem', { name: 'Edit' })); }
  const input = slot.getByLabelText(kind === 'add' ? 'New item' : 'Edit item');
  fireEvent.change(input, { target: { value: 'New text' } });
  const save = slot.getByRole('button', { name: 'Save' }); save.focus(); fireEvent.click(save);
  input.focus();
  fireEvent.pointerDown(slot.container.querySelector('[data-outside]')!, { pointerType: 'mouse' });
  input.blur();
  expect(document.activeElement).toBe(document.body);
  await act(async () => settle());
  await waitFor(() => expect((outcome === 'failure' ? slot.queryByRole('alert') : slot.queryByLabelText(kind === 'add' ? 'New item' : 'Edit item')) !== null).toBe(outcome === 'failure'));
  expect(document.activeElement).toBe(document.body);
});

it.each(['mouse', 'keyboard'] as const)('keeps every action visible while the %s menu has portal focus', async (input) => {
  const current = { frozen: false, items: [{ id: 'a', text: 'First', checked: false }, { id: 'b', text: 'Second', checked: false }] };
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }) } });
  const first = await slot.findByRole('button', { name: 'Actions for First' });
  const second = slot.getByRole('button', { name: 'Actions for Second' });
  expect(first.parentElement!.className).not.toContain('!opacity-100');
  expect(second.parentElement!.className).not.toContain('!opacity-100');
  first.focus();
  if (input === 'mouse') fireEvent.pointerDown(first, { button: 0, ctrlKey: false });
  else fireEvent.keyDown(first, { key: 'Enter' });
  const menu = await slot.findByRole('menu');
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  expect(first.parentElement!.className).toContain('!opacity-100');
  expect(second.parentElement!.className).toContain('!opacity-100');
  fireEvent.keyDown(menu, { key: 'Escape' });
  await waitFor(() => expect(slot.queryByRole('menu')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(first));
  expect(first.parentElement!.className).not.toContain('!opacity-100');
  expect(second.parentElement!.className).not.toContain('!opacity-100');
});

it('keeps an open menu visible while another row is being edited', async () => {
  const current = { frozen: false, items: [{ id: 'a', text: 'First', checked: false }, { id: 'b', text: 'Second', checked: false }, { id: 'c', text: 'Third', checked: false }] };
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod: current }) } });
  fireEvent.pointerDown(await slot.findByRole('button', { name: 'Actions for First' }), { button: 0, ctrlKey: false });
  fireEvent.click(await slot.findByRole('menuitem', { name: 'Edit' }));
  expect(slot.getByLabelText('Edit item')).toBeTruthy();
  const second = slot.getByRole('button', { name: 'Actions for Second' });
  const third = slot.getByRole('button', { name: 'Actions for Third' });
  fireEvent.pointerDown(second, { button: 0, ctrlKey: false });
  const menu = await slot.findByRole('menu');
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
  expect(second.parentElement!.className).toContain('!opacity-100');
  expect(third.parentElement!.className).toContain('!opacity-100');
});

it('clears open menu visibility when editability is lost and regained', async () => {
  const current = { frozen: false, items: [{ id: 'a', text: 'First', checked: false }, { id: 'b', text: 'Second', checked: false }] };
  function Wrapper() {
    const [editable, setEditable] = useState(true);
    return <TasksRefreshProvider><button onClick={() => setEditable(v => !v)}>Toggle permission</button><DefinitionOfDone task={task} editable={editable} session={false} /></TasksRefreshProvider>;
  }
  const slot = renderSlot({ component: Wrapper }, {}, { rpc: { dodShow: () => ({ dod: current }) } });
  fireEvent.pointerDown(await slot.findByRole('button', { name: 'Actions for First' }), { button: 0, ctrlKey: false });
  await slot.findByRole('menu');
  expect(slot.getByRole('button', { name: 'Actions for Second', hidden: true }).parentElement!.className).toContain('!opacity-100');
  fireEvent.click(slot.getByRole('button', { name: 'Toggle permission', hidden: true }));
  await waitFor(() => expect(slot.queryByRole('button', { name: 'Actions for First', hidden: true })).toBeNull());
  fireEvent.click(slot.getByRole('button', { name: 'Toggle permission', hidden: true }));
  const first = await slot.findByRole('button', { name: 'Actions for First' });
  expect(first.parentElement!.className).not.toContain('!opacity-100');
  expect(slot.getByRole('button', { name: 'Actions for Second' }).parentElement!.className).not.toContain('!opacity-100');
});

it('shows items added to a card that initially had no Definition of done field', async () => {
  let dod: { frozen: boolean; items: { id: string; text: string; checked: boolean }[] } | null = null;
  const slot = renderSlot({ component: () => <TasksRefreshProvider><DefinitionOfDone task={task} editable session={false} /></TasksRefreshProvider> }, {}, { rpc: { dodShow: () => ({ dod }) } });
  await waitFor(() => expect(slot.queryByText('Loading Definition of done…')).toBeNull());
  expect(slot.queryByLabelText('Definition of done')).toBeNull();
  dod = { frozen: false, items: [{ id: 'a', text: 'Added later', checked: false }] };
  await slot.behavior.emitRealtime('tasks:changed', { taskId: task.id });
  expect(await slot.findByRole('checkbox', { name: 'Added later' })).toBeTruthy();
});
