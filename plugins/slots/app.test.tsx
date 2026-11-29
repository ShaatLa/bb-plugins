// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { DEFAULT_SETTINGS, SLOTS_CHANGED, type AuditEvent, type StatusView } from "./contract";

// jsdom has no scrollIntoView; the bb Select calls it on open.
Element.prototype.scrollIntoView ??= () => {};
const app = await loadPluginApp(() => import("./app"));
const at = Date.parse("2026-11-07T12:00:00Z");
const fixture: StatusView = {
  at, localHostId: "laptop", hostSettings: { laptop: DEFAULT_SETTINGS },
  titles: { owner: "Manager", holder: "QA checks", urgent: "Browser tests", normal: "Build agent" },
  gates: { laptop: { latest: { at: at - 5000, memFreePct: 42.5, load1: 8.2, passed: true }, streak: 1, awayStreak: 1, lastCountedAt: at - 5000 } },
  pools: [
    { hostId: "laptop", pool: "heavy", capacity: 4,
      leases: [{ id: "lease-1", requestId: "request-1", hostId: "laptop", pool: "heavy", slotIndex: 0,
        ownerThreadId: "owner", holderThreadId: "holder", job: "Run end-to-end suite", estMs: 120_000,
        grantedAt: at - 60_000, expiresAt: at + 60_000, lastHeartbeatAt: at, warnedAt: null }],
      queue: [
        { id: "request-2", hostId: "laptop", pool: "heavy", threadId: "urgent", job: "Browser tests", estMs: 180_000, priority: "urgent", createdAt: at - 30_000 },
        { id: "request-3", hostId: "laptop", pool: "heavy", threadId: "normal", job: "Build package", estMs: 60_000, priority: "normal", createdAt: at - 90_000 },
      ] },
    { hostId: "laptop", pool: "local-model", capacity: 1, leases: [], queue: [] },
  ],
  ports: [{ hostId: "laptop", threadId: "holder", port: 41001, createdAt: at }],
  audit: [
    { seq: 1, at: at - 30_000, type: "request", threadId: "urgent", pool: "heavy", hostId: "laptop" },
    { seq: 2, at: at - 10_000, type: "transfer", threadId: "holder", leaseId: "lease-1", reason: "QA handoff" },
    { seq: 3, at, type: "gate", readings: { at, memFreePct: 42.5, load1: 8.2 } },
  ],
};
const render = (status: () => unknown = () => ({ ok: true, data: fixture })) =>
  renderSlot(app.navPanels[0], { subPath: "" }, { rpc: { status } });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

test("renders summary, capacity cells, lease progress, queue and SDK thread navigation without host IDs", async () => {
  const slot = render();
  const machine = await slot.findByRole("region", { name: "This Mac" });
  expect(machine.textContent).toContain("Checking… (1 of 2 checks)");
  expect(machine.textContent).toContain("Memory free 43% · needs 20%");
  expect(machine.textContent).toContain("Load 8.2 · limit 18");
  expect(machine.textContent).toContain("Checked 5s ago");
  expect(slot.getAllByRole("region")).toHaveLength(5); // 3 tiles + 2 pool cards
  expect(slot.getByRole("region", { name: "Heavy slots" }).textContent).toContain("1 of 4 in use2 waiting");
  expect(slot.getByText("Free")).toBeTruthy();
  const pool = slot.getByRole("region", { name: "Heavy jobs" });
  const cells = within(pool).getByRole("img");
  expect(cells.children).toHaveLength(4);
  expect(cells.querySelectorAll('[data-held="true"]')).toHaveLength(1);
  const progress = within(pool).getByRole("progressbar");
  expect(progress.getAttribute("aria-valuenow")).toBe("60000");
  expect(progress.getAttribute("aria-valuetext")).toBe("1m of 2m, renews automatically");
  expect(pool.textContent).toContain("1m of 2m · renews automatically");
  expect(pool.textContent).not.toMatch(/expires? in|expired/);
  expect(pool.textContent).toContain("Transferred to QA checks from Manager");
  expect(within(pool).getByText("Port 41001")).toBeTruthy();
  fireEvent.click(within(pool).getByRole("button", { name: "Manager" }));
  expect(slot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ method: "toThread", threadId: "owner" }));
  const queue = within(pool).getByRole("list", { name: "Heavy jobs queue" });
  expect(within(queue).getAllByRole("listitem").map(item => item.textContent)).toEqual([
    expect.stringContaining("#1Browser testsurgentBrowser testsEstimate 3m · waiting 30s"),
    expect.stringContaining("#2Build agentBuild packageEstimate 1m · waiting 1m"),
  ]);
  expect(slot.getByText("Next — waiting for the machine check")).toBeTruthy();
  expect(slot.container.innerHTML).not.toContain("laptop");
  expect(slot.inspection.sdkCalls).toHaveLength(0);
});

test.each([
  [42, 8, 2, "Ready for heavy work"],
  [42, 8, 1, "Checking… (1 of 2 checks)"],
  [42, 21.3, 0, "Busy — load 21.3 is above 18"],
  [42, 18, 0, "Busy — load 18.0 is at 18"],
  [14, 8, 0, "Low memory — 14% free, needs 20%"],
])("machine state for memory %s, load %s and %s checks", async (memFreePct, load1, streak, text) => {
  const slot = render(() => ({ ok: true, data: { ...fixture, gates: { laptop: { latest: { at, memFreePct, load1, passed: memFreePct >= 20 && load1 < 18 }, streak, lastCountedAt: at } } } }));
  expect(await slot.findByText(text)).toBeTruthy();
});

