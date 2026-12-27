import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, mkdir, writeFile, rename, appendFile, readdir, unlink, statfs } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { homedir, loadavg, platform } from "node:os";
import { createServer } from "node:net";
import type { AuditEvent } from "./contract.js";

export function parseMemoryPressure(text: string): number {
  const match = text.match(/System-wide memory free percentage:\s*(\d+(?:\.\d+)?)%/);
  if (!match || +match[1] > 100) throw new Error("Missing memory_pressure reading");
  return +match[1];
}
export function parseMeminfo(text: string): number {
  const total = text.match(/^MemTotal:\s*(\d+) kB$/m);
  const available = text.match(/^MemAvailable:\s*(\d+) kB$/m);
  if (!total || !available || +total[1] <= 0 || +available[1] > +total[1]) throw new Error("Invalid meminfo");
  return +available[1] / +total[1] * 100;
}
/** Read the volume used by the mirror store, falling back only when a parent is absent. */
export async function diskFreeBytes(home = homedir(), read: (path: string) => Promise<{ bavail: number; bsize: number }> = statfs): Promise<number | null> {
  for (const path of [join(home, ".bb-slots", "work"), join(home, ".bb-slots"), home]) {
    try {
      const { bavail, bsize } = await read(path);
      const bytes = bavail * bsize;
      return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return null;
}
export async function metrics(): Promise<{ memFreePct: number; load1: number; diskFreeBytes?: number | null }> {
  return { ...await memoryReadings(), diskFreeBytes: await diskFreeBytes() };
}
/** Memory and load alone, for a caller that measures the disk itself. */
export async function memoryReadings(): Promise<{ memFreePct: number; load1: number }> {
  let memFreePct: number;
  if (platform() === "darwin") {
    const { stdout } = await promisify(execFile)("/usr/bin/memory_pressure", [], { timeout: 2000, maxBuffer: 65536 });
    memFreePct = parseMemoryPressure(stdout);
  } else if (platform() === "linux") memFreePct = parseMeminfo(await readFile("/proc/meminfo", "utf8"));
  else throw new Error("Unsupported metrics platform");
  return { memFreePct, load1: loadavg()[0] };
}
export async function probePort(port: number): Promise<boolean> {
  const servers: ReturnType<typeof createServer>[] = [];
  try {
    for (const host of ["127.0.0.1", "::1"]) {
      const server = createServer(); servers.push(server);
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen({ host, port, ipv6Only: true, exclusive: true }, resolve);
        });
      } catch (error) {
        if (host === "::1" && ["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
        return false;
      }
    }
    return true;
  } finally {
    await Promise.all(servers.filter(s => s.listening).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
  }
}
export function parseSince(value: string, now: number): number {
  const duration = value.match(/^(\d+(?:\.\d+)?)(s|m|h|d)$/);
  const at = duration ? now - +duration[1] * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[duration[2]]!) :
    /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(at) || at < 0) throw new Error("since must be a duration (2h) or ISO timestamp");
  return at;
}
export const placeKey = (e: AuditEvent) => `${e.seq}:${e.at}:${e.useId ?? e.leaseId}`;
export class DiskStore {
  lastSaved?: string;
  constructor(readonly dir: string) {}
  async load(): Promise<unknown | undefined> {
    try { const text = await readFile(join(this.dir, "state.json"), "utf8"); const state = JSON.parse(text); this.lastSaved = JSON.stringify(state); return state; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }
  async save(serialized: string) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, "state.json.tmp"), serialized, { mode: 0o600 });
    await rename(join(this.dir, "state.json.tmp"), join(this.dir, "state.json"));
    this.lastSaved = serialized;
  }
  async loadConfig(): Promise<unknown | undefined> {
    try { return JSON.parse(await readFile(join(this.dir, "config.json"), "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }
  async saveConfig(values: unknown) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, "config.json.tmp"), JSON.stringify({ version: 1, values }), { mode: 0o600 });
    await rename(join(this.dir, "config.json.tmp"), join(this.dir, "config.json"));
  }
  /** The input copies Slots still has to remove; kept beside state.json so one restart or crash loses none. */
  async loadInputs(): Promise<unknown[]> {
    try { const value = JSON.parse(await readFile(join(this.dir, "input-staging.json"), "utf8")); return Array.isArray(value) ? value : []; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }
  async saveInputs(records: unknown[]) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, "input-staging.json.tmp"), JSON.stringify(records), { mode: 0o600 });
    await rename(join(this.dir, "input-staging.json.tmp"), join(this.dir, "input-staging.json"));
  }
  async audit(event: AuditEvent) {
    await mkdir(this.dir, { recursive: true });
    await appendFile(join(this.dir, `${new Date(event.at).toISOString().slice(0, 10)}.jsonl`), JSON.stringify(event) + "\n", { mode: 0o600 });
  }
  async prune(now: number): Promise<string[]> {
    await mkdir(this.dir, { recursive: true });
    const { kept, expired } = await this.days(now);
    for (const name of expired) await unlink(join(this.dir, name));
    return kept;
  }
  /** The day files, oldest first, split by the retention rule. */
  private async days(now: number): Promise<{ kept: string[]; expired: string[] }> {
    const kept: string[] = [], expired: string[] = [];
    for (const name of (await readdir(this.dir)).filter(n => /^\d{4}-\d\d-\d\d\.jsonl$/.test(n)).sort()) {
      (Date.parse(name.slice(0, 10)) + 86400000 < now - 14 * 86400000 ? expired : kept).push(name);
    }
    return { kept, expired };
  }
  async logs(since: number, limit: number, now: number, hostId?: string): Promise<AuditEvent[]> {
    const result: AuditEvent[] = [];
    for await (const event of this.events(now)) {
      if (event.at >= since && (!hostId || event.hostId === hostId)) {
        result.push(event); if (result.length > limit) result.shift();
      }
    }
    return result;
  }
  /** Placement records oldest first; copies replayed after a crash are read once. */
  async places(now: number, withEnds = false, keyOf: (event: AuditEvent) => string = placeKey, files?: string[]): Promise<AuditEvent[]> {
    const result: AuditEvent[] = [], seen = new Set<string>();
    for await (const event of this.events(now, withEnds ? '"type":"place' : '"type":"place"', files)) {
      const key = keyOf(event);
      if ((event.type === "place" || (withEnds && event.type === "place-end")) && !seen.has(key)) { seen.add(key); result.push(event); }
    }
    return result;
  }
  /**
   * The `place` and `place-end` records for `bb slots explain`, a read that changes nothing: expired day files are skipped,
   * not removed. Only records equal in every field are one, so two that disagree both reach the reader. `from` is the oldest day read.
   */
  async trace(now: number): Promise<{ from?: number; events: AuditEvent[] }> {
    const { kept } = await this.days(now).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kept: [] as string[] };
      throw error;
    });
    // A replay from the state outbox may write the same record with its fields in another order.
    const events = await this.places(now, true, event => JSON.stringify(Object.entries(event).sort(([a], [b]) => a.localeCompare(b))), kept);
    return { ...(kept.length ? { from: Date.parse(kept[0].slice(0, 10)) } : {}), events };
  }
  /** Every retained `input` event, oldest first. */
  async inputs(now: number): Promise<AuditEvent[]> {
    const result: AuditEvent[] = [];
    for await (const event of this.events(now, '"type":"input"')) if (event.type === "input") result.push(event);
    return result;
  }
  /** The last 50 `observer-delivery` records, newest first. */
  async deliveries(now: number): Promise<AuditEvent[]> {
    const result: AuditEvent[] = [];
    for await (const event of this.events(now, '"type":"observer-delivery"')) if (event.type === "observer-delivery") result.push(event);
    return result.slice(-50).reverse();
  }
  /** Every retained `clock-resync` event, oldest first. */
  async clocks(now: number): Promise<AuditEvent[]> {
    const result: AuditEvent[] = [];
    for await (const event of this.events(now, '"type":"clock-resync"')) if (event.type === "clock-resync") result.push(event);
    return result;
  }
  private async *events(now: number, contains?: string, files?: string[]): AsyncGenerator<AuditEvent> {
    for (const name of files ?? await this.prune(now)) {
      const lines = createInterface({ input: createReadStream(join(this.dir, name)), crlfDelay: Infinity });
      for await (const line of lines) if (line && (!contains || line.includes(contains))) yield JSON.parse(line) as AuditEvent;
    }
  }
}
