import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "./server.js";
import { explainUse, placementBrief } from "./reports.js";
import { DiskStore } from "./runtime.js";
import type { AuditEvent, ExplainReport, PlacementBrief, PlacementSummary, PlacementTime, Result } from "./contract.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const NOW = Date.parse("2026-11-07T12:00:00Z");
const MIDNIGHT = Date.parse("2026-11-07T00:00:00Z");
const SECRET = "/home/example/secret-token-value";

async function setup(events: AuditEvent[] = [], options: { store?: (dir: string) => DiskStore } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "slots-reports-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  for (const event of events) await appendFile(join(dir, `${new Date(event.at).toISOString().slice(0, 10)}.jsonl`), JSON.stringify(event) + "\n");
  let now = NOW;
  const threads = new Map(["a", "b"].map(id => [id, makeThreadResponse({ id, projectId: `proj_${id}`, environmentId: "env" })]));
  const host = createFakePluginHost({ pluginId: "slots", agentSkillIds: ["slots"], sdk: {
    hosts: { get: async () => ({ ...makeHostResponse({ id: "local", name: "Work laptop" }), connectMachineId: null, threadStorageRootPath: null }) },
    system: { config: async () => ({ primaryHostId: "local" }) },
    environments: { get: async () => ({ hostId: "local" }) },
    projects: { list: async () => ["proj_a", "proj_b", "proj_idle"].map(id => ({ id })) as never },
    threads: { get: async ({ threadId }: { threadId: string }) => threads.get(threadId)!, send: async () => ({ threadId: "a" }) },
  } });
  const { invoke } = await register(host.bb, { now: () => now, store: options.store?.(dir) ?? new DiskStore(dir), cores: () => 18, totalMemory: () => 64 * 1024 ** 3,
    metrics: async () => ({ memFreePct: 75, load1: 1 }), diskFree: async () => null });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const cli = async (...args: string[]) => {
    const result = await host.harness.behavior.runCli(args);
    return { exitCode: result.exitCode, stdout: result.stdout ?? "" };
  };
  return { host, invoke, cli, dir, advance: (ms: number) => { now += ms; } };
}
let seq = 0;
const place = (at: number, useId: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({ seq: ++seq, at, type: "place", useId, leaseId: `lease-${useId}`, hostId: "local", pool: "heavy", timed: true, placement: "local", placeReason: "preferred", threadId: "a", ...extra });
const end = (at: number, useId: string, extra: Partial<AuditEvent> = {}): AuditEvent => ({ seq: ++seq, at, type: "place-end", useId, leaseId: `lease-${useId}`, hostId: "local", pool: "heavy", threadId: "a", ...extra });
/** A remote run that fails its upload before midnight and the local retry that ends after it, with unrelated records between. */
function pair(): AuditEvent[] {
  const noise = Array.from({ length: 1001 }, (_, i): AuditEvent => ({ seq: ++seq, at: MIDNIGHT - 500 + i, type: "grant", hostId: "local", leaseId: "lease-use-1" }));
  return [
    place(MIDNIGHT - 60_000, "use-1", { hostId: "host_other", placement: "remote", job: SECRET, commandName: "secret-token-value" }),
    end(MIDNIGHT - 1000, "use-1", { hostId: "host_other", outcome: "setup-failed", setupStep: "upload", setupError: "transfer-timeout" }),
    ...noise,
    place(MIDNIGHT + 1000, "use-2", { placeReason: "setup-failed", retryOf: "use-1", job: SECRET }),
    end(MIDNIGHT + 60_000, "use-2", { outcome: "exit:0" }),
  ];
}
const explain = async (invoke: Awaited<ReturnType<typeof setup>>["invoke"], useId: string) => {
  const result = await invoke("explain", { useId }) as Result<ExplainReport>;
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
};

it("explains a remote setup failure and its local retry from either use, across midnight and unrelated records", async () => {
  const h = await setup(pair());
  const first = await explain(h.invoke, "use-1"), second = await explain(h.invoke, "use-2");
  expect(first.attempts).toEqual(second.attempts);
  expect(first.attempts).toEqual([
    { useId: "use-1", host: "host_other", placement: "remote", reason: "preferred", start: MIDNIGHT - 60_000, end: MIDNIGHT - 1000, outcome: "setup-failed", setupStep: "upload", setupError: "transfer-timeout" },
    { useId: "use-2", host: "local", placement: "local", reason: "setup-failed", start: MIDNIGHT + 1000, end: MIDNIGHT + 60_000, outcome: "exit:0", retryOf: "use-1" },
  ]);
  expect(first.searched).toEqual({ from: Date.parse("2026-11-06T00:00:00Z"), to: NOW });
  const json = (await h.cli("explain", "use-1", "--json")).stdout, text = (await h.cli("explain", "use-2")).stdout;
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(1024);
  for (const output of [json, text]) expect(output).not.toMatch(/secret|token|\/home|job|commandName|thread|lease/);
  expect(text).toContain("use-1 · remote on host_other (preferred)");
  expect(text).toContain("setup-failed at upload (transfer-timeout)");
  expect(text).toContain("use-2 (retry of use-1) · local on local (setup-failed)");
  expect(text).toContain("exit:0");
});

it("shows one run alone and never joins parallel uses of a shared lease", async () => {
  const shared = { leaseId: "lease-shared" };
  const h = await setup([place(NOW - 3000, "use-1", shared), place(NOW - 2900, "use-2", shared), end(NOW - 2000, "use-1", { ...shared, outcome: "exit:1" }), end(NOW - 1000, "use-2", { ...shared, outcome: "exit:0" })]);
  expect((await explain(h.invoke, "use-1")).attempts).toMatchObject([{ useId: "use-1", outcome: "exit:1" }]);
  expect((await explain(h.invoke, "use-2")).attempts).toMatchObject([{ useId: "use-2", outcome: "exit:0" }]);
});

it("links the records the server itself writes for a failed run and its retry", async () => {
  const h = await setup();
  const acquire = async (extra: Record<string, unknown> = {}) => {
    const result = await h.invoke("acquire", { hostId: "local", threadId: "a", pool: "heavy", job: "tests", estMs: 60000, ...extra });
    if (!result.ok) throw new Error(result.error.message);
    const { useId } = result.data as { useId: string };
    for (let i = 0; i < 2; i++) { await h.invoke("gate", { threadId: "a", hostId: "local" }); h.advance(15000); }
    return useId;
  };
  const first = await acquire();
  await h.invoke("done", { threadId: "a", useId: first }, false, { outcome: "setup-failed", setupStep: "upload" });
  const retry = await acquire({ place: "local", why: "setup-failed", retryOf: first });
  await h.invoke("done", { threadId: "a", useId: retry }, false, { outcome: "exit:0" });
  expect((await explain(h.invoke, first)).attempts).toMatchObject([
    { useId: first, outcome: "setup-failed", setupStep: "upload" }, { useId: retry, retryOf: first, reason: "setup-failed", outcome: "exit:0" }]);
});

it("says what is missing or disputed instead of guessing the result", async () => {
  const contradiction = place(NOW - 900, "use-4");
  const replayed = place(NOW - 700, "use-6");
  const reordered = Object.fromEntries(Object.entries(replayed).reverse()) as unknown as AuditEvent;
  const h = await setup([
    end(NOW - 1000, "use-1", { outcome: "exit:0" }),
    place(NOW - 1000, "use-2"),
    place(NOW - 1000, "use-3"), end(NOW - 500, "use-3"),
    contradiction, { ...contradiction, placeReason: "flag" }, end(NOW - 500, "use-4", { outcome: "exit:0" }),
    place(NOW - 800, "use-5"), end(NOW - 400, "use-5", { outcome: "exit:0" }), end(NOW - 400, "use-5", { outcome: "exit:1", seq: seq }),
    replayed, reordered, end(NOW - 300, "use-6", { outcome: "exit:0" }),
    place(NOW - 600, "use-8", { retryOf: "use-7", placeReason: "setup-failed" }), end(NOW - 100, "use-8", { outcome: "exit:0" }),
    place(NOW - 90, "use-10", { hostId: "host_other", placement: "remote" }), end(NOW - 50, "use-10", { outcome: "exit:0" }),
    place(NOW - 200, "use-9", { placeReason: SECRET as never, hostId: SECRET }), end(NOW - 100, "use-9", { hostId: SECRET, outcome: SECRET, setupStep: SECRET as never, setupError: SECRET }),
  ]);
  const only = async (useId: string) => { const report = await explain(h.invoke, useId); expect(report.attempts).toHaveLength(1); return report.attempts[0]; };
  expect(await only("use-1")).toMatchObject({ issues: ["missing-start"], outcome: "exit:0", end: NOW - 1000 });
  expect(await only("use-1")).not.toHaveProperty("start");
  expect(await only("use-2")).toMatchObject({ issues: ["no-end"], outcome: "unknown" });
  expect(await only("use-3")).toMatchObject({ issues: ["no-outcome"], outcome: "unknown" });
  const disputedStart = await only("use-4");
  expect(disputedStart).toMatchObject({ issues: ["conflict"], outcome: "exit:0", host: "local" });
  expect(disputedStart).not.toHaveProperty("reason");
  expect(await only("use-5")).toMatchObject({ issues: ["conflict"], outcome: "unknown" });
  const otherMachine = await only("use-10");
  expect(otherMachine).toMatchObject({ issues: ["conflict"], outcome: "unknown", placement: "remote" });
  expect(otherMachine).not.toHaveProperty("host");
  const duplicate = await only("use-6");
  expect(duplicate).toMatchObject({ outcome: "exit:0" });
  expect(duplicate).not.toHaveProperty("issues");
  // The replaced use has no record: both IDs give the same answer.
  expect((await explain(h.invoke, "use-7")).attempts).toEqual((await explain(h.invoke, "use-8")).attempts);
  expect(await only("use-7")).toMatchObject({ useId: "use-8", retryOf: "use-7", issues: ["missing-original"] });
  expect(await only("use-9")).toMatchObject({ outcome: "unknown", issues: ["no-outcome"] });
  expect((await h.cli("explain", "use-9", "--json")).stdout).not.toContain("secret");
  expect((await h.cli("explain", "use-2")).stdout).toContain("result unknown · issues: no-end");
});

it("marks a cut list of attempts and keeps the asked use and its original", () => {
  const events = [place(1, "use-1"), ...[2, 3, 4, 5, 6].map(n => place(n, `use-${n}`, { retryOf: "use-1" }))];
  const report = explainUse(events, "use-1", { now: NOW });
  expect(report).toMatchObject({ total: 6, truncated: true });
  expect(report.attempts.map(a => a.useId)).toEqual(["use-1", "use-2", "use-3", "use-4"]);
});

it("separates a bad ID, a missing record and an unreadable journal, and leaves expired files alone", async () => {
  const h = await setup([place(NOW - 1000, "use-1")]);
  const code = async (useId: string) => { const r = await h.invoke("explain", { useId }); return r.ok ? "ok" : r.error.code; };
  for (const bad of ["1", "use-", "lease-1", "use-1x", " "]) expect(await code(bad)).toBe("invalid-input");
  expect(await code("use-2")).toBe("not-found");
  expect((await h.cli("explain", "use-2")).stdout).toContain("from 2026-11-07T00:00:00.000Z to 2026-11-07T12:00:00.000Z");
  const expired = join(h.dir, "2026-09-01.jsonl");
  await writeFile(expired, JSON.stringify(place(Date.parse("2026-09-01T10:00:00Z"), "use-2")) + "\n");
  expect(await code("use-2")).toBe("not-found");
  expect(await readFile(expired, "utf8")).toContain("use-2");
});

it("answers on a cold start without changing anything, and reports an unreadable journal without its path", async () => {
  const h = await setup([place(NOW - 1000, "use-1")]);
  h.host.harness.sdk.stub("system.config", async () => { throw new Error("explain must not initialize"); });
  const before = await readdir(h.dir);
  expect((await h.cli("explain", "use-1")).exitCode).toBe(0);
  expect(await readdir(h.dir)).toEqual(before);
  for (const broken of [
    () => mkdir(join(h.dir, "2026-11-06.jsonl")),
    async () => { await rm(join(h.dir, "2026-11-06.jsonl"), { recursive: true }); await writeFile(join(h.dir, "2026-11-06.jsonl"), `{"type":"place" broken\n`); },
  ]) {
    await broken();
    const result = await h.cli("explain", "use-1", "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: "read-failed" } });
    expect(result.stdout).not.toContain(h.dir);
  }
});

it("is a CLI and RPC read, not an agent tool", async () => {
  const h = await setup([place(NOW - 1000, "use-1")]);
  expect(h.host.harness.inspection.registrations.agentTools.map(t => t.name)).not.toContain("slots_explain");
  expect(await h.host.harness.behavior.callRpc("explain", { useId: "use-1" })).toMatchObject({ ok: true });
});

const summaryOf = (hosts: Record<string, number>, avoidableByHost?: Record<string, number>) => ({ since: 0, until: 1, total: Object.values(hosts).reduce((a, b) => a + b, 0), hosts, ...(avoidableByHost ? { avoidableByHost } : {}) }) as PlacementSummary;
const NO_TIME: PlacementTime = { slotMs: 0, avoidableSlotMs: 0, slotMsByHost: {}, avoidableSlotMsByHost: {}, avoidableByThread: [], avoidableByPath: [], measuredIntervals: 0, unmeasuredStarts: 0 };

it("tells a share of 25 % from a true 0 %, a missing map and no local runs", () => {
  const local = (hosts: Record<string, number>, avoidable?: Record<string, number>) => placementBrief(summaryOf(hosts, avoidable), NO_TIME, "local").local;
  expect(local({ local: 4, other: 6 }, { local: 1 })).toEqual({ avoidable: 1, runs: 4, share: 0.25 });
  expect(local({ local: 4 }, {})).toEqual({ avoidable: 0, runs: 4, share: 0 });
  expect(local({ local: 4 })).toEqual({ runs: 4, share: null, why: "not-measured" });
  expect(local({ other: 6 }, {})).toEqual({ avoidable: 0, runs: 0, share: null, why: "no-local-runs" });
});

it("sums runs and slot time per machine to the millisecond of the full report, with and without a project", async () => {
  const since = NOW - 3_600_000;
  const shared = { leaseId: "lease-shared", hostId: "host_other", placement: "remote" as const };
  const inputs = vi.fn(), places = vi.fn();
  const h = await setup([
    // Starts before the window and ends inside it.
    place(since - 10_000, "use-101", { projectId: "proj_a" }), end(since + 7_001, "use-101"),
    // Two projects share one lease for an odd number of milliseconds; one run has no project.
    place(since + 10_000, "use-102", { ...shared, projectId: "proj_a" }), place(since + 10_000, "use-103", { ...shared, projectId: "proj_b" }), place(since + 10_000, "use-104", shared),
    end(since + 20_000, "use-102", shared), end(since + 20_000, "use-103", shared), end(since + 20_000, "use-104", shared),
    // A replaced remote attempt and its local retry, an avoidable local run and one with an accepted reason.
    place(since + 30_000, "use-105", { hostId: "host_other", placement: "remote", projectId: "proj_a" }), end(since + 31_000, "use-105", { hostId: "host_other" }),
    place(since + 32_000, "use-106", { retryOf: "use-105", placeReason: "setup-failed", avoidable: true, projectId: "proj_a" }), end(since + 35_000, "use-106"),
    place(since + 40_000, "use-107", { placeReason: "flag", avoidable: true, localReason: "canvas-replay", projectId: "proj_a" }), end(since + 45_000, "use-107"),
    // No time measure, and a run after the bounded window asked below.
    place(since + 50_000, "use-108", { timed: undefined, projectId: "proj_a" }),
    place(NOW - 1000, "use-109", { projectId: "proj_a" }), end(NOW - 500, "use-109"),
  ], { store: dir => {
    const store = new DiskStore(dir), readPlaces = store.places.bind(store), readInputs = store.inputs.bind(store);
    store.places = (...args) => { places(); return readPlaces(...args); };
    store.inputs = (...args) => { inputs(); return readInputs(...args); };
    return store;
  } });
  // A live lease: measured up to now.
  const live = await h.invoke("acquire", { hostId: "local", threadId: "a", pool: "heavy", job: "tests", estMs: 60000 });
  expect(live.ok).toBe(true);
  for (let i = 0; i < 2; i++) { await h.invoke("gate", { threadId: "a", hostId: "local" }); h.advance(15000); }
  for (const project of [undefined, "proj_a", "proj_b", "proj_idle"]) {
    const window = { since, ...(project ? { projectId: project } : {}) };
    const full = await h.invoke("placement", window) as Result<PlacementSummary>;
    places.mockClear(); inputs.mockClear();
    const short = await h.invoke("placement", { ...window, summary: true }) as Result<PlacementBrief>;
    expect([places.mock.calls.length, inputs.mock.calls.length]).toEqual([1, 0]);
    if (!full.ok || !short.ok) throw new Error("placement failed");
    const { data: f } = full, { data: s } = short;
    expect(s).toMatchObject({ since: f.since, total: f.total, localHostId: "local", measuredIntervals: f.time!.measuredIntervals, unmeasuredStarts: f.time!.unmeasuredStarts });
    const ids = Object.keys(s.hosts);
    expect(Object.fromEntries(ids.flatMap(id => s.hosts[id].runs ? [[id, s.hosts[id].runs]] : []))).toEqual(f.hosts);
    expect(Object.fromEntries(ids.map(id => [id, s.hosts[id].slotMs]))).toEqual(Object.fromEntries(ids.map(id => [id, f.time!.slotMsByHost[id] ?? 0])));
    expect(ids.reduce((sum, id) => sum + s.hosts[id].slotMs, 0)).toBe(f.time!.slotMs);
    expect(ids.reduce((sum, id) => sum + s.hosts[id].avoidableSlotMs, 0)).toBe(f.time!.avoidableSlotMs);
    expect(s.local.share).toBe(f.hosts.local ? (f.avoidableByHost.local ?? 0) / f.hosts.local : null);
    expect(s.unknownProject).toEqual(f.project?.unknown);
    expect(s.project).toBe(project);
  }
  const unfiltered = await h.invoke("placement", { since, summary: true }) as Result<PlacementBrief>;
  if (!unfiltered.ok) throw new Error("placement failed");
  // Runs and intervals differ: the run started before the window and the replaced attempt are no runs but hold time; the unmeasured run gives no interval.
  expect(unfiltered.data).toMatchObject({ total: 8, unmeasuredStarts: 1, measuredIntervals: 9, hosts: { host_other: { runs: 3, slotMs: 11_000 }, local: { runs: 5 } } });
  // An upper bound leaves out the later run and the live one, with their time.
  expect(await h.invoke("placement", { since, until: NOW - 1000, summary: true })).toMatchObject({ ok: true, data: { until: NOW - 1000, total: 6, measuredIntervals: 7,
    hosts: { host_other: { runs: 3, slotMs: 11_000 }, local: { runs: 3, slotMs: 15_001 } } } });
  expect(await h.invoke("placement", { since, projectId: "proj_idle", summary: true })).toMatchObject({ ok: true, data: { total: 0, local: { share: null, why: "no-local-runs" } } });
  expect(await h.invoke("placement", { since, projectId: "proj_missing", summary: true })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  const json = (await h.cli("placement", "--summary", "--since", new Date(since).toISOString(), "--project", "proj_a", "--json")).stdout;
  expect(Buffer.byteLength(json)).toBeLessThanOrEqual(1024);
  const brief = (JSON.parse(json) as { data: PlacementBrief }).data;
  const text = (await h.cli("placement", "--summary", "--since", new Date(since).toISOString(), "--project", "proj_a")).stdout;
  expect(text).toContain(`project proj_a ${new Date(since).toISOString()}`);
  expect(text).toContain(`This Mac (local) · ${brief.local.runs} runs · ${(brief.hosts.local.slotMs / 60000).toFixed(2)} slot-minutes`);
  expect(text).toContain(`${brief.local.avoidable} of ${brief.local.runs} (${(brief.local.share! * 100).toFixed(1)}%)`);
  expect(text).toContain("Unknown project, not counted above: 1 runs");
  expect((await h.cli("placement", "--since", new Date(since).toISOString(), "--json")).stdout).not.toContain("localHostId");
});
