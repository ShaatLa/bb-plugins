import { describe, expect, it, vi } from "vitest";
import { experimental_PluginRpcCallError as RpcCallError } from "@get-bb/plugin-sdk";
import { NoHostSampler, type CpuReading } from "./cpu-sample.js";
import { classifyCpuError, createCpuSampler } from "./cpu-sampler.js";
import type { CpuRecord } from "./cpu-series.js";

const U0 = Date.parse("2026-12-11T12:00:00Z"), H0 = 9_000_000_000;
/** A server clock, and machines whose counters follow that clock; a read costs `callMs`, with the counters read in the middle. */
function world(options: { cpus?: number; tickMs?: number; busy?: number; callMs?: number } = {}) {
  const clock = { utc: U0, mono: 5_000 };
  const advance = (ms: number) => { clock.utc += ms; clock.mono += ms; };
  const cpus = options.cpus ?? 10, tickMs = options.tickMs ?? 10, callMs = options.callMs ?? 20;
  const machines = new Map<string, { busy: number; acc: number; last: number; offset: number }>();
  const machine = (id: string) => { let m = machines.get(id); if (!m) machines.set(id, m = { busy: options.busy ?? 0.2, acc: 0, last: clock.mono, offset: 0 }); return m; };
  const reading = (id: string): CpuReading => {
    advance(callMs / 2); const m = machine(id), dt = clock.mono - m.last; m.last = clock.mono; m.acc += dt;
    const total = Math.floor(m.acc * cpus / tickMs), busy = Math.floor(total * m.busy);
    const out: CpuReading = { readStartMs: H0 + clock.mono + m.offset, readEndMs: H0 + clock.mono + m.offset + 0.5, hostUtcMs: clock.utc, cpus, tickMs, ticks: { user: Math.floor(busy * 0.7), nice: 0, system: busy - Math.floor(busy * 0.7), idle: total - busy }, load1: 1.25 };
    advance(callMs / 2); return out;
  };
  return { clock, advance, machine, reading };
}
const memoryStore = () => {
  const records: CpuRecord[] = [];
  return { records, store: { append: async (r: CpuRecord) => { records.push(r); }, prune: vi.fn(async () => []) } };
};
function setup(overrides: { hosts?: () => string[]; read?: (id: string, signal: AbortSignal) => Promise<CpuReading>; enabled?: () => boolean; timeoutMs?: number } = {}) {
  const w = world(), { records, store } = memoryStore(), warn = vi.fn();
  const sampler = createCpuSampler({ now: () => w.clock.utc, monotonic: () => w.clock.mono, hosts: overrides.hosts ?? (() => ["host_local"]), enabled: overrides.enabled ?? (() => true),
    read: overrides.read ?? (async id => w.reading(id)), store, warn, random: () => 0.5, ...(overrides.timeoutMs ? { timeoutMs: overrides.timeoutMs } : {}) });
  return { ...w, records, store, warn, sampler };
}

