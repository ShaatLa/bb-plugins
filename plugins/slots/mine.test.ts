import { afterEach, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { register } from "./server.js";
import { mineStatus, placementSummary, statusSnapshot } from "./core/index.js";
import { DiskStore } from "./runtime.js";
import { openSlots, type MineStatus, type Result, type StatusView } from "./contract.js";
import type { RawPresence } from "./presence.js";

// Pass-through spies: the server's own calls into the engine are counted.
vi.mock("./core/index.js", async importOriginal => {
  const core = await importOriginal<typeof import("./core/index.js")>();
  return { ...core, mineStatus: vi.fn(core.mineStatus), statusSnapshot: vi.fn(core.statusSnapshot), placementSummary: vi.fn(core.placementSummary) };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.clearAllMocks(); });

async function setup(dir?: string) {
  const path = dir ?? await mkdtemp(join(tmpdir(), "slots-mine-"));
  if (!dir) cleanups.push(() => rm(path, { recursive: true, force: true }));
  let now = Date.parse("2026-11-07T12:00:00Z"), mono = 0;
  const threadGet = vi.fn(async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId, title: `Title ${threadId}`, environmentId: "env" }));
  const hostGet = vi.fn(async () => ({ ...makeHostResponse({ id: "local", name: "Work laptop" }), connectMachineId: null, threadStorageRootPath: null }));
  const host = createFakePluginHost({ pluginId: "slots", agentSkillIds: ["slots"], sdk: {
    hosts: { get: hostGet }, system: { config: async () => ({ primaryHostId: "local" }) },
    environments: { get: async () => ({ hostId: "local" }) }, threads: { get: threadGet, send: vi.fn(async () => ({ threadId: "a" })) },
  } });
  const store = new DiskStore(path);
  const save = vi.spyOn(store, "save"), load = vi.spyOn(store, "load");
  const presence = vi.fn(async (_hostId: string): Promise<RawPresence> => ({ idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 }));
  const metrics = vi.fn(async () => ({ memFreePct: 75, load1: 1 }));
  const { invoke, orphans } = await register(host.bb, { cores: () => 18, totalMemory: () => 64 * 1024 ** 3, store, now: () => now, monotonic: () => mono, metrics, diskFree: async () => null, presence });
  cleanups.push(() => host.harness.lifecycle.dispose());
  const report = vi.spyOn(orphans, "report");
  const tool = host.harness.inspection.registrations.agentTools.find(t => t.name === "slots_status")!;
  const runTool = async (params: object, threadId = "a") => JSON.parse(String(await tool.execute(params as never, { threadId } as never))) as Result<MineStatus>;
  const cli = (args: string[], threadId: string | null = "a") => host.harness.behavior.runCli(["status", ...args], threadId === null ? {} : { threadId });
  async function request(threadId = "a") { const result = await invoke("request", { threadId, hostId: "local", pool: "heavy", job: `secret job of ${threadId}`, estMs: 60000 }); expect(result.ok).toBe(true); }
  async function gate(threadId = "a") { await invoke("gate", { threadId, hostId: "local" }); now += 15000; await invoke("gate", { threadId, hostId: "local" }); }
  async function view() { const result = await invoke("status", {}); if (!result.ok) throw new Error(result.error.message); return result.data as StatusView; }
  async function samplerPass(done: () => Promise<boolean>) {
    const service = host.harness.behavior.runService("sampler");
    try { await vi.waitFor(async () => expect(await done()).toBe(true)); }
    finally { service.controller.abort(); await service.done; }
  }
  /** Everything a `mine` answer must not cause. */
  const costs = () => ({ status: vi.mocked(statusSnapshot).mock.calls.length, placement: vi.mocked(placementSummary).mock.calls.length, orphans: report.mock.calls.length,
    threads: threadGet.mock.calls.length, hosts: hostGet.mock.calls.length, presence: presence.mock.calls.length, gate: metrics.mock.calls.length, saves: save.mock.calls.length });
  const none = { status: 0, placement: 0, orphans: 0, threads: 0, hosts: 0, presence: 0, gate: 0, saves: 0 };
  const reset = () => { vi.clearAllMocks(); };
  return { ...host, invoke, tool, runTool, cli, request, gate, view, samplerPass, path, load, costs, none, reset, presence, advance: (ms: number) => { now += ms; }, advanceMono: (ms: number) => { mono += ms; } };
}

it("answers one queued request in at most 1 KiB with no full status, lookup, probe or save", async () => {
  const h = await setup();
  await h.request("a");
  h.reset();
  const answer = await h.tool.execute({ mine: true } as never, { threadId: "a" } as never);
  expect(Buffer.byteLength(String(answer))).toBeLessThanOrEqual(1024);
  expect(JSON.parse(String(answer))).toMatchObject({ ok: true, data: { total: 1, items: [{ state: "queued", position: 1, of: 1, held: 0, capacity: 4, blocked: "machine check closed" }] } });
  expect(h.costs()).toEqual(h.none);
});

