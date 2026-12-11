import { z } from "zod";
import type { CpuReading } from "./cpu-sample.js";

/** Why a minute's record cannot be used: it says "unknown", never "idle". */
export const CPU_FLAGS = ["missed", "restart", "counter-reset", "clock-skew", "clock-drift", "cpus-changed", "bad-interval", "host-offline", "no-host-sampler"] as const;
export type CpuFlag = (typeof CPU_FLAGS)[number];
export const CPU_MINUTE_MS = 60_000;
/** A window is usable when its true length is certainly within 80–120% of a minute. */
export const CPU_WINDOW_MIN_MS = 48_000;
export const CPU_WINDOW_MAX_MS = 72_000;
/** A call that takes longer leaves the counter read too uncertain in time. */
export const CPU_CALL_MAX_MS = 1_000;
/** Largest step of the server's UTC clock against its monotonic clock between two calls. */
export const CPU_UTC_STEP_MS = 100;
/** How far the machine's own UTC may be from the call that fetched it. */
export const CPU_HOST_UTC_SLACK_MS = 1_000;
/** The counters must account for at least this share of the elapsed CPU time; verified 99–100% on both Macs (idle time is the part some CPU states leave out). */
export const CPU_ACCOUNTED_MIN_RATIO = 0.95;
export const CPU_RETENTION_MS = 7 * 86_400_000;
export const CPU_PAGE_MAX = 10_080;
/** `<UTC day>#<line index>` of the last record of a page. */
export const CPU_CURSOR = /^(\d{4}-\d\d-\d\d)#(\d{1,9})$/;

const ms = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const amount = z.number().min(0).max(1e15);
const pct = z.number().min(0).max(100);
export const CPU_HOST_ID = /^[A-Za-z0-9_-]{1,200}$/;
/** One minute of one machine's whole-system CPU use. Absolute milliseconds, with percentages derived from them. No process, command, directory or use data. */
export const cpuRecordSchema = z.object({
  v: z.literal(1), hostId: z.string().regex(CPU_HOST_ID), t: ms, jitterMs: z.number().int().min(-CPU_MINUTE_MS).max(CPU_MINUTE_MS).nullable(),
  valid: z.boolean(), flags: z.array(z.enum(CPU_FLAGS)).max(CPU_FLAGS.length),
  cpus: z.number().int().min(1).max(4096).nullable(), tickMs: z.number().positive().max(1000).nullable(),
  fromLoMs: ms.nullable(), fromHiMs: ms.nullable(), toLoMs: ms.nullable(), toHiMs: ms.nullable(),
  busyMs: amount.nullable(), roundingMs: amount.nullable(), unaccountedMs: amount.nullable(), capacityLowMs: amount.nullable(), capacityHighMs: amount.nullable(),
  busyMaxPct: pct.nullable(), busyMinPct: pct.nullable(), busyPct: pct.nullable(), userPct: pct.nullable(), systemPct: pct.nullable(), idlePct: pct.nullable(),
  load1: z.number().min(0).max(1e6).nullable(),
}).strict().superRefine((r, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  if (new Set(r.flags).size !== r.flags.length) fail("flags must be unique");
  if (r.valid !== (r.flags.length === 0)) fail("a record is valid exactly when it has no flags");
  const window = [r.fromLoMs, r.fromHiMs, r.toLoMs, r.toHiMs];
  if (window.some(v => v === null) && window.some(v => v !== null)) fail("window ends are all present or all absent");
  if (r.fromLoMs !== null && r.fromHiMs !== null && r.toLoMs !== null && r.toHiMs !== null && (r.fromLoMs > r.fromHiMs || r.toLoMs > r.toHiMs || r.fromLoMs > r.toHiMs)) fail("window ends are out of order");
  const derived = [r.busyMs, r.roundingMs, r.unaccountedMs, r.capacityLowMs, r.capacityHighMs, r.busyMaxPct, r.busyMinPct, r.busyPct, r.userPct, r.systemPct, r.idlePct];
  if (r.valid && [r.cpus, r.tickMs, r.load1, ...window, ...derived].some(v => v === null)) fail("a valid record carries every field");
  if (!r.valid && derived.some(v => v !== null)) fail("an invalid record carries no measurement");
  if (r.valid && r.busyMinPct! > r.busyMaxPct!) fail("busyMinPct exceeds busyMaxPct");
});
export type CpuRecord = z.infer<typeof cpuRecordSchema>;

/** One successful read as the server saw it: its own clocks around the call and the machine's answer. */
export interface CpuObservation { sendMono: number; recvMono: number; sendUtc: number; recvUtc: number; reading: CpuReading }