test.each([
  [20, 1, "Within limit", "Near limit"],
  [22, 16, "Near limit", "Near limit"],
  [19, 18, "Outside limit", "Outside limit"],
])("meters describe threshold status with text", async (memFreePct, load1, loadState, memoryState) => {
  const slot = render(() => ({ ok: true, data: { ...fixture, gates: { laptop: { latest: { at, memFreePct, load1, passed: true }, streak: 1, lastCountedAt: at } } } }));
  expect((await slot.findByRole("meter", { name: "Memory free" })).getAttribute("aria-valuetext")).toContain(memoryState.toLowerCase());
  expect(slot.getByRole("meter", { name: "Load (1 min)" }).getAttribute("aria-valuetext")).toContain(loadState.toLowerCase());
});

test.each(["auto", "manual"] as const)("explains %s queue waits", async grantMode => {
  const slot = render(() => ({ ok: true, data: { ...fixture, hostSettings: { laptop: { ...DEFAULT_SETTINGS, grantMode } }, gates: { laptop: { ...fixture.gates.laptop, streak: 2 } } } }));
  expect(await slot.findByText(grantMode === "manual" ? "Manual grant mode — waiting for the manager" : "Next — waiting for a free slot")).toBeTruthy();
});

test("shows display name once, in-use model, expiry warning and fallback thread navigation", async () => {
  const lease = { ...fixture.pools[0].leases[0], warnedAt: at };
  const slot = render(() => ({ ok: true, data: { ...fixture, localHostName: "Work machine", titles: {}, pools: [{ ...fixture.pools[0], leases: [lease] }, { ...fixture.pools[1], leases: [{ ...lease, pool: "local-model" }] }] } }));
  expect(await slot.findByText("Work machine")).toBeTruthy();
  expect(slot.getAllByText("Work machine")).toHaveLength(1);
  expect(slot.getByText("In use")).toBeTruthy();
  const pool = slot.getByRole("region", { name: "Heavy jobs" });
  expect(within(pool).getByText("expires in 1m · expiry warning sent").className).toContain("text-amber");
  expect(within(pool).getByRole("progressbar").getAttribute("aria-valuetext")).toBe("1m of 2m, expires in 1m, expiry warning sent");
  fireEvent.click(within(slot.getByRole("region", { name: "Heavy jobs" })).getAllByRole("button", { name: "thread" })[0]);
  expect(slot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ method: "toThread", threadId: "holder" }));
});

test.each([
  [60_000, "expires in 1m"],
  [-60_000, "expired 1m ago"],
])("shows expiry in amber for a missed heartbeat on the lease's home host (%s ms left)", async (remaining, text) => {
  const heartbeatIntervalMs = 120_000;
  const lease = { ...fixture.pools[0].leases[0], homeHostId: "home", grantedAt: at - 180_000,
    estMs: 240_000, lastHeartbeatAt: at - heartbeatIntervalMs, expiresAt: at + remaining };
  const slot = render(() => ({ ok: true, data: { ...fixture,
    hostSettings: { ...fixture.hostSettings, home: { ...DEFAULT_SETTINGS, heartbeatIntervalMs } },
    pools: [{ ...fixture.pools[0], leases: [lease] }] } }));
  expect((await slot.findByText(text)).className).toContain("text-amber");
  expect(slot.getByRole("progressbar").getAttribute("aria-valuetext")).toBe(`3m of 4m, ${text}`);
  expect(slot.queryByText("renews automatically")).toBeNull();
});

test("human activity is collapsed by default, newest first and capped at 15", async () => {
  const slot = render(() => ({ ok: true, data: { ...fixture, audit: Array.from({ length: 20 }, (_, seq) => ({ seq, at: at - (20 - seq) * 1000, type: "capacity", reason: String(seq), hostId: "laptop" })) } }));
  const summary = await slot.findByText("Recent activity · 15");
  const details = summary.closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  const rows = within(details).getAllByRole("listitem");
  expect(rows).toHaveLength(15);
  expect(rows[0].textContent).toBe("Capacity set to 19 slots1s ago");
  expect(rows[14].textContent).toContain("Capacity set to 5");
  expect(slot.container.innerHTML).not.toContain("laptop");
});

test("formats event sentences and compact durations", async () => {
  const { duration, eventSentence } = await import("./app");
  for (const [ms, text] of [[45000, "45s"], [2100000, "35m"], [4800000, "1h 20m"], [3600000, "1h"], [-1000, "0s"]] as const) expect(duration(ms)).toBe(text);
  const base = { at, seq: 1, threadId: "holder", hostId: "laptop", pool: "heavy" as const, leaseId: "lease-secret", requestId: "request-2" };
  for (const [type, reason, text] of [
    ["grant", undefined, "QA checks got a heavy slot"],
    ["request", undefined, "QA checks asked for a heavy slot (3m)"],
    ["release", "archived", "QA checks released its heavy slot — thread archived"],
    ["capacity", "1", "Capacity set to 1 slot"],
    ["warn", undefined, "QA checks: expiry warning sent"],
    ["port", undefined, "QA checks took port 41000"],
    ["transfer", "from holder-id", "Slot transferred to QA checks"],
    ["expire", undefined, "QA checks: heavy slot expired"],
    ["revoke", undefined, "QA checks: heavy slot revoked"],
    ["prioritize", "high", "Priority updated for QA checks"],
    ["port-release", undefined, "QA checks released port 41000"],
    ["unleased-load", undefined, "High checkout load without a heavy slot"],
    ["idle-lease", undefined, "Heavy slot held while its checkout stayed idle"],
    ["use-expired", undefined, "A run of QA checks stopped reporting; Slots ended it"],
    ["placement-digest", undefined, "Daily heavy-work summary sent to the manager"],
    ["use-dropped", undefined, "A lent slot returned to its owner; the borrower's runs were dropped"],
    ["unclaimed", undefined, "Slot released because no run claimed it"],
  ] as const) expect(eventSentence({ ...base, type, reason, port: 41000 }, fixture)).toBe(text);
  expect(eventSentence({ ...base, type: "release", leaseId: undefined }, fixture)).toBe("QA checks withdrew its request for a heavy slot");
  expect(eventSentence({ ...base, type: "use-expired", threadId: undefined }, fixture)).toBe("A run stopped reporting; Slots ended it");
  const clock = (clock: AuditEvent["clock"]) => eventSentence({ ...base, type: "clock-resync", clock }, fixture);
  expect(clock({ result: "skipped", beforeUs: [90_639, 91_141], detail: "resync off" })).toBe("This Mac Docker clock was 90.6–91.1 ms ahead: not fixed (resync off)");
  expect(clock({ result: "still-skewed", beforeUs: [-91_141, -90_639] })).toBe("This Mac Docker clock was 90.6–91.1 ms behind: still off after the fix");
  expect(clock({ result: "in-range", beforeUs: [-500, 800] })).toBe("This Mac Docker clock was off by −0.5..+0.8 ms: within the limit");
  expect(clock({ result: "synced", beforeUs: [-82_000, -81_500], afterUs: [300, 800] })).toBe("This Mac Docker clock was 81.5–82.0 ms behind: fixed, now 0.3–0.8 ms ahead");
  expect(clock({ result: "released" })).toBe("This Mac Docker clock: hold released by hand");
  const slot = render();
  const summary = await slot.findByText("Recent activity · 2");
  fireEvent.click(summary);
  expect(slot.getByText("Slot transferred to QA checks").parentElement!.title).toBe("lease-1");
});

