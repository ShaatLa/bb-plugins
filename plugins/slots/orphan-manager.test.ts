import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuditEvent, State } from "./contract.js";
import { createOrphanManager, type HostApi, type ManagerDeps } from "./orphan-manager.js";
import { BACKOFF_MS, GRACE_MS, RUN_MAX, RUN_TTL_MS, nextDelay, type OrphanMode, type ProcRow, type Proof } from "./orphans.js";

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
  const h = { rows: [] as ProcRow[], proofs: [] as Proof[], snapshots: 0, down: false, now: () => T0, requests: [] as { regIds: string[]; peerRegIds: string[]; pgids: number[]; launcherPids: number[] }[], hold: undefined as Promise<void> | undefined, unreadable: new Set<string>(), clockOffset: 0 };
  const api: HostApi = {
    async snapshot(_host, input) {
      h.snapshots++; h.requests.push(input);
      if (h.hold) await h.hold;
      if (h.down) throw Object.assign(new Error("unreachable"), { code: "unreachable" });
      // Like the real host: only the proofs asked for, and the launchers asked for are always present.
      const proofStates = input.regIds.map(regId => ({ regId, state: h.unreadable.has(regId) ? "unreadable" as const : h.proofs.some(p => p.regId === regId) ? "ok" as const : "missing" as const }));
      return { at: h.now() + h.clockOffset, uid: 501, complete: true, selfChain: [9000], rows: [...h.rows], proofStates,
        proofs: h.proofs.filter(p => !h.unreadable.has(p.regId) && (input.regIds.includes(p.regId) || input.peerRegIds.includes(p.regId))) };
    },
  };
  return Object.assign(h, { api });
}
type Status = "live" | "archived" | "deleted" | "missing" | "error";
async function harness(options: { mode?: OrphanMode; hosts?: string[] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "slots-orphans-")); dirs.push(dir);
  const t = { now: T0, mode: options.mode ?? "report" as OrphanMode, lookupHold: undefined as Promise<void> | undefined };
  const status = new Map<string, Status>([["thr_a", "live"], ["thr_b", "live"]]);
  const hosts = new Map<string, ReturnType<typeof fakeHost>>();
  for (const id of options.hosts ?? ["host_a"]) { const h = fakeHost(); h.now = () => t.now; hosts.set(id, h); }
  const state = { leases: [] as any[], requests: [] as any[] };
  const events: AuditEvent[] = [], notices: { threadId: string; text: string }[] = [];
  const lookupCalls: string[] = [];
  const deps = (): ManagerDeps => ({
    dir, now: () => t.now, sleep: async ms => { t.now += ms; }, mode: () => t.mode, state: () => state as unknown as State,
    lookup: async id => { lookupCalls.push(id); if (t.lookupHold) await t.lookupHold; const s = status.get(id) ?? "missing"; if (s === "error") throw new Error("lookup failed"); return s === "missing" ? null : s === "archived" ? { archivedAt: 1 } : s === "deleted" ? { deletedAt: 1 } : {}; },
    host: { snapshot: (id, input, s) => hosts.get(id)!.api.snapshot(id, input, s) },
    audit: async e => { events.push(e); }, notify: async (threadId, text) => { notices.push({ threadId, text }); }, publish: () => {}, warn: () => {},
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
  it("a use or lease still accounted keeps the run active, never a candidate", async () => {
    const { h, run } = await ready(); run.host.rows = run.host.rows.filter(r => r.pid !== 50);
    await h.manager.sync(); h.t.now += 20 * MIN; await h.manager.sync(); await h.manager.runDue(); await h.advance(MIN);
    expect(h.manager.report(["host_a"]).hosts.host_a.candidates).toEqual([]);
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
    h.t.now += RUN_TTL_MS + MIN;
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
    expect(h.manager.report(["host_a"]).hosts.host_a.clock).toEqual({ skewMs: 10 * MIN, worstMs: 10 * MIN, trusted: false });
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
    expect(h.manager.report(["host_a"]).hosts.host_a.clock).toMatchObject({ trusted: false, worstMs: 4000 });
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
    const h = await harness({ hosts: ["host_a", "host_b"] }); h.status.set("thr_a", "archived");
    const a = await h.start({ hostId: "host_a" });
    const bs = [] as Awaited<ReturnType<typeof h.start>>[];
    for (const pgid of [100, 200, 300, 400, 500]) bs.push(await h.start({ hostId: "host_b", pgid, launcher: pgid - 50, useId: `use-b${pgid}` }));
    await h.end(a); for (const b of bs) await h.end(b);
    const hold = gate(); bs[0]!.host.hold = hold.wait;
    h.t.now += MIN;
    const pass = h.manager.runDue();
    await settle(() => a.entry().checks === 1 && bs[0]!.host.snapshots >= 3);
    await new Promise(r => setTimeout(r, 20)); // let host_a's round finish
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
