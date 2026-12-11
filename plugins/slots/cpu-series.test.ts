import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CpuStore } from "./cpu-store.js";
import { CPU_FLAGS, baselineRecord, cpuRecordSchema, failureRecord, recordSpan, summarizeCpu, windowRecord, type CpuObservation, type CpuRecord } from "./cpu-series.js";
import type { CpuReading } from "./cpu-sample.js";

const U0 = Date.parse("2026-12-11T12:00:00Z"), M0 = 5_000_000, H0 = 9_000_000_000;
interface ObsInit {
  /** Server UTC and monotonic time of the send; they move together unless `utcStep` says otherwise. */
  at: number; dur?: number;
  /** Where inside the call the counters were read, ms after the send (the host clock then reads `hostAt`). */
  readAt?: number; hostAt: number; readDur?: number; hostUtcOffset?: number; utcStep?: number;
  cpus?: number; tickMs?: number; busyTicks: number; idleTicks: number; system?: number; nice?: number; load1?: number;
}
/** One server observation; counters are totals, so a test sets them to what the machine would show. */
function obs(o: ObsInit): CpuObservation {
  const dur = o.dur ?? 20, readAt = o.readAt ?? dur / 2, readDur = o.readDur ?? 1, system = o.system ?? 0, nice = o.nice ?? 0;
  const reading: CpuReading = {
    readStartMs: o.hostAt, readEndMs: o.hostAt + readDur, hostUtcMs: U0 + o.at + readAt + (o.hostUtcOffset ?? 0), cpus: o.cpus ?? 10, tickMs: o.tickMs ?? 10,
    ticks: { user: o.busyTicks - system - nice, nice, system, idle: o.idleTicks }, load1: o.load1 ?? 1.5,
  };
  return { sendMono: M0 + o.at, recvMono: M0 + o.at + dur, sendUtc: U0 + o.at + (o.utcStep ?? 0), recvUtc: U0 + o.at + dur + (o.utcStep ?? 0), reading };
}
const ok = (r: CpuRecord) => { expect(r.flags).toEqual([]); expect(r.valid).toBe(true); return r as CpuRecord & Record<"busyMaxPct" | "busyMinPct" | "busyPct" | "capacityLowMs" | "capacityHighMs" | "busyMs" | "roundingMs" | "userPct" | "systemPct" | "idlePct" | "unaccountedMs", number>; };

