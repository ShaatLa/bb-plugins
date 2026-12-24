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
  heavyCapacity: 4, heavyCapacityWithModel: 4, remoteHostsWithModel: "", deviceHosts: "", modelHoldMinutes: 60, localModelCapacity: 1, serviceCapacity: 8, memFreeMinPct: 20, diskFreeMinGb: 20, loadMax: 18,
  gateSamples: 2, gateIntervalSeconds: 15, leaseTtlMinutes: 30, maxEstimateMinutes: 720, heartbeatIntervalMinutes: 10, observerThreadId: "", observerProjectId: "", observerEventThreads: "", observerEvents: "warn,expire",
  portFrom: 41000, portTo: 41099, grantMode: "auto", watchPolicy: "warn", watchCores: 3, watchWindowSeconds: 120,
  idleLeaseMinutes: 30, remoteHosts: "", machineTools: "", heavyCapacityAway: 4, loadMaxAway: 18, remoteHostsAway: "", remoteLoadMax: 18, remoteLoadMaxAway: 18, awayMinutes: 10,
  dockerClockSkewLimitMs: 20, dockerClockResync: "on", inputTransport: "off", inputRoots: "",
};
const hosts = [{ id: "laptop", name: "This Mac", connected: true }, { id: "host_a", name: "Build Mac", connected: true }, { id: "host_b", name: "Spare Mac", connected: false }];
const form = (values: Partial<Record<SettingKey, number | string>> = {}) => ({ cores: 18, heavyDefault: 4, values: { ...defaults, ...values }, defaults, maxima: { localModelCapacity: 16, serviceCapacity: 64 }, setKeys: [] as SettingKey[], hosts });

/** Renders the real page against a settingsWrite that applies the change to the form, or refuses the keys in `refuse`. */
function page(initial: Partial<Record<SettingKey, number | string>> = {}, refuse: Partial<Record<SettingKey, string>> = {}, sdk: Record<string, unknown> = {}, hold?: () => Promise<void> | undefined) {
  let values = { ...initial };
  const write = vi.fn(async (input: unknown) => {
    await hold?.();
    const change = input as { values?: Partial<Record<SettingKey, number | string>>; unset?: SettingKey[] };
    for (const key of [...Object.keys(change.values ?? {}), ...(change.unset ?? [])] as SettingKey[]) if (refuse[key]) return { ok: false, error: { code: "invalid-input", message: refuse[key] } };
    values = { ...values, ...change.values };
    for (const key of change.unset ?? []) delete values[key];
    return { ok: true, data: form(values) };
  });
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(values) }), settingsWrite: write, observer: (input: unknown) => ({ ok: true, data: { projectId: (input as { projectId?: string }).projectId ?? values.observerProjectId, source: "manager", tracker: { id: "tracker_example", name: "Example tracker", url: "/example" }, threadId: "thr_manager000001", title: "Manager", events: [], eventThreads: {} } }), status: () => ({ ok: true, data: status }) }, sdk: sdk as never });
  return { slot, write };
}
const machines = { remoteHosts: "host_a=2,host_b=3" };
const blur = async (element: HTMLElement) => { await act(async () => { fireEvent.blur(element); }); };
const enter = async (element: HTMLElement) => { await act(async () => { fireEvent.keyDown(element, { key: "Enter" }); }); };
const typed = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const describedBy = (element: HTMLElement) => document.getElementById(element.getAttribute("aria-describedby") ?? "")?.textContent ?? null;

const pick = async (combobox: HTMLElement, name: string) => {
  fireEvent.keyDown(combobox, { key: "Enter" });
  await act(async () => { fireEvent.keyDown(await within(document.body).findByRole("option", { name }), { key: "Enter" }); });
};
/** Shows another machine through the page's selector (and waits until the status has loaded, so This Mac is known). */
const show = async (slot: ReturnType<typeof page>["slot"], name: string) => { await slot.findByText(/now 40% free/); await pick(slot.getByRole("combobox", { name: "Machine" }), name); };
const shownMachine = (slot: ReturnType<typeof page>["slot"]) => slot.container.querySelector<HTMLElement>("[data-machine]")!;
const field = (slot: ReturnType<typeof page>["slot"], label: string) => slot.getByLabelText(label) as HTMLInputElement;

const thisMacLabels = ["Heavy jobs capacity", "Heavy jobs with a local model", "Local model capacity", "Servers", "Load limit", "Checks in a row", "Seconds between checks"];
const remoteLabels = ["Heavy jobs capacity", "Heavy jobs with a local model", "Model device", "Installed tools", "Load limit"];

