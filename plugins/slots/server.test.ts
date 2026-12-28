import { slotsVersion } from "./wrapper-version.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeHostResponse, makeThreadResponse, makePluginAgentConfigurationContext, makeMessageDispatchHookContext, makeQueueEntry, experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir, realpath, chmod, utimes } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { experimental_PluginRpcCallError as RpcCallError } from "@get-bb/plugin-sdk";
import { register, formatNotification } from "./server.js";
import { DiskStore, parseMemoryPressure, parseMeminfo, parseSince, probePort } from "./runtime.js";
import { DEFAULT_SETTINGS, SLOTS_CHANGED, type StatusView, type Result, type RequestOutcome } from "./contract.js";
import { stateSchema } from "./schemas.js";
import { CpuStore } from "./cpu-store.js";
import { failureRecord } from "./cpu-series.js";
import type { RawPresence } from "./presence.js";
import { registerCli, renderResult } from "./cli.js";
import type { Invoke } from "./server.js";
import { ProbeLock } from "./orphan-manager.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup(dir?: string, machine = { cores: 18, totalMemory: 64 * 1024 ** 3 }, storedConfig?: Record<string, number | string>, watchCollector?: NonNullable<Parameters<typeof register>[1]>["watchCollector"], extra: { settings?: Record<string, number | string>; runtime?: NonNullable<Parameters<typeof register>[1]>; dataDir?: string; callHostRpc?: (call: { method: string; input: unknown; hostId: string }) => Promise<unknown> } = {}) {
  const path = dir ?? await mkdtemp(join(tmpdir(), "slots-test-"));
  if (!dir) cleanups.push(() => rm(path, { recursive: true, force: true }));
  if (storedConfig) await new DiskStore(path).saveConfig(storedConfig);
  let now = Date.parse("2026-11-07T12:00:00Z");
  const threads = new Map(["a", "b", "child", "far"].map(id => [id, makeThreadResponse({ id, title: `Title ${id}`, environmentId: id === "far" ? "env-far" : "env", ...(id === "child" ? { parentThreadId: "a" } : {}) })]));
  const send = vi.fn(async () => ({ threadId: "a" }));
  const host = createFakePluginHost({ pluginId: "slots", agentSkillIds: ["slots"], ...(extra.settings ? { settings: extra.settings } : {}), ...(extra.callHostRpc ? { experimental_callHostRpc: extra.callHostRpc as never } : {}), sdk: {
    hosts: { get: async () => ({ ...makeHostResponse({ id: "local", name: "Work laptop" }), connectMachineId: null, threadStorageRootPath: null }) },
    system: { config: async () => ({ primaryHostId: "local", ...(extra.dataDir ? { dataDir: extra.dataDir } : {}) }) },
    environments: { get: async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentId === "env-far" ? "host_example" : "local" }) },
    threads: { get: async ({ threadId }: { threadId: string }) => {
      const t = threads.get(threadId); if (!t) throw Object.assign(new Error("missing"), { status: 404 }); return t;
    }, send },
  } });
  const metrics = vi.fn(async (): Promise<{ memFreePct: number; load1: number; diskFreeBytes?: number | null }> => ({ memFreePct: 75, load1: 1 }));
  let mono = 0;
  const presence = vi.fn(async (_hostId: string): Promise<RawPresence> => ({ idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 }));
  const runtime = { cores: () => machine.cores, totalMemory: () => machine.totalMemory, store: new DiskStore(path), now: () => now, metrics, diskFree: async () => null, presence, monotonic: () => mono, watchCollector, ...extra.runtime };
  const { invoke, orphans } = await register(host.bb, runtime);
  cleanups.push(() => host.harness.lifecycle.dispose());
  async function configure(values: Record<string, number | string>) {
    const result = await invoke("settingsWrite", { values });
    if (!result.ok) throw new Error(result.error.message);
  }
  async function view() { const result = await invoke("status", {}); if (!result.ok) throw new Error(result.error.message); return result.data as StatusView; }
  async function request(threadId = "a") {
    return await invoke("request", { threadId, hostId: "local", pool: "heavy", job: "tests", estMs: 600_000 }) as Result<RequestOutcome>;
  }
  async function grant(threadId = "a") {
    await request(threadId); await invoke("gate", { threadId, hostId: "local" }); now += 15000; await invoke("gate", { threadId, hostId: "local" });
    return (await view()).pools[0].leases.find(l => l.ownerThreadId === threadId)!;
  }
  /** One sampler pass: probes, samples, tick; resolves once `done` holds. */
  async function samplerPass(done: () => Promise<boolean>) {
    const service = host.harness.behavior.runService("sampler");
    try { await vi.waitFor(async () => expect(await done()).toBe(true)); }
    finally { service.controller.abort(); await service.done; }
  }
  return { ...host, invoke, orphans, view, request, grant, threads, send, metrics, presence, samplerPass, path, runtime, configure, advance: (ms: number) => { now += ms; }, advanceMono: (ms: number) => { mono += ms; } };
}
it("parses macOS/Linux memory and duration/ISO log bounds", () => {
  expect(parseMemoryPressure("System-wide memory free percentage: 24%\n")).toBe(24);
  expect(parseMeminfo("MemTotal: 1000 kB\nMemAvailable: 250 kB\n")).toBe(25);
  expect(() => parseMemoryPressure("failed")).toThrow(); expect(() => parseMeminfo("MemTotal: 0 kB")).toThrow();
  expect(parseSince("2h", 10000000)).toBe(2800000);
  expect(parseSince("2026-11-07T12:00:00Z", 0)).toBe(Date.parse("2026-11-07T12:00:00Z"));
  expect(() => parseSince("oops", 0)).toThrow();
});
it("gate exit code reflects a failed reading and prints thresholds", async () => {
  const h = await setup(); h.metrics.mockRejectedValueOnce(new Error("probe failed"));
  const foreign = await h.harness.behavior.runCli(["release", "--thread", "b", "--json"], { threadId: "a" });
  expect(foreign.exitCode).toBe(1);
  expect(JSON.parse(foreign.stdout)).toMatchObject({ ok: false, error: { code: "forbidden" } });
  const gate = await h.harness.behavior.runCli(["gate", "--json"], { threadId: "a" });
  expect(gate.exitCode).toBe(1); expect(JSON.parse(gate.stdout!)).toMatchObject({ ok: true, data: { passed: false, thresholds: { local: { loadMax: 18 } } } });
  expect(renderResult("gate", { ok: true, data: { passed: true } }, true).exitCode).toBe(0);
});
it("serializes concurrent idempotent requests, persists and restores after a liveness recheck", async () => {
  const h = await setup(); await Promise.all([h.request(), h.request()]); expect((await h.view()).pools[0].queue).toHaveLength(1);
  const lease = await h.grant();
  expect(JSON.parse(await readFile(join(h.path, "state.json"), "utf8")).leases[0].id).toBe(lease.id);
  const restored = await setup(h.path);
  expect((await restored.view()).pools[0].leases[0].id).toBe(lease.id);
  expect((await restored.view()).gates.local.streak).toBe(0);
  await restored.harness.lifecycle.dispose();
  const gone = await setup(h.path); gone.threads.delete("a");
  expect((await gone.view()).pools[0].leases).toEqual([]);
});
it("archives release leases, cancel queues, and grant/warning notifications use the queue", async () => {
  const h = await setup(); const lease = await h.grant();
  expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a", mode: "queue-if-active", originPluginId: "slots", input: [expect.objectContaining({ text: expect.stringMatching(/^\[bb message from plugin:slots\]\n\n[\s\S]*bb slots wrapper/) })] }));
  h.advance(1200000);
  // The service heartbeats active holders only; idle holders get the warning.
  const service = h.harness.behavior.runService("sampler");
  await vi.waitFor(() => expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ input: [expect.objectContaining({ text: expect.stringContaining("bb slots heartbeat` to keep it") })], mode: "queue-if-active" })));
  service.controller.abort(); await service.done;
  const event = await h.harness.behavior.emitThreadEvent("thread.archived", { thread: h.threads.get("a")! });
  expect(event.errors).toEqual([]); expect((await h.view()).pools[0].leases).toEqual([]);
  expect(h.harness.inspection.realtimeSignals).toContainEqual(expect.objectContaining({ channel: SLOTS_CHANGED }));
  const logs = await h.invoke("log", { limit: 100 }); expect(JSON.stringify(logs)).toContain(lease.id);
});
it("transfer checks the child's parent; active events heartbeat the holder", async () => {
  const h = await setup(); const lease = await h.grant();
  expect((await h.invoke("transfer", { threadId: "a", toThreadId: "b" })).ok).toBe(false);
  expect((await h.invoke("transfer", { threadId: "a", toThreadId: "child" })).ok).toBe(true);
  h.advance(10000); await h.harness.behavior.emitThreadEvent("thread.active", { thread: h.threads.get("child")! });
  expect((await h.view()).pools[0].leases[0].lastHeartbeatAt).toBe(lease.lastHeartbeatAt + 10000);
  await h.invoke("release", { threadId: "child" }); expect((await h.view()).pools[0].leases[0].holderThreadId).toBe("a");
});
it("persists capacity in settings, rejects remote callers and validates RPC/tool inputs", async () => {
  const h = await setup(); await h.grant();
  expect((await h.invoke("setCapacity", { hostId: "local", pool: "heavy", capacity: 0 })).ok).toBe(true);
  expect((await h.view()).pools[0]).toMatchObject({ capacity: 0, leases: [expect.anything()] });
  expect(JSON.parse(await readFile(join(h.path, "state.json"), "utf8")).hosts.local).not.toHaveProperty("capacities");
  h.harness.sdk.stub("environments.get", async () => ({ hostId: "remote" }));
  expect(await h.request("b")).toMatchObject({ ok: false, error: { message: expect.stringContaining("leases only on the BB server host") } });
  await expect(h.harness.behavior.callRpc("request", { pool: "bad" })).rejects.toThrow();
  expect(JSON.parse(await h.harness.behavior.callAgentTool("slots_status", {}) as string)).toMatchObject({ ok: true });
});
it("skips a bound port and probes both loopback families", async () => {
  const server = createServer(); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  expect(await probePort(port)).toBe(false);
  const h = await setup();
  await h.configure({ portFrom: port, portTo: Math.min(65535, port + 20) });
  await h.grant(); const result = await h.invoke("port", { threadId: "a", hostId: "local" });
  expect(result).toMatchObject({ ok: true, data: { port: expect.any(Number) } });
  if (result.ok) expect((result.data as { port: number }).port).toBeGreaterThan(port);
});
it("reads retained JSONL with inclusive bounds and removes old daily files", async () => {
  const h = await setup(); await h.request();
  await writeFile(join(h.path, "2026-10-01.jsonl"), "old\n");
  const log = await h.invoke("log", { since: Date.parse("2026-11-07T12:00:00Z"), limit: 1 });
  expect(log).toMatchObject({ ok: true, data: { events: [expect.objectContaining({ type: "request" })] } });
  expect((await h.invoke("log", { since: Date.parse("2026-11-08T12:00:00Z") }))).toMatchObject({ ok: true, data: { events: [] } });
  await expect(readFile(join(h.path, "2026-10-01.jsonl"))).rejects.toThrow();
});
it("CLI timeout keeps queued request and remote-free status stays bounded", async () => {
  const h = await setup();
  const result = await h.harness.behavior.runCli(["request", "--pool", "heavy", "--job", "tests", "--est", "1m", "--wait", "--timeout", "1ms", "--json"], { threadId: "a" });
  expect(result.exitCode).toBe(75); const queue = (await h.view()).pools[0].queue; expect(queue).toHaveLength(1);
  const retry = await h.request();
  expect(retry).toMatchObject({ ok: true, data: { kind: "queued", request: { id: queue[0].id, createdAt: queue[0].createdAt } } });
});
it("resolves a grant at the wait deadline and withdraws on abort", async () => {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const lease = { id: "lease-2", requestId: "req-1", pool: "heavy", slotIndex: 0, holderThreadId: "a", job: "tests", expiresAt: 10000 };
  const invoke = vi.fn(async (method: string) => method === "request" ? { ok: true, data: { kind: "queued", request: { id: "req-1" } } } :
    method === "waitStatus" ? { ok: true, data: { lease } } : { ok: true, data: {} });
  registerCli(host.bb, invoke as Invoke);
  const args = ["request", "--pool", "heavy", "--job", "tests", "--est", "1m", "--wait", "--timeout", "1ms"];
  expect((await host.harness.behavior.runCli(args, { threadId: "a" })).exitCode).toBe(0);
  const controller = new AbortController(); controller.abort();
  expect((await host.harness.behavior.runCli(args, { threadId: "a", signal: controller.signal })).exitCode).toBe(1);
  expect(invoke).toHaveBeenCalledWith("release", { threadId: "a", leaseId: "req-1" });
  await host.harness.lifecycle.dispose();
});
it("uses public SDK imports only", () => {
  const scan = experimental_scanPublicSdkOnly(import.meta.dirname, { allow: [/^(react|react-dom|@radix-ui\/react-slot|@radix-ui\/react-select|class-variance-authority|clsx|tailwind-merge|@testing-library\/react)$/] });
  expect(scan.violations).toEqual([]); expect(scan.privateDependencies).toEqual([]);
});

it("manual grant preserves the requested order override and notification failures do not roll back", async () => {
  const h = await setup(); const first = await h.request("a"); const second = await h.request("b");
  if (!first.ok || !second.ok || second.data.kind !== "queued") throw new Error("expected queue");
  h.send.mockRejectedValueOnce(new Error("delivery failed"));
  expect(await h.invoke("grant", { requestId: second.data.request.id })).toMatchObject({ ok: true, data: { holderThreadId: "b" } });
  expect((await h.view()).pools[0].queue).toHaveLength(1);
  expect((await h.view()).pools[0].leases).toHaveLength(1);
  expect(h.harness.inspection.logEntries).toContainEqual(expect.objectContaining({ level: "warn", message: expect.stringContaining("notify b failed") }));
});
it("settings reject invalid intervals and restore refuses malformed state", async () => {
  const h = await setup();
  await expect(h.configure({ gateIntervalSeconds: 0 })).rejects.toThrow();
  await expect(h.configure({ heartbeatIntervalMinutes: 30 })).rejects.toThrow("Invalid settings");
  expect((await h.view()).hostSettings.local.heartbeatIntervalMs).toBe(600000);
  await h.harness.lifecycle.dispose();
  await writeFile(join(h.path, "state.json"), JSON.stringify({ version: 1, leases: "broken" }));
  const next = await setup(h.path);
  await expect(next.invoke("status", {})).rejects.toThrow();
});

it("converts typed human-unit settings and capacity updates only their matching field", async () => {
  const h = await setup();
  await h.configure({ heavyCapacity: 6, localModelCapacity: 2, gateIntervalSeconds: 20, leaseTtlMinutes: 45,
    heartbeatIntervalMinutes: 5, observerThreadId: " b ", grantMode: "manual" });
  expect((await h.view()).hostSettings.local).toMatchObject({ capacities: { heavy: 6, "local-model": 2 },
    gateIntervalMs: 20000, leaseTtlMs: 2700000, heartbeatIntervalMs: 300000, observerThreadId: "b", grantMode: "manual", hosts: {} });
  await h.invoke("setCapacity", { hostId: "local", pool: "local-model", capacity: 3 });
  expect((await h.view()).hostSettings.local.capacities).toEqual({ heavy: 6, "local-model": 3, service: 8 });
  await expect(h.configure({ portFrom: 50000, portTo: 49999 })).rejects.toThrow("Invalid settings");
  expect((await h.view()).hostSettings.local.portRange.from).toBe(41000);
});
it("resolves titles outside the queue in parallel, shares cache entries, expires and invalidates them", async () => {
  const h = await setup(); await h.request("a"); await h.request("b");
  const pending = new Map<string, (thread: ReturnType<typeof makeThreadResponse>) => void>();
  const lookup = vi.fn(({ threadId }: { threadId: string }) => new Promise<ReturnType<typeof makeThreadResponse>>(resolve => pending.set(threadId, resolve)));
  h.harness.sdk.stub("threads.get", lookup);
  const first = h.view();
  await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  // This mutation completes even while every status title lookup is blocked.
  expect(await h.invoke("setCapacity", { hostId: "local", pool: "heavy", capacity: 5 })).toMatchObject({ ok: true });
  const second = h.view();
  for (const [id, resolve] of pending) resolve(h.threads.get(id)!);
  expect((await first).titles).toEqual({ a: "Title a", b: "Title b" });
  await second; await h.view(); expect(lookup).toHaveBeenCalledTimes(2);
  h.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    lookup.mock.calls.push([{ threadId }]); return makeThreadResponse({ ...h.threads.get(threadId), title: `Updated ${threadId}` });
  });
  await h.harness.behavior.emitThreadEvent("thread.archived", { thread: h.threads.get("a")! });
  expect((await h.view()).titles).toEqual({ a: "Updated a", b: "Title b" });
  expect(lookup).toHaveBeenCalledTimes(3);
  h.advance(60001); expect((await h.view()).titles).toEqual({ a: "Updated a", b: "Updated b" });
  expect(lookup).toHaveBeenCalledTimes(5);
});
it("renders short human CLI output while preserving JSON envelopes", async () => {
  const h = await setup();
  const request = await h.harness.behavior.runCli(["request", "--pool", "heavy", "--job", "full suite", "--est", "10m"], { threadId: "a" });
  expect(request.stdout).toContain("Queued req-"); expect(request.stdout).toContain("estimate 10m");
  const gate = await h.harness.behavior.runCli(["gate"], { threadId: "a" });
  expect(gate.stdout).toBe("PASS memory free 75.0% (min 20%) · load 1.0 (max 18) · streak 1/2 · sampled 12:00:00.000Z");
  await h.grant();
  const status = await h.harness.behavior.runCli(["status"]);
  expect(status.stdout).toContain("heavy · 1/4 slots held · 0 queued"); expect(status.stdout).toContain("Title a");
  const log = await h.harness.behavior.runCli(["log", "--limit", "2"]);
  expect(log.stdout).toContain("2026-11-07T12:00:15.000Z · grant");
  expect(log.stdout).toMatch(/· place · heavy · req-\d+ · lease-\d+ · a · local direct$/m);
  const json = await h.harness.behavior.runCli(["status", "--json"]);
  expect(JSON.parse(json.stdout!)).toMatchObject({ ok: true, data: { titles: { a: "Title a" } } });
});

it("validates and parses comma-separated observer settings, including empty and whitespace", async () => {
  const h = await setup();
  await h.configure({ observerEvents: " grant, warn,grant " });
  expect((await h.view()).hostSettings.local).toMatchObject({ observerEvents: ["grant", "warn"] });
  await expect(h.configure({ observerEvents: "warn,unknown" })).rejects.toThrow();
  await expect(h.configure({ observerEvents: "warn," })).rejects.toThrow();
  await expect(h.configure({ observerEvents: "queue-wait" })).rejects.toThrow();
  await h.configure({ observerEvents: " " });
  expect((await h.view()).hostSettings.local.observerEvents).toEqual([]);
});
it("starts with settings that still name the removed notices and keeps the other events and recipients", async () => {
  const h = await setup(undefined, undefined, { observerThreadId: "b", observerEvents: "warn,queue-wait,gate-hold", observerEventThreads: "queue-wait=gone,gate-hold=b", observerQueueWaitMinutes: 20, observerGateHoldMinutes: 15 });
  const view = await h.view();
  expect(view.hostSettings.local).toMatchObject({ observerThreadId: "b", observerEvents: ["warn", "gate-hold"], observerEventThreads: { "gate-hold": "b" } });
  expect(view.settingsWarnings).toEqual([]);
  await h.configure({ loadMax: 10 });
  expect(JSON.parse(await readFile(join(h.path, "config.json"), "utf8")).values).toEqual({ observerThreadId: "b", observerEvents: "warn,gate-hold", observerEventThreads: "gate-hold=b", loadMax: 10 });
});
it("loads state and audit records written by earlier releases and retains leases, ports and queues", async () => {
  const h = await setup(); await h.grant(); await h.request("b"); await h.invoke("port", { threadId: "a", hostId: "local" });
  const saved = JSON.parse(await readFile(join(h.path, "state.json"), "utf8"));
  for (const request of saved.requests) request.queueWaitAlerted = true;
  for (const host of Object.values(saved.hosts) as any[]) Object.assign(host.gate, { failingSince: 1, holdAlerted: true });
  const old = ["queue-wait", "gate-hold"].map((type, i) => ({ seq: saved.nextAuditSeq + i, at: h.runtime.now(), type, hostId: "local" }));
  saved.audit.push(...old); saved.nextAuditSeq += old.length;
  const parsed = stateSchema.parse(saved);
  expect(parsed.requests[0]).not.toHaveProperty("queueWaitAlerted");
  expect(parsed.hosts.local.gate).not.toHaveProperty("failingSince");
  expect(parsed.audit.slice(-2).map(e => e.type)).toEqual(["queue-wait", "gate-hold"]);
  await writeFile(join(h.path, "state.json"), JSON.stringify(saved));
  const restored = await setup(h.path); const view = await restored.view();
  expect(view.pools[0].leases).toHaveLength(1); expect(view.pools[0].queue).toHaveLength(1); expect(view.ports).toHaveLength(1);
});
it("observer CLI and tool show, self, hand over, filter and clear through settings", async () => {
  const h = await setup();
  expect(await h.invoke("observer", {})).toMatchObject({ ok: true, data: { threadId: null, title: null, events: DEFAULT_SETTINGS.observerEvents } });
  const self = await h.harness.behavior.runCli(["observer", "--self", "--events", " warn,expire ", "--json"], { threadId: "a" });
  expect(self.exitCode).toBe(0); expect(JSON.parse(self.stdout!)).toMatchObject({ data: { threadId: "a", title: "Title a", events: ["warn", "expire"] } });
  expect((await h.view()).hostSettings.local.observerThreadId).toBe("a");
  h.send.mockClear();
  const handover = await h.harness.behavior.runCli(["observer", "--thread", "b", "--json"]);
  expect(handover.exitCode).toBe(0);
  expect(h.send).toHaveBeenCalledTimes(2);
  expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "b", input: [expect.objectContaining({ text: expect.stringContaining("Events: warn, expire") })] }));
  expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a", input: [expect.objectContaining({ text: expect.stringContaining("Observer handed over to Title b") })] }));
  expect((await h.harness.behavior.runCli(["observer"])).stdout).toContain("b · Title b");
  expect(JSON.parse(await h.harness.behavior.callAgentTool("slots_observer", { self: true }, { threadId: "a" }) as string)).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(JSON.parse(await h.harness.behavior.callAgentTool("slots_observer", { toThreadId: "a" }, { threadId: "b" }) as string)).toMatchObject({ ok: true, data: { threadId: "a" } });
  expect(await h.invoke("observer", { events: "" })).toMatchObject({ ok: true, data: { events: [] } });
  expect((await h.harness.behavior.runCli(["observer", "--clear", "--json"])).exitCode).toBe(0);
  expect((await h.view()).hostSettings.local.observerThreadId).toBeNull();
  expect(JSON.stringify(await h.invoke("log", {}))).toContain("observer");
});
it("observer rejects invalid targets, conflicting operations and unknown events", async () => {
  const h = await setup();
  for (const params of [{ toThreadId: "missing" }, { self: true }, { self: true, threadId: "a", clear: true }, { events: "unknown" }])
    expect((await h.invoke("observer", params)).ok).toBe(false);
  h.threads.set("b", makeThreadResponse({ id: "b", archivedAt: Date.parse("2026-11-07T12:00:00Z") }));
  expect((await h.invoke("observer", { toThreadId: "b" })).ok).toBe(false);
  h.harness.sdk.stub("environments.get", async () => ({ hostId: "remote" }));
  expect((await h.invoke("observer", { toThreadId: "a" })).ok).toBe(false);
});
it.each(["thread.archived", "thread.deleted"] as const)("clears and audits an ended observer: %s", async event => {
  const h = await setup(); await h.invoke("observer", { toThreadId: "a" }); h.send.mockClear();
  await h.harness.behavior.emitThreadEvent(event, { thread: h.threads.get("a")! });
  expect(await h.invoke("observer", {})).toMatchObject({ data: { threadId: null } });
  expect(h.send).not.toHaveBeenCalled();
  expect((await h.view()).audit[0]).toMatchObject({ type: "observer", reason: expect.stringContaining("a → none") });
});
it("startup clears a dead configured observer", async () => {
  const h = await setup(undefined, undefined, { observerThreadId: "missing" });
  expect(await h.invoke("observer", {})).toMatchObject({ data: { threadId: null } });
  expect((await h.view()).audit).toContainEqual(expect.objectContaining({ type: "observer", reason: expect.stringContaining("missing → none") }));
});

it("returns the SDK machine display name and tolerates a failed name lookup", async () => {
  const h = await setup();
  expect((await h.view()).localHostName).toBe("Work laptop");
  h.harness.sdk.stub("hosts.get", async () => { throw new Error("offline"); });
  expect((await h.view()).localHostName).toBe("Work laptop");
  h.advance(300001);
  expect((await h.view()).localHostName).toBeNull();
});

it.each([0, 1, 4])("pluralizes CLI capacity and pool status for %s slots", capacity => {
  const noun = capacity === 1 ? "slot" : "slots";
  expect(renderResult("setCapacity", { ok: true, data: { capacity } }, false).stdout).toBe(`Capacity ${capacity} ${noun}`);
  expect(renderResult("status", { ok: true, data: { pools: [{ pool: "heavy", capacity, leases: [], queue: [] }], titles: {} } }, false).stdout)
    .toBe(`heavy · 0/${capacity} ${noun} held · 0 queued`);
});

it("renders each machine's Docker health in the CLI status, with unknown parts and their reasons", () => {
  const host = { remote: false, requested: "observe", mode: "observe", holding: false, reasons: [], checkedAt: 1, note: null, delivery: null } as const;
  const data = { pools: [{ pool: "heavy", hostId: "a", capacity: 1, leases: [], queue: [] }, { pool: "heavy", hostId: "b", capacity: 1, leases: [], queue: [] }], titles: {}, localHostId: "a",
    dockerHosts: [{ ...host, hostId: "a", files: { state: "known", value: { used: 5, limit: 100 }, at: 1 }, containers: { state: "known", value: 0, at: 1 } },
      { ...host, hostId: "b", remote: true, files: { state: "unknown", code: "timeout", lastAt: null }, containers: { state: "unknown", code: "timeout", lastAt: null } }] };
  expect(renderResult("status", { ok: true, data }, false).stdout?.split("\n").filter(line => line.includes("Docker")))
    .toEqual(["  Docker health · not closing this machine · check mode observe · files 5/100 · test containers 0 old", "  Docker health · not closing this machine · check mode observe · files unknown (timeout) · test containers unknown (timeout) · Container inventory unknown does not by itself hold heavy runs"]);
});

it("names the load and memory limits that close a machine to new heavy runs in the CLI status", () => {
  const settings = { memFreeMinPct: 30, loadMax: 18, loadMaxAway: 40 };
  const reading = (memFreePct: number, load1: number, at = 100_000) => ({ latest: { memFreePct, load1, at, passed: false }, streak: 0 });
  const pool = (hostId: string, away = false) => ({ pool: "heavy", hostId, capacity: 1, leases: [], queue: [], ...(away ? { presence: { away, idleMinutes: 20, extra: 0, reason: "no input 20 min" } } : {}) });
  const strict = { ...settings, loadMaxAway: 12 };
  const data = { at: 100_000, titles: {}, localHostId: "a",
    pools: [pool("a"), pool("away", true), pool("both", true), pool("strict", true), pool("tight", true), pool("same", true), pool("remote"), pool("stale"), pool("ok")],
    gates: { a: reading(29.96, 21.37), away: reading(50, 21), both: reading(50, 42), strict: reading(50, 15), tight: reading(10, 15), same: reading(50, 21), remote: reading(10, 1), stale: reading(1, 99, 0), ok: reading(50, 1) },
    hostSettings: { a: settings, away: settings, both: settings, strict, tight: strict, same: { ...settings, loadMaxAway: 18 }, remote: { ...settings, gated: false }, stale: { ...settings, gated: false }, ok: settings } };
  expect(renderResult("status", { ok: true, data }, false).stdout?.split("\n").filter(line => !line.includes("Docker")))
    .toEqual(["heavy · 0/1 slot held · 0 queued", "  New heavy runs closed: memory free 29.96% (minimum 30%)", "  New heavy runs closed: load 21.37 (must be below 18)",
      "heavy · away · 0/1 slot held · 0 queued", "  Away 20 min: no extra slots", "  Normal load check fails: load 21 (must be below 18)",
      "heavy · both · 0/1 slot held · 0 queued", "  Away 20 min: no extra slots", "  Normal load check fails: load 42 (must be below 18)", "  Away load check fails: load 42 (must be below 40)",
      "heavy · strict · 0/1 slot held · 0 queued", "  Away 20 min: no extra slots", "  Away load check fails: load 15 (must be below 12)",
      "heavy · tight · 0/1 slot held · 0 queued", "  Away 20 min: no extra slots", "  New heavy runs closed: memory free 10% (minimum 30%)", "  Away load check fails: load 15 (must be below 12)",
      "heavy · same · 0/1 slot held · 0 queued", "  Away 20 min: no extra slots", "  New heavy runs closed: load 21 (must be below 18)",
      "heavy · remote · 0/1 slot held · 0 queued", "  New heavy runs closed: memory free 10% (minimum 30%)",
      "heavy · stale · 0/1 slot held · 0 queued", "heavy · ok · 0/1 slot held · 0 queued"]);
});

it.each([
  [18, 64, 4], [8, 128, 2], [32, 32, 2], [1, 4, 1], [0, 0, 1],
])("derives limits from %s cores and %s GiB", async (cores, memoryGiB, capacity) => {
  const h = await setup(undefined, { cores, totalMemory: memoryGiB * 1024 ** 3 });
  expect(await h.view()).toMatchObject({
    hostSettings: { local: { loadMax: Math.max(1, cores), capacities: { heavy: capacity, "local-model": 1 } } }, settingsWarnings: [] });
});

it("keeps explicit values, permits disabled pools, and rejects writes above machine limits", async () => {
  const h = await setup(undefined, { cores: 24, totalMemory: 128 * 1024 ** 3 }, { loadMax: 18, heavyCapacity: 2 });
  expect(await h.view()).toMatchObject({ hostSettings: { local: { loadMax: 18, capacities: { heavy: 2 } } } });
  await expect(h.configure({ loadMax: 25 })).rejects.toThrow("Load limit cannot exceed 24 CPU cores");
  await expect(h.configure({ heavyCapacity: 25 })).rejects.toThrow("Heavy capacity cannot exceed 24 CPU cores");
  expect(await h.invoke("setCapacity", { hostId: "local", pool: "heavy", capacity: 25 })).toMatchObject({ ok: false, error: { message: "Heavy capacity cannot exceed 24 CPU cores" } });
  const cli = await h.harness.behavior.runCli(["capacity", "--pool", "heavy", "25"]);
  expect(cli.exitCode).toBe(1);
  expect(cli.stdout).toContain("Heavy capacity cannot exceed 24 CPU cores");
  expect((await h.view()).hostSettings.local.capacities.heavy).toBe(2);
  await h.configure({ loadMax: 12, heavyCapacity: 0 });
  expect((await h.view()).hostSettings.local).toMatchObject({ loadMax: 12, capacities: { heavy: 0 } });
  await expect(h.configure({ loadMax: 0 })).rejects.toThrow();
});

it.each([false, true])("uses current definition defaults after reload; explicit settings: %s", async explicit => {
  const h = await setup();
  await h.view();
  if (explicit) await h.configure({ loadMax: 18, heavyCapacity: 4 });
  let invoke = h.invoke;
  const replacement = await h.harness.lifecycle.reload(async bb => {
    ({ invoke } = await register(bb, { ...h.runtime, cores: () => 24, totalMemory: () => 128 * 1024 ** 3 }));
  });
  cleanups.push(() => replacement.harness.lifecycle.dispose());
  const result = await invoke("status", {});
  expect(result).toMatchObject({ ok: true, data: { hostSettings: { local: { loadMax: explicit ? 18 : 24, capacities: { heavy: explicit ? 4 : 6 } } } } });
});

it("settings list other bb machines by name, and an empty list when listing fails or times out", async () => {
  const h = await setup();
  h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local", name: "Work laptop" }), makeHostResponse({ id: "host_example", name: "Build box", status: "disconnected" })] as never);
  const expected = [{ id: "host_example", name: "Build box", connected: false }];
  expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { hosts: expected } });
  expect(await h.invoke("config", { operation: "show" })).toMatchObject({ ok: true, data: { hosts: expected } });
  for (const failing of [() => Promise.reject(new Error("offline")), () => new Promise(() => {})]) {
    const next = await setup();
    next.harness.sdk.stub("hosts.list", failing as never);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const read = next.invoke("settingsRead", {}); await vi.advanceTimersByTimeAsync(10001);
      expect(await read).toMatchObject({ ok: true, data: { hosts: [] } });
    } finally { vi.useRealTimers(); }
  }
});

it("caps local model capacity at 16: maxima, writes, setCapacity, and a stored larger value warns and clamps", async () => {
  const h = await setup(undefined, undefined, { localModelCapacity: 40 });
  expect(await h.view()).toMatchObject({ hostSettings: { local: { capacities: { "local-model": 16 } } }, settingsWarnings: ["Saved local model capacity 40 exceeds 16; using 16."] });
  expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { maxima: { localModelCapacity: 16 } } });
  await expect(h.configure({ localModelCapacity: 17 })).rejects.toThrow("Local model capacity cannot exceed 16");
  expect(await h.invoke("setCapacity", { hostId: "local", pool: "local-model", capacity: 17 })).toMatchObject({ ok: false });
  expect(await h.invoke("setCapacity", { hostId: "local", pool: "local-model", capacity: 16 })).toMatchObject({ ok: true });
});

it("clamps saved values on smaller machines and surfaces warnings without rewriting them", async () => {
  const h = await setup(undefined, { cores: 8, totalMemory: 32 * 1024 ** 3 }, { loadMax: 18, heavyCapacity: 12 });
  expect(await h.view()).toMatchObject({
    hostSettings: { local: { loadMax: 8, capacities: { heavy: 8 } } }, settingsWarnings: [
      "Saved load limit 18 exceeds 8 CPU cores; using 8.", "Saved heavy capacity 12 exceeds 8 CPU cores; using 8.",
    ] });
  expect((await h.harness.behavior.runCli(["status"])).stdout).toContain("Warning: Saved load limit 18 exceeds 8 CPU cores; using 8.");
  let invoke = h.invoke;
  const replacement = await h.harness.lifecycle.reload(async bb => {
    ({ invoke } = await register(bb, { ...h.runtime, cores: () => 24 }));
  });
  cleanups.push(() => replacement.harness.lifecycle.dispose());
  expect(await invoke("status", {})).toMatchObject({ ok: true, data: { settingsWarnings: [], hostSettings: { local: { loadMax: 18, capacities: { heavy: 12 } } } } });
});

it("uses the resolved limit in the gate CLI", async () => {
  const h = await setup(undefined, { cores: 6, totalMemory: 64 * 1024 ** 3 });
  h.metrics.mockResolvedValue({ memFreePct: 75, load1: 25 });
  await h.request();
  const gate = await h.harness.behavior.runCli(["gate"], { threadId: "a" });
  expect(gate.stdout).toContain("(max 6)");
});

it("settings RPC validates before saving, unsets defaults, and validates observer targets", async () => {
  const h = await setup();
  expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { cores: 18, heavyDefault: 4, values: { heavyCapacity: 4 } } });
  expect(await h.invoke("settingsWrite", { values: { ["heavyCapacity"]: 19 } })).toMatchObject({ ok: false });
  expect(await h.invoke("settingsWrite", { values: { ["portFrom"]: 42000 } })).toMatchObject({ ok: false });
  expect(await h.invoke("settingsWrite", { values: { ["heartbeatIntervalMinutes"]: 60 } })).toMatchObject({ ok: false });
  expect(await h.invoke("settingsWrite", { values: { ["grantMode"]: "invalid" } })).toMatchObject({ ok: false });
  expect(await h.invoke("settingsWrite", { values: { ["unknown"]: 1 } })).toMatchObject({ ok: false });
  expect((await h.view()).hostSettings.local.portRange.from).toBe(41000);
  expect(await h.invoke("settingsWrite", { values: { ["heavyCapacity"]: 2 } })).toMatchObject({ ok: true });
  expect(await h.invoke("settingsWrite", { unset: ["heavyCapacity"] })).toMatchObject({ ok: true, data: { values: { heavyCapacity: 4 } } });
  expect(await h.invoke("settingsWrite", { values: { ["observerThreadId"]: "missing" } })).toMatchObject({ ok: false });
  expect(await h.invoke("settingsWrite", { values: { ["observerThreadId"]: "b" } })).toMatchObject({ ok: true });
  expect(await h.invoke("settingsWrite", { values: { ["observerEvents"]: "warn,expire" } })).toMatchObject({ ok: true });
  expect((await h.view()).hostSettings.local).toMatchObject({ observerThreadId: "b", observerEvents: ["warn", "expire"] });
  expect(await h.invoke("settingsWrite", { values: { ["observerThreadId"]: "" } })).toMatchObject({ ok: true });
  let invoke = h.invoke;
  const replacement = await h.harness.lifecycle.reload(async bb => { ({ invoke } = await register(bb, { ...h.runtime, cores: () => 24, totalMemory: () => 128 * 1024 ** 3 })); });
  cleanups.push(() => replacement.harness.lifecycle.dispose());
  expect(await invoke("settingsRead", {})).toMatchObject({ ok: true, data: { values: { heavyCapacity: 6 } } });
});

