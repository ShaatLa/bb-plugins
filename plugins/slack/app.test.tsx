// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, mountPluginContentScripts, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import { rpcContract, type Page } from "./server";

Element.prototype.scrollIntoView ??= () => {};
Element.prototype.hasPointerCapture ??= () => false;
Element.prototype.setPointerCapture ??= () => {};
Element.prototype.releasePointerCapture ??= () => {};
const app = await loadPluginApp(() => import("./app"));
const manager = {
  answerer: "manager" as const,
  sessionRole: "",
  sessionTier: "",
  session: "",
  problem: "",
  roles: [],
  tiers: [],
  rolesProblem: "",
};
afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function choose(screen: ReturnType<typeof renderSlot>, label: string, value: string) {
  fireEvent.pointerDown(screen.getByRole("combobox", { name: label }), { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(await screen.findByRole("option", { name: value }));
}

it("shows each saved selection while status is slow and waits for roles before reporting none", async () => {
  const initial: Page = {
    connected: true, workspace: "Example", team: "TEXAMPLE", problem: "",
    projects: [{ id: "tracker", prefix: "EXA", name: "Example", result: false, ...manager }],
    channels: [{ id: "CONE", name: "requests", is_private: false }],
    links: [{ channel: "CONE", project: "tracker" }],
  };
  const slow = deferred<Page>();
  const status = vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(slow.promise);
  const save = vi.fn().mockImplementation((input) => Promise.resolve(input));
  const screen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: { status, "config.set": save } });
  await screen.findByText("Who answers");
  await choose(screen, "Who answers for Example", "Separate session");
  await waitFor(() => expect(save).toHaveBeenCalledWith({ projectId: "tracker", key: "answerer", value: "session" }));
  expect(screen.getByRole("combobox", { name: "Who answers for Example" }).textContent).toContain("Separate session");
  expect(screen.getByText("Loading roles and models…")).toBeTruthy();
  expect(screen.queryByText(/allows no role/)).toBeNull();
  const loaded = { ...initial, projects: [{ ...initial.projects[0], answerer: "session" as const, roles: ["responder"], tiers: ["light"] }] };
  status.mockResolvedValue(loaded);
  slow.resolve(loaded);
  await waitFor(() => expect(screen.queryByText("Loading roles and models…")).toBeNull());
  const pending = deferred<Page>();
  status.mockReturnValue(pending.promise);
  await choose(screen, "Role for Example", "responder");
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Role for Example" }).textContent).toContain("responder"));
  await choose(screen, "Model for Example", "light");
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Model for Example" }).textContent).toContain("light"));
  expect(save).toHaveBeenCalledTimes(3);
});

it("restores the old selection and shows an error when saving fails", async () => {
  const data: Page = {
    connected: true, workspace: "Example", team: "TEXAMPLE", problem: "",
    projects: [{ id: "tracker", prefix: "EXA", name: "Example", result: false, ...manager }],
    channels: [{ id: "CONE", name: "requests", is_private: false }], links: [{ channel: "CONE", project: "tracker" }],
  };
  const save = deferred<unknown>();
  const screen = renderSlot(app.settingsSections[0], {}, { experimental_rpcContract: rpcContract, rpc: { status: () => data, "config.set": () => save.promise } });
  await screen.findByText("Who answers");
  await choose(screen, "Who answers for Example", "Separate session");
  expect(screen.getByRole("combobox", { name: "Who answers for Example" }).textContent).toContain("Separate session");
  save.reject(new Error("failed"));
  await screen.findByText("Could not save who answers. Check Work Board and try again.");
  expect(screen.getByRole("combobox", { name: "Who answers for Example" }).textContent).toContain("Project manager");
});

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
    projects: [{ id: "tracker", prefix: "EXA", name: "Example", result: false, ...manager }],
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
    projects: [{ id: "tracker", prefix: "EXA", name: "Example", result: true, ...manager }],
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

it.each([
  ["manager", {}, []],
  ["session", { answerer: "session" as const, roles: ["slack-responder"], session: "thr_session" }, ["Open chat"]],
  ["no session", { answerer: "session" as const, roles: ["slack-responder"] }, ["The next message starts one."]],
  [
    "error",
    { answerer: "session" as const, roles: ["slack-responder"], problem: "no model is available." },
    ["Could not start: no model is available."],
  ],
  ["no role", { answerer: "session" as const }, ["Example allows no role for Slack yet."]],
])("shows who answers: %s", async (_, state, texts) => {
  const data: Page = {
    connected: true,
    workspace: "Example",
    team: "TEXAMPLE",
    problem: "",
    projects: [{ id: "tracker", prefix: "EXA", name: "Example", result: false, ...manager, ...state }],
    channels: [{ id: "CONE", name: "requests", is_private: false }],
    links: [{ channel: "CONE", project: "tracker" }],
  };
  const screen = renderSlot(
    app.settingsSections[0],
    {},
    { experimental_rpcContract: rpcContract, rpc: { status: () => data, "config.set": vi.fn() } },
  );
  await screen.findByText("Who answers");
  const session = data.projects[0].answerer === "session";
  expect(screen.queryAllByRole("combobox", { name: /^(Role|Model) for Example$/ })).toHaveLength(session ? 2 : 0);
  for (const text of texts) expect(document.body.textContent).toContain(text);
});