test("one selector: the page opens on This Mac with its own fields, the shared sections below, and no field of another machine", async () => {
  const { slot, write } = page({ ...machines, machineTools: "host_a=go,docker", deviceHosts: "GPU-1=host_a" });
  await slot.findByRole("heading", { name: "Machine" });
  await slot.findByText(/now 40% free/);
  const titles = ["Machine", "Shared limits", "Observer and notifications", "Leases", "Advanced"];
  expect(slot.getAllByRole("heading").map(heading => heading.textContent?.trim()).filter(text => titles.includes(text ?? ""))).toEqual(titles);
  expect(slot.queryByRole("heading", { name: "This Mac" })).toBeNull();
  expect(slot.queryByRole("heading", { name: "Other machines" })).toBeNull();
  expect(slot.getByRole("combobox", { name: "Machine" }).textContent).toContain("This Mac");
  expect(shownMachine(slot).dataset.machine).toBe("this");
  for (const label of thisMacLabels) expect(slot.getByLabelText(label)).toBeTruthy();
  // Fields of another machine are not in the page at all (hidden, not disabled).
  for (const label of ["Model device", "Installed tools"]) expect(slot.queryByLabelText(label)).toBeNull();
  expect(slot.queryByRole("button", { name: "Remove machine" })).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

test("choosing a machine shows its fields only, under the same labels, and writes nothing", async () => {
  const { slot, write } = page({ remoteHosts: "host_a=2,host_b=3", machineTools: "host_a=go,docker", deviceHosts: "GPU-1=host_a", remoteLoadMax: "host_a=12" });
  await show(slot, "Build Mac");
  expect(slot.getByRole("combobox", { name: "Machine" }).textContent).toContain("Build Mac");
  expect(shownMachine(slot).dataset.machine).toBe("host_a");
  for (const label of remoteLabels) expect(slot.getByLabelText(label)).toBeTruthy();
  // The groups of This Mac are gone from the DOM, not disabled.
  for (const label of ["Local model capacity", "Servers", "Checks in a row", "Seconds between checks"]) expect(slot.queryByLabelText(label)).toBeNull();
  expect(slot.getAllByLabelText("Load limit")).toHaveLength(1);
  expect(field(slot, "Heavy jobs capacity").value).toBe("2");
  expect(field(slot, "Model device").value).toBe("GPU-1");
  expect(field(slot, "Installed tools").value).toBe("go,docker");
  expect(field(slot, "Load limit").value).toBe("12");
  expect(slot.getByRole("button", { name: "Remove machine" })).toBeTruthy();
  expect(slot.queryByText("No other machines")).toBeNull();
  // The machine on show is page state: nothing was written, and a fresh page opens on This Mac again.
  expect(write).not.toHaveBeenCalled();
  cleanup();
  const again = page({ remoteHosts: "host_a=2" });
  await again.slot.findByRole("heading", { name: "Machine" });
  expect(shownMachine(again.slot).dataset.machine).toBe("this");
});

test("an offline machine is marked in the selector, and the common sections stay for any machine", async () => {
  const { slot } = page(machines);
  await show(slot, "Spare Mac · offline");
  expect(within(slot.getByRole("combobox", { name: "Machine" }).parentElement!).getByText("offline")).toBeTruthy();
  for (const label of ["Model hold (minutes)", "Memory free minimum (%)", "Lease time (minutes)", "From port"]) expect(slot.getAllByLabelText(label)).toHaveLength(1);
  expect(slot.getByRole("heading", { name: "Shared limits" })).toBeTruthy();
  expect(slot.getByText(/Applies to every machine\. After this time/)).toBeTruthy();
  expect(slot.getByText(/Applies to every machine\. This Mac now 40% free/)).toBeTruthy();
});

test("This Mac and another machine use the same row components and layout; layout follows the container, not the window", async () => {
  const { slot } = page(machines);
  await slot.findByText(/now 40% free/);
  const rowOf = (label: string) => slot.getByLabelText(label).closest(".\\@container") as HTMLElement;
  const thisRow = rowOf("Heavy jobs capacity");
  const thisClasses = [thisRow.className, thisRow.firstElementChild!.className, thisRow.firstElementChild!.children[1].className];
  expect(thisRow.firstElementChild!.className).toMatch(/flex-col.*@sm:flex-row/);
  expect(slot.container.querySelector("[data-machine]")!.className).toContain("@container");
  await show(slot, "Build Mac");
  const remoteRow = rowOf("Heavy jobs capacity");
  expect([remoteRow.className, remoteRow.firstElementChild!.className, remoteRow.firstElementChild!.children[1].className]).toEqual(thisClasses);
  for (const label of remoteLabels) expect(rowOf(label).firstElementChild!.className).toBe(thisRow.firstElementChild!.className);
  // No window-width variants anywhere on the page.
  expect(slot.container.innerHTML).not.toMatch(/[\s"](sm|md|lg|xl|2xl):/);
});

test("No other machines shows only for an empty list; Add machine shows the new machine; Reset follows the saved value", async () => {
  const empty = page();
  expect(await empty.slot.findByText("No other machines")).toBeTruthy();
  expect(empty.slot.queryByRole("button", { name: "Reset Other machines to default" })).toBeNull();
  await empty.slot.findByText(/now 40% free/);
  await pick(empty.slot.getByRole("combobox", { name: "Add machine" }), "Build Mac");
  expect(empty.write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=2" } });
  expect(shownMachine(empty.slot).dataset.machine).toBe("host_a");
  expect(empty.slot.queryByText("No other machines")).toBeNull();
});

test("Remove machine and a list reset both go back to This Mac", async () => {
  const removing = page(machines);
  await show(removing.slot, "Build Mac");
  await act(async () => { fireEvent.click(removing.slot.getByRole("button", { name: "Remove machine" })); });
  expect(removing.write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_b=3" } });
  expect(shownMachine(removing.slot).dataset.machine).toBe("this");
  expect(removing.slot.getByRole("combobox", { name: "Machine" }).textContent).toContain("This Mac");
  cleanup();
  const only = page({ remoteHosts: "host_a=2" });
  await show(only.slot, "Build Mac");
  await act(async () => { fireEvent.click(only.slot.getByRole("button", { name: "Remove machine" })); });
  expect(only.write).toHaveBeenLastCalledWith({ unset: ["remoteHosts"] });
  expect(shownMachine(only.slot).dataset.machine).toBe("this");
  cleanup();
  const reset = page(machines);
  await show(reset.slot, "Spare Mac · offline");
  await act(async () => { fireEvent.click(reset.slot.getByRole("button", { name: "Reset Other machines to default" })); });
  expect(reset.write).toHaveBeenLastCalledWith({ unset: ["remoteHosts"] });
  expect(shownMachine(reset.slot).dataset.machine).toBe("this");
  expect(reset.slot.getByText("No other machines")).toBeTruthy();
});

test("a failed Remove keeps the machine on show with the refusal beside its controls", async () => {
  const { slot } = page(machines, { remoteHosts: "Cannot remove right now" });
  await show(slot, "Build Mac");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Remove machine" })); });
  expect(shownMachine(slot).dataset.machine).toBe("host_a");
  const alert = await slot.findByRole("alert");
  expect(alert.textContent).toBe("Cannot remove right now");
  expect(slot.getByRole("button", { name: "Remove machine" }).getAttribute("aria-describedby")).toBe(alert.id);
});

test("machine fields write the same setting strings as before", async () => {
  const { slot, write } = page({ remoteHosts: "host_a=2,host_b=3", remoteHostsWithModel: "host_b=1", deviceHosts: "GPU-2=host_b", machineTools: "host_b=go" });
  await show(slot, "Build Mac");
  const capacity = field(slot, "Heavy jobs capacity");
  typed(capacity, "5"); await enter(capacity);
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=5,host_b=3" } });
  const withModel = field(slot, "Heavy jobs with a local model");
  typed(withModel, "1"); await blur(withModel);
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHostsWithModel: "host_b=1,host_a=1" } });
  const device = field(slot, "Model device");
  typed(device, "  GPU-1 "); await blur(device);
  expect(write).toHaveBeenLastCalledWith({ values: { deviceHosts: "GPU-2=host_b,GPU-1=host_a" } });
  const tools = field(slot, "Installed tools");
  typed(tools, "go,docker"); await enter(tools);
  expect(write).toHaveBeenLastCalledWith({ values: { machineTools: "host_b=go;host_a=go,docker" } });
  write.mockClear();
  typed(tools, "go,docker"); await blur(tools); // unchanged text is not written
  expect(write).not.toHaveBeenCalled();
});

test("heavy jobs with a local model inherits the machine capacity until set, and Use heavy capacity returns to inheriting", async () => {
  const { slot, write } = page({ remoteHosts: "host_a=2", remoteHostsWithModel: "host_a=1" });
  await show(slot, "Build Mac");
  const input = field(slot, "Heavy jobs with a local model");
  expect(input.value).toBe("1");
  expect(shownMachine(slot).textContent).not.toContain("Inherits");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Use heavy capacity" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHostsWithModel: "" } });
  expect(field(slot, "Heavy jobs with a local model").value).toBe("2");
  expect(shownMachine(slot).textContent).toContain("Inherits 2 from heavy jobs capacity");
  expect(slot.queryByRole("button", { name: "Use heavy capacity" })).toBeNull();
});

test("a bad number stays a draft with its error; nothing is written or reset", async () => {
  const { slot, write } = page(machines);
  await slot.findByText(/now 40% free/);
  for (const [name, bad, message] of [["Heavy jobs capacity", "99", "Enter a whole number from 0 to 18."], ["Heavy jobs capacity", "1.5", "Enter a whole number from 0 to 18."], ["Model hold (minutes)", "", "Enter a whole number from 1 to 10080."], ["Load limit", "abc", "Enter a number from 0.1 to 18."], ["Load limit", "1e9", "Enter a number from 0.1 to 18."]]) {
    const input = field(slot, name);
    typed(input, bad); await blur(input);
    expect(input.value).toBe(bad); // the raw draft stays on screen, whatever was typed
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(input)).toBe(message);
    typed(input, "3"); // editing clears the error
    expect(input.getAttribute("aria-invalid")).toBeNull();
    fireEvent.change(input, { target: { value: input.defaultValue || "4" } });
  }
  await show(slot, "Build Mac");
  const capacity = field(slot, "Heavy jobs capacity");
  typed(capacity, "-1"); await blur(capacity);
  expect(describedBy(capacity)).toBe("Enter a whole number from 0 to 9999.");
  expect(write).not.toHaveBeenCalled();
});

test("text is saved on blur or Enter; a bad draft is refused at its field and kept", async () => {
  const { slot, write } = page({ ...machines, deviceHosts: "GPU-2=host_b" });
  await show(slot, "Build Mac");
  const device = field(slot, "Model device");
  typed(device, "a,b"); await blur(device);
  expect(describedBy(device)).toBe("Use no commas or equals signs.");
  expect(device.value).toBe("a,b");
  typed(device, "GPU-2"); await blur(device);
  expect(describedBy(device)).toBe("Already used for Spare Mac.");
  const tools = field(slot, "Installed tools");
  typed(tools, "go;docker"); await enter(tools);
  expect(describedBy(tools)).toBe("Use no semicolons or equals signs.");
  expect(write).not.toHaveBeenCalled();
});

test("a refused write shows at the field that wrote and keeps its draft; the top of the page stays clear", async () => {
  const { slot, write } = page(machines, { portFrom: "From port must stay below the To port", machineTools: "Unknown tool list", heavyCapacity: "Not allowed now", grantMode: "Grant mode refused", observerEvents: "Event refused" });
  await slot.findByText(/now 40% free/);
  const from = field(slot, "From port");
  typed(from, "42000"); await enter(from);
  expect(write).toHaveBeenCalledTimes(1);
  expect(from.value).toBe("42000");
  expect(from.getAttribute("aria-invalid")).toBe("true");
  expect(describedBy(from)).toBe("From port must stay below the To port");
  expect(field(slot, "To port").getAttribute("aria-invalid")).toBeNull();
  const heavy = field(slot, "Heavy jobs capacity");
  typed(heavy, "2"); await blur(heavy);
  expect(describedBy(heavy)).toBe("Not allowed now");
  fireEvent.click(slot.getByText(/Events ·/));
  await act(async () => { fireEvent.click(slot.getByRole("switch", { name: "Lease revoked" })); });
  expect(slot.getByText("Event refused")).toBeTruthy();
  // The error goes when the user edits the field again.
  typed(from, "42001");
  expect(from.getAttribute("aria-invalid")).toBeNull();
  expect(slot.queryByText("From port must stay below the To port")).toBeNull();
  // Only the fields that wrote show an error; no page-level alert carries a field's refusal.
  expect(slot.getAllByRole("alert").map(alert => alert.textContent).sort()).toEqual(["Event refused", "Not allowed now"]);
  await show(slot, "Build Mac");
  const tools = field(slot, "Installed tools");
  typed(tools, "go"); await blur(tools);
  expect(tools.value).toBe("go");
  expect(describedBy(tools)).toBe("Unknown tool list");
  expect(write.mock.calls.length).toBe(4);
});

test("an error beside a select or a switch is tied to that control", async () => {
  const { slot } = page({}, { grantMode: "Grant mode refused", observerEvents: "Event refused" });
  await slot.findByText(/now 40% free/);
  const grant = slot.getByRole("combobox", { name: "Grant mode" });
  expect(grant.getAttribute("aria-invalid")).toBeNull();
  await pick(grant, "Manual (manager grants)");
  expect(grant.getAttribute("aria-invalid")).toBe("true");
  expect(describedBy(grant)).toBe("Grant mode refused");
  fireEvent.click(slot.getByText(/Events ·/));
  const toggle = slot.getByRole("switch", { name: "Lease revoked" });
  await act(async () => { fireEvent.click(toggle); });
  expect(toggle.getAttribute("aria-invalid")).toBe("true");
  expect(describedBy(toggle)).toBe("Event refused");
  expect(slot.getByRole("switch", { name: "Slot granted" }).getAttribute("aria-invalid")).toBeNull();
});

test("a refused reset keeps the draft: the field is cleared only after the reset is saved", async () => {
  const { slot, write } = page({ portFrom: 40000, portTo: 40500 }, { portFrom: "From port must stay below the To port" });
  await slot.findByText(/now 40% free/);
  const from = field(slot, "From port");
  typed(from, "40100");
  const reset = slot.getByRole("button", { name: "Reset From port to default" });
  expect(fireEvent.mouseDown(reset)).toBe(false); // the click does not blur the field first
  await act(async () => { fireEvent.click(reset); });
  expect(write).toHaveBeenLastCalledWith({ unset: ["portFrom"] });
  expect(from.value).toBe("40100");
  expect(describedBy(from)).toBe("From port must stay below the To port");
});

test("a refused reset shows the server's refusal over an older local error on the same field; the draft stays and the next edit clears both", async () => {
  const { slot, write } = page({ portFrom: 40000, portTo: 40500 }, { portFrom: "From port must stay below the To port" });
  await slot.findByText(/now 40% free/);
  const from = field(slot, "From port");
  typed(from, "abc"); await blur(from);
  expect(describedBy(from)).toBe("Enter a whole number from 1 to 65535.");
  expect(write).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Reset From port to default" })); });
  expect(write).toHaveBeenLastCalledWith({ unset: ["portFrom"] });
  expect(from.value).toBe("abc");
  expect(from.getAttribute("aria-invalid")).toBe("true");
  expect(describedBy(from)).toBe("From port must stay below the To port");
  expect(slot.getAllByRole("alert").map(alert => alert.textContent)).toEqual(["From port must stay below the To port"]);
  typed(from, "40100");
  expect(from.getAttribute("aria-invalid")).toBeNull();
  expect(slot.queryAllByRole("alert")).toEqual([]);
});

test("a reset lost to the connection keeps the local error, its aria state and the draft; the page reports the connection", async () => {
  const values = { portFrom: 40000, portTo: 40500 };
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(values) }), settingsWrite: () => { throw new Error("Connection lost"); }, status: () => ({ ok: true, data: status }) } });
  await slot.findByText(/now 40% free/);
  const from = field(slot, "From port");
  typed(from, "abc"); await blur(from);
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Reset From port to default" })); });
  expect(from.value).toBe("abc");
  expect(from.getAttribute("aria-invalid")).toBe("true");
  expect(describedBy(from)).toBe("Enter a whole number from 1 to 65535.");
  expect(slot.getByText("Connection lost")).toBeTruthy();
});

