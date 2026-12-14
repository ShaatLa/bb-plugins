import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { orphanLines, renderResult, registerCli } from "./cli.js";
import type { Invoke } from "./server.js";

// Virtual clock: sleeping advances Date.now() instead of waiting.
vi.mock("node:timers/promises", () => ({
  setTimeout: async (ms: number, _value: unknown, opts?: { signal?: AbortSignal }) => {
    if (opts?.signal?.aborted) throw new Error("aborted");
    vi.setSystemTime(Date.now() + ms);
  },
}));
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(0); });
afterEach(() => { vi.useRealTimers(); });

const USE = "use-1", REQ = "req-1";
const queuedOutcome = { kind: "queued", request: { id: REQ, hostId: "local" }, useId: USE };
const leaseOf = { id: "lease-1", requestId: REQ, uses: [{ id: USE }] };
const queuedView = (uses: { id: string }[] = [{ id: USE }]) => ({ pools: [{ leases: [], queue: [{ id: REQ, uses }] }] });
const args = (timeout: string) => ["acquire", "--pool", "heavy", "--job", "tests", "--est", "1m", "--timeout", timeout];

async function run(ttl: number, timeout: string, status: (elapsed: number) => unknown, extra: Record<string, (p: unknown) => unknown> = {}, signal?: AbortSignal, json = false) {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const calls: string[] = [];
  const start = Date.now();
  const invoke = vi.fn(async (method: string, params: unknown) => {
    calls.push(method);
    if (extra[method]) return extra[method](params);
    if (method === "acquire") return { ok: true, data: queuedOutcome };
    if (method === "status") return { ok: true, data: { hostSettings: { local: { heartbeatIntervalMs: ttl } }, ...(status(Date.now() - start) as object) } };
    if (method === "heartbeatUse") return { ok: true, data: { kind: "queued", request: { id: REQ }, useId: USE } };
    return { ok: true, data: null };
  });
  registerCli(host.bb, invoke as Invoke);
  const out = await host.harness.behavior.runCli([...args(timeout), ...(json ? ["--json"] : [])], { threadId: "a", signal });
  await host.harness.lifecycle.dispose();
  return { out, calls, invoke };
}

it.each([[30_000, 30], [600_000, 200], [1_800_000, 600]])("renews a queued use every max(30s, ttl/3) with read-only polls (ttl %i)", async (ttl, renewSec) => {
  const grantAt = 1_200_000;
  const grantedHeartbeat = { ok: true, data: { kind: "leased", lease: leaseOf, useId: USE } };
  let heartbeats = 0;
  const { out, calls } = await run(ttl, "30m", elapsed => elapsed >= grantAt ? { pools: [{ leases: [leaseOf], queue: [] }] } : queuedView(), {
    heartbeatUse: () => (++heartbeats, Date.now() >= grantAt ? grantedHeartbeat : { ok: true, data: { kind: "queued", request: { id: REQ }, useId: USE } }),
  });
  expect(out).toMatchObject({ exitCode: 0, stdout: `use ${USE} lease lease-1 renew ${renewSec}` });
  const polls = calls.filter(c => c === "status").length;
  expect(polls).toBeGreaterThanOrEqual(grantAt / 3000);
  // Renewals every ~renewSec plus the single heartbeat that fetches the grant.
  expect(heartbeats).toBeGreaterThanOrEqual(Math.floor(grantAt / 1000 / (renewSec + 3)));
  expect(heartbeats).toBeLessThanOrEqual(Math.floor(grantAt / 1000 / renewSec) + 1);
  expect(calls.at(-1)).toBe("heartbeatUse");
});

it("does not mutate while queued and the use is alive", async () => {
  const { out, calls } = await run(600_000, "30s", () => queuedView(), { detach: () => ({ ok: true, data: { kind: "queued", position: 2 } }) });
  expect(out.exitCode).toBe(75);
  expect(calls).not.toContain("heartbeatUse");
  expect(calls.at(-1)).toBe("detach");
});

