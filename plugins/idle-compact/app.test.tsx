// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import plugin from "./server";

Element.prototype.scrollIntoView ??= () => {};
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const app = await loadPluginApp(() => import("./app"));
const disposals: (() => Promise<void>)[] = [];
afterEach(async () => { cleanup(); for (const dispose of disposals.splice(0)) await dispose(); });

/** The real section over the real server, with `stored` limit keys already saved. `failAt` refuses that config.set call. */
async function page(stored: Record<string, string | number> = {}, failAt = 0) {
  const host = createFakePluginHost({ pluginId: "idle-compact", sdk: { plugins: { reload: async () => ({}) }, projects: {
    get: async ({ projectId }: { projectId: string }) => ({ id: projectId }),
    list: async () => [{ id: "proj_a", name: "Alpha" }, { id: "proj_b", name: "Beta" }],
  } } as never });
  for (const [key, value] of Object.entries({ "migrated:limits": true, ...stored })) await host.bb.storage.kv.set(key, value as never);
  await plugin(host.bb);
  disposals.push(() => host.harness.lifecycle.dispose());
  const call = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input) as Promise<any>;
  let writes = 0;
  const slot = renderSlot(app.settingsSections[0]!, {}, { rpc: {
    "config.get": (input: unknown) => call("config.get", input),
    "config.set": (input: unknown) => { if (++writes === failAt) throw new Error("Disk full"); return call("config.set", input); },
    "projects.list": (input: unknown) => call("projects.list", input),
  } });
  await slot.findAllByRole("group");
  const row = (title: string) => slot.queryByRole("group", { name: title });
  const number = (label: string) => slot.queryByLabelText(`Number for ${label}`) as HTMLInputElement | null;
  /** The limit that applies to a project: its own values, else the common ones. */
  const applies = async (projectId: string) => {
    const [common, own] = await Promise.all([call("config.get", {}), call("config.get", { projectId })]);
    const metric = own.metric ?? common.metric;
    if (metric === "off") return "off";
    const key = metric === "tokens" ? "thresholdTokens" : "thresholdPercent";
    return `${metric} ${own[key] ?? common[key]}`;
  };
  return { slot, call, row, number, applies, writes: () => writes };
}
const own = (projectId: string, values: Record<string, string | number>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [`project:${projectId}:${key}`, value]));
const pick = async (combobox: HTMLElement, name: string) => {
  fireEvent.keyDown(combobox, { key: "Enter" });
  await act(async () => { fireEvent.keyDown(await within(document.body).findByRole("option", { name }), { key: "Enter" }); });
};
const type = async (input: HTMLInputElement, value: string) => {
  fireEvent.change(input, { target: { value } });
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
};

it("shows one limit for all projects when none has its own", async () => {
  // A number kept for the unit not in use does not list the project.
  const { slot, row, number } = await page(own("proj_b", { thresholdTokens: 300_000 }));
  expect(row("All projects")!.textContent).not.toMatch(/Used by|Not used/);
  expect(number("the common limit")!.value).toBe("80");
  expect(slot.getByRole("combobox", { name: "Unit for the common limit" }).textContent).toBe("% of window");
  expect(row("Alpha")).toBeNull();
  expect(row("Beta")).toBeNull();
  expect(slot.getByRole("combobox", { name: "Add project" })).toBeTruthy();
});

it("lists a project with its own limit and says how many use the common one", async () => {
  const { slot, row, number } = await page(own("proj_a", { metric: "tokens", thresholdTokens: 200_000 }));
  expect(row("Common limit")!.textContent).toContain("Used by 1 of 2 projects");
  expect(row("Common limit")!.textContent).not.toContain("more use part");
  expect(row("Alpha")!.textContent).toContain("Instead of the common 80% of the window");
  expect(number("Alpha")!.value).toBe("200000");
  expect(row("Beta")).toBeNull();
  expect(slot.getByRole("button", { name: "Use the common limit for Alpha" })).toBeTruthy();
});

it("dims the common limit when every project has its own, and keeps it editable", async () => {
  const { slot, row, number, call } = await page({ ...own("proj_a", { metric: "tokens", thresholdTokens: 200_000 }), ...own("proj_b", { metric: "off" }) });
  expect(row("Common limit")!.textContent).toContain("Not used: every project has its own limit");
  expect(row("Common limit")!.className).toContain("opacity-50");
  expect(number("Beta")).toBeNull();
  expect(row("Beta")!.textContent).toContain("Instead of the common 80% of the window");
  expect(slot.queryByRole("combobox", { name: "Add project" })).toBeNull();
  await type(number("the common limit")!, "70");
  await waitFor(async () => expect((await call("config.get", {})).thresholdPercent).toBe(70));
});

