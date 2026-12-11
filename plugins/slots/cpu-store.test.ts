import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The store's own `appendFile` can be made to fail once after it has written the line without its newline (a crash or a full disk part way through).
const partial = vi.hoisted(() => ({ failNext: false }));
vi.mock("node:fs/promises", async importOriginal => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, appendFile: (async (file: Parameters<typeof real.appendFile>[0], data: string, options?: Parameters<typeof real.appendFile>[2]) => {
    if (!partial.failNext) return real.appendFile(file, data, options);
    partial.failNext = false;
    await real.appendFile(file, data.replace(/\n$/, ""), options);
    throw new Error("disk failure");
  }) as typeof real.appendFile };
});
import { CpuStore } from "./cpu-store.js";
import { baselineRecord, failureRecord, type CpuRecord } from "./cpu-series.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const fresh = async () => { const dir = await mkdtemp(join(tmpdir(), "slots-cpu-")); dirs.push(dir); return { dir, store: new CpuStore(dir) }; };
const DAY = 86_400_000, T = Date.parse("2026-12-11T12:00:00Z");
/** A valid minute record at `t`, with its window one minute long. */
const minute = (t: number, hostId = "host_example"): CpuRecord => ({ v: 1, hostId, t, jitterMs: 12, valid: true, flags: [], cpus: 10, tickMs: 10, fromLoMs: t + 5, fromHiMs: t + 25, toLoMs: t + 60_005, toHiMs: t + 60_025,
  busyMs: 120_000, roundingMs: 200, unaccountedMs: 5, capacityLowMs: 599_990, capacityHighMs: 600_010, busyMaxPct: 20.04, busyMinPct: 19.96, busyPct: 20, userPct: 14, systemPct: 6, idlePct: 80, load1: 1.5 });
const read = (store: CpuStore, since: number, until: number, extra: { limit?: number; after?: string; hostId?: string; now?: number } = {}) => store.read(extra.hostId ?? "host_example", { since, until, now: extra.now ?? T + 3 * DAY, ...(extra.limit ? { limit: extra.limit } : {}), ...(extra.after ? { after: extra.after } : {}) });