test("the disk minimum is one autosaved row: one field per change, no Save button, a bad value is refused in place, and the live reading shows", async () => {
  const write = vi.fn(async (_input: unknown) => ({ ok: true, data: form() }));
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: {
    settingsRead: () => ({ ok: true, data: form() }), settingsWrite: write, status: () => ({ ok: true, data: { ...status, disk: { laptop: { freeBytes: 12_300_000_000, at, minBytes: 20_000_000_000, hold: { since: at } } } } }) } });
  const input = (await slot.findByLabelText("Disk free minimum (GB)")) as HTMLInputElement;
  expect(slot.getAllByLabelText("Disk free minimum (GB)")).toHaveLength(1);
  expect(await slot.findByText(/This Mac now 12\.3 GB free \(holding new heavy work\)/)).toBeTruthy();
  expect(slot.queryByRole("button", { name: /^save/i })).toBeNull();
  expect(input.value).toBe("20");
  typed(input, "50"); await enter(input);
  expect(write).toHaveBeenLastCalledWith({ values: { diskFreeMinGb: 50 } });
  typed(input, "0"); await blur(input);
  expect(write).toHaveBeenLastCalledWith({ values: { diskFreeMinGb: 0 } });
  const calls = write.mock.calls.length;
  typed(input, "10001"); await blur(input);
  expect(write.mock.calls).toHaveLength(calls);
  expect(slot.getAllByRole("alert").length).toBeGreaterThan(0);
  expect(slot.getByText(/a machine's free disk fell below the minimum/)).toBeTruthy();
});