it("settingsWrite accepts an observer from another project on a Slots host, refuses one on an unlisted host, and settingsRead returns it", async () => {
  const h = await setup();
  const own = h.threads.get("a")!;
  h.threads.set("other_project", makeThreadResponse({ id: "other_project", title: "Manager of another project", projectId: `${own.projectId}_other`, environmentId: "env" }));
  h.threads.set("other_far", makeThreadResponse({ id: "other_far", title: "Elsewhere", projectId: `${own.projectId}_other`, environmentId: "env-far" }));
  expect(h.threads.get("other_project")!.projectId).not.toBe(own.projectId);
  expect(await h.invoke("settingsWrite", { values: { observerThreadId: "other_project" } })).toMatchObject({ ok: true, data: { values: { observerThreadId: "other_project" } } });
  expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { values: { observerThreadId: "other_project" } } });
  expect(await h.invoke("settingsWrite", { values: { observerThreadId: "other_far" } }))
    .toMatchObject({ ok: false, error: { message: expect.stringContaining("Slots leases only on the BB server host (local) and machines listed in the remoteHosts setting; thread other_far is on host_example") } });
  expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { values: { observerThreadId: "other_project" } } });
  // The same session is accepted once its machine is listed in Other machines.
  await h.configure({ remoteHosts: "host_example=2" });
  expect(await h.invoke("settingsWrite", { values: { observerThreadId: "other_far" } })).toMatchObject({ ok: true, data: { values: { observerThreadId: "other_far" } } });
});





it("config CLI and tool share validation, unset explicit keys, and preserve config on failed writes", async () => {
  const h = await setup();
  expect((await h.harness.behavior.runCli(["config", "set", "heavyCapacity", "2"])).exitCode).toBe(0);
  expect((await h.harness.behavior.runCli(["config", "show"])).stdout).toContain("heavyCapacity = 2");
  expect((await h.harness.behavior.runCli(["config", "set", "loadMax", "19"])).exitCode).toBe(1);
  expect((await h.harness.behavior.runCli(["config", "set", "portFrom", "42000"])).exitCode).toBe(1);
  expect((await h.harness.behavior.runCli(["config", "set", "unknown", "1"])).exitCode).toBe(1);
  expect((await h.harness.behavior.runCli(["config", "unset", "heavyCapacity", "--json"])).stdout).toContain('"set":false');
  // The command the README and the skill give before a downgrade.
  expect((await h.harness.behavior.runCli(["config", "set", "observerProjectId", "proj_example"])).exitCode).toBe(0);
  expect((await h.harness.behavior.runCli(["config", "unset", "observerProjectId", "--json"])).stdout).toContain('"set":false');
  expect((await h.harness.behavior.runCli(["config", "get", "loadMax"])).stdout.trim()).toBe(`loadMax = ${(await h.view()).hostSettings.local.loadMax}`);
  await h.configure({ observerThreadId: "a" });
  const response = await h.harness.behavior.callAgentTool("slots_config", { operation: "set", key: "loadMax", value: 12 }, { threadId: "a" });
  expect(JSON.parse(response as string)).toEqual({ ok: true, data: { key: "loadMax", value: 12, default: expect.any(Number), max: expect.any(Number), set: true } });
  await h.invoke("config", { operation: "unset", key: "observerThreadId" });
  expect(await h.invoke("config", { operation: "get", key: "grantMode" })).toEqual({ ok: true, data: { key: "grantMode", value: "auto", default: "auto", set: false } });
  expect(await h.invoke("config", { operation: "show" })).toMatchObject({ ok: true, data: { values: { loadMax: 12 }, setKeys: ["loadMax"] } });
  vi.spyOn(h.runtime.store, "saveConfig").mockRejectedValueOnce(new Error("disk full"));
  expect(await h.invoke("settingsWrite", { values: { loadMax: 10 } })).toMatchObject({ ok: false });
  expect((await h.view()).hostSettings.local.loadMax).toBe(12);
  expect(JSON.parse(await readFile(join(h.path, "config.json"), "utf8"))).toEqual({ version: 1, values: { loadMax: 12 } });
  expect(h.harness.inspection.realtimeSignals).toContainEqual(expect.objectContaining({ channel: SLOTS_CHANGED }));
});


it("missing config uses defaults without consulting old plugin settings or creating config", async () => {
  const h = await setup();
  const legacyRead = vi.fn(async () => ({ ok: true, values: { observerThreadId: "b", heavyCapacity: 2 } }));
  h.harness.sdk.stub("plugins.getSettings", legacyRead);
  expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { setKeys: [], values: { observerThreadId: "", heavyCapacity: 4, loadMax: 18 } } });
  expect(legacyRead).not.toHaveBeenCalled();
  await expect(readFile(join(h.path, "config.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("reads, validates and unsets the native Docker clock skew limit", async () => {
  const h = await setup();
  const key = "dockerClockSkewLimitMs";
  const read = async () => {
    const result = await h.harness.behavior.runCli(["config", "get", key, "--json"]);
    expect(result.exitCode).toBe(0);
    return JSON.parse(result.stdout ?? "");
  };
  expect(await read()).toEqual({ ok: true, data: { key, value: 20, default: 20, set: false } });
  expect(await h.invoke("settingsWrite", { values: { [key]: 12 } })).toMatchObject({ ok: true, data: { values: { [key]: 12 }, setKeys: [key] } });
  expect(await h.invoke("settingsWrite", { values: { [key]: 0.5 } })).toMatchObject({ ok: false });
  expect(await read()).toEqual({ ok: true, data: { key, value: 12, default: 20, set: true } });
  expect((await h.harness.behavior.runCli(["config", "unset", key])).exitCode).toBe(0);
  expect(await read()).toEqual({ ok: true, data: { key, value: 20, default: 20, set: false } });
  await expect(readFile(join(h.path, "config.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps the clock limit and legacy settings unchanged when a mixed write cannot save", async () => {
  const h = await setup();
  await h.configure({ dockerClockSkewLimitMs: 12, loadMax: 7 });
  vi.spyOn(h.runtime.store, "saveConfig").mockRejectedValueOnce(new Error("disk full"));
  expect(await h.invoke("settingsWrite", { values: { dockerClockSkewLimitMs: 5, loadMax: 9 } })).toMatchObject({ ok: false });
  expect(await h.invoke("settingsRead", {})).toMatchObject({
    ok: true, data: { values: { dockerClockSkewLimitMs: 12, loadMax: 7 } },
  });
});

it("keeps observer and explicit overrides from an existing config file on restart", async () => {
  const h = await setup(undefined, undefined, { observerThreadId: "b", heavyCapacity: 2 });
  expect(await h.invoke("observer", {})).toMatchObject({ ok: true, data: { threadId: "b" } });
  let invoke = h.invoke;
  const replacement = await h.harness.lifecycle.reload(async bb => { ({ invoke } = await register(bb, h.runtime)); });
  cleanups.push(() => replacement.harness.lifecycle.dispose());
  expect(await invoke("settingsRead", {})).toMatchObject({ ok: true, data: { values: { observerThreadId: "b", heavyCapacity: 2 }, setKeys: expect.arrayContaining(["heavyCapacity", "observerThreadId"]) } });
});

it("exposes acquire, use heartbeat and done through CLI and RPC", async () => {
  const h = await setup();
  const queued = await h.harness.behavior.runCli(["acquire", "--direct", "--pool", "heavy", "--job", "test", "--est", "1m", "--timeout", "1ms"], { threadId: "a" });
  expect(queued.exitCode).toBe(75);
  expect((await h.view()).pools[0].queue[0].graceUntil).not.toBeNull();
  const acquired = await h.invoke("acquire", { hostId: "local", pool: "heavy", threadId: "a", job: "test", estMs: 60000 });
  if (!acquired.ok) throw new Error(acquired.error.message);
  const useId = (acquired.data as { useId: string }).useId;
  expect((await h.harness.behavior.runCli(["heartbeat", "--use", useId], { threadId: "b" })).exitCode).toBe(2);
  expect((await h.harness.behavior.runCli(["heartbeat", "--use", useId], { threadId: "a" })).exitCode).toBe(0);
  expect((await h.harness.behavior.runCli(["done", useId], { threadId: "a" })).exitCode).toBe(0);
  expect((await h.view()).pools[0].queue).toHaveLength(0);
});

it("shows a use that waits for its work mirror apart from a working one until the report is cleared or stops", async () => {
  const h = await setup();
  await h.grant("a");
  const acquired = await h.invoke("acquire", { hostId: "local", pool: "heavy", threadId: "a", job: "test", estMs: 60000 });
  if (!acquired.ok) throw new Error(acquired.error.message);
  const useId = (acquired.data as { useId: string }).useId;
  const beat = async (...args: string[]) => (await h.harness.behavior.runCli(["heartbeat", "--use", useId, ...args], { threadId: "a" })).exitCode;
  const status = async () => (await h.harness.behavior.runCli(["status"], { threadId: "a" })).stdout;
  const waiting = `${useId} waiting for the mirror since 2026-11-07T11:00:00.000Z`, since = String(Date.parse("2026-11-07T11:00:00Z") / 1000);
  expect(await status()).not.toContain("waiting for the mirror");
  expect(await beat("--mirror-wait", since)).toBe(0);
  expect(await status()).toContain(waiting);
  expect(await beat()).toBe(0); // a plain renewal leaves the report as it is
  expect(await status()).toContain(waiting);
  expect(await beat("--mirror-wait", "0")).toBe(0);
  expect(await status()).not.toContain("waiting for the mirror");
  expect(await beat("--mirror-wait", since)).toBe(0);
  h.advance(90_001);
  expect(await status()).not.toContain("waiting for the mirror");
  expect((await h.view()).mirrorWaits).toBeUndefined();
});

it("withdraws a queued targeted use when its CLI client disconnects", async () => {
  const h = await setup();
  const controller = new AbortController();
  const waiting = h.harness.behavior.runCli(
    ["acquire", "--target-host", "local", "--pool", "heavy", "--job", "target cancellation", "--est", "1m", "--wrapper-version", slotsVersion],
    { threadId: "a", signal: controller.signal },
  );
  try {
    await vi.waitFor(async () => expect((await h.view()).pools[0].queue).toHaveLength(1));
    controller.abort("Client connection prematurely closed.");
    expect(await waiting).toMatchObject({ exitCode: 1, stdout: expect.stringContaining("canceled") });
    expect((await h.view()).pools[0].queue).toHaveLength(0);
    expect((await h.view()).pools[0].leases).toHaveLength(0);
  } finally {
    controller.abort("Client connection prematurely closed.");
    await waiting;
  }
});

it("keeps a prioritized request on disk across a CLI interruption and restart", async () => {
  const h = await setup();
  const controller = new AbortController();
  const params = { hostId: "local", pool: "heavy", threadId: "a", job: "test", estMs: 60_000 };
  const waiting = h.harness.behavior.runCli(["acquire", "--direct", "--pool", "heavy", "--job", "test", "--est", "1m"], { threadId: "a", signal: controller.signal });
  try {
    await vi.waitFor(async () => expect((await h.view()).pools[0].queue).toHaveLength(1));
    const [{ id, createdAt, uses }] = (await h.view()).pools[0].queue;
    expect(await h.invoke("prioritize", { requestId: id, priority: "high" })).toMatchObject({ ok: true });
    controller.abort(); // BB aborts its plugin lifetime before draining CLI calls.
    expect(await waiting).toMatchObject({ exitCode: 75, stdout: expect.stringContaining("Slots reloaded") });
    await h.harness.lifecycle.dispose();

    const restored = await setup(h.path);
    expect((await restored.view()).pools[0].queue).toEqual([expect.objectContaining({
      id, createdAt, priority: "high", uses: [], graceUntil: createdAt + DEFAULT_SETTINGS.heartbeatIntervalMs,
    })]);
    const retry = await restored.invoke("acquire", params);
    expect(retry).toMatchObject({ ok: true, data: { kind: "queued", request: { id, createdAt, priority: "high", graceUntil: null } } });
    expect((await restored.view()).pools[0].queue[0].uses).toEqual([expect.objectContaining({ id: expect.any(String) })]);
    expect((await restored.view()).pools[0].queue[0].uses?.[0].id).not.toBe(uses?.[0].id);
  } finally {
    controller.abort("Client connection prematurely closed.");
    await waiting;
  }
});


it("loads 0.3 state and restores active uses", async () => {
  const h = await setup(); await h.request();
  const old = JSON.parse(await readFile(join(h.path, "state.json"), "utf8"));
  expect(stateSchema.parse(old).requests[0]).toMatchObject({ uses: [], autoRelease: false, graceUntil: null });
  await h.invoke("acquire", { hostId: "local", pool: "heavy", threadId: "a", job: "test", estMs: 60000 });
  const restored = await setup(h.path);
  expect((await restored.view()).pools[0].queue[0].uses).toHaveLength(1);
});

it("acquire resolves a grant at its deadline and cleans up on client disconnect", async () => {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const lease = { id: "lease-2", requestId: "req-1" };
  const invoke = vi.fn(async (method: string) => {
    if (method === "acquire") return { ok: true, data: { kind: "queued", request: { id: "req-1", hostId: "local" }, useId: "use-3" } };
    if (method === "waitStatus") return { ok: true, data: { heartbeatIntervalMs: 600000, request: { id: "req-1", uses: [{ id: "use-3" }] }, position: 1 } };
    if (method === "heartbeatUse") return { ok: true, data: { kind: "queued", useId: "use-3" } };
    if (method === "detach") return { ok: true, data: { kind: "leased", lease, useId: "use-3" } };
    return { ok: true, data: null };
  });
  registerCli(host.bb, invoke as Invoke);
  const args = ["acquire", "--direct", "--pool", "heavy", "--job", "tests", "--est", "1m", "--timeout", "1ms"];
  const granted = await host.harness.behavior.runCli(args, { threadId: "a" });
  expect(granted).toMatchObject({ exitCode: 0, stdout: "use use-3 lease lease-2 renew 200" });
  const controller = new AbortController(); controller.abort("Client connection prematurely closed.");
  expect((await host.harness.behavior.runCli(args, { threadId: "a", signal: controller.signal })).exitCode).toBe(1);
  expect(invoke).toHaveBeenCalledWith("done", { threadId: "a", useId: "use-3" });
  await host.harness.lifecycle.dispose();
});
it("withdraws a lease granted concurrently with a request wait abort", async () => {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const invoke = vi.fn(async (method: string, params: unknown) => {
    if (method === "request") return { ok: true, data: { kind: "queued", request: { id: "req-1" } } };
    if (method === "waitStatus") return { ok: true, data: { lease: { id: "lease-2", requestId: "req-1" } } };
    if (method === "release" && (params as { leaseId: string }).leaseId === "req-1") return { ok: false, error: { code: "not-found", message: "gone" } };
    return { ok: true, data: {} };
  });
  registerCli(host.bb, invoke as Invoke);
  const controller = new AbortController(); controller.abort();
  await host.harness.behavior.runCli(["request", "--pool", "heavy", "--job", "tests", "--est", "1m", "--wait", "--timeout", "1m"], { threadId: "a", signal: controller.signal });
  expect(invoke).toHaveBeenCalledWith("release", { threadId: "a", leaseId: "lease-2" });
  await host.harness.lifecycle.dispose();
});
it("expires a restored use even when its thread remains active", async () => {
  const h = await setup();
  await h.invoke("acquire", { hostId: "local", pool: "heavy", threadId: "a", job: "test", estMs: 60000 });
  await h.invoke("gate", { hostId: "local", threadId: "a" }); h.advance(15000); await h.invoke("gate", { hostId: "local", threadId: "a" });
  const next = await setup(h.path); next.advance(610000);
  const service = next.harness.behavior.runService("sampler");
  await vi.waitFor(async () => expect((await next.view()).pools[0].leases).toHaveLength(0));
  service.controller.abort(); await service.done;
});
it("prints the wrapper through the CLI", async () => {
  const h = await setup();
  const result = await h.harness.behavior.runCli(["wrapper"], { threadId: "a" });
  expect(result.exitCode).toBe(0); expect(result.stdout).toContain('bb slots acquire');
});

it("rejects stale CLI wrapper versions before any request and audits a bounded refusal for the caller", async () => {
  const h = await setup();
  await h.configure({ remoteHosts: "host_example=1" });
  const base = ["acquire", "--pool", "heavy", "--job", "suite", "--est", "1m", "--place", "auto", "--json"];
  const cli = (extra: string[]) => h.harness.behavior.runCli([...base, ...extra], { threadId: "a" });
  const older = "0.0.0";
  const newer = "9999.0.0";
  for (const [extra, expected] of [
    [["--wrapper-version", older], `older than installed Slots (wrapper ${older}; installed ${slotsVersion})`],
    [[], "bb slots wrapper, or pass --direct"],
    [["--wrapper-version", newer], `newer than installed Slots (wrapper ${newer}; installed ${slotsVersion})`],
    [["--wrapper-version", "@SLOTS_WRAPPER_VERSION@"], "Wrapper version is invalid"],
    [["--wrapper-version", "0.01.0"], "Wrapper version is invalid"],
    [["--wrapper-version", "unsafe!".repeat(20)], "wrapper invalid"],
    [["--direct", "--wrapper-version", slotsVersion], "--direct cannot be combined"],
  ] as const) {
    const result = await cli([...extra]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout!)).toMatchObject({ ok: false, error: { message: expect.stringContaining(expected) } });
  }
  expect((await h.view()).pools.flatMap(pool => [...pool.queue, ...pool.leases])).toEqual([]);
  const events = await h.harness.behavior.runCli(["log", "--json"]);
  expect(JSON.parse(events.stdout!).data.events).toEqual([
    expect.objectContaining({ type: "wrapper-refused", threadId: "a", reason: expect.stringContaining(older) }),
  ]);
  const human = await h.harness.behavior.runCli(["log"]);
  expect(human.stdout).toContain("wrapper-refused · a");
  h.advance(60_000);
  await cli([]);
  const again = JSON.parse((await h.harness.behavior.runCli(["log", "--json"])).stdout!);
  expect(again.data.events.filter((event: { type: string }) => event.type === "wrapper-refused")).toHaveLength(2);
  const spoofed = await cli(["--thread", "b"]);
  expect(JSON.parse(spoofed.stdout!).error.code).toBe("forbidden");
});

it("accepts the printed wrapper version and keeps deliberate direct CLI and RPC acquires available", async () => {
  const h = await setup();
  const printed = await h.harness.behavior.runCli(["wrapper"], { threadId: "a" });
  const version = printed.stdout?.match(/^wrapper_version='([^']+)'$/m)?.[1];
  expect(version).toBe(slotsVersion);
  expect(printed.stdout?.split("\n").at(2)).toBe(`wrapper_version='${slotsVersion}'`);
  const cli = (threadId: string, extra: string[]) => h.harness.behavior.runCli(
    ["acquire", "--pool", "service", "--job", "preview", "--est", "1m", "--json", ...extra], { threadId },
  );
  expect(JSON.parse((await cli("a", ["--wrapper-version", version!])).stdout!))
    .toMatchObject({ ok: true, data: { kind: "leased", lease: { holderThreadId: "a" } } });
  expect(JSON.parse((await cli("b", ["--direct"])).stdout!))
    .toMatchObject({ ok: true, data: { kind: "leased", lease: { holderThreadId: "b" } } });
  expect(await h.harness.behavior.callRpc("acquire", { hostId: "local", threadId: "a", pool: "service", job: "rpc", estMs: 60_000 }))
    .toMatchObject({ ok: true, data: { kind: "leased" } });
});

it.each(["service", "local-model"])("allows a direct %s acquire without a version and still rejects a supplied stale version", async (pool) => {
  const h = await setup();
  await h.invoke("gate", { hostId: "local", threadId: "a" });
  const cli = (extra: string[]) => h.harness.behavior.runCli(
    ["acquire", "--pool", pool, "--job", "direct", "--est", "1m", "--timeout", "1s", "--json", ...extra], { threadId: "a" },
  );
  const stale = await cli(["--wrapper-version", "0.0.0"]);
  expect(stale.exitCode).toBe(1);
  expect(JSON.parse(stale.stdout!)).toMatchObject({
    ok: false, error: { message: expect.stringContaining("older than installed Slots") },
  });
  expect((await h.view()).pools.flatMap(entry => [...entry.queue, ...entry.leases])).toEqual([]);
  const direct = await cli([]);
  expect(direct.exitCode).toBe(0);
  const grant = JSON.parse(direct.stdout!);
  expect(grant).toMatchObject({ ok: true, data: { kind: "leased", lease: { pool, holderThreadId: "a" } } });
  const leaseId = grant.data.lease.id;
  expect((await h.harness.behavior.runCli(["heartbeat"], { threadId: "a" })).exitCode).toBe(0);
  expect((await h.harness.behavior.runCli(["release", leaseId], { threadId: "a" })).exitCode).toBe(0);
  expect((await h.view()).pools.flatMap(entry => entry.leases)).toEqual([]);
});

it("allows heavy RPC and agent-tool acquires without a CLI client version", async () => {
  const h = await setup();
  const args = { pool: "heavy", job: "tests", estMs: 60_000 };
  expect(await h.harness.behavior.callRpc("acquire", { ...args, hostId: "local", threadId: "a" }))
    .toMatchObject({ ok: true, data: { kind: "queued" } });
  const tool = await h.harness.behavior.callAgentTool("slots_acquire", args, { threadId: "b" });
  expect(JSON.parse(tool as string)).toMatchObject({ ok: true, data: { kind: "queued" } });
});

it("validates watch settings, machine defaults/clamp, and preserves explicit 0.3.x observer filters", async () => {
  const h = await setup(undefined, { cores: 2, totalMemory: 8 * 1024 ** 3 }, { observerEvents: "warn,expire", watchCores: 8 });
  expect((await h.view()).hostSettings.local).toMatchObject({ watchPolicy: "warn", watchCores: 2, watchWindowSeconds: 120, idleLeaseMinutes: 30, observerEvents: ["warn", "expire"] });
  const invalid: Record<string, string | number>[] = [{watchPolicy:"pause"},{watchCores:0},{watchCores:3},{watchWindowSeconds:59},{watchWindowSeconds:901},{idleLeaseMinutes:9},{idleLeaseMinutes:241}];
  for (const values of invalid) await expect(h.configure(values)).rejects.toThrow();
  await h.configure({ watchPolicy: "off", watchWindowSeconds: 60, idleLeaseMinutes: 10 });
  expect(JSON.parse(await readFile(join(h.path, "config.json"), "utf8")).values).toMatchObject({ watchPolicy: "off", watchWindowSeconds: 60, idleLeaseMinutes: 10 });
  expect((await h.invoke("config", {operation:"unset",key:"watchCores"}))).toMatchObject({ok:true,data:{key:"watchCores",value:1,set:false}});
  expect((await h.harness.behavior.runCli(["status","--json"])).stdout).toContain('"average10m"');
});
it("restores 0.3.x leases/config without watch fields and keeps the original config file", async () => {
  const h=await setup(); await h.grant(); await h.configure({observerEvents:"warn"});
  const config=await readFile(join(h.path,"config.json"),"utf8");
  const saved=JSON.parse(await readFile(join(h.path,"state.json"),"utf8"));
  for(const host of Object.values(saved.hosts) as any[]) delete host.watch;
  for(const lease of saved.leases) {delete lease.idle;delete lease.holdingSince;}
  await writeFile(join(h.path,"state.json"),JSON.stringify(saved));
  const restored=await setup(h.path);
  expect((await restored.view()).pools[0].leases).toHaveLength(1);
  expect((await restored.view()).hostSettings.local).toMatchObject({watchPolicy:"warn",watchCores:3,observerEvents:["warn"]});
  expect(await readFile(join(h.path,"config.json"),"utf8")).toBe(config);
});
it("a hung watcher SDK read leaves gate operations and sampler ticks independent", async () => {
  const h=await setup(); await h.view();
  h.harness.sdk.stub("threads.list", ()=>new Promise(()=>{}));
  const watcher=h.harness.behavior.runService("watcher");
  const sampler=h.harness.behavior.runService("sampler");
  const gate=await h.invoke("gate",{threadId:"a",hostId:"local"}); expect(gate.ok).toBe(true);
  await vi.waitFor(()=>expect(h.metrics).toHaveBeenCalled());
  watcher.controller.abort(); sampler.controller.abort(); await Promise.all([watcher.done,sampler.done]);
});
it("watcher initialization errors leave the loop running for recovery", async () => {
  const h=await setup(); let calls=0;
  h.harness.sdk.stub("system.config",async()=>{if(calls++===0) throw new Error("temporary config failure"); return {primaryHostId:"local"};});
  const service=h.harness.behavior.runService("watcher");
  await vi.waitFor(()=>expect(h.harness.logEntries.some(e=>e.message.includes("temporary config failure"))).toBe(true));
  expect((await h.invoke("gate",{threadId:"a",hostId:"local"})).ok).toBe(true);
  service.controller.abort(); await service.done;
});

it("formats structured notifications as short readable Markdown", () => {
  expect(formatNotification({ title: "Idle heavy slot", lines: [{ value: "Tests" }, { label: "Lease", value: "`lease-199` · heavy slot 2" }, { label: "Holder", value: "`thr-a`" }], hint: "Run `bb slots release lease-199`." })).toBe("`Idle heavy slot`\nTests\n- Lease: `lease-199` · heavy slot 2\n- Holder: `thr-a`\nRun `bb slots release lease-199`.");
  expect(formatNotification({ title: "Slot granted", lines: [] })).not.toContain("[Slots]");
});

it("deduplicates restored state and publishes settings-only changes", async () => {
  const h = await setup(); await h.view();
  const save = vi.spyOn(h.runtime.store, "save");
  const before = h.harness.inspection.realtimeSignals.length;
  await h.configure({ loadMax: 10 });
  expect(h.harness.inspection.realtimeSignals.length).toBeGreaterThan(before);
  expect(save).not.toHaveBeenCalled();
  await h.invoke("gate", { threadId: "a", hostId: "local" });
  expect(save).toHaveBeenCalled();
});

it("retries a failed state save and remembers a loaded serialization", async () => {
  const h = await setup(); await h.view();
  const store = h.runtime.store;
  const saved = store.lastSaved;
  await mkdir(join(h.path, "state.json.tmp"));
  await expect(store.save('{"changed":true}')).rejects.toThrow();
  expect(store.lastSaved).toBe(saved);
  await rm(join(h.path, "state.json.tmp"), { recursive: true });
  await store.save('{"changed":true}');
  const restored = new DiskStore(h.path); await restored.load();
  expect(restored.lastSaved).toBe('{"changed":true}');
});


it("caches the host name and initializes before a host-requiring tool", async () => {
  const h = await setup();
  const get = vi.fn(async () => ({ ...makeHostResponse({ id: "local", name: "Work laptop" }), connectMachineId: null, threadStorageRootPath: null }));
  h.harness.sdk.stub("hosts.get", get);
  const result = JSON.parse(await h.harness.behavior.callAgentTool("slots_gate", {}, { threadId: "a" }) as string);
  expect(result.ok).toBe(true);
  for (let i = 0; i < 10; i++) await h.view();
  expect(get).toHaveBeenCalledTimes(1);
});

it("times out a hung lookup without ending the lease or applying a late result", async () => {
  const h = await setup(); await h.grant();
  let finish!: (value: ReturnType<typeof makeThreadResponse>) => void;
  h.harness.sdk.stub("threads.get", () => new Promise(resolve => { finish = resolve; }));
  vi.useFakeTimers();
  try {
    const pending = h.invoke("release", { threadId: "a" });
    await vi.advanceTimersByTimeAsync(10001);
    expect(await pending).toMatchObject({ ok: false, error: { message: expect.stringContaining("timed out") } });
    finish(makeThreadResponse({ id: "a", environmentId: "env" }));
    await Promise.resolve();
  } finally { vi.useRealTimers(); }
  h.harness.sdk.stub("threads.get", async () => h.threads.get("a")!);
  expect((await h.view()).pools[0].leases).toHaveLength(1);
});

it("throttles active holder heartbeats across sampler ticks", async () => {
  const h = await setup(); const lease = await h.grant();
  const get = vi.fn(async () => makeThreadResponse({ id: "a", environmentId: "env", status: "active" }));
  h.harness.sdk.stub("threads.get", get);
  for (let i = 1; i <= 8; i++) {
    h.advance(15000); const count = h.metrics.mock.calls.length;
    const service = h.harness.behavior.runService("sampler");
    try { await vi.waitFor(() => expect(h.metrics.mock.calls.length).toBeGreaterThan(count)); }
    finally { service.controller.abort(); await service.done; }
    expect(get).toHaveBeenCalledTimes(Math.floor(i / 4));
  }
  expect((await h.view()).pools[0].leases[0].lastHeartbeatAt).toBe(lease.lastHeartbeatAt + 120000);
});

it("keeps active holders ahead of the 30 minute TTL and 29 minute warning boundary", async () => {
  const h = await setup(); await h.configure({ leaseTtlMinutes: 30, heartbeatIntervalMinutes: 29 });
  await h.grant(); h.send.mockClear();
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "a", environmentId: "env", status: "active" }));
  for (let i = 0; i < 12; i++) {
    h.advance(15000); const count = h.metrics.mock.calls.length;
    const service = h.harness.behavior.runService("sampler");
    try { await vi.waitFor(() => expect(h.metrics.mock.calls.length).toBeGreaterThan(count)); }
    finally { service.controller.abort(); await service.done; }
  }
  const lease = (await h.view()).pools[0].leases[0];
  expect(lease.warnedAt).toBeNull();
  expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ input: [expect.objectContaining({ text: expect.stringContaining("to keep it") })] }));
});

it("continues the sampler after a holder lookup times out without late mutation", async () => {
  const h = await setup(); await h.grant(); h.advance(60000);
  let finish!: (thread: ReturnType<typeof makeThreadResponse>) => void;
  const get = vi.fn(() => new Promise<ReturnType<typeof makeThreadResponse>>(resolve => { finish = resolve; }));
  const prune = vi.spyOn(h.runtime.store, "prune"); h.metrics.mockClear();
  h.harness.sdk.stub("threads.get", get);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const service = h.harness.behavior.runService("sampler");
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10001);
    h.harness.sdk.stub("threads.get", async () => h.threads.get("a")!);
    // Queue a read behind the sampler: it completes only after tick and sample.
    const view = await h.view();
    expect(view.pools[0].leases).toHaveLength(1);
    expect(h.metrics).toHaveBeenCalled();
    expect(prune).toHaveBeenCalled();
    const before = await readFile(join(h.path, "state.json"), "utf8");
    finish(makeThreadResponse({ id: "a", environmentId: "env", status: "active" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(await readFile(join(h.path, "state.json"), "utf8")).toBe(before);
  } finally { service.controller.abort(); await service.done; vi.useRealTimers(); }
});

it("uses a short null cache after a host name timeout", async () => {
  const h = await setup(); await h.view(); h.advance(300001); let calls = 0;
  h.harness.sdk.stub("hosts.get", () => { calls++; return calls === 1 ? new Promise(() => {}) : Promise.resolve(makeHostResponse({ id: "local", name: "Recovered" })); });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = h.view(); await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1); await vi.advanceTimersByTimeAsync(10001);
    expect((await pending).localHostName).toBeNull();
    h.advance(29999); expect((await h.view()).localHostName).toBeNull(); expect(calls).toBe(1);
    h.advance(1); expect((await h.view()).localHostName).toBe("Recovered"); expect(calls).toBe(2);
  } finally { vi.useRealTimers(); }
});
it.each([["slots", true], ["someone-else", false]])("a queued notification extends the last queued row when it is ours: %s", async (origin, merges) => {
  const h = await setup();
  const row = { id: "q1", content: [{ type: "text", text: "Earlier notice", mentions: [] }], originPluginId: origin, state: "queued", editable: true, updatedAt: 42 };
  h.harness.sdk.stub("threads.queuedMessages.list", async () => [row] as never);
  h.harness.sdk.stub("threads.queuedMessages.update", async () => row as never);
  await h.grant();
  const update = h.harness.sdk.callsTo("threads.queuedMessages.update") as [{ threadId: string; queuedMessageId: string; expectedUpdatedAt: number; input: { text: string }[] }][];
  if (merges) {
    expect(h.send).not.toHaveBeenCalled();
    expect(update[0][0]).toMatchObject({ threadId: "a", queuedMessageId: "q1", expectedUpdatedAt: 42 });
    expect(update[0][0].input[0].text).toMatch(/^Earlier notice\n\n---\n\n[\s\S]*bb slots wrapper/);
    expect(update[0][0].input[0].text).not.toContain("[bb message from plugin");
  } else {
    expect(update).toEqual([]);
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a", mode: "queue-if-active" }));
  }
});
it("appends a lease warning to the last Slots queue row", async () => {
  const h = await setup(); await h.grant(); h.send.mockClear();
  const row = { id: "q1", content: [{ type: "text", text: "Earlier notice", mentions: [] }], originPluginId: "slots", state: "queued", editable: true, updatedAt: 42 };
  h.harness.sdk.stub("threads.queuedMessages.list", async () => [row] as never);
  h.harness.sdk.stub("threads.queuedMessages.update", async () => row as never);
  h.advance(1200000);
  await h.samplerPass(async () => h.harness.sdk.callsTo("threads.queuedMessages.update").length > 0);
  expect(h.harness.sdk.callsTo("threads.queuedMessages.update")).toEqual([[expect.objectContaining({
    threadId: "a", queuedMessageId: "q1", expectedUpdatedAt: 42,
    input: [expect.objectContaining({ text: expect.stringMatching(/^Earlier notice\n\n---\n\n[\s\S]*bb slots heartbeat/) })],
  })]]);
  expect(h.send).not.toHaveBeenCalled();
});

it.each([
  ["warn", "a", "bb slots heartbeat"],
  ["revoke", "a", "Lease revoked"],
  ["expire", "a", "Lease expired"],
  ["release", "child", "Slot released"],
  ["unleased-load", "a", "High load without a slot"],
] as const)("queues %s and holds it behind the recipient's booked retry", async (reason, threadId, title) => {
  const retry = makeQueueEntry({ threadId, state: "scheduled", sendAt: Date.now() + 180_000,
    payload: { kind: "retry", attempt: 1, reason: "provider limit", retryOfTurnRequestId: "turn_example" } });
  const cwd = await realpath(process.cwd());
  const h: Awaited<ReturnType<typeof setup>> = await setup(undefined, undefined, { watchWindowSeconds: 60 }, {
    sample: async () => {
      const startAt = h.runtime.now();
      h.advance(30_000);
      return { startAt, endAt: h.runtime.now(), valid: true, unknownCores: 0,
        perPid: [{ cwd, cores: 30 }], cwdChanged: [], stats: { psMs: 0, lsofMs: 0, lsofCalls: 0, cacheSize: 0 } };
    },
  });
  const sent = async () => h.send.mock.calls.length > 0;
  if (reason === "unleased-load") {
    h.harness.sdk.stub("threads.list", async () => [h.threads.get("a")!]);
    h.harness.sdk.stub("environments.get", async () => ({ hostId: "local", status: "ready", path: cwd }) as never);
    h.harness.sdk.stub("threads.queuedMessages.list", async () => [retry]);
    const service = h.harness.behavior.runService("watcher");
    try { await vi.waitFor(async () => expect(await sent()).toBe(true)); }
    finally { service.controller.abort(); await service.done; }
  } else {
    const lease = await h.grant();
    if (reason === "release") {
      expect(await h.invoke("transfer", { threadId: "a", toThreadId: "child", leaseId: lease.id })).toMatchObject({ ok: true });
    }
    h.send.mockClear();
    h.harness.sdk.stub("threads.queuedMessages.list", async () => [retry]);
    if (reason === "warn" || reason === "expire") {
      h.advance(reason === "warn" ? 1_200_000 : lease.expiresAt - h.runtime.now());
      await h.samplerPass(sent);
    } else if (reason === "revoke") {
      expect(await h.invoke("revoke", { leaseId: lease.id, reason: "test cleanup" })).toMatchObject({ ok: true });
    } else {
      expect(await h.invoke("release", { threadId: "a", leaseId: lease.id })).toMatchObject({ ok: true });
    }
  }

  expect(h.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    threadId, originPluginId: "slots", mode: "queue-if-active",
    input: [expect.objectContaining({ text: expect.stringContaining(title) })],
  }));
  const [[request]] = h.harness.sdk.callsTo("threads.send").slice(-1) as [[{
    input: ReturnType<typeof makeQueueEntry>["content"];
  }]];
  const notice = makeQueueEntry({ threadId, originPluginId: "slots", content: request.input });
  const hook = h.harness.registrations.hooks["message.dispatch"]!;
  const attempt = makeMessageDispatchHookContext({ thread: { id: threadId, status: "error" }, originPluginId: "slots", queuedMessages: [notice] });
  expect(await hook(attempt)).toMatchObject({ action: "wait", sendAt: retry.sendAt });
});

