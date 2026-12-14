// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useDodRefusal } from "./dod-refusal";

afterEach(cleanup);
for (const mode of ["readonly", "session"] as const) it(`does not send an override in ${mode} mode`, async () => {
  const writes = vi.fn();
  function View() {
    const refusal = useDodRefusal(() => {}, () => {}, mode);
    return <><button onClick={() => refusal.refuse("task_example", "done", { code: "dod_incomplete", message: "Incomplete", expectedDodContext: "context", unchecked: [{ id: "item", text: "Review" }] })}>Open</button>{refusal.view}</>;
  }
  const slot = renderSlot({ component: View }, {}, { rpc: { updateTask: writes } });
  fireEvent.click(slot.getByRole("button", { name: "Open" }));
  expect(await slot.findByRole("dialog", { name: "Incomplete Definition of done" })).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Confirm override" })).toBeNull();
  expect(writes).not.toHaveBeenCalled();
});
