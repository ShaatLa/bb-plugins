import { setTimeout as sleep } from "node:timers/promises";
import { NoHostSampler, type CpuReading } from "./cpu-sample.js";
import { CPU_MINUTE_MS, baselineRecord, failureRecord, windowRecord, type CpuObservation, type CpuRecord } from "./cpu-series.js";
import type { CpuStore } from "./cpu-store.js";

/** A failed read is `no-host-sampler` when the machine answered with something that is not a verified reading (an old entry, a bad answer, a refusal), else it is offline. */
export function classifyCpuError(error: unknown): "host-offline" | "no-host-sampler" {
  const e = (error ?? {}) as { code?: unknown; message?: unknown };
  if (error instanceof NoHostSampler || (typeof e.message === "string" && e.message.startsWith("no-host-sampler"))) return "no-host-sampler";
  return ["unknown_method", "invalid_output", "invalid_response", "non_json_result", "handler_error", "invalid_input"].includes(String(e.code)) ? "no-host-sampler" : "host-offline";
}

export interface CpuSamplerOptions {
  now: () => number;
  /** Server monotonic clock in ms. */
  monotonic: () => number;
  /** Machines to read, this Mac first. */
  hosts: () => string[];
  enabled: () => boolean;
  read: (hostId: string, signal: AbortSignal) => Promise<CpuReading>;
  store: Pick<CpuStore, "append" | "prune">;
  warn: (message: string) => void;
  /** Spread of the read after the minute boundary, ms (default up to 300). */
  random?: () => number;
  timeoutMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
const READ_TIMEOUT_MS = 5000, JITTER_MS = 300;

/**
 * One reading per machine per UTC minute by the server's clock. Every reading becomes the next baseline, so a window always runs from the
 * previous reading to this one; nothing is interpolated, and a window that is not provably about a minute long is recorded invalid.
 * State is in memory only: a restart (or switching sampling off and on) begins again from a fresh baseline.
 */
export function createCpuSampler(options: CpuSamplerOptions) {
  const previous = new Map<string, CpuObservation>();
  /** Why a machine has no baseline although it did answer before: its last attempt failed. */
  const lost = new Map<string, "host-offline" | "no-host-sampler">();
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const wait = options.sleep ?? (async (ms, signal) => { await sleep(ms, undefined, { signal }); });

  async function sampleHost(hostId: string): Promise<CpuRecord> {
    const sendMono = options.monotonic(), sendUtc = options.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let reading: CpuReading | undefined, failure: "host-offline" | "no-host-sampler" | undefined;
    try { reading = await Promise.race([options.read(hostId, controller.signal), new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(new Error("CPU read timed out")), { once: true }))]); }
    catch (error) { failure = classifyCpuError(error); } finally { clearTimeout(timer); controller.abort(); }
    const recvMono = options.monotonic(), recvUtc = options.now();
    if (!reading) {
      previous.delete(hostId); lost.set(hostId, failure!);
      return failureRecord(hostId, failure!, (sendUtc + recvUtc) / 2);
    }
    const observation: CpuObservation = { sendMono, recvMono, sendUtc, recvUtc, reading };
    const before = previous.get(hostId), why = lost.get(hostId);
    previous.set(hostId, observation); lost.delete(hostId);
    return before ? windowRecord(hostId, before, observation) : baselineRecord(hostId, observation, why ?? "restart");
  }
  /** Reads every machine at once (one slow machine never delays another) and stores one record each. */
  async function step(): Promise<CpuRecord[]> {
    const hosts = options.hosts();
    for (const hostId of [...previous.keys(), ...lost.keys()]) if (!hosts.includes(hostId)) { previous.delete(hostId); lost.delete(hostId); }
    return Promise.all(hosts.map(async hostId => {
      const record = await sampleHost(hostId);
      try { await options.store.append(record); } catch (error) { options.warn(`Slots CPU record for ${hostId} not stored: ${String(error)}`); }
      return record;
    }));
  }
  let prunedDay = -1;
  async function prune() {
    const day = Math.floor(options.now() / 86_400_000);
    if (day === prunedDay) return;
    try { await options.store.prune(options.now()); prunedDay = day; } catch (error) { options.warn(`Slots CPU retention failed: ${String(error)}`); }
  }
  const reset = () => { previous.clear(); lost.clear(); };
  async function start(signal: AbortSignal) {
    let lastBoundary = -Infinity;
    while (!signal.aborted) {
      await prune();
      let boundary = Math.floor(options.now() / CPU_MINUTE_MS) * CPU_MINUTE_MS + CPU_MINUTE_MS;
      // A timer that fires a millisecond early must not read the same minute twice.
      if (boundary <= lastBoundary) boundary = lastBoundary + CPU_MINUTE_MS;
      lastBoundary = boundary;
      const target = boundary + Math.floor((options.random ?? Math.random)() * JITTER_MS);
      while (!signal.aborted && options.now() < target) await wait(Math.max(1, target - options.now()), signal).catch(() => {});
      if (signal.aborted) break;
      if (!options.enabled()) { reset(); continue; }
      try { await step(); } catch (error) { options.warn(`Slots CPU sampling failed: ${String(error)}`); }
    }
  }
  return { step, prune, start, reset, classify: classifyCpuError };
}