test("a lost connection while saving shows a page-level error and keeps the draft", async () => {
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form() }), settingsWrite: () => { throw new Error("Connection lost"); }, status: () => ({ ok: true, data: status }) } });
  const from = (await slot.findByRole("textbox", { name: "From port" })) as HTMLInputElement;
  typed(from, "41500"); await enter(from);
  expect(from.value).toBe("41500");
  expect(slot.getAllByRole("alert").map(alert => alert.textContent)).toContain("Connection lost");
});

// Which controls each setting has, per machine on show. A new control for any setting makes this test fail until it is listed here on purpose.
const eventCount = EVENTS.length;
const common: Record<string, number> = {
  modelHoldMinutes: 1, memFreeMinPct: 1, diskFreeMinGb: 1,
  observerThreadId: 1, observerProjectId: 1, observerEvents: eventCount,
  leaseTtlMinutes: 1, heartbeatIntervalMinutes: 1, maxEstimateMinutes: 1, grantMode: 1,
  watchPolicy: 1, watchCores: 1, watchWindowSeconds: 1, idleLeaseMinutes: 1,
  dockerClockSkewLimitMs: 1, dockerClockResync: 1, inputTransport: 1, portFrom: 1, portTo: 1,
};
const thisMacGroup: Record<string, number> = { heavyCapacity: 1, heavyCapacityWithModel: 1, localModelCapacity: 1, serviceCapacity: 1, loadMax: 1, gateSamples: 1, gateIntervalSeconds: 1 };
const otherMachineGroup: Record<string, number> = { remoteHosts: 1, remoteHostsWithModel: 1, deviceHosts: 1, machineTools: 1, remoteLoadMax: 1 };
// Settings that have no control on this page; they stay reachable through `bb slots config`.
// observerEventThreads has its page rows in a later change; until then it is edited with `bb slots observer route`.
const offPage = ["heavyCapacityAway", "loadMaxAway", "remoteHostsAway", "remoteLoadMaxAway", "awayMinutes", "inputRoots", "observerEventThreads"];