test("shows accessible loading state", () => {
  const slot = render(() => new Promise(() => {}));
  expect(slot.getByRole("status", { name: "Loading Slots status…" }).getAttribute("aria-busy")).toBe("true");
});

test.each(["result", "transport"])("shows %s errors without leaking host details", async kind => {
  const slot = render(() => {
    if (kind === "transport") throw new Error("host_laptop unavailable");
    return { ok: false, error: { code: "not-found", message: "host_laptop unavailable" } };
  });
  expect((await slot.findByRole("alert")).textContent).toContain("Unable to refresh status.");
  expect(slot.queryByRole("status")).toBeNull();
  expect(slot.container.innerHTML).not.toContain("host_laptop");
});

test("renders empty pools, queues, activity and missing machine reading", async () => {
  const slot = render(() => ({ ok: true, data: { ...fixture, gates: {}, pools: fixture.pools.map(pool => ({ ...pool, leases: [], queue: [] })), ports: [], audit: [] } }));
  expect(await slot.findByText("Checking… (waiting for the first reading)")).toBeTruthy();
  expect(slot.getByText("All 4 slots free")).toBeTruthy();
  expect(slot.getByText("Slot free")).toBeTruthy();
  expect(slot.getAllByText("Nothing waiting")).toHaveLength(2);
  fireEvent.click(slot.getByText("Recent activity · 0"));
  expect(slot.getByText("No recent activity.")).toBeTruthy();
});

test("handles a missing pool snapshot", async () => {
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [] } }));
  expect(await slot.findByText("No pools available.")).toBeTruthy();
});

test("refreshes via debounced realtime and button, polls as a fallback, preserves stale data and cleans up", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(at + 3_600_000);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const status = vi.fn().mockReturnValue({ ok: true, data: fixture });
  const slot = render(status);
  await act(async () => {});
  await act(async () => { vi.advanceTimersByTime(4000); });
  expect(slot.getByText("Updated 4s ago")).toBeTruthy();
  await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  expect(status).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(250); });
  expect(status).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Refresh" })); });
  expect(status).toHaveBeenCalledTimes(3);
  visibility.mockReturnValue("hidden");
  await act(async () => { vi.advanceTimersByTime(30_000); });
  await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(status).toHaveBeenCalledTimes(3);
  visibility.mockReturnValue("visible");
  status.mockRejectedValueOnce(new Error("Offline"));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(status).toHaveBeenCalledTimes(4);
  expect(slot.getByRole("alert").textContent).toContain("Showing the last successful status.");
  expect(slot.getByText("Run end-to-end suite")).toBeTruthy();
  await act(async () => { vi.advanceTimersByTime(30_000); });
  expect(status).toHaveBeenCalledTimes(5);
  expect(slot.queryByRole("alert")).toBeNull();
  await act(async () => { vi.advanceTimersByTime(5_000); });
  expect(status).toHaveBeenCalledTimes(5);
  await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  slot.lifecycle.unmount();
  await act(async () => { vi.advanceTimersByTime(60_000); document.dispatchEvent(new Event("visibilitychange")); });
  await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(status).toHaveBeenCalledTimes(5);
});

test("the poll is skipped when a refresh completed in the last 10 seconds", async () => {
  vi.useFakeTimers();
  const status = vi.fn().mockReturnValue({ ok: true, data: fixture });
  const slot = render(status);
  await act(async () => {});
  await act(async () => { vi.advanceTimersByTime(25_000); });
  await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  await act(async () => { vi.advanceTimersByTime(250); });
  await act(async () => { vi.advanceTimersByTime(5_000); });
  expect(status).toHaveBeenCalledTimes(2);
});

test("event refreshes stay silent and a burst of events makes one status call", async () => {
  vi.useFakeTimers();
  const status = vi.fn().mockReturnValue({ ok: true, data: fixture });
  const slot = render(status);
  await act(async () => {});
  const button = slot.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
  let resolve!: (value: unknown) => void;
  status.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  for (let i = 0; i < 5; i++) await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  expect(status).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(250); });
  expect(status).toHaveBeenCalledTimes(2);
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-busy")).toBe("false");
  await act(async () => { resolve({ ok: true, data: fixture }); });
  expect(button.getAttribute("aria-busy")).toBe("false");
  expect(status).toHaveBeenCalledTimes(2);
});