describe("window record", () => {
  it("bounds busy time from the counters and the true elapsed time, with percentages derived from the absolute numbers", () => {
    // 10 CPUs, 10 ms ticks, one minute with 20% busy (6 000 busy ticks of 30 000 user+system... = 120 s of 600 s) and the rest idle.
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 1000, idleTicks: 5000 });
    const cur = obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 1000 + 12_000, idleTicks: 5000 + 48_000, system: 4000 });
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.busyMs).toBe(120_000); expect(r.roundingMs).toBe(200);
    // Host range [59 999, 60 001] against server range [59 980, 60 020]: capacity is 10 × the hull of the two.
    expect(r.capacityLowMs).toBe(599_800); expect(r.capacityHighMs).toBe(600_200);
    expect(r.busyPct).toBe(20); expect(r.busyMaxPct).toBeGreaterThanOrEqual(20.03); expect(r.busyMaxPct).toBeLessThan(20.1);
    expect(r.busyMinPct).toBeLessThanOrEqual(19.97); expect(r.busyMinPct).toBeGreaterThan(19.94);
    expect(r.userPct).toBeCloseTo(13.33, 2); expect(r.systemPct).toBeCloseTo(6.67, 2);
    expect(r.userPct + r.systemPct + r.idlePct).toBeCloseTo(100, 6);
    expect(r).toMatchObject({ v: 1, hostId: "host_example", cpus: 10, tickMs: 10, load1: 1.5, t: U0 + 0, jitterMs: 10 });
    // Window ends are ranges in the server's UTC, not points.
    expect([r.fromLoMs, r.fromHiMs, r.toLoMs, r.toHiMs]).toEqual([U0, U0 + 20, U0 + 60_000, U0 + 60_020]);
    expect(cpuRecordSchema.parse(r)).toEqual(r);
  });

  it("refuses a window where the nice counter moves: the busy sum is then three quantized counters and the two-tick bound does not cover it", () => {
    // A 60 s window of 19.955% busy on 10 CPUs and 10 ms ticks; with `nice` moving it could not be bounded to two ticks per CPU, so it is not a verified reading.
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 1000, idleTicks: 5000 });
    const cur = obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 1000 + 11_973, idleTicks: 5000 + 48_027, system: 3000, nice: 5 });
    const r = windowRecord("host_example", prev, cur);
    expect(r.flags).toEqual(["no-host-sampler"]); expect(r.valid).toBe(false);
    expect([r.busyMs, r.busyMinPct, r.busyMaxPct, r.busyPct]).toEqual([null, null, null, null]);
    expect(cpuRecordSchema.parse(r)).toEqual(r);
    // A nice counter that moves back is a reset as well.
    expect(windowRecord("host_example", cur, prev).flags).toEqual(expect.arrayContaining(["counter-reset", "no-host-sampler"]));
  });

  it("leaves a window unchanged when the nice counter holds still, whatever its value", () => {
    const window = (nice: number) => {
      const prev = obs({ at: 0, hostAt: H0, busyTicks: 1000, idleTicks: 5000, nice });
      const cur = obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 1000 + 12_000, idleTicks: 5000 + 48_000, system: 4000, nice });
      return ok(windowRecord("host_example", prev, cur));
    };
    const zero = window(0), held = window(7);
    expect(zero.busyMs).toBe(120_000); expect(zero.busyPct).toBe(20); expect(zero.busyMinPct).toBeLessThanOrEqual(19.97); expect(zero.busyMaxPct).toBeGreaterThanOrEqual(20.03);
    expect(held).toEqual(zero);
  });

  it("does not let a 59.1 s interval pass as 60 s: a true 20.2% background never passes a 20% threshold", () => {
    // Calls of 0.9 s whose midpoints are 60 s apart; the host's reads take 0.8 s. The first counters were read at the end of call 0 (end of the host's read),
    // the second at the start of call 1 (start of the host's read): 59.1 s. The ranges leave the capacity somewhere in 59.1–60.7 s per CPU.
    const prev = obs({ at: 0, dur: 900, readAt: 900, readDur: 800, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    // 20.2% of 10 CPUs × 59.1 s = 119 382 ms; the counters show 11 938 ticks.
    const cur = obs({ at: 60_000, dur: 900, readAt: 0, readDur: 800, hostAt: H0 + 59_900, busyTicks: 11_938, idleTicks: 59_100 - 11_938 });
    expect(cur.sendUtc + cur.recvUtc - prev.sendUtc - prev.recvUtc).toBe(2 * 60_000);
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.capacityLowMs).toBe(591_000); expect(r.capacityHighMs).toBe(609_000);
    expect(r.busyMaxPct).toBeGreaterThanOrEqual(20.2);
    expect(r.busyMaxPct).toBeGreaterThan(20);
    // A point estimate on the 60 s midpoint spacing, or on the middle of the range, would have said under 20% and passed.
    expect(r.busyMs / (10 * 60_000) * 100).toBeLessThan(20);
    expect(r.busyPct).toBeLessThan(20);
  });

  it("does not let a 60.9 s interval pass as 60 s the other way: a true 19.8% load never passes a 20% minimum", () => {
    // Read at the start of call 0 (start of the host's read) and the end of call 1 (end of the host's read): 60.9 s; the ranges leave 59.3–60.9 s.
    const prev = obs({ at: 0, dur: 900, readAt: 0, readDur: 800, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    // 19.8% of 10 × 60.9 s = 120 582 ms.
    const cur = obs({ at: 60_000, dur: 900, readAt: 900, readDur: 800, hostAt: H0 + 60_100, busyTicks: 12_058, idleTicks: 60_900 - 12_058 });
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.capacityHighMs).toBe(609_000); expect(r.capacityLowMs).toBe(591_000);
    expect(r.busyMinPct).toBeLessThanOrEqual(19.8);
    expect(r.busyMinPct).toBeLessThan(20);
    expect(r.busyMs / (10 * 60_000) * 100).toBeGreaterThan(20);
    expect(r.busyPct).toBeGreaterThan(20);
  });

  it("divides the busy upper bound by the smallest capacity and the lower bound by the largest, not by the middle", () => {
    // A wide host range (reads of 0.8 s) leaves the capacity (the hull of the host and server ranges) in 59.1–60.9 s per CPU; the counters account for 60.7 s of it.
    const prev = obs({ at: 0, dur: 900, readAt: 900, readDur: 800, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    const cur = obs({ at: 60_000, dur: 900, readAt: 0, readDur: 800, hostAt: H0 + 59_900, busyTicks: 12_000, idleTicks: 60_700 - 12_000 });
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.capacityLowMs).toBe(591_000); expect(r.capacityHighMs).toBe(609_000); expect(r.unaccountedMs).toBe(2_000);
    expect(r.busyMaxPct).toBeGreaterThanOrEqual((120_000 + 200) / 591_000 * 100);
    expect(r.busyMinPct).toBeLessThanOrEqual((120_000 - 200) / 609_000 * 100);
    expect(r.busyPct).toBeCloseTo(120_000 / 600_000 * 100, 2);
  });

  it("rounds every bound outward and keeps busyMin <= busyPct <= busyMax over many windows", () => {
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 300; i++) {
      const cpus = 1 + Math.floor(next() * 18), tickMs = next() < 0.5 ? 10 : 4, perMinute = 60_000 / tickMs;
      const busy = Math.floor(next() * cpus * perMinute), idle = Math.floor((cpus * perMinute - busy) * (0.97 + next() * 0.03));
      const prev = obs({ at: 0, dur: 5 + Math.floor(next() * 400), readDur: Math.floor(next() * 100), cpus, tickMs, hostAt: H0, busyTicks: 0, idleTicks: 0 });
      const cur = obs({ at: 60_000 + Math.floor(next() * 200 - 100), dur: 5 + Math.floor(next() * 400), readDur: Math.floor(next() * 100), cpus, tickMs, hostAt: H0 + 60_000 + Math.floor(next() * 40 - 20), busyTicks: busy, idleTicks: idle });
      const r = windowRecord("host_example", prev, cur);
      if (!r.valid) continue;
      const exactMax = (r.busyMs! + r.roundingMs! + r.unaccountedMs!) / r.capacityLowMs! * 100, exactMin = Math.max(0, (r.busyMs! - r.roundingMs!) / r.capacityHighMs! * 100);
      expect(r.busyMaxPct!).toBeGreaterThanOrEqual(Math.min(100, exactMax));
      expect(r.busyMinPct!).toBeLessThanOrEqual(exactMin);
      expect(r.busyMinPct!).toBeLessThanOrEqual(r.busyPct! + 1e-9); expect(r.busyPct!).toBeLessThanOrEqual(r.busyMaxPct! + 1e-9);
      expect(r.userPct! + r.systemPct! + r.idlePct!).toBeCloseTo(100, 6);
    }
  });

  it("rounds outward at tick boundaries, so a truncated counter never moves the bounds the wrong way", () => {
    for (const tickMs of [10, 4]) {
      const cpus = 10, perMinute = 60_000 / tickMs;
      const trueBusy = 0.2 * cpus * perMinute; // ticks
      // Two counters (user, system) each truncated at both ends: the reported busy time is within 2 ticks per CPU of the truth.
      for (const error of [-(2 * cpus - 1), -1, 0, 1, 2 * cpus - 1]) {
        const prev = obs({ at: 0, hostAt: H0, tickMs, busyTicks: 0, idleTicks: 0 });
        const cur = obs({ at: 60_000, hostAt: H0 + 60_000, tickMs, busyTicks: trueBusy + error, idleTicks: cpus * perMinute - trueBusy });
        const r = ok(windowRecord("host_example", prev, cur));
        expect(r.roundingMs).toBe(2 * cpus * tickMs);
        expect(r.busyMaxPct).toBeGreaterThanOrEqual(20 - 1e-9 + 0);
        expect(r.busyMinPct).toBeLessThanOrEqual(20 + 1e-9);
      }
    }
  });

  it("counts what the counters leave unaccounted as possibly busy in the upper bound only", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    // 1% of the minute is in no counter.
    const cur = obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 12_000, idleTicks: 47_400 });
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.unaccountedMs).toBeCloseTo(6_200, 0);
    expect(r.busyMaxPct).toBeGreaterThanOrEqual(21);
    expect(r.busyMinPct).toBeLessThan(20);
    expect(r.userPct + r.systemPct + r.idlePct).toBeCloseTo(100, 6);
  });

  it("refuses counters that account for much less than the elapsed time, or more than it", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    expect(windowRecord("host_example", prev, obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 12_000, idleTicks: 30_000 })).flags).toEqual(["no-host-sampler"]);
    // Units off by 100: the counters claim ten times the elapsed CPU time.
    expect(windowRecord("host_example", prev, obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 120_000, idleTicks: 480_000 })).flags).toEqual(["no-host-sampler"]);
  });

  it("marks an empty intersection of the host's and the server's monotonic ranges clock-drift", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    const cur = obs({ at: 60_000, hostAt: H0 + 59_000, busyTicks: 12_000, idleTicks: 47_000 });
    const r = windowRecord("host_example", prev, cur);
    expect(r.valid).toBe(false); expect(r.flags).toEqual(["clock-drift"]);
    expect(r.busyMaxPct).toBeNull(); expect(r.busyMinPct).toBeNull(); expect(r.busyPct).toBeNull();
  });

  it("copes with a host clock that runs slow or fast within the slack of the calls: the capacity covers the true elapsed time", () => {
    const calls = { dur: 200 };
    for (const skew of [-0.0001, 0, 0.0001]) {
      const prev = obs({ at: 0, ...calls, hostAt: H0, busyTicks: 0, idleTicks: 0 });
      const cur = obs({ at: 60_000, ...calls, hostAt: H0 + 60_000 * (1 + skew), busyTicks: 12_000, idleTicks: 48_000 });
      const r = ok(windowRecord("host_example", prev, cur));
      // The true elapsed time is 60 s whatever the host's clock says; the hull of the two ranges covers it and the host's own reading.
      expect(r.capacityLowMs / 10).toBeLessThanOrEqual(60_000); expect(r.capacityHighMs / 10).toBeGreaterThanOrEqual(60_000);
      expect(r.capacityLowMs / 10).toBeLessThanOrEqual(60_000 * (1 + skew) + 0.001); expect(r.capacityHighMs / 10).toBeGreaterThanOrEqual(60_000 * (1 + skew) - 0.001);
    }
    // A host clock that is 0.5% off cannot be the same time as the server's: its range misses the server's.
    const prev = obs({ at: 0, ...calls, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    expect(windowRecord("host_example", prev, obs({ at: 60_000, ...calls, hostAt: H0 + 60_300, busyTicks: 12_000, idleTicks: 48_000 })).flags).toContain("clock-drift");
  });

  it("does not let a slow host clock narrow the capacity: a true 80% load never reads above 80% at the lower bound", () => {
    // True elapsed 60 s; server range [59.800, 60.200] s. The host's monotonic clock ran slow and says 59.820 s: its range is [59.819, 59.821] s.
    // The intersection would be the host range and put the lower bound at 80.20%; the hull keeps the server's 59.8–60.2 s.
    const prev = obs({ at: 0, dur: 200, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    const cur = obs({ at: 60_000, dur: 200, hostAt: H0 + 59_820, busyTicks: 48_000, idleTicks: 11_400 });
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.busyMs).toBe(480_000);
    expect(r.capacityLowMs).toBe(598_000); expect(r.capacityHighMs).toBe(602_000);
    expect(r.busyMinPct).toBeLessThanOrEqual(80);
    expect(r.busyMinPct).toBeCloseTo((480_000 - 200) / 602_000 * 100, 1);
  });

  it("does not let a fast host clock narrow the capacity: a true 20% background never reads below 20% at the upper bound", () => {
    // True elapsed 60 s; server range [59.800, 60.200] s; the host's clock ran fast and says 60.180 s: its range is [60.179, 60.181] s.
    const prev = obs({ at: 0, dur: 200, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    const cur = obs({ at: 60_000, dur: 200, hostAt: H0 + 60_180, busyTicks: 12_000, idleTicks: 47_400 });
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.busyMs).toBe(120_000);
    expect(r.capacityLowMs).toBe(598_000); expect(r.capacityHighMs).toBe(602_000);
    expect(r.busyMaxPct).toBeGreaterThanOrEqual(20);
    expect(r.busyMaxPct).toBeGreaterThanOrEqual((120_000 + 200) / 598_000 * 100);
  });

  it("keeps a true 80% load inside both bounds when the host range overlaps the server's but sits inside it", () => {
    // True elapsed 60 s; server range [59.5, 60.5] s; the host's slow clock gives [59.80, 59.82] s, which overlaps (so no clock-drift) but is narrower.
    const prev = obs({ at: 0, dur: 500, hostAt: H0, readDur: 10, busyTicks: 0, idleTicks: 0 });
    const cur = obs({ at: 60_000, dur: 500, hostAt: H0 + 59_810, readDur: 10, busyTicks: 48_000, idleTicks: 12_000 });
    const r = ok(windowRecord("host_example", prev, cur));
    expect(r.capacityLowMs).toBe(595_000); expect(r.capacityHighMs).toBe(605_000);
    expect(r.busyMinPct).toBeLessThanOrEqual(80);
    expect(r.busyMaxPct).toBeGreaterThanOrEqual(80);
  });

  it("marks a call longer than a second bad-interval", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    const slow = obs({ at: 60_000, dur: 1_500, readAt: 750, hostAt: H0 + 60_000 + 750 - 10, busyTicks: 12_000, idleTicks: 48_000 });
    expect(windowRecord("host_example", prev, slow).flags).toEqual(["bad-interval"]);
    // A call of exactly 1 s is still allowed.
    expect(windowRecord("host_example", prev, obs({ at: 60_000, dur: 1_000, readAt: 500, hostAt: H0 + 60_000 + 490, busyTicks: 12_000, idleTicks: 48_000 })).valid).toBe(true);
  });

  it("puts t on the UTC minute boundary nearest the window start, whichever side of it the read fell", () => {
    const cur = (at: number) => obs({ at, hostAt: H0 + at, busyTicks: 12_000, idleTicks: 48_000 });
    for (const [start, t, jitter] of [[0, 0, 10], [29_000, 0, 29_010], [31_000, 60_000, -28_990], [-400, 0, -390], [60_000 - 5, 60_000, 5]] as const) {
      const r = windowRecord("host_example", obs({ at: start, hostAt: H0 + start, busyTicks: 0, idleTicks: 0 }), cur(start + 60_000));
      expect(r.t).toBe(U0 + t); expect(r.jitterMs).toBe(jitter);
    }
  });

  it("marks a step of the server's UTC clock, or a machine clock far from the call that fetched it, clock-skew", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    const next = (extra: Partial<ObsInit>) => obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 12_000, idleTicks: 48_000, ...extra });
    expect(windowRecord("host_example", prev, next({ utcStep: 500 })).flags).toEqual(["clock-skew"]);
    expect(windowRecord("host_example", prev, next({ utcStep: 90 })).valid).toBe(true);
    expect(windowRecord("host_example", prev, next({ hostUtcOffset: 2_000 })).flags).toEqual(["clock-skew"]);
    expect(windowRecord("host_example", obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0, hostUtcOffset: -5_000 }), next({})).flags).toEqual(["clock-skew"]);
  });

  it("marks a UTC bracket that stepped back inside a call clock-skew and still returns a storable record", async () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    // The server's UTC clock stepped back 50 ms inside a 10 ms call: recvUtc is before sendUtc, though the monotonic clock ran on.
    const cur = obs({ at: 60_000, dur: 10, hostAt: H0 + 60_000, busyTicks: 12_000, idleTicks: 48_000 });
    cur.recvUtc -= 50;
    const r = windowRecord("host_example", prev, cur);
    expect(r.flags).toEqual(["clock-skew"]); expect(r.valid).toBe(false);
    expect([r.fromLoMs, r.fromHiMs, r.toLoMs, r.toHiMs]).toEqual([null, null, null, null]);
    expect(r.busyMaxPct).toBeNull();
    expect(cpuRecordSchema.parse(r)).toEqual(r);
    // The strict store keeps the row, with its flag, instead of dropping it.
    const dir = await mkdtemp(join(tmpdir(), "slots-cpu-skew-"));
    try {
      const store = new CpuStore(dir);
      await store.append(r);
      const page = await store.read("host_example", { since: r.t - 60_000, until: r.t + 120_000, now: r.t + 120_000 });
      expect(page.skipped).toBe(0); expect(page.records).toEqual([r]); expect(page.records[0].flags).toEqual(["clock-skew"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("marks intervals outside 48–72 s bad-interval and a window past 72 s missed, with no interpolation", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
    const after = (seconds: number) => windowRecord("host_example", prev, obs({ at: seconds * 1000, hostAt: H0 + seconds * 1000, busyTicks: seconds * 200, idleTicks: seconds * 800 }));
    expect(after(40).flags).toEqual(["bad-interval"]);
    expect(after(47.9).flags).toEqual(["bad-interval"]);
    expect(after(48.5).valid).toBe(true);
    expect(after(71).valid).toBe(true);
    expect(after(73).flags).toEqual(["missed"]);
    const gap = after(120);
    expect(gap.flags).toEqual(["missed"]); expect(gap.valid).toBe(false);
    expect(gap.busyPct).toBeNull(); expect(gap.busyMaxPct).toBeNull();
    // The window is still described, so a reader sees which time it would have covered.
    expect(recordSpan(gap)).toEqual([U0, U0 + 120_020]);
  });

  it("marks a decrease of any counter counter-reset, a change of CPU count cpus-changed, a change of tick no-host-sampler", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 5000, idleTicks: 5000 });
    expect(windowRecord("host_example", prev, obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 100, idleTicks: 60_000 })).flags).toEqual(["counter-reset"]);
    expect(windowRecord("host_example", prev, obs({ at: 60_000, hostAt: H0 + 60_000, cpus: 8, busyTicks: 17_000, idleTicks: 53_000 })).flags).toEqual(["cpus-changed"]);
    expect(windowRecord("host_example", prev, obs({ at: 60_000, hostAt: H0 + 60_000, tickMs: 4, busyTicks: 17_000, idleTicks: 53_000 })).flags).toEqual(["no-host-sampler"]);
  });

  it("can carry several flags at once and always lists them in a fixed order", () => {
    const prev = obs({ at: 0, hostAt: H0, busyTicks: 5000, idleTicks: 5000 });
    const r = windowRecord("host_example", prev, obs({ at: 60_000, dur: 2_000, hostAt: H0 + 59_000, cpus: 8, busyTicks: 100, idleTicks: 100, utcStep: 400 }));
    expect(r.flags).toEqual(CPU_FLAGS.filter(f => r.flags.includes(f)));
    expect(r.flags).toEqual(expect.arrayContaining(["bad-interval", "clock-skew", "cpus-changed", "counter-reset", "clock-drift"]));
  });
});

