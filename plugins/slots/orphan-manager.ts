// Orphan sweep, server side (report only): the registry of slots-run launches, per-registration check timers and the report.
// It reads a host's process table through `host`; it never signals a process and never deletes a file.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomInt } from "node:crypto";
import type { AuditEvent, State } from "./contract.js";
import {
  CLOCK_BOUND_MS, GRACE_MS, PROOF_MISSING_MAX, REPORT_ROWS, RUN_MAX, RUN_TTL_MS, decide, emptyRegistry, evaluate, nextDelay, prune, useActive, useLive,
  type FreshObservation, type LastRefresh, type GroupView, type HostReport, type OrphanMode, type OrphanReport, type ProcSnapshot, type Registry, type ReportRow, type RunEntry, type ThreadStatus, type Verdict,
} from "./orphans.js";

export interface HostApi {
  snapshot(hostId: string, input: { regIds: string[]; peerRegIds: string[]; pgids: number[]; launcherPids: number[] }, signal: AbortSignal): Promise<ProcSnapshot>;
}
export interface ManagerDeps {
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
const inside = (path: string | undefined, root: string | undefined) => !!path && !!root && (path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`));

export function createOrphanManager(deps: ManagerDeps) {
  let registry: Registry = emptyRegistry();
  let saved = "";
  let writing: Promise<unknown> = Promise.resolve();
  const meta = new Map<string, { at: number; probeMs: number; clock?: { skewMs: number; worstMs: number; trusted: boolean } }>();
  const running = new Set<string>();
  /** One round of checks per host at a time: a host that does not answer holds back only its own runs. */
  const rounds = new Map<string, Promise<void>>();
  const refreshes = new Map<string, { promise: Promise<RefreshResult>; controller: AbortController; callers: number }>();
  const refreshEntries = new Map<string, Map<string, RunEntry>>();
  const lastRefresh = new Map<string, LastRefresh>();
  const generations = new Map<string, number>();
  type RefreshResult = { entries: RunEntry[]; at: number; good: boolean; reason?: string; unchecked: string[]; uncheckedReasons: Record<string, string>; observations: Map<string, FreshObservation>; stamp?: { at: number; probeMs: number; clock?: { skewMs: number; worstMs: number; trusted: boolean } }; lastRefresh: LastRefresh };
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
      orphan: { regId: entry.regId, stage, result, ...extra } }).catch(error => deps.warn(`Slots orphan audit failed: ${String(error)}`));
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
    const { expired } = prune(registry, deps.now());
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
    await save();
    return { regId: entry.regId, hostId: entry.hostId };
  }

  /** Moves one registration along the accounting: an ended use starts its first check one minute later; an ETA reached while it runs is a probe-only signal. */
  function advance(e: RunEntry, now: number, state: State) {
    if (e.phase !== "issued" && e.phase !== "bound") return;
    if (e.endedAt !== undefined) {
      // The use ended while its lease was still held: the lease's own end is the later one, and the minute counts from it.
      if (e.leaseHeld && !useActive(e, state)) {
        e.leaseHeld = false; e.quietUntil = now + 60_000; e.nextCheckAt = Math.max(e.nextCheckAt ?? 0, e.quietUntil); e.reason = "lease-ended";
      }
      return;
    }
    if (useLive(e, state)) {
      const use = state.leases.flatMap(l => l.uses ?? []).find(u => u.id === e.useId);
      if (use) e.useExpiresAt = use.expiresAt;
      if (!e.etaChecked && e.etaAt !== undefined && now >= e.etaAt) { e.etaChecked = true; e.nextCheckAt = e.etaAt + 60_000; e.reason = "eta"; }
    } else {
      e.endedAt = now; e.endReason = e.useExpiresAt !== undefined && now >= e.useExpiresAt ? "expiry" : "release";
      e.leaseHeld = useActive(e, state);
      e.nextCheckAt = now + 60_000; e.quietUntil = now + 60_000; e.reason = "ended";
    }
  }
  async function sync() {
    if (!enabled()) return;
    const now = deps.now(), state = deps.state();
    for (const e of registry.entries) advance(e, now, state);
    await save();
  }
  const quiet = (e: RunEntry) => e.quietUntil ?? (e.endedAt ?? 0) + 60_000;
  /** An archived or deleted thread brings its next check forward, never before one minute after the use or its lease ended. */
  async function threadEnded(threadId: string) {
    const now = deps.now();
    endedEvents.set(threadId, (endedEvents.get(threadId) ?? 0) + 1);
    for (const e of registry.entries) if (e.threadId === threadId && e.endedAt !== undefined && e.nextCheckAt !== null && (e.phase === "issued" || e.phase === "bound")) e.nextCheckAt = Math.min(e.nextCheckAt, Math.max(quiet(e), now));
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
    const t1 = deps.now(), probeMs = t1 - t0;
    // The host stamped its snapshot somewhere between t0 and t1 on its own clock: the worst case it is off by is the farther end.
    const clock = snap ? { skewMs: Math.round(snap.at - (t0 + t1) / 2), worstMs: Math.max(Math.abs(snap.at - t0), Math.abs(snap.at - t1)), trusted: false } : undefined;
    if (clock) clock.trusted = clock.worstMs <= CLOCK_BOUND_MS;
    if (snap?.complete && snap.proofStates?.some(p => p.regId === entry.regId) && clock?.trusted) meta.set(entry.hostId, { at: t1, probeMs, clock });
    if (clock && !clock.trusted) { snap = undefined; probeReason = "clock-uncertain"; }
    const now = deps.now(), state = deps.state();
    advance(entry, now, state);
    // The use or its lease ended while the probe ran, or this check came before its minute: the snapshot may predate the end, so the check waits.
    if ((!wasEnded && entry.endedAt !== undefined) || (entry.endedAt !== undefined && t0 < quiet(entry))) {
      if (entry.endedAt !== undefined) entry.nextCheckAt = Math.max(entry.nextCheckAt ?? 0, quiet(entry));
      await save(); return probeReason;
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
    if (unbound) { entry.phase = "unbound"; entry.nextCheckAt = null; }
    await audit(entry, "check", plan.verdict === "unknown" || plan.verdict === "active" ? `${plan.verdict}:${plan.reason}` : plan.verdict, { members: entry.membersLeft });
    if (plan.verdict === "live-thread" && !entry.notifiedAt) {
      entry.notifiedAt = now;
      await deps.notify(entry.threadId, `Processes of a finished slots-run use remain on \`${entry.hostId}\` (${entry.membersLeft} in ${entry.groupsLeft} group${entry.groupsLeft === 1 ? "" : "s"}). Slots only reports this; stop them yourself if they are yours.`);
    }
    if (plan.verdict === "clean") entry.phase = "clean";
    await save();
    return probeReason;
  }

  /** Runs what is due, a few at a time per host; hosts do not wait for each other. Entries past their evidence only get a report. */
  async function runDue() {
    if (!enabled()) return;
    const now = deps.now();
    const { expired } = prune(registry, now);
    for (const e of expired) await audit(e, "expired", "evidence-expired");
    if (expired.length) await save();
    const due = registry.entries.filter(e => (e.phase === "issued" || e.phase === "bound") && e.nextCheckAt !== null && e.nextCheckAt <= now && !running.has(e.regId));
    const byHost = new Map<string, RunEntry[]>();
    for (const e of due) byHost.set(e.hostId, [...(byHost.get(e.hostId) ?? []), e]);
    const started: Promise<void>[] = [];
    for (const [hostId, list] of byHost) {
      if (rounds.has(hostId)) continue; // that host's earlier round is still waiting on it
      const round = runHost(list).finally(() => rounds.delete(hostId));
      rounds.set(hostId, round); started.push(round);
    }
    await Promise.all(started);
  }
  async function runHost(list: RunEntry[]) {
    for (let i = 0; i < list.length; i += CONCURRENCY) {
      let down = false;
      await Promise.all(list.slice(i, i + CONCURRENCY).map(async e => {
        running.add(e.regId);
        try { const reason = await check(e); if (reason === "probe-timeout" || reason === "probe-failed") down = true; }
        catch (error) { deps.warn(`Slots orphan check failed: ${String(error)}`); e.nextCheckAt = deps.now() + nextDelay(e.checks); await save(); }
        finally { running.delete(e.regId); }
      }));
      // A host that did not answer would not answer the rest of this round either: they wait a minute, without a check counted.
      if (down) { for (const e of list.slice(i + CONCURRENCY)) e.nextCheckAt = deps.now() + 60_000; await save(); return; }
    }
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
    const controller = new AbortController();
    const monotonic = deps.monotonic ?? (() => performance.now());
    const probeDeadline = entered + 25_000, publishDeadline = entered + 30_000;
    const generation = (generations.get(hostId) ?? 0) + 1; generations.set(hostId, generation);
    const known = new Map<string, RunEntry>();
    const collect = () => { for (const entry of registry.entries) if (relevant(entry, hostId)) known.set(entry.regId, structuredClone(entry)); };
    collect(); refreshEntries.set(hostId, known);
    const run = (async (): Promise<RefreshResult> => {
      const observations = new Map<string, FreshObservation>();
      const previousStamp = meta.get(hostId) ? structuredClone(meta.get(hostId)!) : undefined;
      let savedStamp = previousStamp;
      const unchecked = new Set<string>(), uncheckedReasons: Record<string, string> = {};
      let good = false, probeCutoff = false, reason: string | undefined, open = true;
      const remaining = () => [...known.values()].filter(e => !observations.has(e.regId));
      const deadlineError = () => Object.assign(new Error("deadline"), { code: "timeout" });
      const checkBudget = () => { if (!open || controller.signal.aborted || monotonic() >= probeDeadline) throw deadlineError(); };
      const probe = async (input: Parameters<HostApi["snapshot"]>[1], stamp = false) => {
        checkBudget();
        const t0 = deps.now();
        const snap = await within(signal => deps.host.snapshot(hostId, input, signal), Math.min(PROBE_DEADLINE_MS, probeDeadline - monotonic()), controller.signal);
        if (!stamp) checkBudget();
        const t1 = deps.now();
        const clock = { skewMs: Math.round(snap.at - (t0 + t1) / 2), worstMs: Math.max(Math.abs(snap.at - t0), Math.abs(snap.at - t1)), trusted: false };
        clock.trusted = clock.worstMs <= CLOCK_BOUND_MS;
        if (!snap.complete) throw new Error("incomplete-snapshot");
        if (!Array.isArray(snap.proofStates)) throw new Error("old-host");
        if (!clock.trusted) throw new Error("clock-uncertain");
        return { snap, clock, t1, probeMs: t1 - t0 };
      };
      const work = async () => {
        try {
          const stamp = await probe({ regIds: [], peerRegIds: [], pgids: [], launcherPids: [] }, true);
          if (!open || controller.signal.aborted) return;
          good = true;
          if (monotonic() >= probeDeadline) { probeCutoff = true; return; }
          const goodStamp = { at: stamp.t1, probeMs: stamp.probeMs, clock: stamp.clock };
          savedStamp = goodStamp;
        } catch (error) {
          const code = (error as { code?: string }).code;
          reason = code === "unknown_method" ? "old-host" : code === "timeout" ? "probe-timeout" : error instanceof Error ? error.message : "probe-failed";
          return;
        }
        if (monotonic() >= probeDeadline) return;
        const attempted = new Set<string>();
        for (let pass = 0; pass < 3 && open && !controller.signal.aborted && monotonic() < probeDeadline; pass++) {
          collect();
          const list = remaining().filter(e => !attempted.has(e.regId)).sort((a, b) => b.issuedAt - a.issuedAt);
          if (!list.length) break;
          for (let i = 0; i < list.length && open && !controller.signal.aborted && monotonic() < probeDeadline; i += CONCURRENCY) {
            await Promise.all(list.slice(i, i + CONCURRENCY).map(async original => {
              const current = registry.entries.find(e => e.regId === original.regId);
              attempted.add(original.regId);
              if (!current || !relevant(current, hostId)) { unchecked.add(original.regId); uncheckedReasons[original.regId] = "registration-changed"; return; }
              const entry = structuredClone(current);
              try {
                const peers = structuredClone(registry.entries.filter(e => e.hostId === hostId && e.regId !== entry.regId));
                const { snap } = await probe({ regIds: [entry.regId], peerRegIds: peers.filter(e => !e.proof && (e.phase === "issued" || e.phase === "bound")).slice(0, 56).map(e => e.regId), pgids: entry.groups.map(g => g.pgid).slice(0, 64), launcherPids: entry.proof ? [entry.proof.launcherPid] : [] });
                const proofState = snap.proofStates?.find(p => p.regId === entry.regId)?.state;
                if (!proofState) throw new Error("proof-state-missing");
                const current = proofState === "ok" ? snap.proofs.find(p => p.regId === entry.regId) : undefined;
                let evaluation = current ? evaluate({ ...entry, proof: current }, snap, peers).evaluation : undefined;
                const currentInvalid = evaluation?.kind === "unknown" && ["proof-mismatch", "leader-outside-window"].includes(evaluation.reason);
                const useCached = (!current || currentInvalid) && !!entry.proof;
                if (!evaluation || currentInvalid) evaluation = evaluate(entry, { ...snap, proofs: snap.proofs.filter(proof => proof.regId !== entry.regId) }, peers).evaluation;
                let evidenceReason = useCached ? "cached-proof" : undefined;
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
                observations.set(entry.regId, { regId: entry.regId, threadId: entry.threadId, useId: entry.useId, leaseId: entry.leaseId, entry, at: deps.now(), state: evaluation.kind, ...(evaluation.kind === "unknown" ? { reason: evaluation.reason } : evidenceReason ? { reason: evidenceReason } : {}), groups: evaluation.kind === "present" ? evaluation.groups.filter(g => !g.conflict).length : 0, members: evaluation.kind === "present" ? confirmedGroupsOnly ?? evaluation.groups.filter(g => !g.conflict).reduce((n, g) => n + g.members.length, 0) : 0, groupViews: evaluation.kind === "present" ? evaluation.groups : [], unconfirmed: evaluation.kind === "present" ? unconfirmedGroupsOnly ?? evaluation.groups.filter(g => g.conflict === "unconfirmed-member").reduce((n, g) => n + g.members.length, 0) : 0, verdict: plan.verdict, verdictReason: plan.reason, launcherGone: evaluation.kind === "present" && evaluation.launcherGone });
              } catch (error) { if (open) { unchecked.add(entry.regId); uncheckedReasons[entry.regId] = (error as { code?: string }).code === "timeout" ? "probe-timeout" : error instanceof Error ? error.message : "probe-failed"; } }
            }));
          }
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const aborted = new Promise<void>(resolve => { if (controller.signal.aborted) resolve(); else controller.signal.addEventListener("abort", () => resolve(), { once: true }); });
      await Promise.race([work(), aborted, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, probeDeadline - monotonic())); })]);
      clearTimeout(timer); open = false;
      const makeStatus = (failure?: string): LastRefresh => {
        collect();
        if (good) for (const entry of remaining()) { unchecked.add(entry.regId); uncheckedReasons[entry.regId] ??= "deadline-or-new-registration"; }
        const status: LastRefresh = { at: deps.now(), status: failure || !good ? "failed" : unchecked.size || probeCutoff ? "partial" : "complete", unchecked: [...unchecked], uncheckedRows: [...unchecked].flatMap(id => { const entry = known.get(id); return entry ? [{ regId: id, useId: entry.useId, leaseId: entry.leaseId, thread: entry.threadId, reason: uncheckedReasons[id] ?? "unchecked" }] : []; }), ...((failure || !good) ? { reason: failure ?? reason ?? "probe-timeout" } : {}) };
        Object.freeze(status.unchecked);
        if (status.uncheckedRows) Object.freeze(status.uncheckedRows);
        return Object.freeze(status);
      };
      let cancelled = false;
      let publishedStatus: LastRefresh | undefined;
      let publishedStamp: typeof savedStamp;
      let publishedEntries: RunEntry[] | undefined;
      let timerPublish: ReturnType<typeof setTimeout> | undefined;
      const publication = controller.signal.aborted ? Promise.resolve(false) : publish(() => {
        if (cancelled || controller.signal.aborted || monotonic() >= publishDeadline || generations.get(hostId) !== generation) { cancelled = true; return; }
        publishedStatus = makeStatus();
        publishedEntries = structuredClone(registry.entries.filter(entry => entry.hostId === hostId));
        if (controller.signal.aborted || monotonic() >= publishDeadline || generations.get(hostId) !== generation) { cancelled = true; return; }
        if (good && savedStamp && (!meta.has(hostId) || meta.get(hostId)!.at <= savedStamp.at)) meta.set(hostId, savedStamp);
        publishedStamp = meta.get(hostId) ? structuredClone(meta.get(hostId)!) : undefined;
        lastRefresh.set(hostId, publishedStatus);
      }).then(() => !cancelled);
      const published = await Promise.race([publication, aborted.then(() => false), new Promise<boolean>(resolve => { timerPublish = setTimeout(() => resolve(false), Math.max(0, publishDeadline - monotonic())); })]);
      clearTimeout(timerPublish); cancelled = true;
      const status = published ? publishedStatus! : makeStatus("publish-timeout");
      const stamp = published ? publishedStamp : previousStamp;
      const entries = published ? publishedEntries! : structuredClone(registry.entries.filter(entry => entry.hostId === hostId));
      return Object.freeze({ entries, at: stamp?.at ?? 0, good: published && good, ...(!published ? { reason: "publish-timeout" } : reason ? { reason } : {}), unchecked: status.unchecked, uncheckedReasons, observations, ...(stamp ? { stamp: structuredClone(stamp) } : {}), lastRefresh: status });
    })().finally(() => { if (refreshes.get(hostId)?.controller === controller) refreshes.delete(hostId); if (refreshEntries.get(hostId) === known) refreshEntries.delete(hostId); });
    const shared = { promise: run, controller, callers: 0 };
    refreshes.set(hostId, shared); return join(shared);
  }

  const SHOWN: Verdict[] = ["live-thread", "status-unknown", "wait-launcher", "would-stop", "unknown"];
  function report(hosts: string[], overlay = new Map<string, FreshObservation>(), consumed = new Map<string, RefreshResult>()): OrphanReport {
    const out: Record<string, HostReport> = {};
    for (const hostId of new Set([...hosts, ...registry.entries.map(e => e.hostId)])) {
      const result = consumed.get(hostId);
      const entries = result?.entries ?? registry.entries.filter(e => e.hostId === hostId);
      const reportEntries = [...entries, ...[...overlay.values()].filter(o => o.entry.hostId === hostId && !entries.some(e => e.regId === o.regId)).map(o => o.entry)];
      const issuedAt = new Map(reportEntries.map(e => [e.regId, e.issuedAt]));
      const m = result ? result.stamp : meta.get(hostId), refreshStatus = result ? result.lastRefresh : lastRefresh.get(hostId);
      const rows: ReportRow[] = reportEntries.filter(e => overlay.has(e.regId) || e.phase === "expired" || (e.phase !== "clean" && ((e.phase === "issued" || e.phase === "bound") && (!e.lastVerdict || e.lastVerdict === "active") || !!e.lastVerdict && (SHOWN as string[]).includes(e.lastVerdict))))
        .map(e => ({ regId: e.regId, threadId: e.threadId, useId: e.useId, leaseId: e.leaseId, issuedAt: e.issuedAt, phase: e.phase, verdict: e.phase === "expired" ? "expired-evidence" : !e.lastVerdict || e.lastVerdict === "active" ? "pending" : e.lastVerdict, reason: e.reason, groups: e.groupsLeft ?? 0, members: e.membersLeft ?? 0,
          confidence: e.cwdClass === "thread-storage" ? "confirmed" as const : "candidate" as const, ...(e.confirmedSince !== undefined ? { since: e.confirmedSince } : {}), nextCheckAt: e.nextCheckAt, ...(e.lastAt !== undefined ? { lastAt: e.lastAt } : {}), source: "stored" as const }))
        .map(row => { const fresh = overlay.get(row.regId); return fresh ? { ...row, source: "fresh" as const, state: fresh.state, verdict: fresh.verdict, verdictReason: fresh.verdictReason, groups: fresh.groups, members: fresh.members, unconfirmed: fresh.unconfirmed, groupViews: fresh.groupViews, launcherGone: fresh.launcherGone, storedReason: row.reason, reason: fresh.state === "present" && row.verdict === "pending" ? "observed-now" : fresh.reason ?? fresh.verdictReason, lastAt: fresh.at } : row; })
        .sort((a, b) => { const rank = (r: ReportRow) => ({ "live-thread": 0, "would-stop": 1, "wait-launcher": 2, "status-unknown": 3, pending: 4, active: 4 } as Record<string, number>)[r.verdict] ?? (r.state === "present" && (r.members > 0 || (r.unconfirmed ?? 0) > 0) ? 5 : 6); return rank(a) - rank(b) || (b.lastAt ?? issuedAt.get(b.regId) ?? 0) - (a.lastAt ?? issuedAt.get(a.regId) ?? 0); });
      const kind = (e: RunEntry) => e.phase === "expired" ? "expired" : e.phase === "clean" ? "clean" : ({ unknown: "unknown", "status-unknown": "unknown", "live-thread": "live", "wait-launcher": "waitLauncher", "would-stop": "wouldStop" } as Record<string, string>)[e.lastVerdict ?? ""] ?? "pending";
      const count = (k: string) => entries.filter(e => kind(e) === k).length;
      out[hostId] = { at: m?.at ?? 0, ageMs: m?.at ? Math.max(0, deps.now() - m.at) : null, probeMs: m?.probeMs ?? 0, ...(m?.clock ? { clock: m.clock } : {}), ...(refreshStatus ? { lastRefresh: refreshStatus } : {}), registered: entries.length, overflow: registry.overflow[hostId] ?? 0,
        counters: { checked: entries.filter(e => e.checks > 0).length, clean: count("clean"), unknown: count("unknown"), live: count("live"), waitLauncher: count("waitLauncher"), wouldStop: count("wouldStop"), expired: count("expired"), pending: count("pending") },
        pending: entries.filter(e => (e.phase === "issued" || e.phase === "bound") && (!e.lastVerdict || e.lastVerdict === "active")).map(e => ({ regId: e.regId, useId: e.useId, leaseId: e.leaseId, thread: e.threadId, phase: e.phase, issuedAt: e.issuedAt, reason: e.reason })),
        candidates: rows.slice(0, REPORT_ROWS), skipped: Math.max(0, rows.length - REPORT_ROWS) };
    }
    return { mode: deps.mode(), hosts: out };
  }
  return { load, register, sync, threadEnded, runDue, report, refresh, relevant, check, find, get entries() { return registry.entries; }, GRACE_MS };
}
export type OrphanManager = ReturnType<typeof createOrphanManager>;