test("continuous events still refresh at least once per second", async () => {
  vi.useFakeTimers();
  const status = vi.fn().mockReturnValue({ ok: true, data: fixture });
  const slot = render(status);
  await act(async () => {});
  for (let i = 0; i < 12; i++) {
    await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
    await act(async () => { vi.advanceTimersByTime(100); });
  }
  expect(status.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(status.mock.calls.length).toBeLessThanOrEqual(3);
});

test("realtime received during a request fetches a fresh snapshot when it completes", async () => {
  vi.useFakeTimers();
  let resolve!: (value: unknown) => void;
  const status = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done; })).mockReturnValue({ ok: true, data: fixture });
  const slot = render(status);
  await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  await act(async () => { vi.advanceTimersByTime(250); });
  expect(status).toHaveBeenCalledTimes(1);
  await act(async () => { resolve({ ok: true, data: fixture }); });
  expect(status).toHaveBeenCalledTimes(2);
});

test.each([
  [1, "Slot free", "0 of 1 slot in use"],
  [4, "All 4 slots free", "0 of 4 slots in use"],
  [0, "No slots configured", "0 of 0 slots in use"],
])("uses correct empty-pool and accessible wording for capacity %s", async (capacity, text, label) => {
  const pool = { ...fixture.pools[1], capacity };
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [pool] } }));
  const card = (await slot.findByRole("img", { name: label })).closest<HTMLElement>('[role="region"]')!;
  expect(within(card).getByText(text)).toBeTruthy();
  expect(within(card).getByRole("img", { name: label })).toBeTruthy();
  expect(within(card).getByText("Nothing waiting")).toBeTruthy();
  if (capacity === 0) expect(within(slot.getAllByRole("region", { name: "Local model" })[0]).queryByText("Free")).toBeNull();
});

test.each([1, 2])("uses correct check wording for %s required checks", async gateSamples => {
  const slot = render(() => ({ ok: true, data: { ...fixture,
    hostSettings: { laptop: { ...DEFAULT_SETTINGS, gateSamples } },
    gates: { laptop: { ...fixture.gates.laptop, streak: 0 } },
  } }));
  expect(await slot.findByText(`Checking… (0 of ${gateSamples} ${gateSamples === 1 ? "check" : "checks"})`)).toBeTruthy();
});

test.each([0, 1, 4])("pluralizes capacity activity for %s slots", async capacity => {
  const { eventSentence } = await import("./app");
  expect(eventSentence({ seq: 1, at, type: "capacity", reason: String(capacity) }, fixture))
    .toBe(`Capacity set to ${capacity} ${capacity === 1 ? "slot" : "slots"}`);
});

test("refresh uses the BB ArrowReloadHorizontal icon and stays busy until success or failure", async () => {
  const status = vi.fn().mockReturnValue({ ok: true, data: fixture });
  const slot = render(status);
  await slot.findByText("Run end-to-end suite");
  const button = slot.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
  const icon = button.querySelector('[data-icon="ArrowReloadHorizontal"]')!;
  expect(icon).toBeTruthy();
  expect(icon.getAttribute("data-icon-fallback")).toBe("RotateCcw");
  expect(button.querySelector("svg")).toBeNull();
  for (const fails of [false, true]) {
    let finish!: () => void;
    status.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => fails ? reject(new Error("Offline")) : resolve({ ok: true, data: fixture });
    }));
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(icon.classList.contains("animate-spin")).toBe(true);
    expect(icon.classList.contains("motion-reduce:animate-none")).toBe(true);
    fireEvent.click(button);
    await act(async () => { finish(); });
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-busy")).toBe("false");
    expect(icon.classList.contains("animate-spin")).toBe(false);
  }
  expect(status).toHaveBeenCalledTimes(3);
});

test("keeps summary values compact and shows clamped-setting warnings", async () => {
  const slot = render(() => ({ ok: true, data: { ...fixture,
    settingsWarnings: ["Saved load limit 24 exceeds 18 CPU cores; using 18."] } }));
  expect(await slot.findByText("Load 8.2 · limit 18")).toBeTruthy();
  expect(slot.getByRole("region", { name: "Heavy slots" }).textContent).toContain("1 of 4 in use");
  expect(slot.getByRole("alert").textContent).toBe("Saved load limit 24 exceeds 18 CPU cores; using 18.");
  expect(slot.container.textContent).not.toContain("(auto)");
});

const settingValues = { heavyCapacity: 4, heavyCapacityWithModel: 4, remoteHostsWithModel: "", deviceHosts: "", modelHoldMinutes: 60, localModelCapacity: 1, memFreeMinPct: 20, loadMax: 18, gateSamples: 2,
  gateIntervalSeconds: 15, leaseTtlMinutes: 30, maxEstimateMinutes: 720, heartbeatIntervalMinutes: 10, observerThreadId: "", observerEvents: "warn,expire",
  observerQueueWaitMinutes: 20, observerGateHoldMinutes: 15, portFrom: 41000, portTo: 41099, grantMode: "auto",
  watchPolicy: "warn", watchCores: 3, watchWindowSeconds: 120, idleLeaseMinutes: 30, remoteHosts: "", dockerClockSkewLimitMs: 20, dockerClockResync: "on" };
const form = (values: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ cores: 18, heavyDefault: 4, values, defaults: settingValues, maxima: { localModelCapacity: 16 }, setKeys: [], ...extra });
const pick = async (combobox: HTMLElement, name: string) => {
  fireEvent.keyDown(combobox, { key: "Enter" });
  await act(async () => { fireEvent.keyDown(await within(document.body).findByRole("option", { name }), { key: "Enter" }); });
};