describe("records without a window", () => {
  const cur = obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 });
  it("records the minute that ends at a first read as unknown, flagged restart", () => {
    const r = baselineRecord("host_example", cur, "restart");
    expect(r).toMatchObject({ valid: false, flags: ["restart"], t: U0 - 60_000, cpus: 10, tickMs: 10, jitterMs: null, fromLoMs: null, toHiMs: null, busyMs: null, busyMaxPct: null });
    expect(cpuRecordSchema.parse(r)).toEqual(r);
  });
  it("records a failed read as host-offline or no-host-sampler for the minute that would have ended at it", () => {
    expect(failureRecord("host_example", "host-offline", U0 + 30_100)).toMatchObject({ valid: false, flags: ["host-offline"], t: U0, cpus: null, load1: null });
    expect(failureRecord("host_example", "no-host-sampler", U0 + 29_900).t).toBe(U0 - 60_000);
    expect(recordSpan(failureRecord("host_example", "host-offline", U0 + 60_000))).toEqual([U0, U0 + 60_000]);
  });
});

describe("record schema", () => {
  const valid = ok(windowRecord("host_example", obs({ at: 0, hostAt: H0, busyTicks: 0, idleTicks: 0 }), obs({ at: 60_000, hostAt: H0 + 60_000, busyTicks: 12_000, idleTicks: 48_000 })));
  it("has exactly the documented fields: whole-system numbers, nothing about processes, commands, directories or uses", () => {
    expect(Object.keys(valid).sort()).toEqual(["busyMaxPct", "busyMinPct", "busyMs", "busyPct", "capacityHighMs", "capacityLowMs", "cpus", "flags", "fromHiMs", "fromLoMs", "hostId", "idlePct", "jitterMs", "load1", "roundingMs", "systemPct", "t", "tickMs", "toHiMs", "toLoMs", "unaccountedMs", "userPct", "v", "valid"]);
    for (const extra of ["pid", "command", "cwd", "useId", "leaseId", "threadId", "processes"]) expect(cpuRecordSchema.safeParse({ ...valid, [extra]: 1 }).success).toBe(false);
  });
  it("rejects a record that contradicts itself", () => {
    expect(cpuRecordSchema.safeParse({ ...valid, valid: false }).success).toBe(false);
    expect(cpuRecordSchema.safeParse({ ...valid, flags: ["missed"] }).success).toBe(false);
    expect(cpuRecordSchema.safeParse({ ...valid, busyPct: null }).success).toBe(false);
    expect(cpuRecordSchema.safeParse({ ...valid, valid: false, flags: ["missed"] }).success).toBe(false); // measurements on an invalid record
    expect(cpuRecordSchema.safeParse({ ...valid, fromLoMs: null }).success).toBe(false);
    expect(cpuRecordSchema.safeParse({ ...valid, hostId: "../x" }).success).toBe(false);
    expect(cpuRecordSchema.safeParse({ ...valid, flags: ["nope"], valid: false }).success).toBe(false);
  });
});

describe("summary", () => {
  it("gives the share of valid records and, per flag, the number of records that carry it", () => {
    const records = [{ valid: true, flags: [] }, { valid: true, flags: [] }, { valid: false, flags: ["missed", "bad-interval"] }, { valid: false, flags: ["missed"] }] as CpuRecord[];
    expect(summarizeCpu(records)).toEqual({ records: 4, valid: 2, validShare: 0.5, flags: { missed: 2, "bad-interval": 1 } });
    expect(summarizeCpu([])).toEqual({ records: 0, valid: 0, validShare: null, flags: {} });
  });
});