it("fetches the authoritative error when another use on the request expired", async () => {
  const gone = { ok: false, error: { code: "not-found", message: "Use not found" } };
  const { out, invoke } = await run(600_000, "5m", elapsed => queuedView(elapsed >= 9000 ? [{ id: "use-other" }] : [{ id: USE }]), { heartbeatUse: () => gone });
  expect(out).toMatchObject({ exitCode: 1, stdout: "Use not found" });
  expect(invoke.mock.calls.filter(c => c[0] === "heartbeatUse")).toHaveLength(1);
  expect(invoke).toHaveBeenCalledWith("done", { threadId: "a", useId: USE });
});

it("asks heartbeatUse once when the request vanished without a lease", async () => {
  const gone = { ok: false, error: { code: "not-found", message: "Use not found" } };
  const { out, invoke } = await run(600_000, "5m", elapsed => elapsed >= 6000 ? { pools: [{ leases: [], queue: [] }] } : queuedView(), { heartbeatUse: () => gone });
  expect(out.exitCode).toBe(1);
  expect(invoke.mock.calls.filter(c => c[0] === "heartbeatUse")).toHaveLength(1);
});

it("fetches the leased outcome once the grant shows up in status", async () => {
  const leased = { ok: true, data: { kind: "leased", lease: leaseOf, useId: USE } };
  const { out, calls } = await run(600_000, "5m", elapsed => elapsed >= 9000 ? { pools: [{ leases: [leaseOf], queue: [] }] } : queuedView(), { heartbeatUse: () => leased });
  expect(out.exitCode).toBe(0);
  expect(calls.filter(c => c === "heartbeatUse")).toHaveLength(1);
});

it("detaches at the deadline and returns a grant that raced it", async () => {
  const lease = { ok: true, data: { kind: "leased", lease: leaseOf, useId: USE } };
  const { out, calls } = await run(600_000, "10s", () => queuedView(), { detach: () => lease });
  expect(out).toMatchObject({ exitCode: 0, stdout: `use ${USE} lease lease-1 renew 200` });
  expect(calls).not.toContain("heartbeatUse");
});

it("finishes the use when the status poll fails", async () => {
  const failure = { ok: false, error: { code: "internal", message: "boom" } };
  let n = 0;
  const { out, invoke } = await run(600_000, "5m", () => queuedView(), {
    status: () => ++n === 1 ? { ok: true, data: { hostSettings: { local: { heartbeatIntervalMs: 600_000 } }, ...queuedView() } } : failure,
  });
  expect(out).toMatchObject({ exitCode: 1, stdout: "boom" });
  expect(invoke).toHaveBeenCalledWith("done", { threadId: "a", useId: USE });
});

it("cleans up when aborted while waiting", async () => {
  const controller = new AbortController();
  let polls = 0;
  const { out, invoke } = await run(600_000, "5m", () => { if (++polls === 3) controller.abort("Client connection prematurely closed."); return queuedView(); }, {}, controller.signal);
  expect(out.exitCode).toBe(1);
  expect(invoke).toHaveBeenCalledWith("done", { threadId: "a", useId: USE });
  expect(invoke).not.toHaveBeenCalledWith("detach", expect.anything());
});

it.each([1, 3])("detaches on reload at status call %s and returns the retryable JSON result", async abortAt => {
  const controller = new AbortController();
  let polls = 0;
  const { out, invoke } = await run(600_000, "5m", () => {
    if (++polls === abortAt) controller.abort();
    return queuedView();
  }, { detach: () => ({ ok: true, data: { kind: "queued", position: 2 } }) }, controller.signal, true);
  expect(out.exitCode).toBe(75);
  expect(JSON.parse(out.stdout)).toEqual({ ok: false, error: {
    code: "timeout", message: "Slots reloaded while waiting at position 2; retry the same command within 10m to keep it.",
  } });
  expect(invoke).toHaveBeenCalledWith("detach", { threadId: "a", useId: USE });
  expect(invoke).not.toHaveBeenCalledWith("done", expect.anything());
});

