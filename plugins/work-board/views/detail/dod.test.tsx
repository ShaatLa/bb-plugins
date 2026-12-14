// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TasksRefreshProvider } from "../../shell/refresh";
import { makeTask } from "../../test-fixtures";
import { DefinitionOfDone } from "./dod";
import { useState } from "react";

afterEach(cleanup);
const task = makeTask();
const view = { frozen: true, items: [{ id: "item_example", text: "Review", checked: false }] };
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
  fireEvent.click(await slot.findByRole("button", { name: "Edit" }));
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