test("settings sections, collapsed summaries, bb selects, bounded steppers, events, picker selection and inline errors", async () => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } },
  });
  const write = vi.fn((input: unknown) => {
    const change = input as { values?: Record<string, unknown>; unset?: string[] };
    if (change.values?.portFrom) return { ok: false, error: { code: "invalid-input", message: "Invalid port range" } };
    return { ok: true, data: form({ ...settingValues, ...change.values }) };
  });
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: {
    settingsRead: () => ({ ok: true, data: form(settingValues) }), settingsWrite: write,
    status: () => ({ ok: true, data: fixture }),
  }, sdk: { threads: { list: async () => [{ id: "manager", title: "Manager session", status: "idle" }] as any,
    get: async () => ({ title: "Manager session" }) as any } } });
  await slot.findByRole("heading", { name: "Slots" });
  expect(slot.getByRole("heading", { name: "Machine check" })).toBeTruthy();
  for (const text of ["Warn · 3 cores for 120 s · idle notice 30 min", "30 min · heartbeat 10 min · longest 12 h", "No observer · 2 of 11 events on", "41000–41099", "Events · 2 of 11 on", "Advanced"])
    expect(slot.getByText(text).closest("details")?.open).toBe(false);
  expect(slot.getByText("Local model capacity (this Mac)")).toBeTruthy();
  expect(slot.getByText("Default 1 · max 16. Zero disables the pool.")).toBeTruthy();
  expect(slot.getAllByText("Grant mode")).toHaveLength(1);
  expect(slot.queryAllByRole("button", { name: /^Reset / })).toEqual([]);
  await pick(slot.getByRole("combobox", { name: "Load watch policy" }), "Off");
  expect(write).toHaveBeenLastCalledWith({ values: { watchPolicy: "off" } });
  await pick(slot.getByRole("combobox", { name: "Grant mode" }), "Manual (manager grants)");
  expect(write).toHaveBeenLastCalledWith({ values: { grantMode: "manual" } });
  write.mockClear();
  const heavy = slot.getByRole("spinbutton", { name: "Heavy jobs capacity" });
  fireEvent.change(heavy, { target: { value: "19" } });
  fireEvent.blur(heavy);
  expect(write).not.toHaveBeenCalled();
  expect((heavy as HTMLInputElement).value).toBe("4");
  await act(async () => { fireEvent.click(slot.getByRole("switch", { name: "Expiry warning" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerEvents: "expire" } });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Choose thread…" })); });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: /Manager session/ })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerThreadId: "manager" } });
  const from = slot.getByRole("spinbutton", { name: "From port" });
  fireEvent.change(from, { target: { value: "42000" } });
  await act(async () => { fireEvent.keyDown(from, { key: "Enter" }); });
  expect(slot.getByRole("alert").textContent).toBe("Invalid port range");
});

test("Reset appears exactly on fields that differ from their default and unsets them", async () => {
  const write = vi.fn(() => ({ ok: true, data: form(changed) }));
  const changed = { ...settingValues, watchCores: 5, leaseTtlMinutes: 45, grantMode: "manual", remoteHosts: "host_a=2" };
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(changed) }), settingsWrite: write, status: () => ({ ok: true, data: fixture }) } });
  await slot.findByRole("heading", { name: "Slots" });
  expect(slot.getAllByRole("button", { name: /^Reset / }).map(button => button.getAttribute("aria-label")))
    .toEqual(["Reset Other machines to default", "Reset Cores threshold to default", "Reset Lease time (minutes) to default", "Reset Grant mode to default"]);
  expect(slot.getByText("Default 30 · a lease lasts the longer of this or its estimate + 15 minutes")).toBeTruthy();
  for (const [name, key] of [["Cores threshold", "watchCores"], ["Grant mode", "grantMode"], ["Other machines", "remoteHosts"]]) {
    await act(async () => { fireEvent.click(slot.getByRole("button", { name: `Reset ${name} to default` })); });
    expect(write).toHaveBeenLastCalledWith({ unset: [key] });
  }
});

test("other machines are picked by name, edited, removed, and unknown ids stay listed", async () => {
  const values = { ...settingValues, remoteHosts: "host_a=2,host_gone=3" };
  const hosts = [{ id: "laptop", name: "This Mac", connected: true }, { id: "host_a", name: "Build box", connected: false }, { id: "host_b", name: "Spare Mac", connected: true }];
  const write = vi.fn(() => ({ ok: true, data: form(values, { hosts }) }));
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(values, { hosts }) }), settingsWrite: write, status: () => ({ ok: true, data: fixture }) } });
  await slot.findByText("Build box");
  expect(slot.getByText("offline")).toBeTruthy();
  expect(slot.getByText("host_gone")).toBeTruthy();
  const add = slot.getByRole("combobox", { name: "Add machine" });
  fireEvent.keyDown(add, { key: "Enter" });
  expect((await within(document.body).findAllByRole("option")).map(option => option.textContent)).toEqual(["Spare Mac"]);
  await act(async () => { fireEvent.keyDown(within(document.body).getByRole("option", { name: "Spare Mac" }), { key: "Enter" }); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=2,host_gone=3,host_b=2" } });
  const capacity = slot.getByRole("spinbutton", { name: "Build box heavy jobs capacity" });
  fireEvent.change(capacity, { target: { value: "5" } });
  await act(async () => { fireEvent.keyDown(capacity, { key: "Enter" }); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=5,host_gone=3" } });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Remove host_gone" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=2" } });
});

test("removing the only other machine unsets the setting", async () => {
  const values = { ...settingValues, remoteHosts: "host_a=2" };
  const write = vi.fn(() => ({ ok: true, data: form(values) }));
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(values) }), settingsWrite: write, status: () => ({ ok: true, data: fixture }) } });
  const remove = await slot.findByRole("button", { name: "Remove host_a" });
  await act(async () => { fireEvent.click(remove); });
  expect(write).toHaveBeenLastCalledWith({ unset: ["remoteHosts"] });
});

function settingsSlot(extra: Record<string, unknown> = {}) {
  const values = { ...settingValues, watchCores: 2 };
  const read = vi.fn(() => ({ ok: true, data: form(values) }));
  const write = vi.fn((input: unknown) => ({ ok: true, data: form({ ...values, ...(input as { values: object }).values }) }));
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: read, settingsWrite: write, status: () => ({ ok: true, data: fixture }), ...extra } });
  return { slot, read, write };
}