it("admits a held grant notice after release with its original text and no lease changes", async () => {
  const h = await setup();
  const lease = await h.grant();
  const [[request]] = h.harness.sdk.callsTo("threads.send") as [[{
    originPluginId: string; input: ReturnType<typeof makeQueueEntry>["content"];
  }]];
  const original = JSON.stringify(request.input);
  const notice = makeQueueEntry({ threadId: "a", originPluginId: request.originPluginId, content: request.input });
  const retry = makeQueueEntry({ threadId: "a", state: "scheduled", sendAt: Date.now() + 180_000,
    payload: { kind: "retry", attempt: 1, reason: "provider limit", retryOfTurnRequestId: "turn_example" } });
  const read = vi.fn(async () => [retry]);
  h.harness.sdk.stub("threads.queuedMessages.list", read);
  const hook = h.harness.registrations.hooks["message.dispatch"]!;
  const attempt = makeMessageDispatchHookContext({ thread: { id: "a", status: "error" }, originPluginId: "slots", queuedMessages: [notice] });
  const wait = await hook(attempt);
  if (wait.action !== "wait") throw new Error("expected the grant notice to wait");
  expect(wait.sendAt).toBe(retry.sendAt);

  expect(await h.invoke("release", { threadId: "a", leaseId: lease.id })).toMatchObject({ ok: true });
  expect((await h.view()).pools[0].leases).toEqual([]);
  const saved = await readFile(join(h.path, "state.json"), "utf8");
  const held = { ...notice, state: "waiting" as const, waitingOn: { kind: "plugin" as const, pluginId: "slots", reason: wait.reason } };
  read.mockResolvedValue([]);
  expect(await hook({ ...attempt, queuedMessages: [held] })).toEqual({ action: "proceed" });
  await h.harness.emitThreadEvent("message.dispatched", { entry: held });
  expect(JSON.stringify(held.content)).toBe(original);
  expect(await readFile(join(h.path, "state.json"), "utf8")).toBe(saved);
  expect(h.harness.sdk.callsTo("threads.send")).toHaveLength(1);
});

it("registers inference devices over RPC only, persists them, and leases a pinned device from the CLI", async () => {
  const h = await setup();
  expect(await h.harness.behavior.callRpc("devices", {})).toMatchObject({ ok: true, data: { devices: [] } });
  await expect(h.harness.behavior.callRpc("devices", { devices: [{ name: "bad name" }] })).rejects.toThrow();
  expect(await h.harness.behavior.callRpc("devices", { devices: [{ name: "M1" }] })).toEqual({ ok: true, data: { devices: [{ name: "M1", capacity: 1 }] } });
  await expect(h.harness.behavior.callAgentTool("slots_devices", {})).rejects.toThrow();
  const pinned = await h.harness.behavior.runCli(["request", "--pool", "local-model", "--device", "M1", "--job", "ask", "--est", "5m"], { threadId: "a" });
  expect(pinned.stdout).toContain("Granted lease-"); expect(pinned.stdout).toContain("local-model M1 #0");
  const status = await h.harness.behavior.runCli(["status"]);
  expect(status.stdout).toContain("local-model · this Mac · 0/1 slot held"); expect(status.stdout).toContain("local-model · M1 · 1/1 slot held");
  expect(await h.invoke("request", { threadId: "b", hostId: "local", pool: "local-model", job: "ask", estMs: 60000, device: "M1" })).toMatchObject({ ok: true, data: { kind: "queued" } });
  const restored = await setup(h.path);
  expect((await restored.view()).pools.find(p => p.device === "M1")).toMatchObject({ capacity: 1, leases: [{ device: "M1", holderThreadId: "a" }], queue: [{ device: "M1", threadId: "b" }] });
  expect((await restored.view()).audit.find(e => e.type === "grant")).toMatchObject({ device: "M1" });
});

it("lets threads on a configured machine lease its heavy capacity, reports leaseHosts, and spills only on acquire", async () => {
  const h = await setup();
  h.threads.set("remote-child", makeThreadResponse({ id: "remote-child", title: "Remote", environmentId: "env-r" }));
  h.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentId === "env-r" ? "host_example" : "local" }));
  const heavy = (threadId: string, extra: Record<string, unknown> = {}) => h.invoke("acquire", { threadId, pool: "heavy", job: "suite", estMs: 60000, ...extra }, true);
  expect(await heavy("remote-child")).toMatchObject({ ok: false, error: { message: expect.stringContaining("remoteHosts") } });
  expect((await h.invoke("config", { operation: "set", key: "remoteHosts", value: "host_example=x" })).ok).toBe(false);
  await h.configure({ remoteHosts: "host_example=1", heavyCapacity: 1 });
  expect((await h.view()).leaseHosts).toEqual({ local: { pools: ["heavy", "local-model", "service"], name: "Work laptop", tools: [] }, host_example: { pools: ["heavy"], name: null, tools: [] } });
  await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true); // its probe reading opens its check
  // A remote thread leases its own machine at once on a fresh reading; naming another host is refused.
  expect(await heavy("remote-child")).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "host_example" } } });
  expect(await heavy("b", { hostId: "host_example" })).toMatchObject({ ok: false, error: { message: expect.stringContaining("omit hostId") } });
  // local-model from a remote thread uses the server host, where the devices are.
  expect(await h.invoke("request", { threadId: "remote-child", pool: "local-model", job: "ask", estMs: 60000 }, true)).toMatchObject({ ok: true, data: { lease: { hostId: "local" } } }); // granted: the sampler pass read this Mac's memory
  await expect(h.harness.behavior.callRpc("request", { threadId: "a", hostId: "local", pool: "heavy", job: "x", estMs: 60000, spill: true })).rejects.toThrow();
  // capacity --host edits only that machine's entry.
  expect((await h.harness.behavior.runCli(["capacity", "--pool", "heavy", "--host", "host_example", "3"])).exitCode).toBe(0);
  expect((await h.invoke("config", { operation: "get", key: "remoteHosts" }))).toMatchObject({ ok: true, data: { value: "host_example=3" } });
  const status = await h.harness.behavior.runCli(["status"]);
  expect(status.stdout).toContain("heavy · Work laptop · 1/3 slots held"); // the fake names every host "Work laptop"
});

it("applies the native preferred host setting and its unset default", async () => {
  const h = await setup();
  h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
  await h.configure({ remoteHosts: "host_example=1", gateSamples: 1 });
  await h.harness.behavior.setSettings({ preferHost: " host_example " });
  await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
  const acquire = (threadId: string) => h.invoke("acquire", { threadId, pool: "heavy", job: "suite", estMs: 60000, place: "auto" }, true);
  expect(await acquire("a")).toMatchObject({ ok: true, data: { lease: { hostId: "host_example" } } });
  await h.invoke("release", { threadId: "a", all: true });
  await h.harness.behavior.setSettings({ preferHost: null });
  expect(await acquire("b")).toMatchObject({ ok: true, data: { lease: { hostId: "local" } } });
});

it("acquires two explicit heavy targets from one thread and reports the target on both CLI surfaces", async () => {
  const h = await setup();
  h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
  await h.configure({ remoteHosts: "host_example=2", gateSamples: 1 });
  await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
  const cli = (host: string, job: string, extra: string[] = []) => h.harness.behavior.runCli(
    ["acquire", "--direct", "--pool", "heavy", "--job", job, "--est", "10m", "--target-host", host, ...extra], { threadId: "a" },
  );
  expect((await cli("host_example", "conflict", ["--anywhere"])).exitCode).not.toBe(0);
  expect((await cli("host_unknown", "invalid")).exitCode).not.toBe(0);
  const rpc = (params: Record<string, unknown>) => h.invoke("acquire", { hostId: "local", threadId: "a", pool: "heavy", job: "rpc", estMs: 600_000, ...params });
  expect(await rpc({ targetHostId: "host_unknown" })).toMatchObject({ ok: false, error: { code: "invalid-input", message: expect.stringContaining("configured") } });
  expect(await rpc({ targetHostId: "host_example", place: "project" })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  expect(await rpc({ targetHostId: "local", pool: "service" })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  const remote = JSON.parse((await cli("host_example", "remote", ["--json", "--clock-check"])).stdout!);
  expect(remote.error).toBeUndefined();
  expect(remote).toMatchObject({ ok: true, data: { useId: expect.any(String), renewSeconds: expect.any(Number), lease: { hostId: "host_example", job: "remote", uses: [{ job: "remote" }] } } });
  expect(await rpc({ targetHostId: "local" })).toMatchObject({ ok: true, data: { kind: "queued" } });
  await h.invoke("gate", { hostId: "local", threadId: "a" });
  expect((await h.view()).pools.find(pool => pool.hostId === "local" && pool.pool === "heavy")?.leases).toHaveLength(1);
  const local = await cli("local", "local", ["--timeout", "1ms"]);
  expect(local).toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/^use (\S+) lease (\S+) renew \d+ host local$/) });
  const second = JSON.parse((await cli("host_example", "second use", ["--json"])).stdout!);
  expect(second.data.lease.id).toBe(remote.data.lease.id);
  expect(second.data.useId).not.toBe(remote.data.useId);
  expect(second.data.lease.uses).toContainEqual(expect.objectContaining({ id: second.data.useId, job: "second use" }));
  const renew = await h.invoke("heartbeatUse", { threadId: "a", useId: remote.data.useId });
  expect(renew).toMatchObject({ ok: true, data: { lease: { hostId: "host_example" } } });
  await h.invoke("done", { threadId: "a", useId: remote.data.useId });
  await h.invoke("done", { threadId: "a", useId: second.data.useId });
  expect((await h.view()).pools.flatMap(pool => pool.leases).map(lease => lease.hostId)).toEqual(["local"]);
});

it("records the failed setup step on place-end through the CLI and RPC and rejects any other combination", async () => {
  const h = await setup();
  h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
  await h.configure({ remoteHosts: "host_example=4", gateSamples: 1 });
  await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
  const use = async (job: string) => JSON.parse((await h.harness.behavior.runCli(
    ["acquire", "--direct", "--pool", "heavy", "--job", job, "--est", "1m", "--target-host", "host_example", "--json"], { threadId: "a" })).stdout!).data.useId as string;
  const done = (id: string, ...flags: string[]) => h.harness.behavior.runCli(["done", id, ...flags], { threadId: "a" });
  const ends = async () => (JSON.parse((await h.harness.behavior.runCli(["log", "--json"])).stdout!).data.events as Record<string, unknown>[]).filter(e => e.type === "place-end");
  const first = await use("one"), second = await use("two"), third = await use("three");
  const live = async () => (await h.view()).pools.flatMap(pool => pool.leases).flatMap(lease => lease.uses ?? []).map(entry => entry.id);
  // Refused before any state change: the use stays active and nothing is recorded.
  expect((await done(first, "--setup-step", "archive")).exitCode).not.toBe(0);
  expect((await done(first, "--outcome", "exit:1", "--setup-step", "archive")).exitCode).not.toBe(0);
  expect((await done(first, "--outcome", "docker-clock", "--setup-step", "archive")).exitCode).not.toBe(0);
  expect((await done(first, "--outcome", "setup-failed", "--setup-step", "/home/user/path")).exitCode).not.toBe(0);
  for (const [outcome, setupStep] of [["setup-failed", "nope"], ["exit:0", "archive"], [undefined, "archive"], ["setup-failed", ""]] as const) {
    expect(await h.invoke("done", { threadId: "a", useId: first }, false, { ...(outcome ? { outcome } : {}), setupStep })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  }
  for (const setupError of ["free text", "/home/user", "token=secret", "\u0001", "http-200", "http-4130", "http-413\n", ""]) {
    expect(await h.invoke("done", { threadId: "a", useId: first }, false, { outcome: "setup-failed", setupError })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    expect((await done(first, "--outcome", "setup-failed", "--setup-error", setupError)).exitCode).not.toBe(0);
  }
  expect(await h.invoke("done", { threadId: "a", useId: first }, false, { outcome: "exit:0", setupError: "http-413" })).toMatchObject({ ok: false });
  // The RPC itself takes only the use; a direct call cannot carry the field.
  expect(await h.invoke("done", { threadId: "a", useId: first, setupStep: "archive" })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
  expect(await live()).toEqual(expect.arrayContaining([first, second, third])); expect(await ends()).toEqual([]);
  expect((await done(first, "--outcome", "setup-failed", "--setup-step", "upload", "--setup-error", "http-413")).exitCode).toBe(0);
  expect(await h.invoke("done", { threadId: "a", useId: second }, false, { outcome: "setup-failed", setupStep: "mirror-init" })).toMatchObject({ ok: true });
  expect((await done(third, "--outcome", "setup-failed")).exitCode).toBe(0);
  const byUse = Object.fromEntries((await ends()).map(e => [e.useId as string, e]));
  expect(byUse[first]).toMatchObject({ outcome: "setup-failed", setupStep: "upload", setupError: "http-413" });
  expect(byUse[second]).toMatchObject({ outcome: "setup-failed", setupStep: "mirror-init" });
  expect(byUse[third]).toMatchObject({ outcome: "setup-failed" }); expect(byUse[third]).not.toHaveProperty("setupStep");
  // A repeat after the use finished changes nothing and writes no second record.
  expect((await done(first, "--outcome", "setup-failed")).exitCode).toBe(0);
  expect((await done(first, "--outcome", "setup-failed", "--setup-step", "archive")).exitCode).toBe(0);
  expect((await ends()).filter(e => e.useId === first)).toHaveLength(1);
  expect((await ends()).find(e => e.useId === first)).toMatchObject({ setupStep: "upload", setupError: "http-413" });
  for (const code of ["transfer-timeout", "upload-incomplete", "upload-part-missing", "upload-stale", "budget-ended", "unpack-failed", "dependency-install", "mirror-locked", "mirror-unreturned", "archive-failed", "write-failed", "git-head", "git-main", "git-shallow", "git-history", "git-status", "http-400", "http-599"]) {
    const id = await use("code");
    expect(await h.invoke("done", { threadId: "a", useId: id }, false, { outcome: "setup-failed", setupError: code })).toMatchObject({ ok: true });
    expect((await ends()).find(e => e.useId === id)).toMatchObject({ setupError: code });
  }
  // Only closed codes reach the audit.
  expect(JSON.stringify(await ends())).not.toMatch(/\/home|nope|token=secret/);
});

it("requires a reason to override heavy placement and audits refusals separately from placement", async () => {
  const h = await setup();
  await h.configure({ remoteHosts: "host_example=1", heavyCapacity: 1 });
  await h.harness.behavior.setSettings({ preferHost: "host_example" });
  await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
  const acquire = (options: Record<string, unknown> = {}) => h.invoke("acquire", {
    threadId: "a", pool: "heavy", job: "suite", estMs: 60000, ...options,
  }, true);
  const release = () => h.invoke("release", { threadId: "a", all: true });
  const cli = (extra: string[]) => h.harness.behavior.runCli(
    ["acquire", "--direct", "--pool", "heavy", "--job", "suite", "--est", "1m", ...extra], { threadId: "a" },
  );

  expect(await cli(["--place", "local", "--why", "flag"])).toMatchObject({
    exitCode: 1, stdout: expect.stringContaining("Refresh your saved slots-run wrapper"),
  });
  expect((await h.view()).pools.every(pool => pool.leases.length === 0 && pool.queue.length === 0)).toBe(true);
  for (const reason of ["", "unknown", "local-dependency"]) {
    const outcome = await acquire({ place: "local", why: "flag", localReason: reason });
    expect(outcome).toMatchObject({
      ok: true, warning: expect.stringContaining("Ignored --local"),
      data: { kind: "leased", lease: { hostId: "host_example" } },
    });
    await release();
  }
  for (const args of [["--local"], ["--local", "--local-reason", "local-dependency"]]) {
    expect(await cli(args)).toMatchObject({
      exitCode: 0, stdout: expect.stringMatching(/^use use-\d+ lease lease-\d+ renew \d+ host host_example$/),
      stderr: expect.stringContaining("Ignored --local"),
    });
    await release();
  }
  const help = await h.harness.behavior.runCli(["acquire", "--help"]);
  expect(help.stdout).toContain("canvas-replay, same-machine-timing, owner-preview");
  expect(help.stdout).not.toContain("local-dependency");

  for (const localReason of ["canvas-replay", "same-machine-timing"]) {
    expect(await acquire({ place: "local", localReason })).toMatchObject({
      ok: true, data: { kind: "queued", request: { place: "local", uses: [{ why: "flag", localReason }] } },
    });
    await release();
  }
  expect(await acquire({ place: "local", why: "outside-path", localReason: "free text" })).toMatchObject({
    ok: true, warning: expect.stringContaining("Ignored --local"),
    data: { kind: "queued", request: { place: "local", uses: [{ why: "outside-path" }] } },
  });
  const queued = (await h.view()).pools.flatMap(pool => pool.queue);
  expect(queued[0].uses?.[0]).not.toHaveProperty("localReason");
  await h.invoke("gate", { hostId: "local", threadId: "a" });
  h.advance(15_000);
  await h.invoke("gate", { hostId: "local", threadId: "a" });
  const auditJson = (await h.harness.behavior.runCli(["log", "--json"])).stdout!;
  const fallback = JSON.parse(auditJson).data.events.find((event: { placeReason?: string }) => event.placeReason === "outside-path");
  expect(fallback).toBeDefined();
  expect(fallback).not.toHaveProperty("localReason");
  await release();
  for (const raw of [{}, { place: "local" }]) {
    const outcome = await acquire(raw);
    expect(outcome).toMatchObject({
      ok: true, data: { kind: "queued", request: { place: "local", uses: [{ why: "direct" }] } },
    });
    expect(outcome).not.toHaveProperty("warning");
    await release();
  }
  const audit = await h.harness.behavior.runCli(["log", "--limit", "100"]);
  expect(audit.stdout?.match(/local-override-ignored/g)).toHaveLength(6);
  expect(audit.stdout).not.toContain("place local · flag");
});

it("accepts owner-preview through the CLI and normalizes retained placement without rewriting it", async () => {
  const h = await setup();
  const lease = await h.grant("a");
  const result = await h.harness.behavior.runCli([
    "acquire", "--wrapper-version", slotsVersion, "--pool", "heavy", "--est", "1m",
    "--job", "preview preflight", "--local", "--local-reason", "owner-preview", "--json",
  ], { threadId: "a" });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({ ok: true, data: { lease: { id: lease.id, hostId: "local" } } });
  const retained = {
    seq: 10_000, at: h.runtime.now(), type: "place" as const, pool: "heavy" as const,
    hostId: "local", threadId: "a", placement: "local" as const, placeReason: "outside-path" as const,
    localReason: "canvas-replay", avoidable: true as const, preferFree: 1,
  };
  await h.runtime.store.audit(retained);
  const auditFile = join(h.path, new Date(retained.at).toISOString().slice(0, 10) + ".jsonl");
  const before = await readFile(auditFile, "utf8");
  const run = (args: string[]) => h.harness.behavior.runCli(args);
  const audit = JSON.parse((await run(["log", "--json"])).stdout!).data.events;
  expect(audit.find((e: { seq: number }) => e.seq === retained.seq)).toMatchObject({ localReason: "canvas-replay", placeReason: "outside-path" });
  expect(audit.find((e: { seq: number }) => e.seq === retained.seq)).not.toHaveProperty("avoidable");
  expect(audit.find((e: { seq: number }) => e.seq === retained.seq)).not.toHaveProperty("preferFree");
  expect((await run(["log"])).stdout).not.toContain("local outside-path avoidable");
  const placement = JSON.parse((await run([
    "placement", "--json", "--since", new Date(retained.at - 60_000).toISOString(),
    "--until", new Date(retained.at + 1).toISOString(),
  ])).stdout!).data;
  expect(placement).toMatchObject({ avoidable: 0, localReasonByHost: { local: { "canvas-replay": 1, "owner-preview": 1 } } });
  expect(await readFile(auditFile, "utf8")).toBe(before);
});

it("distinguishes a missing local flag reason from a fallback without a flag", async () => {
  const h = await setup();
  const base = { hostId: "local", pool: "heavy", threadId: "a", job: "suite", estMs: 60_000, place: "local", why: "not-git" };
  const withoutFlag = await h.invoke("acquire", base, true, { wrapperVersion: slotsVersion, trigger: "cwd", pathClass: "temporary" });
  expect(withoutFlag).toMatchObject({ ok: true, data: { kind: "queued", request: { uses: [{ gitRootLookup: "failed" }] } } });
  const explicit = await h.invoke("acquire", { ...base, localReason: "" }, true, { wrapperVersion: slotsVersion, trigger: "cwd", pathClass: "temporary" });
  expect(explicit).toMatchObject({ ok: true, data: { kind: "queued", request: { uses: [
    { gitRootLookup: "failed" }, { gitRootLookup: "failed", localReasonStatus: "absent" },
  ] } } });
  const queue = (await h.view()).pools.flatMap(pool => pool.queue);
  expect(queue[0].uses?.[0]).not.toHaveProperty("localReasonStatus");
});

it("persists accepted placement metadata across reload and leaves unsafe CLI names out", async () => {
  const h = await setup();
  const acquire = { hostId: "local", pool: "heavy", threadId: "a", job: "suite", estMs: 60_000 };
  const request = await h.invoke("acquire", {
    ...acquire, place: "local", why: "outside-path", localReason: "canvas-replay",
  }, true, { wrapperVersion: slotsVersion, commandName: "check", trigger: "argument", pathClass: "thread-storage" });
  expect(request).toMatchObject({ ok: true, data: { kind: "queued" } });
  await expect(h.harness.behavior.callRpc("acquire", { ...acquire, commandName: "check" })).rejects.toThrow();
  const next = await setup(h.path);
  await next.invoke("gate", { hostId: "local", threadId: "a" });
  next.advance(15_000);
  await next.invoke("gate", { hostId: "local", threadId: "a" });
  const result = await next.harness.behavior.runCli([
    "acquire", "--pool", "heavy", "--est", "1m", "--job", "next", "--target-host", "local",
    "--wrapper-version", slotsVersion, "--command-name", "/private/env=secret",
    "--path-trigger", "argument", "--path-class", "home",
  ], { threadId: "a" });
  expect(result.exitCode).toBe(0);
  const stdout = (await next.harness.behavior.runCli(["log", "--json"])).stdout!;
  const places = JSON.parse(stdout).data.events.filter((event: { type: string }) => event.type === "place");
  expect(places).toHaveLength(2);
  expect(places[0]).toMatchObject({ placeReason: "outside-path", localReason: "canvas-replay", commandName: "check", trigger: "argument", pathClass: "thread-storage", localReasonStatus: "accepted" });
  expect(places[1]).not.toHaveProperty("commandName");
  expect(places[1]).not.toHaveProperty("localReason");
  expect(places[1]).not.toHaveProperty("pathClass");
  expect(stdout).not.toContain("env=secret");
});

it.each([
  ["a".repeat(64), true],
  ["a".repeat(65), false],
  [".hidden", false],
  ["-option", false],
  ["_ok-1.sh", true],
])("accepts only safe CLI placement names (%s)", async (commandName, accepted) => {
  const h = await setup();
  const outcome = await h.invoke("acquire", {
    hostId: "local", pool: "heavy", threadId: "a", job: "suite", estMs: 60_000,
  }, true, { wrapperVersion: slotsVersion, commandName });
  expect(outcome).toMatchObject({ ok: true, data: { kind: "queued" } });
  const [request] = (await h.view()).pools.flatMap(pool => pool.queue);
  if (accepted) expect(request.uses?.[0]?.commandName).toBe(commandName);
  else expect(request.uses?.[0]).not.toHaveProperty("commandName");
});

it("reads and writes one project placement field and persists queued constraints", async () => {
  const h = await setup();
  h.harness.sdk.stub("projects.list", async () => [{ id: "proj_example", name: "Example" }]);
  h.threads.set("a", makeThreadResponse({ id: "a", title: "A", environmentId: "env", projectId: "proj_example" }));
  expect(await h.harness.behavior.callRpc("config.get", { projectId: "proj_example", key: "placement" })).toEqual({ placement: "auto" });
  expect(await h.harness.behavior.callRpc("config.set", { projectId: "proj_example", key: "placement", value: "local" })).toEqual({ placement: "local" });
  await h.configure({ machineTools: "local=go" });
  const result = await h.invoke("acquire", { threadId: "a", pool: "heavy", job: "suite", estMs: 60000, place: "project", needs: ["go"] }, true);
  expect(result).toMatchObject({ ok: true, data: { kind: "queued", request: { place: "local", needs: ["go"] } } });
  const stale = await h.invoke("acquire", { hostId: "local", threadId: "a", pool: "heavy", job: "old caller", estMs: 60000, place: "local", localReason: "local-dependency" });
  expect(stale).toMatchObject({
    ok: true, warning: expect.stringContaining("Ignored --local"),
    data: { kind: "queued", request: { place: "local", uses: [{ why: "project" }, { why: "project" }] } },
  });
  const state = stateSchema.parse(JSON.parse(await readFile(join(h.path, "state.json"), "utf8")));
  expect(state.requests[0]).toMatchObject({ place: "local", needs: ["go"] });
  await h.configure({ remoteHosts: "host_example=1", machineTools: "host_example=go,docker" });
  expect((await h.view()).leaseHosts?.host_example.tools).toEqual(["go", "docker"]);
});

it("persists per-machine model settings and changes only the selected with-model capacity", async () => {
  const h = await setup();
  await h.configure({ heavyCapacity: 4, remoteHosts: "host_example=5,host_other=3", deviceHosts: "GPU=host_example", remoteHostsWithModel: "host_other=1", modelHoldMinutes: 45 });
  expect((await h.harness.behavior.runCli(["capacity", "--pool", "heavy", "--host", "host_example", "--with-model", "2"])).exitCode).toBe(0);
  expect(await h.invoke("config", { operation: "get", key: "remoteHostsWithModel" })).toMatchObject({ ok: true, data: { value: "host_other=1,host_example=2" } });
  expect(await h.view()).toMatchObject({ deviceHosts: { GPU: "host_example" }, modelHoldMinutes: 45, hostSettings: { local: { withModel: 4 }, host_example: { withModel: 2 }, host_other: { withModel: 1 } } });
  expect((await h.invoke("config", { operation: "set", key: "deviceHosts", value: "GPU=host_example,GPU=host_other" })).ok).toBe(false);
  expect((await h.harness.behavior.runCli(["capacity", "--pool", "heavy", "--with-model", "0"])).exitCode).toBe(0);
  expect((await h.view()).hostSettings.local.withModel).toBe(0);
});

it("keeps concurrent placement updates for different projects", async () => {
  const h = await setup();
  h.harness.sdk.stub("projects.list", async () => [{ id: "proj_example", name: "Example" }, { id: "proj_other", name: "Other" }]);
  await Promise.all(["proj_example", "proj_other"].map(projectId => h.harness.behavior.callRpc("config.set", { projectId, key: "placement", value: "local" })));
  for (const projectId of ["proj_example", "proj_other"]) expect(await h.harness.behavior.callRpc("config.get", { projectId, key: "placement" })).toEqual({ placement: "local" });
  expect(await h.bb.storage.kv.get("placement-v1")).toEqual({ proj_example: "local", proj_other: "local" });
});

it("probes presence on the sampler tick and grants one extra heavy slot only while away", async () => {
  const h = await setup();
  await h.configure({ heavyCapacity: 1, heavyCapacityAway: 2, gateSamples: 1 });
  const lease = await h.grant("a"); await h.request("b");
  const away = { idleSeconds: 700, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 };
  // Media playing: present, no extra.
  h.presence.mockResolvedValue({ ...away, media: ["audio"] }); h.advance(15000);
  await h.samplerPass(async () => (await h.view()).pools[0].presence?.reason === "media playing (audio)");
  expect((await h.view()).pools[0]).toMatchObject({ leases: [{ id: lease.id }], presence: { away: false, extra: 0, media: ["audio"] } });
  expect((await h.harness.behavior.runCli(["status"])).stdout).toContain("Present: media playing (audio)");
  // The probe answers after 6 s: the sample is too old for an extra at grant time.
  h.presence.mockImplementation(async () => { h.advanceMono(6000); return away; }); h.advance(15000);
  await h.samplerPass(async () => (await h.view()).pools[0].presence?.away === true);
  expect((await h.view()).pools[0].leases).toHaveLength(1);
  // A fresh away reading: the tick's pass grants b above the base value.
  h.presence.mockResolvedValue(away); h.advance(15000);
  await h.samplerPass(async () => (await h.view()).pools[0].leases.length === 2);
  expect((await h.view()).pools[0]).toMatchObject({ capacity: 1, presence: { away: true, idleMinutes: 11, extra: 1 } });
  const awayStatus = (await h.harness.behavior.runCli(["status"])).stdout;
  expect(awayStatus).toContain("2/2 slots held");
  expect(awayStatus).toContain("Away 11 min: 2 slots instead of 1");
  // Owner back: running leases continue.
  h.presence.mockResolvedValue({ ...away, idleSeconds: 5 }); h.advance(15000);
  await h.samplerPass(async () => (await h.view()).pools[0].presence?.away === false);
  expect((await h.view()).pools[0].leases).toHaveLength(2);
  const backStatus = (await h.harness.behavior.runCli(["status"])).stdout;
  expect(backStatus).toContain("2/1 slot held");
  expect(backStatus).toContain("Over the limit: the extra jobs started while you were away and will finish on their own");
});
it("judges the short cap by the cached away reading when a release frees a slot", async () => {
  const h = await setup();
  await h.configure({ heavyCapacity: 4, heavyCapacityAway: 5, gateSamples: 1 });
  const run = (threadId: string, estMs: number) => h.invoke("request", { threadId, hostId: "local", pool: "heavy", job: "tests", estMs });
  const held = async () => (await h.view()).pools[0].leases.map(lease => lease.ownerThreadId);
  const add = (id: string) => h.threads.set(id, makeThreadResponse({ id, title: `Title ${id}`, environmentId: "env" }));
  for (const id of ["c", "d", "fourth"]) add(id);
  for (const id of ["a", "b", "c"]) await run(id, 180_000);
  const long = await h.grant("d");
  h.presence.mockResolvedValue({ idleSeconds: 700, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 });
  h.advance(15000);
  await h.samplerPass(async () => (await h.view()).pools[0].presence?.away === true);
  await run("fourth", 180_000);
  expect(await held()).not.toContain("fourth");
  expect(await h.invoke("release", { threadId: "d", leaseId: long.id })).toMatchObject({ ok: true });
  expect(await held()).toContain("fourth");
});
it("renews an active holder's expired lease before an away probe's tick can free it", async () => {
  const h = await setup(); await h.configure({ heavyCapacity: 1, heavyCapacityAway: 2, gateSamples: 1 });
  const lease = await h.grant("a");
  h.harness.sdk.stub("threads.get", async () => makeThreadResponse({ id: "a", environmentId: "env", status: "active" }));
  h.presence.mockResolvedValue({ idleSeconds: 700, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 });
  h.advance(31 * 60000); // a delayed sampler: the lease is past its 30 minute expiry
  await h.samplerPass(async () => (await h.view()).pools[0].presence?.away === true);
  expect((await h.view()).pools[0].leases).toMatchObject([{ id: lease.id }]);
});
it("schedules an away machine on its own fresh probe while another machine's probe hangs", async () => {
  const h = await setup();
  await h.configure({ heavyCapacity: 1, heavyCapacityAway: 2, gateSamples: 1, remoteHosts: "host_example=2" });
  await h.grant("a"); await h.request("b");
  h.presence.mockImplementation(async hostId => hostId === "local" ? { idleSeconds: 700, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 } : new Promise<never>(() => {}));
  h.advance(15000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const service = h.harness.behavior.runService("sampler");
  try {
    // The remote probe has not timed out yet; this Mac's extra slot is already granted.
    await vi.waitFor(async () => expect((await h.view()).pools[0].leases).toHaveLength(2));
    h.advanceMono(6000); await vi.advanceTimersByTimeAsync(5001);
  } finally { service.controller.abort(); vi.useRealTimers(); await service.done; }
  expect((await h.view()).pools[0]).toMatchObject({ capacity: 1, leases: [{}, {}] });
});
describe("a remote away probe without metrics", () => {
  const away = (metrics: Partial<RawPresence> = {}): RawPresence => ({ idleSeconds: 700, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8, ...metrics });
  async function remote() {
    const h = await setup();
    for (const id of ["remote-a", "remote-b"]) h.threads.set(id, makeThreadResponse({ id, title: id, environmentId: "env-r" }));
    h.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentId === "env-r" ? "host_example" : "local" }));
    await h.configure({ remoteHosts: "host_example=1", remoteHostsAway: "host_example=3", gateSamples: 1 });
    const heavy = (threadId: string) => h.invoke("acquire", { threadId, pool: "heavy", job: "suite", estMs: 60000 }, true);
    const pass = () => h.samplerPass(async () => (await h.view()).gates.local?.latest != null && (await h.view()).pools.find(p => p.hostId === "host_example")?.presence?.away === true);
    return { h, heavy, pass, leases: async () => (await h.view()).pools.find(p => p.hostId === "host_example")!.leases.length };
  }
  const noMetrics = (h: Awaited<ReturnType<typeof setup>>) => h.presence.mockImplementation(async hostId => hostId === "local" ? away({ idleSeconds: 0 }) : away({ memFreePct: null, load1: null }));
  it("grants no extra slot with no earlier reading, and base-capacity work still places there", async () => {
    const { h, heavy, pass, leases } = await remote();
    noMetrics(h);
    expect(await heavy("remote-a")).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "host_example" } } });
    expect(await heavy("remote-b")).toMatchObject({ ok: true, data: { kind: "queued" } });
    await pass();
    expect(await leases()).toBe(1);
  });
  it("grants no extra slot on a reading older than a minute", async () => {
    const { h, heavy, pass, leases } = await remote();
    h.presence.mockImplementation(async () => away({ idleSeconds: 0 }));
    await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
    h.advance(61000);
    noMetrics(h);
    expect(await heavy("remote-a")).toMatchObject({ ok: true, data: { kind: "leased" } });
    expect(await heavy("remote-b")).toMatchObject({ ok: true, data: { kind: "queued" } });
    await pass();
    expect(await leases()).toBe(1);
  });
});
it("a failed or timed-out probe reads present and, after a minute without a reading, leaves another machine working as before", async () => {
  const h = await setup();
  h.threads.set("remote-child", makeThreadResponse({ id: "remote-child", title: "Remote", environmentId: "env-r" }));
  h.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentId === "env-r" ? "host_example" : "local" }));
  await h.configure({ remoteHosts: "host_example=2", remoteLoadMax: "host_example=4" });
  h.presence.mockImplementation(async hostId => hostId === "local" ? Promise.reject(new Error("probe failed")) : { idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 3, cores: 8 });
  await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
  expect((await h.view()).pools[0].presence).toMatchObject({ away: false, reason: "presence unknown (probe failed)" });
  expect((await h.view()).hostSettings.host_example).toMatchObject({ loadMax: 4 });
  // The remote probe hangs; the 5 s timeout reads present and adds no reading.
  h.presence.mockImplementation(async hostId => hostId === "local" ? { idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8 } : new Promise<never>(() => {}));
  h.advance(61000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const service = h.harness.behavior.runService("sampler");
  try { await vi.advanceTimersByTimeAsync(5001); await vi.advanceTimersByTimeAsync(0); }
  finally { service.controller.abort(); vi.useRealTimers(); await service.done; }
  expect((await h.view()).pools.find(p => p.hostId === "host_example")?.presence).toMatchObject({ away: false, reason: "presence unknown (probe failed)" });
  expect(await h.invoke("acquire", { threadId: "remote-child", pool: "heavy", job: "suite", estMs: 60000 }, true)).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "host_example" } } });
});
it("round-trips the away settings one field at a time", async () => {
  const h = await setup();
  expect(await h.invoke("config", { operation: "get", key: "heavyCapacityAway" })).toMatchObject({ ok: true, data: { value: 4, default: 4, set: false } });
  expect(await h.invoke("config", { operation: "set", key: "heavyCapacityAway", value: "6" })).toMatchObject({ ok: true, data: { value: 6, set: true } });
  expect(await h.invoke("config", { operation: "set", key: "loadMaxAway", value: 19 })).toMatchObject({ ok: false });
  expect(await h.invoke("config", { operation: "set", key: "awayMinutes", value: 15 })).toMatchObject({ ok: true, data: { value: 15 } });
  expect(await h.invoke("config", { operation: "set", key: "remoteLoadMax", value: "host_example=0" })).toMatchObject({ ok: false });
  await h.configure({ remoteHosts: "host_example=2", remoteHostsAway: "host_example=3", remoteLoadMax: "host_example=6", remoteLoadMaxAway: "host_example=9" });
  expect((await h.view()).hostSettings.host_example).toMatchObject({ capacities: { heavy: 2 }, heavyAway: 3, loadMax: 6, loadMaxAway: 9 });
  expect((await h.view()).hostSettings.local).toMatchObject({ heavyAway: 6 });
  expect(await h.invoke("config", { operation: "unset", key: "heavyCapacityAway" })).toMatchObject({ ok: true, data: { value: 4, set: false } });
});

