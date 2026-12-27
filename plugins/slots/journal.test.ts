// How often the daily audit files are opened, and that results stay the same when they are read once.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { cp, mkdtemp, rm, writeFile, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { register } from "./server.js";
import { DiskStore } from "./runtime.js";
import { initialState } from "./core/index.js";
import type { AuditEvent, PlacementSummary, StatusView } from "./contract.js";

const opened = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, createReadStream: (...args: Parameters<typeof fs.createReadStream>) => { opened.push(String(args[0])); return fs.createReadStream(...args); } };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); opened.length = 0; });

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-07T12:00:00Z");
const at = (iso: string) => Date.parse(`2026-${iso}Z`);
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
/** The names of the audit files opened since the last call, in order. */
const takeOpened = () => opened.splice(0).map(path => basename(path));
/** The 14 retained days that end today. */
const DAYS = Array.from({ length: 14 }, (_, i) => day(NOW - (13 - i) * DAY));

async function folder() {
  const path = await mkdtemp(join(tmpdir(), "slots-journal-"));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
}
let seq = 0;
const event = (time: number, type: AuditEvent["type"], fields: Partial<AuditEvent> = {}): AuditEvent => ({ seq: ++seq, at: time, type, hostId: "local", ...fields });
/** Writes each event into the file of its UTC day, keeping the given order; every retained day gets a file. */
async function journal(path: string, events: AuditEvent[]) {
  for (const name of new Set([...DAYS, ...events.map(e => day(e.at))])) {
    await writeFile(join(path, `${name}.jsonl`), events.filter(e => day(e.at) === name).map(e => JSON.stringify(e) + "\n").join(""));
  }
}

describe("log reading", () => {
  async function fixture() {
    const path = await folder();
    const events = [
      event(at("11-04T08:00:00"), "gate"),
      // Not in time order inside the day.
      event(at("11-05T23:59:59.999"), "gate"),
      event(at("11-05T10:00:00"), "gate"),
      event(at("11-06T00:00:00"), "gate"),
      event(at("11-06T09:00:00"), "gate", { hostId: "host_example" }),
      event(at("11-07T11:00:00"), "gate"),
    ];
    await journal(path, events);
    const store = new DiskStore(path);
    const read = async (since: number, hostId?: string, limit = 100) => (await store.logs(since, limit, NOW, hostId)).map(e => e.seq);
    return { path, events, read, seqs: events.map(e => e.seq) };
  }

  it("includes the since instant and opens only the files from that day on", async () => {
    const { read, seqs } = await fixture();
    expect(await read(at("11-07T11:00:00"))).toEqual([seqs[5]]);
    expect(takeOpened()).toEqual(["2026-11-07.jsonl"]);
    expect(await read(at("11-05T23:59:59.999"))).toEqual([seqs[1], seqs[3], seqs[4], seqs[5]]);
    expect(takeOpened()).toEqual(["2026-11-05.jsonl", "2026-11-06.jsonl", "2026-11-07.jsonl"]);
    expect(await read(at("11-06T00:00:00"))).toEqual([seqs[3], seqs[4], seqs[5]]);
    expect(takeOpened()).toEqual(["2026-11-06.jsonl", "2026-11-07.jsonl"]);
  });

  it("filters by machine, keeps the last records of the file order and returns nothing for a later since", async () => {
    const { read, seqs } = await fixture();
    expect(await read(at("11-06T00:00:00"), "host_example")).toEqual([seqs[4]]);
    expect(await read(at("11-05T00:00:00"), undefined, 2)).toEqual([seqs[4], seqs[5]]);
    takeOpened();
    expect(await read(at("11-08T00:00:00"))).toEqual([]);
    expect(takeOpened()).toEqual([]);
  });

  it("reads every retained day without since and still removes expired files that since skips", async () => {
    const { path, read, seqs } = await fixture();
    expect(await read(0)).toEqual(seqs);
    expect(takeOpened()).toEqual(DAYS.map(name => `${name}.jsonl`));
    await writeFile(join(path, "2026-10-01.jsonl"), "expired\n");
    await read(at("11-07T00:00:00"));
    expect(await readdir(path)).not.toContain("2026-10-01.jsonl");
  });
});

