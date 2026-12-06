import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type Input, type Settings } from "../contract.js";
import { apply, initialState, localModelReadiness } from "./index.js";

const minute = 60_000;
const ready = { ok: true, data: { state: "ready", reasonCode: null } };
const not = (reasonCode: string) => ({ ok: true, data: { state: "not_ready", reasonCode } });

function world(overrides: Partial<Settings> = {}, devices: [string, number][] = []) {
  let state = initialState();
  let now = 1_000_000;
  const settings: Settings = { ...structuredClone(DEFAULT_SETTINGS), ...overrides };
  const send = (input: Input) => { const t = apply(state, input, { now, settings }); state = t.state; return t; };
  if (devices.length) send({ type: "devices", hostId: "h", devices: devices.map(([name, capacity]) => ({ name, capacity })) });
  const sample = (memFreePct: number, load1: number) => send({ type: "gateSample", hostId: "h", memFreePct, load1, at: now });
  const open = () => { sample(50, 1); now += 15_000; return sample(50, 1); };
  const ask = (threadId: string, device?: string, priority?: "high" | "urgent") =>
    send({ type: "request", threadId, hostId: "h", pool: "local-model", job: "ask", estMs: minute, ...(device ? { device } : {}), ...(priority ? { priority } : {}) });
  const probe = (device: string) => localModelReadiness(state, { now, settings }, "h", device);
  /** What a real acquire of a new thread on this device does from the same state. */
  const acquired = (device: string) => {
    const t = apply(state, { type: "acquire", threadId: "late", hostId: "h", pool: "local-model", job: "ask", estMs: minute, device }, { now, settings });
    return t.result.ok && (t.result.data as { kind: string }).kind === "leased";
  };
  return { send, open, sample, ask, probe, acquired, settings, get state() { return state; }, get now() { return now; } };
}