describe("admin tools only for the observer", () => {
  const ADMIN = ["slots_setCapacity", "slots_grant", "slots_revoke", "slots_prioritize", "slots_observer", "slots_config"];
  const tools = async (h: Awaited<ReturnType<typeof setup>>, id: string) => (await h.harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ project: { id: "proj_example" }, thread: { id } }))).tools.map(t => t.name);
  it("gives a non-observer thread the worker tools and slots_configGet, no admin tools", async () => {
    const h = await setup();
    const names = await tools(h, "a");
    for (const name of ADMIN) expect(names).not.toContain(name);
    expect(names).not.toContain("slots_runBind");
    expect(names).toEqual(expect.arrayContaining(["slots_request", "slots_release", "slots_status", "slots_heartbeat", "slots_configGet"]));
  });
  it("gives the observer every tool once, including after a cold start", async () => {
    const h = await setup(undefined, undefined, { observerThreadId: "a" });
    const names = await tools(h, "a");
    expect(names).toEqual(expect.arrayContaining([...ADMIN, "slots_request"]));
    expect(new Set(names).size).toBe(names.length);
    expect(await tools(h, "b")).not.toContain("slots_config");
  });
  it("follows observer --self from another thread", async () => {
    const h = await setup();
    expect(await tools(h, "b")).not.toContain("slots_setCapacity");
    expect((await h.invoke("observer", { threadId: "b", self: true })).ok).toBe(true);
    expect(await tools(h, "b")).toContain("slots_setCapacity");
    expect(await tools(h, "a")).not.toContain("slots_setCapacity");
  });
  it("slots_configGet returns what config get and show return", async () => {
    const h = await setup();
    const tool = h.harness.inspection.registrations.agentTools.find(t => t.name === "slots_configGet")!;
    const run = async (params: object) => JSON.parse(String(await tool.execute(params as never, { threadId: "a" } as never)));
    expect(await run({ key: "loadMax" })).toEqual(await h.invoke("config", { operation: "get", key: "loadMax" }));
    expect(await run({})).toEqual(await h.invoke("config", { operation: "show" }));
  });
});
it("reports the last 24 h of heavy runs in status, rebuilt from disk after a restart, and any window through placement", async () => {
  const h = await setup();
  await h.grant("a");
  const day = (await h.view()).placementDay;
  expect(day).toMatchObject({ total: 1, hosts: { local: 1 }, reasons: { direct: 1 }, avoidable: 0 });
  const restored = await setup(h.path);
  restored.advance(60_000); // the restarted clock starts at 12:00 again, before the grant
  expect((await restored.view()).placementDay).toMatchObject({ total: 1, hosts: { local: 1 }, reasons: { direct: 1 } });
  const cli = await restored.harness.behavior.runCli(["status"]);
  expect(cli.stdout).toContain("heavy 24h · This Mac 1 (100%) · reasons: direct 1 · avoidable 0");
  const window = await restored.harness.behavior.runCli(["placement", "--since", "2026-11-07T11:00:00Z", "--until", "2026-11-07T11:30:00Z", "--json"]);
  expect(JSON.parse(window.stdout!)).toMatchObject({ ok: true, data: { total: 0 } });
  const all = await restored.harness.behavior.runCli(["placement", "--since", "2026-11-07T11:00:00Z"]);
  expect(all.stdout).toContain("local 1 (100%)");
  expect((await restored.harness.behavior.runCli(["placement", "--until", "tomorrow"])).exitCode).toBe(1);
});

it("limits placement to one BB project, keeps a run's project through a restart and a transfer, and reports unknown runs apart", async () => {
  const h = await setup();
  h.harness.sdk.stub("projects.list", async () => [{ id: "proj_a", name: "A" }, { id: "proj_b", name: "B" }, { id: "proj_empty", name: "Empty" }]);
  h.threads.set("a", makeThreadResponse({ id: "a", title: "A", environmentId: "env", projectId: "proj_a" }));
  h.threads.set("b", makeThreadResponse({ id: "b", title: "B", environmentId: "env", projectId: "proj_b" }));
  const lease = await h.grant("a");
  await h.grant("b");
  h.threads.set("c", makeThreadResponse({ id: "c", title: "C", environmentId: "env", parentThreadId: "a" }));
  h.threads.set("child", makeThreadResponse({ id: "child", title: "Child", environmentId: "env", parentThreadId: "a", projectId: undefined }));
  await h.grant("child"); // a thread with no project: its run is unknown
  // A retained run from before the field existed is unknown too.
  await h.runtime.store.audit({ seq: 10_000, at: h.runtime.now(), type: "place", pool: "heavy", hostId: "local", threadId: "a", placement: "local", placeReason: "direct", timed: true, leaseId: "lease-legacy" });
  expect((await h.invoke("transfer", { threadId: "a", toThreadId: "c", leaseId: lease.id })).ok).toBe(true);
  h.advance(60_000);
  const read = async (srv: Awaited<ReturnType<typeof setup>>, args: Record<string, unknown> = {}) => {
    const result = await srv.invoke("placement", { since: 0, ...args });
    if (!result.ok) throw new Error(result.error.message);
    return result.data as import("./contract.js").PlacementSummary;
  };
  const check = async (srv: Awaited<ReturnType<typeof setup>>) => {
    const whole = await read(srv), a = await read(srv, { projectId: "proj_a" }), b = await read(srv, { projectId: "proj_b" });
    expect(whole).toMatchObject({ total: 4 });
    expect(whole).not.toHaveProperty("project");
    expect(whole.time).not.toHaveProperty("unknownProject");
    expect(a).toMatchObject({ total: 1, hosts: { local: 1 }, project: { id: "proj_a", unknown: { runs: 2 } } });
    expect(b).toMatchObject({ total: 1, project: { id: "proj_b", unknown: { runs: 2 } } });
    expect(a.total + b.total + a.project!.unknown.runs).toBe(whole.total);
    expect(a.time!.slotMs + b.time!.slotMs + a.project!.unknown.slotMs).toBe(whole.time!.slotMs);
    expect(a.time!.slotMs).toBeGreaterThan(0);
    expect(a.project!.unknown.unmeasuredStarts).toBe(1);
    // A known project with no runs: zeros, with the same unknown coverage.
    expect(await read(srv, { projectId: "proj_empty" })).toMatchObject({ total: 0, hosts: {}, time: { slotMs: 0 }, project: { id: "proj_empty", unknown: { runs: 2 } } });
  };
  await check(h);
  const restored = await setup(h.path);
  restored.harness.sdk.stub("projects.list", async () => [{ id: "proj_a", name: "A" }, { id: "proj_b", name: "B" }, { id: "proj_empty", name: "Empty" }]);
  restored.advance(120_000); // the restarted clock starts at 12:00 again, before the grants
  await check(restored);
  const unknown = await h.invoke("placement", { projectId: "proj_missing" });
  expect(unknown).toMatchObject({ ok: false, error: { code: "invalid-input", message: expect.stringContaining("proj_missing") } });
  // A caller cannot bind a run to a project it chose.
  expect((await h.invoke("acquire", { threadId: "a", pool: "heavy", job: "x", estMs: 60_000, projectId: "proj_b" }, true)).ok).toBe(false);
  const queued = await h.invoke("acquire", { threadId: "b", pool: "heavy", job: "x", estMs: 60_000, place: "local" }, true);
  expect(queued).toMatchObject({ ok: true, data: { kind: "leased", lease: { uses: [{ projectId: "proj_b" }] } } });
  const stored = stateSchema.parse(JSON.parse(await readFile(join(h.path, "state.json"), "utf8")));
  expect(stored.audit.filter(e => e.type === "place").map(e => e.projectId ?? "none").sort()).toEqual(["none", "proj_a", "proj_b", "proj_b"]);
});

it("takes the project filter through the CLI, in text and JSON, and rejects unknown IDs", async () => {
  const h = await setup();
  h.harness.sdk.stub("projects.list", async () => [{ id: "proj_a", name: "A" }]);
  h.threads.set("a", makeThreadResponse({ id: "a", title: "A", environmentId: "env", projectId: "proj_a" }));
  h.threads.set("b", makeThreadResponse({ id: "b", title: "B", environmentId: "env", projectId: undefined }));
  await h.grant("a");
  await h.grant("b");
  h.advance(60_000);
  const since = "2026-11-07T11:00:00Z";
  const json = JSON.parse((await h.harness.behavior.runCli(["placement", "--project", "proj_a", "--since", since, "--json"])).stdout!);
  expect(json).toMatchObject({ ok: true, data: { total: 1, project: { id: "proj_a", unknown: { runs: 1 } }, time: { measuredIntervals: 1 } } });
  const text = (await h.harness.behavior.runCli(["placement", "--project", "proj_a", "--since", since])).stdout!;
  expect(text).toContain("heavy project proj_a ");
  expect(text).toMatch(/Unknown project, not counted above: 1 runs, \d+\.\d\d measured slot-minutes, 0 unmeasured starts/);
  expect((await h.harness.behavior.runCli(["placement", "--since", since])).stdout).not.toContain("Unknown project");
  expect(await h.harness.behavior.runCli(["placement", "--project", "proj_x", "--since", since])).toMatchObject({ exitCode: 1 });
});

it("keeps a place event through an audit write failure or a crash before the outbox is cleared, and counts it once", async () => {
  const lines = async (path: string) => (await Promise.all((await readdir(path)).filter(n => n.endsWith(".jsonl")).map(n => readFile(join(path, n), "utf8")))).join("").split("\n").filter(l => l.includes('"type":"place"'));
  const failed = await setup();
  const audit = failed.runtime.store.audit.bind(failed.runtime.store);
  vi.spyOn(failed.runtime.store, "audit").mockImplementation(async event => { if (event.type === "place") throw new Error("disk full"); return audit(event); });
  await failed.grant("a");
  expect(await lines(failed.path)).toHaveLength(0);
  const afterFailure = await setup(failed.path); afterFailure.advance(60_000);
  expect((await afterFailure.view()).placementDay).toMatchObject({ total: 1 });
  expect(await lines(failed.path)).toHaveLength(1);
  const crashed = await setup();
  const save = crashed.runtime.store.save.bind(crashed.runtime.store);
  vi.spyOn(crashed.runtime.store, "save").mockImplementation(async serialized => { if (serialized.includes('"placeOutbox":[]')) throw new Error("crash"); return save(serialized); });
  await crashed.grant("a");
  expect(await lines(crashed.path)).toHaveLength(1);
  const afterCrash = await setup(crashed.path); afterCrash.advance(60_000);
  expect((await afterCrash.view()).placementDay).toMatchObject({ total: 1 });
  expect(await lines(crashed.path)).toHaveLength(1);
});
it("reads and changes the native Docker clock resync setting, and gives each clock check a fresh token", async () => {
  const h = await setup();
  const read = async () => JSON.parse((await h.harness.behavior.runCli(["config", "get", "dockerClockResync", "--json"])).stdout ?? "");
  expect(await read()).toMatchObject({ ok: true, data: { key: "dockerClockResync", value: "on", default: "on" } });
  expect((await h.harness.behavior.runCli(["config", "set", "dockerClockResync", "off"])).exitCode).toBe(0);
  expect(await read()).toMatchObject({ ok: true, data: { value: "off", set: true } });
  expect(await h.invoke("settingsWrite", { values: { dockerClockResync: "maybe" } })).toMatchObject({ ok: false });
  expect((await h.harness.behavior.runCli(["config", "unset", "dockerClockResync"])).exitCode).toBe(0);
  expect(await read()).toMatchObject({ ok: true, data: { value: "on" } });
  const acquired = await h.invoke("acquire", { threadId: "a", hostId: "local", pool: "heavy", job: "db suite", estMs: 60000, place: "local", clockCheck: true }) as Result<{ useId: string }>;
  await h.invoke("gate", { threadId: "a", hostId: "local" }); h.advance(15000); await h.invoke("gate", { threadId: "a", hostId: "local" });
  const useId = (acquired as { ok: true; data: { useId: string } }).data.useId;
  const begun = await h.harness.behavior.runCli(["clock", "begin", "--use", useId, "--json"], { threadId: "a" });
  expect(JSON.parse(begun.stdout!)).toMatchObject({ ok: true, data: { kind: "held", token: expect.stringMatching(/^[a-z0-9]{24}$/), canStep: true } });
  const ended = await h.harness.behavior.runCli(["clock", "end", "--use", useId, "--result", "skipped", "--step-state", "none", "--before=-30000,-20001", "--detail", "resync off", "--json"], { threadId: "a" });
  expect(JSON.parse(ended.stdout!)).toEqual({ ok: true, data: null });
  const log = await h.harness.behavior.runCli(["log", "--limit", "1"]);
  expect(log.stdout).toContain("clock-resync");
  expect(log.stdout).toContain("clock skipped -30000..-20001 µs");
  expect((await h.harness.behavior.runCli(["clock", "release", "--host", "local"])).exitCode).toBe(1);
});

it("sends the placement digest for the whole time since the last one, read from disk after more than a day offline", async () => {
  const h = await setup();
  await h.configure({ observerThreadId: "b" });
  const saved = async (path: string) => JSON.parse(await readFile(join(path, "state.json"), "utf8"));
  await h.samplerPass(async () => (await saved(h.path)).lastDigestAt !== undefined); // the first pass starts the count
  await h.grant("a");
  const restarted = await setup(h.path);
  restarted.advance(3 * 86_400_000);
  await restarted.samplerPass(async () => (restarted.send.mock.calls as unknown[][]).some(call => JSON.stringify(call).includes("Heavy work, last 72 h")));
  const text = JSON.stringify((restarted.send.mock.calls as unknown[][]).find(call => JSON.stringify(call).includes("Heavy work, last 72 h")));
  expect(text).toContain("`local` 1 (100%)");
});

it("serves the service pool on this Mac only: no machine check, a port, capacity via CLI and config, and 0 drops its queue", async () => {
  const h = await setup();
  h.threads.set("remote-child", makeThreadResponse({ id: "remote-child", title: "Remote", environmentId: "env-r" }));
  h.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentId === "env-r" ? "host_example" : "local" }));
  await h.configure({ remoteHosts: "host_example=1" });
  const service = (threadId: string) => h.invoke("request", { threadId, pool: "service", job: "preview server", estMs: 3_600_000 }, true);
  expect(await service("remote-child")).toMatchObject({ ok: false, error: { message: expect.stringContaining("server on this Mac") } });
  // No gate sample was taken, yet the lease is granted at once.
  expect(await service("a")).toMatchObject({ ok: true, data: { kind: "leased", lease: { pool: "service", hostId: "local" } } });
  expect(await h.invoke("port", { threadId: "a", hostId: "local" })).toMatchObject({ ok: true, data: { port: expect.any(Number) } });
  expect((await h.harness.behavior.runCli(["capacity", "--pool", "service", "1"])).exitCode).toBe(0);
  expect(await h.invoke("config", { operation: "get", key: "serviceCapacity" })).toMatchObject({ ok: true, data: { value: 1, default: 8, max: 64, set: true } });
  expect(await h.invoke("setCapacity", { hostId: "local", pool: "service", capacity: 65 })).toMatchObject({ ok: false, error: { message: expect.stringContaining("cannot exceed 64") } });
  expect(await service("b")).toMatchObject({ ok: true, data: { kind: "queued" } });
  expect((await h.harness.behavior.runCli(["status"])).stdout).toContain("service · 1/1 slot held · 1 queued");
  h.send.mockClear();
  expect((await h.invoke("config", { operation: "set", key: "serviceCapacity", value: 0 })).ok).toBe(true);
  const pool = (await h.view()).pools.find(p => p.pool === "service")!;
  expect(pool).toMatchObject({ capacity: 0, queue: [] });
  expect(pool.leases.map(l => l.holderThreadId)).toEqual(["a"]);
  expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "b", input: [expect.objectContaining({ text: expect.stringContaining("Queued request dropped") })] }));
  expect(await service("b")).toMatchObject({ ok: false, error: { code: "capacity" } });
});

it("answers local-model readiness over RPC and CLI without touching state, and is not an agent tool", async () => {
  const h = await setup();
  const rpc = (params: unknown) => h.harness.behavior.callRpc("localModelReadiness", params);
  const ready = { ok: true, data: { state: "ready", reasonCode: null } };
  const not = (reasonCode: string) => ({ ok: true, data: { state: "not_ready", reasonCode } });
  await h.harness.behavior.callRpc("devices", { devices: [{ name: "M1" }] });
  await h.configure({ remoteHosts: "host_example=1" });
  // strict, exact input: both fields required, nothing extra, no trimming or defaults
  for (const bad of [{}, { hostId: "local" }, { device: "M1" }, { hostId: "", device: "M1" }, { hostId: "local", device: "" }, { hostId: "local", device: "M1", threadId: "a" }, { hostId: "local", device: 1 }])
    await expect(rpc(bad)).rejects.toThrow();
  const before = { state: await readFile(join(h.path, "state.json"), "utf8"), view: await h.view(), files: await readdir(h.path), notices: h.send.mock.calls.length };
  expect(await rpc({ hostId: "local", device: "M1" })).toStrictEqual(ready); // free registered device, simulated grant included
  expect(await rpc({ hostId: "local", device: "M9" })).toStrictEqual(not("unknown_device"));
  expect(await rpc({ hostId: "local", device: " M1" })).toStrictEqual(not("unknown_device"));
  expect(await rpc({ hostId: "local", device: "local" })).toStrictEqual(not("gate_closed")); // no machine reading yet
  expect(await rpc({ hostId: "host_example", device: "M1" })).toStrictEqual(not("unknown_host")); // a machine in remoteHosts does not serve this queue
  expect(await rpc({ hostId: "host_unlisted", device: "M1" })).toStrictEqual(not("unknown_host"));
  expect(await rpc({ hostId: "host_unlisted", device: "M9" })).toStrictEqual(not("unknown_host")); // host precedes device
  expect({ state: await readFile(join(h.path, "state.json"), "utf8"), view: await h.view(), files: await readdir(h.path), notices: h.send.mock.calls.length }).toEqual(before);
  // CLI: both flags required, both answers exit 0, JSON is the usual envelope
  const cli = (...args: string[]) => h.harness.behavior.runCli(["local-model-readiness", ...args]);
  const json = await cli("--host", "local", "--device", "M1", "--json");
  expect(json.exitCode).toBe(0); expect(JSON.parse(json.stdout)).toStrictEqual(ready);
  expect(await cli("--host", "local", "--device", "M1")).toMatchObject({ exitCode: 0, stdout: "ready" });
  expect(await cli("--host", "local", "--device", "M9")).toMatchObject({ exitCode: 0, stdout: "not_ready: unknown_device" });
  const missing = await cli("--host", "local").then(r => r.exitCode, () => "rejected");
  expect(missing).not.toBe(0);
  // manual mode and an agent tool that does not exist
  await h.configure({ grantMode: "manual" });
  expect(await rpc({ hostId: "local", device: "M1" })).toStrictEqual(not("manual_grant"));
  expect(await rpc({ hostId: "local", device: "M9" })).toStrictEqual(not("unknown_device")); // device precedes mode
  await expect(h.harness.behavior.callAgentTool("slots_localModelReadiness", {})).rejects.toThrow();
  const admin = await h.invoke("settingsRead", {}); expect(admin.ok).toBe(true);
});

describe("Docker health of other machines", () => {
  const probeCode = (code: string) => Object.assign(new Error("host call failed"), { code });
  const ok = (files: { used: number; limit: number } | null, containers: { id: string; slot: string | null }[] | null, codes: { files?: string; containers?: string } = {}) =>
    ({ files, filesUnknown: files ? null : codes.files ?? "command-failed", containers, containersUnknown: containers ? null : codes.containers ?? "command-failed" });
  async function dockerSetup(settings: Record<string, string> = {}) {
    const answers = new Map<string, unknown>();
    const answerFor = (hostId: string) => {
      const answer = answers.get(hostId);
      if (answer instanceof Error) throw answer;
      return answer as never;
    };
    const dockerProbe = vi.fn(async (hostId: string, _input: { profile: string; prefix: string }, _signal: AbortSignal) => answerFor(hostId));
    const h = await setup(undefined, undefined, undefined, undefined, { settings: { dockerHealthRemote: "host_a=observe:default,host_b=hold:default:ci-", dockerHealthTestPrefix: "shared-", ...settings }, runtime: { dockerProbe } });
    await h.configure({ remoteHosts: "host_a=2,host_b=2", observerThreadId: "b" });
    const hosts = async () => (await h.view()).dockerHosts!;
    const host = async (id: string) => (await hosts()).find(entry => entry.hostId === id)!;
    let elapsed = 0;
    const advance = (ms: number) => { elapsed += ms; h.advance(ms); };
    /** One cycle of the service on a fresh clock; resolves once every enabled machine has applied its answer. */
    const next = async (enabled: string[] = ["host_a", "host_b"]) => {
      advance(60_000);
      const service = h.harness.behavior.runService("docker-health");
      try { await vi.waitFor(async () => { for (const id of enabled) expect((await host(id)).checkedAt).toBe(Date.parse("2026-11-07T12:00:00Z") + elapsed); }); }
      finally { service.controller.abort(); await service.done; }
    };
    /** The next probe of `deferredHost` waits until released, then answers `answer`; every other call answers as usual. */
    const defer = (deferredHost: string, answer: unknown) => {
      let release!: () => void, started = false, settled = false;
      const gate = new Promise<void>(resolve => { release = resolve; });
      dockerProbe.mockImplementation(async (hostId: string) => {
        if (hostId !== deferredHost || started) return answerFor(hostId);
        started = true; await gate; settled = true;
        return answer as never;
      });
      return { started: () => started, settled: () => settled, release: () => { release(); } };
    };
    const logged = async () => (await h.invoke("log", { limit: 100 }) as { data: { events: { type: string; hostId?: string; reason?: string; files?: unknown; dockerHealth?: { mode: string; files?: { used: number } | null } }[] } }).data.events.filter(e => e.type === "docker-health");
    return { ...h, advance, answers, dockerProbe, hosts, host, next, defer, logged };
  }
  const clean = ok({ used: 20, limit: 100 }, []);
  const bad = ok({ used: 80, limit: 100 }, []);

  it("probes every machine on its own with its own profile and prefix, and shows each unknown part with its reason", async () => {
    const h = await dockerSetup();
    h.answers.set("host_a", probeCode("unknown_method"));
    h.answers.set("host_b", ok({ used: 20, limit: 100 }, null, { containers: "cli-missing" }));
    await h.next();
    expect(h.dockerProbe).toHaveBeenCalledTimes(2);
    expect(h.dockerProbe).toHaveBeenCalledWith("host_a", { profile: "default", prefix: "shared-" }, expect.any(AbortSignal));
    expect(h.dockerProbe).toHaveBeenCalledWith("host_b", { profile: "default", prefix: "ci-" }, expect.any(AbortSignal));
    const [local, a, b] = await h.hosts();
    expect(local).toMatchObject({ hostId: "local", remote: false, requested: "off", files: { state: "unknown", code: "disabled" }, containers: { state: "unknown", code: "disabled" } });
    expect(a).toMatchObject({ remote: true, requested: "observe", files: { state: "unknown", code: "unsupported-entry", lastAt: null }, containers: { state: "unknown", code: "unsupported-entry" } });
    expect(b).toMatchObject({ requested: "hold", files: { state: "known", value: { used: 20, limit: 100 } }, containers: { state: "unknown", code: "cli-missing" } });
    // A valid empty inventory is known even when the file table is not.
    h.answers.set("host_b", ok(null, [], { files: "command-failed" }));
    await h.next();
    expect(await h.host("host_b")).toMatchObject({ files: { state: "unknown", code: "command-failed", lastAt: expect.any(Number) }, containers: { state: "known", value: 0 } });
    const log = await h.invoke("log", { hostId: "host_b", limit: 20 }) as { ok: true; data: { events: { type: string; hostId: string; dockerHealth?: Record<string, unknown> }[] } };
    expect(log.data.events.filter(e => e.type === "docker-health").map(e => e.dockerHealth)).toEqual(expect.arrayContaining([
      expect.objectContaining({ received: true, containers: 0, filesUnknown: "command-failed" }),
      expect.objectContaining({ received: true, files: { used: 20, limit: 100 }, containers: null, containersUnknown: "cli-missing" }),
    ]));
    const unreachable = (await h.invoke("log", { hostId: "host_a", limit: 20 }) as typeof log).data.events.find(e => e.type === "docker-health");
    expect(unreachable?.dockerHealth).toMatchObject({ received: false, filesUnknown: "unsupported-entry" });
  });

  it("holds and recovers one machine while the other keeps working, and a stale reading is unknown but keeps the hold", async () => {
    const h = await dockerSetup();
    h.answers.set("host_a", clean); h.answers.set("host_b", bad);
    await h.next();
    expect((await h.host("host_b")).holding).toBe(false);
    await h.next();
    expect(await h.host("host_b")).toMatchObject({ mode: "hold", holding: true, reasons: ["file-table"] });
    expect(await h.host("host_a")).toMatchObject({ holding: false, files: { state: "known" } });
    // The notice names the held machine only.
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "b", input: [expect.objectContaining({ text: expect.stringContaining("`host_b`") })] })));
    expect(JSON.stringify(h.send.mock.calls)).not.toContain("hold on `host_a`");
    // An unknown reading resets the series and does not release the hold.
    h.answers.set("host_b", probeCode("transport_error"));
    await h.next();
    expect(await h.host("host_b")).toMatchObject({ holding: true, files: { state: "unknown", code: "unreachable" } });
    h.answers.set("host_b", clean);
    await h.next();
    expect((await h.host("host_b")).holding).toBe(true);
    await h.next();
    expect(await h.host("host_b")).toMatchObject({ holding: false, files: { state: "known", value: { used: 20, limit: 100 } } });
    // No cycle for over two intervals: the last reading is no longer fresh.
    h.advance(121_000);
    expect(await h.host("host_b")).toMatchObject({ files: { state: "unknown", code: "expired" }, containers: { state: "unknown", code: "expired" } });
  });

  it("keeps a hold when the observer is lost, and observes only while there is none before a hold", async () => {
    const h = await dockerSetup();
    h.threads.delete("b");
    h.answers.set("host_a", clean); h.answers.set("host_b", bad);
    await h.next(); await h.next();
    expect(await h.host("host_b")).toMatchObject({ requested: "hold", mode: "observe", holding: false, reasons: ["file-table"], note: expect.stringContaining("reachable observer") });
    const first = (await h.invoke("log", { hostId: "host_b", limit: 5 }) as { data: { events: { reason?: string }[] } }).data.events.find(e => e.reason);
    expect(first?.reason).toContain("observer");
    h.threads.set("b", makeThreadResponse({ id: "b", title: "Title b", environmentId: "env" }));
    await h.next(); await h.next();
    expect(await h.host("host_b")).toMatchObject({ mode: "hold", holding: true });
    h.threads.delete("b");
    await h.next();
    expect(await h.host("host_b")).toMatchObject({ mode: "hold", holding: true });
  });

  it("keeps a previously effective hold mode when the observer is lost before any hold reason is active", async () => {
    const h = await dockerSetup({ dockerHealthRemote: "host_a=hold:default,host_b=hold:default" });
    h.answers.set("host_a", clean); h.answers.set("host_b", clean);
    await h.next();
    expect(await h.host("host_b")).toMatchObject({ mode: "hold", holding: false });
    h.threads.delete("b");
    h.answers.set("host_b", bad);
    await h.next(); await h.next();
    // host_b held while the observer was reachable, so it stays a hold; no hold reason had been active yet.
    expect(await h.host("host_b")).toMatchObject({ requested: "hold", mode: "hold", holding: true });
    // A host that never had an effective hold stays in observe until the observer is back.
    h.harness.behavior.setSettings({ dockerHealthRemote: "host_a=hold:default,host_b=hold:default,host_c=hold:default" });
    await h.configure({ remoteHosts: "host_a=2,host_b=2,host_c=2" });
    h.answers.set("host_c", bad);
    await h.next(["host_c"]); await h.next(["host_c"]);
    expect(await h.host("host_c")).toMatchObject({ requested: "hold", mode: "observe", holding: false, reasons: ["file-table"] });
    h.harness.behavior.setSettings({ dockerHealthRemote: "host_a=hold:default,host_b=off:default,host_c=hold:default" });
    await h.next(["host_c"]);
    expect(await h.host("host_b")).toMatchObject({ requested: "off", mode: "off", holding: false });
  });

  /** Starts a cycle, waits until host_b's probe is in flight and returns it with a way to finish the cycle. */
  async function inFlight(h: Awaited<ReturnType<typeof dockerSetup>>, deferral: ReturnType<Awaited<ReturnType<typeof dockerSetup>>["defer"]>) {
    h.advance(60_000);
    const service = h.harness.behavior.runService("docker-health");
    await vi.waitFor(() => expect(deferral.started()).toBe(true));
    return { finish: async () => {
      deferral.release();
      await vi.waitFor(() => expect(deferral.settled()).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 50));
      service.controller.abort(); await service.done;
    } };
  }

  it("drops host_b's late answer when host_b leaves remoteHosts: nothing is applied or logged, and the next cycle clears it", async () => {
    const h = await dockerSetup();
    h.answers.set("host_a", clean); h.answers.set("host_b", bad);
    await h.next(); await h.next();
    expect(await h.host("host_b")).toMatchObject({ holding: true });
    const before = (await h.logged()).filter(e => e.hostId === "host_b").length;
    const deferral = h.defer("host_b", clean);
    const cycle = await inFlight(h, deferral);
    await h.configure({ remoteHosts: "host_a=2" });
    await cycle.finish();
    const after = (await h.logged()).filter(e => e.hostId === "host_b");
    expect(after).toHaveLength(before);
    expect(after.some(e => e.dockerHealth?.files?.used === 20)).toBe(false);
    expect((await h.hosts()).map(entry => entry.hostId)).toEqual(["local", "host_a"]);
    expect((await h.view()).dockerHealth?.host_b).toBeUndefined();
    // The next cycle clears the removed machine's state with one audit event, and still nothing from the late answer.
    h.advance(60_000);
    const sweep = h.harness.behavior.runService("docker-health");
    try { await vi.waitFor(async () => expect(await h.logged()).toContainEqual(expect.objectContaining({ hostId: "host_b", dockerHealth: { mode: "off" }, reason: "Machine removed from remoteHosts" }))); } finally { sweep.controller.abort(); await sweep.done; }
    expect((await h.logged()).filter(e => e.hostId === "host_b").some(e => e.dockerHealth?.files?.used === 20)).toBe(false);
  });

  it("drops host_b's late answer when its dockerHealthRemote entry changes: it is neither applied nor logged, and the new entry is probed next", async () => {
    const h = await dockerSetup();
    h.answers.set("host_a", clean); h.answers.set("host_b", bad);
    await h.next(); await h.next();
    const checked = (await h.host("host_b")).checkedAt;
    const before = (await h.logged()).filter(e => e.hostId === "host_b").length;
    const deferral = h.defer("host_b", clean);
    const cycle = await inFlight(h, deferral);
    h.harness.behavior.setSettings({ dockerHealthRemote: "host_a=observe:default,host_b=hold:alt:ci-" });
    await cycle.finish();
    expect(await h.host("host_b")).toMatchObject({ checkedAt: checked, holding: true });
    const after = (await h.logged()).filter(e => e.hostId === "host_b");
    expect(after).toHaveLength(before);
    expect(after.some(e => e.dockerHealth?.files?.used === 20)).toBe(false);
    h.dockerProbe.mockClear();
    h.answers.set("host_b", bad);
    await h.next();
    expect(h.dockerProbe).toHaveBeenCalledWith("host_b", { profile: "alt", prefix: "ci-" }, expect.any(AbortSignal));
  });

  it("clears a machine's Docker state when it loses its setting, and shows a machine without an entry as off and unknown", async () => {
    const h = await dockerSetup();
    h.answers.set("host_a", bad); h.answers.set("host_b", bad);
    await h.next(); await h.next();
    h.harness.behavior.setSettings({ dockerHealthRemote: "host_a=observe:default" });
    h.advance(60_000);
    const service = h.harness.behavior.runService("docker-health");
    try { await vi.waitFor(async () => expect(await h.logged()).toContainEqual(expect.objectContaining({ hostId: "host_b", dockerHealth: { mode: "off" }, reason: "Docker health setting removed" }))); } finally { service.controller.abort(); await service.done; }
    expect(await h.host("host_b")).toMatchObject({ requested: "off", mode: "off", holding: false, files: { state: "unknown", code: "disabled" } });
    expect((await h.view()).dockerHealth?.host_b).toBeUndefined();
    // Losing every entry clears host_a through the same transition.
    h.harness.behavior.setSettings({ dockerHealthRemote: "" });
    h.advance(60_000);
    const again = h.harness.behavior.runService("docker-health");
    try { await vi.waitFor(async () => expect((await h.view()).dockerHealth?.host_a).toBeUndefined()); } finally { again.controller.abort(); await again.done; }
    expect(await h.logged()).toContainEqual(expect.objectContaining({ hostId: "host_a", dockerHealth: { mode: "off" }, reason: "Docker health setting removed" }));
  });

  it("tells an SDK host-call timeout from a transport failure, an old entry and an invalid answer", async () => {
    const h = await dockerSetup({ dockerHealthRemote: "host_a=observe:default" });
    const cases: [unknown, string][] = [
      [RpcCallError.from({ code: "timeout", message: "Host plugin call failed", status: 408 }), "timeout"],
      [RpcCallError.from({ message: "Host plugin call timed out after 5000ms" }), "timeout"],
      [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), "timeout"],
      [RpcCallError.from({ code: "transport_error", message: "Host is not connected" }), "unreachable"],
      [RpcCallError.from({ code: "unknown_method", message: "Unknown method dockerHealth" }), "unsupported-entry"],
      [RpcCallError.from({ code: "invalid_output", message: "Output does not match" }), "invalid-sample"],
    ];
    for (const [rejection, code] of cases) {
      h.answers.set("host_a", rejection);
      await h.next(["host_a"]);
      expect(await h.host("host_a")).toMatchObject({ files: { state: "unknown", code }, containers: { state: "unknown", code } });
    }
  });

  it("reads an empty prefix as an unknown inventory and keeps an existing stale-container hold", async () => {
    const h = await dockerSetup({ dockerHealthRemote: "host_a=hold:default" });
    const stale = ok({ used: 20, limit: 100 }, [{ id: "a".repeat(64), slot: "lease-gone" }]);
    h.answers.set("host_a", stale);
    await h.next(["host_a"]); await h.next(["host_a"]);
    expect(await h.host("host_a")).toMatchObject({ holding: true, reasons: ["stale-container"], containers: { state: "known", value: 1 } });
    h.harness.behavior.setSettings({ dockerHealthTestPrefix: "" });
    h.answers.set("host_a", ok({ used: 20, limit: 100 }, null, { containers: "disabled" }));
    await h.next(["host_a"]); await h.next(["host_a"]); await h.next(["host_a"]);
    expect(h.dockerProbe).toHaveBeenLastCalledWith("host_a", { profile: "default", prefix: "" }, expect.any(AbortSignal));
    expect(await h.host("host_a")).toMatchObject({ holding: true, reasons: ["stale-container"], files: { state: "known" }, containers: { state: "unknown", code: "disabled" } });
  });

  it("applies the same rule on this Mac: an empty prefix is an unknown inventory that does not clear a hold", async () => {
    const dockerSample = vi.fn(async () => ({ files: { used: 20, limit: 100 }, containers: [{ id: "a".repeat(64), slot: "lease-gone" }] as { id: string; slot: string | null }[] | null, unknown: undefined as { containers?: "disabled" } | undefined }));
    const h = await setup(undefined, undefined, undefined, undefined, { settings: { dockerHealthMode: "hold" }, runtime: { dockerSample } });
    await h.configure({ observerThreadId: "b" });
    const cycle = async () => { h.advance(60_000); const service = h.harness.behavior.runService("docker-health"); try { await vi.waitFor(() => expect(dockerSample).toHaveBeenCalledTimes(cycles)); await new Promise(resolve => setTimeout(resolve, 50)); } finally { service.controller.abort(); await service.done; } };
    let cycles = 1;
    await cycle(); cycles = 2; await cycle();
    expect((await h.view()).dockerHosts![0]).toMatchObject({ hostId: "local", holding: true, reasons: ["stale-container"] });
    dockerSample.mockImplementation(async () => ({ files: { used: 20, limit: 100 }, containers: null, unknown: { containers: "disabled" } }));
    for (cycles = 3; cycles <= 5; cycles++) await cycle();
    expect((await h.view()).dockerHosts![0]).toMatchObject({ holding: true, reasons: ["stale-container"], containers: { state: "unknown", code: "disabled" } });
  });

  it("routes an active Docker incident to the current project manager and drains to an eligible observer", async () => {
    const dockerSample = vi.fn(async () => ({ files: { used: 80, limit: 100 }, containers: [] }));
    const h = await setup(undefined, undefined, undefined, undefined, { settings: { dockerHealthMode: "hold", dockerHealthManagers: "proj_example=a" }, runtime: { dockerSample, dockerDesktopDescriptors: async () => null } });
    for (const id of ["a", "b", "child"]) h.threads.set(id, makeThreadResponse({ id, title: id, projectId: "proj_example", environmentId: "env" }));
    let manager = "a";
    h.harness.sdk.stub("plugins.callRpc", async () => ({ status: "assigned", tracker: { id: "tracker_example", name: "Example", url: "/example" }, manager: { threadId: manager } }));
    await h.configure({ observerProjectId: "proj_example" });
    const lease = await h.grant("child"); h.send.mockClear();
    let cycles = 0;
    const cycle = async () => { h.advance(60_000); cycles++; const service = h.harness.behavior.runService("docker-health"); try { await vi.waitFor(() => expect(dockerSample).toHaveBeenCalledTimes(cycles)); await new Promise(resolve => setTimeout(resolve, 50)); } finally { service.controller.abort(); await service.done; } };
    await cycle(); await cycle();
    expect((await h.view()).dockerHosts![0]).toMatchObject({ mode: "hold", holding: true });
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a" }));
    manager = "b"; h.send.mockClear(); await cycle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "b" }));
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: "a" }));
    await h.invoke("release", { threadId: "child", leaseId: lease.id }); h.send.mockClear(); await cycle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "b" }));
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: "a" }));
    h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("not installed"); });
    h.send.mockClear(); await cycle();
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a" }));
    expect(h.send).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: "b" }));
  });

  it("reports a probe that does not answer within 5 seconds as a timeout and sends one request per machine per cycle", async () => {
    const h = await dockerSetup({ dockerHealthRemote: "host_a=observe:default" });
    h.dockerProbe.mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      h.advance(60_000);
      const service = h.harness.behavior.runService("docker-health");
      await vi.waitFor(() => expect(h.dockerProbe).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(5001);
      vi.useRealTimers();
      await vi.waitFor(async () => expect((await h.host("host_a")).files).toMatchObject({ state: "unknown", code: "timeout" }));
      service.controller.abort(); await service.done;
    } finally { vi.useRealTimers(); }
    expect(h.dockerProbe).toHaveBeenCalledTimes(1);
  });
});

