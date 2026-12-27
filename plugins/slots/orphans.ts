// Orphan sweep, pure part: the registry of slots-run launches, how a registered process group is judged from one host
// snapshot, and what a check decides. No I/O here; orphans-host.ts reads the machine and orphan-manager.ts drives the checks.

export const DAY = 86_400_000;
/** A registration is evidence for seven days; after that only an expired-evidence report remains, never an action. */
export const RUN_TTL_MS = 7 * DAY;
export const RUN_MAX = 10_000;
export const REPORT_ROWS = 100;
/** Without a confirmed end of the launcher, an archived/deleted thread must stay confirmed this long before the report calls the group stoppable. */
export const GRACE_MS = 10 * 60_000;
/** Delay before the first check after an event, then after each check that still finds leftovers or unknowns. */
export const BACKOFF_MS = [60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000];
export const nextDelay = (checks: number) => BACKOFF_MS[Math.min(Math.max(checks, 0), BACKOFF_MS.length - 1)];
export const REG_ID = /^reg-[a-z0-9]{24}$/;
export const MAX_GROUPS = 8;
/** How many processes of one run's groups have their working directory read. */
export const CWD_CAP = 64;
/** Slack allowed between a time on the host and a time of Slots (a `ps` start has one-second resolution); a host clock off by more than CLOCK_BOUND_MS is not trusted. */
export const WINDOW_TOL_MS = 5000;
export const CLOCK_BOUND_MS = 3000;
/** A proof that is still absent (or unusable) this many checks after the use and its lease ended is final: the run stays unbound. */
export const PROOF_MISSING_MAX = 3;

/** This release only reports: there is no mode that signals or removes anything. */
export type OrphanMode = "off" | "report";
export interface ProcRow { pid: number; ppid: number; pgid: number; start: string; startedAt: number; sess?: string; cwd?: string }
/** What the launcher wrote on its own host before the command ran. */
export interface Proof {
  regId: string; uid: number; leaderPid: number; leaderStart: string; pgid: number; launcherPid: number; launcherStart: string; createdAt: number;
  /** Written by the supervisor of a canceled remote run: its processes outside the leader's group, by group, while each parent link still held. */
  survivors?: { pgid: number; members: { pid: number; start: string }[] }[];
}
/** What reading one proof file found: a missing file is a fact about the run, an unreadable one is only a failed read. */
export type ProofState = "ok" | "missing" | "unreadable" | "invalid";
export interface ProcSnapshot {
  at: number; uid: number; complete: boolean;
  /** One entry per proof asked for; absent from an older host entry. */
  proofStates?: { regId: string; state: ProofState }[];
  /** The host process and its ancestors: never touched. */
  selfChain: number[];
  rows: ProcRow[]; proofs: Proof[];
}
export interface RunGroup {
  pgid: number; origin: "launcher" | "observed"; leaderStart: string | null; startedAt: number;
  /** Members seen when an observed group was recorded, while their parent was alive. */
  members: { pid: number; start: string }[];
}
export type RunPhase = "issued" | "bound" | "clean" | "unbound" | "expired";
export interface RunEntry {
  regId: string; hostId: string; threadId: string; useId: string; leaseId: string;
  issuedAt: number; expiresAt: number; phase: RunPhase;
  proof?: Proof; proofNote?: "ps" | "runs-dir" | "write" | "other" | "bind-refused" | "ended-before-bind" | "use-ended"; groups: RunGroup[];
  endedAt?: number; endReason?: "release" | "expiry"; etaAt?: number; etaChecked?: boolean;
  /** The use is gone but its lease was still held when the end was seen: the lease's own end is the later one. */
  leaseHeld?: boolean;
  /** Checks that found the proof missing or invalid after the end. */
  proofMissing?: number;
  /** Earliest time a check may run after the use or its lease ended: one minute after the later of the two. */
  quietUntil?: number;
  nextCheckAt: number | null; reason: string; checks: number;
  notifiedAt?: number; confirmedSince?: number;
  lastVerdict?: string; lastAt?: number; groupsLeft?: number; membersLeft?: number;
  /** The use's last seen expiry while it was active: tells an expiry from a release when it ends. */
  useExpiresAt?: number;
  cwdClass?: "thread-storage" | "thread-env" | "other" | "unknown";
}
export interface Registry { version: 1; entries: RunEntry[]; overflow: Record<string, number> }
export const emptyRegistry = (): Registry => ({ version: 1, entries: [], overflow: {} });