async function setup(path: string) {
  let now = NOW;
  const store = new DiskStore(path);
  const send = vi.fn(async (..._args: unknown[]) => ({ threadId: "b" }));
  const host = createFakePluginHost({ pluginId: "slots", agentSkillIds: ["slots"], sdk: {
    hosts: { get: async () => ({ ...makeHostResponse({ id: "local", name: "Work laptop" }), connectMachineId: null, threadStorageRootPath: null }) },
    system: { config: async () => ({ primaryHostId: "local" }) },
    projects: { list: async () => [{ id: "proj_a", name: "A" }] },
    environments: { get: async () => ({ hostId: "local" }) },
    threads: { get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, environmentId: "env" }), send },
  } });
  const { invoke } = await register(host.bb, { cores: () => 18, totalMemory: () => 64 * 1024 ** 3, store, now: () => now, monotonic: () => 0,
    metrics: async () => ({ memFreePct: 75, load1: 1 }), diskFree: async () => null,
    presence: async () => ({ idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 }) });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const call = async <T>(method: Parameters<typeof invoke>[0], params: Record<string, unknown> = {}) => {
    const result = await invoke(method, params);
    if (!result.ok) throw new Error(result.error.message);
    return result.data as T;
  };
  /** One sampler pass, until `done` holds. */
  async function samplerPass(done: () => boolean) {
    const service = host.harness.behavior.runService("sampler");
    try { await vi.waitFor(() => expect(done()).toBe(true)); }
    finally { service.controller.abort(); await service.done; }
  }
  /** The daily digest message, once the sampler has sent it. */
  const digest = () => send.mock.calls.map(call => JSON.stringify(call)).find(text => text.includes("Heavy work, last "));
  return { invoke, call, send, samplerPass, digest, store, setNow: (time: number) => { now = time; } };
}

/** Runs over two midnights, a retry, a replayed copy, another project, a carried input and more deliveries than status keeps. */
async function history() {
  const path = await folder();
  const run = (useId: string, start: string, end: string, fields: Partial<AuditEvent> = {}) => {
    const base = { leaseId: `lease-${useId}`, useId, threadId: "a" };
    return [event(at(start), "place", { ...base, placeReason: "direct", placement: "local", timed: true, projectId: "proj_a", ...fields }), event(at(end), "place-end", base)];
  };
  const crossing = run("use-1", "11-05T23:59:00", "11-06T00:01:00");
  const events = [
    ...crossing,
    crossing[0], // written again after a crash
    ...run("use-2", "11-06T23:59:30", "11-06T23:59:40"),
    ...run("use-3", "11-07T00:00:30", "11-07T00:00:50", { retryOf: "use-2" }),
    ...run("use-4", "11-07T10:00:00", "11-07T10:00:30", { projectId: "proj_b" }),
    event(at("11-05T12:00:00"), "input", { useId: "use-1", threadId: "a", projectId: "proj_a", outcome: "staged", files: 2, bytes: 10 }),
    event(at("11-06T12:00:00"), "input", { useId: "use-1", threadId: "a", projectId: "proj_a", outcome: "cleaned" }),
    event(at("11-06T12:30:00"), "clock-resync", { clock: { result: "synced" } }),
    ...Array.from({ length: 55 }, (_, i) => event(at("11-06T13:00:00") + i * 3_600_000 / 4, "observer-delivery", { seq: 0, delivery: { event: "warn", recipient: `thr_${i}`, via: "general-observer", result: "sent" } })),
  ];
  await journal(path, events);
  await new DiskStore(path).saveConfig({ observerThreadId: "b" });
  await writeFile(join(path, "state.json"), JSON.stringify({ ...initialState(), nextAuditSeq: seq + 1, lastDigestAt: NOW - 3 * DAY }));
  return path;
}
const each = DAYS.map(name => `${name}.jsonl`);

