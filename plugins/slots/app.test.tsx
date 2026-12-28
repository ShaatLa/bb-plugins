// @vitest-environment jsdom
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { DEFAULT_SETTINGS, SLOTS_CHANGED, type AuditEvent, type StatusView } from "./contract";
import type { DockerHostView } from "./docker-health";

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
        { id: "request-2", hostId: "laptop", pool: "heavy", threadId: "urgent", job: "Browser tests", estMs: 600_000, priority: "urgent", createdAt: at - 30_000 },
        { id: "request-3", hostId: "laptop", pool: "heavy", threadId: "normal", job: "Build package", estMs: 600_000, priority: "normal", createdAt: at - 90_000 },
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
  expect(slot.getAllByRole("region")).toHaveLength(4); // 3 tiles + the heavy pool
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
  const details = within(pool).getByText("Job details").closest("details")!;
  expect(details.open).toBe(false);
  details.open = true;
  fireEvent.click(within(details).getByRole("button", { name: "Manager" }));
  expect(slot.inspection.navigateCalls).toContainEqual(expect.objectContaining({ method: "toThread", threadId: "owner" }));
  const queue = within(pool).getByRole("list", { name: "Heavy jobs queue" });
  expect(within(queue).getAllByRole("listitem").map(item => item.textContent)).toEqual([
    expect.stringContaining("#1Browser testsurgentBrowser testsEstimate 10m · waiting 30s"),
    expect.stringContaining("#2Build agentBuild packageEstimate 10m · waiting 1m"),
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
  expect(await slot.findByText(grantMode === "manual" ? "Waiting for the manager to start it" : "Next — waiting for a free slot")).toBeTruthy();
});

test("shows a request's own reason instead of the generic queue line", async () => {
  const [heavy, ...others] = fixture.pools;
  const blocked = "Missing tool playwright on laptop: not listed for it in the machineTools setting";
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [{ ...heavy!, queue: [{ ...heavy!.queue[0]!, blocked }] }, ...others] } }));
  expect(await slot.findByText(blocked)).toBeTruthy();
  expect(slot.queryByText(/^Next —/)).toBeNull();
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

test("human activity is collapsed by default, newest first, capped at 15 and without bookkeeping", async () => {
  const runs = Array.from({ length: 20 }, (_, seq) => ({ seq, at: at - (20 - seq) * 1000, type: "place" as const, threadId: "holder", hostId: "laptop", pool: "heavy" as const, placeReason: "flag" as const }));
  const slot = render(() => ({ ok: true, data: { ...fixture, audit: [...runs, { seq: 20, at, type: "capacity", reason: "3", hostId: "laptop" }] } }));
  const summary = await slot.findByText("Recent activity · 15");
  const details = summary.closest("details")!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  const rows = within(details).getAllByRole("listitem");
  expect(rows).toHaveLength(15);
  expect(rows[0].textContent).toBe("QA checksRan on this Mac: it asked to stay here1s ago");
  expect(rows[14].textContent).toContain("15s ago");
  expect(slot.container.innerHTML).not.toContain("laptop");
});