function bound(slot: ReturnType<typeof page>["slot"]) {
  const count = new Map<string, number>();
  for (const element of Array.from(slot.container.querySelectorAll("[data-setting]"))) count.set(element.getAttribute("data-setting")!, (count.get(element.getAttribute("data-setting")!) ?? 0) + 1);
  return Object.fromEntries([...count].sort());
}

test("every setting has exactly its listed number of controls in each selection state, and the settings left off the page are listed", async () => {
  expect(Object.keys(common).length + Object.keys(thisMacGroup).length + Object.keys(otherMachineGroup).length).toBe(31);
  expect([...Object.keys(common), ...Object.keys(thisMacGroup), ...Object.keys(otherMachineGroup), ...offPage].sort()).toEqual([...SETTING_KEYS].sort());
  expect(offPage).toHaveLength(7);
  const { slot } = page(machines);
  await slot.findByText(/now 40% free/);
  // This Mac on show: its group and the common ones; nothing of the other-machine group.
  expect(bound(slot)).toEqual(Object.fromEntries(Object.entries({ ...common, ...thisMacGroup }).sort()));
  for (const machine of ["Build Mac", "Spare Mac · offline"]) {
    await pick(slot.getByRole("combobox", { name: "Machine" }), machine);
    // A remote machine on show: its group and the common ones; nothing of This Mac's group.
    expect(bound(slot)).toEqual(Object.fromEntries(Object.entries({ ...common, ...otherMachineGroup }).sort()));
  }
  await pick(slot.getByRole("combobox", { name: "Machine" }), "This Mac");
  expect(bound(slot)).toEqual(Object.fromEntries(Object.entries({ ...common, ...thisMacGroup }).sort()));
  for (const key of offPage) expect(bound(slot)[key]).toBeUndefined();
});

