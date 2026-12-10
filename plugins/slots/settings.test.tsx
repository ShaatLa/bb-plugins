// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { DEFAULT_SETTINGS, SETTING_KEYS, type SettingKey, type StatusView } from "./contract";
import { EVENTS } from "./settings";

Element.prototype.scrollIntoView ??= () => {};
Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
  close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
});
const app = await loadPluginApp(() => import("./app"));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const at = Date.parse("2026-11-07T12:00:00Z");
const status: StatusView = { at, localHostId: "laptop", hostSettings: { laptop: DEFAULT_SETTINGS }, titles: {}, pools: [], ports: [], audit: [],
  gates: { laptop: { latest: { at, memFreePct: 40, load1: 2, passed: true }, streak: 1, awayStreak: 1, lastCountedAt: at } } };
const defaults: Record<SettingKey, number | string> = {
  heavyCapacity: 4, heavyCapacityWithModel: 4, remoteHostsWithModel: "", deviceHosts: "", modelHoldMinutes: 60, localModelCapacity: 1, serviceCapacity: 8, memFreeMinPct: 20, loadMax: 18,
  gateSamples: 2, gateIntervalSeconds: 15, leaseTtlMinutes: 30, maxEstimateMinutes: 720, heartbeatIntervalMinutes: 10, observerThreadId: "", observerEvents: "warn,expire",
  observerQueueWaitMinutes: 20, observerGateHoldMinutes: 15, portFrom: 41000, portTo: 41099, grantMode: "auto", watchPolicy: "warn", watchCores: 3, watchWindowSeconds: 120,
  idleLeaseMinutes: 30, remoteHosts: "", machineTools: "", heavyCapacityAway: 4, loadMaxAway: 18, remoteHostsAway: "", remoteLoadMax: 18, remoteLoadMaxAway: 18, awayMinutes: 10,
  dockerClockSkewLimitMs: 20, dockerClockResync: "on", inputTransport: "off", inputRoots: "",
};
const hosts = [{ id: "laptop", name: "This Mac", connected: true }, { id: "host_a", name: "Build Mac", connected: true }, { id: "host_b", name: "Spare Mac", connected: false }];
const form = (values: Partial<Record<SettingKey, number | string>> = {}) => ({ cores: 18, heavyDefault: 4, values: { ...defaults, ...values }, defaults, maxima: { localModelCapacity: 16, serviceCapacity: 64 }, setKeys: [] as SettingKey[], hosts });

/** Renders the real page against a settingsWrite that applies the change to the form, or refuses the keys in `refuse`. */
function page(initial: Partial<Record<SettingKey, number | string>> = {}, refuse: Partial<Record<SettingKey, string>> = {}, sdk: Record<string, unknown> = {}) {
  let values = { ...initial };
  const write = vi.fn((input: unknown) => {
    const change = input as { values?: Partial<Record<SettingKey, number | string>>; unset?: SettingKey[] };
    for (const key of [...Object.keys(change.values ?? {}), ...(change.unset ?? [])] as SettingKey[]) if (refuse[key]) return { ok: false, error: { code: "invalid-input", message: refuse[key] } };
    values = { ...values, ...change.values };
    for (const key of change.unset ?? []) delete values[key];
    return { ok: true, data: form(values) };
  });
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(values) }), settingsWrite: write, status: () => ({ ok: true, data: status }) }, sdk: sdk as never });
  return { slot, write };
}
const machines = { remoteHosts: "host_a=2,host_b=3" };
const blur = async (element: HTMLElement) => { await act(async () => { fireEvent.blur(element); }); };
const enter = async (element: HTMLElement) => { await act(async () => { fireEvent.keyDown(element, { key: "Enter" }); }); };
const typed = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const describedBy = (element: HTMLElement) => document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent ?? null;

