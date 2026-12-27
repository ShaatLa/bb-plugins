// Orphan sweep, server side (report only): the registry of slots-run launches, per-registration check timers and the report.
// It reads a host's process table through `host`; it never signals a process and never deletes a file.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomInt } from "node:crypto";
import type { AuditEvent, State } from "./contract.js";
import {
  CLOCK_BOUND_MS, CWD_CAP, WINDOW_TOL_MS, GRACE_MS, PROOF_MISSING_MAX, REPORT_ROWS, RUN_MAX, RUN_TTL_MS, decide, emptyRegistry, evaluate, nextDelay, prune, reclaim, useActive, useLive,
  parseStart, type FreshObservation, type LastRefresh, type GroupView, type HostReport, type OrphanMode, type OrphanReport, type ProcSnapshot, type Registry, type ReportRow, type RunEntry, type ThreadStatus, type Verdict,
} from "./orphans.js";

/** A FIFO, in-memory mutex per host. Timed-out and canceled waiters leave the queue. */
export class ProbeLock {
  private queues = new Map<string, Array<() => boolean>>();
  constructor(private readonly now: () => number = () => performance.now()) {}
  tryAcquire(host: string): (() => void) | null {
    if (this.queues.has(host)) return null;
    this.queues.set(host, []);
    return this.releaseFor(host);
  }
  private releaseFor(host: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const queue = this.queues.get(host)!;
      let next: (() => boolean) | undefined;
      while ((next = queue.shift())) if (next()) return;
      this.queues.delete(host);
    };
  }
  acquire(host: string, waitMs: number, signal?: AbortSignal): Promise<(() => void) | null> {
    if (signal?.aborted || waitMs <= 0) return Promise.resolve(null);
    const deadline = this.now() + waitMs;
    const immediate = this.tryAcquire(host);
    if (immediate) {
      if (signal?.aborted || this.now() >= deadline) { immediate(); return Promise.resolve(null); }
      return Promise.resolve(immediate);
    }
    return new Promise(resolve => {
      const queue = this.queues.get(host)!;
      let timer: ReturnType<typeof setTimeout>;
      let settled = false;
      const finish = (acquired: boolean) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (!acquired) { const i = queue.indexOf(grant); if (i >= 0) queue.splice(i, 1); }
        resolve(acquired ? this.releaseFor(host) : null);
      };
      const grant = () => { const valid = !signal?.aborted && this.now() < deadline; finish(valid); return valid; };
      const cancel = () => finish(false);
      queue.push(grant);
      signal?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(cancel, Math.max(0, deadline - this.now()));
      if (signal?.aborted) cancel();
    });
  }
}

export interface HostApi {
  snapshot(hostId: string, input: { regIds: string[]; peerRegIds: string[]; pgids: number[]; launcherPids: number[] }, signal: AbortSignal): Promise<ProcSnapshot>;
}
export interface AccountingSnapshot { rev: number; leases: Array<{ id: string; pool: string; holderThreadId: string; uses: Array<{ id: string; threadId: string }> }> }
export type RefreshResult = { preparedReport?: HostReport; entries: RunEntry[]; at: number; good: boolean; reason?: string; unchecked: string[]; uncheckedReasons: Record<string, string>; observations: Map<string, FreshObservation>; stamp?: { at: number; probeMs: number; clock?: { skewMs: number; worstMs: number; trusted: boolean } }; lastRefresh: LastRefresh; accounting?: { revEntry?: number; revStart: number; revFinal: number; leases: AccountingSnapshot["leases"] } };
export interface ManagerDeps {
  accounting?: (hostId: string) => AccountingSnapshot;
  probeLock?: ProbeLock;
  dir: string; now: () => number; monotonic?: () => number; sleep: (ms: number) => Promise<void>;
  mode: () => OrphanMode;
  state: () => State;
  /** Exact BB status of the thread: a missing record is `null`, which never counts as deleted. */
  lookup: (threadId: string) => Promise<{ archivedAt?: unknown; deletedAt?: unknown } | null>;
  /** Thread storage and environment paths on this host, for the report's cwd class. */
  cwdRoots?: (threadId: string, hostId: string) => Promise<{ storage?: string; env?: string }>;
  host: HostApi;
  audit: (event: AuditEvent) => Promise<void>;
  notify: (threadId: string, text: string) => Promise<void>;
  publish: () => void; warn: (message: string) => void;
}
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const token = (n: number) => Array.from({ length: n }, () => ALPHABET[randomInt(36)]).join("");
const PROBE_DEADLINE_MS = 8000, CONCURRENCY = 3;
/** The host contract's limits for one snapshot request. */
const ASK_REG_IDS = 8, ASK_PEERS = 56, ASK_PGIDS = 64;
const askedPgids = (entry: RunEntry) => entry.groups.map(g => g.pgid).slice(0, ASK_PGIDS);
const chunks = <T>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
/** A shared answer as one run's own request shows it: working directories only for the first CWD_CAP processes of its groups. */
function ownCwds(snap: ProcSnapshot, entry: RunEntry): ProcSnapshot {
  const proof = snap.proofs.find(p => p.regId === entry.regId);
  const groups = new Set([...askedPgids(entry), ...(proof ? [proof.pgid, ...(proof.survivors ?? []).map(s => s.pgid)] : [])]);
  let left = CWD_CAP;
  return { ...snap, rows: snap.rows.map(row => { if (groups.has(row.pgid) && left-- > 0) return row; const { cwd: _, ...rest } = row; return rest; }) };
}