it("keeps a grant that races reload even if the first status call failed", async () => {
  const controller = new AbortController();
  const lease = { ...leaseOf, uses: [{ id: USE, startedAt: 0, expiresAt: 600_000 }] };
  const { out, calls } = await run(600_000, "5m", () => queuedView(), {
    status: () => { controller.abort(); return { ok: false, error: { code: "internal", message: "unloaded" } }; },
    detach: () => ({ ok: true, data: { kind: "leased", lease, useId: USE } }),
  }, controller.signal);
  expect(out).toMatchObject({ exitCode: 0, stdout: `use ${USE} lease lease-1 renew 200` });
  expect(calls.at(-1)).toBe("detach");
  expect(calls).not.toContain("done");
});

it("uses a detach already committed at the deadline when reload interrupts the response", async () => {
  const controller = new AbortController();
  const { out, calls } = await run(600_000, "10s", () => queuedView(), {
    detach: () => { controller.abort(); return { ok: true, data: { kind: "queued", position: 2 } }; },
  }, controller.signal);
  expect(out).toMatchObject({ exitCode: 75, stdout: expect.stringContaining("position 2") });
  expect(calls.filter(method => method === "detach")).toHaveLength(1);
  expect(calls).not.toContain("done");
});

it("leaves the use to expire when detach cannot be confirmed on reload", async () => {
  const controller = new AbortController();
  const { out, calls } = await run(600_000, "5m", () => { controller.abort(); return queuedView(); }, {
    detach: () => { throw new Error("Slots unloaded"); },
  }, controller.signal);
  expect(out).toMatchObject({ exitCode: 75, stdout: expect.stringContaining("Queue position could not be confirmed") });
  expect(calls).not.toContain("done");
});

it("polls a busy remote lease and times out without creating a use", async () => {
  const { out, calls } = await run(600_000, "10s", () => queuedView(), { acquire: () => ({ ok: true, data: { kind: "busy" } }) });
  expect(out.exitCode).toBe(75);
  expect(calls.filter(c => c === "acquire").length).toBeGreaterThan(1);
  expect(calls).not.toContain("done");
});

it("passes a setup step to done only with the setup-failed outcome", async () => {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const invoke = vi.fn(async () => ({ ok: true, data: null }));
  registerCli(host.bb, invoke as unknown as Invoke);
  const done = (...flags: string[]) => host.harness.behavior.runCli(["done", USE, ...flags], { threadId: "a" });
  expect((await done("--outcome", "setup-failed", "--setup-step", "archive")).exitCode).toBe(0);
  expect(invoke).toHaveBeenLastCalledWith("done", { threadId: "a", useId: USE }, false, { outcome: "setup-failed", setupStep: "archive" });
  expect((await done("--outcome", "setup-failed")).exitCode).toBe(0);
  expect(invoke).toHaveBeenLastCalledWith("done", { threadId: "a", useId: USE }, false, { outcome: "setup-failed" });
  invoke.mockClear();
  expect((await done("--setup-step", "archive")).exitCode).toBe(1);
  expect((await done("--outcome", "exit:1", "--setup-step", "archive")).exitCode).toBe(1);
  expect((await done("--outcome", "setup-failed", "--setup-step", "../etc")).exitCode).not.toBe(0);
  expect(invoke).not.toHaveBeenCalled();
  await host.harness.lifecycle.dispose();
});