test("sections come in the planned order and the machine block labels every field", async () => {
  const { slot } = page({ remoteHosts: "host_a=2", machineTools: "host_a=go,docker", deviceHosts: "GPU-1=host_a" });
  await slot.findByRole("heading", { name: "This Mac" });
  await slot.findByText(/now 40% free/);
  const titles = ["This Mac", "Other machines", "Machine check", "Observer and notifications", "Leases", "Advanced"];
  expect(slot.getAllByRole("heading").map(heading => heading.textContent?.trim()).filter(text => titles.includes(text ?? ""))).toEqual(titles);
  const card = slot.container.querySelector<HTMLElement>('[data-machine="host_a"]')!;
  expect(within(card).getByText("Build Mac")).toBeTruthy();
  for (const label of ["Heavy jobs capacity", "Heavy jobs with a local model", "Model device", "Installed tools"]) {
    const element = within(card).getByText(label) as HTMLLabelElement;
    expect(element.tagName).toBe("LABEL");
    expect(card.querySelector(`#${CSS.escape(element.htmlFor)}`)).toBeTruthy();
  }
  expect((within(card).getByRole("textbox", { name: "Build Mac model device" }) as HTMLInputElement).value).toBe("GPU-1");
  expect((within(card).getByRole("textbox", { name: "Build Mac installed tools" }) as HTMLInputElement).value).toBe("go,docker");
  expect(slot.queryByText("No other machines")).toBeNull();
  // Reset and Add machine live with the section title, not inside a machine block.
  expect(card.contains(slot.getByRole("button", { name: "Reset Other machines to default" }))).toBe(false);
  expect(card.contains(slot.getByRole("combobox", { name: "Add machine" }))).toBe(false);
  expect(within(card).getByRole("button", { name: "Remove Build Mac" })).toBeTruthy();
});