describe("one pass over the daily files", () => {
  it("opens each file once at start and once per placement request, with the same figures before and after a restart", async () => {
    const path = await history();
    const read = async () => {
      const h = await setup(path);
      takeOpened();
      await h.call("devices");
      expect(takeOpened()).toEqual(each);
      const whole = await h.call<PlacementSummary>("placement", { since: 0 });
      expect(takeOpened()).toEqual(each);
      const project = await h.call<PlacementSummary>("placement", { since: 0, projectId: "proj_a" });
      const status = await h.call<StatusView>("status");
      return { whole, project, day: status.placementDay, deliveries: status.deliveries! };
    };
    const first = await read();
    expect(first.whole).toMatchObject({ total: 3, time: { slotMs: 180_000, measuredIntervals: 4 }, inputTransport: { staged: 1, files: 2, bytes: 10, cleaned: 1 } });
    expect(first.project).toMatchObject({ total: 2, time: { slotMs: 150_000 }, inputTransport: { staged: 1 } });
    expect(first.day).toMatchObject({ total: 2, hosts: { local: 2 } });
    expect(first.deliveries.map(e => e.delivery!.recipient)).toEqual(Array.from({ length: 50 }, (_, i) => `thr_${54 - i}`));
    expect(await read()).toEqual(first);
  });

  it("builds the digest after a long pause from one pass over the days it covers", async () => {
    const h = await setup(await history());
    await h.call("devices");
    takeOpened();
    await h.samplerPass(() => h.digest() !== undefined);
    expect(takeOpened()).toEqual(["2026-11-04.jsonl", "2026-11-05.jsonl", "2026-11-06.jsonl", "2026-11-07.jsonl"]);
    expect(h.digest()).toContain("Heavy work, last 72 h");
    expect(h.digest()).toContain("`local` 3 (100%)");
    expect(h.digest()).toContain("`local` synced 1");
  });
});

it("counts each run once when its records are written late, with a retry over midnight, before and after a restart", async () => {
  const path = await folder();
  await new DiskStore(path).saveConfig({ gateSamples: 1, observerThreadId: "b" });
  // The last digest was a day before the end of this test, so the next one covers both runs.
  await writeFile(join(path, "state.json"), JSON.stringify({ ...initialState(), lastDigestAt: at("11-06T12:00:00") }));
  const h = await setup(path);
  const stored = async () => JSON.parse(await readFile(join(path, "state.json"), "utf8")) as { leases: { uses?: { id: string }[] }[] };
  const start = async (time: string, extra: Record<string, unknown> = {}) => {
    h.setNow(at(time));
    await h.call("gate", { threadId: "a", hostId: "local" });
    await h.invoke("acquire", { threadId: "a", hostId: "local", pool: "heavy", job: "tests", estMs: 60_000, place: "auto", ...extra });
    return (await stored()).leases[0].uses![0].id;
  };
  const finish = async (time: string, useId: string) => { h.setNow(at(time)); await h.invoke("done", { threadId: "a", useId }); };
  const first = await start("11-06T23:59:30");
  await finish("11-06T23:59:40", first);

  // The audit files refuse the next run's records; later only its end fails, once, after its start was written.
  const audit = h.store.audit.bind(h.store);
  const refused = new Set<AuditEvent["type"]>(["place", "place-end"]);
  vi.spyOn(h.store, "audit").mockImplementation(async record => { if (refused.has(record.type)) throw new Error("disk full"); return audit(record); });
  const second = await start("11-07T00:00:30", { retryOf: first });
  await finish("11-07T00:00:50", second);
  refused.delete("place");
  await h.invoke("gate", { threadId: "a", hostId: "local" });
  refused.clear();
  await h.invoke("gate", { threadId: "a", hostId: "local" });

  h.setNow(at("11-07T12:00:00"));
  const results = async (server: typeof h) => ({
    day: (await server.call<StatusView>("status")).placementDay,
    placement: await server.call<PlacementSummary>("placement", { since: 0 }),
  });
  const before = await results(h);
  expect(before.day).toMatchObject({ total: 1 });
  expect(before.placement).toMatchObject({ total: 1, time: { slotMs: 30_000, measuredIntervals: 2 } });
  const records = (await new DiskStore(path).read(NOW, ["place", "place-end"])).map(e => `${e.type} ${e.useId}`);
  const lines = (await Promise.all((await readdir(path)).filter(n => n.endsWith(".jsonl")).map(n => readFile(join(path, n), "utf8")))).join("").split("\n").filter(l => l.includes('"type":"place'));
  expect(lines).toHaveLength(4);
  expect(records.sort()).toEqual([`place ${first}`, `place ${second}`, `place-end ${first}`, `place-end ${second}`].sort());

  // The restarted server starts from a copy of the journal and state taken before any digest.
  const copy = await folder();
  await cp(path, copy, { recursive: true });
  const restarted = await setup(copy);
  restarted.setNow(at("11-07T12:00:00"));
  expect(await results(restarted)).toEqual(before);

  await h.samplerPass(() => h.digest() !== undefined);
  await restarted.samplerPass(() => restarted.digest() !== undefined);
  expect(h.digest()).toContain("`local` 1 (100%)");
  expect(restarted.digest()).toEqual(h.digest());
});
