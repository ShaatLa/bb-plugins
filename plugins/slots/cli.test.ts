import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { cardKey, orphanLines, renderResult, registerCli } from "./cli.js";
import type { Invoke } from "./server.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { worktreeHash } from "./mirror-recover-render.js";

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
const queuedView = (uses: { id: string }[] = [{ id: USE }]) => ({ request: { id: REQ, uses }, position: 1 });
const args = (timeout: string) => ["acquire", "--pool", "heavy", "--job", "tests", "--est", "1m", "--timeout", timeout];

async function run(ttl: number, timeout: string, status: (elapsed: number) => unknown, extra: Record<string, (p: unknown) => unknown> = {}, signal?: AbortSignal, json = false) {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const calls: string[] = [];
  const start = Date.now();
  const invoke = vi.fn(async (method: string, params: unknown) => {
    calls.push(method);
    if (extra[method]) return extra[method](params);
    if (method === "acquire") return { ok: true, data: queuedOutcome };
    if (method === "waitStatus") return { ok: true, data: { heartbeatIntervalMs: ttl, ...((params as { requestId?: string }).requestId === undefined ? {} : status(Date.now() - start) as object) } };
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
  const { out, calls } = await run(ttl, "30m", elapsed => elapsed >= grantAt ? { lease: leaseOf } : queuedView(), {
    heartbeatUse: () => (++heartbeats, Date.now() >= grantAt ? grantedHeartbeat : { ok: true, data: { kind: "queued", request: { id: REQ }, useId: USE } }),
  });
  expect(out).toMatchObject({ exitCode: 0, stdout: `use ${USE} lease lease-1 renew ${renewSec}` });
  expect(calls).not.toContain("status");
  const polls = calls.filter(c => c === "waitStatus").length;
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
  const { out, invoke } = await run(600_000, "5m", elapsed => elapsed >= 6000 ? {} : queuedView(), { heartbeatUse: () => gone });
  expect(out.exitCode).toBe(1);
  expect(invoke.mock.calls.filter(c => c[0] === "heartbeatUse")).toHaveLength(1);
});

it("fetches the leased outcome once the grant shows up in status", async () => {
  const leased = { ok: true, data: { kind: "leased", lease: leaseOf, useId: USE } };
  const { out, calls } = await run(600_000, "5m", elapsed => elapsed >= 9000 ? { lease: leaseOf } : queuedView(), { heartbeatUse: () => leased });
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
    waitStatus: () => ++n === 1 ? { ok: true, data: { heartbeatIntervalMs: 600_000 } } : failure,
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

it.each([1, 3])("detaches on reload at poll %s and returns the retryable JSON result", async abortAt => {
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
    waitStatus: () => { controller.abort(); return { ok: false, error: { code: "internal", message: "unloaded" } }; },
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

it.each([["other", ["--target-host", "other"]], ["far", []]])("renews at the interval of the machine %s that holds the queue", async (home, flags) => {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const invoke = vi.fn(async (method: string, params: unknown) => {
    if (method === "acquire") return { ok: true, data: { ...queuedOutcome, request: { id: REQ, hostId: home } } };
    if (method === "waitStatus") return { ok: true, data: (params as { hostId?: string }).hostId === home ? { heartbeatIntervalMs: 120_000 } : queuedView() };
    if (method === "detach") return { ok: true, data: { kind: "leased", lease: leaseOf, useId: USE } };
    return { ok: true, data: null };
  });
  registerCli(host.bb, invoke as unknown as Invoke);
  const out = await host.harness.behavior.runCli([...args("10s"), ...flags], { threadId: "a" });
  expect(out).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("renew 40") });
  expect(invoke.mock.calls.filter(c => c[0] === "waitStatus").map(c => c[1])[0]).toEqual({ hostId: home });
  await host.harness.lifecycle.dispose();
});

it("polls a busy remote lease and times out without creating a use", async () => {
  const { out, calls } = await run(600_000, "10s", () => queuedView(), { acquire: () => ({ ok: true, data: { kind: "busy" } }) });
  expect(out.exitCode).toBe(75);
  expect(calls.filter(c => c === "acquire").length).toBeGreaterThan(1);
  expect(calls).not.toContain("done");
});

async function grant(options: { title?: string | null; lookup?: () => Promise<string | undefined>; queued?: boolean; extra?: string[]; pool?: string; wrapper?: boolean; homeHostId?: string }) {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const leased = { kind: "leased", useId: USE, lease: { ...leaseOf, hostId: "local", ...(options.homeHostId ? { homeHostId: options.homeHostId } : {}) } };
  const invoke = vi.fn(async (method: string) => {
    if (method === "acquire") return { ok: true, data: options.queued ? queuedOutcome : leased };
    if (method === "waitStatus") return { ok: true, data: { heartbeatIntervalMs: 90_000, lease: leaseOf } };
    if (method === "heartbeatUse") return { ok: true, data: leased };
    return { ok: true, data: null };
  });
  registerCli(host.bb, invoke as unknown as Invoke, undefined, undefined, options.lookup ?? (async () => cardKey(options.title === undefined ? "EXA-12 impl: tidy up" : options.title)));
  const out = await host.harness.behavior.runCli(["acquire", "--pool", options.pool ?? "heavy", "--job", "tests", "--est", "1m", ...(options.wrapper === false ? [] : ["--wrapper-version", "1.0.0"]), ...(options.extra ?? ["--grant-host"])], { threadId: "a" });
  await host.harness.lifecycle.dispose();
  return out;
}
it("names the card of the calling thread at the end of a wrapper's heavy grant", async () => {
  const line = `use ${USE} lease lease-1 renew 30`;
  expect((await grant({})).stdout).toBe(`${line} local-host local card EXA-12`);
  expect((await grant({ queued: true })).stdout).toBe(`${line} local-host local card EXA-12`);
  expect((await grant({ homeHostId: "other" })).stdout).toBe(`${line} host local card EXA-12`);
  expect(JSON.parse((await grant({ extra: ["--target-host", "local", "--json"] })).stdout!).data.card).toBe("EXA-12");
});
it("adds no card for a title without one, a failed lookup, another pool or a caller without a wrapper", async () => {
  const plain = `use ${USE} lease lease-1 renew 30 local-host local`;
  for (const title of ["Tidy up EXA-12", "exa-12 impl", "EXA-12x", null]) expect((await grant({ title })).stdout, String(title)).toBe(plain);
  expect((await grant({ lookup: async () => { throw new Error("no answer"); } })).stdout).toBe(plain);
  expect((await grant({ pool: "service" })).stdout).toBe(plain);
  expect((await grant({ wrapper: false })).stdout).toBe(plain);
  expect(JSON.parse((await grant({ title: "Tidy up", extra: ["--target-host", "local", "--json"] })).stdout!).data).not.toHaveProperty("card");
  expect([cardKey("EXA-12"), cardKey("EXA-12: fix"), cardKey("EXA-12 · fix")]).toEqual(["EXA-12", "EXA-12", "EXA-12"]);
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

// --- bb slots mirror recover ---

const RKEY = (h: string, git = false) => `${h}${git ? "-git" : ""}`;
const marker = (key: string, nonce: string, over: Record<string, unknown> = {}) => ({ key, nonce, ageSeconds: 90_000, attempt: "term_abcdefghij", state: "skipped", expired: false, blocksRuns: true, ...over });
const plan = (key: string, over: Record<string, unknown> = {}) => ({ result: "plan", key, markerCount: 1, markers: [marker(key, "abc")], ignored: [], changed: { count: 1, bytes: 5 }, deleted: { count: 0 }, paths: [{ path: "new.txt", type: "f", size: 5 }], pathsTruncated: false,
  deletedPaths: [], deletedTruncated: false, resultFolders: 1, resultBytes: 3, plannedBytes: 70_000, freeBytes: 5e9, backupFolder: `/home/x/.bb-slots/recovery/${key}-<yyyymmdd-hhmmss>-<random>`, checks: [{ code: "busy", ok: true, detail: "no runner holds the mirror" }], ready: true, ...over });
const applied = (key: string) => ({ result: "applied", key, backup: `/home/x/.bb-slots/recovery/${key}-20260101-000000-abcdef`, changed: { count: 1, bytes: 5 }, deleted: { count: 0 }, copied: { files: 3, bytes: 8 }, markersRemoved: ["abc"], markersKept: [], residual: "RESIDUAL" });
const refusal = (code: string) => ({ result: "refused", code, detail: "why not", backup: null });
async function recoverRun(argv: string[], answers: Record<string, (p: any) => unknown>, cwd?: string) {
  const host = createFakePluginHost({ pluginId: "slots", sdk: { system: { config: async () => ({ primaryHostId: "local" }) } } });
  const calls: any[] = [];
  const invoke = vi.fn(async (method: string, params: any) => {
    calls.push({ method, ...params });
    const answer = answers[`${params.mode}`] ?? (() => ({ ok: false, error: { code: "invalid-input", message: "unexpected" } }));
    return answer(params);
  });
  registerCli(host.bb, invoke as Invoke);
  const out = await host.harness.behavior.runCli(["mirror", "recover", ...argv], { threadId: "a", ...(cwd ? { cwd } : {}) });
  await host.harness.lifecycle.dispose();
  return { out, calls };
}
const ok = (data: unknown) => ({ ok: true, data });
function gitWorktree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "slots-cli-wt-")));
  execFileSync("git", ["init", "-q", root]); mkdirSync(join(root, "pkg", "deep"), { recursive: true });
  return { root, sub: join(root, "pkg", "deep"), h: worktreeHash(root), done: () => rmSync(root, { recursive: true, force: true }) };
}
const H = "host_example";
it("refuses without a key or worktree unless --dry-run, and never asks the machine", async () => {
  const { out, calls } = await recoverRun(["--host", H], {});
  expect(out.exitCode).toBe(1); expect(out.stdout).toContain("only --dry-run"); expect(calls).toEqual([]);
});
it.each([
  [["--host", H, "--key", "xyz"], "--key is 16 hexadecimal digits"],
  [["--host", H, "--key", "0123456789abcdef", "--worktree"], "choose --key or --worktree"],
  [["--host", H, "--key", "0123456789abcdef", "/some/path"], "a path goes with --worktree"],
  [["--host", H, "--dry-run", "/some/path"], "a path goes with --worktree"],
])("validates the arguments: %j", async (argv, message) => {
  const { out, calls } = await recoverRun(argv, {}); expect(out.exitCode).toBe(1); expect(out.stdout).toContain(message); expect(calls).toEqual([]);
});
it("lists the old markers of a machine for --dry-run alone, and says which block runs", async () => {
  const list = { result: "list", total: 2, markers: [marker("0123456789abcdef", "abc"), marker("fedcba9876543210-git", "def", { blocksRuns: false, expired: true, ageSeconds: 9 * 86400, state: "packed" })] };
  const { out, calls } = await recoverRun(["--host", H, "--dry-run"], { list: () => ok(list) });
  expect(calls).toEqual([{ method: "mirrorRecover", hostId: H, mode: "list" }]);
  expect(out.exitCode).toBe(0); expect(out.stdout).toContain("2 unreturned markers"); expect(out.stdout).toContain("1 blocks runs");
  expect(out.stdout).toMatch(/0123456789abcdef\.unreturned\.abc .*BLOCKS runs from this worktree/); expect(out.stdout).toMatch(/fedcba9876543210-git\.unreturned\.def .*does not block runs \(expired/);
  const json = await recoverRun(["--host", H, "--dry-run", "--json"], { list: () => ok(list) });
  expect(JSON.parse(json.out.stdout)).toEqual({ ok: true, data: [list] });
});
it("plans with --dry-run and applies without it, for one key", async () => {
  const k = "0123456789abcdef";
  const dry = await recoverRun(["--host", H, "--key", k, "--dry-run"], { plan: p => ok(plan(p.key)), apply: () => { throw new Error("must not apply"); } });
  expect(dry.calls).toEqual([{ method: "mirrorRecover", hostId: H, mode: "plan", key: k }]); expect(dry.out.exitCode).toBe(0);
  expect(dry.out.stdout).toContain("nothing was changed"); expect(dry.out.stdout).toContain("new.txt"); expect(dry.out.stdout).toContain("all pass now");
  const real = await recoverRun(["--host", H, "--key", k], { apply: p => ok(applied(p.key)) });
  expect(real.calls).toEqual([{ method: "mirrorRecover", hostId: H, mode: "apply", key: k }]);
  expect(real.out.stdout).toContain(`Backup: /home/x/.bb-slots/recovery/${k}-20260101-000000-abcdef`); expect(real.out.stdout).toContain("RESIDUAL"); expect(real.out.exitCode).toBe(0);
});
it("resolves the top-level folder of a subdirectory and recovers both keys of the worktree, each reported on its own", async () => {
  const wt = gitWorktree();
  try {
    const keys = [RKEY(wt.h), RKEY(wt.h, true)];
    const answers = { list: () => ok({ result: "list", total: 3, markers: [marker(keys[0]!, "abc"), marker(keys[1]!, "def"), marker("ffffffffffffffff", "zzz")] }), apply: (p: any) => ok(applied(p.key)), plan: (p: any) => ok(plan(p.key)) };
    const real = await recoverRun(["--host", H, "--worktree", wt.sub], answers);
    expect(real.calls.map(c => `${c.mode}${c.key ? ` ${c.key}` : ""}`)).toEqual(["list", `apply ${keys[0]}`, `apply ${keys[1]}`]);
    expect(real.out.stdout.match(/Backup: /g)).toHaveLength(2);
    const cwd = await recoverRun(["--host", H, "--worktree", "--dry-run"], answers, wt.sub);   // the current directory is the default
    expect(cwd.calls.map(c => `${c.mode}${c.key ? ` ${c.key}` : ""}`)).toEqual(["list", `plan ${keys[0]}`, `plan ${keys[1]}`]);
    const one = await recoverRun(["--host", H, "--worktree", wt.root], { ...answers, list: () => ok({ result: "list", total: 1, markers: [marker(keys[1]!, "def")] }) });
    expect(one.calls.map(c => c.key)).toEqual([undefined, keys[1]]);
    const none = await recoverRun(["--host", H, "--worktree", wt.root], { list: () => ok({ result: "list", total: 1, markers: [marker("ffffffffffffffff", "zzz")] }) });
    expect(none.out).toMatchObject({ exitCode: 0 }); expect(none.out.stdout).toContain("No unreturned marker for this worktree"); expect(none.calls).toHaveLength(1);
    // more markers than the list shows: both keys are asked about directly, and an answer of "no marker" is not an error
    const many = await recoverRun(["--host", H, "--worktree", wt.root], { list: () => ok({ result: "list", total: 500, markers: [marker("ffffffffffffffff", "zzz")] }), apply: (p: any) => ok(p.key === keys[0] ? applied(p.key) : refusal("no-marker")) });
    expect(many.calls.map(c => c.key)).toEqual([undefined, keys[0], keys[1]]); expect(many.out.stdout.match(/Backup: /g)).toHaveLength(1); expect(many.out.exitCode).toBe(0);
  } finally { wt.done(); }
});
it("resolves an explicit relative worktree path from the caller's directory, not the plugin process's", async () => {
  const wt = gitWorktree();
  try {
    expect(process.cwd()).not.toBe(wt.root);
    const keys = [RKEY(wt.h), RKEY(wt.h, true)];
    const answers = { list: () => ok({ result: "list", total: 1, markers: [marker(keys[0]!, "abc")] }), plan: (p: any) => ok(plan(p.key)) };
    const rel = await recoverRun(["--host", H, "--worktree", "pkg/deep", "--dry-run"], answers, wt.root);
    expect(rel.calls.map(c => c.key)).toEqual([undefined, keys[0]]); expect(rel.out.exitCode).toBe(0);
    const up = await recoverRun(["--host", H, "--worktree", "../..", "--dry-run"], answers, wt.sub);
    expect(up.calls.map(c => c.key)).toEqual([undefined, keys[0]]);
    const abs = await recoverRun(["--host", H, "--worktree", wt.sub, "--dry-run"], answers, tmpdir());
    expect(abs.calls.map(c => c.key)).toEqual([undefined, keys[0]]);
    const outside = await recoverRun(["--host", H, "--worktree", "pkg/deep", "--dry-run"], answers, tmpdir());   // the same relative path from another directory is not this worktree
    expect(outside.out.exitCode).toBe(1); expect(outside.calls).toEqual([]);
  } finally { wt.done(); }
});
it("keeps what an earlier key did when a later host call fails, in text and in JSON", async () => {
  const wt = gitWorktree();
  try {
    const keys = [RKEY(wt.h), RKEY(wt.h, true)];
    const answers = {
      list: () => ok({ result: "list", total: 2, markers: [marker(keys[0]!, "abc"), marker(keys[1]!, "def")] }),
      apply: (p: any) => p.key === keys[0] ? ok(applied(p.key)) : ({ ok: false, error: { code: "unreachable", message: "outcome unconfirmed: the answer of that machine was lost, so markers may be partly or fully removed" } }),
    };
    const text = await recoverRun(["--host", H, "--worktree", wt.root], answers);
    expect(text.out.exitCode).toBe(1);
    expect(text.out.stdout).toContain(`Backup: /home/x/.bb-slots/recovery/${keys[0]}-20260101-000000-abcdef`);
    expect(text.out.stdout).toContain(`Stopped at ${keys[1]}: outcome unconfirmed`); expect(text.out.stdout).toContain("partly or fully removed");
    const json = JSON.parse((await recoverRun(["--host", H, "--worktree", wt.root, "--json"], answers)).out.stdout);
    expect(json).toMatchObject({ ok: false, error: { code: "unreachable" }, key: keys[1], completed: [{ result: "applied", key: keys[0], backup: `/home/x/.bb-slots/recovery/${keys[0]}-20260101-000000-abcdef` }] });
    // a first-key failure has nothing to keep and prints the message alone
    const first = await recoverRun(["--host", H, "--key", keys[0]!], { apply: () => ({ ok: false, error: { code: "timeout", message: "timed out" } }) });
    expect(first.out).toMatchObject({ exitCode: 1, stdout: "timed out" });
  } finally { wt.done(); }
});
it("says that a path outside a git worktree is a usage error", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "slots-cli-nogit-")));
  try { const { out, calls } = await recoverRun(["--host", H, "--worktree", dir], {}); expect(out.exitCode).toBe(1); expect(out.stdout).toContain("not in a git worktree"); expect(calls).toEqual([]); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});