const same = (a: { pid: number; start: string }, b: { pid: number; start: string }) => a.pid === b.pid && a.start === b.start;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** `ps -o lstart=` under TZ=UTC ("Wed Dec  9 12:00:00 2026") as epoch ms; always read as UTC, whatever the reader's own zone. */
export function parseStart(value: string) {
  const m = value.trim().match(/^\w{3}\s+(\w{3})\s+(\d+)\s+(\d\d):(\d\d):(\d\d)\s+(\d{4})$/), month = m ? MONTHS.indexOf(m[1]!) : -1;
  return m && month >= 0 ? Date.UTC(+m[6]!, month, +m[2]!, +m[3]!, +m[4]!, +m[5]!) : NaN;
}

export interface GroupView { pgid: number; origin: RunGroup["origin"]; members: ProcRow[]; conflict?: string }
export type Evaluation =
  | { kind: "unknown"; reason: string }
  | { kind: "gone" }
  | { kind: "present"; groups: GroupView[]; launcherGone: boolean };

/** Judges one registration against one snapshot. `others` are the registry's other entries of the same host. */
export function evaluate(entry: RunEntry, snap: ProcSnapshot, others: RunEntry[]): { evaluation: Evaluation; proof?: Proof; learned: RunGroup[] } {
  const unknown = (reason: string) => ({ evaluation: { kind: "unknown", reason } as Evaluation, learned: [] as RunGroup[] });
  if (!snap.complete) return unknown("incomplete-snapshot");
  const proof = entry.proof ?? snap.proofs.find(p => p.regId === entry.regId);
  if (!proof) {
    const state = snap.proofStates?.find(p => p.regId === entry.regId)?.state;
    return unknown(state === "unreadable" ? "proof-unreadable" : state === "invalid" ? "proof-invalid" : "no-proof");
  }
  const started = parseStart(proof.leaderStart);
  if (proof.regId !== entry.regId || proof.uid !== snap.uid || proof.pgid <= 1 || proof.leaderPid !== proof.pgid || !Number.isFinite(started)
    || proof.createdAt < entry.issuedAt - WINDOW_TOL_MS || (entry.endedAt !== undefined && proof.createdAt > entry.endedAt + WINDOW_TOL_MS)) return unknown("proof-mismatch");
  // The leader as seen on the host, not as the proof claims: it must have started inside the registration window.
  const observed = snap.rows.find(r => r.pid === proof.leaderPid && r.start === proof.leaderStart);
  if (observed && (observed.startedAt < entry.issuedAt - WINDOW_TOL_MS || observed.startedAt > (entry.endedAt ?? snap.at) + WINDOW_TOL_MS)) return unknown("leader-outside-window");
  const rowsByPgid = new Map<number, ProcRow[]>();
  for (const r of snap.rows) rowsByPgid.set(r.pgid, [...(rowsByPgid.get(r.pgid) ?? []), r]);
  const excluded = new Set<number>([...snap.selfChain, ...snap.rows.filter(r => snap.selfChain.includes(r.pid)).map(r => r.pgid)]);
  // Only live peers count, and only while their identity still holds in this snapshot: a stale or clean peer's pgid or pid may have been reused.
  const peers = others.filter(o => o.regId !== entry.regId && (o.phase === "issued" || o.phase === "bound"));
  const peerProofs = [...peers.flatMap(o => o.proof ? [o.proof] : []), ...snap.proofs.filter(p => peers.some(o => o.regId === p.regId))];
  const foreignGroups = [
    ...peerProofs.map(p => ({ pgid: p.pgid, leaderStart: p.leaderStart as string | null, members: [] as { pid: number; start: string }[] })),
    ...peers.flatMap(o => o.groups.map(g => ({ pgid: g.pgid, leaderStart: g.leaderStart, members: g.members }))),
  ];
  const aliveGroup = (g: typeof foreignGroups[number]) => g.leaderStart !== null ? snap.rows.some(r => r.pid === g.pgid && r.start === g.leaderStart) : g.members.some(m => snap.rows.some(r => same(r, m)));
  const foreignPgids = new Set<number>(foreignGroups.filter(aliveGroup).map(g => g.pgid));
  const foreignLeaders = new Map<number, string>(peerProofs.map(p => [p.leaderPid, p.leaderStart]));
  const known: RunGroup[] = [{ pgid: proof.pgid, origin: "launcher", leaderStart: proof.leaderStart, startedAt: started, members: [] }, ...entry.groups.filter(g => g.origin === "observed")];
  // A canceled run's supervisor lists members the snapshot can no longer link to it; the proof on the host is newer than the stored one.
  const survivors = (snap.proofs.find(p => p.regId === entry.regId) ?? proof).survivors ?? [];
  const survived: RunGroup[] = [];
  for (const s of survivors) {
    const live = s.members.filter(m => snap.rows.some(r => same(r, m)));
    if (s.pgid === proof.pgid || !live.length) continue;
    const index = known.findIndex(g => g.pgid === s.pgid), old = known[index];
    const group: RunGroup = { pgid: s.pgid, origin: "observed", leaderStart: old?.leaderStart ?? live.find(m => m.pid === s.pgid)?.start ?? null,
      startedAt: Math.min(...live.map(m => parseStart(m.start)), ...(old ? [old.startedAt] : [])), members: [...(old?.members ?? []), ...live] };
    if (old) known[index] = group; else { known.push(group); survived.push(group); }
  }
  const verified = new Set<number>();
  const views: GroupView[] = [];
  const judge = (g: RunGroup, rows: ProcRow[], recorded: boolean): string | undefined => {
    if (excluded.has(g.pgid) || g.pgid <= 1) return "host-process";
    if (foreignPgids.has(g.pgid)) return "shared-group";
    const leader = snap.rows.find(r => r.pid === g.pgid);
    if (leader && g.leaderStart !== null && leader.start !== g.leaderStart) return "pid-reuse";
    if (rows.some(r => r.pid !== g.pgid && foreignLeaders.get(r.pid) === r.start)) return "shared-group";
    const sessions = new Set(rows.map(r => r.sess).filter(s => s !== undefined));
    if (sessions.size > 1) return "mixed-session";
    const pids = new Set(rows.map(r => r.pid));
    for (const r of [...rows].sort((a, b) => a.startedAt - b.startedAt)) {
      if (r.startedAt < g.startedAt - 2000) return "pid-reuse";
      const parentOk = verified.has(r.ppid) || pids.has(r.ppid);
      if (recorded && !g.members.some(m => same(m, r)) && !(g.leaderStart !== null && r.pid === g.pgid && r.start === g.leaderStart) && !parentOk) return "unconfirmed-member";
      if (entry.endedAt !== undefined && r.startedAt > entry.endedAt + 5000 && !parentOk) return "pid-reuse";
    }
    return undefined;
  };
  for (const g of known) {
    const rows = rowsByPgid.get(g.pgid) ?? [];
    const conflict = judge(g, rows, g.origin === "observed");
    views.push({ pgid: g.pgid, origin: g.origin, members: rows, ...(conflict ? { conflict } : {}) });
    if (!conflict) for (const r of rows) verified.add(r.pid);
  }
  // A group born from a verified member while that parent is alive in this very snapshot is recorded as the run's own.
  const learned: RunGroup[] = [];
  const seen = new Set(known.map(g => g.pgid));
  for (let again = true; again && known.length + learned.length < MAX_GROUPS;) {
    again = false;
    for (const [pgid, rows] of rowsByPgid) {
      if (seen.has(pgid) || !rows.some(r => verified.has(r.ppid))) continue;
      seen.add(pgid);
      const g: RunGroup = { pgid, origin: "observed", leaderStart: snap.rows.find(r => r.pid === pgid)?.start ?? null, startedAt: Math.min(...rows.map(r => r.startedAt)), members: rows.map(r => ({ pid: r.pid, start: r.start })) };
      const descendants = new Set(rows.map(r => r.pid));
      const conflict = rows.some(r => !verified.has(r.ppid) && !descendants.has(r.ppid)) ? "unconfirmed-member" : judge(g, rows, false);
      views.push({ pgid, origin: "observed", members: rows, ...(conflict ? { conflict } : {}) });
      if (!conflict) { learned.push(g); for (const r of rows) verified.add(r.pid); again = true; }
      if (known.length + learned.length >= MAX_GROUPS) break;
    }
  }
  const launcherGone = !snap.rows.some(r => r.pid === proof.launcherPid && r.start === proof.launcherStart);
  const present = views.filter(v => v.members.length);
  learned.push(...survived.filter(g => views.some(v => v.pgid === g.pgid && !v.conflict)));
  return { evaluation: present.length ? { kind: "present", groups: present, launcherGone } : { kind: "gone" }, proof, learned };
}

