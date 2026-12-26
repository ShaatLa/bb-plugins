// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import { rpcContract, type Page } from "./server";

Element.prototype.scrollIntoView ??= () => {};
const app = await loadPluginApp(() => import("./app"));
afterEach(cleanup);

it("uses the two-field dialog and host-owned credentials", async () => {
  const data: Page = {
    connected: true,
    workspace: "Example",
    team: "TEXAMPLE",
    problem: "",
    projects: [{ id: "tracker", prefix: "EXA", name: "Example", result: true }],
    channels: [{ id: "CONE", name: "requests", is_private: true }],
    links: [],
  };
  const save = vi.fn().mockResolvedValue({ projectId: "tracker", key: "CONE", value: true });
  const screen = renderSlot(
    app.settingsSections[0],
    {},
    {
      experimental_rpcContract: rpcContract,
      rpc: { status: () => data, "config.set": save },
    },
  );
  fireEvent.click(await screen.findByText("Link channel"));
  await waitFor(() => expect(document.querySelectorAll('[role="combobox"]')).toHaveLength(2));
  expect(document.querySelectorAll("input[type=password]")).toHaveLength(0);
  expect(document.body.textContent).toContain("expected result");
  const button = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent === "Link channel" && b.closest('[role="dialog"]'),
  );
  expect(button).toBeTruthy();
  fireEvent.click(button!);
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "tracker", key: "CONE", team: "TEXAMPLE", value: true }),
    ),
  );
});