describe("carried input copies", () => {
  type Cleanup = (hostId: string, input: { useId: string }) => Promise<{ result: import("./contract.js").InputCleanupResult }>;
  async function inputSetup(cleanup: Cleanup, transport = "on", dir?: string) {
    const inputCleanup = vi.fn(cleanup);
    const h = await setup(dir, undefined, undefined, undefined, { runtime: { inputCleanup }, dataDir: "/srv/bb-data" });
    h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
    await h.configure({ remoteHosts: "host_example=3", gateSamples: 1, inputTransport: transport });
    await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
    const use = async (host = "host_example", job = "suite") => {
      const result = await h.invoke("acquire", { hostId: "local", threadId: "a", pool: "heavy", job, estMs: 60000, targetHostId: host });
      if (!result.ok) throw new Error(result.error.message);
      return (result.data as { useId: string }).useId;
    };
    const report = (useId: string, extra: Record<string, unknown>) => h.invoke("input", { threadId: "a", useId, ...extra } as never);
    const stage = (useId: string) => report(useId, { event: "staged", files: 3, bytes: 120, classes: ["thread-storage"] });
    const events = async () => {
      const result = await h.invoke("log", { limit: 1000 });
      return result.ok ? (result.data as { events: { type: string; outcome?: string; reason?: string; useId?: string; files?: number }[] }).events.filter(e => e.type === "input") : [];
    };
    return { h, inputCleanup, use, stage, report, events };
  }
  it("names where BB keeps the caller's thread storage, only for a thread on this host", async () => {
    const t = await inputSetup(async () => ({ result: "removed" }));
    const shown = async (caller?: string) => ((await t.h.invoke("config", { operation: "show", ...(caller ? { callerThreadId: caller } : {}) } as never)) as { data: { threadStorage?: string } }).data.threadStorage;
    expect(await shown("a")).toBe("/srv/bb-data/thread-storage/a");
    expect(await shown()).toBeUndefined();
    expect(await shown("nobody")).toBeUndefined();
    expect(await shown("far")).toBeUndefined();
    expect(((await t.h.invoke("config", { operation: "show", key: "loadMax", callerThreadId: "a" } as never)) as { data: object }).data).not.toHaveProperty("threadStorage");
    const cli = await t.h.harness.behavior.runCli(["config", "show", "--json"], { threadId: "a" });
    expect(JSON.parse(cli.stdout!)).toMatchObject({ ok: true, data: { threadStorage: "/srv/bb-data/thread-storage/a" } });
  });
  /** Any state change starts the cleanups that are due; a heartbeat is the smallest one. */
  const tick = (h: Awaited<ReturnType<typeof setup>>) => h.invoke("heartbeat", { threadId: "a" });

  it("records the copy before answering and refuses it when transport is off, on this Mac, or for another report kind", async () => {
    const t = await inputSetup(async () => ({ result: "removed" }), "off");
    const id = await t.use();
    expect(await t.stage(id)).toMatchObject({ ok: false, error: { message: expect.stringContaining("off") } });
    await t.h.configure({ inputTransport: "on" });
    expect(await t.report(id, { event: "check-unknown" })).toMatchObject({ ok: false, error: { message: expect.stringContaining("staged input") } });
    expect(await t.report(id, { event: "refused" })).toMatchObject({ ok: false });
    expect(await t.report(id, { event: "staged", files: 1, bytes: 1, reason: "limit" })).toMatchObject({ ok: false });
    expect(await t.stage("use-999")).toMatchObject({ ok: false, error: { message: expect.stringContaining("not found") } });
    const local = await t.use("local", "local run");
    await t.h.invoke("gate", { hostId: "local", threadId: "a" });
    expect(await t.stage(local)).toMatchObject({ ok: false, error: { message: expect.stringContaining("another machine") } });
    expect(await t.stage(id)).toMatchObject({ ok: true });
    expect(JSON.stringify(await t.events())).not.toMatch(/\/|argv|path/);
    expect(await t.events()).toContainEqual(expect.objectContaining({ outcome: "staged", useId: id, files: 3, reason: "thread-storage" }));
    expect((await t.h.view()).inputStaging).toBeUndefined();
  });

  it("removes the copy once its use is done, and records one cleaned event", async () => {
    const t = await inputSetup(async () => ({ result: "removed" }));
    const id = await t.use(); await t.stage(id);
    expect(t.inputCleanup).not.toHaveBeenCalled();
    await t.h.invoke("done", { threadId: "a", useId: id });
    await vi.waitFor(() => expect(t.inputCleanup).toHaveBeenCalledWith("host_example", { useId: id }, expect.anything()));
    await vi.waitFor(async () => expect((await t.events()).map(e => e.outcome)).toEqual(["staged", "cleaned"]));
    expect((await t.h.view()).inputStaging).toBeUndefined();
  });

  it("keeps cleaning after the operator turns transport off, and when the lease is released instead of done", async () => {
    const t = await inputSetup(async () => ({ result: "absent" }));
    const id = await t.use(); await t.stage(id);
    await t.h.configure({ inputTransport: "off" });
    await t.h.invoke("release", { threadId: "a", all: true });
    await vi.waitFor(async () => expect((await t.events()).map(e => e.outcome)).toEqual(["staged", "cleaned"]));
  });

  it("retries after 1, 5 and 15 minutes, then stays pending in status and the report until the next remote run on that machine", async () => {
    let answer: "locked" | "unreachable" | "removed" = "locked";
    const t = await inputSetup(async () => { if (answer === "unreachable") throw Object.assign(new Error("offline"), { code: "host_unreachable" }); return { result: answer }; });
    const id = await t.use(); await t.stage(id);
    await t.h.invoke("done", { threadId: "a", useId: id });
    const calls = () => t.inputCleanup.mock.calls.length;
    await vi.waitFor(() => expect(calls()).toBe(1));
    const attempts = (n: number) => vi.waitFor(async () => expect((await t.h.view()).inputStaging?.[0]).toMatchObject({ useId: id, attempts: n }));
    await attempts(1);
    expect((await t.h.view()).inputStaging).toEqual([expect.objectContaining({ status: "cleanup", code: "locked" })]);
    await tick(t.h); expect(calls()).toBe(1);
    for (const [step, ms] of [60_000, 300_000, 900_000].entries()) {
      const k = step + 2;
      if (k === 4) answer = "unreachable";
      t.h.advance(ms - 1000); await tick(t.h); expect(calls()).toBe(k - 1);
      t.h.advance(1000); await tick(t.h); expect(calls()).toBe(k);
      await attempts(k);
    }
    await vi.waitFor(async () => expect((await t.h.view()).inputStaging).toEqual([expect.objectContaining({ status: "pending", attempts: 4, code: "unreachable" })]));
    expect((await t.events()).map(e => e.outcome)).toEqual(["staged", "cleanup-retry", "cleanup-retry", "cleanup-retry", "cleanup-pending"]);
    const view = await t.h.invoke("status", {}); expect(JSON.stringify(view)).toContain("pending");
    const report = (await t.h.invoke("placement", {})) as { data: { inputTransport: { cleanupPending: number; cleanupRetries: number; remaining: Record<string, { confirmed: number; unknown: number }> } } };
    expect(report.data.inputTransport).toMatchObject({ cleanupPending: 1, cleanupRetries: 3, remaining: { host_example: { confirmed: 0, unknown: 1 } } });
    t.h.advance(3_600_000); await tick(t.h); expect(calls()).toBe(4); // nothing retries a spent record by itself
    answer = "removed";
    await t.h.samplerPass(async () => (await t.h.view()).gates.host_example?.latest?.at === t.h.runtime.now()); // a fresh reading, or the run would only queue
    await t.use("host_example", "next run"); // a run granted on that machine reconciles its spent records first
    await vi.waitFor(async () => expect((await t.h.view()).inputStaging).toBeUndefined());
    expect((await t.events()).at(-1)).toMatchObject({ outcome: "cleaned" });
  });

  it("does not touch a live use or a neighbour, and a record survives a restart until the machine confirms", async () => {
    const t = await inputSetup(async () => ({ result: "locked" }));
    const first = await t.use(), second = await t.use("host_example", "neighbour");
    await t.stage(first); await t.stage(second);
    await t.h.invoke("done", { threadId: "a", useId: first });
    await vi.waitFor(async () => expect((await t.h.view()).inputStaging?.[0]).toMatchObject({ useId: first, attempts: 1 }));
    expect(t.inputCleanup).toHaveBeenCalledTimes(1);
    expect(t.inputCleanup).toHaveBeenCalledWith("host_example", { useId: first }, expect.anything());
    const dir = t.h.path;
    await t.h.harness.lifecycle.dispose();
    const next = await inputSetup(async () => ({ result: "removed" }), "on", dir);
    expect((await next.h.view()).inputStaging).toEqual([expect.objectContaining({ useId: first, status: "cleanup", attempts: 1 })]);
    next.h.advance(61_000); await tick(next.h);
    await vi.waitFor(() => expect(next.inputCleanup).toHaveBeenCalledWith("host_example", { useId: first }, expect.anything()));
    expect(next.inputCleanup).not.toHaveBeenCalledWith("host_example", { useId: second }, expect.anything());
  });

  it("cleans a copy whose use ended while Slots was down, on the next start", async () => {
    const t = await inputSetup(async () => ({ result: "removed" }));
    const id = await t.use(); await t.stage(id);
    const dir = t.h.path;
    await t.h.harness.lifecycle.dispose();
    const inputCleanup = vi.fn(async () => ({ result: "removed" as const }));
    const gone = await setup(dir, undefined, undefined, undefined, { runtime: { inputCleanup } });
    gone.threads.delete("a");
    await gone.view(); // the start finds the thread gone and drops its use
    await vi.waitFor(() => expect(inputCleanup).toHaveBeenCalledWith("host_example", { useId: id }, expect.anything()));
  });

  it("accepts an empty declared folder: a staged copy of no files is recorded and cleaned like any other", async () => {
    const t = await inputSetup(async () => ({ result: "removed" }));
    const id = await t.use();
    expect(await t.report(id, { event: "staged", files: 0, bytes: 0, classes: ["approved-root"] })).toMatchObject({ ok: true });
    await t.h.invoke("done", { threadId: "a", useId: id });
    await vi.waitFor(async () => expect((await t.events()).map(e => e.outcome)).toEqual(["staged", "cleaned"]));
  });

  it("reads saved records strictly: an unreadable, foreign-shaped or repeated record is dropped and never handed to the cleaner", async () => {
    const first = await inputSetup(async () => ({ result: "removed" }));
    const dir = first.h.path; await first.h.harness.lifecycle.dispose();
    const good = { useId: "use-7", leaseId: "lease-1", hostId: "host_example", threadId: "a", files: 1, bytes: 1, at: 1000, status: "cleanup", attempts: 0, nextAt: 0 };
    await writeFile(join(dir, "input-staging.json"), JSON.stringify([
      { ...good, useId: "use-1;touch x" }, { ...good, useId: "use-8", extra: true }, { ...good, useId: "use-9", hostId: 5 }, { ...good, useId: "use-10", status: "gone" },
      { ...good, useId: "use-11", files: -1 }, "text", null, good, { ...good, files: 2 },
    ]));
    const t = await inputSetup(async () => ({ result: "removed" }), "on", dir);
    await tick(t.h);
    await vi.waitFor(() => expect(t.inputCleanup).toHaveBeenCalledTimes(1));
    expect(t.inputCleanup).toHaveBeenCalledWith("host_example", { useId: "use-7" }, expect.anything());
    expect(JSON.stringify((await t.h.view()).inputStaging ?? [])).not.toContain("touch");
  });

  it("retries spent records fairly: five that stay locked cannot starve the sixth", async () => {
    const first = await inputSetup(async () => ({ result: "removed" }));
    const dir = first.h.path; await first.h.harness.lifecycle.dispose();
    const spent = (n: number) => ({ useId: `use-${100 + n}`, leaseId: "lease-1", hostId: "host_example", threadId: "a", files: 1, bytes: 1, at: 1000 + n, status: "pending", attempts: 4, code: "locked" });
    await writeFile(join(dir, "input-staging.json"), JSON.stringify([1, 2, 3, 4, 5, 6].map(spent)));
    const t = await inputSetup(async (_host, { useId }) => ({ result: useId === "use-106" ? "removed" : "locked" }), "on", dir);
    const reconcile = async () => {
      await t.h.samplerPass(async () => (await t.h.view()).gates.host_example?.latest?.at === t.h.runtime.now());
      await t.use("host_example", "next run");
    };
    t.h.advance(1000);
    await reconcile();
    await vi.waitFor(() => expect(t.inputCleanup).toHaveBeenCalledTimes(5));
    expect(t.inputCleanup).not.toHaveBeenCalledWith("host_example", { useId: "use-106" }, expect.anything());
    await vi.waitFor(async () => expect((await t.h.view()).inputStaging?.filter(r => r.attempts === 5)).toHaveLength(5));
    t.h.advance(1000);
    await reconcile();
    await vi.waitFor(() => expect(t.inputCleanup).toHaveBeenCalledWith("host_example", { useId: "use-106" }, expect.anything()));
    await vi.waitFor(async () => expect((await t.h.view()).inputStaging?.map(r => r.useId)).not.toContain("use-106"));
  });

  it("reports through the CLI, keeps the tool surface closed, and validates the operator settings", async () => {
    const t = await inputSetup(async () => ({ result: "removed" }));
    const id = await t.use();
    const cli = await t.h.harness.behavior.runCli(["input", "--use", id, "--event", "staged", "--files", "3", "--bytes", "120", "--class", "thread-storage", "--json"], { threadId: "a" });
    expect(cli.exitCode).toBe(0);
    const bad = await t.h.harness.behavior.runCli(["input", "--use", id, "--event", "refused", "--reason", "everything", "--json"], { threadId: "a" });
    expect(bad.exitCode).not.toBe(0);
    await expect(t.h.harness.behavior.callAgentTool("slots_input", { useId: id, event: "staged" })).rejects.toThrow();
    for (const [key, value, ok] of [["inputTransport", "maybe", false], ["inputTransport", "on", true], ["inputRoots", "relative/dir", false], ["inputRoots", "/srv/a/../b", false], ["inputRoots", "/", false], ["inputRoots", "/srv/slots-inputs,/data/in", true], ["inputRoots", process.env.HOME ?? "/Users/x", false], ["inputRoots", "/tmp", false], ["inputRoots", "/srv/.hidden/in", false], ["inputRoots", "/srv/slots-inputs,/opt", false]] as const)
      expect((await t.h.invoke("config", { operation: "set", key, value })).ok, `${key}=${value}`).toBe(ok);
    const refused = await t.h.invoke("config", { operation: "set", key: "inputRoots", value: "/srv/stage-ab,/tmp" });
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused)).toContain("Folder 2 is not a dedicated staging folder");
    expect(JSON.stringify(refused)).not.toContain("stage-ab");
    expect(await t.h.invoke("config", { operation: "get", key: "inputTransport" })).toMatchObject({ ok: true, data: { value: "on", default: "off" } });
  });
});

describe("orphan sweep", () => {
  it("rejects an explicit empty lease on the CLI", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view();
    const result = await h.harness.behavior.runCli(["window-check", "--host", "local", "--lease", ""], { threadId: "a" });
    expect(result.exitCode).not.toBe(0);
  });
  it("honors cancellation from agent and RPC contexts", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view();
    const controller = new AbortController(); controller.abort();
    const agent = JSON.parse(await h.harness.behavior.callAgentTool("slots_windowCheck", { hostId: "local" }, { threadId: "a", signal: controller.signal }) as string);
    const rpc = await h.harness.behavior.callRpc("windowCheck", { hostId: "local" }, { signal: controller.signal });
    expect((rpc as any).data.clean).toBe(false);
    expect(agent.data.clean).toBe(false);
  });
  it("requires an explicit host for window checks on every entry point", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: vi.fn(async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] })) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view();
    await expect(h.harness.behavior.callAgentTool("slots_windowCheck", {}, { threadId: "a" })).rejects.toThrow(/hostId/);
    await expect(h.harness.behavior.callAgentTool("slots_windowCheck", { hostId: "" }, { threadId: "a" })).rejects.toThrow(/hostId|small/i);
    await expect(h.harness.behavior.callAgentTool("slots_windowCheck", { hostId: "local", threadId: "a" }, { threadId: "a" })).rejects.toThrow();
    await expect(h.harness.behavior.callRpc("windowCheck", {})).rejects.toThrow();
    expect(await h.invoke("windowCheck", {}, true)).toMatchObject({ ok: false });
    expect(await h.invoke("windowCheck", { hostId: "" }, true)).toMatchObject({ ok: false });
    const cli = await h.harness.behavior.runCli(["window-check"], { threadId: "a" }); expect(cli.exitCode).not.toBe(0);
    expect(host.snapshot).not.toHaveBeenCalled();
    const result = JSON.parse(await h.harness.behavior.callAgentTool("slots_windowCheck", { hostId: "local" }, { threadId: "a" }) as string);
    expect(result).toMatchObject({ ok: true, data: { clean: true, hostId: "local" } });
  });
  it("refuses when a validated lease ends while waiting for the probe lock", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const lock = new ProbeLock();
    const host = { snapshot: async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanProbeLock: lock, orphanSleep: async () => {} } });
    const lease = await h.grant(); const unlock = lock.tryAcquire("local")!;
    try {
      const check = h.invoke("windowCheck", { hostId: "local", leaseId: lease.id }, false, undefined, undefined, "a");
      await h.invoke("heartbeat", { threadId: "a" });
      await h.invoke("release", { threadId: "a", leaseId: lease.id });
      unlock();
      expect(await check).toMatchObject({ ok: true, data: { clean: false, refusal: { code: "changed-during-check" } } });
    } finally { unlock(); }
  });
  it("advances accounting for grants, transfers, returns, revokes and use changes", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view();
    const revision = async () => (await h.orphans.refresh("local", h.runtime.monotonic(), async fn => fn())).accounting!.revFinal;
    const remoteRevision = async () => (await h.orphans.refresh("host_example", h.runtime.monotonic(), async fn => fn())).accounting!.revFinal;
    const remoteStart = await remoteRevision();
    let rev = await revision(); const advance = async () => { const next = await revision(); expect(next).toBeGreaterThan(rev); rev = next; };
    const lease = await h.grant(); await advance();
    await h.invoke("heartbeat", { threadId: "a" }); expect(await revision()).toBe(rev);
    await h.invoke("gate", { hostId: "local", threadId: "a" }); expect(await revision()).toBe(rev);
    await h.configure({ watchCores: 3 }); expect(await revision()).toBe(rev);
    const heavyUse = await h.invoke("acquire", { threadId: "a", hostId: "local", pool: "heavy", job: "run", estMs: 60000 });
    expect(heavyUse.ok).toBe(true); await advance();
    await h.invoke("done", { threadId: "a", useId: (heavyUse as { ok: true; data: { useId: string } }).data.useId }); await advance();
    await h.invoke("transfer", { threadId: "a", toThreadId: "child", leaseId: lease.id }); await advance();
    await h.invoke("release", { threadId: "child", leaseId: lease.id }); await advance();
    await h.invoke("revoke", { leaseId: lease.id, reason: "test" }); await advance();
    await h.invoke("request", { threadId: "a", hostId: "local", pool: "service", job: "service", estMs: 60000 }); await advance();
    const acquired = await h.invoke("acquire", { threadId: "a", hostId: "local", pool: "service", job: "use", estMs: 60000 });
    expect(acquired.ok).toBe(true); await advance();
    const useId = (acquired as { ok: true; data: { useId: string } }).data.useId;
    await h.invoke("done", { threadId: "a", useId }); await advance();
    expect((await h.view()).pools.find(p => p.pool === "service")!.leases).toHaveLength(1);
    await h.invoke("release", { threadId: "a", all: true }); await advance();
    expect(await remoteRevision()).toBe(remoteStart);
  });
  it("advances the accounting revision when a lease expires", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    const lease = await h.grant(); const revision = async () => (await h.orphans.refresh("local", h.runtime.monotonic(), async fn => fn())).accounting!.revFinal;
    const before = await revision(); h.advance(lease.expiresAt - h.runtime.now());
    await h.samplerPass(async () => !(await h.view()).pools.some(pool => pool.leases.some(l => l.id === lease.id)));
    expect(await revision()).toBeGreaterThan(before);
  });
  it("checks a window and permits only the verified holder to exempt its lease", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: vi.fn(async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] })) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.view();
    const before = h.orphans.report(["local"]).hosts.local.at;
    const clean = await h.harness.behavior.runCli(["window-check", "--host", "local", "--json"], { threadId: "a" });
    expect(clean.exitCode).toBe(0); expect(JSON.parse(clean.stdout)).toMatchObject({ clean: true, at: expect.any(Number) });
    expect(JSON.parse(clean.stdout).at).toBeGreaterThan(before);
    const lease = await h.grant();
    expect(await h.invoke("windowCheck", { hostId: "local" })).toMatchObject({ ok: true, data: { clean: false, blockers: [{ kind: "lease", leaseId: lease.id }] } });
    expect(await h.invoke("windowCheck", { hostId: "local", leaseId: lease.id })).toMatchObject({ ok: true, data: { refusal: { code: "lease-needs-caller" } } });
    expect(await h.invoke("windowCheck", { hostId: "local", leaseId: lease.id, threadId: "a" })).toMatchObject({ ok: false });
    expect(await h.harness.behavior.callRpc("windowCheck", { hostId: "local", leaseId: lease.id })).toMatchObject({ ok: true, data: { refusal: { code: "lease-needs-caller" } } });
    await expect(h.harness.behavior.callRpc("windowCheck", { hostId: "local", leaseId: lease.id, threadId: "a" })).rejects.toThrow();
    const impersonation = await h.harness.behavior.runCli(["window-check", "--host", "local", "--lease", lease.id, "--thread", "a"]);
    expect(impersonation.exitCode).not.toBe(0);
    await h.configure({ remoteHosts: "host_example=1" });
    const wrongHost = await h.harness.behavior.runCli(["window-check", "--host", "host_example", "--lease", lease.id], { threadId: "a" });
    expect(wrongHost.exitCode).toBe(2); expect(wrongHost.stdout).toContain("lease-wrong-host");
    const own = await h.harness.behavior.runCli(["window-check", "--host", "local", "--lease", lease.id, "--json"], { threadId: "a" });
    expect(own.exitCode).toBe(0); expect(JSON.parse(own.stdout)).toMatchObject({ clean: true });
    expect(JSON.parse(await h.harness.behavior.callAgentTool("slots_windowCheck", { hostId: "local", leaseId: lease.id }, { threadId: "a" }) as string)).toMatchObject({ ok: true, data: { clean: true } });
    const outside = await h.harness.behavior.runCli(["window-check", "--host", "local", "--lease", lease.id]);
    expect(outside.exitCode).toBe(2); expect(outside.stdout).toContain("lease-needs-caller");
    const foreign = await h.harness.behavior.runCli(["window-check", "--host", "local", "--lease", lease.id], { threadId: "b" });
    expect(foreign.exitCode).toBe(2); expect(foreign.stdout).toContain("lease-not-yours");
  });
  it("rejects non-heavy leases and unknown hosts before probing", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: vi.fn(async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] })) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view();
    await h.invoke("request", { threadId: "a", hostId: "local", pool: "service", job: "service", estMs: 60000 });
    const lease = (await h.view()).pools.find(p => p.pool === "service")!.leases[0]!;
    const wrongPool = await h.harness.behavior.runCli(["window-check", "--host", "local", "--lease", lease.id], { threadId: "a" });
    expect(wrongPool.stdout).toContain("lease-not-heavy"); expect(wrongPool.exitCode).toBe(2);
    const unknown = await h.harness.behavior.runCli(["window-check", "--host", "unknown"], { threadId: "a" });
    expect(unknown.stdout).toContain("unknown-host"); expect(host.snapshot).not.toHaveBeenCalled();
  });
  it("exempts an unchecked live use but not that use after it ends", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: vi.fn(async (_id: string, input: { regIds: string[] }) => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: input.regIds.map(regId => ({ regId, state: "unreadable" as const })) })) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    const lease = await h.grant(); const acquired = await h.invoke("acquire", { threadId: "a", hostId: "local", pool: "heavy", job: "run", estMs: 60000 });
    expect(acquired.ok).toBe(true); const useId = (acquired as { ok: true; data: { useId: string } }).data.useId;
    expect(await h.invoke("runRegister", { threadId: "a", useId })).toMatchObject({ ok: true, data: { regId: expect.any(String) } });
    const check = () => h.harness.behavior.runCli(["window-check", "--host", "local", "--lease", lease.id, "--json"], { threadId: "a" });
    expect(JSON.parse((await check()).stdout)).toMatchObject({ clean: true, unchecked: [] });
    await h.invoke("done", { threadId: "a", useId });
    expect(JSON.parse((await check()).stdout)).toMatchObject({ clean: false, refusal: { code: "partial" }, unchecked: [{ useId }] });
  });
  it("refuses a window if a lease ends during a shared refresh", async () => {
    let h: Awaited<ReturnType<typeof setup>>, entered!: () => void, unblock!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { unblock = resolve; });
    const host = { snapshot: vi.fn(async () => { entered(); await held; return { at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.view(); const lease = await h.grant();
    const first = h.invoke("orphansRefresh", { hostId: "local" }); await started;
    const joined = h.invoke("windowCheck", { hostId: "local" });
    await h.invoke("release", { threadId: "a", leaseId: lease.id });
    unblock(); await first;
    expect(await joined).toMatchObject({ ok: true, data: { clean: false, refusal: { code: "changed-during-check" } } });
    expect(host.snapshot).toHaveBeenCalledTimes(1);
  });
  it("detects a grant and release between reads for a caller joining after the grant", async () => {
    let h: Awaited<ReturnType<typeof setup>>, entered!: () => void, unblock!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }); const held = new Promise<void>(resolve => { unblock = resolve; });
    const host = { snapshot: vi.fn(async () => { entered(); await held; return { at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view();
    const first = h.invoke("orphansRefresh", { hostId: "local" }); await started;
    expect(await h.invoke("request", { threadId: "a", hostId: "local", pool: "service", job: "service", estMs: 60000 })).toMatchObject({ ok: true });
    const joined = h.invoke("windowCheck", { hostId: "local" }); await Promise.resolve();
    await h.invoke("release", { threadId: "a", all: true }); unblock(); await first;
    expect(await joined).toMatchObject({ ok: true, data: { clean: false, blockers: [], refusal: { code: "changed-during-check" } } });
    expect(host.snapshot).toHaveBeenCalledTimes(1);
  });
  it("detaches a canceled window caller while a manual refresh continues", async () => {
    let h: Awaited<ReturnType<typeof setup>>, entered!: () => void, unblock!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }); const held = new Promise<void>(resolve => { unblock = resolve; });
    const host = { snapshot: vi.fn(async () => { entered(); await held; return { at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view();
    const refresh = h.invoke("orphansRefresh", { hostId: "local" }); await started;
    const controller = new AbortController(); const check = h.invoke("windowCheck", { hostId: "local" }, false, undefined, controller.signal);
    controller.abort(); expect(await check).toMatchObject({ ok: true, data: { clean: false, refusal: { code: "canceled" } } });
    unblock(); expect(await refresh).toMatchObject({ ok: true, data: { hosts: { local: { lastRefresh: { status: "complete" } } } } });
    expect(host.snapshot).toHaveBeenCalledTimes(1);
  });
  it("joins two window callers but applies their exemptions independently", async () => {
    let h: Awaited<ReturnType<typeof setup>>, entered!: () => void, unblock!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }); const held = new Promise<void>(resolve => { unblock = resolve; });
    const host = { snapshot: vi.fn(async () => { entered(); await held; return { at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.configure({ heavyCapacity: 2 }); const firstLease = await h.grant("a"); const secondLease = await h.grant("b");
    const first = h.invoke("windowCheck", { hostId: "local", leaseId: firstLease.id }, false, undefined, undefined, "a"); await started;
    const second = h.invoke("windowCheck", { hostId: "local", leaseId: secondLease.id }, false, undefined, undefined, "b");
    await Promise.resolve(); unblock();
    expect(await first).toMatchObject({ ok: true, data: { blockers: [{ kind: "lease", leaseId: secondLease.id }] } });
    expect(await second).toMatchObject({ ok: true, data: { blockers: [{ kind: "lease", leaseId: firstLease.id }] } });
    expect(host.snapshot).toHaveBeenCalledTimes(1);
  });
  it("does not treat a heartbeat or a queue-only change as accounting changes", async () => {
    let h: Awaited<ReturnType<typeof setup>>, entered!: () => void, unblock!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }); const held = new Promise<void>(resolve => { unblock = resolve; });
    const host = { snapshot: vi.fn(async () => { entered(); await held; return { at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } }); await h.view(); await h.grant();
    const check = h.invoke("windowCheck", { hostId: "local" }); await started;
    expect(await h.invoke("heartbeat", { threadId: "a" })).toMatchObject({ ok: true });
    const request = await h.request("b"); expect(request.ok).toBe(true);
    await h.invoke("release", { threadId: "b", all: true });
    unblock(); expect(await check).toMatchObject({ ok: true, data: { clean: false, blockers: [{ kind: "lease" }] } });
    const value = await check; expect(value.ok && (value.data as { refusal?: unknown }).refusal).toBeUndefined();
  });
  const idle = { snapshot: vi.fn(async () => ({ at: 0, uid: 501, complete: true, selfChain: [], rows: [], proofs: [] })) };
  const orphanSetup = (extra: { settings?: Record<string, number | string> } = {}) => setup(undefined, undefined, undefined, undefined, { ...extra, runtime: { orphanHost: idle, orphanSleep: async () => {} } });
  async function use(h: Awaited<ReturnType<typeof setup>>, threadId = "a") {
    await h.grant(threadId);
    const acquired = await h.invoke("acquire", { threadId, hostId: "local", pool: "heavy", job: "suite", estMs: 60000 });
    if (!acquired.ok) throw new Error(acquired.error.message);
    return (acquired.data as { useId: string }).useId;
  }
  it("registers only the granted use of the asking thread, once, and answers CLI and status", async () => {
    const h = await orphanSetup(); const useId = await use(h);
    expect(await h.invoke("runRegister", { threadId: "b", useId })).toMatchObject({ ok: true, data: { regId: null, reason: "not-granted" } });
    const first = await h.invoke("runRegister", { threadId: "a", useId });
    expect(first).toMatchObject({ ok: true, data: { regId: expect.stringMatching(/^reg-[a-z0-9]{24}$/), hostId: "local" } });
    expect(await h.invoke("runRegister", { threadId: "a", useId })).toEqual(first);
    const cli = await h.harness.behavior.runCli(["run", "register", "--use", useId], { threadId: "a" });
    expect(cli.stdout).toMatch(/^reg-[a-z0-9]{24} local$/);
    const status = await h.view();
    expect(status.orphans).toMatchObject({ mode: "report", hosts: { local: { registered: 1, candidates: [expect.objectContaining({ verdict: "pending" })] } } });
    expect((await h.harness.behavior.runCli(["orphans"], { threadId: "a" })).stdout).toContain("local · orphan sweep report · never probed · registered 1");
    expect((await h.harness.behavior.runCli(["run", "register"], { threadId: "a" })).exitCode).toBe(1);
  });
  it("validates internal bind arguments and refuses malformed CLI calls", async () => {
    const h = await orphanSetup(); const useId = await use(h);
    const base = { threadId: "a", useId, regId: `reg-${"q".repeat(24)}`, pid: 100, launcherPid: 50, why: "ps" };
    for (const bad of [{ regId: "reg-short" }, { pid: 1.5 }, { launcherPid: 0 }, { why: "unexpected" }]) {
      expect(await h.invoke("runBind", { ...base, ...bad })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
    }
    expect((await h.harness.behavior.runCli(["run", "bind", "--use", useId, "--reg", "bad", "--pid", "100", "--launcher", "50"], { threadId: "a" })).exitCode).toBe(1);
  });
  it("returns populated multi-host timeout reports without collecting or sorting after cutoff", async () => {
    const path = await mkdtemp(join(tmpdir(), "slots-multi-")); cleanups.push(() => rm(path, { recursive: true, force: true }));
    const now = Date.parse("2026-11-07T12:00:00Z");
    const entries = ["local", "host_example"].map((hostId, n) => ({ regId: `reg-${n}`, hostId, threadId: "thread_example", useId: `use-${n}`, leaseId: `lease-${n}`, issuedAt: now, expiresAt: now + 86_400_000, phase: "issued", groups: [], nextCheckAt: null, reason: "registered", checks: 0 }));
    await writeFile(join(path, "runs.json"), JSON.stringify({ version: 1, overflow: {}, entries }));
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: vi.fn(async (_id: string, input: { regIds: string[] }) => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: input.regIds.map(regId => ({ regId, state: "missing" as const })) })) };
    h = await setup(path, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.configure({ remoteHosts: "host_example=1" });
    const original = h.orphans.refresh; let queued = 0;
    vi.spyOn(h.orphans, "refresh").mockImplementation((id, entered, _publish, signal) => original(id, entered, async () => { queued++; await new Promise<void>(() => {}); }, signal));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = h.invoke("orphansRefresh", {});
      for (let n = 0; n < 100 && queued < 2; n++) await Promise.resolve();
      expect(queued).toBe(2);
      h.advanceMono(25_000); await vi.advanceTimersByTimeAsync(25_000);
      let clones = 0, sorts = 0;
      const originalClone = globalThis.structuredClone, originalSort = Array.prototype.sort;
      const clone = vi.spyOn(globalThis, "structuredClone").mockImplementation(((...args: Parameters<typeof structuredClone>) => { clones++; return originalClone(...args); }) as typeof structuredClone);
      const sort = vi.spyOn(Array.prototype, "sort").mockImplementation(function (this: unknown[], compare?: (a: unknown, b: unknown) => number) { if (new Error().stack?.includes("orphan-manager.ts")) sorts++; return originalSort.call(this, compare); });
      h.advanceMono(3_000); await vi.advanceTimersByTimeAsync(3_000);
      const result = await pending;
      expect(result).toMatchObject({ ok: true, data: { hosts: { local: { registered: 1, lastRefresh: { reason: "publish-timeout" } }, host_example: { registered: 1, lastRefresh: { reason: "publish-timeout" } } } } });
      expect(clones).toBe(0); expect(sorts).toBe(0); expect(h.runtime.monotonic()).toBe(28_000);
      clone.mockRestore(); sort.mockRestore();
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });
  it("bounds a cold start followed by a contended manual lock from RPC entry", async () => {
    const lock = new ProbeLock(), release = lock.tryAcquire("local")!;
    const host = { snapshot: vi.fn(async () => ({ at: 0, uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] })) };
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanProbeLock: lock, orphanSleep: async () => {} } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = h.invoke("orphansRefresh", { hostId: "local" });
      await Promise.resolve(); h.advanceMono(9_000); await vi.advanceTimersByTimeAsync(9_000);
      await h.view();
      const before = h.orphans.report(["local"]).hosts.local;
      h.advanceMono(19_999); await vi.advanceTimersByTimeAsync(19_999);
      expect(host.snapshot).not.toHaveBeenCalled();
      h.advanceMono(1); await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ ok: true, data: { hosts: { local: { lastRefresh: { status: "failed", reason: "sweep-busy" } } } } });
      expect(h.orphans.report(["local"]).hosts.local).toEqual(before);
      expect(host.snapshot).not.toHaveBeenCalled();
      expect(h.runtime.monotonic()).toBe(29_000);
    } finally { release(); vi.useRealTimers(); }
  });
  it("waits for normal readiness without writing a cold registry on timeout", async () => {
    const path = await mkdtemp(join(tmpdir(), "slots-cold-")); cleanups.push(() => rm(path, { recursive: true, force: true }));
    const now = Date.parse("2026-11-07T12:00:00Z");
    const registry = JSON.stringify({ version: 1, overflow: {}, entries: [{ regId: "reg-example", hostId: "local", threadId: "thr_example", useId: "use-example", leaseId: "lease-example", issuedAt: now - 60_000, expiresAt: now + 86_400_000, phase: "issued", groups: [], nextCheckAt: null, reason: "registered", checks: 0 }] });
    await writeFile(join(path, "runs.json"), registry);
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: vi.fn(async (_id: string, input: { regIds: string[] }) => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: input.regIds.map(regId => ({ regId, state: "missing" as const })) })) };
    h = await setup(path, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    vi.useFakeTimers();
    try {
      const pending = h.invoke("orphansRefresh", { hostId: "local" });
      await Promise.resolve();
      expect(await readFile(join(path, "runs.json"), "utf8")).toBe(registry);
      h.advanceMono(9_999); await vi.advanceTimersByTimeAsync(9_999);
      expect(host.snapshot).not.toHaveBeenCalled();
      h.advanceMono(1); await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ ok: true, data: { hosts: { local: { at: 0, lastRefresh: { status: "failed", reason: "not-ready" } } } } });
      expect(await readFile(join(path, "runs.json"), "utf8")).toBe(registry);
      expect(h.orphans.report(["local"]).hosts.local.lastRefresh).toBeUndefined();
    } finally { vi.useRealTimers(); }
    const waiting = h.invoke("orphansRefresh", { hostId: "local" });
    const service = h.harness.behavior.runService("cpu");
    try {
      const refreshed = await waiting;
      expect(refreshed).toMatchObject({ ok: true, data: { hosts: { local: { lastRefresh: { status: "complete" } } } } });
      expect(host.snapshot).toHaveBeenCalled();
    } finally { service.controller.abort(); await service.done; }
  });
  it("refreshes an idle host and shows its age in both reports", async () => {
    let h: Awaited<ReturnType<typeof setup>>;
    const host = { snapshot: vi.fn(async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] })) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.view();
    const result = await h.invoke("orphansRefresh", { hostId: "local" });
    expect(result).toMatchObject({ ok: true, data: { hosts: { local: { registered: 0, ageMs: 0, lastRefresh: { status: "complete" } } } } });
    h.advance(60_000);
    expect((await h.view()).orphans?.hosts.local.ageMs).toBe(60_000);
    expect((await h.harness.behavior.runCli(["orphans"], { threadId: "a" })).stdout).toContain("age 1 min");
    expect((await h.harness.behavior.runCli(["status"], { threadId: "a" })).stdout).toContain("age 1 min");
    const json = await h.harness.behavior.runCli(["orphans", "--json"], { threadId: "a" });
    expect(JSON.parse(json.stdout).data.hosts.local).toMatchObject({ at: expect.any(Number), ageMs: 60_000 });
  });
  it("shows a legacy refresh failure alongside the last good stamp", async () => {
    let h: Awaited<ReturnType<typeof setup>>, legacy = false;
    const host = { snapshot: async () => ({ at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], ...(!legacy ? { proofStates: [] } : {}) }) };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.view();
    const first = await h.invoke("orphansRefresh", { hostId: "local" });
    expect(first).toMatchObject({ ok: true, data: { hosts: { local: { lastRefresh: { status: "complete" } } } } });
    const stamp = h.orphans.report(["local"]).hosts.local.at;
    h.advance(60_000); legacy = true;
    expect(await h.invoke("orphansRefresh", { hostId: "local" })).toMatchObject({ ok: true, data: { hosts: { local: { at: stamp, lastRefresh: { status: "failed", reason: "old-host" } } } } });
    for (const command of ["orphans", "status"]) {
      const output = await h.harness.behavior.runCli([command], { threadId: "a" });
      expect(output.stdout).toContain("age 1 min"); expect(output.stdout).toContain("failed: old-host");
    }
    expect((await h.view()).orphans?.hosts.local).toMatchObject({ at: stamp, lastRefresh: { status: "failed", reason: "old-host" } });
  });
  it("cancels the only CLI refresh without publishing the late host reply", async () => {
    let release!: () => void, entered!: () => void; const held = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    let h: Awaited<ReturnType<typeof setup>>, hostSignal: AbortSignal | undefined;
    const host = { snapshot: async (_id: string, _input: unknown, signal: AbortSignal) => { hostSignal = signal; entered(); await held; return { at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; } };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.view();
    const caller = new AbortController();
    const result = h.harness.behavior.runCli(["orphans", "--refresh", "--host", "local"], { threadId: "a", signal: caller.signal });
    await started; caller.abort(); expect((await result).exitCode).not.toBe(0); expect(hostSignal?.aborted).toBe(true); release(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.orphans.report(["local"]).hosts.local).toMatchObject({ at: 0 });
    expect(h.orphans.report(["local"]).hosts.local.lastRefresh).toBeUndefined();
  });
  it("continues a CLI refresh for a joined caller after another cancels", async () => {
    let release!: () => void, entered!: () => void; const held = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    let h: Awaited<ReturnType<typeof setup>>, calls = 0;
    const host = { snapshot: async () => { calls++; entered(); await held; return { at: h.runtime.now(), uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; } };
    h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    await h.view();
    const first = new AbortController(), second = new AbortController();
    const one = h.harness.behavior.runCli(["orphans", "--refresh", "--host", "local"], { threadId: "a", signal: first.signal });
    await started;
    const two = h.harness.behavior.runCli(["orphans", "--refresh", "--host", "local"], { threadId: "a", signal: second.signal });
    await new Promise(resolve => setTimeout(resolve, 0)); first.abort(); expect((await one).exitCode).not.toBe(0); release();
    expect((await two).exitCode).toBe(0); expect(calls).toBe(1);
    expect(h.orphans.report(["local"]).hosts.local.lastRefresh?.status).toBe("complete");
  });
  it("serves heartbeat and release while a refresh probe is stalled", async () => {
    let unblock!: () => void; const held = new Promise<void>(resolve => { unblock = resolve; });
    let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
    const host = { snapshot: async () => { entered(); await held; return { at: 0, uid: 501, complete: true, selfChain: [], rows: [], proofs: [], proofStates: [] }; } };
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: host, orphanSleep: async () => {} } });
    const useId = await use(h);
    vi.useFakeTimers();
    try {
      const refreshing = h.invoke("orphansRefresh", { hostId: "local" }); await started;
      const checking = h.invoke("windowCheck", { hostId: "local" });
      expect(await h.invoke("heartbeat", { threadId: "a" })).toMatchObject({ ok: true });
      expect(await h.invoke("done", { threadId: "a", useId })).toMatchObject({ ok: true });
      expect(await h.invoke("release", { threadId: "a", all: true })).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await refreshing).toMatchObject({ ok: true, data: { hosts: { local: { lastRefresh: { status: "failed" } } } } });
      expect(await checking).toMatchObject({ ok: true, data: { clean: false, refusal: { code: "report-stale" } } });
    } finally { unblock(); vi.useRealTimers(); }
  });
  it("keeps the registration through an archive while the lease returns and the port is freed", async () => {
    const h = await orphanSetup(); const useId = await use(h);
    await h.invoke("runRegister", { threadId: "a", useId });
    expect(await h.invoke("port", { threadId: "a", hostId: "local" })).toMatchObject({ ok: true });
    await h.harness.behavior.emitThreadEvent("thread.archived", { thread: h.threads.get("a")! });
    const view = await h.view();
    expect(view.pools[0].leases).toHaveLength(0); expect(view.ports).toHaveLength(0);
    const saved = JSON.parse(await readFile(join(h.path, "runs.json"), "utf8"));
    expect(saved.entries).toHaveLength(1);
    expect(saved.entries[0]).toMatchObject({ threadId: "a", useId, endedAt: expect.any(Number), nextCheckAt: expect.any(Number) });
    expect(JSON.stringify(saved)).not.toMatch(/argv|cwd|"env"/);
  });
  it("a lease with a registered use cannot be transferred; after the use ends the transfer works and the registration stays", async () => {
    const h = await orphanSetup(); const useId = await use(h);
    await h.invoke("runRegister", { threadId: "a", useId });
    expect(await h.invoke("transfer", { threadId: "a", toThreadId: "child" })).toMatchObject({ ok: false, error: { code: "in-use" } });
    expect(await h.invoke("done", { threadId: "a", useId })).toMatchObject({ ok: true });
    expect(await h.invoke("transfer", { threadId: "a", toThreadId: "child" })).toMatchObject({ ok: true });
    const saved = JSON.parse(await readFile(join(h.path, "runs.json"), "utf8"));
    expect(saved.entries[0]).toMatchObject({ useId, endedAt: expect.any(Number) });
  });
  it("probes only after the end, and an old host entry without the method is unknown, never success", async () => {
    const calls: string[] = [];
    const old = { snapshot: vi.fn(async () => { calls.push("snapshot"); throw Object.assign(new Error("no method"), { code: "unknown_method" }); }) };
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: old, orphanSleep: async () => {} } });
    const useId = await use(h);
    const { data } = await h.invoke("runRegister", { threadId: "a", useId }) as { data: { regId: string } };
    await h.orphans.runDue(); expect(calls).toEqual([]);
    await h.invoke("done", { threadId: "a", useId }); await h.invoke("release", { threadId: "a", all: true });
    h.advance(61_000); await h.orphans.runDue();
    expect(calls).toEqual(["snapshot"]);
    expect(h.orphans.find(data.regId)).toMatchObject({ lastVerdict: "unknown", reason: "host-entry-old", nextCheckAt: expect.any(Number) });
  });
  describe("remote machine", () => {
    const probed: string[] = [];
    const behavior = { failure: "" };
    const remoteHost = { snapshot: vi.fn(async (hostId: string) => {
      probed.push(hostId);
      if (behavior.failure) throw Object.assign(new Error(behavior.failure), { code: behavior.failure });
      return { at: 0, uid: 501, complete: true, selfChain: [], rows: [], proofs: [] };
    }) };
    async function remoteUse() {
      probed.length = 0; behavior.failure = "";
      const h = await setup(undefined, undefined, undefined, undefined, { runtime: { orphanHost: remoteHost, orphanSleep: async () => {} } });
      h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
      await h.configure({ remoteHosts: "host_example=2", gateSamples: 1 });
      await h.samplerPass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
      const acquired = await h.invoke("acquire", { hostId: "local", threadId: "a", pool: "heavy", job: "suite", estMs: 60000, targetHostId: "host_example" });
      if (!acquired.ok) throw new Error(acquired.error.message);
      return { h, useId: (acquired.data as { useId: string }).useId };
    }
    it("binds a remote registration to the machine of its lease: the named host must be the lease's host", async () => {
      const { h, useId } = await remoteUse();
      expect(await h.invoke("runRegister", { threadId: "a", useId, hostId: "local" })).toMatchObject({ ok: true, data: { regId: null, reason: "host-mismatch" } });
      expect(await h.invoke("runRegister", { threadId: "a", useId, hostId: "host_unknown" })).toMatchObject({ ok: false, error: { code: "invalid-input" } });
      expect(h.orphans.entries).toHaveLength(0);
      const named = await h.invoke("runRegister", { threadId: "a", useId, hostId: "host_example" });
      expect(named).toMatchObject({ ok: true, data: { regId: expect.stringMatching(/^reg-[a-z0-9]{24}$/), hostId: "host_example" } });
      expect(await h.invoke("runRegister", { threadId: "b", useId, hostId: "host_example" })).toMatchObject({ ok: true, data: { regId: null, reason: "not-granted" } });
      const cli = await h.harness.behavior.runCli(["run", "register", "--use", useId, "--host", "host_example"], { threadId: "a" });
      expect(cli.stdout).toMatch(/^reg-[a-z0-9]{24} host_example$/);
      expect(h.orphans.entries).toHaveLength(1);
    });
    it("probes the remote machine, not this one, once its use has ended", async () => {
      const { h, useId } = await remoteUse();
      await h.invoke("runRegister", { threadId: "a", useId, hostId: "host_example" });
      await h.invoke("done", { threadId: "a", useId }); await h.invoke("release", { threadId: "a", all: true });
      h.advance(61_000); await h.orphans.runDue();
      expect(probed).toEqual(["host_example"]);
      expect((await h.view()).orphans?.hosts.host_example).toMatchObject({ registered: 1, counters: { clean: 0, unknown: 1 } });
    });
    it.each([["unknown_method", "host-entry-old"], ["timeout", "probe-timeout"], ["unreachable", "probe-failed"]])("an unsupported or unavailable machine (%s) is unknown (%s), never clean, and is tried again later", async (failure, reason) => {
      const { h, useId } = await remoteUse();
      const { data } = await h.invoke("runRegister", { threadId: "a", useId, hostId: "host_example" }) as { data: { regId: string } };
      await h.invoke("done", { threadId: "a", useId }); await h.invoke("release", { threadId: "a", all: true });
      behavior.failure = failure; h.advance(61_000); await h.orphans.runDue();
      expect(h.orphans.find(data.regId)).toMatchObject({ lastVerdict: "unknown", reason, phase: "issued" });
      expect(h.orphans.find(data.regId)!.nextCheckAt).toBe(h.runtime.now() + 120_000);
    });
  });
  it("off mode gives no registration", async () => {
    const h = await orphanSetup({ settings: { orphanMode: "off" } }); const useId = await use(h);
    expect(await h.invoke("runRegister", { threadId: "a", useId })).toMatchObject({ ok: true, data: { regId: null, reason: "off" } });
  });
});