export type ThreadStatus = "live" | "archived" | "deleted" | "unknown";
export interface CheckInput { threadStatus: ThreadStatus; useActive: boolean; now: number }
export type Verdict = "active" | "unknown" | "clean" | "live-thread" | "status-unknown" | "wait-launcher" | "would-stop";
export interface Plan { verdict: Verdict; reason: string; confirmedSince: number | undefined; nextCheckAt: number | null; stop: GroupView[]; blocked: GroupView[] }

/** What a check concludes. `would-stop` is only the decision a later stage would take; this release sends no signal. */
export function decide(entry: RunEntry, evaluation: Evaluation, input: CheckInput): Plan {
  const { now } = input, checks = entry.checks + 1;
  const retry = nextDelay(checks);
  const base = { stop: [] as GroupView[], blocked: [] as GroupView[] };
  if (input.useActive) return { ...base, verdict: "active", reason: "use-active", confirmedSince: undefined, nextCheckAt: null };
  // An unknown probe breaks the archive confirmation: the grace must be confirmed again from the next good snapshot.
  if (evaluation.kind === "unknown") return { ...base, verdict: "unknown", reason: evaluation.reason, confirmedSince: undefined, nextCheckAt: now + retry };
  if (evaluation.kind === "gone") return { ...base, verdict: "clean", reason: "no-processes", confirmedSince: entry.confirmedSince, nextCheckAt: null };
  if (input.threadStatus === "live") return { ...base, verdict: "live-thread", reason: "thread-live", confirmedSince: undefined, nextCheckAt: now + retry };
  if (input.threadStatus === "unknown") return { ...base, verdict: "status-unknown", reason: "thread-status-unknown", confirmedSince: undefined, nextCheckAt: now + retry };
  const since = entry.confirmedSince ?? now;
  const groups = evaluation.groups;
  const blocked = groups.filter(g => g.conflict), ready = groups.filter(g => !g.conflict);
  if (!ready.length) return { ...base, blocked, verdict: "unknown", reason: blocked[0]!.conflict!, confirmedSince: since, nextCheckAt: now + retry };
  if (!evaluation.launcherGone && now - since < GRACE_MS) return { stop: [], blocked, verdict: "wait-launcher", reason: "launcher-running", confirmedSince: since, nextCheckAt: Math.min(now + retry, since + GRACE_MS) };
  return { stop: ready, blocked, verdict: "would-stop", reason: evaluation.launcherGone ? "launcher-ended" : "grace-elapsed", confirmedSince: since, nextCheckAt: now + retry };
}