test("numeric settings commit once on blur or Enter, not per keystroke", async () => {
  const { slot, write } = settingsSlot();
  const input = (await slot.findByRole("spinbutton", { name: "Window (seconds)" })) as HTMLInputElement;
  for (const text of ["1", "15", "150"]) fireEvent.change(input, { target: { value: text } });
  expect(input.value).toBe("150");
  expect(write).not.toHaveBeenCalled();
  await act(async () => { fireEvent.blur(input); });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenLastCalledWith({ values: { watchWindowSeconds: 150 } });
  await act(async () => { fireEvent.blur(input); });
  expect(write).toHaveBeenCalledTimes(1);
  fireEvent.change(input, { target: { value: "200" } });
  await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith({ values: { watchWindowSeconds: 200 } });
  fireEvent.change(input, { target: { value: "" } });
  await act(async () => { fireEvent.blur(input); });
  expect(write).toHaveBeenCalledTimes(2);
});

test("the settings form does not run the 1 s clock", async () => {
  const interval = vi.spyOn(globalThis, "setInterval");
  const { slot } = settingsSlot();
  await slot.findByRole("heading", { name: "Slots" });
  expect(interval.mock.calls.map(call => call[1])).not.toContain(1000);
});

test("settings refetch is debounced, single-flight and deferred while hidden", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const { slot, read } = settingsSlot();
  await act(async () => {});
  expect(read).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 5; i++) await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(250); });
  expect(read).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("hidden");
  await slot.behavior.emitRealtime(SLOTS_CHANGED, { at });
  await act(async () => { vi.advanceTimersByTime(5000); });
  expect(read).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue("visible");
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(read).toHaveBeenCalledTimes(3);
});

test("Reset to default after typing drops the draft and resets instead of committing it", async () => {
  const { slot, write } = settingsSlot();
  const input = (await slot.findByRole("spinbutton", { name: "Cores threshold" })) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "7" } });
  const reset = slot.getByRole("button", { name: "Reset Cores threshold to default" });
  expect(fireEvent.mouseDown(reset)).toBe(false); // default prevented: the input keeps focus, so no blur-commit
  await act(async () => { fireEvent.click(reset); });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenLastCalledWith({ unset: ["watchCores"] });
  expect(input.value).toBe("2");
});

test("marks a lease past its estimate in amber with the overrun", async () => {
  const lease = { ...fixture.pools[0].leases[0], grantedAt: at - 9_240_000, estMs: 3_600_000, expiresAt: at + 4_440_000 };
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [{ ...fixture.pools[0], leases: [lease, { ...lease, id: "lease-2" , grantedAt: at - 60_000 }] }] } }));
  const [late, onTime] = await slot.findAllByRole("progressbar");
  expect(late.getAttribute("aria-valuetext")).toBe("2h 34m of 1h, over estimate, renews automatically");
  expect(late.firstElementChild!.className).toContain("bg-amber-500");
  expect(slot.getByText("1h 34m over estimate ·").className).toContain("text-amber");
  expect(late.parentElement!.textContent).toContain("2h 34m of 1h · 1h 34m over estimate · renews automatically");
  expect(onTime.getAttribute("aria-valuetext")).toBe("1m of 1h, renews automatically");
  expect(onTime.firstElementChild!.className).not.toContain("bg-amber-500");
});

const remoteHost = (connected: boolean) => ({ ...DEFAULT_SETTINGS, capacities: { heavy: 2, "local-model": 0 }, gated: false, connected });
const machines = (connected: boolean, remoteLeases = 0): StatusView => ({ ...fixture, localHostName: "Work machine",
  hostSettings: { laptop: DEFAULT_SETTINGS, remote: remoteHost(connected) },
  leaseHosts: { laptop: { pools: ["heavy", "local-model"], name: "Work machine" }, remote: { pools: ["heavy"], name: "Build box" } },
  pools: [{ ...fixture.pools[1], device: "GPU-1" }, { hostId: "remote", pool: "heavy", capacity: 2, leases: Array.from({ length: remoteLeases }, (_, i) => ({ ...fixture.pools[0].leases[0], id: `r${i}`, hostId: "remote" })), queue: [] }, ...fixture.pools] });

test("a remote machine with no fresh reading shows no machine-check reason for queued work", async () => {
  const queued = { id: "request-r", hostId: "remote", pool: "heavy", threadId: "normal", job: "Build package", estMs: 60_000, priority: "normal", createdAt: at - 90_000 } as const;
  const view = machines(true);
  const data = { ...view, pools: view.pools.map(p => p.hostId === "remote" ? { ...p, queue: [queued] } : p),
    gates: { ...view.gates, remote: { streak: 0, awayStreak: 0, latest: { memFreePct: 1, load1: 99, passed: false, at: view.at - 61_000 }, lastCountedAt: view.at - 61_000 } } } as StatusView;
  const stale = render(() => ({ ok: true, data }));
  const region = await stale.findByRole("region", { name: "Heavy jobs · Build box" });
  expect(region.textContent).toContain("Next — waiting for a free slot");
  expect(region.textContent).not.toContain("machine check");
});

test("groups pool cards by machine: this Mac, devices, then other hosts", async () => {
  const slot = render(() => ({ ok: true, data: machines(false) }));
  await slot.findByText("This Mac");
  const sections = slot.container.querySelectorAll("section");
  expect(Array.from(sections, section => [section.querySelector("h2")!.textContent, Array.from(section.querySelectorAll("h3"), h => h.textContent)])).toEqual([
    ["This Mac", ["Heavy jobs", "Local model"]],
    ["GPU-1 · local model device (not linked to a machine)", ["Local model"]],
    ["Build box · offline", ["Heavy jobs"]],
  ]);
  expect(slot.getByRole("region", { name: "Heavy jobs · Build box" })).toBeTruthy();
  expect(slot.queryByText(/free heavy slot/)).toBeNull();
});