test("formats activity lines and compact durations", async () => {
  const { duration, activityLine } = await import("./app");
  for (const [ms, text] of [[45000, "45s"], [2100000, "35m"], [4800000, "1h 20m"], [3600000, "1h"], [-1000, "0s"]] as const) expect(duration(ms)).toBe(text);
  const view: StatusView = { ...fixture, leaseHosts: { laptop: { pools: ["heavy"], name: null }, host_example: { pools: ["heavy"], name: "Studio" } } };
  const base = { at, seq: 1, threadId: "holder", hostId: "laptop", pool: "heavy" as const, leaseId: "lease-secret", requestId: "request-2" };
  const line = (event: Partial<AuditEvent>) => activityLine({ ...base, type: "place", ...event } as AuditEvent, view);
  expect(line({ hostId: "host_example", placeReason: "preferred" })).toEqual({ who: "QA checks", text: "Ran on Studio" });
  for (const [placeReason, cause] of [
    ["flag", "it asked to stay here"], ["direct", "it was started in a way that can only run here"], ["not-git", "it was started outside a git project"],
    ["outside-path", "it uses files outside its project folder"], ["setup-failed", "it could not be started on Studio"], ["docker-clock", "Studio's clock was off"],
    ["held-lease", "it joined work already running here"], ["needs", "Studio lacks a tool it needs"], ["project", "its project is set to run here"],
    ["prefer-busy", "Studio was busy"], ["prefer-offline", "Studio was offline"], ["no-prefer", "no other machine is set up to take it"],
  ] as const) expect(line({ placeReason, preferHost: "host_example" })).toEqual({ who: "QA checks", text: `Ran on this Mac: ${cause}` });
  expect(line({ placeReason: "flag", preferHost: "host_example", avoidable: true })?.text).toBe("Ran on this Mac, though Studio had room: it asked to stay here");
  expect(line({ placeReason: "docker-clock", avoidable: true })?.text).toBe("Ran on this Mac, though the preferred machine had room: the preferred machine's clock was off");
  expect(line({ placeReason: "preferred" })?.text).toBe("Ran on this Mac");
  expect(line({})?.text).toBe("Ran on this Mac");
  expect(line({ threadId: undefined, placeReason: "flag" })?.who).toBe("A session");
  for (const [type, text] of [
    ["warn", "QA checks stopped checking in; its place for heavy work will be freed soon"],
    ["expire", "QA checks stopped checking in, so its place for heavy work was freed"],
    ["revoke", "QA checks's place for heavy work was taken back by the manager"],
    ["unleased-load", "This Mac is busy with heavy work that nobody booked"],
  ] as const) expect(line({ type })).toEqual({ text, warn: true });
  expect(line({ type: "idle-lease", threadId: undefined })?.text).toBe("A session is holding a place for heavy work without using it");
  expect(line({ type: "warn", pool: "local-model" })?.text).toBe("QA checks stopped checking in; its place for the local model will be freed soon");
  // Records of the notices removed in 0.50.0 give no line.
  for (const type of ["queue-wait", "gate-hold"] as const) expect(line({ type })).toBeUndefined();
  for (const [result, text] of [["still-skewed", "Studio's clock is still off after a fix"], ["failed", "Studio's clock could not be fixed"],
    ["unconfirmed", "Studio takes no heavy work until its clock fix is confirmed"], ["released", "Studio takes heavy work again after a clock check"]] as const)
    expect(line({ type: "clock-resync", hostId: "host_example", clock: { result } })).toEqual({ text, warn: true });
  for (const result of ["in-range", "synced", "skipped", "confirmed"] as const) expect(line({ type: "clock-resync", clock: { result } })).toBeUndefined();
  for (const type of ["request", "grant", "release", "transfer", "prioritize", "capacity", "port", "port-release", "use-expired", "use-dropped", "unclaimed", "observer", "avoidable-local", "placement-digest", "gate"] as const)
    expect(line({ type, reason: "3" })).toBeUndefined();
  const slot = render(() => ({ ok: true, data: { ...view, audit: [...fixture.audit,
    { ...base, seq: 4, at: at - 5000, type: "place", hostId: "host_example", placeReason: "preferred", useId: "use-r" },
    { ...base, seq: 5, at: at - 2000, type: "place", placeReason: "setup-failed", preferHost: "host_example", useId: "use-l", retryOf: "use-r" }] } }));
  fireEvent.click(await slot.findByText("Recent activity · 1"));
  expect(slot.getByText("Ran on this Mac: it could not be started on Studio")).toBeTruthy();
  expect(slot.queryByText("Ran on Studio")).toBeNull();
});

test.each([
  ["model-running", 3, "Local model running · 1 of 3 (normally 5)"],
  ["hold-expired", 5, "Local model running over 60 min: back to 5 heavy jobs"],
] as const)("explains a local-model mode in plain words (%s)", async (reason, capacity, text) => {
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [{ ...fixture.pools[0], capacity, mode: { high: 5, withModel: 3, reason, admitting: true } }, ...fixture.pools.slice(1)] } }));
  expect(await slot.findByText(text)).toBeTruthy();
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
  expect(slot.getByText("Free")).toBeTruthy();
  expect(slot.queryByText("Slot free")).toBeNull();
  fireEvent.click(slot.getByText("Recent activity · 0"));
  expect(slot.getByText("No recent activity.")).toBeTruthy();
});

test("handles a missing pool snapshot", async () => {
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [] } }));
  expect(await slot.findByText("No machines to show.")).toBeTruthy();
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
  const pool = { ...fixture.pools[0], capacity, leases: [], queue: [] };
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [pool] } }));
  const card = (await slot.findByRole("img", { name: label })).closest<HTMLElement>('[role="region"]')!;
  expect(within(card).getByText(text)).toBeTruthy();
  expect(within(card).getByRole("img", { name: label })).toBeTruthy();
  expect(within(card).queryByText("Nothing waiting")).toBeNull();
});