describe("CpuStore", () => {
  it("keeps one JSONL file per machine and UTC day, one whole line per record", async () => {
    const { dir, store } = await fresh();
    await store.append(minute(T)); await store.append(minute(T + 60_000)); await store.append(minute(T + DAY));
    await store.append(minute(T, "host_other"));
    expect((await readdir(join(dir, "cpu"))).sort()).toEqual(["host_example", "host_other"]);
    expect((await readdir(join(dir, "cpu", "host_example"))).sort()).toEqual(["2026-12-11.jsonl", "2026-12-12.jsonl"]);
    const lines = (await readFile(join(dir, "cpu", "host_example", "2026-12-11.jsonl"), "utf8")).split("\n");
    expect(lines).toHaveLength(3); expect(lines[2]).toBe(""); expect(JSON.parse(lines[0]).t).toBe(T);
    expect(await store.hosts()).toEqual(["host_example", "host_other"]);
  });

  it("returns the records whose window or minute overlaps the interval, in write order, per machine", async () => {
    const { store } = await fresh();
    for (let i = 0; i < 10; i++) await store.append(minute(T + i * 60_000));
    await store.append(minute(T, "host_other"));
    const page = await read(store, T + 3 * 60_000, T + 5 * 60_000);
    // The minute starting at 2 min ends inside the interval (its window reaches 3 min + 25 ms), so it counts whole; the one at 5 min starts just after it.
    expect(page.records.map(r => (r.t - T) / 60_000)).toEqual([2, 3, 4]);
    expect(page.next).toBeNull(); expect(page.skipped).toBe(0);
    expect((await read(store, T, T + 1_000, { hostId: "host_other" })).records).toHaveLength(1);
    expect((await read(store, T, T + 1_000, { hostId: "host_unknown" })).records).toEqual([]);
    // A minute with no window is placed by t.
    await store.append(failureRecord("host_example", "host-offline", T + 12 * 60_000 + 30_000));
    expect((await read(store, T + 12 * 60_000 + 1_000, T + 12 * 60_000 + 2_000)).records.map(r => r.flags)).toEqual([["host-offline"]]);
  });

  it("pages with a stable cursor and the page limit, across days", async () => {
    const { store } = await fresh();
    const times = [T, T + 60_000, T + 120_000, T + DAY, T + DAY + 60_000];
    for (const t of times) await store.append(minute(t));
    const first = await read(store, T, T + 2 * DAY, { limit: 2 });
    expect(first.records.map(r => r.t)).toEqual(times.slice(0, 2)); expect(first.next).toBe("2026-12-11#1");
    const second = await read(store, T, T + 2 * DAY, { limit: 2, after: first.next! });
    expect(second.records.map(r => r.t)).toEqual(times.slice(2, 4)); expect(second.next).toBe("2026-12-12#0");
    const third = await read(store, T, T + 2 * DAY, { limit: 2, after: second.next! });
    expect(third.records.map(r => r.t)).toEqual(times.slice(4)); expect(third.next).toBeNull();
    // Records appended after the first page do not move the cursor.
    await store.append(minute(T + DAY + 120_000));
    expect((await read(store, T, T + 2 * DAY, { limit: 2, after: second.next! })).records.map(r => r.t)).toEqual([times[4], T + DAY + 120_000]);
    await expect(read(store, T, T + DAY, { after: "nonsense" })).rejects.toThrow("Invalid cursor");
  });

  it("skips lines that are not strict records and counts them", async () => {
    const { dir, store } = await fresh();
    await store.append(minute(T));
    const file = join(dir, "cpu", "host_example", "2026-12-11.jsonl");
    await appendFile(file, JSON.stringify({ ...minute(T + 60_000), pid: 123 }) + "\n");
    await appendFile(file, JSON.stringify({ ...minute(T + 120_000), valid: false }) + "\n");
    await appendFile(file, "not json\n");
    await appendFile(file, JSON.stringify(minute(T + 180_000, "host_other")) + "\n");
    await appendFile(file, JSON.stringify(minute(T + 240_000)) + "\n");
    const page = await read(store, T - 1000, T + DAY);
    expect(page.records.map(r => r.t)).toEqual([T, T + 240_000]); expect(page.skipped).toBe(4);
  });

  it("never joins a record to a torn last line left by a crash", async () => {
    const { dir, store } = await fresh();
    await store.append(minute(T));
    const file = join(dir, "cpu", "host_example", "2026-12-11.jsonl");
    await appendFile(file, JSON.stringify(minute(T + 60_000)).slice(0, 80));
    const restarted = new CpuStore(dir);
    await restarted.append(minute(T + 120_000));
    const page = await read(restarted, T - 1000, T + DAY);
    expect(page.records.map(r => r.t)).toEqual([T, T + 120_000]); expect(page.skipped).toBe(1);
  });

  it("repairs a line left without its newline by a failed append before the next append in the same process", async () => {
    const { dir, store } = await fresh();
    await store.append(minute(T));
    partial.failNext = true;
    await expect(store.append(minute(T + 60_000))).rejects.toThrow("disk failure");
    await store.append(minute(T + 120_000));
    const file = join(dir, "cpu", "host_example", "2026-12-11.jsonl");
    const lines = (await readFile(file, "utf8")).split("\n");
    // No merged line: every line is one whole record, or the failed minute's whole record that only lacked its newline.
    for (const line of lines.filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
    const page = await read(store, T - 1000, T + DAY);
    expect(page.records.map(r => r.t)).toContain(T + 120_000); expect(page.records.map(r => r.t)).toContain(T);
    expect(page.records.map(r => r.t).sort()).toEqual([T, T + 60_000, T + 120_000]); expect(page.skipped).toBe(0);
  });

  it("writes concurrent records as whole lines", async () => {
    const { dir, store } = await fresh();
    await Promise.all(Array.from({ length: 60 }, (_, i) => store.append(minute(T + i * 60_000))));
    const lines = (await readFile(join(dir, "cpu", "host_example", "2026-12-11.jsonl"), "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(60); for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("refuses a record that is not strict and a machine id that is not a plain id", async () => {
    const { dir, store } = await fresh();
    await expect(store.append({ ...minute(T), pid: 1 } as unknown as CpuRecord)).rejects.toThrow();
    await expect(store.append(minute(T, "../escape"))).rejects.toThrow();
    await expect(store.read("../escape", { since: 0, until: 1, now: T })).rejects.toThrow("Invalid machine id");
    expect(await store.hosts()).toEqual([]); expect(dir).toBeTruthy();
  });

  it("keeps seven days: older day files are deleted, and an older record is never returned", async () => {
    const { dir, store } = await fresh();
    for (const days of [0, 1, 6, 7, 8, 9]) await store.append(minute(T - days * DAY));
    const now = T;
    // Day files wholly older than now - 7 d are removed; the day that still holds part of the last seven days stays.
    expect((await store.prune(now)).sort()).toEqual(["host_example/2026-12-02.jsonl", "host_example/2026-12-03.jsonl"]);
    expect((await readdir(join(dir, "cpu", "host_example"))).sort()).toEqual(["2026-12-04.jsonl", "2026-12-05.jsonl", "2026-12-10.jsonl", "2026-12-11.jsonl"]);
    // Before the next prune the reader already drops what is older than seven days (the minute at -7 d ends before the horizon... the one at -6 d does not).
    const { store: other } = await fresh();
    for (const days of [8, 7, 6]) await other.append(minute(T - days * DAY + 12 * 3_600_000 - 12 * 3_600_000));
    const visible = await read(other, T - 10 * DAY, T, { now });
    expect(visible.records.map(r => Math.round((T - r.t) / DAY))).toEqual([7, 6]);
  });

  it("deletes day files of an expired machine entirely and leaves unrelated files alone", async () => {
    const { dir, store } = await fresh();
    await store.append(minute(T - 20 * DAY)); await mkdir(join(dir, "cpu", "host_example"), { recursive: true });
    await writeFile(join(dir, "cpu", "host_example", "notes.txt"), "keep"); await utimes(join(dir, "cpu", "host_example", "notes.txt"), 1, 1);
    expect(await store.prune(T)).toEqual(["host_example/2026-11-21.jsonl"]);
    expect(await readdir(join(dir, "cpu", "host_example"))).toEqual(["notes.txt"]);
  });

  it("stores no field outside the whole-machine record, whatever kind of record it is", async () => {
    const { dir, store } = await fresh();
    await store.append(failureRecord("host_example", "host-offline", T));
    await store.append(baselineRecord("host_example", { sendMono: 0, recvMono: 5, sendUtc: T, recvUtc: T + 5, reading: { readStartMs: 0, readEndMs: 1, hostUtcMs: T, cpus: 4, tickMs: 10, ticks: { user: 1, nice: 0, system: 1, idle: 1 }, load1: 1 } }, "restart"));
    await store.append(minute(T + 60_000));
    const text = await readFile(join(dir, "cpu", "host_example", "2026-12-11.jsonl"), "utf8");
    for (const word of ["pid", "command", "cmd", "cwd", "useId", "leaseId", "threadId", "process", "argv"]) expect(text).not.toContain(`"${word}`);
  });
});