function within<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => { controller.abort(); reject(Object.assign(new Error("canceled"), { code: "canceled" })); };
    if (parent?.aborted) abort(); else parent?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => { controller.abort(); reject(Object.assign(new Error("deadline"), { code: "timeout" })); }, ms);
  });
  return Promise.race([run(controller.signal), interrupted]).finally(() => { clearTimeout(timer); parent?.removeEventListener("abort", abort); });
}
/** Freeze a result's cloned object graph, including rows shared with its published status. */
function freezeValues<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeValues(child);
    Object.freeze(value);
  }
  return value;
}
function readOnlyObservations(source: Map<string, FreshObservation>): Map<string, FreshObservation> {
  const map = new Map([...source].map(([id, value]) => [id, freezeValues(structuredClone(value))]));
  Object.freeze(map);
  let proxy: Map<string, FreshObservation>;
  proxy = new Proxy(map, { get(target, property) {
    if (property === "set" || property === "delete" || property === "clear") return () => { throw new TypeError("read-only observations"); };
    if (property === "valueOf") return () => proxy;
    if (property === "forEach") return (callback: (value: FreshObservation, key: string, map: Map<string, FreshObservation>) => void, thisArg?: unknown) => target.forEach((value, key) => callback.call(thisArg, value, key, proxy));
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  return proxy;
}
const inside = (path: string | undefined, root: string | undefined) => !!path && !!root && (path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`));

export function createOrphanManager(deps: ManagerDeps) {
  const monotonic = deps.monotonic ?? (() => performance.now());
  const probeLock = deps.probeLock ?? new ProbeLock(monotonic);
  let registry: Registry = emptyRegistry();
  let saved = "";
  let writing: Promise<unknown> = Promise.resolve();
  const meta = new Map<string, { at: number; probeMs: number; clock?: { skewMs: number; worstMs: number; trusted: boolean } }>();
  const running = new Set<string>();
  /** One round of checks per host at a time: a host that does not answer holds back only its own runs. */
  const rounds = new Map<string, Promise<void>>();
  const refreshes = new Map<string, { promise: Promise<RefreshResult>; controller: AbortController; callers: number }>();
  const refreshEntries = new Map<string, Map<string, RunEntry>>();
  const refreshFallbacks = new Map<string, () => void>();
  const lastRefresh = new Map<string, LastRefresh>();
  const stampRevisions = new Map<string, number>();
  const sampleOrders = new Map<string, number>(), committedOrders = new Map<string, number>();
  const nextSample = (host: string) => { const order = (sampleOrders.get(host) ?? 0) + 1; sampleOrders.set(host, order); return order; };
  const commitStamp = (host: string, stamp: NonNullable<ReturnType<typeof meta.get>>, order: number) => {
    if (order <= (committedOrders.get(host) ?? 0)) return false;
    meta.set(host, stamp); committedOrders.set(host, order); stampRevisions.set(host, (stampRevisions.get(host) ?? 0) + 1); return true;
  };
  const generations = new Map<string, number>();
  /** Counts archive/delete events per thread, so a check that awaited a thread lookup can tell it missed one. */
  const endedEvents = new Map<string, number>();
  const file = join(deps.dir, "runs.json");
  const enabled = () => deps.mode() !== "off";

  async function load() {
    try {
      const raw = JSON.parse(await readFile(file, "utf8"));
      // An unreadable registry is empty evidence, not a crash: nothing is signalled without a registration.
      registry = raw?.version === 1 && Array.isArray(raw.entries) ? { version: 1, entries: raw.entries, overflow: raw.overflow ?? {} } : emptyRegistry();
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") deps.warn(`Slots orphan registry unreadable: ${String(error)}`); registry = emptyRegistry(); }
    saved = JSON.stringify(registry);
  }
  async function save() {
    const text = JSON.stringify(registry);
    if (text === saved) return;
    saved = text;
    writing = writing.then(async () => {
      await mkdir(deps.dir, { recursive: true });
      await writeFile(`${file}.tmp`, text, { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    }).catch(error => deps.warn(`Slots orphan registry save failed: ${String(error)}`));
    await writing;
    deps.publish();
  }
  const find = (regId: string) => registry.entries.find(e => e.regId === regId);

  async function audit(entry: RunEntry, stage: string, result: string, extra: { pgid?: number; members?: number } = {}) {
    await deps.audit({ seq: 0, at: deps.now(), type: "orphan", hostId: entry.hostId, threadId: entry.threadId, useId: entry.useId, outcome: stage, reason: result,
      orphan: { regId: entry.regId, stage, result, ...(stage === "bind" && entry.proofNote ? { proofNote: entry.proofNote } : {}), ...extra } }).catch(error => deps.warn(`Slots orphan audit failed: ${String(error)}`));
  }

  /** Issues a one-time registration for a granted use; the launcher then writes its proof on the host. */
  async function register(threadId: string, useId: string, hostId?: string): Promise<{ regId: string | null; hostId?: string; reason?: string }> {
    if (!enabled()) return { regId: null, reason: "off" };
    const state = deps.state();
    const lease = state.leases.find(l => l.uses?.some(u => u.id === useId && u.threadId === threadId));
    const use = lease?.uses?.find(u => u.id === useId);
    if (!lease || !use) return { regId: null, reason: "not-granted" };
    // A remote run names its machine; it must be the machine the lease is on, or the proof would be read from the wrong host.
    if (hostId !== undefined && hostId !== lease.hostId) return { regId: null, reason: "host-mismatch" };
    // One registration per use: asking again, bound or not, returns the same one.
    const existing = registry.entries.find(e => e.useId === useId && e.threadId === threadId && e.phase !== "clean" && e.phase !== "expired");
    if (existing) return { regId: existing.regId, hostId: existing.hostId };
    const { expired } = reclaim(registry, lease.hostId, deps.now());
    refreshFallbacks.get(lease.hostId)?.();
    for (const e of expired) await audit(e, "expired", "evidence-expired");
    if (registry.entries.filter(e => e.hostId === lease.hostId).length >= RUN_MAX) {
      registry.overflow[lease.hostId] = (registry.overflow[lease.hostId] ?? 0) + 1;
      await save();
      return { regId: null, reason: "registry-full" };
    }
    const now = deps.now();
    const entry: RunEntry = { regId: `reg-${token(24)}`, hostId: lease.hostId, threadId, useId, leaseId: lease.id, issuedAt: now, expiresAt: now + RUN_TTL_MS, phase: "issued",
      groups: [], etaAt: lease.grantedAt + lease.estMs, useExpiresAt: use.expiresAt, nextCheckAt: null, reason: "registered", checks: 0 };
    registry.entries.push(entry);
    refreshEntries.get(entry.hostId)?.set(entry.regId, structuredClone(entry));
    refreshFallbacks.get(entry.hostId)?.();
    await save();
    return { regId: entry.regId, hostId: entry.hostId };
  }

  async function bind(input: { threadId: string; useId: string; regId: string; pid: number; launcherPid: number; why?: "ps" | "runs-dir" | "write" | "other" }): Promise<{ bound: boolean; reason?: string }> {
    const e = find(input.regId);
    if (!e || e.threadId !== input.threadId || e.useId !== input.useId || e.proof) return { bound: false, reason: "identity-mismatch" };
    const refuse = async (reason: "bind-refused" | "ended-before-bind" | "use-ended") => {
      if (!registry.entries.includes(e) || e.proof) return { bound: false, reason: "identity-mismatch" };
      e.proofNote = reason; refreshFallbacks.get(e.hostId)?.(); await audit(e, "bind", reason); await save(); return { bound: false, reason };
    };
    if (e.endedAt !== undefined || !useLive(e, deps.state())) return refuse("use-ended");
    let snap: ProcSnapshot; const probeStart = deps.now();
    try { snap = await within(signal => deps.host.snapshot(e.hostId, { regIds: [e.regId], peerRegIds: [], pgids: [input.pid], launcherPids: [input.launcherPid] }, signal), 5000); }
    catch { return refuse("bind-refused"); }
    if (!registry.entries.includes(e) || e.proof) return { bound: false, reason: "identity-mismatch" };
    if (e.endedAt !== undefined || !useLive(e, deps.state())) return refuse("use-ended");
    if (registry.entries.some(peer => peer !== e && relevant(peer, e.hostId) && (peer.proof?.pgid === input.pid || peer.groups.some(group => group.pgid === input.pid)))) return refuse("bind-refused");
    const leader = snap.rows.find(r => r.pid === input.pid), launcher = snap.rows.find(r => r.pid === input.launcherPid);
    if (!leader) return refuse("ended-before-bind");
    if (!snap.complete || Math.max(Math.abs(snap.at - probeStart), Math.abs(snap.at - deps.now())) > CLOCK_BOUND_MS || snap.proofStates?.find(p => p.regId === e.regId)?.state !== "missing" || !launcher || !Number.isFinite(leader.startedAt) || !Number.isFinite(parseStart(leader.start)) || !Number.isFinite(parseStart(launcher.start)) || leader.pgid !== input.pid || leader.ppid !== input.launcherPid || leader.startedAt < e.issuedAt - WINDOW_TOL_MS || leader.startedAt > snap.at + WINDOW_TOL_MS) return refuse("bind-refused");
    e.proof = { regId: e.regId, uid: snap.uid, leaderPid: input.pid, pgid: input.pid, leaderStart: leader.start, launcherPid: input.launcherPid, launcherStart: launcher.start, createdAt: deps.now() };
    e.phase = "bound"; e.groups.unshift({ pgid: input.pid, origin: "launcher", leaderStart: leader.start, startedAt: leader.startedAt, members: [] });
    if (input.why) e.proofNote = input.why;
    refreshFallbacks.get(e.hostId)?.(); await audit(e, "bind", "bound"); await save(); return { bound: true };
  }

  /** Moves one registration along the accounting: an ended use starts its first check one minute later; an ETA reached while it runs is a probe-only signal. Says whether the entry changed. */
  function advance(e: RunEntry, now: number, state: State): boolean {
    if (e.phase !== "issued" && e.phase !== "bound") return false;
    if (e.endedAt !== undefined) {
      // The use ended while its lease was still held: the lease's own end is the later one, and the minute counts from it.
      if (!e.leaseHeld || useActive(e, state)) return false;
      e.leaseHeld = false; e.quietUntil = now + 60_000; e.nextCheckAt = Math.max(e.nextCheckAt ?? 0, e.quietUntil); e.reason = "lease-ended";
      return true;
    }
    if (useLive(e, state)) {
      let changed = false;
      const use = state.leases.flatMap(l => l.uses ?? []).find(u => u.id === e.useId);
      if (use && e.useExpiresAt !== use.expiresAt) { e.useExpiresAt = use.expiresAt; changed = true; }
      if (!e.etaChecked && e.etaAt !== undefined && now >= e.etaAt) { e.etaChecked = true; e.nextCheckAt = e.etaAt + 60_000; e.reason = "eta"; changed = true; }
      return changed;
    }
    e.endedAt = now; e.endReason = e.useExpiresAt !== undefined && now >= e.useExpiresAt ? "expiry" : "release";
    e.leaseHeld = useActive(e, state);
    e.nextCheckAt = now + 60_000; e.quietUntil = now + 60_000; e.reason = "ended";
    return true;
  }
  async function sync() {
    if (!enabled()) return;
    const now = deps.now(), state = deps.state();
    let changed = false;
    for (const e of registry.entries) if (advance(e, now, state)) changed = true;
    // An unchanged registry costs no serialization and no copy. Every other writer saves what it changed itself.
    if (!changed) return;
    for (const update of refreshFallbacks.values()) update();
    await save();
  }
  const quiet = (e: RunEntry) => e.quietUntil ?? (e.endedAt ?? 0) + 60_000;
  /** An archived or deleted thread brings its next check forward, never before one minute after the use or its lease ended. */
  async function threadEnded(threadId: string) {
    const now = deps.now();
    endedEvents.set(threadId, (endedEvents.get(threadId) ?? 0) + 1);
    for (const e of registry.entries) if (e.threadId === threadId && e.endedAt !== undefined && e.nextCheckAt !== null && (e.phase === "issued" || e.phase === "bound")) e.nextCheckAt = Math.min(e.nextCheckAt, Math.max(quiet(e), now));
    for (const update of refreshFallbacks.values()) update();
    await save();
  }

  async function threadStatus(threadId: string): Promise<ThreadStatus> {
    try {
      const thread = await within(() => deps.lookup(threadId), 10_000);
      return !thread ? "unknown" : thread.deletedAt ? "deleted" : thread.archivedAt ? "archived" : "live";
    } catch { return "unknown"; }
  }
  async function classifyCwd(entry: RunEntry, groups: GroupView[]) {
    const cwds = groups.flatMap(g => g.members.map(m => m.cwd));
    if (!deps.cwdRoots || !cwds.length || cwds.some(c => !c)) { entry.cwdClass = "unknown"; return; }
    const roots = await deps.cwdRoots(entry.threadId, entry.hostId).catch(() => ({}) as { storage?: string; env?: string });
    if (!roots.storage && !roots.env) { entry.cwdClass = "unknown"; return; }
    entry.cwdClass = cwds.every(c => inside(c, roots.storage)) ? "thread-storage" : cwds.every(c => inside(c, roots.env)) ? "thread-env" : "other";
  }

  /** One check of one registration. */
  async function check(entry: RunEntry): Promise<string> {
    const t0 = deps.now(), wasEnded = entry.endedAt !== undefined, epoch = endedEvents.get(entry.threadId) ?? 0;
    const peers = registry.entries.filter(e => e.hostId === entry.hostId && e.regId !== entry.regId && (e.phase === "issued" || e.phase === "bound"));
    // Only runs still waiting for their proof need it fetched; bound peers carry theirs.
    const peerRegIds = peers.filter(e => !e.proof).sort((a, b) => b.issuedAt - a.issuedAt).slice(0, 56).map(e => e.regId);
    let snap: ProcSnapshot | undefined, probeReason = "";
    try { snap = await within(s => deps.host.snapshot(entry.hostId, { regIds: [entry.regId], peerRegIds, pgids: entry.groups.map(g => g.pgid).slice(0, 64), launcherPids: entry.proof ? [entry.proof.launcherPid] : [] }, s), PROBE_DEADLINE_MS); }
    catch (error) {
      const code = String((error as { code?: unknown }).code ?? "");
      probeReason = code === "unknown_method" ? "host-entry-old" : code === "timeout" ? "probe-timeout" : "probe-failed";
    }
    if (!registry.entries.includes(entry)) return "";
    const liveEntry = entry, original = structuredClone(entry);
    entry = structuredClone(entry);
    const commit = () => {
      if (!registry.entries.includes(liveEntry)) return false;
      // Scheduling writers may have advanced the live row while lookups were in flight.
      const scheduling = ["endedAt", "endReason", "leaseHeld", "quietUntil", "nextCheckAt", "reason", "useExpiresAt", "etaChecked"] as const;
      const preserved: Partial<RunEntry> = {};
      for (const key of scheduling) if (!Object.is(liveEntry[key], original[key])) Object.assign(preserved, { [key]: liveEntry[key] });
      if ((!original.proof && liveEntry.proof) || original.proofNote !== liveEntry.proofNote) Object.assign(preserved, { proof: liveEntry.proof, phase: liveEntry.phase, groups: liveEntry.groups, proofNote: liveEntry.proofNote });
      Object.assign(liveEntry, entry, preserved);
      if (stamp) commitStamp(liveEntry.hostId, stamp, order);
      return true;
    };
    const t1 = deps.now(), probeMs = t1 - t0;
    const order = nextSample(entry.hostId);
    // The host stamped its snapshot somewhere between t0 and t1 on its own clock: the worst case it is off by is the farther end.
    const clock = snap ? { skewMs: Math.round(snap.at - (t0 + t1) / 2), worstMs: Math.max(Math.abs(snap.at - t0), Math.abs(snap.at - t1)), trusted: false } : undefined;
    if (clock) clock.trusted = clock.worstMs <= CLOCK_BOUND_MS;
    const stamp = snap?.complete && snap.proofStates?.some(p => p.regId === entry.regId) && clock?.trusted ? { at: t1, probeMs, clock } : undefined;
    if (clock && !clock.trusted) { snap = undefined; probeReason = "clock-uncertain"; }
    const now = deps.now(), state = deps.state();
    advance(entry, now, state);
    // The use or its lease ended while the probe ran, or this check came before its minute: the snapshot may predate the end, so the check waits.
    if ((!wasEnded && entry.endedAt !== undefined) || (entry.endedAt !== undefined && t0 < quiet(entry))) {
      if (entry.endedAt !== undefined) entry.nextCheckAt = Math.max(entry.nextCheckAt ?? 0, quiet(entry));
      if (commit()) await save(); return probeReason;
    }
    const active = useActive(entry, state);
    entry.lastAt = now;
    const others = peers;
    const judged = snap ? evaluate(entry, snap, others) : { evaluation: { kind: "unknown" as const, reason: probeReason }, proof: undefined, learned: [] };
    if (judged.proof && !entry.proof) {
      entry.proof = judged.proof; entry.phase = "bound";
      entry.groups = [{ pgid: judged.proof.pgid, origin: "launcher", leaderStart: judged.proof.leaderStart, startedAt: Date.parse(judged.proof.leaderStart), members: [] }, ...entry.groups];
    }
    for (const g of judged.learned) if (!entry.groups.some(x => x.pgid === g.pgid)) entry.groups.push(g);
    // A proof still missing or invalid after the end is retried a few times; an unreadable one is only a failed read and never ends the retries.
    const noProof = judged.evaluation.kind === "unknown" && (judged.evaluation.reason === "no-proof" || judged.evaluation.reason === "proof-invalid") && entry.endedAt !== undefined && !active;
    if (noProof) entry.proofMissing = (entry.proofMissing ?? 0) + 1;
    const unbound = noProof && (entry.proofMissing ?? 0) >= PROOF_MISSING_MAX;
    const evaluated = judged.evaluation.kind !== "unknown";
    const status = evaluated && !active ? await threadStatus(entry.threadId) : "unknown";
    if (!registry.entries.includes(liveEntry)) return probeReason;
    const plan = decide(entry, judged.evaluation, { threadStatus: status, useActive: active, now });
    entry.checks++;
    entry.reason = plan.reason; entry.lastVerdict = plan.verdict; entry.confirmedSince = plan.confirmedSince;
    // A thread archived while the lookup ran keeps its brought-forward check instead of the full backoff.
    entry.nextCheckAt = plan.nextCheckAt !== null && (endedEvents.get(entry.threadId) ?? 0) !== epoch ? Math.min(plan.nextCheckAt, Math.max(quiet(entry), deps.now())) : plan.nextCheckAt;
    // What a later stage could act on is the groups without a conflict; the rest is only reported as unknown.
    const counted = judged.evaluation.kind !== "present" ? [] : plan.verdict === "would-stop" || plan.verdict === "wait-launcher" ? judged.evaluation.groups.filter(g => !g.conflict) : judged.evaluation.groups;
    entry.groupsLeft = counted.length;
    entry.membersLeft = counted.reduce((n, g) => n + g.members.length, 0);
    if (judged.evaluation.kind === "present") await classifyCwd(entry, judged.evaluation.groups);
    if (!registry.entries.includes(liveEntry)) return probeReason;
    if (unbound) { entry.phase = "unbound"; entry.nextCheckAt = null; }
    if (!commit()) return probeReason;
    entry = liveEntry;
    await audit(entry, "check", plan.verdict === "unknown" || plan.verdict === "active" ? `${plan.verdict}:${plan.reason}` : plan.verdict, { members: entry.membersLeft });
    if (!registry.entries.includes(entry)) return probeReason;
    if (plan.verdict === "live-thread" && !entry.notifiedAt) {
      entry.notifiedAt = now;
      await deps.notify(entry.threadId, `Processes of a finished slots-run use remain on \`${entry.hostId}\` (${entry.membersLeft} in ${entry.groupsLeft} group${entry.groupsLeft === 1 ? "" : "s"}). Slots only reports this; stop them yourself if they are yours.`);
    }
    if (!registry.entries.includes(entry)) return probeReason;
    if (plan.verdict === "clean") entry.phase = "clean";
    await save();
    return probeReason;
  }

  /** Runs what is due, a few at a time per host; hosts do not wait for each other. Entries past their evidence only get a report. */
  async function runDue() {
    if (!enabled()) return;
    const now = deps.now();
    const hosts = new Set(registry.entries.filter(e =>
      ((e.phase === "issued" || e.phase === "bound") && e.nextCheckAt !== null && e.nextCheckAt <= now) ||
      (e.phase !== "clean" && e.phase !== "expired" && now >= e.expiresAt) ||
      (e.phase === "clean" && now - (e.lastAt ?? e.issuedAt) > 86_400_000) || now >= e.expiresAt + RUN_TTL_MS
    ).map(e => e.hostId));
    const started: Promise<void>[] = [];
    for (const hostId of hosts) {
      if (rounds.has(hostId)) continue;
      const round = runHost(hostId).finally(() => rounds.delete(hostId));
      rounds.set(hostId, round); started.push(round);
    }
    await Promise.all(started);
  }
  async function runHost(hostId: string) {
    const release = await probeLock.acquire(hostId, 45_000);
    if (!release) return;
    const started = monotonic();
    try {
      if (!enabled()) return;
      const now = deps.now();
      const scoped: Registry = { version: 1, entries: registry.entries.filter(e => e.hostId === hostId), overflow: registry.overflow };
      const { expired } = prune(scoped, now);
      const retained = new Set(scoped.entries);
      registry.entries = registry.entries.filter(e => e.hostId !== hostId || retained.has(e));
      for (const e of expired) await audit(e, "expired", "evidence-expired");
      await save();
      const list = registry.entries.filter(e => e.hostId === hostId && (e.phase === "issued" || e.phase === "bound") && e.nextCheckAt !== null && e.nextCheckAt <= now && !running.has(e.regId));
      for (let i = 0; i < list.length; i += CONCURRENCY) {
        if (monotonic() - started >= 5_000) break;
        let down = false;
        await Promise.allSettled(list.slice(i, i + CONCURRENCY).map(async e => {
          running.add(e.regId);
          try { const reason = await check(e); if (reason === "probe-timeout" || reason === "probe-failed") down = true; }
          catch (error) { deps.warn(`Slots orphan check failed: ${String(error)}`); if (registry.entries.includes(e)) { e.nextCheckAt = deps.now() + nextDelay(e.checks); await save(); } }
          finally { running.delete(e.regId); }
        }));
        if (down && monotonic() - started >= 5_000) return;
        if (down) { for (const e of list.slice(i + CONCURRENCY)) if (registry.entries.includes(e)) e.nextCheckAt = deps.now() + 60_000; await save(); return; }
      }
    } finally { release(); }
  }

  const relevant = (e: RunEntry, hostId: string) => e.hostId === hostId && e.phase !== "clean" && !((e.phase === "unbound" || e.phase === "expired") && !e.proof && !e.groups.length);
  function refresh(hostId: string, entered: number, publish: (callback: () => void) => Promise<void>, signal?: AbortSignal): Promise<RefreshResult> {
    const join = (shared: { promise: Promise<RefreshResult>; controller: AbortController; callers: number }) => {
      if (signal?.aborted) return Promise.reject(new Error("canceled"));
      shared.callers++;
      return new Promise<RefreshResult>((resolve, reject) => {
        let attached = true;
        const detach = () => { if (!attached) return; attached = false; signal?.removeEventListener("abort", abort); if (--shared.callers === 0 && !shared.controller.signal.aborted) { shared.controller.abort(); if (refreshes.get(hostId) === shared) refreshes.delete(hostId); } };
        const abort = () => { detach(); reject(new Error("canceled")); };
        signal?.addEventListener("abort", abort, { once: true });
        shared.promise.then(value => { if (attached) { detach(); resolve(value); } }, error => { if (attached) { detach(); reject(error); } });
        if (signal?.aborted) abort();
      });
    };
    if (signal?.aborted) return Promise.reject(new Error("canceled"));
    const existing = refreshes.get(hostId);
    if (existing) return join(existing);
    const revEntry = deps.accounting?.(hostId).rev;
    const controller = new AbortController();
    const monotonic = deps.monotonic ?? (() => performance.now());

    const generation = (generations.get(hostId) ?? 0) + 1; generations.set(hostId, generation);
    const known = new Map<string, RunEntry>();
    const collect = () => { for (const entry of registry.entries) if (relevant(entry, hostId)) known.set(entry.regId, structuredClone(entry)); };
    const run = (async (): Promise<RefreshResult> => {
      const release = await probeLock.acquire(hostId, Math.max(0, Math.min(20_000, entered + 30_000 - monotonic())), controller.signal);
      if (!release) {
        const stamp = meta.get(hostId);
        const status: LastRefresh = { at: deps.now(), status: "failed", unchecked: [], reason: "sweep-busy" };
        const busy: RefreshResult = { entries: structuredClone(registry.entries.filter(e => e.hostId === hostId)), at: stamp?.at ?? 0, good: false, reason: "sweep-busy", unchecked: [], uncheckedReasons: {}, observations: readOnlyObservations(new Map()), ...(stamp ? { stamp: structuredClone(stamp) } : {}), lastRefresh: status };
        busy.preparedReport = report([hostId], busy.observations, new Map([[hostId, busy]])).hosts[hostId];
        freezeValues(busy.entries); freezeValues(busy.unchecked); freezeValues(busy.uncheckedReasons); freezeValues(busy.lastRefresh); freezeValues(busy.preparedReport); if (busy.stamp) freezeValues(busy.stamp);
        return Object.freeze(busy);
      }
      try {
      const acquired = monotonic();
      const revStart = deps.accounting?.(hostId).rev;
      collect(); refreshEntries.set(hostId, known);
      const probeDeadline = Math.min(acquired + 25_000, entered + 55_000), publishDeadline = Math.min(acquired + 28_000, entered + 58_000);
      const observations = new Map<string, FreshObservation>();
      const previousStamp = meta.get(hostId) ? structuredClone(meta.get(hostId)!) : undefined;
      let savedStamp = previousStamp;
      let refreshOrder = 0;
      const unchecked = new Set<string>(), uncheckedReasons: Record<string, string> = {};
      let good = false, reason: string | undefined, open = true;
      const remaining = () => [...known.values()].filter(e => !observations.has(e.regId));
      const deadlineError = () => Object.assign(new Error("deadline"), { code: "timeout" });
      const checkBudget = () => { if (!open || controller.signal.aborted || monotonic() >= probeDeadline) throw deadlineError(); };
      const probe = async (input: Parameters<HostApi["snapshot"]>[1], stamp = false) => {
        checkBudget();
        const t0 = deps.now();
        const snap = await within(signal => deps.host.snapshot(hostId, input, signal), Math.min(PROBE_DEADLINE_MS, probeDeadline - monotonic()), controller.signal);
        checkBudget();
        const t1 = deps.now();
        const order = stamp ? nextSample(hostId) : 0;
        const clock = { skewMs: Math.round(snap.at - (t0 + t1) / 2), worstMs: Math.max(Math.abs(snap.at - t0), Math.abs(snap.at - t1)), trusted: false };
        clock.trusted = clock.worstMs <= CLOCK_BOUND_MS;
        if (!snap.complete) throw new Error("incomplete-snapshot");
        if (!Array.isArray(snap.proofStates)) throw new Error("old-host");
        if (!clock.trusted) throw new Error("clock-uncertain");
        return { snap, clock, t1, order, probeMs: t1 - t0 };
      };
      const work = async () => {
        try {
          const stamp = await probe({ regIds: [], peerRegIds: [], pgids: [], launcherPids: [] }, true);
          checkBudget();
          const goodStamp = { at: stamp.t1, probeMs: stamp.probeMs, clock: stamp.clock };
          savedStamp = goodStamp;
          refreshOrder = stamp.order;
          good = true;
        } catch (error) {
          const code = (error as { code?: string }).code;
          reason = code === "unknown_method" ? "old-host" : code === "timeout" ? "probe-timeout" : error instanceof Error ? error.message : "probe-failed";
          return;
        }
        if (monotonic() >= probeDeadline) return;
        const attempted = new Set<string>();
        const fail = (regId: string, error: unknown) => {
          if (!open) return;
          unchecked.add(regId); uncheckedReasons[regId] = (error as { code?: string }).code === "timeout" ? "probe-timeout" : error instanceof Error ? error.message : "probe-failed";
        };
        /** One row against the snapshot its request returned; `peers` are the live registrations as they were when it was sent. */
        const judge = async (entry: RunEntry, snap: ProcSnapshot, peers: RunEntry[]) => {
          try {
            const proofState = snap.proofStates?.find(p => p.regId === entry.regId)?.state;
            if (!proofState) throw new Error("proof-state-missing");
            const current = proofState === "ok" ? snap.proofs.find(p => p.regId === entry.regId) : undefined;
            let evaluation = current ? evaluate({ ...entry, proof: current }, snap, peers).evaluation : undefined;
            const currentInvalid = evaluation?.kind === "unknown" && ["proof-mismatch", "leader-outside-window"].includes(evaluation.reason);
            const proofRejected = currentInvalid && evaluation?.kind === "unknown" ? evaluation.reason : undefined;
            const useCached = (!current || currentInvalid) && !!entry.proof;
            if (!evaluation || currentInvalid) evaluation = evaluate(entry, { ...snap, proofs: snap.proofs.filter(proof => proof.regId !== entry.regId) }, peers).evaluation;
            const cachedProofUsed = useCached && evaluation.kind !== "unknown";
            const evidenceReason = cachedProofUsed ? "cached-proof" : undefined;
            let confirmedGroupsOnly: number | undefined, unconfirmedGroupsOnly: number | undefined;
            if (entry.groups.length && evaluation.kind === "unknown" && (!entry.proof || ["proof-mismatch", "leader-outside-window"].includes(evaluation.reason))) {
              confirmedGroupsOnly = 0; unconfirmedGroupsOnly = 0;
              const groups = entry.groups.flatMap(g => {
                const members = snap.rows.filter(r => r.pgid === g.pgid);
                const confirmed = members.filter(r => (r.pid === g.pgid && g.leaderStart === r.start) || g.members.some(m => m.pid === r.pid && m.start === r.start));
                const unconfirmed = members.filter(r => !confirmed.includes(r));
                confirmedGroupsOnly! += confirmed.length;
                unconfirmedGroupsOnly! += unconfirmed.length;
                return members.length ? [{ pgid: g.pgid, origin: g.origin, members, ...(unconfirmed.length ? { conflict: "unconfirmed-member" } : {}) }] : [];
              });
              evaluation = groups.length ? { kind: "present", groups, launcherGone: true } : { kind: "gone" };
            }
            const active = useActive(entry, deps.state());
            let status: ThreadStatus = "unknown";
            if (evaluation.kind === "present" && !active) { checkBudget(); const thread = await within(() => deps.lookup(entry.threadId), Math.min(10_000, probeDeadline - monotonic()), controller.signal); checkBudget(); status = !thread ? "unknown" : thread.deletedAt ? "deleted" : thread.archivedAt ? "archived" : "live"; }
            checkBudget();
            const plan = decide(entry, evaluation, { threadStatus: status, useActive: active, now: deps.now() });
            checkBudget();
            observations.set(entry.regId, { regId: entry.regId, proofState, ...(proofRejected ? { proofRejected } : {}), threadId: entry.threadId, useId: entry.useId, leaseId: entry.leaseId, entry, at: deps.now(), state: evaluation.kind, ...(evaluation.kind === "unknown" ? { reason: evaluation.reason } : evidenceReason ? { reason: evidenceReason, evidence: "cached-proof" as const } : {}), groups: evaluation.kind === "present" ? evaluation.groups.filter(g => !g.conflict).length : 0, members: evaluation.kind === "present" ? confirmedGroupsOnly ?? evaluation.groups.filter(g => !g.conflict).reduce((n, g) => n + g.members.length, 0) : 0, groupViews: evaluation.kind === "present" ? evaluation.groups : [], unconfirmed: evaluation.kind === "present" ? unconfirmedGroupsOnly ?? evaluation.groups.filter(g => g.conflict === "unconfirmed-member").reduce((n, g) => n + g.members.length, 0) : 0, verdict: plan.verdict, verdictReason: plan.reason, launcherGone: evaluation.kind === "present" && evaluation.launcherGone });
          } catch (error) { fail(entry.regId, error); }
        };
        /** One host request for up to eight registrations: one process table and one read of the proofs for all of them. */
        const checkRows = async (rows: RunEntry[]): Promise<void> => {
          const entries: RunEntry[] = [];
          for (const original of rows) {
            const current = registry.entries.find(e => e.regId === original.regId);
            attempted.add(original.regId);
            if (!current || !relevant(current, hostId)) { unchecked.add(original.regId); uncheckedReasons[original.regId] = "registration-changed"; continue; }
            entries.push(structuredClone(current));
          }
          if (!entries.length) return;
          let peers: RunEntry[], snap: ProcSnapshot;
          try {
            // Only live peers can contest a group, so finished runs are never copied here.
            peers = structuredClone(registry.entries.filter(e => e.hostId === hostId && (e.phase === "issued" || e.phase === "bound")));
            const regIds = entries.map(e => e.regId), pgids = [...new Set(entries.flatMap(askedPgids))];
            if (pgids.length > ASK_PGIDS) throw new Error("too-many-groups");
            ({ snap } = await probe({ regIds, peerRegIds: peers.filter(e => !e.proof && !regIds.includes(e.regId)).slice(0, ASK_PEERS).map(e => e.regId), pgids, launcherPids: entries.flatMap(e => e.proof ? [e.proof.launcherPid] : []) }));
          } catch (error) {
            // A shared request that the host cannot answer whole (too many rows or groups) is asked again one run at a time.
            if (entries.length > 1 && (error as { code?: string }).code !== "timeout") {
              for (const group of chunks(entries, CONCURRENCY)) await Promise.all(group.map(entry => checkRows([entry])));
            } else for (const entry of entries) fail(entry.regId, error);
            return;
          }
          for (const group of chunks(entries, CONCURRENCY)) await Promise.all(group.map(entry => judge(entry, entries.length > 1 ? ownCwds(snap, entry) : snap, peers)));
        };
        for (let pass = 0; pass < 3 && open && !controller.signal.aborted && monotonic() < probeDeadline; pass++) {
          collect();
          const list = remaining().filter(e => !attempted.has(e.regId)).sort((a, b) => b.issuedAt - a.issuedAt);
          if (!list.length) break;
          const requests = chunks(list, ASK_REG_IDS);
          for (let i = 0; i < requests.length && open && !controller.signal.aborted && monotonic() < probeDeadline; i += CONCURRENCY) {
            await Promise.all(requests.slice(i, i + CONCURRENCY).map(checkRows));
          }
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const aborted = new Promise<void>(resolve => { if (controller.signal.aborted) resolve(); else controller.signal.addEventListener("abort", () => resolve(), { once: true }); });
      const makeStatus = (failure?: string): LastRefresh => {
        collect();
        const covered = new Set(unchecked);
        if (good) for (const entry of remaining()) covered.add(entry.regId);
        const status: LastRefresh = { at: deps.now(), status: failure || !good ? "failed" : covered.size ? "partial" : "complete", unchecked: [...covered], uncheckedRows: [...covered].flatMap(id => { const entry = known.get(id); return entry ? [{ regId: id, useId: entry.useId, leaseId: entry.leaseId, thread: entry.threadId, reason: uncheckedReasons[id] ?? "deadline-or-new-registration" }] : []; }), ...((failure || !good) ? { reason: failure ?? reason ?? "probe-timeout" } : {}) };
        Object.freeze(status.unchecked);
        if (status.uncheckedRows) Object.freeze(status.uncheckedRows);
        return Object.freeze(status);
      };
      const buildResult = (status: LastRefresh, entries: RunEntry[], stamp: typeof savedStamp, success: boolean, failure?: string, accounting?: RefreshResult["accounting"]): RefreshResult => {
        const snapshotStatus = structuredClone(status);
        const result: RefreshResult = { entries, at: stamp?.at ?? 0, good: success && good, ...(accounting ? { accounting: freezeValues(structuredClone(accounting)) } : {}), ...(failure ? { reason: failure } : reason ? { reason } : {}), unchecked: snapshotStatus.unchecked, uncheckedReasons: Object.fromEntries(status.unchecked.map(id => [id, uncheckedReasons[id] ?? "deadline-or-new-registration"])), observations: readOnlyObservations(observations), ...(stamp ? { stamp: structuredClone(stamp) } : {}), lastRefresh: snapshotStatus };
        result.preparedReport = report([hostId], result.observations, new Map([[hostId, result]])).hosts[hostId];
        freezeValues(result.entries); freezeValues(result.uncheckedReasons); freezeValues(result.lastRefresh); freezeValues(result.preparedReport); if (result.stamp) freezeValues(result.stamp);
        return Object.freeze(result);
      };
      const reconcile = () => {
        const currentIds = new Set(registry.entries.filter(entry => relevant(entry, hostId)).map(entry => entry.regId));
        for (const [id] of known) {
          const live = find(id), old = observations.get(id)?.entry ?? known.get(id);
          if (!currentIds.has(id) || (live && old && ((!old.proof && live.proof && observations.get(id)?.proofState !== "ok") || old.proofNote !== live.proofNote))) {
            observations.delete(id); unchecked.add(id); uncheckedReasons[id] = "registration-changed";
          }
        }
      };
      const prepareTimeout = () => { reconcile(); return buildResult(makeStatus("publish-timeout"), structuredClone(registry.entries.filter(e => e.hostId === hostId)), meta.get(hostId), false, "publish-timeout"); };
      let timeoutResult = prepareTimeout();
      let outcome: "pending" | "published" | "timed-out" = "pending";
      let publishedResult: RefreshResult | undefined;
      let timerPublish: ReturnType<typeof setTimeout> | undefined;
      // Keep the prepared answer current as serial writers change the registry before the probe cutoff.
      const updateFallback = () => { if (outcome === "pending" && !controller.signal.aborted && monotonic() < probeDeadline) timeoutResult = prepareTimeout(); };
      refreshFallbacks.set(hostId, updateFallback);
      await Promise.race([work(), aborted, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, probeDeadline - monotonic())); })]);
      clearTimeout(timer); open = false;
      // Preparing the answer copies the whole history, so no check does it: it takes their results here, once, when they are done or cut off.
      // A cutoff delivered past the publish deadline prepares nothing more.
      if (!controller.signal.aborted && monotonic() < publishDeadline) timeoutResult = prepareTimeout();
      const publication = controller.signal.aborted ? Promise.resolve(false) : publish(() => {
        if (outcome !== "pending" || controller.signal.aborted || monotonic() >= publishDeadline || generations.get(hostId) !== generation) return;
        reconcile();
        const eligible = good && !!savedStamp;
        const superseded = eligible && (committedOrders.get(hostId) ?? 0) > refreshOrder;
        const stamp = eligible ? savedStamp : meta.get(hostId);
        const nextRevision = (stampRevisions.get(hostId) ?? 0) + (eligible && !superseded ? 1 : 0);
        const status = Object.freeze({ ...makeStatus(), stampAt: stamp?.at ?? 0, ...(!superseded ? { stampRev: nextRevision } : {}), current: !superseded });
        const facts = deps.accounting?.(hostId);
        const accounting = facts && revStart !== undefined ? { revEntry, revStart, revFinal: facts.rev, leases: facts.leases } : undefined;
        const result = buildResult(status, structuredClone(registry.entries.filter(e => e.hostId === hostId)), stamp, true, undefined, accounting);
        if (outcome !== "pending" || controller.signal.aborted || monotonic() >= publishDeadline || generations.get(hostId) !== generation) return;
        if (eligible && !superseded && savedStamp) commitStamp(hostId, savedStamp, refreshOrder);
        lastRefresh.set(hostId, freezeValues(status));
        publishedResult = result; outcome = "published";
      }).then(() => outcome === "published");
      try {
        const published = await Promise.race([publication, aborted.then(() => false), new Promise<boolean>(resolve => { timerPublish = setTimeout(() => resolve(false), Math.max(0, publishDeadline - monotonic())); })]);
        if (!published && outcome === "pending") outcome = "timed-out";
        if (published) return publishedResult!;
        const at = deps.now();
        const status = Object.freeze({ ...timeoutResult.lastRefresh, at });
        const preparedReport = timeoutResult.preparedReport ? Object.freeze({ ...timeoutResult.preparedReport,
          ageMs: timeoutResult.stamp?.at ? Math.max(0, at - timeoutResult.stamp.at) : null,
          lastRefresh: status }) : undefined;
        return Object.freeze({ ...timeoutResult, lastRefresh: status, ...(preparedReport ? { preparedReport } : {}) });
      } finally {
        if (outcome === "pending") outcome = "timed-out";
        clearTimeout(timerPublish);
        if (refreshFallbacks.get(hostId) === updateFallback) refreshFallbacks.delete(hostId);
      }
      } finally { release(); }
    })().finally(() => { if (refreshes.get(hostId)?.controller === controller) refreshes.delete(hostId); if (refreshEntries.get(hostId) === known) refreshEntries.delete(hostId); });
    const shared = { promise: run, controller, callers: 0 };
    refreshes.set(hostId, shared); return join(shared);
  }

  const SHOWN: Verdict[] = ["live-thread", "status-unknown", "wait-launcher", "would-stop", "unknown"];
  function report(hosts: string[], overlay = new Map<string, FreshObservation>(), consumed = new Map<string, RefreshResult>()): OrphanReport {
    const out: Record<string, HostReport> = {};
    for (const hostId of new Set(consumed.size ? hosts : [...hosts, ...registry.entries.map(e => e.hostId)])) {
      const result = consumed.get(hostId);
      const entries = result?.entries ?? registry.entries.filter(e => e.hostId === hostId);
      const entryIds = new Set(entries.map(e => e.regId));
      const reportEntries = [...entries, ...[...overlay.values()].filter(o => o.entry.hostId === hostId && !entryIds.has(o.regId)).map(o => o.entry)];
      const issuedAt = new Map(reportEntries.map(e => [e.regId, e.issuedAt]));
      const m = result ? result.stamp : meta.get(hostId), refreshStatus = result ? result.lastRefresh : lastRefresh.get(hostId);
      const rows: ReportRow[] = reportEntries.filter(e => overlay.has(e.regId) || e.phase === "expired" || (e.phase !== "clean" && ((e.phase === "issued" || e.phase === "bound") && (!e.lastVerdict || e.lastVerdict === "active") || !!e.lastVerdict && (SHOWN as string[]).includes(e.lastVerdict))))
        .map(e => ({ regId: e.regId, threadId: e.threadId, useId: e.useId, leaseId: e.leaseId, issuedAt: e.issuedAt, phase: e.phase, ...(e.proofNote ? { proofNote: e.proofNote } : {}), verdict: e.phase === "expired" ? "expired-evidence" : !e.lastVerdict || e.lastVerdict === "active" ? "pending" : e.lastVerdict, reason: e.reason, groups: e.groupsLeft ?? 0, members: e.membersLeft ?? 0,
          confidence: e.cwdClass === "thread-storage" ? "confirmed" as const : "candidate" as const, ...(e.confirmedSince !== undefined ? { since: e.confirmedSince } : {}), nextCheckAt: e.nextCheckAt, ...(e.lastAt !== undefined ? { lastAt: e.lastAt } : {}), source: "stored" as const }))
        .map(row => { const fresh = overlay.get(row.regId); return fresh ? { ...row, source: "fresh" as const, state: fresh.state, verdict: fresh.verdict, verdictReason: fresh.verdictReason, groups: fresh.groups, members: fresh.members, unconfirmed: fresh.unconfirmed, groupViews: fresh.groupViews, launcherGone: fresh.launcherGone, storedReason: row.reason, ...(fresh.evidence ? { evidence: fresh.evidence } : {}), reason: fresh.state === "present" && row.verdict === "pending" ? "observed-now" : fresh.reason ?? fresh.verdictReason, lastAt: fresh.at } : row; })
        .sort((a, b) => { const rank = (r: ReportRow) => ({ "live-thread": 0, "would-stop": 1, "wait-launcher": 2, "status-unknown": 3, pending: 4, active: 4 } as Record<string, number>)[r.verdict] ?? (r.state === "present" && (r.members > 0 || (r.unconfirmed ?? 0) > 0) ? 5 : 6); return rank(a) - rank(b) || (b.lastAt ?? issuedAt.get(b.regId) ?? 0) - (a.lastAt ?? issuedAt.get(a.regId) ?? 0); });
      const kind = (e: RunEntry) => e.phase === "expired" ? "expired" : e.phase === "clean" ? "clean" : ({ unknown: "unknown", "status-unknown": "unknown", "live-thread": "live", "wait-launcher": "waitLauncher", "would-stop": "wouldStop" } as Record<string, string>)[e.lastVerdict ?? ""] ?? "pending";
      const count = (k: string) => entries.filter(e => kind(e) === k).length;
      out[hostId] = { at: m?.at ?? 0, ageMs: m?.at ? Math.max(0, deps.now() - m.at) : null, probeMs: m?.probeMs ?? 0, ...(m?.clock ? { clock: m.clock } : {}), ...(refreshStatus ? { lastRefresh: { ...refreshStatus, ...(refreshStatus.stampRev !== undefined ? { current: result ? refreshStatus.current : refreshStatus.stampRev === (stampRevisions.get(hostId) ?? 0) } : {}) } } : {}), registered: entries.length, overflow: registry.overflow[hostId] ?? 0,
        counters: { checked: entries.filter(e => e.checks > 0).length, clean: count("clean"), unknown: count("unknown"), live: count("live"), waitLauncher: count("waitLauncher"), wouldStop: count("wouldStop"), expired: count("expired"), pending: count("pending") },
        pending: entries.filter(e => (e.phase === "issued" || e.phase === "bound") && (!e.lastVerdict || e.lastVerdict === "active")).map(e => ({ regId: e.regId, useId: e.useId, leaseId: e.leaseId, thread: e.threadId, phase: e.phase, issuedAt: e.issuedAt, reason: e.reason, ...(e.proofNote ? { proofNote: e.proofNote } : {}) })),
        candidates: rows.slice(0, REPORT_ROWS), skipped: Math.max(0, rows.length - REPORT_ROWS) };
    }
    return { mode: deps.mode(), hosts: out };
  }
  return { load, register, bind, sync, threadEnded, runDue, report, refresh, relevant, check, find, get entries() { return registry.entries; }, GRACE_MS };
}
export type OrphanManager = ReturnType<typeof createOrphanManager>;