describe("per-event observer recipients", () => {
  const addThreads = (h: Awaited<ReturnType<typeof setup>>, ...ids: string[]) => { for (const id of ids) h.threads.set(id, makeThreadResponse({ id, title: `Title ${id}`, environmentId: "env" })); };
  const config = async (h: Awaited<ReturnType<typeof setup>>) => JSON.parse(await readFile(join(h.path, "config.json"), "utf8")).values as Record<string, string>;
  const routes = async (h: Awaited<ReturnType<typeof setup>>) => (await h.invoke("observer", {})) as Result<{ eventThreads: Record<string, string> }>;
  const sentTo = (h: Awaited<ReturnType<typeof setup>>) => (h.send.mock.calls as unknown as [{ threadId: string }][]).map(([request]) => request.threadId);
  const deliveriesOf = async (h: Awaited<ReturnType<typeof setup>>) => {
    const log = await h.invoke("log", { limit: 1000 }) as { ok: true; data: { events: { type: string; delivery?: Record<string, string> }[] } };
    return log.data.events.filter(e => e.type === "observer-delivery").map(e => e.delivery!);
  };

  it("keeps the key in config.json, outside the native settings, and reads empty by default", async () => {
    const h = await setup(); addThreads(h, "c");
    expect(Object.keys(h.harness.registrations.settingsDescriptors)).not.toContain("observerEventThreads");
    expect(await routes(h)).toMatchObject({ ok: true, data: { eventThreads: {} } });
    expect((await h.harness.behavior.runCli(["config", "set", "observerEventThreads", " expire=c , warn=b "])).exitCode).toBe(0);
    expect((await config(h)).observerEventThreads).toBe("warn=b,expire=c");
    expect((await h.harness.behavior.runCli(["config", "get", "observerEventThreads"])).stdout).toContain("warn=b,expire=c");
    expect(await routes(h)).toMatchObject({ data: { eventThreads: { warn: "b", expire: "c" } } });
  });

  it("validates every writer the same way and accepts a thread of another project", async () => {
    const h = await setup(); addThreads(h, "c");
    h.threads.set("other", makeThreadResponse({ id: "other", title: "Other project", environmentId: "env", projectId: "proj_example" }));
    h.threads.set("old", makeThreadResponse({ id: "old", environmentId: "env", archivedAt: Date.parse("2026-11-07T12:00:00Z") }));
    const writes = [(value: string) => h.invoke("settingsWrite", { values: { observerEventThreads: value } }), (value: string) => h.invoke("config", { operation: "set", key: "observerEventThreads", value })];
    for (const write of writes) {
      for (const bad of ["nope=b", "warn=b,warn=c", "warn=", "=b", "warn=missing", "warn=old", "warn=far", "warn=b=c", "warn b"]) expect(await write(bad), bad).toMatchObject({ ok: false });
      expect(await write("expire=other")).toMatchObject({ ok: true });
      expect(await write("")).toMatchObject({ ok: true });
    }
    expect(await routes(h)).toMatchObject({ data: { eventThreads: {} } });
    expect(await h.invoke("settingsWrite", { values: { observerEventThreads: "warn=b" } })).toMatchObject({ ok: true });
    expect((await h.invoke("settingsWrite", { values: { observerEventThreads: "warn=far" } })).ok).toBe(false);
    expect(await routes(h)).toMatchObject({ data: { eventThreads: { warn: "b" } } });
  });

  it("changes one kind at a time: stale views of different kinds both survive, none clears, a whole string replaces the map", async () => {
    const h = await setup(); addThreads(h, "c", "d");
    const [first, second] = await Promise.all([h.invoke("observer", { event: "warn", eventThread: "c" }), h.invoke("observer", { event: "expire", eventThread: "d" })]);
    expect(first.ok && second.ok).toBe(true);
    expect((await config(h)).observerEventThreads).toBe("warn=c,expire=d");
    expect(await h.invoke("observer", { event: "warn", eventThread: "none" })).toMatchObject({ ok: true, data: { eventThreads: { expire: "d" } } });
    expect(await h.invoke("observer", { event: "expire", eventThread: "" })).toMatchObject({ ok: true, data: { eventThreads: {} } });
    expect(await config(h)).not.toHaveProperty("observerEventThreads");
    await h.invoke("observer", { event: "warn", eventThread: "c" });
    await h.invoke("settingsWrite", { values: { observerEventThreads: "revoke=d" } });
    expect(await routes(h)).toMatchObject({ data: { eventThreads: { revoke: "d" } } });
    for (const bad of [{ event: "nope", eventThread: "c" }, { event: "warn" }, { eventThread: "c" }, { event: "warn", eventThread: "missing" }, { event: "warn", eventThread: "far" }, { event: "warn", eventThread: "c", clear: true }, { event: "warn", eventThread: "c", events: "warn" }])
      expect((await h.invoke("observer", bad as never)).ok, JSON.stringify(bad)).toBe(false);
    expect(await routes(h)).toMatchObject({ data: { eventThreads: { revoke: "d" } } });
    expect((await h.view()).audit.filter(e => e.type === "observer").map(e => e.reason)).toContain("routes changed: warn none → c");
  });

  it("routes with the CLI and shows them and the delivery line in the log", async () => {
    const h = await setup(); addThreads(h, "c");
    const route = await h.harness.behavior.runCli(["observer", "route", "unleased-load", "c", "--json"]);
    expect(route.exitCode).toBe(0); expect(JSON.parse(route.stdout!)).toMatchObject({ ok: true, data: { eventThreads: { "unleased-load": "c" } } });
    expect((await h.harness.behavior.runCli(["observer"])).stdout).toContain("by event: unleased-load=c");
    expect((await h.harness.behavior.runCli(["observer", "route", "unleased-load", "none"])).exitCode).toBe(0);
    expect((await h.harness.behavior.runCli(["observer"])).stdout).not.toContain("by event");
    for (const args of [["route", "nope", "c"], ["route", "warn"], ["route"], ["unknown", "warn", "c"], ["route", "warn", "missing"]]) expect((await h.harness.behavior.runCli(["observer", ...args])).exitCode, args.join(" ")).toBe(1);
  });

  it("sends a kind to its own recipient and the rest to the general observer, and records each copy once", async () => {
    const h = await setup(); addThreads(h, "c", "d");
    await h.invoke("observer", { toThreadId: "d" });
    await h.invoke("observer", { event: "expire", eventThread: "c" });
    const lease = await h.grant("a"); h.send.mockClear();
    h.advance(lease.expiresAt - h.runtime.now() - 300_000);
    await h.samplerPass(async () => (await h.view()).deliveries?.length === 1);
    h.advance(300_000);
    await h.samplerPass(async () => (await h.view()).deliveries?.length === 2);
    expect(sentTo(h).filter(id => id !== "a").sort()).toEqual(["c", "d"]);
    expect(await deliveriesOf(h)).toEqual([
      { event: "warn", recipient: "d", via: "general-observer", result: "sent" },
      { event: "expire", recipient: "c", via: "event-setting", result: "sent" },
    ]);
    const view = (await h.view()).deliveries!;
    expect(view.map(e => e.delivery)).toEqual([expect.objectContaining({ event: "expire", recipient: "c" }), expect.objectContaining({ event: "warn", recipient: "d" })]);
    expect(view[0]).toMatchObject({ type: "observer-delivery", hostId: "local" });
    // The holder's own notice is not an observer copy, and the event's audit keeps its participant.
    expect(await deliveriesOf(h)).toHaveLength(2);
    expect((await h.view()).audit.find(e => e.type === "expire")).toMatchObject({ threadId: "a" });
    const log = (await h.harness.behavior.runCli(["log"])).stdout!;
    expect(log).toContain("expire → c (event-setting), sent");
    expect(log).toContain("warn → d (general-observer), sent");
  });

  it("records a failed send with its error and keeps only the last 50 in the view", async () => {
    const h = await setup(); addThreads(h, "c");
    await h.invoke("observer", { event: "revoke", eventThread: "c" });
    const lease = await h.grant("a");
    h.send.mockClear(); h.send.mockImplementation((async ({ threadId }: { threadId: string }) => { if (threadId === "c") throw new Error("thread is busy"); return { threadId }; }) as never);
    expect(await h.invoke("revoke", { leaseId: lease.id, reason: "test" })).toMatchObject({ ok: true });
    expect(await deliveriesOf(h)).toEqual([{ event: "revoke", recipient: "c", via: "event-setting", result: "failed", error: expect.stringContaining("thread is busy") }]);
    expect((await h.harness.behavior.runCli(["log"])).stdout).toContain("revoke → c (event-setting), failed: Error: thread is busy");
    h.send.mockImplementation((async ({ threadId }: { threadId: string }) => ({ threadId })) as never);
    for (let i = 0; i < 55; i++) { const next = await h.grant("a"); await h.invoke("revoke", { leaseId: next.id, reason: `round ${i}` }); }
    const view = (await h.view()).deliveries!;
    expect(view).toHaveLength(50);
    expect(view[0].delivery).toMatchObject({ result: "sent" });
    // A restart reads the same list back from the audit files.
    await h.harness.lifecycle.dispose();
    const restarted = await setup(h.path);
    expect((await restarted.view()).deliveries).toEqual(view);
  });

  it("records a watcher delivery once, and nothing when the watcher suppresses it", async () => {
    const cwd = await realpath(process.cwd());
    const make = async () => {
      const h: Awaited<ReturnType<typeof setup>> = await setup(undefined, undefined, { watchWindowSeconds: 60, observerEventThreads: "unleased-load=c" }, {
        sample: async () => { const startAt = h.runtime.now(); h.advance(30_000); return { startAt, endAt: h.runtime.now(), valid: true, unknownCores: 0, perPid: [{ cwd, cores: 30 }], cwdChanged: [], stats: { psMs: 0, lsofMs: 0, lsofCalls: 0, cacheSize: 0 } }; },
      });
      addThreads(h, "c");
      h.harness.sdk.stub("threads.list", async () => [h.threads.get("a")!]);
      h.harness.sdk.stub("environments.get", async () => ({ hostId: "local", status: "ready", path: cwd }) as never);
      return h;
    };
    const live = await make();
    const service = live.harness.behavior.runService("watcher");
    try { await vi.waitFor(async () => expect(sentTo(live)).toContain("c")); await vi.waitFor(async () => expect((await live.view()).deliveries).toHaveLength(1)); }
    finally { service.controller.abort(); await service.done; }
    expect(sentTo(live).sort()).toEqual(["a", "c"]);
    expect(await deliveriesOf(live)).toEqual([{ event: "unleased-load", recipient: "c", via: "event-setting", result: "sent" }]);
    const suppressed = await make();
    suppressed.threads.set("a", makeThreadResponse({ id: "a", environmentId: "env", archivedAt: Date.parse("2026-11-07T12:00:00Z") }));
    const second = suppressed.harness.behavior.runService("watcher");
    try { await vi.waitFor(async () => expect(suppressed.harness.sdk.callsTo("threads.list").length).toBeGreaterThan(1)); }
    finally { second.controller.abort(); await second.done; }
    expect(suppressed.send).not.toHaveBeenCalled();
    expect(await deliveriesOf(suppressed)).toEqual([]);
  });

  it.each(["thread.archived", "thread.deleted"] as const)("clears every route of an ended recipient in one write and keeps the others: %s", async event => {
    const h = await setup(); addThreads(h, "c", "d");
    await h.invoke("settingsWrite", { values: { observerEventThreads: "warn=c,expire=c,revoke=d" } });
    const write = vi.spyOn(h.runtime.store, "saveConfig"); h.send.mockClear();
    await h.harness.behavior.emitThreadEvent(event, { thread: h.threads.get("c")! });
    expect(write).toHaveBeenCalledTimes(1);
    expect(await routes(h)).toMatchObject({ data: { eventThreads: { revoke: "d" } } });
    expect((await config(h)).observerEventThreads).toBe("revoke=d");
    expect((await h.view()).audit.filter(e => e.type === "observer").at(0)).toMatchObject({ reason: "routes cleared (thread ended): warn c → none, expire c → none" });
    expect(h.send).not.toHaveBeenCalled();
    await h.harness.behavior.emitThreadEvent(event, { thread: h.threads.get("d")! });
    expect(await config(h)).not.toHaveProperty("observerEventThreads");
    expect(await routes(h)).toMatchObject({ data: { eventThreads: {} } });
  });

  it("clears a general observer and routes of one ended thread in the same write", async () => {
    const h = await setup(); addThreads(h, "c");
    await h.invoke("observer", { toThreadId: "c" }); await h.invoke("observer", { event: "warn", eventThread: "c" });
    const write = vi.spyOn(h.runtime.store, "saveConfig");
    await h.harness.behavior.emitThreadEvent("thread.archived", { thread: h.threads.get("c")! });
    expect(write).toHaveBeenCalledTimes(1);
    expect(await routes(h)).toMatchObject({ data: { threadId: null, eventThreads: {} } });
  });

  it("cold start clears every dead route before anything is restored or ended, and sends nothing to them", async () => {
    const first = await setup(); addThreads(first, "c", "d");
    await first.configure({ observerEvents: "warn,expire,revoke,release,transfer,grant", observerThreadId: "b", observerEventThreads: "warn=c,expire=d,revoke=c,release=d,transfer=b,grant=d" });
    await first.grant("a");
    await first.harness.lifecycle.dispose();
    const second = await setup(first.path); addThreads(second, "b");
    second.threads.delete("a"); // the lease's owner is gone too, so it is ended after the routes are cleaned
    second.send.mockClear();
    const view = await second.view();
    expect(view.pools[0].leases).toEqual([]);
    expect(await config(second)).toMatchObject({ observerEventThreads: "transfer=b" });
    expect(sentTo(second).filter(id => id === "c" || id === "d")).toEqual([]);
    expect(view.audit.filter(e => e.type === "observer").map(e => e.reason)).toEqual(expect.arrayContaining([expect.stringContaining("routes cleared (thread ended): warn c → none, expire d → none, revoke c → none, grant d → none, release d → none")]));
  });

  it("with no valid recipient a kind reaches nobody but the holder", async () => {
    const first = await setup();
    await first.configure({ observerThreadId: "b" });
    const lease = await first.grant("a");
    await first.harness.lifecycle.dispose();
    await new DiskStore(first.path).saveConfig({ observerThreadId: "missing", observerEventThreads: "expire=missing2" });
    const second = await setup(first.path);
    await second.view();
    expect(await routes(second)).toMatchObject({ data: { threadId: null, eventThreads: {} } });
    second.send.mockClear(); second.advance(lease.expiresAt - second.runtime.now());
    await second.samplerPass(async () => sentTo(second).length > 0);
    expect(sentTo(second)).toEqual(["a"]);
    expect(await deliveriesOf(second)).toEqual([]);
  });

  it("does not send a copy to the holder when the route names the holder, nor to a switched-off kind", async () => {
    const h = await setup(); addThreads(h, "c");
    await h.configure({ observerEvents: "expire", observerThreadId: "c", observerEventThreads: "expire=a,warn=c" });
    const lease = await h.grant("a"); h.send.mockClear();
    h.advance(lease.expiresAt - h.runtime.now());
    await h.samplerPass(async () => (await h.view()).pools[0].leases.length === 0);
    expect(sentTo(h)).toEqual(["a"]);
    expect(await deliveriesOf(h)).toEqual([]);
  });

  it("with an empty setting behaves as before: every enabled kind goes to the general observer", async () => {
    const h = await setup(); addThreads(h, "c");
    await h.invoke("observer", { toThreadId: "c" });
    const lease = await h.grant("a"); h.send.mockClear();
    h.advance(lease.expiresAt - h.runtime.now() - 300_000);
    await h.samplerPass(async () => (await h.view()).deliveries?.length === 1);
    expect(sentTo(h).sort()).toEqual(["a", "c"]);
    expect(await deliveriesOf(h)).toEqual([{ event: "warn", recipient: "c", via: "general-observer", result: "sent" }]);
    expect(await config(h)).not.toHaveProperty("observerEventThreads");
  });

  it("keeps gate streaks while a route or the observer is set, changed, cleared or cleaned up", async () => {
    const h = await setup(); addThreads(h, "c", "d");
    await h.grant("a"); h.advance(15_000); await h.invoke("gate", { threadId: "a", hostId: "local" });
    const streak = async () => (await h.view()).gates.local.streak;
    const before = await streak(); expect(before).toBeGreaterThan(0);
    for (const step of [
      () => h.invoke("observer", { event: "warn", eventThread: "c" }),
      () => h.invoke("settingsWrite", { values: { observerEventThreads: "warn=c,expire=d" } }),
      () => h.invoke("observer", { toThreadId: "d" }),
      () => h.configure({ observerEvents: "warn,expire" }),
      () => h.harness.behavior.emitThreadEvent("thread.archived", { thread: h.threads.get("c")! }),
      () => h.invoke("observer", { event: "expire", eventThread: "none" }),
      () => h.harness.behavior.runCli(["config", "unset", "observerEventThreads"]),
      () => h.invoke("observer", { clear: true }),
    ]) { await step(); expect(await streak()).toBe(before); }
    // A setting that does re-evaluate the engine still resets it.
    await h.configure({ loadMax: 10 });
    expect(await streak()).toBe(0);
  });

  it("ends a dead owner before a dead holder that is also a route recipient, whatever the lookup order", async () => {
    const first = await setup();
    await first.configure({ observerEventThreads: "warn=child" });
    const lease = await first.grant("a");
    expect(await first.invoke("transfer", { threadId: "a", toThreadId: "child", leaseId: lease.id })).toMatchObject({ ok: true });
    await first.harness.lifecycle.dispose();
    const second = await setup(first.path);
    second.threads.delete("a"); second.threads.delete("child");
    second.send.mockClear();
    const view = await second.view();
    expect(view.pools[0].leases).toEqual([]);
    expect(view.audit.filter(e => e.reason === "returned-to-owner")).toEqual([]);
    expect((second.send.mock.calls as unknown as [unknown][]).filter(([request]) => JSON.stringify(request).includes("Slot returned to you"))).toEqual([]);
    expect(await config(second)).not.toHaveProperty("observerEventThreads");
  });

  describe("a watcher copy whose route changed while the first send was pending", () => {
    async function pendingWatcher() {
      const cwd = await realpath(process.cwd());
      const h: Awaited<ReturnType<typeof setup>> = await setup(undefined, undefined, { watchWindowSeconds: 60, observerEventThreads: "unleased-load=c" }, {
        sample: async () => { const startAt = h.runtime.now(); h.advance(30_000); return { startAt, endAt: h.runtime.now(), valid: true, unknownCores: 0, perPid: [{ cwd, cores: 30 }], cwdChanged: [], stats: { psMs: 0, lsofMs: 0, lsofCalls: 0, cacheSize: 0 } }; },
      });
      addThreads(h, "c");
      h.harness.sdk.stub("threads.list", async () => [h.threads.get("a")!]);
      h.harness.sdk.stub("environments.get", async () => ({ hostId: "local", status: "ready", path: cwd }) as never);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      h.send.mockImplementationOnce((async ({ threadId }: { threadId: string }) => { await gate; return { threadId }; }) as never);
      const service = h.harness.behavior.runService("watcher");
      await vi.waitFor(() => expect(sentTo(h)).toEqual(["a"]));
      return { h, release, stop: async () => { service.controller.abort(); await service.done; } };
    }
    it.each(["cleared", "archived"] as const)("is dropped when the route is %s", async how => {
      const { h, release, stop } = await pendingWatcher();
      try {
        if (how === "cleared") expect(await h.invoke("observer", { event: "unleased-load", eventThread: "none" })).toMatchObject({ ok: true });
        else await h.harness.behavior.emitThreadEvent("thread.archived", { thread: h.threads.get("c")! });
        release();
        const runs = h.harness.sdk.callsTo("threads.list").length;
        await vi.waitFor(() => expect(h.harness.sdk.callsTo("threads.list").length).toBeGreaterThan(runs + 1));
      } finally { await stop(); }
      expect(sentTo(h)).toEqual(["a"]);
      expect(await deliveriesOf(h)).toEqual([]);
    });
    it("still goes to its recipient when the route did not change", async () => {
      const { h, release, stop } = await pendingWatcher();
      try { release(); await vi.waitFor(async () => expect((await h.view()).deliveries).toHaveLength(1)); } finally { await stop(); }
      expect(sentTo(h)).toEqual(["a", "c"]);
    });
  });

  it("is cleared before a downgrade by unset or by routing every kind to none", async () => {
    const h = await setup(); addThreads(h, "c");
    await h.configure({ observerEventThreads: "warn=c,expire=c" });
    expect(Object.keys(await config(h))).toContain("observerEventThreads");
    const unset = await h.harness.behavior.runCli(["config", "unset", "observerEventThreads"]);
    expect(unset.exitCode).toBe(0);
    expect(await config(h)).not.toHaveProperty("observerEventThreads");
    expect(await routes(h)).toMatchObject({ data: { eventThreads: {} } });
    await h.configure({ observerEventThreads: "warn=c,expire=c" });
    for (const event of ["warn", "expire"]) expect((await h.harness.behavior.runCli(["observer", "route", event, "none"])).exitCode).toBe(0);
    expect(await config(h)).not.toHaveProperty("observerEventThreads");
    // The saved file then holds only keys the previous release reads.
    expect(JSON.parse(await readFile(join(h.path, "config.json"), "utf8"))).toEqual({ version: 1, values: expect.any(Object) });
  });

  describe("every rollout kind reaches its route through the real event", () => {
    const KINDS = ["warn", "expire", "revoke", "gate-hold", "idle-lease", "clock-resync"] as const;
    it.each(KINDS)("%s", async kind => {
      const cwd = await realpath(process.cwd());
      const h: Awaited<ReturnType<typeof setup>> = await setup(undefined, undefined, kind === "idle-lease" ? { watchWindowSeconds: 60, idleLeaseMinutes: 10 } : undefined, kind === "idle-lease" ? {
        sample: async () => { const startAt = h.runtime.now(); h.advance(30_000); return { startAt, endAt: h.runtime.now(), valid: true, unknownCores: 0, perPid: [{ cwd, cores: 0 }], cwdChanged: [], stats: { psMs: 0, lsofMs: 0, lsofCalls: 0, cacheSize: 0 } }; },
      } : undefined);
      addThreads(h, "c", "d");
      await h.invoke("observer", { toThreadId: "d" });
      expect(await h.invoke("settingsWrite", { values: { observerEventThreads: KINDS.map(event => `${event}=c`).join(",") } })).toMatchObject({ ok: true });
      const delivered = async () => (await deliveriesOf(h)).some(d => d.event === kind);
      if (kind === "warn" || kind === "expire") {
        const lease = await h.grant("a"); h.send.mockClear();
        h.advance(lease.expiresAt - h.runtime.now() - (kind === "warn" ? 300_000 : 0));
        await h.samplerPass(delivered);
      } else if (kind === "revoke") {
        const lease = await h.grant("a");
        expect(await h.invoke("revoke", { leaseId: lease.id, reason: "test" })).toMatchObject({ ok: true });
      } else if (kind === "gate-hold") {
        h.metrics.mockResolvedValue({ memFreePct: 75, load1: 1, diskFreeBytes: 1e9 });
        await h.request("a");
        await h.samplerPass(delivered);
      } else if (kind === "idle-lease") {
        await h.grant("a");
        h.harness.sdk.stub("threads.list", async () => [h.threads.get("a")!]);
        h.harness.sdk.stub("environments.get", async () => ({ hostId: "local", status: "ready", path: cwd }) as never);
        const service = h.harness.behavior.runService("watcher");
        try { await vi.waitFor(async () => expect(await delivered()).toBe(true), { timeout: 8000 }); } finally { service.controller.abort(); await service.done; }
      } else {
        const acquired = await h.invoke("acquire", { threadId: "a", hostId: "local", pool: "heavy", job: "db suite", estMs: 60000, place: "local", clockCheck: true });
        await h.invoke("gate", { threadId: "a", hostId: "local" }); h.advance(15000); await h.invoke("gate", { threadId: "a", hostId: "local" });
        const useId = (acquired as { ok: true; data: { useId: string } }).data.useId;
        await h.harness.behavior.runCli(["clock", "begin", "--use", useId, "--json"], { threadId: "a" });
        const ended = await h.harness.behavior.runCli(["clock", "end", "--use", useId, "--result", "failed", "--step-state", "none", "--detail", "probe failed", "--json"], { threadId: "a" });
        expect(JSON.parse(ended.stdout!)).toEqual({ ok: true, data: null });
      }
      await vi.waitFor(async () => expect(await delivered()).toBe(true), { timeout: 5000 });
      const mine = (await deliveriesOf(h)).filter(d => d.event === kind);
      expect(mine.length).toBeGreaterThan(0);
      for (const delivery of mine) expect(delivery).toEqual({ event: kind, recipient: "c", via: "event-setting", result: "sent" });
      expect(sentTo(h)).toContain("c");
      expect((await deliveriesOf(h)).filter(d => d.recipient === "d" && d.event === kind)).toEqual([]);
    });
  });

  describe("a watcher copy whose route changed during the recipient's queue lookup", () => {
    it.each([["send", false], ["append", true]] as const)("writes nothing and records nothing: %s", async (_mode, appendable) => {
      const cwd = await realpath(process.cwd());
      const h: Awaited<ReturnType<typeof setup>> = await setup(undefined, undefined, { watchWindowSeconds: 60, observerEventThreads: "unleased-load=c" }, {
        sample: async () => { const startAt = h.runtime.now(); h.advance(30_000); return { startAt, endAt: h.runtime.now(), valid: true, unknownCores: 0, perPid: [{ cwd, cores: 30 }], cwdChanged: [], stats: { psMs: 0, lsofMs: 0, lsofCalls: 0, cacheSize: 0 } }; },
      });
      addThreads(h, "c", "d");
      h.harness.sdk.stub("threads.list", async () => [h.threads.get("a")!]);
      h.harness.sdk.stub("environments.get", async () => ({ hostId: "local", status: "ready", path: cwd }) as never);
      const row = { id: "q1", content: [{ type: "text", text: "Earlier notice", mentions: [] }], originPluginId: "slots", state: "queued", editable: true, updatedAt: 42 };
      let release!: (rows: unknown[]) => void, asked = false;
      const lookup = new Promise<unknown[]>(resolve => { release = resolve; });
      h.harness.sdk.stub("threads.queuedMessages.list", async ({ threadId }: { threadId: string }) => { if (threadId !== "c") return []; asked = true; return lookup as never; });
      h.harness.sdk.stub("threads.queuedMessages.update", async () => row as never);
      const service = h.harness.behavior.runService("watcher");
      try {
        await vi.waitFor(() => expect(asked).toBe(true));
        // The route is reassigned while the lookup is out, then the lookup answers.
        expect(await h.invoke("observer", { event: "unleased-load", eventThread: "d" })).toMatchObject({ ok: true });
        release(appendable ? [row] : []);
        const runs = h.harness.sdk.callsTo("threads.list").length;
        await vi.waitFor(() => expect(h.harness.sdk.callsTo("threads.list").length).toBeGreaterThan(runs + 1));
      } finally { service.controller.abort(); await service.done; }
      expect(sentTo(h)).not.toContain("c");
      expect(h.harness.sdk.callsTo("threads.queuedMessages.update")).toEqual([]);
      expect((await deliveriesOf(h)).filter(d => d.recipient === "c")).toEqual([]);
    });
  });

  describe("recipients are checked against the machines of the same write", () => {
    const withHost = (h: Awaited<ReturnType<typeof setup>>) => h.configure({ remoteHosts: "host_example=2" });
    const routesOf = async (h: Awaited<ReturnType<typeof setup>>) => (await routes(h) as unknown as { data: { eventThreads: Record<string, string>; threadId: string | null } }).data;
    it("rejects a route to a thread on a machine the same write removes", async () => {
      const h = await setup(); await withHost(h);
      expect(await h.invoke("settingsWrite", { values: { observerEventThreads: "warn=far" } })).toMatchObject({ ok: true });
      await h.invoke("settingsWrite", { values: { observerEventThreads: "" } });
      const rejected = await h.invoke("settingsWrite", { values: { remoteHosts: "", observerEventThreads: "warn=far" } });
      expect(rejected).toMatchObject({ ok: false, error: { message: expect.stringContaining("remoteHosts") } });
      expect((await h.view()).hostSettings).toHaveProperty("host_example");
      expect((await routesOf(h)).eventThreads).toEqual({});
      expect(await h.invoke("settingsWrite", { values: { remoteHosts: "", observerThreadId: "far" } })).toMatchObject({ ok: false });
      expect((await routesOf(h)).threadId).toBeNull();
    });
    it("accepts a route to a thread on a machine the same write adds", async () => {
      const h = await setup();
      expect(await h.invoke("settingsWrite", { values: { observerEventThreads: "warn=far" } })).toMatchObject({ ok: false });
      expect(await h.invoke("settingsWrite", { values: { remoteHosts: "host_example=2", observerEventThreads: "warn=far" } })).toMatchObject({ ok: true });
      expect((await routesOf(h)).eventThreads).toEqual({ warn: "far" });
      expect(await config(h)).toMatchObject({ remoteHosts: "host_example=2", observerEventThreads: "warn=far" });
    });
    it("does the same for the general observer, and for config set of one key", async () => {
      const h = await setup();
      expect(await h.invoke("settingsWrite", { values: { remoteHosts: "host_example=2", observerThreadId: "far" } })).toMatchObject({ ok: true });
      expect((await routesOf(h)).threadId).toBe("far");
      expect(await h.invoke("settingsWrite", { values: { observerThreadId: "b", remoteHosts: "" } })).toMatchObject({ ok: true });
      expect((await routesOf(h)).threadId).toBe("b");
      expect(await h.invoke("settingsWrite", { values: { remoteHosts: "", observerThreadId: "far" } })).toMatchObject({ ok: false });
      expect(await h.invoke("config", { operation: "set", key: "observerEventThreads", value: "warn=far" })).toMatchObject({ ok: false });
    });
  });
});