it("exits 1 and says nothing was removed when the recovery is refused; a dry run that only shows a failing check exits 0", async () => {
  const k = "0123456789abcdef";
  const refused = await recoverRun(["--host", H, "--key", k], { apply: () => ok(refusal("writer-possible")) });
  expect(refused.out.exitCode).toBe(1); expect(refused.out.stdout).toContain("Refused (writer-possible)"); expect(refused.out.stdout).toContain("Nothing was removed.");
  const dry = await recoverRun(["--host", H, "--key", k, "--dry-run"], { plan: p => ok(plan(p.key, { ready: false, checks: [{ code: "writer-possible", ok: false, detail: "something changed 3 s ago" }] })) });
  expect(dry.out.exitCode).toBe(0); expect(dry.out.stdout).toContain("REFUSES writer-possible"); expect(dry.out.stdout).toContain("not all pass now");
});
it("prints one line for a machine with an older Slots and for an unknown machine, and changes nothing", async () => {
  const old = await recoverRun(["--host", H, "--dry-run"], { list: () => ({ ok: false, error: { code: "unknown_method", message: "that machine runs an older Slots without this command; update Slots there. Nothing was changed" } }) });
  expect(old.out.exitCode).toBe(1); expect(old.out.stdout).toBe("that machine runs an older Slots without this command; update Slots there. Nothing was changed");
  const unknown = await recoverRun(["--host", "nope", "--dry-run"], { list: () => ({ ok: false, error: { code: "invalid-input", message: "unknown-host" } }) });
  expect(unknown.out).toMatchObject({ exitCode: 1, stdout: "unknown-host" });
});