test("switching machines carries nothing over: a bad draft and its error stay with their own machine", async () => {
  const { slot, write } = page(machines);
  await show(slot, "Build Mac");
  const capacity = field(slot, "Heavy jobs capacity");
  typed(capacity, "-1"); await blur(capacity);
  expect(capacity.getAttribute("aria-invalid")).toBe("true");
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Spare Mac · offline");
  const other = field(slot, "Heavy jobs capacity");
  expect(other.value).toBe("3");
  expect(other.getAttribute("aria-invalid")).toBeNull();
  expect(slot.queryAllByRole("alert")).toEqual([]);
  // Blurring the other machine's untouched field writes nothing, and the first machine comes back clean.
  await blur(other);
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Build Mac");
  expect(field(slot, "Heavy jobs capacity").value).toBe("2");
  expect(field(slot, "Heavy jobs capacity").getAttribute("aria-invalid")).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

test("a refusal shown for one machine does not appear on another", async () => {
  const { slot } = page(machines, { machineTools: "Unknown tool list" });
  await show(slot, "Build Mac");
  const tools = field(slot, "Installed tools");
  typed(tools, "go"); await blur(tools);
  expect(describedBy(tools)).toBe("Unknown tool list");
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Spare Mac · offline");
  expect(slot.queryByText("Unknown tool list")).toBeNull();
  expect(field(slot, "Installed tools").getAttribute("aria-invalid")).toBeNull();
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Build Mac");
  expect(slot.queryByText("Unknown tool list")).toBeNull();
});

test("a write still running when another machine is chosen finishes as the first machine's write", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const { slot, write } = page(machines, {}, {}, () => { if (first) { first = false; return gate; } return undefined; });
  await show(slot, "Build Mac");
  const capacity = field(slot, "Heavy jobs capacity");
  typed(capacity, "5"); await enter(capacity);
  expect(write).toHaveBeenCalledTimes(1);
  // The selector stays usable; the fields lock until the write is answered, so nothing else can be written meanwhile.
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Spare Mac · offline");
  const other = field(slot, "Heavy jobs capacity");
  expect(other.value).toBe("3");
  expect(other.closest("fieldset")!.disabled).toBe(true);
  await act(async () => { release(); });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=5,host_b=3" } });
  // The write belonged to Build Mac: Spare Mac still shows 3 and can be edited, Build Mac now shows 5.
  expect(field(slot, "Heavy jobs capacity").value).toBe("3");
  expect(field(slot, "Heavy jobs capacity").closest("fieldset")!.disabled).toBe(false);
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Build Mac");
  expect(field(slot, "Heavy jobs capacity").value).toBe("5");
  expect(slot.queryAllByRole("alert")).toEqual([]);
  expect(write).toHaveBeenCalledTimes(1);
});

test("Load limit of another machine: set and clear per machine, an invalid draft is kept and not written", async () => {
  const { slot, write } = page({ ...machines, remoteLoadMax: "host_a=8" });
  await show(slot, "Build Mac");
  expect(field(slot, "Load limit").value).toBe("8");
  expect(shownMachine(slot).textContent).toContain("Work starts there only while");
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Spare Mac · offline");
  const spare = field(slot, "Load limit");
  expect(spare.value).toBe("");
  expect(spare.getAttribute("placeholder")).toBe("auto");
  expect(shownMachine(slot).textContent).toContain("Not set: this machine's core count is used");
  expect(slot.queryByRole("button", { name: "Use default load limit" })).toBeNull();
  typed(spare, "6"); await enter(spare);
  expect(write).toHaveBeenLastCalledWith({ values: { remoteLoadMax: "host_a=8,host_b=6" } });
  // Invalid drafts: not a whole number, below 1, above 9999, empty.
  for (const bad of ["0", "1.5", "10000", "abc", ""]) {
    typed(spare, bad); await blur(spare);
    expect(spare.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(spare)).toBe("Enter a whole number from 1 to 9999.");
    expect(spare.value).toBe(bad);
  }
  expect(write).toHaveBeenCalledTimes(1);
  // Clear Build Mac's limit: only its entry goes, Spare Mac keeps 6.
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Build Mac");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Use default load limit" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteLoadMax: "host_b=6" } });
  expect(field(slot, "Load limit").value).toBe("");
  await pick(slot.getByRole("combobox", { name: "Machine" }), "Spare Mac · offline");
  expect(field(slot, "Load limit").value).toBe("6");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Use default load limit" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteLoadMax: "" } });
});