describe("localModelReadiness", () => {
  it("is ready on a free built-in and a free registered device, and matches a real acquire", () => {
    const w = world({}, [["M1", 1]]);
    w.open();
    for (const device of ["local", "M1"]) {
      expect(w.probe(device)).toEqual(ready);
      expect(w.acquired(device)).toBe(true);
    }
  });

  it("does not substitute another device: a busy M1 is not ready while this Mac is free", () => {
    const w = world({}, [["M1", 1]]);
    w.open(); w.ask("a", "M1");
    expect(w.probe("M1")).toEqual(not("capacity"));
    expect(w.acquired("M1")).toBe(false);
    expect(w.probe("local")).toEqual(ready);
  });

  it("is not ready when a queued request without a device would take the slot first", () => {
    const w = world({ grantMode: "manual" }, [["M1", 1]]);
    w.open(); w.ask("a");
    w.settings.grantMode = "auto";
    expect(w.probe("M1")).toEqual(not("queued_ahead"));
    expect(w.acquired("M1")).toBe(false);
    expect(w.probe("local")).toEqual(ready); // the unpinned request takes M1 first, this Mac stays free
  });

  it("lets an unpinned request pick another device without blocking the one asked about", () => {
    const w = world({ grantMode: "manual" }, [["M1", 1], ["M2", 1]]);
    w.open(); w.ask("a");
    w.settings.grantMode = "auto";
    expect(w.probe("M2")).toEqual(ready);
    expect(w.acquired("M2")).toBe(true);
    expect(w.probe("M1")).toEqual(not("queued_ahead"));
  });

  it("orders by priority then FIFO: a higher or earlier request is ahead, a later one is not", () => {
    const w = world({ grantMode: "manual" }, [["M1", 1]]);
    w.open(); w.ask("early", "M1");
    w.state.requests.push({ ...w.state.requests[0], id: "req-late", threadId: "late-normal", createdAt: w.now + 10 });
    w.settings.grantMode = "auto";
    expect(w.probe("M1")).toEqual(not("queued_ahead"));
    const later = world({ grantMode: "manual" }, [["M1", 1]]);
    later.open(); later.ask("late", "M1");
    later.state.requests[0].createdAt = later.now + 10;
    later.settings.grantMode = "auto";
    expect(later.probe("M1")).toEqual(ready); // scheduler order puts the probe first
    const urgent = world({ grantMode: "manual" }, [["M1", 1]]);
    urgent.open(); urgent.ask("urgent", "M1", "urgent");
    urgent.settings.grantMode = "auto";
    expect(urgent.probe("M1")).toEqual(not("queued_ahead"));
  });

  it("is not blocked by a request ahead that cannot get a slot itself", () => {
    const w = world({}, [["M1", 1], ["M2", 1]]);
    w.open(); w.ask("holder", "M2"); w.ask("waiting", "M2", "urgent");
    expect(w.state.requests).toHaveLength(1);
    expect(w.probe("M1")).toEqual(ready);
    expect(w.acquired("M1")).toBe(true);
    expect(w.probe("M2")).toEqual(not("capacity"));
  });

  it("reports a full pool as capacity, manual mode as manual_grant and unknown devices", () => {
    const w = world();
    w.open(); w.ask("a");
    expect(w.probe("local")).toEqual(not("capacity"));
    expect(w.probe("M9")).toEqual(not("unknown_device"));
    expect(w.probe("m1")).toEqual(not("unknown_device"));
    const manual = world({ grantMode: "manual" }, [["M1", 1]]);
    manual.open();
    expect(manual.probe("M1")).toEqual(not("manual_grant"));
    expect(manual.probe("M9")).toEqual(not("unknown_device")); // device precedes mode
    expect(manual.acquired("M1")).toBe(false);
  });

  it("closes the built-in device on its machine check but not a registered device", () => {
    const w = world({}, [["M1", 1]]);
    expect(w.probe("local")).toEqual(not("gate_closed")); // no reading yet
    expect(w.probe("M1")).toEqual(ready);
    expect(w.acquired("local")).toBe(false);
    w.sample(5, 1);
    expect(w.probe("local")).toEqual(not("gate_closed"));
    expect(w.acquired("local")).toBe(false);
  });

  it("waits for heavy jobs to drain on the built-in device and on a device mapped to that machine only", () => {
    const w = world({ capacities: { heavy: 2, "local-model": 1, service: 8 }, withModel: 0, deviceHosts: { M1: "h" } }, [["M1", 1], ["M2", 1]]);
    w.send({ type: "request", threadId: "heavy", hostId: "h", pool: "heavy", job: "suite", estMs: minute });
    w.open(); // the heavy request is granted on the second reading
    expect(w.state.leases.map(l => l.pool)).toContain("heavy");
    expect(w.probe("local")).toEqual(not("heavy_drain"));
    expect(w.probe("M1")).toEqual(not("heavy_drain"));
    expect(w.probe("M2")).toEqual(ready); // unmapped device: the server's heavy jobs do not apply
    expect(w.acquired("M1")).toBe(false);
    expect(w.acquired("M2")).toBe(true);
  });

  it("keeps public grant errors unchanged", () => {
    const grant = (w: ReturnType<typeof world>) => w.send({ type: "grant", requestId: w.state.requests[0].id }).result;
    const gateless = world({ grantMode: "manual" }); gateless.ask("a", "local");
    expect(grant(gateless)).toStrictEqual({ ok: false, error: { code: "gate-closed", message: "Host gate is closed" } });
    const closed = world({ grantMode: "manual" }); closed.sample(5, 1); closed.ask("a", "local");
    expect(grant(closed)).toStrictEqual({ ok: false, error: { code: "gate-closed", message: "Host gate is closed", readings: { memFreePct: 5, load1: 1, at: closed.now, passed: false } } });
    const full = world({ grantMode: "manual" }, [["M1", 1]]); full.open(); full.ask("a", "M1"); full.ask("b", "M1");
    expect(grant(full)).toMatchObject({ ok: true }); // the first request takes the slot
    expect(grant(full)).toStrictEqual({ ok: false, error: { code: "capacity", message: "Pool is at capacity" } });
    const drain = world({ capacities: { heavy: 2, "local-model": 1, service: 8 }, withModel: 0 });
    drain.send({ type: "request", threadId: "heavy", hostId: "h", pool: "heavy", job: "suite", estMs: minute }); drain.open();
    drain.settings.grantMode = "manual"; drain.ask("a", "local");
    expect(grant(drain)).toStrictEqual({ ok: false, error: { code: "capacity", message: "Waiting for heavy jobs to finish" } });
  });

  it("changes nothing: state, ids, audit and effects stay as they were, even for a ready answer", () => {
    const w = world({ grantMode: "manual" }, [["M1", 1]]);
    w.open(); w.ask("a");
    w.settings.grantMode = "auto";
    for (const device of ["M1", "local", "M9"]) {
      const before = JSON.stringify(w.state);
      const result = w.probe(device);
      expect(result.ok).toBe(true);
      expect(JSON.stringify(w.state)).toBe(before);
    }
    const free = world({}, [["M1", 1]]); free.open();
    const before = JSON.stringify(free.state);
    expect(free.probe("M1")).toEqual(ready);
    expect(JSON.stringify(free.state)).toBe(before);
    expect(free.state.leases).toEqual([]);
    expect(free.state.requests).toEqual([]);
  });

  it("returns the usual error for invalid settings", () => {
    const w = world({ memFreeMinPct: 200 });
    expect(w.probe("local")).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  });
});
