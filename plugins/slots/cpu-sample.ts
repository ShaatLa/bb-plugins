import { execFile } from "node:child_process";
import { cpus as osCpus, loadavg } from "node:os";
import { promisify } from "node:util";

/**
 * One machine's CPU counters, read where the machine is. `readStartMs` and `readEndMs` are that machine's monotonic clock (ms)
 * before and after the read, so the server can bound how long the interval between two readings really was.
 * The counters are sums over all logical CPUs, in ticks of `tickMs`.
 */
export interface CpuReading {
  readStartMs: number; readEndMs: number; hostUtcMs: number; cpus: number; tickMs: number;
  ticks: { user: number; nice: number; system: number; idle: number }; load1: number;
}
/** The machine cannot give counters whose error bound is verified; the series marks the minute `no-host-sampler`. */
export class NoHostSampler extends Error {
  constructor(readonly reason: string) { super(`no-host-sampler: ${reason}`); this.name = "NoHostSampler"; }
}
/** Platforms where the counter units, granularity and accounting were checked (both Macs of this setup); others are refused. */
export const CPU_VERIFIED_PLATFORMS: readonly NodeJS.Platform[] = ["darwin"];
/** Ticks per second as the platform reports them (`getconf CLK_TCK`); libuv scales `os.cpus()` times by its integer quotient. */
const execFileAsync = promisify(execFile);
async function getconfClkTck(): Promise<number> {
  const { stdout } = await execFileAsync("getconf", ["CLK_TCK"], { timeout: 2000, maxBuffer: 4096 });
  return Number(stdout.trim());
}
let cachedClkTck: Promise<number> | undefined;
const clkTck = () => (cachedClkTck ??= getconfClkTck().catch(error => { cachedClkTck = undefined; throw error; }));

export interface CpuReadDeps {
  platform?: NodeJS.Platform;
  cpus?: () => { times: { user: number; nice: number; sys: number; idle: number; irq: number } }[];
  clkTck?: () => Promise<number>;
  /** System-wide monotonic clock in ms (survives a restart of this process, unlike `performance.now()`). */
  monotonic?: () => number;
  utc?: () => number;
  load1?: () => number;
}
const hrtimeMs = () => Number(process.hrtime.bigint()) / 1e6;

/**
 * Reads the machine's cumulative CPU counters. Throws `NoHostSampler` when the tick length is unknown, the platform's
 * counters were not verified, or a counter is not a whole number of ticks.
 */
export async function readCpuSample(deps: CpuReadDeps = {}): Promise<CpuReading> {
  const platform = deps.platform ?? process.platform;
  if (!CPU_VERIFIED_PLATFORMS.includes(platform)) throw new NoHostSampler(`counters not verified on ${platform}`);
  let hz: number;
  try { hz = await (deps.clkTck ?? clkTck)(); } catch { throw new NoHostSampler("tick length unknown"); }
  // libuv scales ticks by the integer 1000/hz, so only a divisor of 1000 keeps `tickMs` equal to the counters' real granularity.
  if (!Number.isInteger(hz) || hz < 1 || hz > 1000 || 1000 % hz !== 0) throw new NoHostSampler("tick length unknown");
  const tickMs = 1000 / hz;
  const monotonic = deps.monotonic ?? hrtimeMs;
  const readStartMs = monotonic();
  const list = (deps.cpus ?? osCpus)();
  const readEndMs = monotonic();
  if (!list.length) throw new NoHostSampler("no CPU counters");
  const sum = { user: 0, nice: 0, system: 0, idle: 0 };
  for (const cpu of list) {
    const { user, nice, sys, idle } = cpu.times;
    for (const value of [user, nice, sys, idle]) if (!Number.isSafeInteger(value) || value < 0 || value % tickMs !== 0) throw new NoHostSampler("counter is not a whole number of ticks");
    sum.user += user / tickMs; sum.nice += nice / tickMs; sum.system += sys / tickMs; sum.idle += idle / tickMs;
  }
  return { readStartMs, readEndMs, hostUtcMs: (deps.utc ?? Date.now)(), cpus: list.length, tickMs, ticks: sum, load1: (deps.load1 ?? (() => loadavg()[0]))() };
}