it.each([
  ["its own number", own("proj_a", { thresholdPercent: 90 }), "Own number, common unit", "90", "Used by 1 of 2 projects · 1 more use part of it"],
  ["its own unit", own("proj_a", { metric: "tokens" }), "Own unit, number from the common settings", "250000", "Used by 1 of 2 projects"],
])("says which half is the project's when it has only %s", async (_name, stored, hint, value, commonHint) => {
  const { row, number } = await page(stored);
  expect(row("Alpha")!.textContent).toContain(hint);
  expect(number("Alpha")!.value).toBe(value);
  expect(row("Common limit")!.textContent).toContain(commonHint);
});

it("keeps each unit's number when the unit changes, and saves only a valid one", async () => {
  const { slot, number, call, writes } = await page();
  const unit = () => slot.getByRole("combobox", { name: "Unit for the common limit" });
  await pick(unit(), "tokens");
  await waitFor(() => expect(number("the common limit")!.value).toBe("250000"));
  await type(number("the common limit")!, "300000");
  await pick(unit(), "off");
  await waitFor(() => expect(number("the common limit")).toBeNull());
  await pick(unit(), "% of window");
  await waitFor(() => expect(number("the common limit")!.value).toBe("80"));
  const before = writes();
  await type(number("the common limit")!, "101");
  expect(slot.getByRole("alert").textContent).toBe("Enter a whole number from 1 to 100");
  expect(writes()).toBe(before);
  expect(await call("config.get", {})).toEqual({ metric: "percent", thresholdTokens: 300_000, thresholdPercent: 80 });
});

it("saves the inherited number as the project's own when it is typed again", async () => {
  const { row, number, call, writes } = await page(own("proj_a", { metric: "tokens" }));
  // Leaving the untouched field saves nothing.
  await act(async () => { fireEvent.blur(number("Alpha")!); });
  expect(writes()).toBe(0);
  fireEvent.change(number("Alpha")!, { target: { value: "" } });
  await type(number("Alpha")!, "250000");
  await waitFor(() => expect(row("Alpha")!.textContent).toContain("Instead of the common"));
  expect((await call("config.get", { projectId: "proj_a" })).thresholdTokens).toBe(250_000);
  await type(number("the common limit")!, "70");
  expect(number("Alpha")!.value).toBe("250000");
});

it.each([
  ["tokens", ["thresholdTokens", "metric"], "tokens 250000"],
  ["off", ["metric"], "off"],
])("adds a project with the common %s limit", async (metric, keys, applied) => {
  const { slot, row, call, applies, writes } = await page({ "global:metric": metric });
  await pick(slot.getByRole("combobox", { name: "Add project" }), "Alpha");
  await waitFor(() => expect(row("Alpha")).toBeTruthy());
  expect(writes()).toBe(keys.length);
  const values = await call("config.get", { projectId: "proj_a" });
  expect(Object.keys(values).filter(key => values[key] !== null).sort()).toEqual([...keys].sort());
  expect(await applies("proj_a")).toBe(applied);
});

it("returns a project to the common limit with the trash button", async () => {
  const { slot, row, call } = await page(own("proj_a", { metric: "percent", thresholdPercent: 90, thresholdTokens: 300_000 }));
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Use the common limit for Alpha" })); });
  await waitFor(() => expect(row("Alpha")).toBeNull());
  expect(await call("config.get", { projectId: "proj_a" })).toEqual({ metric: null, thresholdTokens: null, thresholdPercent: null });
});

it.each([
  [2, "tokens", "percent 90"],
  [3, "tokens", "tokens 250000"],
  [2, "percent", "percent 90"],
  [3, "percent", "percent 90"],
])("leaves the previous or the common limit when trash write %i fails (common %s)", async (failAt, common, applied) => {
  const { slot, applies, writes } = await page({ "global:metric": common, ...own("proj_a", { metric: "percent", thresholdPercent: 90, thresholdTokens: 300_000 }) }, failAt);
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Use the common limit for Alpha" })); });
  await waitFor(() => expect(slot.getByRole("alert").textContent).toBe("Alpha: Disk full"));
  expect(writes()).toBe(failAt);
  expect(await applies("proj_a")).toBe(applied);
});

it("shows a failed write beside the row", async () => {
  const { slot, row } = await page(own("proj_a", { metric: "tokens" }), 1);
  await pick(slot.getByRole("combobox", { name: "Unit for Alpha" }), "off");
  await waitFor(() => expect(within(row("Alpha")!).getByRole("alert").textContent).toBe("Disk full"));
  expect(slot.getByRole("combobox", { name: "Unit for Alpha" }).textContent).toBe("tokens");
});