test("a machine in the wrong place cannot fall out of the card: layout follows the container, not the window", async () => {
  const { slot } = page(machines);
  await slot.findByText("Spare Mac");
  const card = slot.container.querySelector<HTMLElement>('[data-machine="host_b"]')!;
  expect(card.className).toContain("@container");
  expect(card.querySelector(".grid")!.className).toMatch(/grid-cols-1.*@md:grid-cols-2/);
  expect(within(card).getByText("offline")).toBeTruthy();
  // No window-width variants anywhere on the page: a narrow panel in a wide window must stack like a narrow window.
  expect(slot.container.innerHTML).not.toMatch(/[\s"](sm|md|lg|xl|2xl):/);
  const row = slot.getByText("Heavy jobs capacity", { selector: "p" }).closest(".\\@container")!;
  expect(row.firstElementChild!.className).toMatch(/flex-col.*@sm:flex-row/);
});

test("No other machines shows only for an empty list, and Reset follows the saved value", async () => {
  const empty = page();
  expect(await empty.slot.findByText("No other machines")).toBeTruthy();
  expect(empty.slot.queryByRole("button", { name: "Reset Other machines to default" })).toBeNull();
  cleanup();
  const filled = page(machines);
  await filled.slot.findByText("Build Mac");
  expect(filled.slot.queryByText("No other machines")).toBeNull();
  await act(async () => { fireEvent.click(filled.slot.getByRole("button", { name: "Reset Other machines to default" })); });
  expect(filled.write).toHaveBeenLastCalledWith({ unset: ["remoteHosts"] });
});

test("machine fields write the same setting strings as before", async () => {
  const { slot, write } = page({ remoteHosts: "host_a=2,host_b=3", remoteHostsWithModel: "host_b=1", deviceHosts: "GPU-2=host_b", machineTools: "host_b=go" });
  const card = (await slot.findByText("Build Mac")).closest<HTMLElement>("[data-machine]")!;
  const capacity = within(card).getByRole("textbox", { name: "Build Mac heavy jobs capacity" });
  typed(capacity, "5"); await enter(capacity);
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=5,host_b=3" } });
  const withModel = within(card).getByRole("textbox", { name: "Build Mac with model" });
  typed(withModel, "1"); await blur(withModel);
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHostsWithModel: "host_b=1,host_a=1" } });
  const device = within(card).getByRole("textbox", { name: "Build Mac model device" });
  typed(device, "  GPU-1 "); await blur(device);
  expect(write).toHaveBeenLastCalledWith({ values: { deviceHosts: "GPU-2=host_b,GPU-1=host_a" } });
  const tools = within(card).getByRole("textbox", { name: "Build Mac installed tools" });
  typed(tools, "go,docker"); await enter(tools);
  expect(write).toHaveBeenLastCalledWith({ values: { machineTools: "host_b=go;host_a=go,docker" } });
  await act(async () => { fireEvent.click(within(card).getByRole("button", { name: "Remove Build Mac" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_b=3" } });
  write.mockClear();
  typed(tools, "go,docker"); await blur(tools); // unchanged text is not written
  expect(write).not.toHaveBeenCalled();
});

test("heavy jobs with a local model inherits the machine capacity until set, and Use heavy capacity returns to inheriting", async () => {
  const { slot, write } = page({ remoteHosts: "host_a=2", remoteHostsWithModel: "host_a=1" });
  const card = (await slot.findByText("Build Mac")).closest<HTMLElement>("[data-machine]")!;
  const field = within(card).getByRole("textbox", { name: "Build Mac with model" }) as HTMLInputElement;
  expect(field.value).toBe("1");
  expect(card.textContent).not.toContain("Inherits");
  await act(async () => { fireEvent.click(within(card).getByRole("button", { name: /Use heavy capacity/ })); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHostsWithModel: "" } });
  expect(field.value).toBe("2");
  expect(card.textContent).toContain("Inherits 2 from heavy jobs capacity");
  expect(within(card).queryByRole("button", { name: /Use heavy capacity/ })).toBeNull();
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Reset Other machines to default" })); });
  expect(write).toHaveBeenLastCalledWith({ unset: ["remoteHosts"] });
});

test("a bad number stays a draft with its error; nothing is written or reset", async () => {
  const { slot, write } = page(machines);
  for (const [name, bad, message] of [["Heavy jobs capacity", "99", "Enter a whole number from 0 to 18."], ["Heavy jobs capacity", "1.5", "Enter a whole number from 0 to 18."], ["Model hold (minutes)", "", "Enter a whole number from 1 to 10080."], ["Load limit", "abc", "Enter a number from 0.1 to 18."], ["Load limit", "1e9", "Enter a number from 0.1 to 18."], ["Build Mac heavy jobs capacity", "-1", "Enter a whole number from 0 to 9999."]]) {
    const input = (await slot.findAllByRole("textbox", { name })).at(0) as HTMLInputElement;
    typed(input, bad); await blur(input);
    expect(input.value).toBe(bad); // the raw draft stays on screen, whatever was typed
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(input)).toBe(message);
    typed(input, "3"); // editing clears the error
    expect(input.getAttribute("aria-invalid")).toBeNull();
    fireEvent.change(input, { target: { value: input.defaultValue || "4" } });
  }
  expect(write).not.toHaveBeenCalled();
});

test("text is saved on blur or Enter; a bad draft is refused at its field and kept", async () => {
  const { slot, write } = page({ ...machines, deviceHosts: "GPU-2=host_b" });
  const card = (await slot.findByText("Build Mac")).closest<HTMLElement>("[data-machine]")!;
  const device = within(card).getByRole("textbox", { name: "Build Mac model device" }) as HTMLInputElement;
  typed(device, "a,b"); await blur(device);
  expect(describedBy(device)).toBe("Use no commas or equals signs.");
  expect(device.value).toBe("a,b");
  typed(device, "GPU-2"); await blur(device);
  expect(describedBy(device)).toBe("Already used for Spare Mac.");
  const tools = within(card).getByRole("textbox", { name: "Build Mac installed tools" }) as HTMLInputElement;
  typed(tools, "go;docker"); await enter(tools);
  expect(describedBy(tools)).toBe("Use no semicolons or equals signs.");
  expect(write).not.toHaveBeenCalled();
});

test("a refused write shows at the field that wrote and keeps its draft; the top of the page stays clear", async () => {
  const { slot, write } = page(machines, { portFrom: "From port must stay below the To port", machineTools: "Unknown tool list", heavyCapacity: "Not allowed now", grantMode: "Grant mode refused", observerEvents: "Event refused" });
  const from = (await slot.findByRole("textbox", { name: "From port" })) as HTMLInputElement;
  typed(from, "42000"); await enter(from);
  expect(write).toHaveBeenCalledTimes(1);
  expect(from.value).toBe("42000");
  expect(from.getAttribute("aria-invalid")).toBe("true");
  expect(describedBy(from)).toBe("From port must stay below the To port");
  const to = slot.getByRole("textbox", { name: "To port" });
  expect(to.getAttribute("aria-invalid")).toBeNull();
  const card = slot.container.querySelector<HTMLElement>('[data-machine="host_a"]')!;
  const tools = within(card).getByRole("textbox", { name: "Build Mac installed tools" }) as HTMLInputElement;
  typed(tools, "go"); await blur(tools);
  expect(tools.value).toBe("go");
  expect(describedBy(tools)).toBe("Unknown tool list");
  const heavy = slot.getByRole("textbox", { name: "Heavy jobs capacity" });
  typed(heavy, "2"); await blur(heavy);
  expect(describedBy(heavy)).toBe("Not allowed now");
  await act(async () => { fireEvent.click(slot.getByRole("switch", { name: "Lease revoked" })); });
  expect(slot.getByText("Event refused")).toBeTruthy();
  // The error goes when the user edits the field again.
  typed(from, "42001");
  expect(from.getAttribute("aria-invalid")).toBeNull();
  expect(slot.queryByText("From port must stay below the To port")).toBeNull();
  // Only the fields that wrote show an error; no page-level alert carries a field's refusal.
  expect(slot.getAllByRole("alert").map(alert => alert.textContent).sort()).toEqual(["Event refused", "Not allowed now", "Unknown tool list"]);
});

test("a lost connection while saving shows a page-level error and keeps the draft", async () => {
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form() }), settingsWrite: () => { throw new Error("Connection lost"); }, status: () => ({ ok: true, data: status }) } });
  const from = (await slot.findByRole("textbox", { name: "From port" })) as HTMLInputElement;
  typed(from, "41500"); await enter(from);
  expect(from.value).toBe("41500");
  expect(slot.getAllByRole("alert").map(alert => alert.textContent)).toContain("Connection lost");
});