it("status counts an away slot as available", () => {
  const leases = Array.from({ length: 5 }, (_, i) => ({ id: `lease-${i}`, pool: "heavy", slotIndex: i, holderThreadId: "a", job: "tests", expiresAt: 0 }));
  const pool = { hostId: "local", pool: "heavy", capacity: 4, leases, queue: [], presence: { away: true, idleMinutes: 40, extra: 1, reason: "no input 40 min" } };
  const out = renderResult("status", { ok: true, data: { localHostId: "local", pools: [pool], titles: {} } }, false).stdout;
  expect(out).toContain("5/5 slots held");
  expect(out).toContain("Away 40 min: 5 slots instead of 4");
});

it("marks short runs in status and counts them in placement, and rounds a remote load", () => {
  const lease = (n: number, extra: Record<string, unknown> = {}) => ({ id: `lease-${n}`, requestId: `req-${n}`, hostId: "local", pool: "heavy", slotIndex: n, ownerThreadId: `thr_${n}`, holderThreadId: `thr_${n}`,
    job: `job ${n}`, estMs: 120_000, grantedAt: 0, lastHeartbeatAt: 0, expiresAt: 1_800_000, warnedAt: null, ...extra });
  const queued = (id: string, estMs: number) => ({ id, hostId: "local", pool: "heavy", threadId: id, job: id, estMs, priority: "normal", createdAt: 0 });
  const settings = { capacities: { heavy: 4 }, loadMax: 10, memFreeMinPct: 20, gated: false };
  const status = (at: number) => renderResult("status", { ok: true, data: { at, localHostId: "local", titles: {}, ports: [], audit: [], hostSettings: { local: settings },
    gates: { local: { latest: { at, memFreePct: 50, load1: 10.13623046875, passed: false }, streak: 0, lastCountedAt: at } },
    pools: [{ hostId: "local", pool: "heavy", capacity: 4, queue: [queued("req-quick", 120_000), queued("req-long", 600_000)], leases: [lease(0), lease(1), lease(2, { short: true }), lease(3, { short: true })] }] } }, false).stdout!;
  expect(status(300_000)).toContain("heavy · 4/4 slots held · 2 short · 2 queued");
  expect(status(300_000)).toContain("lease-2 heavy #2 short ·");
  expect(status(300_000)).toContain("lease-0 heavy #0 ·");
  expect(status(300_000)).toContain("queued req-quick short ·");
  expect(status(300_000)).toContain("queued req-long ·");
  expect(status(300_000)).toContain("load 10.14 (must be below 10)");
  // After 5 minutes the run counts as long.
  expect(status(300_001)).toContain("heavy · 4/4 slots held · 2 queued");
  expect(status(300_001)).toContain("lease-2 heavy #2 ·");
  // A reply without a snapshot time cannot tell whether the run is still short.
  expect(renderResult("grant", { ok: true, data: lease(2, { short: true }) }, false).stdout).not.toContain(" short");
  const summary = { since: 0, until: 1, total: 2, avoidable: 0, hosts: { local: 2 }, reasons: { direct: 2 }, byHost: {}, avoidableByHost: {}, localReasonByHost: {}, avoidableByThread: [], outsidePaths: [] };
  expect(renderResult("placement", { ok: true, data: { ...summary, short: { runs: 2, overran: 1 } } }, false).stdout).toContain("avoidable 0 · short 2 (1 overran)");
  expect(renderResult("placement", { ok: true, data: summary }, false).stdout).not.toContain("short");
});