it("as the first call after startup waits for the restoration others run and causes nothing itself", async () => {
  /** A state one queued request big, saved by an earlier run. */
  async function seeded() {
    const h = await setup();
    await h.request("a");
    await h.harness.lifecycle.dispose();
    return h.path;
  }
  /** What the restoration alone costs, without a `mine` call. */
  const control = await setup(await seeded());
  control.reset();
  await control.invoke("log", {});
  const baseline = control.costs();
  await control.harness.lifecycle.dispose();

  const h = await setup(await seeded());
  h.reset();
  let done = false;
  const answer = h.runTool({ mine: true }).then(result => { done = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(done).toBe(false);
  expect(h.load).not.toHaveBeenCalled();
  expect(h.costs()).toEqual(h.none);
  await h.invoke("log", {});
  const result = await answer;
  expect(h.costs()).toEqual(baseline);
  expect(result).toMatchObject({ ok: true, data: { total: 1, items: [{ state: "queued", requestId: "req-1" }] } });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(1024);
});

it("says Slots is still starting when nothing restores it in 10 s", async () => {
  const h = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const answer = h.runTool({ mine: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await answer).toEqual({ ok: false, error: { code: "unreachable", message: "Slots is still starting" } });
  } finally { vi.useRealTimers(); }
});

it("gives the tool and the CLI the same facts, for the caller's own thread only", async () => {
  const h = await setup();
  await h.request("a"); await h.gate("a"); await h.request("b"); await h.request("a");
  const omitted = await h.runTool({ mine: true });
  expect(omitted).toMatchObject({ ok: true, data: { total: 1, items: [{ state: "leased", owner: true, holder: true, hostName: "this Mac" }] } });
  expect(await h.runTool({ mine: true, threadId: "a" })).toEqual(omitted);
  expect(JSON.parse((await h.cli(["--mine", "--json"])).stdout!)).toEqual(omitted);
  expect(JSON.parse((await h.cli(["--mine", "--json", "--thread", "a"])).stdout!)).toEqual(omitted);
  // The host name shows once the full status has cached it.
  await h.view();
  expect(await h.runTool({ mine: true })).toMatchObject({ ok: true, data: { items: [{ hostName: "Work laptop" }] } });
  const text = (await h.cli(["--mine"])).stdout!;
  expect(text).toMatch(/^Yours at \S+\nleased lease-\d+ \(req-1\) · heavy · Work laptop · owner and holder · expires \S+$/);
  expect(text + JSON.stringify(omitted)).not.toMatch(/secret job|Title |"b"/);
  expect((await h.cli(["--mine"], "b")).stdout).toMatch(/^Yours at \S+\n(leased|queued) /);
  expect((await h.cli(["--mine"], "nobody")).stdout).toMatch(/^No requests, leases or uses of yours at \S+\.$/);
});

it("refuses a foreign thread, a missing context and a host, with no status data and without reading the state", async () => {
  const h = await setup();
  await h.request("b");
  h.reset();
  const foreign = { ok: false, error: { code: "forbidden", message: "status --mine shows only your own thread (a); omit threadId" } };
  expect(await h.runTool({ mine: true, threadId: "b" })).toEqual(foreign);
  expect(JSON.parse((await h.cli(["--mine", "--json", "--thread", "b"])).stdout!)).toEqual(foreign);
  const noContext = await h.cli(["--mine", "--json"], null);
  expect(noContext.exitCode).toBe(1);
  expect(JSON.parse(noContext.stdout!)).toMatchObject({ ok: false, error: { code: "forbidden", message: expect.stringContaining("needs a BB thread context") } });
  expect(await h.harness.behavior.callRpc("status", { mine: true })).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(await h.harness.behavior.callRpc("status", { mine: true, threadId: "b" })).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(await h.runTool({ mine: true, hostId: "local" })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  expect(mineStatus).not.toHaveBeenCalled();
  expect(h.costs()).toEqual(h.none);
});

it("keeps status without mine as before: no thread id is injected and unknown keys are dropped", async () => {
  const h = await setup();
  await h.request("b");
  const full = await h.invoke("status", {});
  expect(await h.runTool({})).toEqual(full);
  expect(await h.runTool({ threadId: "zzz", extra: 1 })).toEqual(full);
  expect(await h.runTool({ mine: false })).toEqual(full);
  expect(await h.invoke("status", { threadId: "a" })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  expect((await h.cli([])).stdout).toContain("queued req-1");
  expect(mineStatus).not.toHaveBeenCalled();
});

it("counts the extra away slots into capacity as the full status does", async () => {
  const h = await setup();
  await h.invoke("settingsWrite", { values: { heavyCapacity: 1, heavyCapacityAway: 3, gateSamples: 1, grantMode: "manual" } });
  await h.request("a");
  h.presence.mockResolvedValue({ idleSeconds: 700, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 });
  h.advance(15000);
  await h.samplerPass(async () => (await h.view()).pools[0].presence?.away === true);
  const pool = (await h.view()).pools[0];
  expect(openSlots(pool)).toBe(3);
  expect(await h.runTool({ mine: true })).toMatchObject({ ok: true, data: { items: [{ capacity: openSlots(pool), position: 1, of: pool.queue.length, held: pool.leases.length }] } });
  h.advanceMono(61_000);
  expect(await h.runTool({ mine: true })).toMatchObject({ ok: true, data: { items: [{ capacity: 1 }] } });
});