// Which controls each setting has on the page. A new control for any setting makes this test fail until it is listed here on purpose.
const machineCount = 2, eventCount = EVENTS.length;
const controlsPerKey: Record<string, number> = {
  heavyCapacity: 1, heavyCapacityWithModel: 1, modelHoldMinutes: 1, localModelCapacity: 1, serviceCapacity: 1,
  remoteHosts: machineCount, remoteHostsWithModel: machineCount, deviceHosts: machineCount, machineTools: machineCount,
  memFreeMinPct: 1, loadMax: 1, gateSamples: 1, gateIntervalSeconds: 1,
  observerThreadId: 1, observerEvents: eventCount, observerQueueWaitMinutes: 1, observerGateHoldMinutes: 1,
  leaseTtlMinutes: 1, heartbeatIntervalMinutes: 1, maxEstimateMinutes: 1, grantMode: 1,
  watchPolicy: 1, watchCores: 1, watchWindowSeconds: 1, idleLeaseMinutes: 1,
  dockerClockSkewLimitMs: 1, dockerClockResync: 1, inputTransport: 1, portFrom: 1, portTo: 1,
};
// Settings that have no control on this page; they stay reachable through `bb slots config`.
const offPage = ["heavyCapacityAway", "loadMaxAway", "remoteHostsAway", "remoteLoadMax", "remoteLoadMaxAway", "awayMinutes", "inputRoots"];

test("every setting has exactly its listed number of controls, and the settings left off the page are listed", async () => {
  const { slot } = page(machines);
  await slot.findByText("Build Mac");
  expect(Object.keys(controlsPerKey).length).toBe(30);
  expect([...Object.keys(controlsPerKey), ...offPage].sort()).toEqual([...SETTING_KEYS].sort());
  const bound = new Map<string, number>();
  for (const element of Array.from(slot.container.querySelectorAll("[data-setting]"))) bound.set(element.getAttribute("data-setting")!, (bound.get(element.getAttribute("data-setting")!) ?? 0) + 1);
  expect(Object.fromEntries([...bound].sort())).toEqual(Object.fromEntries(Object.entries(controlsPerKey).sort()));
  for (const key of offPage) expect(bound.has(key)).toBe(false);
});