test.each([1, 2])("uses correct check wording for %s required checks", async gateSamples => {
  const slot = render(() => ({ ok: true, data: { ...fixture,
    hostSettings: { laptop: { ...DEFAULT_SETTINGS, gateSamples } },
    gates: { laptop: { ...fixture.gates.laptop, streak: 0 } },
  } }));
  expect(await slot.findByText(`Checking… (0 of ${gateSamples} ${gateSamples === 1 ? "check" : "checks"})`)).toBeTruthy();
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

const settingValues = { heavyCapacity: 4, heavyCapacityWithModel: 4, remoteHostsWithModel: "", deviceHosts: "", modelHoldMinutes: 60, localModelCapacity: 1, serviceCapacity: 8, memFreeMinPct: 20, diskFreeMinGb: 20, loadMax: 18, gateSamples: 2,
  gateIntervalSeconds: 15, leaseTtlMinutes: 30, maxEstimateMinutes: 720, heartbeatIntervalMinutes: 10, observerThreadId: "", observerEvents: "warn,expire",
  portFrom: 41000, portTo: 41099, grantMode: "auto",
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
  }, sdk: { projects: { list: async () => [{ id: "proj_a", name: "Project A", updatedAt: 1 }] as any, get: async () => ({ name: "Project A" }) as any },
    threads: { list: async () => [{ id: "manager", projectId: "proj_a", title: "Manager session", status: "idle", deletedAt: null, archivedAt: null, visibility: "visible" }] as any,
    get: async () => ({ title: "Manager session", projectId: "proj_a" }) as any } } });
  await slot.findByRole("heading", { name: "Machine" });
  expect(slot.getAllByRole("heading").map(heading => heading.textContent?.trim()).filter(text => ["Machine", "Shared limits", "Observer and notifications", "Leases", "Advanced"].includes(text ?? "")))
    .toEqual(["Machine", "Shared limits", "Observer and notifications", "Leases", "Advanced"]);
  expect(slot.getByText("No observer · 2 of 10 events on").closest("details")?.open).toBe(true);
  for (const text of ["Load watch warn · Docker resync on · ports 41000–41099", "Load watch · Warn · 3 cores for 120 s · idle notice 30 min", "Dev-server ports · 41000–41099", "Events · 2 of 10 on"])
    expect(slot.getByText(text).closest("details")?.open).toBe(false);
  expect(slot.getByText("Local model capacity")).toBeTruthy();
  expect(slot.getByText("Default 1 · Local model runs on this Mac. max 16. Zero disables the pool.")).toBeTruthy();
  expect(slot.getAllByText("Grant mode")).toHaveLength(1);
  expect(slot.queryAllByRole("button", { name: /^Reset / })).toEqual([]);
  await pick(slot.getByRole("combobox", { name: "Load watch policy" }), "Off");
  expect(write).toHaveBeenLastCalledWith({ values: { watchPolicy: "off" } });
  await pick(slot.getByRole("combobox", { name: "Grant mode" }), "Manual (manager grants)");
  expect(write).toHaveBeenLastCalledWith({ values: { grantMode: "manual" } });
  write.mockClear();
  const heavy = slot.getByRole("textbox", { name: "Heavy jobs capacity" });
  fireEvent.change(heavy, { target: { value: "19" } });
  fireEvent.blur(heavy);
  expect(write).not.toHaveBeenCalled();
  // A bad number stays in the field with its error at the field; it is not reset and not written.
  expect((heavy as HTMLInputElement).value).toBe("19");
  expect(heavy.getAttribute("aria-invalid")).toBe("true");
  expect(document.getElementById(heavy.getAttribute("aria-describedby")!)!.textContent).toBe("Enter a whole number from 0 to 18.");
  fireEvent.change(heavy, { target: { value: "4" } });
  expect(heavy.getAttribute("aria-invalid")).toBeNull();
  await act(async () => { fireEvent.click(slot.getByRole("switch", { name: "Expiry warning" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerEvents: "expire" } });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Choose thread…" })); });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: /Manager session/ })); });
  expect(write).toHaveBeenLastCalledWith({ values: { observerThreadId: "manager" } });
  const from = slot.getByRole("textbox", { name: "From port" });
  fireEvent.change(from, { target: { value: "42000" } });
  await act(async () => { fireEvent.keyDown(from, { key: "Enter" }); });
  // The refusal shows at the field that wrote, the draft stays, and nothing shows at the top of the page.
  expect(from.getAttribute("aria-invalid")).toBe("true");
  expect((from as HTMLInputElement).value).toBe("42000");
  expect(document.getElementById(from.getAttribute("aria-describedby")!)!.textContent).toBe("Invalid port range");
  expect(slot.getAllByRole("alert").map(alert => alert.textContent)).toEqual(["Invalid port range"]);
});