it("limits pending text while retaining every pending row", () => {
  const pending = Array.from({ length: 101 }, (_, n) => ({ regId: `reg-${n}`, useId: `use-${n}`, leaseId: `lease-${n}`, thread: "thr_example", phase: "issued" as const, issuedAt: n, reason: "registered" }));
  const report = { mode: "report" as const, hosts: { host_example: { at: 0, ageMs: null, probeMs: 0, registered: 101, overflow: 0, counters: { checked: 0, clean: 0, unknown: 0, live: 0, waitLauncher: 0, wouldStop: 0, expired: 0, pending: 101 }, candidates: [], skipped: 0, pending } } };
  expect(orphanLines(report).join("\n")).toContain("+1 more pending rows (see --json)");
  const json = renderResult("orphans", { ok: true, data: report }, true);
  expect(JSON.parse(json.stdout!).data.hosts.host_example.pending).toHaveLength(101);
  expect(renderResult("orphansRefresh", { ok: false, error: { code: "unknown_method", message: "unknown" } } as never, false).stdout).toBe("this Slots has no refresh; update Slots");
});

it("renders window outcomes and old-server refusal", () => {
  const base = { clean: true, hostId: "host_example", at: 1000, ageMs: 0, blockers: [], unchecked: [], notes: [] };
  expect(renderResult("windowCheck", { ok: true, data: base }, false)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("clean") });
  expect(renderResult("windowCheck", { ok: true, data: { ...base, clean: false, blockers: [{ kind: "lease", leaseId: "lease_example", thread: "thr_example", pool: "service", uses: [] }] } }, false)).toMatchObject({ exitCode: 1, stdout: expect.stringContaining("lease_example") });
  const partial = { ...base, clean: false, refusal: { code: "partial" }, unchecked: [{ regId: "run_example", useId: "use_example", leaseId: "lease_example", thread: "thr_example", reason: "timeout" }] };
  expect(renderResult("windowCheck", { ok: true, data: partial }, false)).toMatchObject({ exitCode: 2, stdout: expect.stringContaining("run_example") });
  expect(JSON.parse(renderResult("windowCheck", { ok: true, data: partial }, true).stdout!)).toMatchObject(partial);
  expect(renderResult("windowCheck", { ok: false, error: { code: "unknown_method", message: "unknown" } } as never, false)).toMatchObject({ exitCode: 2, stdout: "this Slots has no window check; update Slots" });
});

it("renders partial refresh and unchecked identity in both report views", () => {
  const report = { mode: "report" as const, hosts: { host_example: { at: 1000, ageMs: 120000, probeMs: 2, registered: 0, overflow: 0, counters: { checked: 0, clean: 0, unknown: 0, live: 0, waitLauncher: 0, wouldStop: 0, expired: 0, pending: 0 }, candidates: [], skipped: 0, lastRefresh: { at: 2000, status: "partial" as const, unchecked: ["reg-example"], uncheckedRows: [{ regId: "reg-example", useId: "use-example", leaseId: "lease-example", thread: "thr_example", reason: "probe-timeout" }] } } } };
  const result = { ok: true as const, data: report };
  for (const method of ["orphans", "orphansRefresh"]) {
    const text = renderResult(method, result, false).stdout!;
    expect(text).toContain("partial: 1 unchecked"); expect(text).toContain("use-example · lease-example · thr_example · probe-timeout");
    expect(JSON.parse(renderResult(method, result, true).stdout!).data.hosts.host_example.lastRefresh.status).toBe("partial");
  }
  const status = renderResult("status", { ok: true, data: { pools: [], titles: {}, orphans: report } }, false).stdout!;
  expect(status).toContain("partial: 1 unchecked");
});

it("renders the fresh source and observation state", () => {
  const row = { regId: "reg-example", threadId: "thr_example", useId: "use-example", phase: "issued" as const, verdict: "active", reason: "use-active", groups: 0, members: 0, confidence: "candidate" as const, nextCheckAt: null, source: "fresh" as const, state: "gone" as const };
  const report = { mode: "report" as const, hosts: { host_example: { at: 1000, ageMs: 0, probeMs: 0, registered: 1, overflow: 0, counters: { checked: 0, clean: 0, unknown: 0, live: 0, waitLauncher: 0, wouldStop: 0, expired: 0, pending: 1 }, candidates: [row], skipped: 0 } } };
  expect(orphanLines(report).join("\n")).toContain("(fresh gone)");
});