describe("CPU series", () => {
  const T0 = Date.parse("2026-12-11T12:00:00Z");
  /** A fake machine for the sampler: counters that follow the test's clocks (the setup's `now` and monotonic clock). */
  function fakeCpu(h: Awaited<ReturnType<typeof setup>>, busy = 0.2) {
    let acc = 0, last = 0;
    const calls: string[] = [];
    const read = async (hostId: string): Promise<import("./cpu-sample.js").CpuReading> => {
      calls.push(hostId);
      const now = h.runtime.now(); acc += last ? now - last : 0; last = now;
      const total = Math.floor(acc * 10 / 10), b = Math.floor(total * busy);
      return { readStartMs: 9e9 + now, readEndMs: 9e9 + now + 0.5, hostUtcMs: now, cpus: 10, tickMs: 10, ticks: { user: b, nice: 0, system: 0, idle: total - b }, load1: 1 };
    };
    return { read, calls };
  }
  /** Sets up Slots with a one-minute-per-wait sampler: each wait moves the setup's clocks forward, `reads` stops the loop. */
  async function cpuSetup(extra: { settings?: Record<string, number | string>; stored?: Record<string, number | string>; busy?: number } = {}) {
    let h!: Awaited<ReturnType<typeof setup>>;
    const state = { cpu: undefined as ReturnType<typeof fakeCpu> | undefined };
    const controller = new AbortController(); let waits = 0;
    h = await setup(undefined, undefined, extra.stored, undefined, { ...(extra.settings ? { settings: extra.settings } : {}), runtime: {
      cpuRead: (id: string) => state.cpu!.read(id),
      cpuSleep: async (ms: number) => { h.advance(ms); h.advanceMono(ms); if (++waits >= 9) controller.abort(); },
    } as never });
    state.cpu = fakeCpu(h, extra.busy);
    const run = async (limit = 9) => {
      waits = 0; const service = h.harness.behavior.runService("cpu");
      await vi.waitFor(() => expect(waits).toBeGreaterThanOrEqual(Math.min(limit, 9)), { timeout: 5000 }).catch(() => {});
      service.controller.abort(); await service.done;
    };
    return { h, run, cpu: state.cpu };
  }
  const CLOCK = Date.parse("2026-11-07T12:00:00Z");

  it("samples this Mac once a minute and serves the records, valid from the second one", async () => {
    const { h, run } = await cpuSetup();
    await run();
    const result = await h.invoke("cpu", { since: CLOCK - 1000, until: CLOCK + 3_600_000 });
    expect(result.ok).toBe(true);
    const data = (result as Extract<typeof result, { ok: true }>).data as import("./contract.js").CpuView;
    expect(data.sampling).toBe("on");
    const local = data.hosts.find(host => host.hostId === "local")!;
    expect(local.local).toBe(true);
    expect(local.records.length).toBeGreaterThanOrEqual(4);
    expect(local.records[0].flags).toEqual(["restart"]);
    expect(local.records.slice(1).every(r => r.valid && Math.abs(r.busyPct! - 20) < 1)).toBe(true);
    expect(local.next).toBeNull();
    // Whole-machine numbers only.
    expect(JSON.stringify(data)).not.toMatch(/"(pid|command|cwd|useId|leaseId|threadId|process)/);
  });

  it("reads each machine of remoteHosts as well, and says which one is this Mac", async () => {
    const { h, run, cpu } = await cpuSetup({ stored: { remoteHosts: "host_example=2" } });
    await run(4);
    expect(new Set(cpu.calls)).toEqual(new Set(["local", "host_example"]));
    const data = ((await h.invoke("cpu", { since: CLOCK - 1000, until: CLOCK + 3_600_000 })) as { data: import("./contract.js").CpuView }).data;
    expect(data.hosts.map(host => [host.hostId, host.local]).sort()).toEqual([["host_example", false], ["local", true]]);
    const one = ((await h.invoke("cpu", { hostId: "host_example", since: CLOCK - 1000, limit: 2 })) as { data: import("./contract.js").CpuView }).data;
    expect(one.hosts).toHaveLength(1); expect(one.hosts[0].records).toHaveLength(2); expect(one.hosts[0].next).toMatch(/^2026-11-07#1$/);
    const next = ((await h.invoke("cpu", { hostId: "host_example", since: CLOCK - 1000, limit: 2, cursor: one.hosts[0].next! })) as { data: import("./contract.js").CpuView }).data;
    expect(next.hosts[0].records.every(r => r.t > one.hosts[0].records[1].t)).toBe(true);
  });

  it("collects nothing with cpuSampling off, keeps what it has, and reports the setting", async () => {
    const { h, run, cpu } = await cpuSetup({ settings: { cpuSampling: "off" } });
    await run(4);
    expect(cpu.calls).toEqual([]);
    const data = ((await h.invoke("cpu", { since: CLOCK - 1000, until: CLOCK + 3_600_000 })) as { data: import("./contract.js").CpuView }).data;
    expect(data.sampling).toBe("off"); expect(data.hosts.flatMap(host => host.records)).toEqual([]);
  });

  it("is a native field with one write point: on by default, changed only through the plugin settings", async () => {
    const h = await setup();
    expect(h.harness.inspection.registrations.agentTools.some(t => t.name === "slots_cpu")).toBe(false);
    const { SETTING_KEYS } = await import("./contract.js");
    expect(SETTING_KEYS).not.toContain("cpuSampling");
    const view = ((await h.invoke("cpu", {})) as { data: import("./contract.js").CpuView }).data;
    expect(view.sampling).toBe("on");
  });

  it("validates the request: a cursor needs its machine, since cannot follow until, unknown fields are refused", async () => {
    const h = await setup();
    for (const bad of [{ cursor: "2026-11-07#3" }, { since: 10, until: 5 }, { limit: 0 }, { limit: 10_081 }, { hostId: "x", cursor: "nonsense" }, { extra: 1 }, { hostId: "../x" }]) expect(await h.invoke("cpu", bad)).toMatchObject({ ok: false });
  });

  it("is read only and open to any thread: no thread is needed and Slots state is not touched", async () => {
    const h = await setup(); const before = JSON.stringify((await h.view()).pools);
    expect(await h.invoke("cpu", {})).toMatchObject({ ok: true });
    expect(JSON.stringify((await h.view()).pools)).toBe(before);
  });

  describe("bb slots cpu", () => {
    it("prints the records, or the share of valid records and the count per flag with --summary, in JSON too", async () => {
      const { h, run } = await cpuSetup();
      await run();
      const asJson = await h.harness.behavior.runCli(["cpu", "--since", "2026-11-07T11:00:00Z", "--until", "2026-11-07T14:00:00Z", "--json"], { threadId: "a" });
      expect(asJson.exitCode).toBe(0); expect(JSON.parse(asJson.stdout!).data.hosts[0].records.length).toBeGreaterThan(2);
      const summary = await h.harness.behavior.runCli(["cpu", "--since", "2026-11-07T11:00:00Z", "--until", "2026-11-07T14:00:00Z", "--summary", "--json"], { threadId: "a" });
      const row = JSON.parse(summary.stdout!).data.hosts[0];
      expect(row).toMatchObject({ hostId: "local", local: true, flags: { restart: 1 } });
      expect(row.valid).toBe(row.records - 1); expect(row.validShare).toBeCloseTo((row.records - 1) / row.records, 3);
      const text = await h.harness.behavior.runCli(["cpu", "--since", "2026-11-07T11:00:00Z", "--until", "2026-11-07T14:00:00Z", "--summary"], { threadId: "a" });
      expect(text.stdout).toMatch(/local \(this Mac\) · \d+ records · \d+ valid \(\d+\.\d\d%\) · flags: restart 1/);
      const lines = await h.harness.behavior.runCli(["cpu", "--since", "2026-11-07T11:00:00Z", "--until", "2026-11-07T14:00:00Z"], { threadId: "a" });
      expect(lines.stdout).toMatch(/INVALID restart/); expect(lines.stdout).toMatch(/valid · busy 2\d(\.\d+)?% \(between/);
    });
    it("counts every record in --summary whatever the page size, not only the first hundred pages", async () => {
      const { h } = await cpuSetup();
      const store = new CpuStore(h.path);
      for (let i = 0; i < 130; i++) await store.append(failureRecord("host_paged", "host-offline", CLOCK - 3 * 3_600_000 + (i + 1) * 60_000));
      const args = ["cpu", "--host", "host_paged", "--since", "2026-11-07T08:00:00Z", "--until", "2026-11-07T14:00:00Z"];
      const summary = await h.harness.behavior.runCli([...args, "--limit", "1", "--summary", "--json"], { threadId: "a" });
      expect(summary.exitCode).toBe(0);
      expect(JSON.parse(summary.stdout!).data.hosts[0]).toMatchObject({ hostId: "host_paged", records: 130, valid: 0, flags: { "host-offline": 130 } });
      const whole = await h.harness.behavior.runCli([...args, "--summary", "--json"], { threadId: "a" });
      expect(JSON.parse(whole.stdout!).data.hosts[0]).toMatchObject({ records: 130 });
    });
    it("takes the endpoints as ISO UTC times or as milliseconds", async () => {
      const { h, run } = await cpuSetup();
      await run();
      const iso = JSON.parse((await h.harness.behavior.runCli(["cpu", "--since", "2026-11-07T11:00:00Z", "--until", "2026-11-07T14:00:00Z", "--json"], { threadId: "a" })).stdout!).data;
      const numeric = await h.harness.behavior.runCli(["cpu", "--since", String(Date.parse("2026-11-07T11:00:00Z")), "--until", String(Date.parse("2026-11-07T14:00:00Z")), "--json"], { threadId: "a" });
      expect(numeric.exitCode).toBe(0);
      const data = JSON.parse(numeric.stdout!).data;
      expect([data.since, data.until]).toEqual([iso.since, iso.until]); expect(data.hosts[0].records).toEqual(iso.hosts[0].records);
      const summary = await h.harness.behavior.runCli(["cpu", "--since", String(Date.parse("2026-11-07T11:00:00Z")), "--until", String(Date.parse("2026-11-07T14:00:00Z")), "--summary", "--json"], { threadId: "a" });
      expect(summary.exitCode).toBe(0); expect(JSON.parse(summary.stdout!).data.hosts[0].records).toBe(iso.hosts[0].records.length);
      for (const bad of ["12.5", "-5", "2026-13-45", "99999999999999999999"]) expect((await h.harness.behavior.runCli(["cpu", "--until", bad], { threadId: "a" })).exitCode).toBe(1);
    });
    it("pages in --summary through the cursor, and refuses bad arguments", async () => {
      const { h, run } = await cpuSetup();
      await run();
      const summary = await h.harness.behavior.runCli(["cpu", "--since", "2026-11-07T11:00:00Z", "--until", "2026-11-07T14:00:00Z", "--limit", "2", "--summary", "--json"], { threadId: "a" });
      expect(JSON.parse(summary.stdout!).data.hosts[0].records).toBeGreaterThan(3);
      expect((await h.harness.behavior.runCli(["cpu", "--until", "yesterday"], { threadId: "a" })).exitCode).toBe(1);
      expect((await h.harness.behavior.runCli(["cpu", "--since", "oops"], { threadId: "a" })).exitCode).toBe(1);
      expect((await h.harness.behavior.runCli(["cpu", "--cursor", "2026-11-07#1", "--summary"], { threadId: "a" })).exitCode).toBe(1);
      expect((await h.harness.behavior.runCli(["cpu", "--cursor", "2026-11-07#1"], { threadId: "a" })).exitCode).toBe(1);
    });
  });
});

// --- Disk hold: readings from every probe path, notices, reclaim outside the queue, the setting ---
describe("disk space of a machine", () => {
  const GB = 1e9;
  const healthy = (over: Partial<RawPresence> = {}): RawPresence => ({ idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8, ...over });
  async function machines(extra: Parameters<typeof setup>[4] = {}) {
    const h = await setup(undefined, undefined, undefined, undefined, extra);
    h.threads.set("remote-a", makeThreadResponse({ id: "remote-a", title: "Remote", environmentId: "env-r" }));
    h.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentId === "env-r" ? "host_example" : "local" }));
    h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", name: "Mac Example", status: "connected" })] as never);
    h.harness.sdk.stub("hosts.get", async ({ hostId }: { hostId: string }) => ({ ...makeHostResponse({ id: hostId, name: "Mac Example", status: "connected" }), connectMachineId: null, threadStorageRootPath: null }) as never);
    await h.configure({ remoteHosts: "host_example=2", gateSamples: 1, observerThreadId: "b" });
    const free = { local: 80 * GB, host_example: 80 * GB } as Record<string, number | null | undefined>;
    h.presence.mockImplementation(async hostId => healthy({ ...(free[hostId] === undefined ? {} : { diskFreeBytes: free[hostId] }) }));
    h.metrics.mockImplementation(async () => ({ memFreePct: 75, load1: 1, diskFreeBytes: free.local ?? null }));
    /** One sampler pass after the clocks moved on, until `done`. */
    const pass = async (done: () => Promise<boolean>) => { h.advance(20_000); h.advanceMono(20_000); await h.samplerPass(done); };
    const disk = async () => (await h.view()).disk ?? {};
    const texts = () => (h.send.mock.calls as unknown as { input: { text: string }[] }[][]).flatMap(call => call.flatMap(c => c.input.map(i => i.text)));
    return { h, free, pass, disk, texts, pinned: (threadId: string) => h.invoke("acquire", { threadId, pool: "heavy", job: "suite", estMs: 60000, targetHostId: "host_example" }, true) };
  }
  it("holds another machine from its probe reading, queues pinned work behind it, notifies once and lifts after the readings recover", async () => {
    const { h, free, pass, disk, texts, pinned } = await machines();
    await pass(async () => (await h.view()).gates.host_example?.latest?.passed === true);
    expect((await disk()).host_example).toMatchObject({ freeBytes: 80 * GB, minBytes: 20 * GB }); expect((await disk()).host_example.hold).toBeUndefined();
    free.host_example = 4.5 * GB;
    await pass(async () => (await disk()).host_example?.hold !== undefined);
    expect(await pinned("remote-a")).toMatchObject({ ok: true, data: { kind: "queued" } });
    await vi.waitFor(() => expect(texts().filter(t => t.includes("Disk space low"))).toHaveLength(1));
    expect(texts().find(t => t.includes("Disk space low"))).toContain("Mac Example (`host_example`) has 4.5 GB free, minimum 20.0 GB");
    await pass(async () => (await disk()).host_example?.freeBytes === 4.5 * GB && (await h.view()).gates.host_example!.latest!.at > 0);
    expect(texts().filter(t => t.includes("Disk space low"))).toHaveLength(1); // a repeat reading says nothing more
    expect((await h.view()).pools.find(p => p.hostId === "host_example")?.leases).toHaveLength(0);
    free.host_example = 60 * GB;
    await pass(async () => (await disk()).host_example?.hold === undefined);
    await vi.waitFor(async () => expect((await h.view()).pools.find(p => p.hostId === "host_example")?.leases).toHaveLength(1));
    expect(texts().filter(t => t.includes("Disk space recovered"))).toHaveLength(1);
    const events = ((await h.invoke("log", { limit: 100 })) as { data: { events: { type: string }[] } }).data.events.map(e => e.type);
    expect(events).toContain("disk-hold"); expect(events).toContain("disk-clear");
  });
  it("counts the reading of a probe that has no memory or load, on an away machine and on a present one", async () => {
    for (const idleSeconds of [0, 700]) {
      const { h, free, pass, disk } = await machines();
      h.presence.mockImplementation(async hostId => hostId === "local" ? healthy({ idleSeconds: 0 }) : healthy({ idleSeconds, memFreePct: null, load1: null, diskFreeBytes: free.host_example }));
      free.host_example = 3 * GB;
      await pass(async () => (await disk()).host_example?.hold !== undefined);
      free.host_example = 90 * GB;
      await pass(async () => (await disk()).host_example?.hold === undefined);
      expect((await disk()).host_example.freeBytes).toBe(90 * GB);
    }
  });
  it("holds this Mac from its own reading, and an unreadable disk changes nothing", async () => {
    const { h, free, pass, disk } = await machines();
    free.local = 2 * GB;
    await pass(async () => (await disk()).local?.hold !== undefined);
    expect(await h.request("a")).toMatchObject({ ok: true, data: { kind: "queued" } });
    expect((await h.harness.behavior.runCli(["status"], { threadId: "a" })).stdout).toContain("Disk space low · holding new heavy work · 2.0 GB free · minimum 20.0 GB");
    free.local = undefined; // the reading is gone: the hold stays, nothing is lifted
    await pass(async () => (await h.view()).gates.local?.latest?.at === Date.parse("2026-11-07T12:00:00Z") + 40_000);
    expect((await disk()).local.hold).toBeDefined();
    free.local = 50 * GB;
    await pass(async () => (await disk()).local?.hold === undefined);
    expect((await h.view()).pools[0].leases).toHaveLength(1);
  });
  it("turning the setting to 0 lifts every hold at once, with no notice, even when the probe fails", async () => {
    const { h, free, pass, disk, texts } = await machines();
    free.host_example = 2 * GB;
    await pass(async () => (await disk()).host_example?.hold !== undefined);
    await vi.waitFor(() => expect(texts().filter(t => t.includes("Disk space low"))).toHaveLength(1));
    h.presence.mockRejectedValue(new Error("probe failed"));
    await h.configure({ diskFreeMinGb: 0 });
    expect((await disk()).host_example?.hold).toBeUndefined();
    expect(texts().filter(t => t.includes("Disk space recovered"))).toHaveLength(0);
    expect((await disk()).host_example.minBytes).toBe(0);
  });
  it("persists a hold across a restart and sends no second notice", async () => {
    const { h, free, pass, disk, texts } = await machines();
    free.host_example = 2 * GB;
    await pass(async () => (await disk()).host_example?.hold !== undefined);
    await vi.waitFor(() => expect(texts().filter(t => t.includes("Disk space low"))).toHaveLength(1));
    const stored = stateSchema.parse(JSON.parse(await readFile(join(h.path, "state.json"), "utf8")));
    expect(stored.hosts.host_example.diskHold).toMatchObject({ freeBytes: 2 * GB });
    const calls = h.send.mock.calls.length;
    const again = await setup(h.path);
    again.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
    await again.configure({ remoteHosts: "host_example=2", gateSamples: 1 });
    expect((await again.view()).disk?.host_example?.hold).toBeDefined();
    expect(h.send.mock.calls.length).toBe(calls); expect(again.send.mock.calls).toHaveLength(0);
  });
  it("shows and validates the setting like the other thresholds", async () => {
    const h = await setup();
    expect(await h.invoke("config", { operation: "get", key: "diskFreeMinGb" })).toMatchObject({ ok: true, data: { value: 20, default: 20, max: 10000, set: false } });
    expect(await h.invoke("config", { operation: "set", key: "diskFreeMinGb", value: 50 })).toMatchObject({ ok: true, data: { value: 50, set: true } });
    expect(await h.invoke("config", { operation: "set", key: "diskFreeMinGb", value: 0 })).toMatchObject({ ok: true, data: { value: 0 } });
    for (const bad of [-1, 10001, 2.5]) expect(await h.invoke("config", { operation: "set", key: "diskFreeMinGb", value: bad })).toMatchObject({ ok: false });
    expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { values: { diskFreeMinGb: 0 }, defaults: { diskFreeMinGb: 20 }, maxima: { diskFreeMinGb: 10000 } } });
    const cli = await h.harness.behavior.runCli(["config", "set", "diskFreeMinGb", "30", "--json"], { threadId: "a" });
    expect(JSON.parse(cli.stdout!)).toMatchObject({ ok: true, data: { value: 30 } });
  });
});

describe("the disk minimum as a native setting", () => {
  const key = "diskFreeMinGb";
  const read = async (h: Awaited<ReturnType<typeof setup>>) => JSON.parse((await h.harness.behavior.runCli(["config", "get", key, "--json"])).stdout ?? "");
  it("is a bb setting: `bb plugin config` writes reach the CLI and the page, the CLI and the page write the same value, and the config file never carries it", async () => {
    const h = await setup();
    expect(await read(h)).toEqual({ ok: true, data: { key, value: 20, default: 20, max: 10000, set: false } });
    await h.harness.behavior.setSettings({ [key]: 40 });
    expect(await read(h)).toEqual({ ok: true, data: { key, value: 40, default: 20, max: 10000, set: true } });
    expect(await h.invoke("settingsRead", {})).toMatchObject({ ok: true, data: { values: { [key]: 40 }, setKeys: [key] } });
    expect((await h.harness.behavior.runCli(["config", "set", key, "30"])).exitCode).toBe(0);
    expect(await h.invoke("settingsWrite", { values: { loadMax: 7 } })).toMatchObject({ ok: true }); // another key's write leaves it alone
    expect(await read(h)).toMatchObject({ data: { value: 30, set: true } });
    expect(JSON.parse(await readFile(join(h.path, "config.json"), "utf8")).values).not.toHaveProperty(key); // an older build parses that file strictly
    expect((await h.harness.behavior.runCli(["config", "unset", key])).exitCode).toBe(0);
    expect(await read(h)).toMatchObject({ data: { value: 20, set: false } });
    await expect(h.harness.behavior.setSettings({ [key]: 10001 })).rejects.toThrow();
  });
  it("turning it off through the bb setting lifts a hold at once, like a write through the CLI", async () => {
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { reclaimDisk: async () => ({ result: "nothing", removed: 0, freedBytes: 0 }) } });
    h.metrics.mockResolvedValue({ memFreePct: 75, load1: 1, diskFreeBytes: 2e9 });
    await h.samplerPass(async () => (await h.view()).disk?.local?.hold !== undefined);
    await h.harness.behavior.setSettings({ [key]: 0 });
    await vi.waitFor(async () => expect((await h.view()).disk?.local?.hold).toBeUndefined());
  });
  it("still reads a value an earlier config file carried, and does not reject that file", async () => {
    const h = await setup(undefined, undefined, { [key]: 35 });
    expect(await read(h)).toMatchObject({ ok: true, data: { value: 35, set: true } });
    await h.harness.behavior.setSettings({ [key]: 45 });
    expect(await read(h)).toMatchObject({ data: { value: 45 } }); // the bb setting wins
  });
});

describe("a full disk and a failing memory probe", () => {
  const GB = 1e9;
  it("starts the reclaim from a fresh low reading although the state and audit writes fail with ENOSPC until space is freed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slots-full-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
    class FullStore extends DiskStore {
      full = false;
      private check() { if (this.full) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); }
      override async save(text: string) { this.check(); return super.save(text); }
      override async audit(event: Parameters<DiskStore["audit"]>[0]) { this.check(); return super.audit(event); }
    }
    const store = new FullStore(dir);
    const reclaimDisk = vi.fn(async () => { store.full = false; return { result: "ok" as const, removed: 3, freedBytes: 9 * GB }; });
    const h = await setup(dir, undefined, undefined, undefined, { runtime: { store, reclaimDisk } });
    await h.request("a"); // the first use of the store: it works
    store.full = true;
    h.metrics.mockResolvedValue({ memFreePct: 75, load1: 1, diskFreeBytes: 2 * GB });
    h.advance(20_000); h.advanceMono(20_000);
    const service = h.harness.behavior.runService("sampler");
    try { await vi.waitFor(() => expect(reclaimDisk).toHaveBeenCalledWith("local", { minFreeBytes: 20 * GB }, expect.anything())); }
    finally { service.controller.abort(); await service.done; }
    expect(reclaimDisk).toHaveBeenCalledTimes(1);
    // space is back: the next pass stores the hold and the result of the reclaim, and the sampler never stopped
    h.advance(20_000); h.advanceMono(20_000);
    await h.samplerPass(async () => (await h.view()).disk?.local?.hold !== undefined);
    const events = ((await h.invoke("log", { limit: 100 })) as { data: { events: { type: string; outcome?: string }[] } }).data.events;
    expect(events.filter(e => e.type === "disk-reclaim").map(e => e.outcome)).toEqual(["ok"]);
    expect(reclaimDisk).toHaveBeenCalledTimes(1); // one per ten minutes
  });
  it("sends the low-space and the recovery notice once each although the audit append fails with ENOSPC after the state was saved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "slots-audit-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
    class AuditFullStore extends DiskStore {
      auditFull = false;
      override async audit(event: Parameters<DiskStore["audit"]>[0]) { if (this.auditFull) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); return super.audit(event); }
    }
    const store = new AuditFullStore(dir);
    const h = await setup(dir, undefined, undefined, undefined, { runtime: { store, reclaimDisk: async () => ({ result: "nothing", removed: 0, freedBytes: 0 }) } });
    await h.configure({ observerThreadId: "b", gateSamples: 1 });
    const texts = () => (h.send.mock.calls as unknown as { input: { text: string }[] }[][]).flatMap(call => call.flatMap(c => c.input.map(i => i.text)));
    const count = (needle: string) => texts().filter(t => t.includes(needle)).length;
    const pass = async (done: () => Promise<boolean>) => { h.advance(20_000); h.advanceMono(20_000); await h.samplerPass(done); };
    store.auditFull = true;
    h.metrics.mockResolvedValue({ memFreePct: 75, load1: 1, diskFreeBytes: 2 * GB });
    await pass(async () => JSON.parse(await readFile(join(dir, "state.json"), "utf8")).hosts?.local?.diskHold !== undefined); // the state was saved
    await vi.waitFor(() => expect(count("Disk space low")).toBe(1));
    await pass(async () => true); expect(count("Disk space low")).toBe(1); // a later sample sees the committed hold and sends nothing more
    h.metrics.mockResolvedValue({ memFreePct: 75, load1: 1, diskFreeBytes: 60 * GB });
    await pass(async () => JSON.parse(await readFile(join(dir, "state.json"), "utf8")).hosts?.local?.diskHold === undefined);
    await vi.waitFor(() => expect(count("Disk space recovered")).toBe(1));
    await pass(async () => true); expect(count("Disk space recovered")).toBe(1);
  });
  it("keeps the disk hold, the notice and the reclaim when the memory reading fails", async () => {
    let free: number | null = 2 * GB;
    const reclaimDisk = vi.fn(async () => ({ result: "nothing" as const, removed: 0, freedBytes: 0 }));
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { diskFree: async () => free, reclaimDisk } });
    await h.configure({ observerThreadId: "b" });
    h.metrics.mockRejectedValue(new Error("memory_pressure failed"));
    await h.samplerPass(async () => (await h.view()).disk?.local?.hold !== undefined);
    expect((await h.view()).disk!.local).toMatchObject({ freeBytes: 2 * GB, hold: expect.anything() });
    await vi.waitFor(() => expect(reclaimDisk).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "b", input: [expect.objectContaining({ text: expect.stringContaining("Disk space low") })] })));
    // an unreadable disk on top of a failing memory probe changes nothing
    free = null; h.advance(20_000); h.advanceMono(20_000);
    await h.samplerPass(async () => (await h.view()).gates.local!.latest!.at === Date.parse("2026-11-07T12:00:00Z") + 20_000);
    expect((await h.view()).disk!.local.hold).toBeDefined();
  });
});