test("the observer shows its title and project, and a session of another project can be picked", async () => {
  const other = { id: "manager_other", projectId: "proj_b", title: "Beta manager", status: "idle", deletedAt: null, archivedAt: null, visibility: "visible" };
  const sdk = {
    projects: { list: async () => [{ id: "proj_a", name: "Alpha Project", updatedAt: 2 }, { id: "proj_b", name: "Beta Project", updatedAt: 1 }], get: async ({ projectId }: { projectId: string }) => ({ name: projectId === "proj_b" ? "Beta Project" : "Alpha Project" }) },
    threads: { list: async ({ projectId }: { projectId?: string }) => projectId === "proj_b" ? [other] : [], get: async () => ({ title: "Beta manager", projectId: "proj_b" }) },
  };
  const { slot, write } = page({}, {}, sdk);
  await slot.findByText("No observer · 2 of 11 events on");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Choose thread…" })); });
  await act(async () => { fireEvent.click(await slot.findByRole("button", { name: /Beta manager/ })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerThreadId: "manager_other" } });
  expect(await slot.findByText("Beta manager · Beta Project · 2 of 11 events on")).toBeTruthy();
});

test("a refused observer shows beside its row in the dialog, not on the page", async () => {
  const thread = { id: "far_thread", projectId: "proj_a", title: "Far session", status: "idle", deletedAt: null, archivedAt: null, visibility: "visible" };
  const sdk = { projects: { list: async () => [{ id: "proj_a", name: "Alpha Project", updatedAt: 1 }] }, threads: { list: async () => [thread], get: async () => ({ title: "x", projectId: "proj_a" }) } };
  const { slot } = page({}, { observerThreadId: "Slots leases only on the BB server host (local) and machines listed in the remoteHosts setting; thread far_thread is on host_example" }, sdk);
  await slot.findByText("No observer · 2 of 11 events on");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Choose thread…" })); });
  await act(async () => { fireEvent.click(await slot.findByRole("button", { name: /Far session/ })); });
  const dialog = slot.getByRole("dialog", { hidden: true });
  expect(within(dialog).getByRole("alert").textContent).toContain("thread far_thread is on host_example");
  expect(slot.getAllByRole("alert", { hidden: true }).length).toBe(1);
});

test("every decimal form the old field accepted still saves: .5, 5., 1e1 and padded text", async () => {
  const { slot, write } = page();
  const limit = (await slot.findByLabelText("Load limit")) as HTMLInputElement;
  for (const [text, saved] of [[".5", 0.5], ["5.", 5], ["1e1", 10], ["  7.5 ", 7.5]] as const) {
    typed(limit, text); await blur(limit);
    expect(limit.getAttribute("aria-invalid")).toBeNull();
    expect(write).toHaveBeenLastCalledWith({ values: { loadMax: saved } });
    write.mockClear();
  }
});

test("Use heavy capacity drops the field's draft and error, so a later blur cannot save it again", async () => {
  for (const draft of ["99", "3"]) {
    const { slot, write } = page({ remoteHosts: "host_a=2", remoteHostsWithModel: "host_a=1" });
    const card = (await slot.findByText("Build Mac")).closest<HTMLElement>("[data-machine]")!;
    const field = within(card).getByLabelText("Build Mac with model") as HTMLInputElement;
    typed(field, draft === "99" ? "99999" : draft);
    if (draft === "99") await blur(field); // a bad draft shows its error
    if (draft === "99") expect(field.getAttribute("aria-invalid")).toBe("true");
    write.mockClear();
    await act(async () => { fireEvent.click(within(card).getByRole("button", { name: /Use heavy capacity/ })); });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith({ values: { remoteHostsWithModel: "" } });
    const after = within(card).getByLabelText("Build Mac with model") as HTMLInputElement;
    expect(after.value).toBe("2");
    expect(after.getAttribute("aria-invalid")).toBeNull();
    expect(card.querySelector('[role="alert"]')).toBeNull();
    await blur(after);
    await enter(after);
    expect(write).toHaveBeenCalledTimes(1); // the old draft is not saved, the override is not restored
    cleanup();
  }
});

