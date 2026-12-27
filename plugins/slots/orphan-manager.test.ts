import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { orphanLines } from "./cli.js";
import { decideWindow } from "./window-check.js";
import type { AuditEvent, State } from "./contract.js";
import { snapshot, type HostDeps } from "./orphans-host.js";
import { createOrphanManager, ProbeLock, type HostApi, type ManagerDeps } from "./orphan-manager.js";
import { BACKOFF_MS, GRACE_MS, PROOF_MISSING_MAX, RUN_MAX, RUN_TTL_MS, nextDelay, type OrphanMode, type ProcRow, type Proof } from "./orphans.js";

const T0 = Date.parse("2026-12-08T10:00:00Z");
const MIN = 60_000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A start time as `ps -o lstart=` prints it under TZ=UTC. */
const at = (ms: number) => { const d = new Date(ms), p = (n: number) => String(n).padStart(2, "0"); return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}`; };
const row = (pid: number, ppid: number, pgid: number, startMs: number, sess = "s1"): ProcRow => ({ pid, ppid, pgid, start: at(startMs), startedAt: startMs, sess });
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

/** A fake machine: a process table, the launcher proofs, and what was signalled. */
function fakeHost() {
  const h = { rows: [] as ProcRow[], proofs: [] as Proof[], snapshots: 0, down: false, filter: false, now: () => T0, requests: [] as { regIds: string[]; peerRegIds: string[]; pgids: number[]; launcherPids: number[] }[], hold: undefined as Promise<void> | undefined, unreadable: new Set<string>(), clockOffset: 0 };
  const api: HostApi = {
    async snapshot(_host, input) {
      h.snapshots++; h.requests.push(input);
      if (h.hold) await h.hold;
      if (h.down) throw Object.assign(new Error("unreachable"), { code: "unreachable" });
      // Like the real host: only the proofs asked for, and the launchers asked for are always present.
      const proofStates = input.regIds.map(regId => ({ regId, state: h.unreadable.has(regId) ? "unreadable" as const : h.proofs.some(p => p.regId === regId) ? "ok" as const : "missing" as const }));
      return { at: h.now() + h.clockOffset, uid: 501, complete: true, selfChain: [9000], rows: h.filter ? h.rows.filter(r => input.pgids.includes(r.pgid) || input.launcherPids.includes(r.pid) || h.proofs.some(p => p.pgid === r.pgid)) : [...h.rows], proofStates,
        proofs: h.proofs.filter(p => !h.unreadable.has(p.regId) && (input.regIds.includes(p.regId) || input.peerRegIds.includes(p.regId))) };
    },
  };
  return Object.assign(h, { api });
}
type Status = "live" | "archived" | "deleted" | "missing" | "error";
async function harness(options: { mode?: OrphanMode; hosts?: string[]; probeLock?: ProbeLock; accounting?: ManagerDeps["accounting"] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "slots-orphans-")); dirs.push(dir);
  const t = { now: T0, mode: options.mode ?? "report" as OrphanMode, lookupHold: undefined as Promise<void> | undefined, auditHold: undefined as Promise<void> | undefined, auditHook: undefined as ((event: AuditEvent) => Promise<void>) | undefined, cwdHook: undefined as (() => Promise<{ storage?: string; env?: string }>) | undefined, warnHook: undefined as (() => void) | undefined, mono: undefined as number | undefined, published: 0 };
  const status = new Map<string, Status>([["thr_a", "live"], ["thr_b", "live"]]);
  const hosts = new Map<string, ReturnType<typeof fakeHost>>();
  for (const id of options.hosts ?? ["host_a"]) { const h = fakeHost(); h.now = () => t.now; hosts.set(id, h); }
  const state = { leases: [] as any[], requests: [] as any[] };
  const events: AuditEvent[] = [], notices: { threadId: string; text: string }[] = [];
  const lookupCalls: string[] = [];
  const deps = (): ManagerDeps => ({
    accounting: options.accounting,
    dir, probeLock: options.probeLock, now: () => t.now, monotonic: () => t.mono ?? performance.now(), sleep: async ms => { t.now += ms; }, mode: () => t.mode, state: () => state as unknown as State,
    lookup: async id => { lookupCalls.push(id); if (t.lookupHold) await t.lookupHold; const s = status.get(id) ?? "missing"; if (s === "error") throw new Error("lookup failed"); return s === "missing" ? null : s === "archived" ? { archivedAt: 1 } : s === "deleted" ? { deletedAt: 1 } : {}; },
    host: { snapshot: (id, input, s) => hosts.get(id)!.api.snapshot(id, input, s) },
    cwdRoots: async () => t.cwdHook ? t.cwdHook() : {},
    audit: async e => { events.push(e); if (t.auditHook) await t.auditHook(e); if (t.auditHold) await t.auditHold; }, notify: async (threadId, text) => { notices.push({ threadId, text }); }, publish: () => { t.published++; }, warn: () => { t.warnHook?.(); },
  });
  const manager = createOrphanManager(deps());
  await manager.load();
  let n = 0;
  /** A granted slots-run use plus its registration, a launcher (pid 50) and a two-process group (leader 100, child 101) with a proof. */
  async function start(opts: { hostId?: string; threadId?: string; useId?: string; pgid?: number; launcher?: number; estMs?: number } = {}) {
    const hostId = opts.hostId ?? "host_a", threadId = opts.threadId ?? "thr_a", useId = opts.useId ?? `use-${++n}`, pgid = opts.pgid ?? 100, launcher = opts.launcher ?? 50;
    const lease = { id: `lease-${useId}`, hostId, grantedAt: t.now, estMs: opts.estMs ?? 10 * MIN, uses: [{ id: useId, threadId, expiresAt: t.now + 30 * MIN }] };
    state.leases.push(lease);
    const registered = await manager.register(threadId, useId);
    const regId = registered.regId;
    if (!regId) throw new Error(`no registration: ${registered.reason}`);
    const host = hosts.get(hostId)!;
    const launched = t.now + 1000;
    host.rows.push(row(launcher, 1, launcher, launched - 5000), row(pgid, launcher, pgid, launched), row(pgid + 1, pgid, pgid, launched + 1000));
    host.proofs.push({ regId, uid: 501, leaderPid: pgid, leaderStart: at(launched), pgid, launcherPid: launcher, launcherStart: at(launched - 5000), createdAt: launched });
    return { regId, useId, lease, host, entry: () => manager.find(regId)! };
  }
  const end = async (run: { lease: any }) => { state.leases = state.leases.filter(l => l !== run.lease); await manager.sync(); };
  const advance = async (ms: number) => { t.now += ms; await manager.runDue(); };
  return { t, status, hosts, state, events, notices, manager, start, end, advance, lookupCalls, dir, reload: async () => { const next = createOrphanManager(deps()); await next.load(); return next; } };
}
const stages = (h: Awaited<ReturnType<typeof harness>>) => h.events.filter(e => e.type === "orphan").map(e => `${e.orphan!.stage}:${e.orphan!.result}`);

it("binds a missing proof from a verified live group and reports its launcher failure", async () => {
  const h = await harness(), run = await h.start(); run.host.proofs = []; run.host.filter = true;
  const result = await h.manager.bind({ threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50, why: "ps" });
  expect(result).toEqual({ bound: true });
  expect(run.entry()).toMatchObject({ phase: "bound", proofNote: "ps", proof: { leaderPid: 100, launcherPid: 50 }, groups: [{ pgid: 100, origin: "launcher" }] });
  expect(stages(h)).toContain("bind:bound");
  expect(h.manager.report(["host_a"]).hosts.host_a.candidates[0].proofNote).toBe("ps");
  await h.end(run); h.t.now += MIN; await h.manager.check(run.entry());
  expect(run.host.requests.at(-1)?.pgids).toContain(100);
  expect(run.entry().lastVerdict).toBe("live-thread");
});

it("records refusal for a missing group but not for a different thread", async () => {
  const h = await harness(), run = await h.start(); run.host.proofs = []; run.host.rows = [];
  expect(await h.manager.bind({ threadId: "thr_b", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50 })).toMatchObject({ bound: false });
  expect(run.entry().proofNote).toBeUndefined();
  expect(await h.manager.bind({ threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50 })).toEqual({ bound: false, reason: "ended-before-bind" });
  expect(run.entry().proofNote).toBe("ended-before-bind"); expect(stages(h)).toContain("bind:ended-before-bind");
});
it("does not alter another use or an already bound registration", async () => {
  const h = await harness(), run = await h.start(); run.host.proofs = [];
  const request = { threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50 };
  const before = JSON.stringify(run.entry());
  expect(await h.manager.bind({ ...request, useId: "use-other" })).toMatchObject({ bound: false });
  expect(JSON.stringify(run.entry())).toBe(before);
  expect(await h.manager.bind(request)).toEqual({ bound: true });
  const bound = JSON.stringify(run.entry()), events = h.events.length;
  expect(await h.manager.bind(request)).toMatchObject({ bound: false });
  expect(JSON.stringify(run.entry())).toBe(bound); expect(h.events.length).toBe(events);
});

it.each(["group", "parent", "window", "ended", "unavailable"] as const)("records a bind refusal for %s", async failure => {
  const h = await harness(), run = await h.start(); run.host.proofs = [];
  if (failure === "group") run.host.rows[1].pgid = 101;
  if (failure === "parent") run.host.rows[1].ppid = 42;
  if (failure === "window") run.host.rows[1].startedAt -= 10000;
  if (failure === "ended") await h.end(run);
  if (failure === "unavailable") run.host.down = true;
  const reason = failure === "ended" ? "use-ended" : "bind-refused";
  expect(await h.manager.bind({ threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50, why: "ps" })).toEqual({ bound: false, reason });
  expect(run.entry().proofNote).toBe(reason); expect(stages(h)).toContain(`bind:${reason}`);
});

it.each(["proof", "groups"] as const)("refuses a pgid held by another live registration's %s", async held => {
  const h = await harness(), first = await h.start(), second = await h.start(); first.host.proofs = [];
  const request = (run: typeof first) => ({ threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50 });
  expect(await h.manager.bind(request(first))).toEqual({ bound: true });
  if (held === "proof") first.entry().groups = [];
  else first.entry().proof = undefined;
  expect(await h.manager.bind(request(second))).toEqual({ bound: false, reason: "bind-refused" });
  expect(second.entry().proofNote).toBe("bind-refused");
  expect(stages(h)).toContain("bind:bind-refused");
});
it("binds without waiting for the host probe lock", async () => {
  const lock = new ProbeLock(), h = await harness({ probeLock: lock }), run = await h.start(); run.host.proofs = [];
  const release = await lock.acquire("host_a", 1000);
  expect(release).toBeTruthy();
  try {
    const result = await Promise.race([h.manager.bind({ threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50 }), new Promise<"timed-out">(resolve => setTimeout(() => resolve("timed-out"), 500))]);
    expect(result).toEqual({ bound: true });
  } finally { release!(); }
});
it("keeps a bind that arrives while a check awaits thread lookup", async () => {
  const h = await harness(), run = await h.start();
  const held = gate(); let entered = false;
  for (const r of run.host.rows) r.cwd = "/example";
  h.t.cwdHook = async () => { entered = true; await held.wait; return {}; };
  const checking = h.manager.check(run.entry()); await settle(() => entered);
  run.host.proofs = [];
  expect(await h.manager.bind({ threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50, why: "ps" })).toEqual({ bound: true });
  held.open(); await checking;
  expect(run.entry()).toMatchObject({ phase: "bound", proofNote: "ps", proof: { pgid: 100 }, groups: [{ pgid: 100 }] });
});
it("keeps a bind made while a refresh awaits publication", async () => {
  const h = await harness(), run = await h.start(); run.host.proofs = [];
  const held = gate(); let queued = false;
  const refreshing = h.manager.refresh("host_a", performance.now(), async fn => { queued = true; await held.wait; fn(); });
  await settle(() => queued);
  expect(await h.manager.bind({ threadId: "thr_a", useId: run.useId, regId: run.regId, pid: 100, launcherPid: 50, why: "ps" })).toEqual({ bound: true });
  held.open(); const result = await refreshing;
  expect(run.entry()).toMatchObject({ phase: "bound", proofNote: "ps", proof: { pgid: 100 }, groups: [{ pgid: 100 }] });
  expect(result.entries.find(e => e.regId === run.regId)?.proof?.pgid).toBe(100);
  expect(result.observations.has(run.regId)).toBe(false);
});

describe("probe lock integration", () => {
  it("freezes accounting facts on a shared published result", async () => {
    let rev = 1;
    const h = await harness({ accounting: () => ({ rev, leases: [{ id: "lease_a", pool: "heavy", holderThreadId: "thread_a", uses: [] }] }) });
    const hold = gate(); const host = h.hosts.get("host_a")!; host.hold = hold.wait;
    const one = h.manager.refresh("host_a", performance.now(), async fn => fn());
    await settle(() => host.snapshots > 0);
    const two = h.manager.refresh("host_a", performance.now(), async fn => fn());
    rev = 2; host.hold = undefined; hold.open();
    const result = await one; expect(await two).toBe(result);
    expect(result.accounting).toMatchObject({ revStart: 1, revFinal: 2 });
    expect(Object.isFrozen(result.accounting!.leases[0])).toBe(true);
    expect(decideWindow({ hostId: "host_a", result }).refusal?.code).toBe("changed-during-check");
  });
  it("preserves rejected fresh proof provenance for unknown and fallback observations", async () => {
    const h = await harness({ accounting: () => ({ rev: 0, leases: [] }) }); const run = await h.start();
    const before = JSON.stringify(h.manager.entries);
    const saved = await readFile(join(h.dir, "runs.json"), "utf8");
    run.host.proofs[0]!.uid = 123;
    let result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(JSON.stringify(h.manager.entries)).toBe(before);
    expect(await readFile(join(h.dir, "runs.json"), "utf8")).toBe(saved);
    expect(result.observations.get(run.regId)).toMatchObject({ state: "unknown", reason: "no-proof", proofState: "ok", proofRejected: "proof-mismatch" });
    expect(decideWindow({ hostId: "host_a", result }).refusal?.code).toBe("partial");
    run.entry().proof = { ...run.host.proofs[0]!, uid: 501 };
    run.host.proofs[0]!.pgid = 200; run.host.proofs[0]!.leaderPid = 200;
    run.host.rows = [row(200, 50, 200, h.t.now + 1000)];
    result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(result.observations.get(run.regId)).toMatchObject({ state: "gone", proofRejected: "proof-mismatch" });
    expect(decideWindow({ hostId: "host_a", result }).refusal?.code).toBe("partial");
    const proof = run.entry().proof!; const started = h.t.now + 1000;
    run.host.rows.push(row(proof.leaderPid, proof.launcherPid, proof.pgid, started));
    result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(result.observations.get(run.regId)).toMatchObject({ state: "present", proofRejected: "proof-mismatch" });
    expect(decideWindow({ hostId: "host_a", result }).blockers[0]?.kind).toBe("processes-present");
  });
  it("keeps the later check stamp while still updating the older check row", async () => {
    const h = await harness(); const a = await h.start(); const b = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    await h.end(a); await h.end(b); h.t.now += MIN;
    const held = gate(); h.t.lookupHold = held.wait;
    const first = h.manager.check(a.entry()); await settle(() => h.lookupCalls.includes("thr_a"));
    h.t.lookupHold = undefined; h.t.now += 1000; await h.manager.check(b.entry());
    const later = h.t.now; held.open(); await first;
    expect(a.entry().checks).toBe(1); expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(later);
    const result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(result.lastRefresh.stampRev).toBe(2);
  });
  it("covers registrations made while a refresh waits for the lock", async () => {
    const h = await harness(); const a = await h.start(); await h.end(a); h.t.now += MIN;
    const held = gate(); a.host.hold = held.wait;
    const sweep = h.manager.runDue(); await settle(() => a.host.snapshots > 0);
    const pending = h.manager.refresh("host_a", performance.now(), async fn => fn());
    const b = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    a.host.hold = undefined; held.open(); await sweep;
    const result = await pending;
    expect(result.observations.has(b.regId)).toBe(true); expect(result.lastRefresh.status).toBe("complete");
  });
  it("keeps the later committed sample when publication is delayed", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    run.host.clockOffset = 100;
    const held = gate(); let queued = false;
    const pending = h.manager.refresh("host_a", performance.now(), async fn => { queued = true; await held.wait; fn(); });
    await settle(() => queued); const earlier = h.t.now; h.t.now += 1000; run.host.clockOffset = 200;
    await h.manager.check(run.entry());
    const later = h.manager.report(["host_a"]).hosts.host_a.at;
    held.open(); const result = await pending;
    expect(later).toBe(h.t.now);
    const coverage = { stampAt: earlier, current: false, status: "complete", unchecked: [] };
    const clockA = { skewMs: 100, worstMs: 100, trusted: true };
    expect(result).toMatchObject({ at: earlier, stamp: { at: earlier, clock: clockA }, lastRefresh: coverage });
    expect(result.lastRefresh.stampRev).toBeUndefined();
    expect(result.preparedReport).toMatchObject({ at: earlier, ageMs: 1000, clock: clockA, lastRefresh: coverage });
    expect(result.preparedReport!.lastRefresh!.stampRev).toBeUndefined();
    const plain = h.manager.report(["host_a"]).hosts.host_a;
    expect(plain).toMatchObject({ at: later, ageMs: 0, clock: { skewMs: 200, worstMs: 200, trusted: true }, lastRefresh: coverage });
    expect(plain.lastRefresh!.stampRev).toBeUndefined();
    const next = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(next.lastRefresh).toMatchObject({ stampRev: 2, current: true });
  });
  it("increments revisions once for serial samples and preserves them on a failed stamp probe", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const first = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(first.lastRefresh).toMatchObject({ stampRev: 1, current: true });
    for (const revision of [2, 3]) {
      h.t.now += 1000; await h.manager.check(run.entry());
      const stamp = h.manager.report(["host_a"]).hosts.host_a.at;
      run.host.down = true;
      const failed = await h.manager.refresh("host_a", performance.now(), async fn => fn());
      expect(failed.lastRefresh).toMatchObject({ status: "failed", stampAt: stamp, stampRev: revision, current: true });
      expect(failed.at).toBe(stamp);
      run.host.down = false;
    }
    h.t.now += 1000;
    const next = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(next.lastRefresh).toMatchObject({ stampRev: 4, current: true, stampAt: h.t.now });
  });
  it("takes refresh coverage after the preceding sweep releases the lock", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const held = gate(); run.host.hold = held.wait;
    const sweep = h.manager.runDue(); await settle(() => run.host.snapshots > 0);
    const pending = h.manager.refresh("host_a", performance.now(), async fn => fn());
    run.host.hold = undefined; run.host.rows = []; held.open(); await sweep;
    expect(run.entry().phase).toBe("clean");
    expect((await pending).lastRefresh).toMatchObject({ status: "complete", unchecked: [] });
  });
  it("does not label a rejected cached proof when recorded groups confirm the row", async () => {
    const h = await harness(); const run = await h.start();
    run.entry().proof = { ...run.host.proofs[0]!, uid: 123 };
    run.entry().groups = [{ pgid: 100, origin: "launcher", leaderStart: run.host.proofs[0]!.leaderStart, startedAt: h.t.now + 1000, members: [] }];
    run.host.proofs = [];
    const result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    const observation = result.observations.get(run.regId)!;
    expect(observation).toMatchObject({ state: "present", members: 1 });
    expect(observation.reason).not.toBe("cached-proof"); expect(observation.evidence).toBeUndefined();
    expect(result.preparedReport!.candidates[0].members).toBe(1);
    expect(result.preparedReport!.candidates[0].evidence).toBeUndefined();
    expect(h.manager.report(["host_a"]).hosts.host_a.candidates[0].evidence).toBeUndefined();
  });
  it("commits no stamp or verdict when a row is reclaimed during cwd classification", async () => {
    const h = await harness(); await h.manager.refresh("host_a", performance.now(), async callback => callback());
    const previous = h.manager.report(["host_a"]).hosts.host_a;
    const run = await h.start(); await h.end(run); h.t.now += MIN;
    for (const row of run.host.rows) row.cwd = "/example/work";
    const original = run.entry(), held = gate(); let entered = false;
    h.t.cwdHook = async () => { entered = true; await held.wait; return { storage: "/example" }; };
    const sweep = h.manager.runDue(); await settle(() => entered);
    expect(original.proof).toBeUndefined();
    original.expiresAt = h.t.now - RUN_TTL_MS; await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    held.open(); await sweep;
    const after = h.manager.report(["host_a"]).hosts.host_a;
    expect(after.at).toBe(previous.at); expect(after.lastRefresh?.current).toBe(true);
    expect(original.lastVerdict).toBeUndefined(); expect(original.proof).toBeUndefined();
    expect(h.events.filter(e => e.useId === run.useId && e.orphan?.stage === "check")).toHaveLength(0);
  });
  it("sets timeout status time and stamp age at finalization", async () => {
    const h = await harness(); await h.manager.refresh("host_a", performance.now(), async callback => callback());
    const stampAt = h.manager.report(["host_a"]).hosts.host_a.at;
    h.t.now += 5_000; h.t.mono = 0; const held = gate(); let queued!: () => void;
    const ready = new Promise<void>(resolve => { queued = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refresh = h.manager.refresh("host_a", 0, async callback => { queued(); await held.wait; callback(); });
      await ready; h.t.now += 28_000; h.t.mono = 28_000; await vi.advanceTimersByTimeAsync(28_000);
      const result = await refresh;
      expect(result.lastRefresh.at).toBe(h.t.now);
      expect(result.preparedReport?.lastRefresh?.at).toBe(h.t.now);
      expect(result.preparedReport?.ageMs).toBe(h.t.now - stampAt);
    } finally { held.open(); vi.useRealTimers(); }
  });
  it("commits no stamp or evidence when a row is reclaimed during thread lookup", async () => {
    const h = await harness(); await h.manager.refresh("host_a", performance.now(), async callback => callback());
    const previous = h.manager.report(["host_a"]).hosts.host_a;
    const run = await h.start(); await h.end(run); h.t.now += MIN;
    const original = run.entry(), held = gate(); h.t.lookupHold = held.wait;
    const sweep = h.manager.runDue(); await settle(() => h.lookupCalls.length > 0);
    expect(original.proof).toBeUndefined();
    original.expiresAt = h.t.now - RUN_TTL_MS; await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    expect(h.manager.find(run.regId)).toBeUndefined(); held.open(); await sweep;
    const after = h.manager.report(["host_a"]).hosts.host_a;
    expect(after.at).toBe(previous.at); expect(after.lastRefresh?.current).toBe(true);
    expect(original.lastVerdict).toBeUndefined(); expect(original.proof).toBeUndefined();
    expect(h.events.filter(e => e.useId === run.useId && e.orphan?.stage === "check")).toHaveLength(0);
  });
  it("keeps unstarted tail rows due when a batch times out after the round limit", async () => {
    const h = await harness(); const runs = [];
    for (let n = 0; n < 4; n++) runs.push(await h.start({ threadId: `thread-${n}`, pgid: 100 + n * 10, launcher: 50 + n }));
    for (const run of runs) await h.end(run);
    h.t.now += MIN; h.t.mono = 0; const due = runs[3]!.entry().nextCheckAt;
    const held = gate(); runs[0]!.host.hold = held.wait;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sweep = h.manager.runDue();
      for (let n = 0; n < 200 && runs[0]!.host.snapshots < 3; n++) await new Promise(resolve => setImmediate(resolve));
      expect(runs[0]!.host.snapshots).toBe(3);
      h.t.mono = 8_000; await vi.advanceTimersByTimeAsync(8_000); await sweep;
      expect(runs[3]!.entry().checks).toBe(0); expect(runs[3]!.entry().nextCheckAt).toBe(due);
    } finally { held.open(); vi.useRealTimers(); }
  });
  it("keeps nested joined results and published refresh status read-only", async () => {
    const h = await harness(); const first = await h.start(); const second = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    const original = first.host.api.snapshot;
    first.host.api.snapshot = async (id, input, signal) => { if (input.regIds.includes(second.regId)) throw new Error("unavailable"); return original(id, input, signal); };
    const held = gate(); let queued = false;
    const publish = async (callback: () => void) => { queued = true; await held.wait; callback(); };
    const one = h.manager.refresh("host_a", performance.now(), publish); await settle(() => queued);
    const two = h.manager.refresh("host_a", performance.now(), publish); held.open();
    const result = await one; expect(await two).toBe(result);
    expect(result.lastRefresh.uncheckedRows?.[0]?.regId).toBe(second.regId);
    expect(() => result.observations.set("injected", result.observations.get(first.regId)!)).toThrow();
    expect(() => result.observations.forEach((_value, _key, map) => map.clear())).toThrow();
    expect(() => (result.observations.valueOf() as Map<string, unknown>).clear()).toThrow();
    expect(Reflect.set(result.observations.get(first.regId)!.entry, "reason", "changed")).toBe(false);
    expect(Reflect.set(result.entries[0]!, "reason", "changed")).toBe(false);
    expect(Reflect.set(result.preparedReport!, "registered", 0)).toBe(false);
    expect(Reflect.set(result.lastRefresh.uncheckedRows![0]!, "reason", "changed")).toBe(false);
    expect((await two).observations.has("injected")).toBe(false);
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh?.uncheckedRows?.[0]?.reason).not.toBe("changed");
  });
  it("does not prepare a timeout after late delivery of a stalled probe timer", async () => {
    const h = await harness(); await h.start(); h.t.mono = 0;
    const host = h.hosts.get("host_a")!, held = gate(); host.hold = held.wait;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refresh = h.manager.refresh("host_a", 0, async () => new Promise<void>(() => {}));
      await vi.advanceTimersByTimeAsync(0); expect(host.snapshots).toBe(1);
      let clones = 0, sorts = 0; const originalClone = globalThis.structuredClone, originalSort = Array.prototype.sort;
      const clone = vi.spyOn(globalThis, "structuredClone").mockImplementation(((...args: Parameters<typeof structuredClone>) => { clones++; return originalClone(...args); }) as typeof structuredClone);
      const sort = vi.spyOn(Array.prototype, "sort").mockImplementation(function (this: unknown[], compare?: (a: unknown, b: unknown) => number) { if (new Error().stack?.includes("orphan-manager.ts")) sorts++; return originalSort.call(this, compare); });
      h.t.mono = 30_000; await vi.advanceTimersByTimeAsync(30_000);
      const result = await refresh;
      expect(result.preparedReport?.registered).toBe(1); expect(clones).toBe(0); expect(sorts).toBe(0);
      clone.mockRestore(); sort.mockRestore(); held.open();
    } finally { held.open(); vi.restoreAllMocks(); vi.useRealTimers(); }
  });
  it("rejects an expired manual waiter at handoff before its timeout callback", async () => {
    let clock = 0; const performanceClock = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const lock = new ProbeLock(), h = await harness({ probeLock: lock, accounting: () => ({ rev: 1, leases: [] }) }); h.t.mono = 0;
    const release = lock.tryAcquire("host_a")!;
    try {
      const refresh = h.manager.refresh("host_a", 0, async callback => callback());
      clock = 20_001; h.t.mono = clock; release();
      const result = await refresh;
      expect(result.reason).toBe("sweep-busy"); expect(h.hosts.get("host_a")!.snapshots).toBe(0);
      expect(result.accounting).toBeUndefined();
      expect(decideWindow({ hostId: "host_a", result }).refusal?.code).toBe("sweep-busy");
      expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
    } finally { release(); performanceClock.mockRestore(); }
  });
  it("skips an expired sweep waiter at handoff before its timeout callback", async () => {
    let clock = 0; const performanceClock = vi.spyOn(performance, "now").mockImplementation(() => clock);
    const lock = new ProbeLock(), h = await harness({ probeLock: lock });
    const run = await h.start(); await h.end(run); h.t.now += MIN; h.t.mono = 0;
    const before = structuredClone(run.entry()), release = lock.tryAcquire("host_a")!;
    try {
      const sweep = h.manager.runDue(); clock = 45_001; h.t.mono = clock; release(); await sweep;
      expect(run.entry()).toEqual(before); expect(run.host.snapshots).toBe(0);
    } finally { release(); performanceClock.mockRestore(); }
  });
  it("rejects an empty stamp when the budget expires between probe return and its caller", async () => {
    const h = await harness(); h.t.mono = 0; const host = h.hosts.get("host_a")!, original = host.api.snapshot;
    host.api.snapshot = async (id, input, signal) => {
      const snap = await original(id, input, signal); const states = snap.proofStates;
      Object.defineProperty(snap, "proofStates", { get() { h.t.mono = 25_000; return states; } });
      return snap;
    };
    const result = await h.manager.refresh("host_a", 0, async callback => callback());
    expect(result).toMatchObject({ good: false, at: 0, reason: "probe-timeout", lastRefresh: { status: "failed" } });
  });
  it("keeps a registration in the prepared timeout when cutoff timers arrive late", async () => {
    const h = await harness(); await h.start(); h.t.mono = 0;
    const held = gate(); let queued!: () => void; const ready = new Promise<void>(resolve => { queued = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refreshing = h.manager.refresh("host_a", 0, async callback => { queued(); await held.wait; callback(); });
      await ready; h.t.mono = 10_000; const added = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
      let clones = 0, sorts = 0;
      const originalClone = globalThis.structuredClone, originalSort = Array.prototype.sort;
      const clone = vi.spyOn(globalThis, "structuredClone").mockImplementation(((...args: Parameters<typeof structuredClone>) => { clones++; return originalClone(...args); }) as typeof structuredClone);
      const sort = vi.spyOn(Array.prototype, "sort").mockImplementation(function (this: unknown[], compare?: (a: unknown, b: unknown) => number) { if (new Error().stack?.includes("orphan-manager.ts")) sorts++; return originalSort.call(this, compare); });
      h.t.mono = 30_000; await vi.advanceTimersByTimeAsync(30_000);
      const result = await refreshing;
      expect(result.preparedReport?.registered).toBe(2);
      expect(result.lastRefresh.unchecked).toContain(added.regId);
      expect(clones).toBe(0); expect(sorts).toBe(0);
      clone.mockRestore(); sort.mockRestore(); held.open(); await Promise.resolve();
    } finally { held.open(); vi.restoreAllMocks(); vi.useRealTimers(); }
  });
  it("does not notify a row reclaimed while its check audit is held", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const held = gate(); let inAudit = false;
    h.t.auditHook = async event => { if (event.orphan?.stage === "check") { inAudit = true; await held.wait; } };
    const sweep = h.manager.runDue(); await settle(() => inAudit);
    run.entry().expiresAt = h.t.now - RUN_TTL_MS; await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    expect(h.manager.find(run.regId)).toBeUndefined(); held.open(); await sweep;
    expect(h.notices).toHaveLength(0);
  });
  it("skips a queued sweep when reporting is disabled during a manual refresh", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const held = gate(); run.host.hold = held.wait;
    const refresh = h.manager.refresh("host_a", performance.now(), async callback => callback());
    await settle(() => run.host.snapshots === 1);
    const before = structuredClone(run.entry()), events = h.events.length;
    const sweep = h.manager.runDue(); h.t.mode = "off"; held.open(); await refresh; await sweep;
    expect(run.entry()).toEqual(before); expect(h.events).toHaveLength(events); expect(h.notices).toHaveLength(0);
  });
  it("serves a queued sweep before the next manual refresh", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const probeHeld = gate(), auditHeld = gate(); run.host.hold = probeHeld.wait; h.t.auditHold = auditHeld.wait;
    const first = h.manager.refresh("host_a", performance.now(), async callback => callback());
    await settle(() => run.host.snapshots === 1);
    const sweep = h.manager.runDue(); run.host.hold = undefined; probeHeld.open(); await first;
    await settle(() => h.events.some(e => e.orphan?.stage === "check"));
    const count = run.host.snapshots;
    const second = h.manager.refresh("host_a", performance.now(), async callback => callback());
    await Promise.resolve(); await Promise.resolve(); expect(run.host.snapshots).toBe(count);
    h.t.auditHold = undefined; auditHeld.open(); await sweep;
    expect((await second).good).toBe(true); expect(run.host.snapshots).toBeGreaterThan(count);
  });
  it("keeps the previous stamp and refresh status together until publication", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!;
    await h.manager.refresh("host_a", performance.now(), async callback => callback());
    const previous = h.manager.report(["host_a"]).hosts.host_a;
    h.t.now += 1000; const held = gate(); host.hold = held.wait;
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback());
    await settle(() => host.snapshots === 2);
    const during = h.manager.report(["host_a"]).hosts.host_a;
    expect(during.at).toBe(previous.at); expect(during.lastRefresh).toEqual(previous.lastRefresh);
    held.open(); await refreshing;
    expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(h.t.now);
  });
  it("drops an observed row reclaimed before publication and marks registration-changed", async () => {
    const h = await harness(); const run = await h.start(); const held = gate(); let queued = false;
    const refresh = h.manager.refresh("host_a", performance.now(), async callback => { queued = true; await held.wait; callback(); });
    await settle(() => queued);
    run.entry().expiresAt = h.t.now - RUN_TTL_MS;
    await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 }); held.open();
    const result = await refresh;
    expect(result.observations.has(run.regId)).toBe(false);
    expect(result.uncheckedReasons[run.regId]).toBe("registration-changed");
    expect(result.lastRefresh.status).toBe("partial");
  });
  it("keeps a refresh behind every batch in one sweep round", async () => {
    const h = await harness(); const runs = [];
    for (let n = 0; n < 4; n++) runs.push(await h.start({ threadId: `thread-${n}`, pgid: 100 + n * 10, launcher: 50 + n }));
    for (const run of runs) await h.end(run);
    h.t.now += MIN; h.t.mono = 0;
    const held = gate(); h.t.auditHold = held.wait;
    const sweep = h.manager.runDue(); await settle(() => h.events.filter(e => e.orphan?.stage === "check").length === 3);
    const refresh = h.manager.refresh("host_a", 0, async callback => callback());
    await Promise.resolve(); expect(runs[0]!.host.requests).toHaveLength(3);
    h.t.auditHold = undefined; held.open(); await sweep; await refresh;
    const requests = runs[0]!.host.requests;
    expect(requests.slice(0, 4).map(request => request.regIds.length)).toEqual([1, 1, 1, 1]);
    expect(requests[4]!.regIds).toEqual([]);
  });
  it("accepts registration and scheduling writes while a sweep waits for a manual refresh", async () => {
    const h = await harness(); const first = await h.start();
    const held = gate(); first.host.hold = held.wait;
    const refresh = h.manager.refresh("host_a", performance.now(), async callback => callback());
    await settle(() => first.host.snapshots === 1);
    const second = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    await h.end(first); await h.manager.threadEnded(first.entry().threadId);
    expect(first.entry().endedAt).toBeDefined(); expect(h.manager.find(second.regId)).toBeDefined();
    h.t.now += MIN; const scheduled = h.manager.runDue();
    await Promise.resolve(); await Promise.resolve();
    expect(first.entry().checks).toBe(0); expect(first.host.snapshots).toBe(1);
    expect(stages(h)).not.toContain("check:live-thread");
    held.open(); await refresh; await scheduled;
    expect(first.entry().checks).toBe(1);
  });
  it("freezes failed refresh age from the preceding round even if a later round stamps again", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const held = gate(); h.t.auditHold = held.wait;
    const round = h.manager.runDue(); await settle(() => h.events.some(e => e.orphan?.stage === "check"));
    const stampedAt = h.t.now;
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback());
    h.t.now += 1000; run.host.down = true; h.t.auditHold = undefined; held.open(); await round;
    const result = await refreshing;
    expect(result).toMatchObject({ good: false, stamp: { at: stampedAt } });
    expect(result.preparedReport).toMatchObject({ at: stampedAt, ageMs: 1000 });
    h.t.now += 1000; run.host.down = false; run.entry().nextCheckAt = h.t.now; await h.manager.runDue();
    expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(h.t.now);
    expect(result.preparedReport).toMatchObject({ at: stampedAt, ageMs: 1000 });
  });
  it("runs cleanup for a machine with no due checks", async () => {
    const h = await harness(); const run = await h.start();
    run.entry().expiresAt = h.t.now - 1; run.entry().nextCheckAt = null;
    await h.manager.runDue();
    expect(run.entry().phase).toBe("expired");
    expect(stages(h)).toContain("expired:evidence-expired");
    expect(run.host.snapshots).toBe(0);
  });
  it("does not write a sweep verdict or stamp for a row reclaimed during its probe", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const held = gate(); run.host.hold = held.wait;
    const sweep = h.manager.runDue(); await settle(() => run.host.snapshots === 1);
    run.entry().expiresAt = h.t.now - RUN_TTL_MS;
    await h.start({ threadId: "thr_b" });
    expect(h.manager.find(run.regId)).toBeUndefined();
    held.open(); await sweep;
    expect(h.events.filter(e => e.useId === run.useId && e.orphan?.stage === "check")).toHaveLength(0);
    expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(0);
  });
  it("keeps acquisition-relative probe and commit cutoffs after cold readiness and contention", async () => {
    const lock = new ProbeLock(), h = await harness({ probeLock: lock }); const run = await h.start();
    const lockRelease = lock.tryAcquire("host_a")!, hostHeld = gate(), publishHeld = gate();
    const original = run.host.api.snapshot; let publishStarted!: () => void;
    const queued = new Promise<void>(resolve => { publishStarted = resolve; });
    run.host.api.snapshot = async (id, input, signal) => { if (input.regIds.length) await hostHeld.wait; return original(id, input, signal); };
    h.t.mono = 9_000; vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refresh = h.manager.refresh("host_a", 0, async callback => { publishStarted(); await publishHeld.wait; callback(); });
      h.t.mono = 28_000; await vi.advanceTimersByTimeAsync(19_000); lockRelease();
      await vi.advanceTimersByTimeAsync(0);
      h.t.mono = 36_000; await vi.advanceTimersByTimeAsync(8_000); await queued;
      h.t.mono = 53_000; await vi.advanceTimersByTimeAsync(17_000);
      h.t.mono = 55_999; await vi.advanceTimersByTimeAsync(2_999);
      h.t.mono = 56_000; await vi.advanceTimersByTimeAsync(1);
      const result = await refresh;
      expect(result).toMatchObject({ good: false, reason: "publish-timeout" });
      expect(result.preparedReport?.registered).toBe(1);
      expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
      publishHeld.open(); hostHeld.open(); await Promise.resolve();
      expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
    } finally { lockRelease(); hostHeld.open(); publishHeld.open(); vi.useRealTimers(); }
  });
  it("returns a prepared timeout without collection or sorting after the probe cutoff", async () => {
    const h = await harness(); await h.start(); h.t.mono = 0;
    const held = gate(); let queued!: () => void;
    const queuedPromise = new Promise<void>(resolve => { queued = resolve; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refresh = h.manager.refresh("host_a", 0, async callback => { queued(); await held.wait; callback(); });
      await queuedPromise;
      h.t.mono = 25_000; await vi.advanceTimersByTimeAsync(25_000);
      let clones = 0, sorts = 0;
      const originalClone = globalThis.structuredClone, originalSort = Array.prototype.sort;
      const clone = vi.spyOn(globalThis, "structuredClone").mockImplementation(((...args: Parameters<typeof structuredClone>) => { clones++; return originalClone(...args); }) as typeof structuredClone);
      const sort = vi.spyOn(Array.prototype, "sort").mockImplementation(function (this: unknown[], compare?: (a: unknown, b: unknown) => number) {
        if (new Error().stack?.includes("orphan-manager.ts")) sorts++;
        return originalSort.call(this, compare);
      });
      h.t.mono = 28_000; await vi.advanceTimersByTimeAsync(3000);
      const result = await refresh;
      expect(result).toMatchObject({ good: false, reason: "publish-timeout" });
      expect(result.preparedReport?.registered).toBe(1);
      expect(clones).toBe(0); expect(sorts).toBe(0);
      clone.mockRestore(); sort.mockRestore(); held.open(); await Promise.resolve();
      expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });
  it("skips a contended sweep after 45 seconds before any mutation", async () => {
    const lock = new ProbeLock(), h = await harness({ probeLock: lock });
    const run = await h.start(); await h.end(run); h.t.now += MIN;
    const stale = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 }); stale.entry().expiresAt = h.t.now - 1;
    const release = lock.tryAcquire("host_a")!;
    const before = structuredClone(run.entry()), staleBefore = structuredClone(stale.entry()), events = h.events.length;
    const previous = h.manager.report(["host_a"]).hosts.host_a;
    vi.useFakeTimers();
    try {
      const sweep = h.manager.runDue(); await vi.advanceTimersByTimeAsync(44_999);
      expect(run.entry()).toEqual(before);
      await vi.advanceTimersByTimeAsync(1); await sweep;
      expect(run.entry()).toEqual(before); expect(stale.entry()).toEqual(staleBefore); expect(h.events).toHaveLength(events);
      expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(previous.at);
      expect(run.host.snapshots).toBe(0);
    } finally { release(); vi.useRealTimers(); }
    await h.manager.runDue(); expect(run.entry().checks).toBe(1); expect(stale.entry().phase).toBe("expired");
  });
  it("holds the round lock until a live sibling settles after another task rejects", async () => {
    const h = await harness(); const first = await h.start(); const second = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    await h.end(first); await h.end(second); h.t.now += MIN;
    const held = gate(); let siblingWaiting = false;
    h.t.auditHook = async event => {
      if (event.useId === first.useId) throw new Error("audit failed");
      if (event.useId === second.useId) { siblingWaiting = true; await held.wait; }
    };
    h.t.warnHook = () => { throw new Error("warning failed"); };
    const round = h.manager.runDue(); await settle(() => siblingWaiting);
    const before = first.host.snapshots;
    const refresh = h.manager.refresh("host_a", performance.now(), async callback => callback());
    await Promise.resolve(); await Promise.resolve();
    expect(first.host.snapshots).toBe(before);
    h.t.auditHook = undefined; h.t.warnHook = undefined; held.open(); await round;
    expect((await refresh).good).toBe(true); expect(first.host.snapshots).toBeGreaterThan(before);
  });
  it("starts no new sweep batch after five seconds while completing the held batch", async () => {
    const h = await harness(); const runs = [];
    for (let n = 0; n < 4; n++) runs.push(await h.start({ threadId: `thread-${n}`, pgid: 100 + n * 10, launcher: 50 + n }));
    for (const run of runs) await h.end(run);
    h.t.now += MIN; h.t.mono = 0;
    const held = gate(); h.t.auditHold = held.wait;
    const scheduled = h.manager.runDue(); await settle(() => h.events.filter(e => e.orphan?.stage === "check").length === 3);
    h.t.mono = 6000; h.t.auditHold = undefined; held.open(); await scheduled;
    expect(runs.slice(0, 3).map(run => run.entry().checks)).toEqual([1, 1, 1]);
    expect(runs[3]!.entry().checks).toBe(0);
    expect(runs[3]!.entry().nextCheckAt).toBe(h.t.now);
  });
  it("releases the probe lock after a publication error", async () => {
    const h = await harness();
    await expect(h.manager.refresh("host_a", performance.now(), async () => { throw new Error("dispatcher failed"); })).rejects.toThrow("dispatcher failed");
    const next = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(next.good).toBe(true);
  });
  it("rejects an empty host stamp that returns after the probe cutoff", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, held = gate(); host.hold = held.wait; h.t.mono = 0;
    const refresh = h.manager.refresh("host_a", 0, async callback => callback());
    await settle(() => host.snapshots === 1); h.t.mono = 26_000; held.open();
    const result = await refresh;
    expect(result).toMatchObject({ good: false, at: 0, reason: "probe-timeout", lastRefresh: { status: "failed", unchecked: [] } });
  });
  it.each([0, -1000])("marks a prior refresh stale when the next stamp changes by %d ms", async offset => {
    const h = await harness(); const run = await h.start(); const original = run.host.api.snapshot;
    run.host.api.snapshot = async (id, input, signal) => { if (input.regIds.length) throw new Error("row unavailable"); return original(id, input, signal); };
    const result = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(result.lastRefresh.status).toBe("partial");
    const priorStamp = result.at;
    run.host.api.snapshot = original; h.t.now += offset; run.entry().nextCheckAt = h.t.now;
    await h.manager.runDue();
    const report = h.manager.report(["host_a"]);
    expect(report.hosts.host_a.at).toBe(priorStamp + offset);
    expect(report.hosts.host_a.lastRefresh?.current).toBe(false);
    expect(orphanLines(report).join("\n")).toContain("last refresh older than the report");
  });
  it("shows cached proof provenance on a pending fresh observation", async () => {
    const h = await harness(); const run = await h.start();
    run.entry().proof = run.host.proofs[0]; run.host.proofs = [];
    const result = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    const report = h.manager.report(["host_a"], result.observations, new Map([["host_a", result]]));
    expect(report.hosts.host_a.candidates[0]).toMatchObject({ reason: "observed-now", storedReason: "registered", evidence: "cached-proof" });
    expect(orphanLines(report).join("\n")).toContain("(cached proof)");
  });
  it("registers at full capacity while a refresh holds the lock by reclaiming retained-ended evidence", async () => {
    const h = await harness(); const first = await h.start();
    const held = gate(); first.host.hold = held.wait;
    const abort = new AbortController();
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback(), abort.signal);
    await settle(() => first.host.snapshots === 1);
    const entry = first.entry(); entry.phase = "bound"; entry.proof = first.host.proofs[0]; entry.expiresAt = h.t.now - RUN_TTL_MS;
    for (let n = 1; n < RUN_MAX; n++) h.manager.entries.push({ ...structuredClone(entry), regId: `live-${n}`, useId: `use-live-${n}`, phase: "issued", proof: undefined, expiresAt: h.t.now + RUN_TTL_MS });
    const next = await h.start({ threadId: "thr_b" });
    expect(h.manager.find(first.regId)).toBeUndefined();
    expect(h.manager.find(next.regId)?.phase).toBe("issued");
    expect(stages(h)).toContain("expired:evidence-expired");
    abort.abort(); await expect(refreshing).rejects.toThrow("canceled"); held.open();
  });
  it("returns sweep-busy after a manual wait without writing, then releases the round", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const hold = gate(); h.t.auditHold = hold.wait;
    const round = h.manager.runDue(); await settle(() => h.events.some(e => e.orphan?.stage === "check"));
    const before = h.manager.report(["host_a"]).hosts.host_a;
    vi.useFakeTimers();
    try {
      const refresh = h.manager.refresh("host_a", performance.now(), async callback => callback());
      await vi.advanceTimersByTimeAsync(20_001);
      const result = await refresh;
      expect(result).toMatchObject({ good: false, reason: "sweep-busy" });
      expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toEqual(before.lastRefresh);
      expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(before.at);
    } finally { vi.useRealTimers(); h.t.auditHold = undefined; hold.open(); await round; }
  });
});

describe("schedule", () => {
  it("backs off 1, 2, 4, 8, 16, 32 then 60 minutes", () => {
    expect(BACKOFF_MS.map(ms => ms / MIN)).toEqual([1, 2, 4, 8, 16, 32, 60]);
    expect([0, 1, 2, 3, 4, 5, 6, 7, 20].map(n => nextDelay(n) / MIN)).toEqual([1, 2, 4, 8, 16, 32, 60, 60, 60]);
  });
  it("probes only when a registered use ends, one minute later, and never earlier", async () => {
    const h = await harness(); const run = await h.start();
    await h.advance(5 * MIN);
    expect(run.host.snapshots).toBe(0);
    await h.end(run);
    expect(run.entry().nextCheckAt).toBe(h.t.now + MIN);
    await h.advance(30_000); expect(run.host.snapshots).toBe(0);
    await h.advance(30_000); expect(run.host.snapshots).toBe(1);
  });
  it("repeats at 2, 4, 8 minutes while leftovers remain, deduplicates a concurrent pass, resumes after a reload and stops after a clean snapshot", async () => {
    const h = await harness(); const run = await h.start();
    await h.end(run); await h.advance(MIN);
    expect(run.entry().nextCheckAt).toBe(h.t.now + 2 * MIN);
    await Promise.all([h.advance(2 * MIN), h.manager.runDue()]);
    expect(run.host.snapshots).toBe(2);
    expect(run.entry().nextCheckAt).toBe(h.t.now + 4 * MIN);
    const reloaded = await h.reload();
    h.t.now += 4 * MIN; await reloaded.runDue();
    expect(run.host.snapshots).toBe(3);
    expect(reloaded.find(run.regId)!.nextCheckAt).toBe(h.t.now + 8 * MIN);
    run.host.rows = []; h.t.now += 8 * MIN; await reloaded.runDue();
    expect(reloaded.find(run.regId)).toMatchObject({ phase: "clean", nextCheckAt: null });
    const before = run.host.snapshots; h.t.now += 3600_000; await reloaded.runDue();
    expect(run.host.snapshots).toBe(before);
  });
  it("makes an ETA reached while the use still runs a probe-only check", async () => {
    const h = await harness(); const run = await h.start({ estMs: 5 * MIN });
    h.status.set("thr_a", "archived");
    await h.advance(5 * MIN); await h.manager.sync();
    expect(run.entry().nextCheckAt).toBe(h.t.now + MIN - 0);
    await h.advance(MIN);
    expect(run.host.snapshots).toBe(1);
    expect(run.entry()).toMatchObject({ lastVerdict: "active", nextCheckAt: null });
  });
  it("brings the check forward when the thread is archived, but not before one minute after the end", async () => {
    const h = await harness(); const run = await h.start();
    await h.end(run); await h.advance(MIN); await h.advance(2 * MIN);
    expect(run.entry().nextCheckAt).toBe(h.t.now + 4 * MIN);
    await h.manager.threadEnded("thr_a");
    expect(run.entry().nextCheckAt).toBe(h.t.now);
    await h.manager.runDue(); expect(run.host.snapshots).toBe(3);
    // Before one minute has passed since the end, archiving cannot pull the first check earlier.
    const early = await harness(); const fresh = await early.start();
    await early.end(fresh); await early.manager.threadEnded("thr_a");
    expect(fresh.entry().nextCheckAt).toBe(fresh.entry().endedAt! + MIN);
  });
});

describe("report only", () => {
  it("reports a live thread once and never touches its processes", async () => {
    const h = await harness(); const run = await h.start();
    await h.end(run); await h.advance(MIN); await h.advance(2 * MIN); await h.advance(4 * MIN);
    expect(h.notices).toHaveLength(1); expect(h.notices[0].threadId).toBe("thr_a");
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ registered: 1, counters: { live: 1 }, candidates: [{ verdict: "live-thread", members: 2, groups: 1 }] });
  });
  it("archived or deleted threads are only reported", async () => {
    for (const status of ["archived", "deleted"] as const) {
      const h = await harness({ mode: "report" }); const run = await h.start(); h.status.set("thr_a", status);
      run.host.rows = run.host.rows.filter(r => r.pid !== 50);
      await h.end(run); await h.advance(MIN);
      expect(run.entry().lastVerdict).toBe("would-stop");
      expect(h.manager.report(["host_a"]).hosts.host_a.counters.wouldStop).toBe(1);
    }
  });
  it("off mode issues no registration and runs no check", async () => {
    const h = await harness({ mode: "off" });
    h.state.leases.push({ id: "lease-1", hostId: "host_a", grantedAt: T0, estMs: MIN, uses: [{ id: "use-1", threadId: "thr_a", expiresAt: T0 + MIN }] });
    expect(await h.manager.register("thr_a", "use-1")).toEqual({ regId: null, reason: "off" });
    await h.advance(10 * MIN); expect(h.hosts.get("host_a")!.snapshots).toBe(0);
  });
  it("registers only a use that is granted to the asking thread", async () => {
    const h = await harness();
    expect(await h.manager.register("thr_a", "use-9")).toMatchObject({ regId: null, reason: "not-granted" });
    h.state.leases.push({ id: "lease-1", hostId: "host_a", grantedAt: T0, estMs: MIN, uses: [{ id: "use-1", threadId: "thr_b", expiresAt: T0 + MIN }] });
    expect(await h.manager.register("thr_a", "use-1")).toMatchObject({ regId: null, reason: "not-granted" });
  });
  it("caps the registry per host, counts the overflow and keeps later registrations out of cleanup", async () => {
    const h = await harness();
    for (let i = 0; i < RUN_MAX; i++) h.manager.entries.push({ regId: `reg-${String(i).padStart(24, "0")}`, hostId: "host_a", threadId: "thr_a", useId: `u${i}`, leaseId: "l", issuedAt: T0, expiresAt: T0 + RUN_TTL_MS, phase: "issued", groups: [], nextCheckAt: null, reason: "registered", checks: 0 });
    for (const [index, phase] of [[0, "expired"], [1, "unbound"]] as const) {
      const entry = h.manager.entries[index]!; entry.phase = phase;
      entry.groups = [{ pgid: index + 10, origin: "launcher", leaderStart: null, startedAt: T0, members: [] }];
    }
    h.state.leases.push({ id: "lease-1", hostId: "host_a", grantedAt: T0, estMs: MIN, uses: [{ id: "use-1", threadId: "thr_a", expiresAt: T0 + MIN }] });
    expect(await h.manager.register("thr_a", "use-1")).toEqual({ regId: null, reason: "registry-full" });
    expect(h.manager.report(["host_a"]).hosts.host_a.overflow).toBe(1);
  });
  it("shows at most 100 candidate rows per host and counts the rest", async () => {
    const h = await harness();
    for (let i = 0; i < 130; i++) h.manager.entries.push({ regId: `reg-${String(i).padStart(24, "0")}`, hostId: "host_a", threadId: "thr_a", useId: `u${i}`, leaseId: "l", issuedAt: T0, expiresAt: T0 + RUN_TTL_MS, phase: "bound", groups: [], nextCheckAt: null, reason: "thread-live", checks: 1, lastVerdict: "live-thread", lastAt: T0 + i, groupsLeft: 1, membersLeft: 1 });
    const report = h.manager.report(["host_a"]).hosts.host_a;
    expect(report.candidates).toHaveLength(100); expect(report.skipped).toBe(30);
    expect(JSON.stringify(report)).not.toMatch(/cwd|argv|env/);
  });
  it("expired evidence is reported once and never acted on", async () => {
    const h = await harness(); const run = await h.start();
    await h.end(run); h.status.set("thr_a", "archived");
    h.t.now += RUN_TTL_MS + MIN; await h.manager.runDue(); await h.manager.runDue();
    expect(stages(h).filter(s => s.startsWith("expired"))).toEqual(["expired:evidence-expired"]);
    expect(h.manager.report(["host_a"]).hosts.host_a.counters.expired).toBe(1);
  });
});


describe("decision shown in the report", () => {
  const ready = async (host = ["host_a"]) => { const h = await harness({ hosts: host }); const run = await h.start(); h.status.set("thr_a", "archived"); return { h, run }; };
  it("says would-stop once the launcher is confirmed gone by pid and start time, and the probe never leaves a trace on the machine", async () => {
    const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ phase: "bound", lastVerdict: "would-stop", reason: "launcher-ended", groupsLeft: 1, membersLeft: 2 });
    expect(Object.keys(createApi(h))).toEqual(["snapshot"]);
    expect(stages(h)).toEqual(["check:would-stop"]);
    expect(JSON.stringify(h.events)).not.toMatch(/cwd|argv|"env"/);
  });
  it("a reused launcher pid counts as the launcher having ended", async () => {
    const { h, run } = await ready();
    run.host.rows = run.host.rows.map(r => r.pid === 50 ? { ...r, start: at(T0 + 999), startedAt: T0 + 999 } : r);
    await h.end(run); await h.advance(MIN);
    expect(run.entry().lastVerdict).toBe("would-stop");
  });
  it("waits for the launcher: wait-launcher until it ends or ten minutes of confirmed archiving pass", async () => {
    const { h, run } = await ready();
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "wait-launcher", confirmedSince: h.t.now });
    expect(run.entry().nextCheckAt).toBeLessThanOrEqual(h.t.now + 2 * MIN);
    await h.advance(5 * MIN); expect(run.entry().lastVerdict).toBe("wait-launcher");
    await h.advance(GRACE_MS); await h.advance(0);
    expect(run.entry()).toMatchObject({ lastVerdict: "would-stop", reason: "grace-elapsed" });
  });
  it("unarchiving restarts the ten-minute confirmation", async () => {
    const { h, run } = await ready();
    await h.end(run); await h.advance(MIN);
    const first = run.entry().confirmedSince!;
    h.status.set("thr_a", "live"); await h.advance(2 * MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "live-thread", confirmedSince: undefined });
    h.status.set("thr_a", "archived"); await h.advance(2 * MIN); await h.advance(8 * MIN);
    expect(run.entry().lastVerdict).toBe("wait-launcher");
    expect(run.entry().confirmedSince).toBeGreaterThan(first);
  });
  it.each<[string, Status]>([["a lookup error", "error"], ["no record", "missing"]])("%s is never a deletion: status-unknown", async (_name, status) => {
    const { h, run } = await ready(); h.status.set("thr_a", status);
    run.host.rows = run.host.rows.filter(r => r.pid !== 50); await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "status-unknown", confirmedSince: undefined }); expect(h.notices).toEqual([]);
  });
  it("a use or lease still accounted appears as pending", async () => {
    const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    await h.manager.sync(); h.t.now += 20 * MIN; await h.manager.sync(); await h.manager.runDue(); await h.advance(MIN);
    expect(h.manager.report(["host_a"]).hosts.host_a.candidates).toMatchObject([{ verdict: "pending", useId: run.useId, leaseId: run.lease.id }]);
  });
  it("a use that ended while its lease is still held is checked as active, and the lease's own end resumes the checks", async () => {
    const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    run.lease.uses = []; await h.manager.sync(); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "active", nextCheckAt: null });
    h.state.leases = []; await h.manager.sync();
    expect(run.entry().nextCheckAt).toBe(h.t.now + MIN);
    await h.advance(MIN); expect(run.entry().lastVerdict).toBe("would-stop");
  });
  it("a shared group, a reused PID, a mixed session and the host's own process are unknown, not candidates", async () => {
    for (const make of ["shared", "reuse", "session", "self"] as const) {
      const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
      if (make === "shared") { await h.start({ threadId: "thr_b", launcher: 51 }); run.host.rows = run.host.rows.filter((r, i, all) => all.findIndex(x => x.pid === r.pid) === i && r.pid !== 50); }
      if (make === "reuse") run.host.rows = run.host.rows.map(r => r.pid === 100 ? { ...r, start: at(T0 + 777), startedAt: T0 + 777 } : r);
      if (make === "session") run.host.rows.push(row(102, 100, 100, T0 + 3000, "s2"));
      if (make === "self") run.host.rows.push(row(9000, 1, 100, T0 + 3000));
      await h.end(run); await h.advance(MIN);
      expect(run.entry().lastVerdict, make).toBe("unknown");
    }
  });
  it("an unavailable host never counts as clean, and does not delay another host", async () => {
    const h = await harness({ hosts: ["host_a", "host_b"] });
    const a = await h.start({ hostId: "host_a" }), b = await h.start({ hostId: "host_b", threadId: "thr_b" });
    h.status.set("thr_a", "archived"); h.status.set("thr_b", "archived");
    a.host.rows = a.host.rows.filter(r => r.pid !== 50); b.host.down = true;
    await h.end(a); await h.end(b); await h.advance(MIN);
    expect(a.entry().lastVerdict).toBe("would-stop"); expect(b.entry()).toMatchObject({ lastVerdict: "unknown", reason: "probe-failed" });
    const report = h.manager.report(["host_a", "host_b"]).hosts;
    expect(report.host_a.counters.wouldStop).toBe(1); expect(report.host_b.counters.unknown).toBe(1);
    expect(b.entry().nextCheckAt).toBe(h.t.now + 2 * MIN);
  });
  it("a run whose launcher never wrote a proof is retried with backoff, then unbound and not checked again", async () => {
    const h = await harness(); const run = await h.start(); run.host.proofs = [];
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ phase: "issued", reason: "no-proof", nextCheckAt: h.t.now + 2 * MIN, proofMissing: 1 });
    await h.advance(2 * MIN); expect(run.entry()).toMatchObject({ phase: "issued", nextCheckAt: h.t.now + 4 * MIN, proofMissing: 2 });
    await h.advance(4 * MIN);
    expect(run.entry()).toMatchObject({ phase: "unbound", nextCheckAt: null, reason: "no-proof", proofMissing: 3 });
    const before = run.host.snapshots; await h.advance(3600_000); expect(run.host.snapshots).toBe(before);
  });
});
const settle = async (until: () => boolean) => { for (let i = 0; i < 200 && !until(); i++) await new Promise(r => setTimeout(r, 0)); };
const gate = () => { let open!: () => void; const wait = new Promise<void>(r => { open = r; }); return { wait, open }; };

describe("review fixes", () => {
  const ready = async () => { const h = await harness(); const run = await h.start(); h.status.set("thr_a", "archived"); return { h, run }; };
  it("a clean or stale peer's group and a recycled pid never make a later run a shared group", async () => {
    const h = await harness(); const first = await h.start({ launcher: 50 });
    await h.end(first); first.host.rows = []; await h.advance(MIN);
    expect(first.entry().phase).toBe("clean");
    h.t.now += 5 * MIN;
    const second = await h.start({ threadId: "thr_b", launcher: 51 }); h.status.set("thr_b", "archived");
    second.host.rows = second.host.rows.filter(r => r.pid !== 51);
    await h.end(second); await h.advance(MIN);
    expect(second.entry()).toMatchObject({ lastVerdict: "would-stop", reason: "launcher-ended" });
  });
  it("a waiting peer whose recorded group leader is not the live process of that pid is no shared group either", async () => {
    const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    const peer = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    run.host.proofs = run.host.proofs.map(p => p.regId === peer.regId ? { ...p, pgid: 100, leaderPid: 100, leaderStart: at(T0 + 123_000) } : p);
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "would-stop", reason: "launcher-ended" });
    // The same peer with the matching leader identity is a real conflict.
    run.host.proofs = run.host.proofs.map(p => p.regId === peer.regId ? { ...p, leaderStart: at(T0 + 1000) } : p);
    await h.advance(2 * MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "unknown", reason: "shared-group" });
  });
  it("keeps the one-minute minimum after the lease's end even when the thread is archived at once", async () => {
    const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    run.lease.uses = []; await h.manager.sync(); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "active", nextCheckAt: null });
    h.t.now += 7 * MIN; h.state.leases = []; await h.manager.sync();
    expect(run.entry().nextCheckAt).toBe(h.t.now + MIN);
    await h.manager.threadEnded("thr_a");
    expect(run.entry().nextCheckAt).toBe(h.t.now + MIN);
  });
  it("a use that ends while its ETA probe runs waits its minute instead of being judged at once", async () => {
    for (const viaSync of [true, false]) {
      const h = await harness(); const run = await h.start(); h.status.set("thr_a", "archived");
      h.t.now += 11 * MIN; await h.manager.sync();
      const hold = gate(); run.host.hold = hold.wait;
      const pass = h.manager.runDue();
      await settle(() => run.host.requests.length === 1);
      h.state.leases = h.state.leases.filter(l => l !== run.lease); if (viaSync) await h.manager.sync();
      hold.open(); await pass;
      expect(run.entry(), String(viaSync)).toMatchObject({ checks: 0, endedAt: h.t.now, nextCheckAt: h.t.now + MIN });
      expect(stages(h)).toEqual([]);
    }
  });
  it("a thread archived while its lookup runs keeps the brought-forward check, not the full backoff", async () => {
    const { h, run } = await ready();
    await h.end(run); h.t.now += MIN;
    const hold = gate(); h.t.lookupHold = hold.wait;
    const pass = h.manager.runDue(); await settle(() => h.lookupCalls.length === 1);
    await h.manager.threadEnded("thr_a"); hold.open(); await pass;
    expect(run.entry()).toMatchObject({ lastVerdict: "wait-launcher", nextCheckAt: h.t.now });
  });
  it("audits and reports a held-lease run without proof as active, and as unknown only once it is unbound", async () => {
    const { h, run } = await ready(); run.host.proofs = [];
    run.lease.uses = []; await h.manager.sync(); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ phase: "issued", lastVerdict: "active", reason: "use-active", nextCheckAt: null });
    expect(stages(h)).toEqual(["check:active:use-active"]);
    h.state.leases = []; await h.manager.sync(); await h.advance(MIN);
    for (const wait of [4, 8]) await h.advance(wait * MIN); // the active check counted: the backoff is a step further
    expect(run.entry()).toMatchObject({ phase: "unbound", lastVerdict: "unknown", reason: "no-proof" });
    expect(stages(h)).toEqual(["check:active:use-active", "check:unknown:no-proof", "check:unknown:no-proof", "check:unknown:no-proof"]);
  });
  it("registration is idempotent after binding; the bound launcher is asked for on its own and still seen without its proof file", async () => {
    const { h, run } = await ready();
    h.t.now += 11 * MIN; await h.manager.sync(); await h.manager.runDue();
    expect(run.entry().phase).toBe("bound");
    expect(await h.manager.register("thr_a", run.useId)).toEqual({ regId: run.regId, hostId: "host_a" });
    expect(h.manager.entries).toHaveLength(1);
    run.host.proofs = []; await h.end(run); await h.advance(MIN);
    expect(run.host.requests.at(-1)).toMatchObject({ regIds: [run.regId], launcherPids: [50], pgids: [100] });
    expect(run.entry()).toMatchObject({ lastVerdict: "wait-launcher" });
  });
  it("asks for the proofs of waiting peers only, never for historical ones", async () => {
    const h = await harness(); const a = await h.start(); const b = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    h.t.now += 11 * MIN; await h.manager.sync(); await h.manager.check(a.entry());
    expect(a.host.requests.at(-1)).toMatchObject({ regIds: [a.regId], peerRegIds: [b.regId] });
  });
  it("audits the entries that expired when a new registration prunes them", async () => {
    const h = await harness(); const old = await h.start(); await h.end(old);
    h.t.now += 2 * RUN_TTL_MS + MIN;
    await h.start({ threadId: "thr_b" });
    expect(stages(h).filter(s => s.startsWith("expired"))).toEqual(["expired:evidence-expired"]);
    expect(h.events.find(e => e.orphan?.stage === "expired")?.useId).toBe(old.useId);
  });
  it("counters are exclusive and add up, with wait-launcher apart from would-stop", async () => {
    const h = await harness();
    const expired = await h.start({ useId: "use-expired", launcher: 50 });
    await h.end(expired); h.status.set("thr_a", "archived"); h.t.now += RUN_TTL_MS + MIN; await h.manager.runDue();
    const stop = await h.start({ threadId: "thr_a", pgid: 200, launcher: 51 }); stop.host.rows = stop.host.rows.filter(r => r.pid !== 51); await h.end(stop);
    const wait = await h.start({ threadId: "thr_a", pgid: 300, launcher: 52 }); await h.end(wait);
    const live = await h.start({ threadId: "thr_b", pgid: 400, launcher: 53 }); await h.end(live);
    await h.advance(MIN);
    const c = h.manager.report(["host_a"]).hosts.host_a;
    expect(c.counters).toMatchObject({ expired: 1, wouldStop: 1, waitLauncher: 1, live: 1, clean: 0, unknown: 0, pending: 0 });
    const { checked, ...exclusive } = c.counters;
    expect(Object.values(exclusive).reduce((n, v) => n + v, 0)).toBe(c.registered); expect(checked).toBe(3);
  });
  it("counts only the groups and members that are eligible for would-stop", async () => {
    const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    // A child group recorded as the run's own while its parent lives, with two sessions mixed in: shown as a conflict, not counted.
    run.host.rows.push(row(300, 101, 300, T0 + 3000, "s1"), row(301, 300, 300, T0 + 3000, "s2"));
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "would-stop", groupsLeft: 1, membersLeft: 2 });
  });
  it("an unknown probe breaks the archive confirmation: it must be confirmed again before would-stop", async () => {
    const { h, run } = await ready();
    await h.end(run); await h.advance(MIN);
    expect(run.entry().confirmedSince).toBe(h.t.now);
    run.host.down = true; await h.advance(2 * MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "unknown", confirmedSince: undefined });
    run.host.down = false; await h.advance(4 * MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "wait-launcher", confirmedSince: h.t.now });
    await h.advance(8 * MIN); expect(run.entry().lastVerdict).toBe("wait-launcher");
  });
});

describe("detached descendants", () => {
  it("a group recorded while its parent was alive is reported with the run later; one never recorded is not seen at all", async () => {
    const h = await harness();
    const proven = await h.start({ estMs: 5 * MIN });
    proven.host.rows.push(row(200, 100, 200, T0 + 3000));
    await h.advance(5 * MIN); await h.manager.sync(); await h.advance(MIN);
    expect(proven.entry().groups.map(g => g.pgid)).toEqual([100, 200]);
    h.status.set("thr_a", "archived");
    proven.host.rows = [row(200, 1, 200, T0 + 3000)];
    await h.end(proven); await h.advance(MIN);
    expect(proven.entry()).toMatchObject({ lastVerdict: "would-stop", groupsLeft: 1, membersLeft: 1 });
    const other = await harness();
    const unrecorded = await other.start(); other.status.set("thr_a", "archived");
    unrecorded.host.rows = [row(300, 1, 300, T0 + 3000)];
    await other.end(unrecorded); await other.advance(MIN);
    expect(unrecorded.entry()).toMatchObject({ phase: "clean", groupsLeft: 0 });
  });
  it.each([["the listed process", 3000, { lastVerdict: "would-stop", groupsLeft: 1, membersLeft: 1 }, [100, 200]], ["another process under that pid", 9000, { phase: "clean", membersLeft: 0 }, [100]]])
  ("a survivor listed by a canceled run's supervisor after the proof was stored: %s", async (_name, started, expected, groups) => {
    const h = await harness(); const run = await h.start({ estMs: 5 * MIN });
    await h.advance(5 * MIN); await h.manager.sync(); await h.advance(MIN);
    h.status.set("thr_a", "archived");
    run.host.rows = [row(200, 1, 200, T0 + started)];
    run.host.proofs[0] = { ...run.host.proofs[0]!, survivors: [{ pgid: 200, members: [{ pid: 200, start: at(T0 + 3000) }] }] };
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject(expected);
    expect(run.entry().groups.map(g => g.pgid)).toEqual(groups);
  });
  it("a detached group with a member nobody can link to the run is not recorded", async () => {
    const h = await harness(); const run = await h.start({ estMs: 5 * MIN });
    run.host.rows.push(row(200, 100, 200, T0 + 3000), row(201, 1, 200, T0 + 3500));
    await h.advance(5 * MIN); await h.manager.sync(); await h.advance(MIN);
    expect(run.entry().groups.map(g => g.pgid)).toEqual([100]);
  });
});
const createApi = (h: Awaited<ReturnType<typeof harness>>) => h.hosts.get("host_a")!.api;

describe("second review", () => {
  const ended = async (options: Parameters<typeof harness>[0] = {}) => { const h = await harness(options); const run = await h.start(); h.status.set("thr_a", "archived"); return { h, run }; };
  it("an unreadable proof is only a failed read: it never unbinds the run, and the proof is used once it can be read", async () => {
    const { h, run } = await ended(); run.host.unreadable.add(run.regId);
    await h.end(run);
    for (const wait of [1, 2, 4, 8, 16]) { await h.advance(wait * MIN); expect(run.entry()).toMatchObject({ phase: "issued", reason: "proof-unreadable" }); }
    expect(run.entry().proofMissing).toBeUndefined();
    run.host.unreadable.clear(); await h.advance(32 * MIN);
    expect(run.entry()).toMatchObject({ phase: "bound", lastVerdict: "wait-launcher" });
  });
  it("a proof that was missing and shows up within the retries still binds the run", async () => {
    const { h, run } = await ended(); const proofs = run.host.proofs; run.host.proofs = [];
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ phase: "issued", proofMissing: 1 });
    run.host.proofs = proofs; await h.advance(2 * MIN);
    expect(run.entry()).toMatchObject({ phase: "bound", lastVerdict: "wait-launcher" });
  });
  it("a leader that started outside the registration window is not this run, whatever its proof says", async () => {
    for (const [name, started] of [["before", T0 - 3600_000], ["after", T0 + 3600_000]] as const) {
      const { h, run } = await ended();
      run.host.rows = run.host.rows.map(r => r.pid === 100 ? { ...r, start: at(started), startedAt: started } : r);
      run.host.proofs = run.host.proofs.map(p => ({ ...p, leaderStart: at(started) }));
      await h.end(run); await h.advance(MIN);
      expect(run.entry(), name).toMatchObject({ lastVerdict: "unknown", reason: "leader-outside-window" });
      expect(h.manager.report(["host_a"]).hosts.host_a.counters.wouldStop).toBe(0);
    }
  });
  it("a host clock off by more than the bound fails closed and is surfaced; a small offset is reported and trusted", async () => {
    const { h, run } = await ended(); run.host.clockOffset = 10 * MIN;
    await h.end(run); await h.advance(MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "unknown", reason: "clock-uncertain" });
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: 0 });
    run.host.clockOffset = 800; await h.advance(2 * MIN);
    expect(run.entry()).toMatchObject({ lastVerdict: "wait-launcher" });
    expect(h.manager.report(["host_a"]).hosts.host_a.clock).toEqual({ skewMs: 800, worstMs: 800, trusted: true });
  });
  it("a slow probe widens what the host clock could be off by: the worst end counts", async () => {
    const { h, run } = await ended(); await h.end(run);
    const hold = gate(); run.host.hold = hold.wait; h.t.now += MIN;
    const pass = h.manager.runDue(); await settle(() => run.host.requests.length === 1);
    h.t.now += 4000; hold.open(); await pass;
    expect(run.entry()).toMatchObject({ lastVerdict: "unknown", reason: "clock-uncertain" });
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: 0 });
  });
  it("the first check waits a full minute after the later of the use's end and its lease's end", async () => {
    const { h, run } = await ended();
    run.lease.uses = []; await h.manager.sync();                       // the use is released, the lease is still held
    await h.advance(30_000); h.state.leases = []; await h.manager.sync(); // the lease ends 30 s later
    expect(run.entry().nextCheckAt).toBe(h.t.now + MIN);
    await h.advance(MIN - 1000); expect(run.host.snapshots).toBe(0);
    await h.advance(1000); expect(run.host.snapshots).toBe(1);
    expect(run.entry()).toMatchObject({ checks: 1, lastVerdict: "wait-launcher" });
  });
  it("a lease that ends while the probe runs keeps its minute: the snapshot may predate the end", async () => {
    const { h, run } = await ended();
    run.lease.uses = []; await h.manager.sync(); await h.advance(MIN);   // checked while the lease is still held: active
    expect(run.entry()).toMatchObject({ lastVerdict: "active", nextCheckAt: null, checks: 1 });
    // The lease ends, the minute passes, a check starts, and a second lease-held moment cannot be told apart: simulate the end during a probe.
    run.entry().leaseHeld = true; run.entry().nextCheckAt = h.t.now; run.entry().quietUntil = h.t.now;
    const hold = gate(); run.host.hold = hold.wait;
    const pass = h.manager.runDue(); await settle(() => run.host.requests.length === 2);
    h.state.leases = []; hold.open(); await pass;
    expect(run.entry()).toMatchObject({ checks: 1, reason: "lease-ended", nextCheckAt: h.t.now + MIN });
    expect(stages(h)).toEqual(["check:active:use-active"]);
  });
  it("a host that does not answer holds back only its own runs, in this pass and the next", async () => {
    const lock = new ProbeLock(), h = await harness({ hosts: ["host_a", "host_b"], probeLock: lock }); h.status.set("thr_a", "archived");
    const a = await h.start({ hostId: "host_a" });
    const bs = [] as Awaited<ReturnType<typeof h.start>>[];
    for (const pgid of [100, 200, 300, 400, 500]) bs.push(await h.start({ hostId: "host_b", pgid, launcher: pgid - 50, useId: `use-b${pgid}` }));
    await h.end(a); for (const b of bs) await h.end(b);
    const hold = gate(); bs[0]!.host.hold = hold.wait;
    h.t.now += MIN;
    const pass = h.manager.runDue();
    // host_a's round holds its probe lock until its check is audited and saved; the macrotask then lets the round leave the manager.
    (await lock.acquire("host_a", 4000))!(); await new Promise(r => setTimeout(r, 0));
    await settle(() => bs[0]!.host.snapshots >= 3);
    expect(a.entry()).toMatchObject({ checks: 1, lastVerdict: "wait-launcher" }); // checked while host_b still waits
    expect(bs[0]!.host.snapshots).toBe(3);
    // A later pass does not start a second round against the waiting host, but still runs what is due on the others.
    h.t.now += 10 * MIN; await h.manager.runDue();
    expect(bs[0]!.host.snapshots).toBe(3); expect(a.host.snapshots).toBe(2);
    bs[0]!.host.down = true; hold.open(); await pass;
    // The first three of host_b failed to answer: the other two were not tried and wait a minute with no check counted.
    expect(bs.map(b => b.entry().checks)).toEqual([1, 1, 1, 0, 0]);
    expect(bs[3]!.entry().nextCheckAt).toBeGreaterThan(h.t.now); expect(bs[3]!.entry().nextCheckAt).toBeLessThanOrEqual(h.t.now + MIN);
    expect(bs[0]!.entry().reason).toBe("probe-failed");
  });
});

describe("on-demand orphan observations", () => {
  it("stamps an idle host and reports its age", async () => {
    const h = await harness(); const result = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(result.good).toBe(true);
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: T0, ageMs: 0, lastRefresh: { status: "complete", unchecked: [] } });
    h.t.now += MIN; expect(h.manager.report(["host_a"]).hosts.host_a.ageMs).toBe(MIN);
  });
  it("leaves registrations untouched and does not occupy a scheduled sweep", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run);
    const before = structuredClone(run.entry()); const refresh = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(refresh.observations.get(run.regId)).toMatchObject({ state: "present", verdict: "live-thread", members: 2 });
    expect(run.entry()).toEqual(before);
    expect(h.manager.report(["host_a"], refresh.observations).hosts.host_a.candidates[0]).toMatchObject({ source: "fresh", state: "present", leaseId: run.lease.id, reason: "observed-now", storedReason: "ended" });
    expect(h.manager.report(["host_a"]).hosts.host_a.candidates[0]).toMatchObject({ source: "stored" });
    await h.advance(MIN); expect(run.entry().checks).toBe(1);
  });
  it("does not stamp an unsuccessful probe on an idle host", async () => {
    const h = await harness(); h.hosts.get("host_a")!.down = true;
    const result = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(result.good).toBe(false);
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: 0, ageMs: null, lastRefresh: { status: "failed" } });
  });
  it("keeps the previous stamp on an incomplete empty-host refresh", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!;
    await h.manager.refresh("host_a", performance.now(), async fn => fn());
    const before = h.manager.report(["host_a"]).hosts.host_a;
    const original = host.api.snapshot;
    host.api.snapshot = async (id, input, signal) => ({ ...await original(id, input, signal), complete: false });
    h.t.now += MIN;
    const failed = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(failed).toMatchObject({ good: false, reason: "incomplete-snapshot" });
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: before.at, probeMs: before.probeMs, clock: before.clock, lastRefresh: { status: "failed", reason: "incomplete-snapshot" } });
    host.api.snapshot = original;
    await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(h.t.now);
  });
  it("preserves a prior stamp and clock on old-host and untrusted probes, including scheduled checks", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run);
    await h.manager.refresh("host_a", performance.now(), async callback => callback());
    const stamp = h.manager.report(["host_a"]).hosts.host_a;
    h.t.now += MIN; run.host.clockOffset = 10 * MIN;
    expect(await h.manager.refresh("host_a", performance.now(), async callback => callback())).toMatchObject({ good: false, reason: "clock-uncertain" });
    await h.manager.runDue();
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: stamp.at, clock: stamp.clock });
    run.host.api.snapshot = async () => { throw Object.assign(new Error("old"), { code: "unknown_method" }); };
    expect(await h.manager.refresh("host_a", performance.now(), async callback => callback())).toMatchObject({ good: false, reason: "old-host" });
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: stamp.at, clock: stamp.clock });
    run.host.api.snapshot = async () => ({ at: h.t.now, uid: 501, complete: true, selfChain: [], rows: [], proofs: [] });
    h.t.now = run.entry().nextCheckAt!; await h.manager.runDue();
    expect(run.entry().checks).toBeGreaterThan(0);
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: stamp.at, clock: stamp.clock });
  });
  it("keeps scheduled verdicts on legacy snapshots while recording failed refresh", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run);
    await h.manager.refresh("host_a", performance.now(), async fn => fn());
    const before = h.manager.report(["host_a"]).hosts.host_a;
    const original = run.host.api.snapshot;
    run.host.api.snapshot = async (id, input, signal) => { const { proofStates: _states, ...legacy } = await original(id, input, signal); return legacy; };
    h.t.now += MIN; await h.manager.runDue();
    expect(run.entry()).toMatchObject({ checks: 1, lastVerdict: "live-thread", nextCheckAt: expect.any(Number) });
    const failed = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(failed).toMatchObject({ good: false, reason: "old-host" });
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: before.at, probeMs: before.probeMs, clock: before.clock, lastRefresh: { status: "failed", reason: "old-host" } });
  });
  it("probes expired evidence but skips evidence-free rows", async () => {
    const h = await harness({ accounting: () => ({ rev: 0, leases: [] }) }); const run = await h.start(); await h.end(run); await h.advance(MIN);
    run.entry().phase = "expired";
    let result = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(result.observations.get(run.regId)).toMatchObject({ state: "present", members: 2 });
    expect(decideWindow({ hostId: "host_a", result }).blockers).toMatchObject([{ kind: "processes-present", regId: run.regId }]);
    run.host.rows = [];
    result = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(result.observations.get(run.regId)?.state).toBe("gone"); expect(decideWindow({ hostId: "host_a", result }).clean).toBe(true);
    run.entry().proof = undefined; run.entry().groups = [];
    const count = run.host.snapshots;
    result = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(result.observations.has(run.regId)).toBe(false); expect(decideWindow({ hostId: "host_a", result }).clean).toBe(true);
    expect(run.host.snapshots - count).toBe(1);
  });
  it("sorts verdicts before the cap and uses registration time for pending rows", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run);
    const live = new Map((await h.manager.refresh("host_a", performance.now(), async callback => callback())).observations);
    const original = run.entry();
    for (let n = 0; n < 120; n++) h.manager.entries.push({ ...structuredClone(original), regId: `reg-unknown-${n}`, phase: "unbound", lastVerdict: "unknown", issuedAt: h.t.now + n, lastAt: h.t.now + n });
    for (let n = 0; n < 100; n++) { const regId = `reg-active-${n}`; const entry = { ...structuredClone(original), regId, phase: "issued" as const, lastVerdict: "active" as const, issuedAt: h.t.now + n + 100 }; h.manager.entries.push(entry); live.set(regId, { regId, useId: original.useId, leaseId: original.leaseId, threadId: original.threadId, entry, at: h.t.now + n + 100, state: "present", groups: 1, members: 1, verdict: "active", verdictReason: "use-active", launcherGone: false }); }
    const view = h.manager.report(["host_a"], live).hosts.host_a;
    expect(view.candidates[0]).toMatchObject({ regId: run.regId, verdict: "live-thread" });
    expect(view.candidates).toHaveLength(100); expect(view.skipped).toBe(121);
    h.manager.entries.splice(121);
    live.clear();
    live.set(run.regId, { regId: run.regId, useId: original.useId, leaseId: original.leaseId, threadId: original.threadId, entry: original, at: h.t.now - 100, state: "present", groups: 1, members: 1, verdict: "unknown", verdictReason: "unconfirmed-member", launcherGone: true });
    for (const e of h.manager.entries.filter(e => e.regId.startsWith("reg-unknown-"))) live.set(e.regId, { regId: e.regId, useId: e.useId, leaseId: e.leaseId, threadId: e.threadId, entry: e, at: h.t.now + 1000, state: "unknown", groups: 0, members: 0, verdict: "unknown", verdictReason: "no-proof", launcherGone: false });
    expect(h.manager.report(["host_a"], live).hosts.host_a.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ regId: run.regId, verdict: "unknown", members: 1 })]));
    live.clear(); h.manager.entries.splice(1);
    h.manager.entries.push({ ...structuredClone(original), regId: "pending-old", phase: "issued", lastVerdict: "active", issuedAt: h.t.now - 100, lastAt: h.t.now - 50 }, { ...structuredClone(original), regId: "pending-new", phase: "issued", lastVerdict: undefined, issuedAt: h.t.now + 1, lastAt: undefined });
    expect(h.manager.report(["host_a"]).hosts.host_a.candidates.filter(r => r.regId.startsWith("pending-")).map(r => r.regId)).toEqual(["pending-new", "pending-old"]);
  });
  it("shares concurrent refreshes and leaves lastRefresh out of persisted registry", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, hold = gate(); host.hold = hold.wait;
    const first = h.manager.refresh("host_a", performance.now(), async callback => callback()), second = h.manager.refresh("host_a", performance.now(), async callback => callback());
    await settle(() => host.snapshots === 1); hold.open();
    expect(await first).toEqual(await second); expect(host.snapshots).toBe(1);
    expect((await h.reload()).report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
  });
  it("cancels the only caller without publishing a late probe", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, held = gate(), caller = new AbortController(); host.hold = held.wait;
    const result = h.manager.refresh("host_a", performance.now(), async fn => fn(), caller.signal).catch(error => String(error));
    await settle(() => host.snapshots === 1); caller.abort();
    expect(await result).toContain("canceled"); held.open(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: 0 });
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
  });
  it("allows a new refresh after the last caller cancels an older probe", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, held = gate(), caller = new AbortController(); host.hold = held.wait;
    const old = h.manager.refresh("host_a", performance.now(), async fn => fn(), caller.signal).catch(error => String(error));
    await settle(() => host.snapshots === 1); caller.abort(); expect(await old).toContain("canceled");
    host.hold = undefined;
    const fresh = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(fresh.lastRefresh.status).toBe("complete"); expect(host.snapshots).toBe(2);
    const at = h.manager.report(["host_a"]).hosts.host_a.at;
    held.open(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(at);
  });
  it("discards queued publication when the last caller cancels", async () => {
    const h = await harness(); const held = gate(), caller = new AbortController(); let queued = false;
    const result = h.manager.refresh("host_a", performance.now(), async fn => { queued = true; await held.wait; fn(); }, caller.signal).catch(error => String(error));
    await settle(() => queued); caller.abort(); expect(await result).toContain("canceled");
    held.open(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: 0 });
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
  });
  it("keeps a shared refresh alive when one joined caller cancels", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, held = gate(), canceled = new AbortController(), remaining = new AbortController(); host.hold = held.wait;
    const first = h.manager.refresh("host_a", performance.now(), async fn => fn(), canceled.signal).catch(error => String(error));
    await settle(() => host.snapshots === 1);
    const second = h.manager.refresh("host_a", performance.now(), async fn => fn(), remaining.signal);
    canceled.abort(); expect(await first).toContain("canceled"); held.open();
    expect((await second).lastRefresh.status).toBe("complete");
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh?.status).toBe("complete");
    expect(host.snapshots).toBe(1);
  });
  it("reports unreadable proof without retained evidence", async () => {
    const h = await harness(); const run = await h.start(); run.host.unreadable.add(run.regId);
    const refresh = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(refresh.observations.get(run.regId)).toMatchObject({ state: "unknown", reason: "proof-unreadable" });
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toMatchObject({ status: "complete", unchecked: [] });
  });
  it("reports untrusted row clocks and retains cached proofs", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); await h.advance(MIN);
    expect(run.entry().proof).toBeDefined();
    const original = run.host.api.snapshot;
    run.host.api.snapshot = async (id, input, signal) => { const snap = await original(id, input, signal); return input.regIds.length ? { ...snap, at: snap.at + 10 * MIN } : snap; };
    expect(await h.manager.refresh("host_a", performance.now(), async callback => callback())).toMatchObject({ unchecked: [run.regId], uncheckedReasons: { [run.regId]: "clock-uncertain" } });
    run.host.api.snapshot = async (id, input, signal) => { const snap = await original(id, input, signal); return { ...snap, proofStates: input.regIds.map(regId => ({ regId, state: "invalid" as const })) }; };
    expect((await h.manager.refresh("host_a", performance.now(), async callback => callback())).observations.get(run.regId)).toMatchObject({ state: "present", reason: "cached-proof" });
    run.host.api.snapshot = async (id, input, signal) => ({ ...await original(id, input, signal), proofStates: [] });
    expect(await h.manager.refresh("host_a", performance.now(), async callback => callback())).toMatchObject({ unchecked: [run.regId], uncheckedReasons: { [run.regId]: "proof-state-missing" } });
  });
  it("reports fresh live and would-stop verdicts and confirms missing proof", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run);
    expect((await h.manager.refresh("host_a", performance.now(), async callback => callback())).observations.get(run.regId)).toMatchObject({ state: "present", verdict: "live-thread", members: 2 });
    h.status.set("thr_a", "archived"); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    expect((await h.manager.refresh("host_a", performance.now(), async callback => callback())).observations.get(run.regId)).toMatchObject({ state: "present", verdict: "would-stop", members: 2 });
    run.host.proofs = []; run.host.rows = [];
    expect((await h.manager.refresh("host_a", performance.now(), async callback => callback())).observations.get(run.regId)).toMatchObject({ state: "unknown", verdict: "unknown", reason: "no-proof" });
  });
  it("reads current cached proof after the stamp finishes", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run);
    const held = gate(), original = run.host.api.snapshot; let entered = false;
    run.host.api.snapshot = async (id, input, signal) => { if (!input.regIds.length) { entered = true; await held.wait; } return original(id, input, signal); };
    const refreshing = h.manager.refresh("host_a", performance.now(), async fn => fn()); await settle(() => entered);
    run.entry().proof = structuredClone(run.host.proofs[0]!); run.host.proofs = [];
    held.open(); const first = await refreshing;
    expect(first.observations.get(run.regId)).toMatchObject({ state: "present", reason: "cached-proof", members: 2 });
    const second = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(second.observations.get(run.regId)).toMatchObject({ state: "present", reason: "cached-proof", members: 2 });
  });
  it("does not dispatch rows when the stamp resumes beyond the monotonic probe deadline", async () => {
    const h = await harness(); const run = await h.start(); const held = gate(); const original = run.host.api.snapshot; let entered = false;
    h.t.mono = 0;
    run.host.api.snapshot = async (id, input, signal) => { if (!input.regIds.length) { entered = true; await held.wait; } return original(id, input, signal); };
    const refreshing = h.manager.refresh("host_a", 0, async fn => fn()); await settle(() => entered);
    h.t.mono = 26_000; held.open(); const result = await refreshing;
    expect(result.lastRefresh).toMatchObject({ status: "failed", reason: "probe-timeout" });
    expect(result.at).toBe(0);
    expect(run.host.requests.filter(request => request.regIds.length)).toHaveLength(0);
  });
  it("marks a row unchecked when its probe completes after the monotonic deadline", async () => {
    const h = await harness(); const run = await h.start(); const held = gate(), original = run.host.api.snapshot; let entered = false;
    h.t.mono = 0;
    run.host.api.snapshot = async (id, input, signal) => { if (input.regIds.length) { entered = true; await held.wait; } return original(id, input, signal); };
    const refreshing = h.manager.refresh("host_a", 0, async fn => fn()); await settle(() => entered);
    h.t.mono = 26_000; held.open(); const result = await refreshing;
    expect(result.lastRefresh).toMatchObject({ status: "partial", unchecked: [run.regId] });
    expect(result.observations.has(run.regId)).toBe(false);
  });
  it("marks a row unchecked when its thread lookup completes after the monotonic deadline", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); const held = gate(); h.t.lookupHold = held.wait; h.t.mono = 0;
    const refreshing = h.manager.refresh("host_a", 0, async fn => fn()); await settle(() => h.lookupCalls.length > 0);
    h.t.mono = 26_000; held.open(); const result = await refreshing;
    expect(result.lastRefresh).toMatchObject({ status: "partial", unchecked: [run.regId] });
    expect(result.observations.has(run.regId)).toBe(false);
  });
  it("includes registrations created while the stamp probe is in flight", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, hold = gate(); host.hold = hold.wait;
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback()); await settle(() => host.snapshots === 1);
    const run = await h.start(); hold.open();
    expect((await refreshing).observations.get(run.regId)).toMatchObject({ state: "present", verdict: "active" });
  });
  it("marks an initial registration pruned during the stamp unchecked", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run);
    const hold = gate(); run.host.hold = hold.wait;
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback()); await settle(() => run.host.snapshots === 1);
    run.entry().expiresAt = h.t.now - RUN_TTL_MS - 1; await h.start({ threadId: "thr_b" });
    expect(h.manager.find(run.regId)).toBeUndefined(); hold.open();
    const result = await refreshing;
    expect(result.observations.has(run.regId)).toBe(false);
    expect(result.lastRefresh).toMatchObject({ status: "partial", unchecked: [run.regId] });
  });
  it("marks a registration added and pruned during the stamp unchecked", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, hold = gate(); host.hold = hold.wait;
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback()); await settle(() => host.snapshots === 1);
    const run = await h.start(); await h.end(run); run.entry().expiresAt = h.t.now - RUN_TTL_MS - 1;
    await h.start({ threadId: "thr_b" }); expect(h.manager.find(run.regId)).toBeUndefined(); hold.open();
    expect((await refreshing).lastRefresh).toMatchObject({ status: "partial", unchecked: [run.regId] });
  });
  it("marks a registration added after the last pass unchecked", async () => {
    const h = await harness(); const first = await h.start(); await h.end(first); const host = first.host, original = host.api.snapshot;
    let rows = 0, last = "";
    host.api.snapshot = async (id, input, signal) => {
      if (input.regIds.length && rows++ < 3) last = (await h.start({ pgid: 300 + rows * 10, launcher: 200 + rows })).regId;
      return original(id, input, signal);
    };
    const refresh = await h.manager.refresh("host_a", performance.now(), async callback => callback());
    expect(refresh.unchecked).toContain(last);
    expect(refresh.observations.get(first.regId)).toMatchObject({ state: "present", verdict: "live-thread" });
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh?.status).toBe("partial");
  });
  it("ends the whole refresh at 30 seconds with remaining rows unchecked", async () => {
    const h = await harness(); const first = await h.start();
    for (let n = 0; n < 11; n++) await h.start({ pgid: 200 + n * 10, launcher: 500 + n });
    const hold = gate(), original = first.host.api.snapshot;
    first.host.api.snapshot = async (id, input, signal) => { if (input.regIds.length) await hold.wait; return original(id, input, signal); };
    vi.useFakeTimers();
    try {
      const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback());
      await vi.advanceTimersByTimeAsync(30_001);
      const result = await refreshing;
      expect(result.good).toBe(true); expect(result.unchecked).toHaveLength(12);
      expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh?.status).toBe("partial");
      hold.open(); await vi.advanceTimersByTimeAsync(1);
    } finally { vi.useRealTimers(); }
  });
  it("keeps scheduled missing-proof retries independent of repeated refreshes", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); run.host.proofs = []; run.host.rows = [];
    for (let n = 0; n < PROOF_MISSING_MAX; n++) {
      const before = structuredClone(run.entry());
      await h.manager.refresh("host_a", performance.now(), async callback => callback()); await h.manager.refresh("host_a", performance.now(), async callback => callback());
      expect(run.entry()).toEqual(before);
      h.t.now = run.entry().nextCheckAt!; await h.manager.runDue();
      expect(run.entry().checks).toBe(n + 1);
    }
    expect(run.entry().phase).toBe("unbound");
  });
  it("starts a due scheduled sweep while a manual refresh is waiting", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const hold = gate(); run.host.hold = hold.wait;
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback()); await settle(() => run.host.snapshots === 1);
    const scheduled = h.manager.runDue();
    hold.open(); await Promise.all([refreshing, scheduled]);
    expect(run.entry().checks).toBe(1);
  });
  it("reports the latest good stamp if a scheduled sweep stamps the host meanwhile", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const hold = gate(), original = run.host.api.snapshot; let rows = 0;
    run.host.api.snapshot = async (id, input, signal) => { if (input.regIds.length && ++rows === 1) await hold.wait; return original(id, input, signal); };
    const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback()); await settle(() => rows === 1);
    h.t.now += 1000; const scheduled = h.manager.runDue();
    hold.open(); const result = await refreshing; await scheduled;
    expect(h.manager.report(["host_a"], result.observations, new Map([["host_a", result]])).hosts.host_a.at).toBe(h.t.now - 1000);
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh?.current).toBe(false);
  });
  it("discards a stamp reply after its deadline", async () => {
    const h = await harness(); const host = h.hosts.get("host_a")!, hold = gate(); host.hold = hold.wait;
    vi.useFakeTimers();
    try {
      const refreshing = h.manager.refresh("host_a", performance.now(), async callback => callback());
      await Promise.resolve(); await Promise.resolve();
      await vi.advanceTimersByTimeAsync(8001);
      expect(await refreshing).toMatchObject({ good: false });
      hold.open(); await Promise.resolve(); await Promise.resolve();
      expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it("returns every pending registration beyond the candidate cap", async () => {
    const h = await harness(); const run = await h.start();
    const original = run.entry();
    for (let n = 0; n < 1100; n++) h.manager.entries.push({ ...structuredClone(original), regId: `reg-example-${n}`, useId: `use-example-${n}`, leaseId: `lease-example-${n}`, reason: `reason-${n}` });
    for (let n = 0; n < 100; n++) h.manager.entries.push({ ...structuredClone(original), regId: `live-example-${n}`, lastVerdict: "live-thread" });
    const report = h.manager.report(["host_a"]).hosts.host_a;
    expect(report.candidates).toHaveLength(100);
    expect(report.candidates.every(row => row.verdict === "live-thread")).toBe(true);
    expect(report.pending).toHaveLength(1101);
    expect(report.pending?.[1001]).toMatchObject({ regId: "reg-example-1000", useId: "use-example-1000", leaseId: "lease-example-1000", reason: "reason-1000" });
  });
  it("keeps finalized coverage when the report is rendered after another registration", async () => {
    const h = await harness();
    const result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    const run = await h.start();
    const consumed = h.manager.report(["host_a"], result.observations, new Map([["host_a", result]])).hosts.host_a;
    expect(consumed).toMatchObject({ registered: 0, lastRefresh: { status: "complete", unchecked: [] }, candidates: [] });
    expect(h.manager.report(["host_a"]).hosts.host_a.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ regId: run.regId, source: "stored" })]));
  });
  it("includes registrations arriving while publication waits in the finalized coverage", async () => {
    const h = await harness(); const held = gate(); let queued = false;
    const publish = async (fn: () => void) => { queued = true; await held.wait; fn(); };
    const first = h.manager.refresh("host_a", performance.now(), publish);
    await settle(() => queued);
    const run = await h.start();
    const joined = h.manager.refresh("host_a", performance.now(), publish);
    held.open(); const result = await first;
    expect(await joined).toBe(result);
    expect(result.lastRefresh).toMatchObject({ status: "partial", unchecked: [run.regId], uncheckedRows: [{ regId: run.regId, useId: run.useId, leaseId: run.lease.id }] });
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toEqual(result.lastRefresh);
    expect(h.manager.report(["host_a"], result.observations, new Map([["host_a", result]])).hosts.host_a).toMatchObject({ lastRefresh: { status: "partial", unchecked: [run.regId] }, candidates: [{ regId: run.regId, source: "stored" }] });
  });
  it("retains unchecked identity when a registration arrives and is pruned before publication", async () => {
    const h = await harness(); const held = gate(); let queued = false;
    const refreshing = h.manager.refresh("host_a", performance.now(), async fn => { queued = true; await held.wait; fn(); });
    await settle(() => queued); const run = await h.start();
    h.manager.entries.splice(h.manager.entries.findIndex(e => e.regId === run.regId), 1);
    held.open(); const result = await refreshing;
    expect(result.lastRefresh).toMatchObject({ status: "partial", unchecked: [run.regId], uncheckedRows: [{ regId: run.regId, useId: run.useId, leaseId: run.lease.id }] });
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toEqual(result.lastRefresh);
  });
  it("uses the scheduled stamp visible at delayed publication", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); h.t.now += MIN;
    const held = gate(); let queued = false;
    const refreshing = h.manager.refresh("host_a", performance.now(), async fn => { queued = true; await held.wait; fn(); });
    await settle(() => queued); h.t.now += 1000; const scheduled = h.manager.runDue();
    held.open(); const result = await refreshing; await scheduled;
    const returned = h.manager.report(["host_a"], result.observations, new Map([["host_a", result]])).hosts.host_a;
    expect(returned.at).toBe(h.t.now - 1000);
    expect(h.manager.report(["host_a"]).hosts.host_a.at).toBe(h.t.now);
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh?.current).toBe(false);
  });
  it("does not publish if finalization itself crosses the monotonic deadline", async () => {
    const h = await harness(); const run = await h.start(); const held = gate(); let queued = false; h.t.mono = 0;
    const refreshing = h.manager.refresh("host_a", 0, async fn => { queued = true; await held.wait; fn(); });
    await settle(() => queued);
    Object.defineProperty(run.entry(), "reason", { configurable: true, enumerable: true, get: () => { h.t.mono = 31_000; return "registered"; } });
    held.open(); const result = await refreshing;
    expect(result).toMatchObject({ good: false, reason: "publish-timeout", at: 0 });
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
  });
  it("cancels a delayed publication and shares the same bounded result", async () => {
    const h = await harness({ accounting: () => ({ rev: 1, leases: [] }) }); const run = await h.start(); await h.end(run);
    await h.manager.refresh("host_a", performance.now(), async fn => fn());
    const prior = h.manager.report(["host_a"]).hosts.host_a.at;
    const hold = gate(); let callback: (() => void) | undefined;
    vi.useFakeTimers();
    try {
      const publish = async (fn: () => void) => { callback = fn; await hold.wait; fn(); };
      const first = h.manager.refresh("host_a", performance.now(), publish);
      const second = h.manager.refresh("host_a", performance.now(), publish);
      await vi.advanceTimersByTimeAsync(30_001);
      const result = await first;
      expect(await second).toBe(result); expect(Object.isFrozen(result)).toBe(true);
      expect(result).toMatchObject({ good: false, reason: "publish-timeout", at: prior });
      expect(result.accounting).toBeUndefined();
      expect(result.observations.get(run.regId)).toMatchObject({ state: "present" });
      expect(callback).toBeDefined(); hold.open(); await vi.advanceTimersByTimeAsync(1);
      expect(h.manager.report(["host_a"]).hosts.host_a).toMatchObject({ at: prior, lastRefresh: { status: "complete" } });
      expect((await h.manager.refresh("host_a", performance.now(), async fn => fn())).good).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it("keeps a mixed groups-only process group conflicted for archived runs", async () => {
    const h = await harness({ accounting: () => ({ rev: 0, leases: [] }) }); const run = await h.start(); await h.end(run); await h.advance(MIN);
    h.status.set("thr_a", "archived"); run.entry().phase = "expired"; run.entry().proof = undefined; run.host.proofs = [];
    const group = run.entry().groups[0]!; group.leaderStart = null;
    const member = run.host.rows.find(r => r.pid === 100)!;
    group.members = [{ pid: member.pid, start: member.start }];
    const result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    const observation = result.observations.get(run.regId);
    expect(observation).toMatchObject({ state: "present", verdict: "unknown", verdictReason: "unconfirmed-member", groups: 0, members: 1, unconfirmed: 1, groupViews: [{ pgid: 100, conflict: "unconfirmed-member", members: expect.any(Array) }] });
    expect(observation?.groupViews).toHaveLength(1);
    expect(decideWindow({ hostId: "host_a", result }).blockers).toMatchObject([{ kind: "processes-present", verdict: "unknown", reason: "unconfirmed-member" }]);
  });
  it("keeps peer proofs when evaluating cached proof evidence", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); await h.advance(MIN);
    h.status.set("thr_a", "archived"); run.entry().phase = "expired";
    const peer = await h.start({ threadId: "thr_b", pgid: 200, launcher: 60 });
    peer.host.proofs = peer.host.proofs.filter(p => p.regId !== run.regId);
    const leader = peer.host.rows.find(r => r.pid === 200)!; leader.pgid = 100;
    const observation = (await h.manager.refresh("host_a", performance.now(), async fn => fn())).observations.get(run.regId);
    expect(observation).toMatchObject({ state: "present", reason: "cached-proof", verdict: "unknown", verdictReason: "shared-group", groupViews: [{ conflict: "shared-group" }] });
  });
  it("reports cached proof and groups-only observations without changing entries", async () => {
    const h = await harness(); const run = await h.start(); await h.end(run); await h.advance(MIN);
    run.entry().phase = "expired"; run.host.proofs = [];
    const cached = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(cached.observations.get(run.regId)).toMatchObject({ state: "present", reason: "cached-proof", members: 2 });
    run.entry().proof = undefined;
    run.entry().groups[0]!.members = run.host.rows.filter(r => r.pgid === 100).map(r => ({ pid: r.pid, start: r.start }));
    let result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(result.observations.get(run.regId)).toMatchObject({ state: "present", members: 2 });
    run.entry().groups[0]!.leaderStart = null; run.entry().groups[0]!.members = [];
    h.status.set("thr_a", "archived");
    result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(result.observations.get(run.regId)).toMatchObject({ state: "present", verdict: "unknown", verdictReason: "unconfirmed-member", members: 0, unconfirmed: 2, groupViews: [{ conflict: "unconfirmed-member" }] });
    run.host.rows = [];
    result = await h.manager.refresh("host_a", performance.now(), async fn => fn());
    expect(result.observations.get(run.regId)).toMatchObject({ state: "gone" });
  });

});

describe("unchanged registry", () => {
  const saved = async (dir: string) => JSON.parse(await readFile(join(dir, "runs.json"), "utf8")).entries as { regId: string }[];
  /** Counts serializations of the registry or of any of its entries, wherever they happen. */
  async function serializations(work: () => Promise<void>) {
    let count = 0; const original = JSON.stringify;
    JSON.stringify = ((value: any, ...rest: any[]) => { if (value?.regId || value?.entries) count++; return original(value, ...rest); }) as typeof JSON.stringify;
    try { await work(); } finally { JSON.stringify = original; }
    return count;
  }
  it("is neither serialized, written nor published by idle cycles, also after a restart", async () => {
    const h = await harness(); const active = await h.start(), done = await h.start({ pgid: 200, launcher: 60 });
    await h.end(done); done.host.rows = []; await h.advance(MIN);
    expect(done.entry().phase).toBe("clean");
    for (const manager of [h.manager, await h.reload()]) {
      const published = h.t.published, file = join(h.dir, "runs.json"), written = (await stat(file)).mtimeMs;
      expect(await serializations(async () => { for (let i = 0; i < 20; i++) await manager.sync(); })).toBe(0);
      expect(h.t.published).toBe(published); expect((await stat(file)).mtimeMs).toBe(written);
    }
    expect(active.entry().phase).toBe("issued");
  });
  it("saves a renewal, the ETA, the end of the use and the release of its lease with the same check times", async () => {
    const h = await harness(); const run = await h.start();
    const stored = async () => (await saved(h.dir)).find(e => e.regId === run.regId);
    const renewed = run.lease.uses[0].expiresAt + 30 * MIN; run.lease.uses[0].expiresAt = renewed; await h.manager.sync();
    expect(await stored()).toMatchObject({ useExpiresAt: renewed, nextCheckAt: null });
    h.t.now += 10 * MIN; await h.manager.sync();
    expect(await stored()).toMatchObject({ etaChecked: true, nextCheckAt: T0 + 11 * MIN, reason: "eta" });
    run.lease.uses = []; await h.manager.sync();
    expect(await stored()).toMatchObject({ endedAt: h.t.now, leaseHeld: true, nextCheckAt: h.t.now + MIN, reason: "ended" });
    h.t.now += 5000; await h.end(run);
    expect(await stored()).toMatchObject({ leaseHeld: false, quietUntil: h.t.now + MIN, nextCheckAt: h.t.now + MIN, reason: "lease-ended" });
    const before = await stored(), next = await h.reload(); await next.sync();
    expect(next.find(run.regId)).toEqual(before);
  });
  it("keeps what a cycle changes while a check of the same run is in flight", async () => {
    const h = await harness(); const run = await h.start(); h.t.now += 11 * MIN; await h.manager.sync(); h.t.now += MIN;
    const held = gate(); run.host.hold = held.wait;
    const checking = h.manager.runDue(); await settle(() => run.host.snapshots === 1);
    await h.end(run); const next = run.entry().nextCheckAt;
    held.open(); await checking;
    expect((await saved(h.dir))[0]).toMatchObject({ reason: "ended", nextCheckAt: next });
  });
});

/** Answers with the real host code over the fake machine's process table and proof files, counting `ps` and proof reads. */
function realHost(host: ReturnType<typeof fakeHost>, platform: NodeJS.Platform = "aix") {
  const counts = { ps: 0, reads: 0 }, broken = new Set<string>();
  const readProof = async (path: string) => {
    counts.reads++; const regId = basename(path, ".json");
    if (host.unreadable.has(regId)) throw Object.assign(new Error("denied"), { code: "EACCES" });
    if (broken.has(regId)) return "{";
    const proof = host.proofs.find(p => p.regId === regId);
    if (!proof) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return JSON.stringify(proof);
  };
  const deps: HostDeps = {
    exec: async (file, args) => {
      if (file === "lsof") return args.at(-1)!.split(",").map(pid => `p${pid}\nfcwd\nn/work/${pid}`).join("\n");
      counts.ps++; return host.rows.map(r => `${r.pid} ${r.ppid} ${r.pgid} ${r.sess} ${r.start}`).join("\n");
    },
    now: () => host.now(), uid: 501, selfPid: 9000, platform, proofDir: "/runs", fs: { readFile: readProof as unknown as typeof readFile },
  };
  const ask: HostApi["snapshot"] = async (_id, input) => { host.requests.push(input); return snapshot(deps, input); };
  host.api.snapshot = ask;
  return { counts, broken, ask };
}
async function fleet(count: number) {
  const h = await harness({ accounting: () => ({ rev: 0, leases: [] }) }); const runs = [];
  for (let n = 0; n < count; n++) runs.push(await h.start({ pgid: 100 + n * 10, launcher: 2000 + n }));
  const host = h.hosts.get("host_a")!;
  const refresh = () => h.manager.refresh("host_a", performance.now(), async publish => publish());
  return { h, runs, host, refresh };
}
const verdicts = (result: Awaited<ReturnType<ReturnType<typeof createOrphanManager>["refresh"]>>) => {
  const window = decideWindow({ hostId: "host_a", result }), sorted = <T extends object>(rows: T[]) => [...rows].sort((a, b) => String((a as { regId?: string }).regId).localeCompare(String((b as { regId?: string }).regId)));
  return { observations: sorted([...result.observations.values()]), unchecked: [...result.unchecked].sort(), window: { clean: window.clean, refusal: window.refusal, blockers: sorted(window.blockers), unchecked: sorted(window.unchecked), notes: sorted(window.notes) } };
};

describe("manual refresh requests", () => {
  it("asks sixteen registrations in two requests and reads each proof file once per request", async () => {
    const { runs, host, refresh } = await fleet(16); host.proofs = [];
    const { counts } = realHost(host);
    const result = await refresh();
    expect(host.requests.map(r => r.regIds.length)).toEqual([0, 8, 8]);
    expect(counts).toEqual({ ps: 3, reads: 32 });
    for (const run of runs) expect(result.observations.get(run.regId)).toMatchObject({ useId: run.useId, proofState: "missing", reason: "no-proof" });
    await refresh();
    expect(counts).toEqual({ ps: 6, reads: 64 });
  });
  it("judges every run in a shared request exactly as a request of its own would", async () => {
    const { h, runs, host, refresh } = await fleet(16); const real = realHost(host);
    for (const run of runs) await h.end(run);
    h.status.set("thr_a", "archived"); h.t.now += MIN;
    host.rows.find(r => r.pid === 100)!.start = at(T0 + 40_000);
    const taken = runs[2]!.entry(); taken.groups = [{ pgid: 110, origin: "observed", leaderStart: host.rows.find(r => r.pid === 110)!.start, startedAt: T0 + 1000, members: [] }];
    host.proofs = host.proofs.filter(p => p.regId !== runs[3]!.regId);
    host.unreadable.add(runs[4]!.regId); real.broken.add(runs[5]!.regId);
    host.rows = host.rows.filter(r => r.pgid !== 160);
    const shared = verdicts(await refresh());
    expect(host.requests.map(r => r.regIds.length)).toEqual([0, 8, 8]);
    host.api.snapshot = async (id, input, signal) => { if (input.regIds.length > 1) throw new Error("response-too-large"); return real.ask(id, input, signal); };
    expect(verdicts(await refresh())).toEqual(shared);
    const of = (n: number) => shared.observations.find(o => o.regId === runs[n]!.regId);
    expect(of(0)).toMatchObject({ verdictReason: "pid-reuse" });
    expect(of(1)).toMatchObject({ verdictReason: "shared-group" });
    expect(of(2)!.groupViews).toEqual(expect.arrayContaining([expect.objectContaining({ pgid: 110, conflict: "shared-group" })]));
    expect(of(3)).toMatchObject({ reason: "no-proof" });
    expect(of(4)).toMatchObject({ reason: "proof-unreadable" });
    expect(of(5)).toMatchObject({ reason: "proof-invalid" });
    expect(of(6)).toMatchObject({ state: "gone" });
    expect(of(7)).toMatchObject({ state: "present", verdict: "wait-launcher", members: 2 });
    expect(shared.window.clean).toBe(false);
  });
  it("shows each run the working directories its own request would, whatever the size of its neighbors", async () => {
    const { runs, host, refresh } = await fleet(3); const real = realHost(host, "darwin");
    for (let i = 0; i < 128; i++) host.rows.push(row(10_000 + i, 100, 100, T0 + 2000));
    for (let i = 0; i < 70; i++) host.rows.push(row(20_000 + i, 120, 120, T0 + 2000));
    const cwds = async () => { const { observations } = await refresh(); return runs.map(run => observations.get(run.regId)!.groupViews!.flatMap(g => g.members.flatMap(m => m.cwd ? [`${m.pid} ${m.cwd}`] : []))); };
    const shared = await cwds();
    expect(host.requests.map(r => r.regIds.length)).toEqual([0, 3]);
    host.api.snapshot = async (id, input, signal) => { if (input.regIds.length > 1) throw new Error("response-too-large"); return real.ask(id, input, signal); };
    expect(await cwds()).toEqual(shared);
    expect(shared.map(list => list.length)).toEqual([64, 2, 64]);
  });
  it("asks one run at a time when the shared answer is over the row limit", async () => {
    const { runs, host, refresh } = await fleet(2); realHost(host);
    for (const [n, run] of runs.entries()) for (let i = 0; i < 1600; i++) host.rows.push(row(10_000 * (n + 1) + i, 100 + n * 10, 100 + n * 10, T0 + 2000));
    const result = await refresh();
    expect(host.requests.map(r => r.regIds.length)).toEqual([0, 2, 1, 1]);
    for (const run of runs) expect(result.observations.get(run.regId)).toMatchObject({ state: "present", members: 1602 });
    expect(result.lastRefresh.status).toBe("complete");
  });
  it("does not send a shared request over the group limit, which would drop groups", async () => {
    const { runs, host, refresh } = await fleet(8);
    for (const [n, run] of runs.entries()) run.entry().groups = Array.from({ length: 9 }, (_, i) => ({ pgid: 5000 + n * 10 + i, origin: "observed" as const, leaderStart: null, startedAt: T0, members: [] }));
    const result = await refresh();
    expect(host.requests.map(r => r.regIds.length)).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect(host.requests.slice(1).every(r => r.pgids.length === 9)).toBe(true);
    expect(result.observations.size).toBe(8);
  });
  it.each([["incomplete", "incomplete-snapshot", 4], ["timeout", "probe-timeout", 1]] as const)("leaves every row unchecked after an %s answer", async (kind, reason, asked) => {
    const { runs, host, refresh } = await fleet(3); const original = host.api.snapshot; let requests = 0;
    host.api.snapshot = async (id, input, signal) => {
      if (!input.regIds.length) return original(id, input, signal);
      requests++;
      if (kind === "timeout") throw Object.assign(new Error("deadline"), { code: "timeout" });
      return { ...await original(id, input, signal), complete: false };
    };
    const result = await refresh();
    expect(requests).toBe(asked);
    expect(result.observations.size).toBe(0);
    expect(result.uncheckedReasons).toEqual(Object.fromEntries(runs.map(run => [run.regId, reason])));
    expect(decideWindow({ hostId: "host_a", result }).clean).toBe(false);
  });
  it("publishes nothing when the caller cancels during a shared request", async () => {
    const { h, host } = await fleet(3); const original = host.api.snapshot, held = gate(), caller = new AbortController(); let asked = 0;
    host.api.snapshot = async (id, input, signal) => { if (input.regIds.length) { asked++; await held.wait; } return original(id, input, signal); };
    const result = h.manager.refresh("host_a", performance.now(), async publish => publish(), caller.signal).catch(error => String(error));
    await settle(() => asked === 1); caller.abort();
    expect(await result).toContain("canceled"); held.open(); await new Promise(resolve => setTimeout(resolve, 0));
    expect(asked).toBe(1);
    expect(h.manager.report(["host_a"]).hosts.host_a.lastRefresh).toBeUndefined();
  });
  it.each([["at once", 100], ["in the last second before the cutoff", 24_500]] as const)("copies the history as often for sixteen checks as for four, and no finished run with the neighbors, when they answer %s", async (_when, answeredAt) => {
    const copies = async (count: number) => {
      const { h, runs, host } = await fleet(count); h.t.mono = 0;
      const answer = host.api.snapshot;
      host.api.snapshot = async (id, input, signal) => { const snap = await answer(id, input, signal); if (input.regIds.length) h.t.mono = answeredAt; return snap; };
      const finished = await h.start({ pgid: 900, launcher: 3000 }); finished.entry().phase = "clean";
      const original = globalThis.structuredClone; let full = 0, clean = 0;
      const spy = vi.spyOn(globalThis, "structuredClone").mockImplementation(((value: unknown) => {
        if (Array.isArray(value) && value[0]?.phase) { if (value.length === count + 1) full++; clean += value.filter(e => e.phase === "clean").length; }
        return original(value);
      }) as typeof structuredClone);
      try { const result = await h.manager.refresh("host_a", 0, async publish => publish()); expect(result).toMatchObject({ good: true }); expect(result.observations.size).toBe(runs.length); } finally { spy.mockRestore(); }
      return { full, clean };
    };
    const four = await copies(4);
    expect(four).toEqual({ full: 3, clean: 3 });
    expect(await copies(16)).toEqual(four);
  });
  it.each([["long before", 100], ["just before", 24_500]] as const)("keeps the rows checked %s the cutoff in the publish timeout when the rest hangs", async (_when, checkedAt) => {
    const { h, host } = await fleet(9); h.t.mono = 0;
    const original = host.api.snapshot, first = gate(), hung = gate(), published = gate(); let asked = 0, now = 0;
    host.api.snapshot = async (id, input, signal) => { if (input.regIds.length === 8) await first.wait; else if (input.regIds.length) { asked++; await hung.wait; } return original(id, input, signal); };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    /** Moves the monotonic clock and, unless the timers are running late, the timers with it. */
    const to = async (at: number, timers = at) => { h.t.mono = at; await vi.advanceTimersByTimeAsync(timers - now); now = timers; };
    try {
      const refreshing = h.manager.refresh("host_a", 0, async publish => { await published.wait; publish(); });
      await to(0); expect(asked).toBe(1);
      // The answer is prepared at the cutoff, so it holds the rows checked long before it and just before it alike.
      h.t.mono = checkedAt; first.open(); await vi.advanceTimersByTimeAsync(0);
      if (checkedAt < 24_000) { await to(8000); await to(24_000); }
      await to(25_000); await to(28_000);
      const result = await refreshing;
      expect(result).toMatchObject({ good: false, reason: "publish-timeout" });
      expect(result.observations.size).toBe(8); expect(result.unchecked).toHaveLength(1);
      expect(result.preparedReport?.registered).toBe(9);
    } finally { published.open(); hung.open(); vi.useRealTimers(); }
  });
});