test("the observer shows its title and project, and a session of another project can be picked", async () => {
  const other = { id: "manager_other", projectId: "proj_b", title: "Beta manager", status: "idle", deletedAt: null, archivedAt: null, visibility: "visible" };
  const sdk = {
    projects: { list: async () => [{ id: "proj_a", name: "Alpha Project", updatedAt: 2 }, { id: "proj_b", name: "Beta Project", updatedAt: 1 }], get: async ({ projectId }: { projectId: string }) => ({ name: projectId === "proj_b" ? "Beta Project" : "Alpha Project" }) },
    threads: { list: async ({ projectId }: { projectId?: string }) => projectId === "proj_b" ? [other] : [], get: async () => ({ title: "Beta manager", projectId: "proj_b" }) },
  };
  const { slot, write } = page({}, {}, sdk);
  await slot.findByText("No observer · 2 of 10 events on");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Choose thread…" })); });
  await act(async () => { fireEvent.click(await slot.findByRole("button", { name: /Beta manager/ })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerThreadId: "manager_other" } });
  expect(await slot.findByText("Beta manager · Beta Project · 2 of 10 events on")).toBeTruthy();
});

test("a refused observer shows beside its row in the dialog, not on the page", async () => {
  const thread = { id: "far_thread", projectId: "proj_a", title: "Far session", status: "idle", deletedAt: null, archivedAt: null, visibility: "visible" };
  const sdk = { projects: { list: async () => [{ id: "proj_a", name: "Alpha Project", updatedAt: 1 }] }, threads: { list: async () => [thread], get: async () => ({ title: "x", projectId: "proj_a" }) } };
  const { slot } = page({}, { observerThreadId: "Slots leases only on the BB server host (local) and machines listed in the remoteHosts setting; thread far_thread is on host_example" }, sdk);
  await slot.findByText("No observer · 2 of 10 events on");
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
  await slot.findByText("First session · Alpha Project · 2 of 10 events on");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Choose thread…" })); });
  await act(async () => { fireEvent.click(await slot.findByRole("button", { name: /Second session/ })); });
  expect(slot.queryByText(/First session/)).toBeNull();
  await act(async () => { release(); });
  expect(await slot.findByText("Second session · Alpha Project · 2 of 10 events on")).toBeTruthy();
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

test("Use heavy capacity drops the field's draft and error, so a later blur cannot save it again", async () => {
  for (const draft of ["99", "3"]) {
    const { slot, write } = page({ remoteHosts: "host_a=2", remoteHostsWithModel: "host_a=1" });
    await show(slot, "Build Mac");
    const input = field(slot, "Heavy jobs with a local model");
    typed(input, draft === "99" ? "99999" : draft);
    if (draft === "99") await blur(input); // a bad draft shows its error
    if (draft === "99") expect(input.getAttribute("aria-invalid")).toBe("true");
    write.mockClear();
    await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Use heavy capacity" })); });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith({ values: { remoteHostsWithModel: "" } });
    const after = field(slot, "Heavy jobs with a local model");
    expect(after.value).toBe("2");
    expect(after.getAttribute("aria-invalid")).toBeNull();
    expect(slot.queryAllByRole("alert")).toEqual([]);
    await blur(after);
    await enter(after);
    expect(write).toHaveBeenCalledTimes(1); // the old draft is not saved, the override is not restored
    cleanup();
  }
});

test("device names that are object property names are plain data: no false duplicate, written as typed", async () => {
  const { slot, write } = page({ remoteHosts: "host_a=2,host_b=3", deviceHosts: "GPU-2=host_b" });
  await show(slot, "Build Mac");
  const device = field(slot, "Model device");
  for (const name of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    typed(device, name); await blur(device);
    expect(device.getAttribute("aria-invalid")).toBeNull();
    expect(write).toHaveBeenLastCalledWith({ values: { deviceHosts: `GPU-2=host_b,${name}=host_a` } });
  }
  // A real duplicate is still caught.
  typed(device, "GPU-2"); await blur(device);
  expect(describedBy(device)).toBe("Already used for Spare Mac.");
});

test("the tracker and fallback save and clear independently", async () => {
  const sdk = { projects: { list: async () => [{ id: "proj_example", name: "Example project", updatedAt: 1 }], get: async () => ({ name: "Example project" }) }, threads: { get: async () => ({ title: "Fallback", projectId: "proj_example" }) } };
  const { slot, write } = page({ observerThreadId: "thr_fallback00001" }, {}, sdk);
  await slot.findByText("Fallback · Example project · 2 of 10 events on");
  const selector = slot.getByRole("combobox", { name: "Choose tracker by bb project" });
  await act(async () => { await pick(selector, "Example project"); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerProjectId: "proj_example" } });
  await slot.findByText("Example tracker · Current manager: Manager");
  expect(slot.getByText("Fallback thread")).toBeTruthy();
  const row = slot.getByText("Fallback thread").closest(".\\@container")!;
  await act(async () => { fireEvent.click(within(row as HTMLElement).getByRole("button", { name: "Clear" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerThreadId: "" } });
  const trackerRow = slot.getByText("Work Board tracker").closest(".\\@container")!;
  await act(async () => { fireEvent.click(within(trackerRow as HTMLElement).getByRole("button", { name: "Clear" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerProjectId: "" } });
  expect(slot.getByText("Observer thread")).toBeTruthy();
});

test("an unavailable tracker manager displays the saved fallback", async () => {
  const sdk = { projects: { list: async () => [], get: async () => ({ name: "Example project" }) }, threads: { get: async () => ({ title: "Operator", projectId: "proj_example" }) } };
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: {
    settingsRead: () => ({ ok: true, data: form({ observerProjectId: "proj_example", observerThreadId: "thr_fallback00001" }) }),
    observer: () => ({ ok: true, data: { projectId: "proj_example", source: "fallback", tracker: { id: "tracker_example", name: "Example tracker", url: "/example" }, threadId: "thr_fallback00001", title: "Operator", events: [], eventThreads: {} } }),
    status: () => ({ ok: true, data: status }),
  }, sdk: sdk as never });
  expect(await slot.findByText("Example tracker · Manager unavailable. Using the fallback thread.")).toBeTruthy();
  expect(await slot.findByText("Operator · Fallback · 2 of 10 events on")).toBeTruthy();
  expect(slot.getByText("Currently receiving notifications.")).toBeTruthy();
});

/** A page with tracker A selected, whose answers about the current observer wait until the test gives them. */
function trackerPage({ list, check }: { list?: () => Promise<unknown>; check?: () => Promise<unknown> } = {}) {
  let values: Partial<Record<SettingKey, number | string>> = { observerProjectId: "proj_a", observerThreadId: "thr_fallback00001" };
  const held: { answer: () => void; reject: () => void }[] = [];
  const answerFor = (projectId: string) => ({ ok: true, data: { projectId, source: "manager", tracker: { id: `tracker_${projectId}`, name: `Tracker ${projectId}`, url: "/example" }, threadId: "thr_manager000001", title: `Manager ${projectId}`, events: [], eventThreads: {} } });
  const projects = [{ id: "proj_a", name: "Project A" }, { id: "proj_b", name: "Project B" }];
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: {
    settingsRead: () => ({ ok: true, data: form(values) }),
    settingsWrite: (input: unknown) => { values = { ...values, ...(input as { values: typeof values }).values }; return { ok: true, data: form(values) }; },
    observer: (input: unknown) => {
      const { projectId } = input as { projectId?: string };
      if (projectId) return check ? check() : answerFor(projectId);
      const asked = String(values.observerProjectId);
      return new Promise((resolve, reject) => { held.push({ answer: () => resolve(answerFor(asked)), reject: () => reject(new Error("no answer")) }); });
    },
    status: () => ({ ok: true, data: status }),
  }, sdk: { projects: { list: list ?? (async () => projects), get: async () => ({ name: "Example project" }) }, threads: { get: async () => ({ title: "Fallback", projectId: "proj_a" }) } } as never });
  const give = async (how: "answer" | "reject" = "answer") => { await act(async () => { for (const one of held.splice(0)) one[how](); }); };
  const selector = () => slot.getByRole("combobox", { name: "Choose tracker by bb project" });
  return { slot, give, selector, held };
}
const unconfirmed = (slot: ReturnType<typeof trackerPage>["slot"]) => {
  expect(slot.getByText("Observer status unconfirmed")).toBeTruthy();
  expect(slot.getByText("Observer status unconfirmed · 2 of 10 events on")).toBeTruthy();
  expect(slot.queryByText(/Manager unavailable/)).toBeNull();
  expect(slot.queryByText(/Current manager/)).toBeNull();
  expect(slot.queryByText("Currently receiving notifications.")).toBeNull();
};

test("before the first observer answer the status is unconfirmed, and the saved project already shows by name", async () => {
  // The per-project tracker checks never end.
  const { slot, give, selector, held } = trackerPage({ check: () => new Promise(() => {}) });
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
  unconfirmed(slot);
  await vi.waitFor(() => expect(selector().textContent).toContain("Project A"));
  await give();
  expect(await slot.findByText("Tracker proj_a · Current manager: Manager proj_a")).toBeTruthy();
});

test("another tracker selection never shows an earlier answer", async () => {
  const { slot, give, selector, held } = trackerPage();
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
  await give();
  await slot.findByText("Tracker proj_a · Current manager: Manager proj_a");
  await act(async () => { await pick(selector(), "Project B"); });
  unconfirmed(slot);
  await act(async () => { await pick(selector(), "Project A"); });
  unconfirmed(slot);
  await give();
  expect(await slot.findByText("Tracker proj_a · Current manager: Manager proj_a")).toBeTruthy();
});

test("a rejected observer call stays unconfirmed, and the saved project shows by its ID without the project list", async () => {
  const { slot, give, selector, held } = trackerPage({ list: async () => { throw new Error("no projects"); } });
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
  await give("reject");
  unconfirmed(slot);
  expect(selector().textContent).toContain("proj_a");
});