/** Whether the registered use itself still exists in the accounting: its end starts the checks. */
export function useLive(entry: Pick<RunEntry, "useId">, state: { leases: { uses?: { id: string }[] }[]; requests: { uses?: { id: string }[] }[] }) {
  return state.leases.some(l => l.uses?.some(u => u.id === entry.useId)) || state.requests.some(r => r.uses?.some(u => u.id === entry.useId));
}
/** Whether the registered use or its lease still exists in the accounting: either one keeps the run active. */
export function useActive(entry: Pick<RunEntry, "useId" | "leaseId">, state: { leases: { id: string; uses?: { id: string }[] }[]; requests: { uses?: { id: string }[] }[] }) {
  return state.leases.some(l => l.id === entry.leaseId || l.uses?.some(u => u.id === entry.useId)) || state.requests.some(r => r.uses?.some(u => u.id === entry.useId));
}

export interface ReportRow {
  regId: string; threadId: string; useId: string; leaseId?: string; phase: RunPhase; verdict: string; reason: string; proofNote?: RunEntry["proofNote"];
  issuedAt?: number; groups: number; members: number; unconfirmed?: number; groupViews?: GroupView[]; confidence: "confirmed" | "candidate"; since?: number; nextCheckAt: number | null; lastAt?: number;
  source?: "fresh" | "stored"; evidence?: "cached-proof"; storedReason?: string; state?: "present" | "gone" | "unknown"; verdictReason?: string; launcherGone?: boolean;
}
export interface FreshObservation { evidence?: "cached-proof"; proofState?: "ok" | "missing" | "unreadable" | "invalid"; proofRejected?: string; regId: string; threadId: string; useId: string; leaseId: string; entry: RunEntry; at: number; state: "present" | "gone" | "unknown"; reason?: string; groups: number; members: number; unconfirmed?: number; groupViews?: GroupView[]; verdict: Verdict; verdictReason: string; launcherGone: boolean }
export interface LastRefresh { stampAt?: number; stampRev?: number; current?: boolean; at: number; status: "complete" | "partial" | "failed"; unchecked: string[]; uncheckedRows?: Array<{ regId: string; useId: string; leaseId: string; thread: string; reason: string }>; reason?: string }
export interface HostReport {
  at: number; ageMs?: number | null; probeMs: number; registered: number; overflow: number;
  /** Exclusive: clean, unknown, live, waitLauncher, wouldStop, expired and pending add up to `registered`; `checked` counts runs checked at least once. */
  counters: { checked: number; clean: number; unknown: number; live: number; waitLauncher: number; wouldStop: number; expired: number; pending: number };
  /** The host clock against this one at the last probe: the estimate, the worst case it could be, and whether checks are trusted (beyond CLOCK_BOUND_MS they fail closed). */
  clock?: { skewMs: number; worstMs: number; trusted: boolean };
  lastRefresh?: LastRefresh;
  pending?: Array<{ regId: string; useId: string; leaseId: string; thread: string; phase: RunPhase; issuedAt: number; reason: string; proofNote?: RunEntry["proofNote"] }>;
  candidates: ReportRow[]; skipped: number;
}
export interface OrphanReport { mode: OrphanMode; hosts: Record<string, HostReport> }