const nearestMinute = (at: number) => Math.round(at / CPU_MINUTE_MS) * CPU_MINUTE_MS;
const round2 = (x: number) => Math.round(x * 100) / 100;
const ceil2 = (x: number) => Math.ceil(x * 100) / 100;
const floor2 = (x: number) => Math.floor(x * 100) / 100;
const mid = (o: CpuObservation) => (o.sendUtc + o.recvUtc) / 2;
const blank = (hostId: string, t: number, flags: CpuFlag[]): CpuRecord => ({
  v: 1, hostId, t, jitterMs: null, valid: false, flags, cpus: null, tickMs: null, fromLoMs: null, fromHiMs: null, toLoMs: null, toHiMs: null,
  busyMs: null, roundingMs: null, unaccountedMs: null, capacityLowMs: null, capacityHighMs: null, busyMaxPct: null, busyMinPct: null, busyPct: null, userPct: null, systemPct: null, idlePct: null, load1: null,
});

/** A minute whose read failed: the machine was unreachable, or answered something that is not a verified reading. */
export function failureRecord(hostId: string, flag: "host-offline" | "no-host-sampler", at: number): CpuRecord {
  return blank(hostId, nearestMinute(at - CPU_MINUTE_MS), [flag]);
}
/** A read with nothing to compare it with (the sampler just started, or the last read was lost): the minute that ends here is unknown. */
export function baselineRecord(hostId: string, cur: CpuObservation, flag: "restart" | "host-offline" | "no-host-sampler"): CpuRecord {
  return { ...blank(hostId, nearestMinute(mid(cur) - CPU_MINUTE_MS), [flag]), cpus: cur.reading.cpus, tickMs: cur.reading.tickMs, load1: round2(cur.reading.load1) };
}

/** The window's ends as ranges in the server's UTC; a clock that stepped backwards leaves them unknown rather than out of order. */
function windowEnds(prev: CpuObservation, cur: CpuObservation) {
  const fromLoMs = Math.floor(prev.sendUtc), fromHiMs = Math.ceil(prev.recvUtc), toLoMs = Math.floor(cur.sendUtc), toHiMs = Math.ceil(cur.recvUtc);
  const ordered = fromLoMs >= 0 && fromLoMs <= fromHiMs && toLoMs <= toHiMs && fromLoMs <= toHiMs;
  return ordered ? { fromLoMs, fromHiMs, toLoMs, toHiMs } : { fromLoMs: null, fromHiMs: null, toLoMs: null, toHiMs: null };
}
/**
 * The record of the window between two reads. The true time between the two counter reads is bounded twice, by the machine's monotonic
 * clock around its reads and by the server's monotonic clock around its calls; the two ranges must overlap, and the capacity is bounded both
 * ways by their hull (a range that is right whichever clock ran true; a slow or fast host clock cannot narrow the server's bound).
 * Busy time is bounded from above with the smallest capacity and from below with the largest; the clocks of two machines are never compared directly.
 */