test("in a horizontal row the controls are bounded so a long selected title cannot squeeze the label to nothing", async () => {
  const sdk = { projects: { get: async () => ({ name: "Beta Project" }), list: async () => [] }, threads: { list: async () => [], get: async () => ({ title: "Reviewer".repeat(40), projectId: "proj_b" }) } };
  const { slot } = page({ observerThreadId: "thr_long00000001" }, {}, sdk);
  const title = await slot.findByRole("button", { name: /ReviewerReviewer/ });
  const controls = title.parentElement!;
  expect(controls.className).toMatch(/@sm:max-w-\[\d+%\]/);
  expect(controls.className).not.toMatch(/shrink-0/);
  expect(controls.className).toContain("flex-wrap");
  expect(title.className).toMatch(/max-w-full/);
  expect(title.className).toMatch(/overflow-wrap:anywhere/);
});

test("the observer title and project show only for the observer they were looked up for", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sdk = {
    projects: { list: async () => [{ id: "proj_a", name: "Alpha Project", updatedAt: 1 }], get: async () => ({ name: "Alpha Project" }) },
    threads: {
      list: async () => [{ id: "thr_second0000001", projectId: "proj_a", title: "Second session", status: "idle", deletedAt: null, archivedAt: null, visibility: "visible" }],
      get: async ({ threadId }: { threadId: string }) => { if (threadId === "thr_second0000001") await held; return { title: threadId === "thr_second0000001" ? "Second session" : "First session", projectId: "proj_a" }; },
    },
  };
  const { slot } = page({ observerThreadId: "thr_first00000001" }, {}, sdk);
  await slot.findByText("First session · Alpha Project · 2 of 11 events on");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Choose thread…" })); });
  await act(async () => { fireEvent.click(await slot.findByRole("button", { name: /Second session/ })); });
  expect(slot.queryByText(/First session/)).toBeNull();
  await act(async () => { release(); });
  expect(await slot.findByText("Second session · Alpha Project · 2 of 11 events on")).toBeTruthy();
});

test("number fields read decimal syntax only: radix literals, Infinity and separators are refused, signs and padded decimals still pass", async () => {
  const { slot, write } = page();
  const heavy = (await slot.findByLabelText("Heavy jobs capacity")) as HTMLInputElement;
  for (const bad of ["0x10", "0b11", "0o7", "Infinity", "-Infinity", "1,5", "1_0", "1 5", "--1", "1e", "e1", "."]) {
    typed(heavy, bad); await blur(heavy);
    expect(heavy.getAttribute("aria-invalid")).toBe("true");
    expect(heavy.value).toBe(bad);
  }
  expect(write).not.toHaveBeenCalled();
  const limit = (await slot.findByLabelText("Load limit")) as HTMLInputElement;
  typed(limit, "0x10"); await blur(limit);
  expect(describedBy(limit)).toBe("Enter a number from 0.1 to 18.");
  expect(write).not.toHaveBeenCalled();
  for (const [text, saved] of [["+3", 3], [" 2 ", 2], ["1e1", 10]] as const) {
    typed(heavy, text === "1e1" ? "1e1" : text); await blur(heavy);
    expect(write).toHaveBeenLastCalledWith({ values: { heavyCapacity: saved } });
  }
});

test("device names that are object property names are plain data: no false duplicate, written as typed", async () => {
  const { slot, write } = page({ remoteHosts: "host_a=2,host_b=3", deviceHosts: "GPU-2=host_b" });
  const card = (await slot.findByText("Build Mac")).closest<HTMLElement>("[data-machine]")!;
  const device = within(card).getByRole("textbox", { name: "Build Mac model device" }) as HTMLInputElement;
  for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    typed(device, name); await blur(device);
    expect(device.getAttribute("aria-invalid")).toBeNull();
    expect(write).toHaveBeenLastCalledWith({ values: { deviceHosts: `GPU-2=host_b,${name}=host_a` } });
  }
  // A real duplicate is still caught.
  typed(device, "GPU-2"); await blur(device);
  expect(describedBy(device)).toBe("Already used for Spare Mac.");
});