test.each([
  [true, 0, [], "Build box has 2 free heavy slots. Only runs started with slots-run --spill use them."],
  [true, 1, [], "Build box has 1 free heavy slot. Only runs started with slots-run --spill use them."],
  [true, 2, [], null],
  [false, 0, [], null],
  [true, 0, undefined, null],
])("spill hint for a connected=%s host with %s leases", async (connected, leases, _, hint) => {
  const view = machines(connected, leases);
  const data = _ === undefined ? { ...view, pools: view.pools.map(pool => ({ ...pool, queue: [] })) } : view;
  const slot = render(() => ({ ok: true, data }));
  const pool = await slot.findByRole("region", { name: "Heavy jobs" });
  if (hint) expect(within(pool).getByText(hint)).toBeTruthy();
  else expect(slot.queryByText(/free heavy slot/)).toBeNull();
  expect(within(slot.getByRole("region", { name: "Heavy jobs · Build box" })).queryByText(/free heavy slot/)).toBeNull();
});

const local = ["This Mac", ["Heavy jobs", "Local model"]], device = ["GPU-1 · local model device (not linked to a machine)", ["Local model"]];
test.each([
  ["match", "Build box", "GPU-1 box", [local, device, ["Build box · offline", ["Heavy jobs"]], ["GPU-1 box", ["Heavy jobs"]]]],
  ["no match", "Build box", "GPU-10", [local, device, ["Build box · offline", ["Heavy jobs"]], ["GPU-10", ["Heavy jobs"]]]],
  ["two matching hosts", "GPU-1 Max", "gpu-1", [local, device, ["GPU-1 Max · offline", ["Heavy jobs"]], ["gpu-1", ["Heavy jobs"]]]],
])("an unmapped device stays separate regardless of host name: %s", async (_, remoteName, otherName, expected) => {
  const view = machines(false);
  const data: StatusView = { ...view, hostSettings: { ...view.hostSettings, other: remoteHost(true) },
    leaseHosts: { ...view.leaseHosts, remote: { pools: ["heavy"], name: remoteName }, other: { pools: ["heavy"], name: otherName } },
    pools: [...view.pools, { hostId: "other", pool: "heavy", capacity: 2, leases: [], queue: [] }] };
  const slot = render(() => ({ ok: true, data }));
  await slot.findByText("This Mac");
  expect(Array.from(slot.container.querySelectorAll("section"), section => [section.querySelector("h2")!.textContent, Array.from(section.querySelectorAll("h3"), h => h.textContent)])).toEqual(expected);
  expect(slot.getByRole("region", { name: "Local model · GPU-1" })).toBeTruthy();
  expect(slot.getByRole("region", { name: "Local model · this Mac" })).toBeTruthy();
});


test("a mapped model device joins its configured machine and shows a barrier", async () => {
  const view = machines(true);
  const data: StatusView = { ...view, deviceHosts: { "GPU-1": "remote" }, pools: view.pools.map(p => p.hostId === "remote" ? { ...p, mode: { high: 2, withModel: 0, reason: "model-queued", admitting: false } } : p) };
  const slot = render(() => ({ ok: true, data }));
  const section = (await slot.findByText("Build box")).closest("section")!;
  expect(within(section).getByText("Local model · GPU-1")).toBeTruthy();
  expect(within(section).getByText("No new heavy jobs: local model queued")).toBeTruthy();
  expect(slot.queryByText(/free heavy slot/)).toBeNull();
});

test("each machine's heavy section shows whether the owner is away and why", async () => {
  const view = machines(true);
  const data: StatusView = { ...view, pools: view.pools.map(p => p.pool !== "heavy" ? p : p.hostId === "remote"
    ? { ...p, presence: { away: true, idleMinutes: 23, extra: 2, reason: "no input 23 min" } }
    : { ...p, presence: { away: false, idleMinutes: 0, media: ["audio"], extra: 0, reason: "media playing (audio)" } }) };
  const slot = render(() => ({ ok: true, data }));
  const remote = (await slot.findByText("Build box")).closest("section")!;
  expect(within(remote).getByText("Away 23 min: +2 heavy")).toBeTruthy();
  expect(within(slot.getByText("This Mac").closest("section")!).getByText("Present: media playing (audio)")).toBeTruthy();
});

test("summary tiles add up every machine that can take work and every model device", async () => {
  const view = machines(true, 2);
  const lease = { ...fixture.pools[0].leases[0], id: "m1", pool: "local-model", device: "GPU-1" } as const;
  const data: StatusView = { ...view, pools: view.pools.map(p => p.device === "GPU-1" ? { ...p, leases: [lease] } : p) };
  const slot = render(() => ({ ok: true, data }));
  await slot.findByText("Build box");
  expect(slot.getByRole("region", { name: "Heavy slots" }).textContent).toBe("Heavy slots3 of 6 in use2 waitingThis Mac 1/4 · Build box 2/2");
  expect(slot.getByRole("region", { name: "Local model" }).textContent).toBe("Local model1 of 2 in useQA checks · GPU-1");
});

test("an offline machine is not counted in the heavy tile, but its queued request still waits", async () => {
  const view = machines(false, 2);
  const queued = { id: "request-r", hostId: "remote", pool: "heavy", threadId: "normal", job: "Build package", estMs: 60_000, priority: "normal", createdAt: at - 90_000 } as const;
  const data: StatusView = { ...view, pools: view.pools.map(p => p.hostId === "remote" ? { ...p, queue: [queued] } : p) };
  const slot = render(() => ({ ok: true, data }));
  await slot.findByText("Build box · offline");
  expect(slot.getByRole("region", { name: "Heavy slots" }).textContent).toBe("Heavy slots1 of 4 in use3 waiting");
});

