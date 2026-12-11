import { describe, expect, it } from "vitest";
import { NoHostSampler, readCpuSample } from "./cpu-sample.js";
import { cpuSampleSchema, slotsHostContract } from "./host-contract.js";

const times = (user: number, sys: number, idle: number, nice = 0) => ({ times: { user, nice, sys, idle, irq: 0 } });
const deps = (over: Parameters<typeof readCpuSample>[0] = {}) => ({ platform: "darwin" as const, clkTck: async () => 100, cpus: () => [times(1000, 500, 20_000), times(2000, 300, 10_000)], monotonic: () => 5, utc: () => 1_700_000_000_000, load1: () => 2.5, ...over });

describe("readCpuSample", () => {
  it("sums the counters of every CPU in ticks of the platform's tick length", async () => {
    expect(await readCpuSample(deps())).toEqual({ readStartMs: 5, readEndMs: 5, hostUtcMs: 1_700_000_000_000, cpus: 2, tickMs: 10, ticks: { user: 300, nice: 0, system: 80, idle: 3000 }, load1: 2.5 });
  });
  it("takes the tick length from CLK_TCK, not from an assumed 10 ms", async () => {
    const r = await readCpuSample(deps({ clkTck: async () => 250, cpus: () => [times(1000, 500, 20_000)] }));
    expect(r.tickMs).toBe(4); expect(r.ticks).toEqual({ user: 250, nice: 0, system: 125, idle: 5000 });
  });
  it("reads the machine's monotonic clock before and after the read", async () => {
    let now = 100; const r = await readCpuSample(deps({ monotonic: () => (now += 0.25) }));
    expect([r.readStartMs, r.readEndMs]).toEqual([100.25, 100.5]);
  });
  it("is no-host-sampler when the tick length is unknown or does not divide a second into whole milliseconds", async () => {
    await expect(readCpuSample(deps({ clkTck: async () => { throw new Error("getconf missing"); } }))).rejects.toThrow("no-host-sampler: tick length unknown");
    for (const hz of [0, -1, 60, 1001, Number.NaN, 12.5]) await expect(readCpuSample(deps({ clkTck: async () => hz }))).rejects.toBeInstanceOf(NoHostSampler);
  });
  it("is no-host-sampler on a platform whose counters were not verified, or counters that are not whole ticks", async () => {
    for (const platform of ["linux", "win32", "freebsd"] as const) await expect(readCpuSample(deps({ platform }))).rejects.toThrow("no-host-sampler: counters not verified");
    await expect(readCpuSample(deps({ cpus: () => [times(1005, 500, 20_000)] }))).rejects.toThrow("not a whole number of ticks");
    await expect(readCpuSample(deps({ cpus: () => [times(1000, 500, 20_000, 7)] }))).rejects.toThrow("not a whole number of ticks");
    await expect(readCpuSample(deps({ cpus: () => [times(-10, 500, 20_000)] }))).rejects.toBeInstanceOf(NoHostSampler);
    await expect(readCpuSample(deps({ cpus: () => [] }))).rejects.toThrow("no CPU counters");
  });
  it("reads the real counters of the machine it runs on, or refuses (never throws something else)", async () => {
    const outcome = await readCpuSample().then(r => r, e => e);
    if (outcome instanceof Error) expect(outcome).toBeInstanceOf(NoHostSampler);
    else { expect(cpuSampleSchema.safeParse(outcome).success).toBe(true); expect(outcome.ticks.idle).toBeGreaterThan(0); }
  });
});

describe("host contract", () => {
  const good = { readStartMs: 1, readEndMs: 2, hostUtcMs: 1_700_000_000_000, cpus: 10, tickMs: 10, ticks: { user: 1, nice: 0, system: 2, idle: 3 }, load1: 1 };
  it("accepts a reading and refuses extra fields, a read that ends before it starts, and any input", () => {
    expect(cpuSampleSchema.safeParse(good).success).toBe(true);
    for (const bad of [{ ...good, pid: 1 }, { ...good, readEndMs: 0 }, { ...good, cpus: 0 }, { ...good, ticks: { ...good.ticks, extra: 1 } }, { ...good, ticks: { user: 1, nice: 0, system: 2 } }, { ...good, tickMs: 0 }]) expect(cpuSampleSchema.safeParse(bad).success).toBe(false);
    expect(Object.keys(slotsHostContract)).toContain("cpuSample");
  });
});