/** Reclaim space for a registration without changing the phase of any retained row. */
export function reclaim(registry: Registry, hostId: string, now: number): { expired: RunEntry[] } {
  const expired: RunEntry[] = [];
  registry.entries = registry.entries.filter(e => {
    if (e.hostId !== hostId) return true;
    const oldClean = e.phase === "clean" && now - (e.lastAt ?? e.issuedAt) > DAY;
    if (!oldClean && now < e.expiresAt + RUN_TTL_MS) return true;
    if (e.phase !== "clean" && e.phase !== "expired") expired.push(e);
    return false;
  });
  const hostEntries = registry.entries.filter(e => e.hostId === hostId);
  if (hostEntries.length >= RUN_MAX) {
    const removable = hostEntries.filter(e => e.phase === "clean" || (e.phase !== "issued" && e.phase !== "bound" && !e.proof && !e.groups.length))
      .sort((a, b) => a.issuedAt - b.issuedAt);
    const removed = new Set(removable.slice(0, hostEntries.length - RUN_MAX + 1));
    registry.entries = registry.entries.filter(e => !removed.has(e));
  }
  return { expired };
}

/** Registry upkeep: expired evidence leaves a one-time report; clean entries go after a day. */
export function prune(registry: Registry, now: number): { expired: RunEntry[] } {
  const expired: RunEntry[] = [];
  for (const e of registry.entries) {
    if (e.phase === "clean" && now - (e.lastAt ?? e.issuedAt) > DAY) e.expiresAt = 0;
    else if (now >= e.expiresAt && e.phase !== "expired" && e.phase !== "clean") { e.phase = "expired"; e.nextCheckAt = null; e.reason = "evidence-expired"; expired.push(e); }
  }
  registry.entries = registry.entries.filter(e => e.expiresAt > 0 && now < e.expiresAt + RUN_TTL_MS);
  return { expired };
}