test("shows why each heavy lease runs where it does and the last 24 h share per machine", async () => {
  const heavy = fixture.pools[0];
  const lease = { ...heavy.leases[0], placement: "local" as const, placeReason: "flag" as const, preferHost: "host_example",
    uses: [{ id: "use-1", threadId: "holder", startedAt: at, expiresAt: at + 60_000, placeReason: "flag" as const }, { id: "use-2", threadId: "holder", startedAt: at, expiresAt: at + 60_000, placeReason: "held-lease" as const }] };
  // The current setting names another machine: every label must use the host recorded with the runs.
  const view: StatusView = { ...fixture, hostSettings: { laptop: { ...DEFAULT_SETTINGS, preferHost: "host_other" } as StatusView["hostSettings"][string] },
    leaseHosts: { laptop: { pools: ["heavy"], name: null }, host_example: { pools: ["heavy"], name: "Studio" } },
    pools: [{ ...heavy, leases: [lease] }, ...fixture.pools.slice(1)],
    audit: [...fixture.audit,
      { seq: 4, at, type: "grant", hostId: "laptop", threadId: "holder", pool: "heavy", leaseId: "lease-1" },
      { seq: 5, at, type: "place", hostId: "laptop", threadId: "holder", pool: "heavy", leaseId: "lease-1", placement: "local", placeReason: "flag", preferHost: "host_example", avoidable: true, useId: "use-1" },
      { seq: 6, at: at - 1000, type: "grant", hostId: "laptop", threadId: "urgent", pool: "local-model", leaseId: "lease-m" }],
    placementDay: { since: at - 86_400_000, until: at + 1, total: 4, avoidable: 2, preferHost: "host_example", hosts: { laptop: 3, host_example: 1 }, reasons: { flag: 2, "docker-clock": 1, preferred: 1 },
      byHost: { laptop: { flag: 2, "docker-clock": 1 }, host_example: { preferred: 1 } } } };
  const slot = render(() => ({ ok: true, data: view }));
  expect(await slot.findByText("Why here: asked to run here (slots-run --local) · +1 run: ran in a slot its thread already held here")).toBeTruthy();
  const day = await slot.findByRole("region", { name: "Heavy work in the last 24 hours" });
  expect(day.textContent).toContain("This Mac3 runs · 75%");
  expect(day.textContent).toContain("Studio1 run · 25%");
  expect(within(day).getByRole("img", { name: "75% of heavy runs" })).toBeTruthy();
  expect(within(day).getByText("Why 3 runs ran on This Mac")).toBeTruthy();
  expect(within(day).getByRole("list", { name: "Why runs ran on This Mac" }).textContent).toBe("2asked to run here (slots-run --local)1Studio's Docker clock was off or could not be checked");
  expect(within(day).queryByRole("list", { name: "Why runs ran on Studio" })).toBeNull();
  expect(day.textContent).toContain("2 of them could have run on Studio: it had a free slot at the time.");
  fireEvent.click(slot.getByText(/^Recent activity/));
  expect(slot.getByText("QA checks started heavy work on This Mac: asked to run here (slots-run --local) · Studio had a free slot")).toBeTruthy();
  expect(slot.queryByText("QA checks got a heavy slot")).toBeNull();
  expect(slot.getByText("Browser tests got a local model slot")).toBeTruthy();
  cleanup();
  // Zero avoidable is a count: busy, offline and project-local runs are not avoidable, yet nothing says they had to stay.
  const zero = render(() => ({ ok: true, data: { ...view, placementDay: { ...view.placementDay!, avoidable: 0, hosts: { laptop: 3, host_example: 1 },
    reasons: { "prefer-busy": 1, "prefer-offline": 1, project: 1, preferred: 1 }, byHost: { laptop: { "prefer-busy": 1, "prefer-offline": 1, project: 1 }, host_example: { preferred: 1 } } } } }));
  const zeroDay = await zero.findByRole("region", { name: "Heavy work in the last 24 hours" });
  expect(within(zeroDay).getByRole("list", { name: "Why runs ran on This Mac" }).textContent).toBe("1Studio could not take it at the time1Studio was offline1its project is set to run here");
  expect(zeroDay.textContent).toContain("None of them were counted as avoidable.");
  expect(zeroDay.textContent).not.toContain("could have run");
  cleanup();
  const remoteOnly = render(() => ({ ok: true, data: { ...view, placementDay: { ...view.placementDay!, total: 1, avoidable: 0, hosts: { host_example: 1 }, reasons: { preferred: 1 }, byHost: { host_example: { preferred: 1 } } } } }));
  const remoteDay = await remoteOnly.findByRole("region", { name: "Heavy work in the last 24 hours" });
  expect(remoteDay.textContent).not.toContain("Why");
  expect(remoteDay.textContent).not.toContain("avoidable");
  cleanup();
  // The preferred machine changed within the window: neutral words, no name.
  const { preferHost: _recorded, ...mixed } = view.placementDay!;
  const changed = render(() => ({ ok: true, data: { ...view, placementDay: mixed } }));
  const changedDay = await changed.findByRole("region", { name: "Heavy work in the last 24 hours" });
  expect(within(changedDay).getByRole("list", { name: "Why runs ran on This Mac" }).textContent).toBe("2asked to run here (slots-run --local)1the preferred machine's Docker clock was off or could not be checked");
  expect(changedDay.textContent).toContain("2 of them could have run on the preferred machine: it had a free slot at the time.");
  cleanup();
  // No preferred machine at all: nothing was avoidable, and the count still reads true.
  const unset = render(() => ({ ok: true, data: { ...view, placementDay: { ...mixed, avoidable: 0, total: 2, hosts: { laptop: 2 }, reasons: { "no-prefer": 2 }, byHost: { laptop: { "no-prefer": 2 } } } } }));
  const unsetDay = await unset.findByRole("region", { name: "Heavy work in the last 24 hours" });
  expect(within(unsetDay).getByRole("list", { name: "Why runs ran on This Mac" }).textContent).toBe("2no preferred machine is set up");
  expect(unsetDay.textContent).toContain("None of them were counted as avoidable.");
  cleanup();
  const none = render(() => ({ ok: true, data: { ...view, placementDay: { ...view.placementDay!, total: 0, hosts: {}, reasons: {}, byHost: {}, avoidable: 0 } } }));
  expect(await none.findByText("No heavy runs in the last 24 hours.")).toBeTruthy();
});