describe("CPU sampler steps", () => {
  it("starts a series with an unknown minute (restart), then records valid windows, and an unread minute is missed without interpolation", async () => {
    const t = setup();
    await t.sampler.step();
    t.advance(60_000 - 20); await t.sampler.step();
    t.advance(60_000 - 20); await t.sampler.step();
    // The sampler stalls for a whole minute: the window is 120 s, which proves nothing about either minute.
    t.advance(120_000 - 20); await t.sampler.step();
    t.advance(60_000 - 20); await t.sampler.step();
    expect(t.records.map(r => [r.valid, r.flags])).toEqual([[false, ["restart"]], [true, []], [true, []], [false, ["missed"]], [true, []]]);
    const [, first, second, missed, after] = t.records;
    expect(first.busyPct).toBeCloseTo(20, 1); expect(first.busyMinPct!).toBeLessThanOrEqual(20); expect(first.busyMaxPct!).toBeGreaterThanOrEqual(20);
    expect(second.t).toBe(first.t + 60_000);
    expect(missed).toMatchObject({ busyPct: null, busyMaxPct: null, busyMinPct: null, busyMs: null });
    // The next window starts at the read that closed the missed one.
    expect(after.fromLoMs).toBe(missed.toLoMs); expect(after.valid).toBe(true);
    expect(t.warn).not.toHaveBeenCalled();
  });

  it("reads this Mac and the other machines at once, each with its own baseline", async () => {
    const t = setup({ hosts: () => ["host_local", "host_remote"] });
    t.machine("host_remote").busy = 0.9;
    await t.sampler.step(); t.advance(59_900); await t.sampler.step();
    const last = (id: string) => t.records.filter(r => r.hostId === id).at(-1)!;
    expect(last("host_local").busyPct).toBeCloseTo(20, 0); expect(last("host_remote").busyPct).toBeCloseTo(90, 0);
    expect(t.records).toHaveLength(4);
  });

  it("marks an unreachable machine host-offline for that minute, drops its baseline and flags the first read after the outage", async () => {
    let down = false; const t = setup({ read: async id => { if (down) throw RpcCallError.from({ code: "transport_error", message: "Host is not connected" }); return t.reading(id); } });
    await t.sampler.step(); t.advance(59_980); await t.sampler.step();
    down = true; t.advance(59_980); await t.sampler.step();
    down = false; t.advance(59_980); await t.sampler.step();
    t.advance(59_980); await t.sampler.step();
    expect(t.records.map(r => r.flags)).toEqual([["restart"], [], ["host-offline"], ["host-offline"], []]);
    // The record of the failed minute says nothing about the machine.
    expect(t.records[2]).toMatchObject({ valid: false, cpus: null, busyPct: null, fromLoMs: null });
    expect(t.records[4].valid).toBe(true);
  });

  it("records a machine that answers with an old entry or something that is not a verified reading as no-host-sampler", async () => {
    const failures: unknown[] = [RpcCallError.from({ code: "unknown_method", message: "Unknown method cpuSample" }), RpcCallError.from({ code: "invalid_output", message: "Output does not match" }),
      new NoHostSampler("counters not verified on linux"), RpcCallError.from({ code: "handler_error", message: "no-host-sampler: tick length unknown" })];
    for (const failure of failures) {
      const t = setup({ read: async () => { throw failure; } });
      await t.sampler.step();
      expect(t.records).toHaveLength(1); expect(t.records[0]).toMatchObject({ valid: false, flags: ["no-host-sampler"], busyMaxPct: null });
    }
    expect(classifyCpuError(RpcCallError.from({ code: "timeout", message: "Host plugin call failed", status: 408 }))).toBe("host-offline");
    expect(classifyCpuError(new Error("Host plugin call timed out after 5000ms"))).toBe("host-offline");
    expect(classifyCpuError(undefined)).toBe("host-offline");
  });

  it("gives up on a read that takes longer than its timeout and calls the machine offline", async () => {
    const t = setup({ timeoutMs: 20, read: () => new Promise<CpuReading>(() => {}) });
    await t.sampler.step();
    expect(t.records.map(r => r.flags)).toEqual([["host-offline"]]);
  });

  it("forgets a machine that left the list, so it starts again from a fresh baseline", async () => {
    let hosts = ["host_local", "host_remote"]; const t = setup({ hosts: () => hosts });
    await t.sampler.step(); hosts = ["host_local"]; t.advance(59_980); await t.sampler.step();
    hosts = ["host_local", "host_remote"]; t.advance(59_980); await t.sampler.step();
    expect(t.records.filter(r => r.hostId === "host_remote").map(r => r.flags)).toEqual([["restart"], ["restart"]]);
  });

  it("keeps sampling when a record cannot be stored, and says so", async () => {
    const t = setup(); t.store.append = async () => { throw new Error("disk full"); };
    await expect(t.sampler.step()).resolves.toHaveLength(1);
    expect(t.warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  });
});

describe("CPU sampler loop", () => {
  /** Runs the loop on the fake clock: every wait advances it; the run ends after `stopAfter` reads. */
  async function run(t: ReturnType<typeof setup>, options: { stopAfter: number; maxWaits?: number; enabled?: { value: boolean } }) {
    const controller = new AbortController(); let reads = 0;
    const waits: number[] = [];
    const sampler = createCpuSampler({ now: () => t.clock.utc, monotonic: () => t.clock.mono, hosts: () => ["host_local"], enabled: () => options.enabled?.value ?? true,
      read: async id => { if (++reads > options.stopAfter) controller.abort(); return t.reading(id); }, store: t.store, warn: t.warn, random: () => 0.5,
      sleep: async ms => { waits.push(ms); t.advance(ms); if (waits.length >= (options.maxWaits ?? 50)) controller.abort(); } });
    await sampler.start(controller.signal);
    return waits;
  }
  it("reads once per UTC minute, a little after the boundary, so t lands on boundaries", async () => {
    const t = setup(); t.advance(17_300);
    const waits = await run(t, { stopAfter: 4 });
    // 17.3 s past the minute: the first wait runs to the next boundary plus half the 300 ms spread.
    expect(waits[0]).toBe(42_700 + 150);
    const valid = t.records.filter(r => r.valid);
    expect(valid.length).toBeGreaterThanOrEqual(2);
    for (const r of valid) { expect(r.t % 60_000).toBe(0); expect(Math.abs(r.jitterMs!)).toBeLessThan(300); }
    expect(valid[1].t - valid[0].t).toBe(60_000);
  });
  it("collects nothing while sampling is off, and starts a fresh series when it is switched back on", async () => {
    const t = setup(); const enabled = { value: true }; let reads = 0;
    const controller = new AbortController();
    const sampler = createCpuSampler({ now: () => t.clock.utc, monotonic: () => t.clock.mono, hosts: () => ["host_local"], enabled: () => enabled.value, random: () => 0, store: t.store, warn: t.warn,
      read: async id => { reads++; return t.reading(id); },
      sleep: async ms => { t.advance(ms); const n = Math.round((t.clock.utc - U0) / 60_000); if (n === 2) enabled.value = false; if (n === 4) enabled.value = true; if (n >= 7) controller.abort(); } });
    await sampler.start(controller.signal);
    // Minute 1 is read; minutes 2 and 3 are not (off); minute 4 starts a new series, which is valid from minute 5 on.
    expect(t.records.map(r => r.flags)).toEqual([["restart"], ["restart"], [], []]);
    expect(t.records.map(r => Math.round((r.t - U0) / 60_000))).toEqual([0, 3, 4, 5]);
    expect(reads).toBe(4);
  });
  it("prunes retention at start and once a day, also while sampling is off", async () => {
    const t = setup(); const enabled = { value: false };
    await run(t, { stopAfter: 0, maxWaits: 3, enabled });
    expect(t.store.prune).toHaveBeenCalledTimes(1);
    expect(t.records).toEqual([]);
  });
});
