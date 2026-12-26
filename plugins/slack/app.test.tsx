// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, mountPluginContentScripts, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import { rpcContract, type Page } from "./server";

Element.prototype.scrollIntoView ??= () => {};
const app = await loadPluginApp(() => import("./app"));
afterEach(cleanup);

it("masks only saved Slack password placeholders and removes the rule on unload", async () => {
  const { lifecycle } = await mountPluginContentScripts(app, { pluginId: "slack" });
  const style = Array.from(document.head.querySelectorAll("style")).find((s) =>
    s.textContent.includes("plugin-detail-slack"),
  );
  try {
    // jsdom drops this Chromium property from the parsed declaration.
    expect(style?.textContent).toContain("-webkit-text-security: disc");
    const rule = style!.sheet!.cssRules[0] as CSSStyleRule;
    expect(rule.selectorText).toMatch(/::placeholder$/);
    const host = document.createElement("div");
    host.innerHTML = `
      <div data-testid="plugin-detail-slack">
        <input type="password" placeholder="[set]">
        <input type="password" placeholder="[not set]">
        <input type="text" placeholder="[set]">
      </div>
      <div data-testid="plugin-detail-other"><input type="password" placeholder="[set]"></div>
    `;
    const selector = rule.selectorText.replace(/::placeholder$/, "");
    const matches = host.querySelectorAll(selector);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toBe(host.querySelector("input"));
  } finally {
    await lifecycle.dispose();
  }
  expect(style!.isConnected).toBe(false);
});

it("uses the workspace mark, channel icons and the host trash icon for unlinking", async () => {
  const { branding } = JSON.parse(readFileSync("package.json", "utf8")).bb;
  const data: Page = {
    connected: true,
    workspace: "Example",
    team: "TEXAMPLE",
    problem: "",
    projects: [{ id: "tracker", prefix: "EXA", name: "Example", result: false }],
    channels: [
      { id: "CONE", name: "requests", is_private: true },
      { id: "CTWO", name: "feedback", is_private: false },
    ],
    links: ["CONE", "CTWO"].map((channel) => ({ channel, project: "tracker" })),
  };
  const save = vi.fn();
  const screen = renderSlot(
    app.settingsSections[0],
    {},
    { experimental_rpcContract: rpcContract, rpc: { status: () => data, "config.set": save } },
  );
  const button = await screen.findByRole("button", { name: "Unlink requests" });
  expect(button.querySelector('[data-icon="Trash2"]')).toBeTruthy();
  expect(screen.getByText("requests").parentElement?.querySelector('[data-icon="Lock"]')).toBeTruthy();
  expect(screen.getByText("feedback").parentElement?.querySelector('[data-icon="slack/channel"]')).toBeTruthy();
  expect(document.querySelector('[data-icon="slack/mark"]')).toBeTruthy();
  expect(app.icons.some(({ name }) => name === "slack/mark")).toBe(true);
  for (const path of [branding.icon, branding.experimental_icons.channel]) {
    expect(readFileSync(path, "utf8")).toContain("<svg");
  }
  fireEvent.click(button);
  await screen.findByRole("dialog", { name: "Unlink #requests?" });
  fireEvent.click(screen.getByText("Cancel"));
  expect(save).not.toHaveBeenCalled();
});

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