test("Reset appears exactly on fields that differ from their default and unsets them", async () => {
  const write = vi.fn(() => ({ ok: true, data: form(changed) }));
  const changed = { ...settingValues, watchCores: 5, leaseTtlMinutes: 45, grantMode: "manual", remoteHosts: "host_a=2" };
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(changed) }), settingsWrite: write, status: () => ({ ok: true, data: fixture }) } });
  await slot.findByRole("heading", { name: "Machine" });
  expect(slot.getAllByRole("button", { name: /^Reset / }).map(button => button.getAttribute("aria-label")))
    .toEqual(["Reset Other machines to default", "Reset Lease time (minutes) to default", "Reset Grant mode to default", "Reset Cores threshold to default"]);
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
  await slot.findByRole("combobox", { name: "Machine" });
  await slot.findByText(/This Mac now 4\d% free/);
  const add = slot.getByRole("combobox", { name: "Add machine" });
  fireEvent.keyDown(add, { key: "Enter" });
  expect((await within(document.body).findAllByRole("option")).map(option => option.textContent)).toEqual(["Spare Mac"]);
  await act(async () => { fireEvent.keyDown(within(document.body).getByRole("option", { name: "Spare Mac" }), { key: "Enter" }); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=2,host_gone=3,host_b=2" } });
  // The selector lists This Mac, each machine (offline marked, an unknown id by its id).
  fireEvent.keyDown(slot.getByRole("combobox", { name: "Machine" }), { key: "Enter" });
  expect((await within(document.body).findAllByRole("option")).map(option => option.textContent)).toEqual(["This Mac", "Build box · offline", "host_gone"]);
  await act(async () => { fireEvent.keyDown(within(document.body).getByRole("option", { name: "Build box · offline" }), { key: "Enter" }); });
  const capacity = slot.getByRole("textbox", { name: "Heavy jobs capacity" });
  fireEvent.change(capacity, { target: { value: "5" } });
  await act(async () => { fireEvent.keyDown(capacity, { key: "Enter" }); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=5,host_gone=3" } });
  fireEvent.keyDown(slot.getByRole("combobox", { name: "Machine" }), { key: "Enter" });
  await act(async () => { fireEvent.keyDown(await within(document.body).findByRole("option", { name: "host_gone" }), { key: "Enter" }); });
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Remove machine" })); });
  expect(write).toHaveBeenLastCalledWith({ values: { remoteHosts: "host_a=2" } });
});

test("removing the only other machine unsets the setting", async () => {
  const values = { ...settingValues, remoteHosts: "host_a=2" };
  const write = vi.fn(() => ({ ok: true, data: form(values) }));
  const slot = renderSlot(app.settingsSections[0], {}, { rpc: { settingsRead: () => ({ ok: true, data: form(values) }), settingsWrite: write, status: () => ({ ok: true, data: fixture }) } });
  await pick(await slot.findByRole("combobox", { name: "Machine" }), "host_a");
  await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Remove machine" })); });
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
  const input = (await slot.findByRole("textbox", { name: "Window (seconds)" })) as HTMLInputElement;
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
  await slot.findByRole("heading", { name: "Machine" });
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
  const input = (await slot.findByRole("textbox", { name: "Cores threshold" })) as HTMLInputElement;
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
const switchMachine = async (slot: ReturnType<typeof render>, name: string) => {
  fireEvent.click(await slot.findByRole("button", { name }));
};

test("a remote machine with no fresh reading shows no machine-check reason for queued work", async () => {
  const queued = { id: "request-r", hostId: "remote", pool: "heavy", threadId: "normal", job: "Build package", estMs: 600_000, priority: "normal", createdAt: at - 90_000 } as const;
  const view = machines(true);
  const data = { ...view, pools: view.pools.map(p => p.hostId === "remote" ? { ...p, queue: [queued] } : p),
    gates: { ...view.gates, remote: { streak: 0, awayStreak: 0, latest: { memFreePct: 1, load1: 99, passed: false, at: view.at - 61_000 }, lastCountedAt: view.at - 61_000 } } } as StatusView;
  const stale = render(() => ({ ok: true, data }));
  await switchMachine(stale, "Build box");
  const region = await stale.findByRole("region", { name: "Heavy jobs · Build box" });
  expect(region.textContent).toContain("Next — waiting for a free slot");
  expect(region.textContent).not.toContain("machine check");
});

test("switches between this Mac, unlinked devices, and other hosts, one at a time", async () => {
  const slot = render(() => ({ ok: true, data: machines(false) }));
  const controls = await slot.findByRole("group", { name: "Machines" });
  expect(within(controls).getAllByRole("button").map(button => button.textContent)).toEqual(["This Mac", "GPU-1 · unlinked", "Build box · offline"]);
  expect(within(controls).getByRole("button", { name: "This Mac", pressed: true })).toBeTruthy();
  expect(slot.getByRole("region", { name: "Heavy jobs" })).toBeTruthy();
  expect(slot.queryByRole("region", { name: "Heavy jobs · Build box" })).toBeNull();
  await switchMachine(slot, "Build box · offline");
  expect(slot.queryByRole("region", { name: "Heavy jobs" })).toBeNull();
  expect(slot.getByRole("region", { name: "Heavy jobs · Build box" })).toBeTruthy();
  expect(slot.queryByText(/free heavy slot/)).toBeNull();
});

test.each([
  [true, 0, [], "Build box has 2 free heavy slots, but the jobs waiting here can only run on this Mac."],
  [true, 1, [], "Build box has 1 free heavy slot, but the jobs waiting here can only run on this Mac."],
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
  await switchMachine(slot, connected ? "Build box" : "Build box · offline");
  expect(within(slot.getByRole("region", { name: "Heavy jobs · Build box" })).queryByText(/free heavy slot/)).toBeNull();
});

const local = ["This Mac", ["Heavy jobs", "Local model"]] as const, device = ["GPU-1 · unlinked", ["Local model"]] as const;
test.each([
  ["match", "Build box", "GPU-1 box", [local, device, ["Build box · offline", ["Heavy jobs"]], ["GPU-1 box", ["Heavy jobs"]]]],
  ["no match", "Build box", "GPU-10", [local, device, ["Build box · offline", ["Heavy jobs"]], ["GPU-10", ["Heavy jobs"]]]],
  ["two matching hosts", "GPU-1 Max", "gpu-1", [local, device, ["GPU-1 Max · offline", ["Heavy jobs"]], ["gpu-1", ["Heavy jobs"]]]],
] as const)("an unmapped device stays separate regardless of host name: %s", async (_, remoteName, otherName, expected) => {
  const view = machines(false);
  const data: StatusView = { ...view, hostSettings: { ...view.hostSettings, other: remoteHost(true) },
    leaseHosts: { ...view.leaseHosts, remote: { pools: ["heavy"], name: remoteName }, other: { pools: ["heavy"], name: otherName } },
    pools: [...view.pools, { hostId: "other", pool: "heavy", capacity: 2, leases: [], queue: [] }] };
  const slot = render(() => ({ ok: true, data }));
  const controls = await slot.findByRole("group", { name: "Machines" });
  expect(slot.getByRole("region", { name: "Local model · this Mac" })).toBeTruthy();
  expect(within(controls).getAllByRole("button").map(button => button.textContent)).toEqual(expected.map(([name]) => name));
  for (const [name, headings] of expected) {
    await switchMachine(slot, name);
    expect(Array.from(slot.container.querySelectorAll("section h3"), h => h.textContent)).toEqual(headings);
  }
  await switchMachine(slot, device[0]);
  expect(slot.getByRole("region", { name: "Local model · GPU-1" })).toBeTruthy();
});


test("a mapped model device joins its configured machine and shows a barrier", async () => {
  const view = machines(true);
  const data: StatusView = { ...view, deviceHosts: { "GPU-1": "remote" }, pools: view.pools.map(p => p.hostId === "remote" ? { ...p, mode: { high: 2, withModel: 0, reason: "model-queued", admitting: false } } : p) };
  const slot = render(() => ({ ok: true, data }));
  await switchMachine(slot, "Build box");
  const section = slot.container.querySelector("section")!;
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
  expect(await slot.findByText("Present: media playing (audio)")).toBeTruthy();
  await switchMachine(slot, "Build box");
  const remote = slot.container.querySelector("section")!;
  expect(within(remote).getByText("Away 23 min: 4 slots instead of 2")).toBeTruthy();
});

const fiveJobs = (away: boolean): StatusView => ({ ...fixture, pools: fixture.pools.map(p => p.pool !== "heavy" ? p : { ...p, queue: [],
  leases: Array.from({ length: 5 }, (_, i) => ({ ...p.leases[0], id: `l${i}`, ...(i === 4 ? { away: true as const } : {}) })),
  presence: away ? { away, idleMinutes: 40, extra: 1, reason: "no input 40 min" } : { away, idleMinutes: 0, extra: 0, reason: "recent input" } }) });
const overLine = "Over the limit: the extra jobs started while you were away and will finish on their own";

test("an away slot counts as available in the tile and the machine card", async () => {
  const slot = render(() => ({ ok: true, data: fiveJobs(true) }));
  expect((await slot.findByRole("region", { name: "Heavy slots" })).textContent).toContain("5 of 5 in use");
  const pool = slot.getByRole("region", { name: "Heavy jobs" });
  expect(within(pool).getByRole("img", { name: "5 of 5 slots in use" }).children).toHaveLength(5);
  expect(pool.textContent).toContain("5 of 5 in use");
  expect(within(pool).getByText("Away 40 min: 5 slots instead of 4")).toBeTruthy();
  expect(slot.queryByText(overLine)).toBeNull();
});

test("after the owner returns, jobs above the limit are shown with their reason", async () => {
  const slot = render(() => ({ ok: true, data: fiveJobs(false) }));
  const tile = await slot.findByRole("region", { name: "Heavy slots" });
  expect(tile.textContent).toContain("5 of 4 in use");
  expect(within(tile).getByText(overLine)).toBeTruthy();
  expect(within(slot.getByRole("region", { name: "Heavy jobs" })).getByText(overLine)).toBeTruthy();
});

test("each machine's heavy section shows its Docker health with every unknown part named, and nothing while the feature is unused", async () => {
  const view = machines(true);
  const unused: DockerHostView = { hostId: "laptop", remote: false, requested: "off", mode: "off", holding: false, reasons: [], checkedAt: null, note: null, delivery: null,
    files: { state: "unknown", code: "disabled", lastAt: null }, containers: { state: "unknown", code: "disabled", lastAt: null } };
  const quiet = render(() => ({ ok: true, data: { ...view, dockerHosts: [unused, { ...unused, hostId: "remote", remote: true }] } }));
  await quiet.findByRole("button", { name: "Build box" });
  expect(quiet.queryByText(/Docker health/)).toBeNull();
  quiet.unmount();
  const data: StatusView = { ...view, dockerHosts: [unused, { ...unused, hostId: "remote", remote: true, requested: "observe", mode: "observe",
    files: { state: "known", value: { used: 5, limit: 100 }, at: 1 }, containers: { state: "unknown", code: "cli-missing", lastAt: null } }] };
  const slot = render(() => ({ ok: true, data }));
  expect(await slot.findByText("Docker health · not closing this machine · check mode off · files unknown (disabled) · test containers unknown (disabled)")).toBeTruthy();
  await switchMachine(slot, "Build box");
  expect(await slot.findByText("Docker health · not closing this machine · check mode observe · files 5/100 · test containers unknown (cli-missing) · Container inventory unknown does not by itself hold heavy runs")).toBeTruthy();
});

test("summary tiles add up every machine that can take work and every model device", async () => {
  const view = machines(true, 2);
  const lease = { ...fixture.pools[0].leases[0], id: "m1", pool: "local-model", device: "GPU-1" } as const;
  const data: StatusView = { ...view, pools: view.pools.map(p => p.device === "GPU-1" ? { ...p, leases: [lease] } : p) };
  const slot = render(() => ({ ok: true, data }));
  await slot.findByRole("button", { name: "Build box" });
  expect(slot.getByRole("region", { name: "Heavy slots" }).textContent).toBe("Heavy slots3 of 6 in use2 waitingThis Mac · 1/4 in useBuild box · 2/2 in use");
  expect(slot.getByRole("region", { name: "Local model" }).textContent).toBe("Local model1 of 2 in useQA checks · GPU-1");
});

test("an offline machine is not counted in the heavy tile, but its queued request still waits", async () => {
  const view = machines(false, 2);
  const queued = { id: "request-r", hostId: "remote", pool: "heavy", threadId: "normal", job: "Build package", estMs: 600_000, priority: "normal", createdAt: at - 90_000 } as const;
  const data: StatusView = { ...view, pools: view.pools.map(p => p.hostId === "remote" ? { ...p, queue: [queued] } : p) };
  const slot = render(() => ({ ok: true, data }));
  await slot.findByRole("button", { name: "Build box · offline" });
  expect(slot.getByRole("region", { name: "Heavy slots" }).textContent).toBe("Heavy slots1 of 4 in use3 waiting");
});

test("shows why each heavy job runs here, the last 24 h share per machine and no internal terms", async () => {
  const heavy = fixture.pools[0];
  const use = (id: string, threadId: string, startedAt: number, placeReason: "flag" | "held-lease" | "preferred") => ({ id, threadId, startedAt, expiresAt: at + 60_000, placeReason });
  // A long-lived shared job: its runs started hours apart for different reasons, and their `place` events left the activity long ago.
  const shared = { ...heavy.leases[0], grantedAt: at - 3 * 3_600_000, autoRelease: true, placement: "local" as const, placeReason: "flag" as const, preferHost: "host_example",
    uses: [use("use-1", "holder", at - 2 * 3_600_000, "flag"), use("use-2", "owner", at - 180_000, "held-lease")] };
  const single = { ...heavy.leases[0], id: "lease-2", job: "Lint", autoRelease: true, placeReason: "flag" as const, uses: [use("use-3", "holder", at, "flag")] };
  const plain = { ...heavy.leases[0], id: "lease-3", job: "Plain job", placeReason: "direct" as const, uses: [use("use-4", "normal", at - 60_000, "held-lease")] };
  const sent = { ...heavy.leases[0], id: "lease-4", job: "Sent job", placeReason: "preferred" as const };
  const remote = { ...heavy.leases[0], id: "lease-5", job: "Remote job", hostId: "host_example", placeReason: "flag" as const };
  const grace = { ...heavy.leases[0], id: "lease-6", job: "Finished job", autoRelease: true, placeReason: "flag" as const, uses: [] };
  const view: StatusView = { ...fixture,
    leaseHosts: { laptop: { pools: ["heavy"], name: null }, host_example: { pools: ["heavy"], name: "Studio" } },
    hostSettings: { ...fixture.hostSettings, host_example: DEFAULT_SETTINGS },
    pools: [{ ...heavy, leases: [shared, single, plain, sent, grace] }, ...fixture.pools.slice(1), { hostId: "host_example", pool: "heavy", capacity: 2, leases: [remote], queue: [] }],
    audit: [...fixture.audit,
      { seq: 4, at, type: "grant", hostId: "laptop", threadId: "holder", pool: "heavy", leaseId: "lease-2" },
      { seq: 5, at, type: "place", hostId: "laptop", threadId: "holder", pool: "heavy", leaseId: "lease-2", placement: "local", placeReason: "flag", preferHost: "host_example", avoidable: true, useId: "use-3" },
      { seq: 6, at: at - 1000, type: "grant", hostId: "laptop", threadId: "urgent", pool: "local-model", leaseId: "lease-m" }],
    placementDay: { since: at - 86_400_000, until: at + 1, total: 4, avoidable: 2, avoidableByHost: { laptop: 2 }, localReasonByHost: {}, avoidableByThread: [], outsidePaths: [], preferHost: "host_example", hosts: { laptop: 3, host_example: 1 }, reasons: { flag: 2, "docker-clock": 1, preferred: 1 },
      byHost: { laptop: { flag: 2, "docker-clock": 1 }, host_example: { preferred: 1 } } } };
  const slot = render(() => ({ ok: true, data: view }));
  expect((await slot.findByLabelText("Why Run end-to-end suite runs here")).textContent).toBe("2h: it asked to stay hereManager · 3m: it joined work already running here");
  expect(slot.getByText("Why here: it asked to stay here")).toBeTruthy();
  expect(slot.getByLabelText("Why Plain job runs here").textContent).toBe("1m: it was started in a way that can only run hereBuild agent · 1m: it joined work already running here");
  const rows = (job: string) => slot.getByText(job).closest("li")!.textContent!;
  expect(rows("Sent job")).not.toContain("Why here");
  expect(rows("Finished job")).not.toContain("Why here");
  expect(slot.container.textContent).not.toContain("+1 run");
  const day = await slot.findByRole("region", { name: "Heavy work in the last 24 hours" });
  expect(day.textContent).toBe("Heavy work · last 24 hThis Mac3 runs · 75%Studio1 run · 25%");
  expect(within(day).getByRole("img", { name: "75% of heavy runs" })).toBeTruthy();
  expect(day.compareDocumentPosition(slot.getByRole("group", { name: "Machines" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await switchMachine(slot, "Studio");
  expect(rows("Remote job")).not.toContain("Why here");
  expect(slot.getByRole("region", { name: "Heavy work in the last 24 hours" })).toBe(day);
  fireEvent.click(slot.getByText(/^Recent activity/));
  expect(slot.getByText("Ran on this Mac, though Studio had room: it asked to stay here")).toBeTruthy();
  expect(slot.getByText("Recent activity · 1")).toBeTruthy();
  // The owner reads the page as a user: no Slots-internal words anywhere ("slot" as capacity and "in use" are fine).
  const words = slot.container.textContent!.replace(/\bin use\b/g, "");
  expect(words).not.toMatch(/\b(lease|leases|slots-run|worktree|held|placement|use|uses|docker)\b|--local|--spill/i);
  cleanup();
  const none = render(() => ({ ok: true, data: { ...view, placementDay: { ...view.placementDay!, total: 0, hosts: {}, reasons: {}, byHost: {}, avoidable: 0, avoidableByHost: {}, avoidableByThread: [], outsidePaths: [] } } }));
  expect(await none.findByText("No heavy runs in the last 24 hours.")).toBeTruthy();
});

test("shows the service pool as Servers with its port, and its queue never waits for the machine check", async () => {
  const lease = { id: "lease-9", requestId: "request-9", hostId: "laptop", pool: "service" as const, slotIndex: 0, ownerThreadId: "owner", holderThreadId: "owner",
    job: "Preview server", estMs: 43_200_000, grantedAt: at - 60_000, expiresAt: at + 43_200_000, lastHeartbeatAt: at, warnedAt: null };
  const slot = render(() => ({ ok: true, data: { ...fixture, gates: { laptop: { ...fixture.gates.laptop, latest: { ...fixture.gates.laptop.latest!, passed: false }, streak: 0 } },
    pools: [...fixture.pools, { hostId: "laptop", pool: "service", capacity: 1, leases: [lease],
      queue: [{ id: "request-10", hostId: "laptop", pool: "service", threadId: "normal", job: "Second preview", estMs: 60_000, priority: "normal", createdAt: at - 1000 }] }],
    ports: [...fixture.ports, { hostId: "laptop", threadId: "owner", port: 41002, createdAt: at }] } }));
  const pool = await slot.findByRole("region", { name: "Servers" });
  expect(slot.getByRole("region", { name: "Servers summary" }).textContent).toBe("Servers1 of 1 in use1 waiting");
  expect(pool.textContent).toContain("1 of 1 in use");
  expect(pool.textContent).toContain("Port 41002");
  expect(pool.textContent).toContain("Next — waiting for a free slot");
  expect(slot.getByRole("region", { name: "Heavy slots" }).textContent).toContain("1 of 4 in use");
});

test("tells short slots from long ones by pattern, badges short runs and names a waiting one", async () => {
  const [heavy, ...others] = fixture.pools;
  const lease = (n: number, extra: Record<string, unknown> = {}) => ({ ...heavy!.leases[0]!, id: `lease-${n}`, slotIndex: n, grantedAt: at - 60_000, ...extra });
  const queued = { id: "request-9", hostId: "laptop", pool: "heavy", threadId: "normal", job: "Lint", estMs: 180_000, priority: "normal", createdAt: at - 20_000 } as const;
  const leases = [lease(0), lease(1), lease(2, { short: true }), lease(3, { short: true })];
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [{ ...heavy!, leases, queue: [queued] }, ...others] } }));
  const pool = await slot.findByRole("region", { name: "Heavy jobs" });
  const cells = within(pool).getByRole("img", { name: "4 of 4 slots in use, 2 short" });
  expect(Array.from(cells.children).map(cell => cell.getAttribute("data-kind"))).toEqual(["long", "long", "short", "short"]);
  expect((cells.children[2] as HTMLElement).style.backgroundImage).toContain("repeating-linear-gradient");
  expect((cells.children[0] as HTMLElement).style.backgroundImage).toBe("");
  expect(pool.textContent).toContain("4 of 4 in use2 long2 short");
  expect(within(pool).getAllByText("short")).toHaveLength(3); // two lease rows and the queued run
  expect(pool.textContent).toContain("Next — a short run, waiting for a free slot");
});

test("names the cap, not a free slot, when short runs hold all but one", async () => {
  const [heavy, ...others] = fixture.pools;
  const leases = [0, 1, 2].map(n => ({ ...heavy!.leases[0]!, id: `lease-${n}`, slotIndex: n, grantedAt: at - 60_000, short: true as const }));
  const queued = { id: "request-9", hostId: "laptop", pool: "heavy", threadId: "normal", job: "Lint", estMs: 180_000, priority: "normal", createdAt: at - 20_000 } as const;
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [{ ...heavy!, leases, queue: [queued] }, ...others] } }));
  const pool = await slot.findByRole("region", { name: "Heavy jobs" });
  expect(pool.textContent).toContain("3 of 4 in use");
  expect(pool.textContent).toContain("Next — a short run, waiting: short runs hold all but one slot");
  expect(pool.textContent).not.toContain("waiting for a free slot");
});