export function windowRecord(hostId: string, prev: CpuObservation, cur: CpuObservation): CpuRecord {
  const p = prev.reading, c = cur.reading;
  const fromMid = mid(prev), t = nearestMinute(fromMid);
  const flags = new Set<CpuFlag>();
  if (prev.recvMono - prev.sendMono > CPU_CALL_MAX_MS || cur.recvMono - cur.sendMono > CPU_CALL_MAX_MS) flags.add("bad-interval");
  // The server's UTC clock must have moved like its monotonic clock, and the machine's own UTC must agree with the call that fetched it.
  if (Math.abs((cur.sendUtc - prev.sendUtc) - (cur.sendMono - prev.sendMono)) > CPU_UTC_STEP_MS || Math.abs((cur.recvUtc - prev.recvUtc) - (cur.recvMono - prev.recvMono)) > CPU_UTC_STEP_MS) flags.add("clock-skew");
  for (const o of [prev, cur]) if (o.reading.hostUtcMs < o.sendUtc - CPU_HOST_UTC_SLACK_MS || o.reading.hostUtcMs > o.recvUtc + CPU_HOST_UTC_SLACK_MS) flags.add("clock-skew");
  if (p.cpus !== c.cpus) flags.add("cpus-changed");
  if (p.tickMs !== c.tickMs) flags.add("no-host-sampler");
  const keys = ["user", "nice", "system", "idle"] as const;
  if (keys.some(k => c.ticks[k] < p.ticks[k])) flags.add("counter-reset");
  // The error bound below assumes `nice` never moves (verified on both Macs): the busy sum is then two quantized counters, user and system, two ticks per CPU.
  // A moving `nice` makes it three, so such a window is not a verified reading.
  if (c.ticks.nice !== p.ticks.nice) flags.add("no-host-sampler");
  // A UTC bracket that is reversed (the clock stepped back inside a call) is a clock step, not a missing window.
  const ends = windowEnds(prev, cur);
  if (ends.fromLoMs === null) flags.add("clock-skew");
  const hostLo = c.readStartMs - p.readEndMs, hostHi = c.readEndMs - p.readStartMs, serverLo = cur.sendMono - prev.recvMono, serverHi = cur.recvMono - prev.sendMono;
  const lo = Math.min(hostLo, serverLo), hi = Math.max(hostHi, serverHi);
  if (hostLo > serverHi || serverLo > hostHi) flags.add("clock-drift");
  else if (lo > CPU_WINDOW_MAX_MS) flags.add("missed");
  else if (lo < CPU_WINDOW_MIN_MS || hi > CPU_WINDOW_MAX_MS) flags.add("bad-interval");
  const cpus = c.cpus, tick = c.tickMs;
  const capacityLowMs = Math.floor(cpus * Math.max(lo, 0) * 1000) / 1000, capacityHighMs = Math.ceil(cpus * Math.max(hi, 0) * 1000) / 1000;
  const delta = (k: (typeof keys)[number]) => c.ticks[k] - p.ticks[k];
  const busyTicks = delta("user") + delta("nice") + delta("system"), accountedTicks = busyTicks + delta("idle");
  const busyMs = busyTicks * tick, accountedMs = accountedTicks * tick, roundingMs = 2 * cpus * tick;
  // The counters must account for the elapsed time they claim to count; a source that does not is not a verified sampler.
  if (!flags.has("clock-drift") && !flags.has("counter-reset") && !flags.has("cpus-changed") && !flags.has("no-host-sampler")
    && (accountedMs < CPU_ACCOUNTED_MIN_RATIO * capacityLowMs || accountedMs > capacityHighMs + 4 * cpus * tick)) flags.add("no-host-sampler");
  const base = { ...blank(hostId, t, CPU_FLAGS.filter(f => flags.has(f))), jitterMs: Math.round(fromMid - t), cpus, tickMs: tick, load1: round2(c.load1), ...ends };
  if (flags.size) return base;
  // Whatever the counters leave out of the elapsed time is counted as possibly busy in the upper bound: nothing says which state it belonged to.
  const unaccountedMs = Math.max(0, capacityHighMs - accountedMs);
  const middle = (capacityLowMs + capacityHighMs) / 2;
  const userPct = Math.min(100, round2((delta("user") + delta("nice")) * tick / middle * 100));
  const systemPct = Math.min(100 - userPct, round2(delta("system") * tick / middle * 100));
  return { ...base, valid: true, flags: [], busyMs, roundingMs, unaccountedMs: Math.ceil(unaccountedMs * 1000) / 1000, capacityLowMs, capacityHighMs,
    busyMaxPct: Math.min(100, ceil2((busyMs + roundingMs + unaccountedMs) / capacityLowMs * 100)),
    busyMinPct: Math.min(100, Math.max(0, floor2((busyMs - roundingMs) / capacityHighMs * 100))),
    busyPct: Math.min(100, round2(busyMs / middle * 100)), userPct, systemPct, idlePct: round2(Math.max(0, 100 - userPct - systemPct)) };
}

/** The part of the timeline a record covers: its window when it has one, else the minute starting at `t`. */
export function recordSpan(r: Pick<CpuRecord, "t" | "fromLoMs" | "toHiMs">): [number, number] {
  return r.fromLoMs !== null && r.toHiMs !== null ? [r.fromLoMs, r.toHiMs] : [r.t, r.t + CPU_MINUTE_MS];
}
export interface CpuSummary { records: number; valid: number; validShare: number | null; flags: Partial<Record<CpuFlag, number>> }
/** The share of valid records and, per flag, how many records carry it (a record can carry several). */
export function summarizeCpu(records: readonly Pick<CpuRecord, "valid" | "flags">[]): CpuSummary {
  const flags: Partial<Record<CpuFlag, number>> = {};
  for (const r of records) for (const f of r.flags) flags[f] = (flags[f] ?? 0) + 1;
  const valid = records.filter(r => r.valid).length;
  return { records: records.length, valid, validShare: records.length ? Math.round(valid / records.length * 10000) / 10000 : null, flags };
}