describe("the order of one sampler pass", () => {
  const GB = 1e9;
  type Probe = { disk?: number; load?: number; away?: boolean; gate?: Promise<void> };
  async function pair(capacities = "host_example=2,host_second=2") {
    const h = await setup();
    for (const [id, env] of [["remote-a", "env-r"], ["remote-b", "env-s"], ["remote-c", "env-s"]]) h.threads.set(id, makeThreadResponse({ id, title: id, environmentId: env }));
    h.harness.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({ hostId: environmentId === "env-r" ? "host_example" : environmentId === "env-s" ? "host_second" : "local" }));
    h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" }), makeHostResponse({ id: "host_second", status: "connected" })] as never);
    await h.configure({ remoteHosts: capacities, gateSamples: 1, heartbeatIntervalMinutes: 1, leaseTtlMinutes: 2 });
    const probes: Record<string, Probe> = { local: { disk: 80 * GB }, host_example: { disk: 80 * GB }, host_second: { disk: 80 * GB } };
    h.presence.mockImplementation(async hostId => {
      const p = probes[hostId]; await p.gate;
      return { idleSeconds: p.away ? 700 : 0, displayAsleep: false, media: [], memFreePct: 75, load1: p.load ?? 1, cores: 8, ...(p.disk === undefined ? {} : { diskFreeBytes: p.disk }) };
    });
    const pass = async (done: () => Promise<boolean>, ms = 20_000) => { h.advance(ms); h.advanceMono(ms); await h.samplerPass(done); };
    const second = async () => (await h.view()).pools.find(p => p.hostId === "host_second" && p.pool === "heavy")!;
    const pinned = (threadId: string) => h.invoke("acquire", { threadId, pool: "heavy", job: "suite", estMs: 60000, targetHostId: "host_second" }, true);
    return { h, probes, pass, second, pinned };
  }
  it("a machine whose disk recovers in a probe that reports high load gets nothing, although an earlier machine of the pass was sampled first", async () => {
    const { h, probes, pass, second, pinned } = await pair();
    probes.host_second.disk = 3 * GB;
    await pass(async () => (await h.view()).disk?.host_second?.hold !== undefined);
    expect(await pinned("remote-b")).toMatchObject({ ok: true, data: { kind: "queued" } });
    // the disk is fine again but the probe reports a load far over the limit: the old healthy load reading must not admit the request
    Object.assign(probes.host_second, { disk: 60 * GB, load: 100 });
    await pass(async () => (await h.view()).disk?.host_second?.hold === undefined && (await h.view()).gates.host_second!.latest!.load1 === 100);
    expect((await second()).leases).toHaveLength(0); expect((await second()).queue).toHaveLength(1);
    probes.host_second.load = 1;
    await pass(async () => (await second()).leases.length === 1);
    expect((await second()).queue).toHaveLength(0);
  });
  it("a low disk reading is applied the moment its probe answers: while a peer is still pending, a new lease and a new use on an existing lease are both refused on that machine", async () => {
    const { h, probes, pass } = await pair();
    await pass(async () => (await h.view()).gates.host_second?.latest != null);
    const pinnedTo = (threadId: string) => h.invoke("acquire", { threadId, pool: "heavy", job: "suite", estMs: 60000, targetHostId: "host_example" }, true);
    expect(await pinnedTo("remote-a")).toMatchObject({ ok: true, data: { kind: "leased", lease: { hostId: "host_example" } } }); // an existing lease there
    let release!: () => void; probes.host_second.gate = new Promise<void>(resolve => { release = resolve; });
    probes.host_example.disk = 2 * GB;
    h.advance(20_000); h.advanceMono(20_000);
    const service = h.harness.behavior.runService("sampler");
    try {
      // host_example answered with a low disk; host_second has not: nothing waits for the common pass
      await vi.waitFor(async () => expect((await h.view()).disk?.host_example?.hold).toBeDefined());
      expect(await pinnedTo("remote-a")).toMatchObject({ ok: true, data: { kind: "busy" } });   // a new use of the existing lease
      expect(await pinnedTo("remote-c")).toMatchObject({ ok: true, data: { kind: "queued" } }); // a new lease
      expect((await h.view()).pools.find(p => p.hostId === "host_example" && p.pool === "heavy")!.leases).toHaveLength(1);
    } finally { release(); service.controller.abort(); await service.done; }
  });
  it("a request queued only because the slot is busy until this pass is not granted when the peer reports its first low disk reading in that pass, and starts once the disk recovers", async () => {
    const { h, probes, pass, second, pinned } = await pair("host_example=2,host_second=1");
    await pass(async () => (await h.view()).gates.host_second?.latest?.passed === true); // a passing gate on the second machine
    const first = await pinned("remote-b"); expect(first).toMatchObject({ ok: true, data: { kind: "leased" } });
    const waiting = await pinned("remote-c"); expect(waiting).toMatchObject({ ok: true, data: { kind: "queued" } });
    h.advance(30_000); h.advanceMono(30_000);
    expect(await h.invoke("heartbeatUse", { threadId: "remote-c", useId: (waiting as { data: { useId: string } }).data.useId })).toMatchObject({ ok: true });
    // the first use expires at the tick of the next pass, which frees the slot; the same probe reports the first low reading of the second machine, after the first machine's
    probes.host_second.disk = 2 * GB;
    await pass(async () => (await h.view()).disk?.host_second?.hold !== undefined, 30_000);
    expect((await second()).leases).toHaveLength(0); expect((await second()).queue.map(r => r.threadId)).toEqual(["remote-c"]);
    probes.host_second.disk = 60 * GB;
    await pass(async () => (await second()).leases.length === 1);
    expect((await second()).leases[0].holderThreadId).toBe("remote-c");
  });
  it("an early pass of an away machine grants nothing on a peer whose probe has not answered, and the peer's first low disk reading then holds it", async () => {
    const { h, probes, pass, second, pinned } = await pair("host_example=2,host_second=1");
    await pass(async () => (await h.view()).gates.host_second?.latest != null);
    expect(await pinned("remote-b")).toMatchObject({ ok: true, data: { kind: "leased" } });  // fills the single slot
    const waiting = await pinned("remote-c"); expect(waiting).toMatchObject({ ok: true, data: { kind: "queued" } });
    // half a minute on, the waiting caller renews its use (as slots-run does while it waits); the first use is not renewed and expires at the next tick
    h.advance(30_000); h.advanceMono(30_000);
    expect(await h.invoke("heartbeatUse", { threadId: "remote-c", useId: (waiting as { data: { useId: string } }).data.useId })).toMatchObject({ ok: true });
    // another half minute on: the first use has expired by the next tick and the reading of the peer is at the edge of its minute
    probes.host_example.away = true;
    let answer!: () => void; probes.host_second.gate = new Promise<void>(resolve => { answer = resolve; });
    probes.host_second.disk = 2 * GB;
    h.advance(30_000); h.advanceMono(30_000);
    const before = (await h.view()).gates.host_example!.latest!.at;
    const service = h.harness.behavior.runService("sampler");
    try {
      await vi.waitFor(async () => expect((await h.view()).gates.host_example!.latest!.at).toBeGreaterThan(before)); // the early pass of host_example is done; host_second has not answered
      expect((await second()).leases.map(l => l.holderThreadId)).toEqual([]);
      expect((await second()).queue.map(r => r.threadId)).toEqual(["remote-c"]);
      answer();
      await vi.waitFor(async () => expect((await h.view()).disk?.host_second?.hold).toBeDefined());
      expect((await second()).leases).toHaveLength(0); expect((await second()).queue).toHaveLength(1);
    } finally { answer(); service.controller.abort(); await service.done; }
  });
});

describe("reclaiming disk space on a held machine", () => {
  const GB = 1e9;
  async function held(reclaimDisk: NonNullable<NonNullable<Parameters<typeof register>[1]>["reclaimDisk"]>) {
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { reclaimDisk } });
    h.metrics.mockResolvedValue({ memFreePct: 75, load1: 1, diskFreeBytes: 3 * GB });
    h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
    await h.configure({ remoteHosts: "host_example=2" });
    h.presence.mockImplementation(async hostId => ({ idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8, ...(hostId === "host_example" ? { diskFreeBytes: 90 * GB } : { diskFreeBytes: 3 * GB }) }));
    const pass = async () => { h.advance(20_000); h.advanceMono(20_000); await h.samplerPass(async () => true); };
    const events = async () => ((await h.invoke("log", { limit: 100 })) as { data: { events: { type: string; outcome?: string; files?: number; bytes?: number; hostId?: string }[] } }).data.events.filter(e => e.type === "disk-reclaim");
    return { h, pass, events };
  }
  it("asks a held machine once per ten minutes, records a validated result, and never blocks other work while it waits", async () => {
    let release!: (value: { result: "ok"; removed: number; freedBytes: number }) => void;
    const reclaimDisk = vi.fn(() => new Promise<{ result: "ok"; removed: number; freedBytes: number }>(resolve => { release = resolve; }));
    const { h, pass, events } = await held(reclaimDisk);
    await pass();
    await vi.waitFor(() => expect(reclaimDisk).toHaveBeenCalledTimes(1));
    expect(reclaimDisk).toHaveBeenCalledWith("local", { minFreeBytes: 20 * GB }, expect.anything());
    // the call is pending: the queue still serves everything, and another machine's probe is applied meanwhile
    await pass(); await h.request("a"); expect((await h.view()).disk?.host_example?.freeBytes).toBe(90 * GB);
    expect(reclaimDisk).toHaveBeenCalledTimes(1);
    release({ result: "ok", removed: 2, freedBytes: 5 * GB });
    await vi.waitFor(async () => expect(await events()).toMatchObject([{ outcome: "ok", files: 2, bytes: 5 * GB, hostId: "local" }]));
    await pass(); expect(reclaimDisk).toHaveBeenCalledTimes(1); // under ten minutes since the attempt
    h.advance(10 * 60_000); await pass();
    await vi.waitFor(() => expect(reclaimDisk).toHaveBeenCalledTimes(2));
  });
  it("after a successful reclaim the readings recover: the hold persists for the required good readings, then the queued heavy request starts", async () => {
    let free = 3 * GB;
    const reclaimDisk = vi.fn(async () => { free = 60 * GB; return { result: "ok" as const, removed: 4, freedBytes: 57 * GB }; });
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { reclaimDisk } });
    h.metrics.mockImplementation(async () => ({ memFreePct: 75, load1: 1, diskFreeBytes: free }));
    const pass = async (done: () => Promise<boolean>) => { h.advance(20_000); h.advanceMono(20_000); await h.samplerPass(done); };
    await h.request("a");
    await pass(async () => (await h.view()).disk?.local?.hold !== undefined);
    await vi.waitFor(() => expect(reclaimDisk).toHaveBeenCalledTimes(1));
    const hold = async () => (await h.view()).disk!.local;
    // gateSamples is 2: one good reading leaves the hold in place and the request waiting
    await pass(async () => (await hold()).freeBytes === 60 * GB);
    expect((await hold()).hold).toBeDefined(); expect((await h.view()).pools[0].leases).toHaveLength(0); expect((await h.view()).pools[0].queue).toHaveLength(1);
    await pass(async () => (await hold()).hold === undefined);
    await vi.waitFor(async () => expect((await h.view()).pools[0].leases.map(l => l.holderThreadId)).toEqual(["a"]));
    expect(reclaimDisk).toHaveBeenCalledTimes(1); // no second attempt for a recovered machine
  });
  it("calls the production path: the host method with only the number, the fixed bundled cleaner on the real work folder, and the machine recovers", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-prod-"))); cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const work = join(dir, ".bb-slots", "work"), shim = join(dir, "shim"), old = join(work, "0123456789abcdef");
    await mkdir(old, { recursive: true }); await mkdir(shim);
    const t = Date.now() / 1000 - 9 * 86400; await utimes(old, t, t);
    // df reports 1 MB free while the old mirror is there and 80 GB once it is gone
    await writeFile(join(shim, "df"), `#!/bin/sh\nif [ -d "${old}" ]; then free=1000; else free=80000000; fi\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/x 1000000000 1 $free 1% /"\n`); await chmod(join(shim, "df"), 0o755);
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
    Object.assign(process.env, { HOME: dir, PATH: `${shim}:${process.env.PATH}` });
    cleanups.push(async () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
    const hostEntry = (await import("./host.js")).default as unknown as { handlers: Record<string, (input: unknown) => Promise<unknown>> };
    const calls: { method: string; input: unknown; hostId: string }[] = [];
    const callHostRpc = vi.fn(async (call: { method: string; input: unknown; hostId: string }) => { calls.push(call); return hostEntry.handlers[call.method](call.input); });
    const h = await setup(undefined, undefined, undefined, undefined, { callHostRpc });
    h.metrics.mockImplementation(async () => ({ memFreePct: 75, load1: 1, diskFreeBytes: existsSync(old) ? 1_000_000 : 80 * GB }));
    const pass = async (done: () => Promise<boolean>) => { h.advance(20_000); h.advanceMono(20_000); await h.samplerPass(done); };
    await h.request("a");
    await pass(async () => (await h.view()).disk?.local?.hold !== undefined);
    await vi.waitFor(() => expect(calls.filter(c => c.method === "reclaimDisk")).toHaveLength(1));
    const { method, input, hostId } = calls.find(c => c.method === "reclaimDisk")!; expect({ method, input, hostId }).toEqual({ method: "reclaimDisk", input: { minFreeBytes: 20 * GB }, hostId: "local" }); // nothing but the number
    await vi.waitFor(() => expect(existsSync(old)).toBe(false)); // the bundled cleaner removed the old mirror
    const events = async () => ((await h.invoke("log", { limit: 100 })) as { data: { events: { type: string; outcome?: string; files?: number }[] } }).data.events.filter(e => e.type === "disk-reclaim");
    await vi.waitFor(async () => expect(await events()).toMatchObject([{ outcome: "ok", files: 1 }]));
    await pass(async () => (await h.view()).disk?.local?.freeBytes === 80 * GB);
    await pass(async () => (await h.view()).disk?.local?.hold === undefined);
    await vi.waitFor(async () => expect((await h.view()).pools[0].leases.map(l => l.holderThreadId)).toEqual(["a"]));
  });
  it("stops reclaiming on a machine that was removed from remoteHosts, although its stored hold remains", async () => {
    const reclaimDisk = vi.fn(async () => ({ result: "nothing" as const, removed: 0, freedBytes: 0 }));
    const h = await setup(undefined, undefined, undefined, undefined, { runtime: { reclaimDisk } });
    h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: "host_example", status: "connected" })] as never);
    await h.configure({ remoteHosts: "host_example=2" });
    h.presence.mockImplementation(async hostId => ({ idleSeconds: 0, displayAsleep: false, media: [], memFreePct: 75, load1: 1, cores: 8, diskFreeBytes: hostId === "host_example" ? 3 * GB : 80 * GB }));
    const pass = async (done: () => Promise<boolean>) => { h.advance(20_000); h.advanceMono(20_000); await h.samplerPass(done); };
    await pass(async () => (await h.view()).disk?.host_example?.hold !== undefined);
    await vi.waitFor(() => expect(reclaimDisk).toHaveBeenCalledTimes(1));
    await h.configure({ remoteHosts: "" });
    expect(JSON.parse(await readFile(join(h.path, "state.json"), "utf8")).hosts.host_example.diskHold).toBeDefined(); // the hold is still stored
    for (let i = 0; i < 3; i++) { h.advance(11 * 60_000); h.advanceMono(11 * 60_000); await h.samplerPass(async () => true); await h.request("a"); }
    expect(reclaimDisk).toHaveBeenCalledTimes(1);
  });
  it("writes the free space before and after into the record of a reclaim that cleared the Go cache, and no such numbers otherwise", async () => {
    const answers = [{ result: "ok" as const, removed: 0, freedBytes: 41 * GB, freeBefore: 12 * GB, freeAfter: 53 * GB }, { result: "ok" as const, removed: 2, freedBytes: 5 * GB }];
    const reclaimDisk = vi.fn(async () => answers.shift()!);
    const { h, pass } = await held(reclaimDisk);
    const reasons = async () => ((await h.invoke("log", { limit: 100 })) as { data: { events: { type: string; reason?: string }[] } }).data.events.filter(e => e.type === "disk-reclaim").map(e => e.reason);
    await pass(); await vi.waitFor(async () => expect(await reasons()).toHaveLength(1));
    h.advance(10 * 60_000); await pass();
    await vi.waitFor(async () => expect(await reasons()).toEqual([
      "reclaim ok: Go build cache cleared, 0 mirror(s) removed, 41.0 GB freed (12.0 GB free before, 53.0 GB after)",
      "reclaim ok: 2 mirror(s) removed, 5.0 GB freed",
    ]));
  });
  it("validates what the machine answers and records an older entry once per hold", async () => {
    const answers: unknown[] = [{ result: "ok", removed: -3, freedBytes: 1 }, { result: "deleted-everything", removed: 1, freedBytes: 1 }, "nonsense", Object.assign(new Error("no method"), { code: "unknown_method" }), Object.assign(new Error("no method"), { code: "unknown_method" })];
    const reclaimDisk = vi.fn(async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next as never; });
    const { h, pass, events } = await held(reclaimDisk);
    for (let i = 0; i < 5; i++) { await pass(); await vi.waitFor(() => expect(reclaimDisk).toHaveBeenCalledTimes(i + 1)); await vi.waitFor(async () => expect((await events()).length).toBe(Math.min(i + 1, 4))); h.advance(10 * 60_000); }
    expect((await events()).map(e => e.outcome)).toEqual(["failed", "failed", "failed", "unavailable"]);
  });
  it("runs no reclaim while the threshold is off or no machine is held", async () => {
    const reclaimDisk = vi.fn(async () => ({ result: "nothing" as const, removed: 0, freedBytes: 0 }));
    const { h, pass } = await held(reclaimDisk);
    await h.configure({ diskFreeMinGb: 0 }); await pass(); await pass();
    expect(reclaimDisk).not.toHaveBeenCalled();
  });
});

describe("mirrorRecover (bb slots mirror recover)", () => {
  const HOST = "host_example", KEY = "0123456789abcdef";
  const listed = { result: "list" as const, total: 0, markers: [] };
  async function withRemote(runtime: NonNullable<Parameters<typeof register>[1]>, extra: Parameters<typeof setup>[4] = {}) {
    const h = await setup(undefined, undefined, undefined, undefined, { runtime, ...extra });
    h.harness.sdk.stub("hosts.list", async () => [makeHostResponse({ id: "local" }), makeHostResponse({ id: HOST, status: "connected" })] as never);
    await h.configure({ remoteHosts: `${HOST}=2` });
    return h;
  }
  it("passes only the mode and a validated key to the machine asked for, this one or one of remoteHosts", async () => {
    const mirrorRecover = vi.fn<NonNullable<import("./server.js").Runtime["mirrorRecover"]>>(async () => listed);
    const h = await withRemote({ mirrorRecover });
    for (const hostId of ["local", HOST]) expect(await h.invoke("mirrorRecover", { hostId, mode: "list" })).toEqual({ ok: true, data: listed });
    await h.invoke("mirrorRecover", { hostId: HOST, mode: "plan", key: KEY }); await h.invoke("mirrorRecover", { hostId: HOST, mode: "apply", key: `${KEY}-git` });
    expect(mirrorRecover.mock.calls.map(c => [c[0], c[1]])).toEqual([["local", { mode: "list" }], [HOST, { mode: "list" }], [HOST, { mode: "plan", key: KEY }], [HOST, { mode: "apply", key: `${KEY}-git` }]]);
  });
  it.each([
    [{ hostId: HOST, mode: "plan" }], [{ hostId: HOST, mode: "apply" }], [{ hostId: HOST, mode: "list", key: KEY }], [{ hostId: HOST, mode: "apply", key: "../etc" }],
    [{ hostId: HOST, mode: "apply", key: `${KEY}0` }], [{ hostId: HOST, mode: "apply", key: KEY.toUpperCase() }], [{ hostId: HOST, mode: "wipe", key: KEY }], [{ mode: "list" }], [{ hostId: HOST, mode: "list", extra: 1 }],
  ])("refuses the request %j before any machine is asked", async raw => {
    const mirrorRecover = vi.fn(async () => listed); const h = await withRemote({ mirrorRecover });
    expect(await h.invoke("mirrorRecover", raw)).toMatchObject({ ok: false, error: { code: "invalid-input" } }); expect(mirrorRecover).not.toHaveBeenCalled();
  });
  it("refuses a machine that is neither this one nor in remoteHosts, as orphans --host does", async () => {
    const mirrorRecover = vi.fn(async () => listed); const h = await withRemote({ mirrorRecover });
    expect(await h.invoke("mirrorRecover", { hostId: "host_other", mode: "list" })).toEqual({ ok: false, error: { code: "invalid-input", message: "unknown-host" } });
    expect(await h.invoke("orphansRefresh", { hostId: "host_other" })).toEqual({ ok: false, error: { code: "invalid-input", message: "unknown-host" } });
    expect(mirrorRecover).not.toHaveBeenCalled();
  });
  it("answers one line for a machine with an older Slots, a timeout (with the partial-folder words for apply) and an unreachable machine", async () => {
    const fail = (error: unknown) => withRemote({ mirrorRecover: async () => { throw error; } });
    const old = await (await fail(RpcCallError.from({ code: "unknown_method", message: "Unknown method mirrorRecover" }))).invoke("mirrorRecover", { hostId: HOST, mode: "list" });
    expect(old).toMatchObject({ ok: false, error: { code: "unknown_method" } }); expect((old as { error: { message: string } }).error.message).toContain("older Slots");
    const slow = Object.assign(new Error("the call timed out"), { code: "timeout" });
    const apply = await (await fail(slow)).invoke("mirrorRecover", { hostId: HOST, mode: "apply", key: KEY });
    expect(apply).toMatchObject({ ok: false, error: { code: "timeout" } }); expect((apply as { error: { message: string } }).error.message).toContain("`PARTIAL`"); expect((apply as { error: { message: string } }).error.message).toContain("markers may be partly removed");
    const plan = await (await fail(slow)).invoke("mirrorRecover", { hostId: HOST, mode: "plan", key: KEY });
    expect((plan as { error: { message: string } }).error.message).toBe("timed out; nothing was changed; run again");
    expect(await (await fail(new Error("socket closed"))).invoke("mirrorRecover", { hostId: HOST, mode: "list" })).toMatchObject({ ok: false, error: { code: "unreachable" } });
    const lost = await (await fail(new Error("socket closed"))).invoke("mirrorRecover", { hostId: HOST, mode: "apply", key: KEY }) as { ok: false; error: { code: string; message: string } };
    expect(lost.error.code).toBe("unreachable"); expect(lost.error.message).toContain("outcome unconfirmed"); expect(lost.error.message).toContain("partly or fully removed"); expect(lost.error.message).toContain("(plan)"); expect(lost.error.message).not.toContain("nothing was changed");
    const planLost = await (await fail(new Error("socket closed"))).invoke("mirrorRecover", { hostId: HOST, mode: "plan", key: KEY }) as { error: { message: string } };
    expect(planLost.error.message).toContain("nothing was changed");
  });
  it("is not an agent tool, for an ordinary thread or for the observer", async () => {
    for (const settings of [undefined, { observerThreadId: "a" }]) {
      const h = await setup(undefined, undefined, settings as never);
      const names = (await h.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ project: { id: "proj_example" }, thread: { id: "a" } }))).tools.map(t => t.name);
      expect(names).not.toContain("slots_mirrorRecover"); expect(names).toContain("slots_status");
      await expect(h.harness.behavior.callAgentTool("slots_mirrorRecover", { hostId: "local", mode: "list" })).rejects.toThrow();
    }
  });
  it("goes through the host entry of the machine with the fixed method and the real helper (a list and a refused apply on a fake home)", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "slots-recover-e2e-"))); cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const work = join(dir, ".bb-slots", "work"); await mkdir(join(work, KEY), { recursive: true }); await writeFile(join(work, `${KEY}.unreturned.abc`), "attempt=term_abcdefghij\n");
    const saved = { HOME: process.env.HOME }; process.env.HOME = dir;
    cleanups.push(async () => { process.env.HOME = saved.HOME; });
    const hostEntry = (await import("./host.js")).default as unknown as { handlers: Record<string, (input: unknown) => Promise<unknown>> };
    const calls: { method: string; input: unknown; hostId: string }[] = [];
    const callHostRpc = vi.fn(async (call: { method: string; input: unknown; hostId: string }) => { calls.push(call); return hostEntry.handlers[call.method]!(call.input); });
    const h = await setup(undefined, undefined, undefined, undefined, { callHostRpc });
    const list = await h.invoke("mirrorRecover", { hostId: "local", mode: "list" });
    expect(list).toMatchObject({ ok: true, data: { result: "list", total: 1, markers: [{ key: KEY, nonce: "abc", state: "missing", blocksRuns: true }] } });
    const plan = await h.invoke("mirrorRecover", { hostId: "local", mode: "plan", key: KEY });
    expect(plan).toMatchObject({ ok: true, data: { result: "refused", code: "no-baseline" } });
    expect(calls.map(c => [c.method, c.input, c.hostId])).toEqual([["mirrorRecover", { mode: "list" }, "local"], ["mirrorRecover", { mode: "plan", key: KEY }, "local"]]);
  });
});

describe("Work Board observer", () => {
  const tracker = { id: "tracker_example", name: "Example tracker", url: "/example" };
  const installManager = (h: Awaited<ReturnType<typeof setup>>, current: () => string | null) => {
    h.harness.sdk.stub("plugins.callRpc", async () => current() ? { status: "assigned", tracker, manager: { threadId: current() } } : { status: "unavailable", reason: "manager_not_set", tracker });
  };
  const configuredTools = async (h: Awaited<ReturnType<typeof setup>>, id: string) => (await h.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({ project: { id: "proj_example" }, thread: { id } }))).tools.map(t => t.name);

  it("routes ordinary and verified watcher notices to the latest manager without a sampler refresh", async () => {
    const cwd = await realpath(process.cwd());
    const h: Awaited<ReturnType<typeof setup>> = await setup(undefined, undefined, { watchWindowSeconds: 60, observerEvents: "revoke,unleased-load" }, {
      sample: async () => { const startAt = h.runtime.now(); h.advance(30_000); return { startAt, endAt: h.runtime.now(), valid: true, unknownCores: 0, perPid: [{ cwd, cores: 30 }], cwdChanged: [], stats: { psMs: 0, lsofMs: 0, lsofCalls: 0, cacheSize: 0 } }; },
    });
    let manager = "b"; installManager(h, () => manager);
    await h.configure({ observerProjectId: "proj_example" });
    const lease = await h.grant("child"); h.send.mockClear();
    await h.invoke("revoke", { leaseId: lease.id, reason: "test" });
    expect((await h.view()).deliveries).toEqual(expect.arrayContaining([expect.objectContaining({ delivery: { event: "revoke", recipient: "b", via: "general-observer", result: "sent" } })]));
    manager = "a"; h.send.mockClear();
    h.harness.sdk.stub("threads.list", async () => [h.threads.get("child")!]);
    h.harness.sdk.stub("environments.get", async () => ({ hostId: "local", status: "ready", path: cwd }) as never);
    const service = h.harness.behavior.runService("watcher");
    try { await vi.waitFor(async () => expect((await h.view()).deliveries).toEqual(expect.arrayContaining([expect.objectContaining({ delivery: { event: "unleased-load", recipient: "a", via: "general-observer", result: "sent" } })]))); }
    finally { service.controller.abort(); await service.done; }
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({ threadId: "a" }));
  });

  it("deduplicates a manager who is also the participant and keeps explicit routes and disabled filters", async () => {
    const h = await setup(); let manager = "a"; installManager(h, () => manager);
    await h.configure({ observerProjectId: "proj_example", observerEvents: "revoke" });
    const lease = await h.grant("a"); h.send.mockClear();
    await h.invoke("revoke", { leaseId: lease.id, reason: "test" });
    expect((h.send.mock.calls as unknown as [{ threadId: string }][]).filter(([call]) => call.threadId === "a")).toHaveLength(1);
    expect((await h.view()).deliveries ?? []).toHaveLength(0);
    manager = "b";
    await h.configure({ observerEventThreads: "revoke=a" });
    const next = await h.grant("child"); h.send.mockClear();
    await h.invoke("revoke", { leaseId: next.id, reason: "test" });
    expect((await h.view()).deliveries).toEqual(expect.arrayContaining([expect.objectContaining({ delivery: expect.objectContaining({ recipient: "a", via: "event-setting" }) })]));
    await h.configure({ observerEvents: "" });
    const last = await h.grant("child"); h.send.mockClear();
    await h.invoke("revoke", { leaseId: last.id, reason: "test" });
    expect((h.send.mock.calls as unknown as [{ threadId: string }][]).some(([call]) => call.threadId === "a" || call.threadId === "b")).toBe(false);
  });

  it("moves tools at refresh and refuses the former manager before refresh without side effects", async () => {
    const h = await setup(); let manager = "a"; installManager(h, () => manager);
    await h.configure({ observerProjectId: "proj_example" });
    await vi.waitFor(async () => expect(await configuredTools(h, "a")).toContain("slots_setCapacity"));
    const tool = h.harness.inspection.registrations.agentTools.find(t => t.name === "slots_setCapacity")!;
    const act = async (threadId: string, capacity: number) => JSON.parse(String(await tool.execute({ hostId: "local", pool: "heavy", capacity } as never, { threadId } as never)));
    manager = "b";
    expect(await act("a", 2)).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(await h.invoke("config", { operation: "get", key: "heavyCapacity" })).toMatchObject({ ok: true, data: { value: 4 } });
    expect(await act("b", 3)).toMatchObject({ ok: true });
    await h.samplerPass(async () => (await configuredTools(h, "b")).includes("slots_setCapacity"));
    expect(await configuredTools(h, "a")).not.toContain("slots_setCapacity");
  });

  it("keeps the fallback independently when Work Board is unavailable or the manager ends", async () => {
    const h = await setup(); let manager: string | null = "a"; installManager(h, () => manager);
    await h.configure({ observerThreadId: "b", observerProjectId: "proj_example" });
    expect(await h.invoke("observer", {})).toMatchObject({ data: { threadId: "a", source: "manager", tracker } });
    await h.harness.behavior.emitThreadEvent("thread.archived", { thread: h.threads.get("a")! });
    manager = null;
    expect(await h.invoke("observer", {})).toMatchObject({ data: { threadId: "b", source: "fallback" } });
    expect(await h.invoke("config", { operation: "get", key: "observerThreadId" })).toMatchObject({ data: { value: "b" } });
    h.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("not installed"); });
    await h.samplerPass(async () => (await configuredTools(h, "b")).includes("slots_setCapacity"));
    expect(await h.invoke("observer", {})).toMatchObject({ data: { threadId: "b", source: "fallback" } });
    await h.configure({ observerEvents: "revoke" });
    const lease = await h.grant("child"); h.send.mockClear();
    await h.invoke("revoke", { leaseId: lease.id, reason: "test" });
    expect((await h.view()).deliveries).toEqual(expect.arrayContaining([expect.objectContaining({ delivery: expect.objectContaining({ event: "revoke", recipient: "b", result: "sent" }) })]));
  });
});

describe("waiting calls and quiet polls", () => {
  const tracker = { id: "tracker_example", name: "Example tracker", url: "/example" };

  it("answers a wait poll with its own request only, without the orphan report", async () => {
    const h = await setup();
    const report = vi.spyOn(h.orphans, "report");
    for (const args of [["acquire", "--direct"], ["request", "--wait"]]) {
      const out = await h.harness.behavior.runCli([...args, "--pool", "heavy", "--job", "tests", "--est", "1m", "--timeout", "1ms"], { threadId: "a" });
      expect(out.exitCode).toBe(75);
    }
    expect(report).not.toHaveBeenCalled();
    const [first] = (await h.view()).pools[0].queue;
    const second = await h.request("b"); if (!second.ok || second.data.kind !== "queued") throw new Error("expected a queued request");
    const poll = async (params: object) => (await h.invoke("waitStatus", params) as { data: object }).data;
    const all = (await h.view()).pools[0].queue;
    expect(await poll({ requestId: second.data.request.id })).toMatchObject({ request: { id: second.data.request.id }, position: all.length });
    expect(await poll({ requestId: first!.id })).toMatchObject({ position: 1 });
    expect(await poll({ hostId: "local" })).toEqual({ heartbeatIntervalMs: 600_000 });
    expect(await poll({ hostId: "host_unknown" })).toEqual({});
    await h.invoke("gate", { threadId: "a", hostId: "local" }); h.advance(15000); await h.invoke("gate", { threadId: "a", hostId: "local" });
    expect(await poll({ requestId: first!.id })).toMatchObject({ lease: { requestId: first!.id } });
    await h.invoke("release", { threadId: "b", leaseId: second.data.request.id });
    expect(await poll({ requestId: second.data.request.id })).toEqual({});
  });

  it("renews uses 20 times without asking Work Board, also while it is unavailable", async () => {
    const h = await setup(undefined, { cores: 4, totalMemory: 16 * 1024 ** 3 });
    const manager = vi.fn(async () => { throw new Error("unavailable"); });
    h.harness.sdk.stub("plugins.callRpc", manager);
    await h.configure({ observerProjectId: "proj_example" });
    const use = async (threadId: string) => (await h.invoke("acquire", { threadId, hostId: "local", pool: "heavy", job: "tests", estMs: 60000 }) as { data: { useId: string } }).data.useId;
    const held = await use("a");
    await h.invoke("gate", { threadId: "a", hostId: "local" }); h.advance(15000); await h.invoke("gate", { threadId: "a", hostId: "local" });
    const queued = await use("b");
    const expiry = async () => { const [pool] = (await h.view()).pools; return [pool!.leases[0]!.uses![0]!.expiresAt, pool!.queue[0]!.uses![0]!.expiresAt]; };
    await new Promise(resolve => setImmediate(resolve)); manager.mockClear(); h.send.mockClear();
    let before = await expiry();
    for (let i = 0; i < 20; i++) {
      h.advance(3000);
      for (const [threadId, useId] of [["a", held], ["b", queued]] as const) expect((await h.invoke("heartbeatUse", { threadId, useId })).ok).toBe(true);
      const after = await expiry();
      for (const [n, at] of after.entries()) expect(at).toBeGreaterThan(before[n]!);
      before = after;
    }
    expect(manager).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  async function remotes(ids: string[]) {
    const h = await setup();
    const hosts = new Map(ids.map(id => [id, { id, name: `Machine ${id}`, status: "connected" as "connected" | "disconnected" }]));
    const list = vi.fn(async () => [...hosts.values()].map(host => makeHostResponse(host)));
    const get = vi.fn(async ({ hostId }: { hostId: string }) => {
      const host = hosts.get(hostId); if (!host) throw new Error("missing");
      return { ...makeHostResponse(host), connectMachineId: null, threadStorageRootPath: null };
    });
    h.harness.sdk.stub("hosts.list", list as never);
    h.harness.sdk.stub("hosts.get", get);
    const manager = vi.fn(async () => ({ status: "assigned", tracker, manager: { threadId: "b" } }));
    h.harness.sdk.stub("plugins.callRpc", manager);
    await h.configure({ observerProjectId: "proj_example", remoteHosts: ids.map(id => `${id}=2`).join(",") });
    const prune = vi.spyOn(h.runtime.store, "prune");
    const pass = async () => { h.advance(15000); prune.mockClear(); await h.samplerPass(async () => prune.mock.calls.length > 0); };
    /** Connection and name of one machine as status reports them. */
    const seen = async (id: string) => { const view = await h.view(); return [view.hostSettings[id]?.connected, view.leaseHosts?.[id]?.name]; };
    return { h, hosts, list, get, manager, pass, seen };
  }

  it.each([1, 4])("reads a quiet pass over %i machines with one host list and at most one manager request", async count => {
    const ids = Array.from({ length: count }, (_, i) => `host_${i}`);
    const t = await remotes(ids);
    await t.pass(); await t.pass();
    t.list.mockClear(); t.get.mockClear(); t.manager.mockClear(); t.h.send.mockClear(); t.h.presence.mockClear();
    await t.pass();
    expect([t.list.mock.calls.length, t.get.mock.calls.length, t.manager.mock.calls.length, t.h.send.mock.calls.length]).toEqual([1, 0, 1, 0]);
    expect(t.h.presence.mock.calls.map(call => call[0]).sort()).toEqual([...ids, "local"].sort());
    for (const id of ids) expect(await t.seen(id)).toEqual([true, `Machine ${id}`]);
  });

  it("asks a machine by itself only when the list is short or fails, and forgets a removed one", async () => {
    const t = await remotes(["host_a", "host_b"]);
    const asked = () => t.get.mock.calls.map(([call]) => call.hostId).filter(id => id !== "local");
    t.list.mockImplementationOnce(async () => [makeHostResponse(t.hosts.get("host_a")!)]);
    await t.pass();
    expect(asked()).toEqual(["host_b"]);
    expect(await t.seen("host_b")).toEqual([true, "Machine host_b"]);
    t.get.mockClear(); t.list.mockRejectedValueOnce(new Error("list failed"));
    t.hosts.get("host_b")!.status = "disconnected";
    await t.pass();
    expect(asked()).toEqual(["host_a", "host_b"]);
    expect(await t.seen("host_b")).toEqual([false, "Machine host_b"]);
    t.get.mockClear(); t.hosts.get("host_b")!.status = "connected";
    await t.pass();
    expect([asked(), await t.seen("host_b")]).toEqual([[], [true, "Machine host_b"]]);
    // Gone from both the list and the lookup: disconnected, under its last name.
    t.hosts.delete("host_b");
    await t.pass();
    expect(await t.seen("host_b")).toEqual([false, "Machine host_b"]);
    t.get.mockClear(); await t.h.configure({ remoteHosts: "host_a=2" });
    await t.pass();
    expect(asked()).toEqual([]);
  });
});
it("starts a short run on arrival and reports it in placement, counting it overran while it still runs", async () => {
  const h = await setup();
  await h.invoke("gate", { threadId: "a", hostId: "local" });
  const acquired = await h.invoke("acquire", { threadId: "a", hostId: "local", pool: "heavy", job: "type check", estMs: 420_000 });
  expect(acquired).toMatchObject({ ok: true, data: { kind: "leased", lease: { short: true } } });
  h.advance(480_000);
  expect(await h.invoke("placement", {})).toMatchObject({ ok: true, data: { short: { runs: 1, overran: 0 } } });
  h.advance(1);
  expect(await h.invoke("placement", {})).toMatchObject({ ok: true, data: { short: { runs: 1, overran: 1 } } });
});