test("counts a run older than 8 minutes as long and shows no breakdown", async () => {
  const [heavy, ...others] = fixture.pools;
  const active = { ...heavy!.leases[0]!, short: true as const, grantedAt: at - 480_000 };
  const first = render(() => ({ ok: true, data: { ...fixture, pools: [{ ...heavy!, leases: [active], queue: [] }, ...others] } }));
  expect(within(await first.findByRole("region", { name: "Heavy jobs" })).getByRole("img", { name: "1 of 4 slots in use, 1 short" })).toBeTruthy();
  cleanup();
  const old = { ...heavy!.leases[0]!, short: true as const, grantedAt: at - 480_001 };
  const slot = render(() => ({ ok: true, data: { ...fixture, pools: [{ ...heavy!, leases: [old], queue: [] }, ...others] } }));
  const pool = await slot.findByRole("region", { name: "Heavy jobs" });
  expect(within(pool).getByRole("img", { name: "1 of 4 slots in use" })).toBeTruthy();
  expect(pool.textContent).not.toContain("short");
});

test("counts short runs on each machine's line of the heavy tile", async () => {
  const view = machines(true, 1);
  const data = { ...view, pools: view.pools.map(p => p.hostId === "remote" ? { ...p, leases: p.leases.map(l => ({ ...l, short: true as const })) } : p) };
  const slot = render(() => ({ ok: true, data }));
  const tile = await slot.findByRole("region", { name: "Heavy slots" });
  expect(tile.textContent).toContain("Build box · 1/2 in use · 1 short");
  expect(tile.textContent).not.toContain("This Mac · 1/4 in use · ");
});
