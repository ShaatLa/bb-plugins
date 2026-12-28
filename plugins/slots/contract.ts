import type { DockerHealth, DockerHostView, DockerUnknownCode } from "./docker-health.js";
import type { OrphanReport } from "./orphans.js";
import type { CpuRecord } from "./cpu-series.js";
export const SLOTS_CHANGED = "slots.changed";

/** Wire and persistence contract. All times and durations are milliseconds. */
/** `service`: a long-lived light server with a port on this Mac; outside the heavy capacity, no machine check. */
export const POOLS = ["heavy", "local-model", "service"] as const;
export const SERVICE_MAX = 64;
export const LOCAL_MODEL_MAX = 16;
/** A heavy run declared this long or shorter is short, and its lease counts as short that long. */
export const SHORT_MS = 480_000;
export type PoolName = (typeof POOLS)[number];
export type Priority = "urgent" | "high" | "normal";
export const OBSERVER_EVENTS = ["warn", "expire", "revoke", "gate-hold", "grant", "release", "transfer", "capacity", "unleased-load", "idle-lease", "avoidable-local", "clock-resync", "placement-digest"] as const;
export type ObserverEvent = (typeof OBSERVER_EVENTS)[number];
export interface HostSettings {
  watchPolicy: "off" | "warn"; watchCores: number; watchWindowSeconds: number; idleLeaseMinutes: number;
  /** `service` absent = 0, the pool off (other machines have none). */
  capacities: Record<Exclude<PoolName, "service">, number> & { service?: number };
  withModel?: number;
  /** Heavy capacity while the owner is away from this machine; absent = no extra. */
  heavyAway?: number;
  /** Load limit while the owner is away; absent = loadMax. */
  loadMaxAway?: number;
  memFreeMinPct: number;
  /** Free disk (GB, 1e9 bytes) a machine needs to take new heavy work; 0 = off, absent = off. */
  diskFreeMinGb?: number;
  loadMax: number;
  gateSamples: number;
  gateIntervalMs: number;
  leaseTtlMs: number;
  /** Longest accepted estimate; also caps how far an estimate extends a lease. */
  maxEstimateMs: number;
  heartbeatIntervalMs: number;
  observerThreadId: string | null;
  /** Own recipient per event kind; a kind without one goes to `observerThreadId`. Absent or empty = no routes. */
  observerEventThreads?: Partial<Record<ObserverEvent, string>>;
  observerEvents: ObserverEvent[];
  portRange: { from: number; to: number };
  grantMode: "auto" | "manual";
  /** false on another bb machine from `remoteHosts`: its check is the latest probe reading (no streak), closed once older than a minute. */
  gated?: boolean;
  /** false while that machine is disconnected; a spilled job skips it. */
  connected?: boolean;
  tools?: string[];
}
export interface Settings extends HostSettings {
  primaryHostId?: string; preferHost?: string; machineTools?: Record<string, string[]>;
  deviceHosts?: Record<string, string>; modelHoldMinutes?: number;
  /** Complete host overrides; omitted hosts use the top-level defaults. */
  hosts: Record<string, HostSettings>;
}
export const DEFAULT_SETTINGS: Settings = {
  watchPolicy: "warn", watchCores: 3, watchWindowSeconds: 120, idleLeaseMinutes: 30,
  capacities: { heavy: 4, "local-model": 1, service: 8 },
  memFreeMinPct: 20, diskFreeMinGb: 20, loadMax: 18, gateSamples: 2, gateIntervalMs: 15_000,
  leaseTtlMs: 1_800_000, maxEstimateMs: 43_200_000, heartbeatIntervalMs: 600_000,
  observerEvents: ["warn", "expire", "revoke", "gate-hold", "unleased-load", "idle-lease", "clock-resync", "placement-digest"],
  observerEventThreads: {},
  observerThreadId: null, portRange: { from: 41000, to: 41099 },
  grantMode: "auto", hosts: {},
};
/** Why heavy work runs where it does, recorded per run (`place` audit event). */
export const PLACE_REASONS = ["preferred", "direct", "flag", "not-git", "outside-path", "setup-failed", "docker-clock", "held-lease", "needs", "project", "prefer-busy", "prefer-offline", "no-prefer"] as const;
export type PlaceReason = (typeof PLACE_REASONS)[number];
export const PATH_TRIGGERS = ["cwd", "executable", "argument", "output", "report", "unknown"] as const;
export const PATH_CLASSES = ["thread-storage", "temporary", "main-checkout", "process-clone", "other-worktree", "home", "device", "other", "unknown"] as const;
export const LOCAL_REASON_STATUSES = ["absent", "accepted", "rejected"] as const;
export interface PathEvidence {
  trigger?: (typeof PATH_TRIGGERS)[number];
  pathClass?: (typeof PATH_CLASSES)[number];
}
interface PlacementEvidence extends PathEvidence {
  /** BB project of the thread when the run was accepted; absent means unknown (older runs, or a thread without a project). */
  projectId?: string;
  gitRootLookup?: "failed";
  localReasonStatus?: (typeof LOCAL_REASON_STATUSES)[number];
}
type PathCategory = Required<PathEvidence>;
/** Justifications callers can give for a heavy placement override. */
export const LOCAL_OVERRIDE_REASONS: readonly string[] = ["canvas-replay", "same-machine-timing", "owner-preview"];
/** Placement reasons slots-run passes to acquire as `why`. */
/** Closed codes of the preparation phase that failed before the wrapper's command started (`place-end` with outcome `setup-failed`). */
export const SETUP_STEPS = ["git-snapshot", "include-stage", "archive", "upload", "mirror-init", "mirror-unpack", "dependencies", "mirror-index", "git-verify", "remote-cwd", "input-stage"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];
export const SETUP_ERRORS = ["transfer-timeout", "upload-incomplete", "upload-part-missing", "upload-stale", "budget-ended", "unpack-failed", "dependency-install", "mirror-locked", "mirror-unreturned", "archive-failed", "write-failed", "git-head", "git-main", "git-shallow", "git-history", "git-status"] as const;
export const isSetupError = (value: unknown): value is string => typeof value === "string" && ((SETUP_ERRORS as readonly string[]).includes(value) || (value.length === 8 && /^http-[45][0-9]{2}$/.test(value)));
/** Why a declared `slots-run --input` is not carried to the other machine: the run then stays local with its arguments unchanged. */
export const INPUT_REFUSALS = ["credential", "symlink", "not-export", "limit", "shell-string", "output", "unsafe-source"] as const;
export type InputRefusal = (typeof INPUT_REFUSALS)[number];
/** Roots a carried input may come from: the caller's own export folder in its thread storage, and folders the operator approved. */
export const INPUT_CLASSES = ["thread-storage", "approved-root"] as const;
/** Reported by slots-run (`input` RPC); the `input` audit event names one of these, or a cleanup step, in `outcome`. */
export const INPUT_REPORTS = ["staged", "refused", "modified-discarded", "check-unknown"] as const;
export type InputReport = (typeof INPUT_REPORTS)[number];
export const INPUT_OUTCOMES = [...INPUT_REPORTS, "cleaned", "cleanup-retry", "cleanup-pending"] as const;
/** What a cleanup of one use's input copy found; all but `removed` and `absent` leave the use's record pending. */
export const INPUT_CLEANUP_RESULTS = ["removed", "absent", "locked", "owner-unconfirmed", "unsafe-path", "error"] as const;
export type InputCleanupResult = (typeof INPUT_CLEANUP_RESULTS)[number];
/** Codes of a pending record: a cleanup result, or why the machine could not be asked. */
export const INPUT_PENDING_CODES = ["locked", "owner-unconfirmed", "unsafe-path", "error", "unreachable", "unsupported-entry", "timeout"] as const;
export type InputPendingCode = (typeof INPUT_PENDING_CODES)[number];
/** Codes that prove a directory is still there; the others leave its presence unknown. */
export const INPUT_PRESENT_CODES: readonly InputPendingCode[] = ["locked", "owner-unconfirmed", "unsafe-path"];
export const INPUT_LIMITS = { files: 1000, bytes: 10 * 1024 * 1024 } as const;
/** Retry delays after a failed cleanup; once spent the record stays `pending` until the next remote run on that machine. */
export const INPUT_CLEANUP_RETRY_MS = [60_000, 300_000, 900_000] as const;
/** The server's record of one use's input copy on another machine; written before the first remote write, removed once the copy is confirmed gone. */
export interface InputRecord {
  useId: string; leaseId: string; hostId: string; threadId: string; projectId?: string;
  files: number; bytes: number; at: number;
  /** `staged`: its use is live; `cleanup`: the use ended and a cleanup is due or retrying; `pending`: retries spent. */
  status: "staged" | "cleanup" | "pending";
  attempts: number; nextAt?: number; code?: InputPendingCode;
  /** When the last cleanup attempt ended; a machine's reconcile tries the longest-waiting records first. */
  lastAt?: number;
}
export const WRAPPER_REASONS = ["flag", "not-git", "outside-path", "setup-failed", "docker-clock"] as const;
export type WrapperReason = (typeof WRAPPER_REASONS)[number];
/** A use's own local reason: the wrapper's, or the server's for a project policy or a plain local acquire. */
export type UseWhy = WrapperReason | "project" | "direct";
/** A placement reason in plain words; `prefer` names the preferred machine. */
export function placeReasonText(reason: PlaceReason, prefer = "the preferred machine"): string {
  const text: Record<PlaceReason, string> = {
    preferred: prefer === "the preferred machine" ? "sent to the preferred machine" : `sent to ${prefer}, the preferred machine`, direct: "took a slot without slots-run",
    flag: "asked to run here (slots-run --local)", "not-git": "not in a git worktree", "outside-path": "used a file outside its worktree",
    "setup-failed": `could not be set up on ${prefer}`, "docker-clock": `${prefer}'s Docker clock was off or could not be checked`, "held-lease": "ran in a slot its thread already held here",
    needs: `${prefer} lacks a tool it needs`, project: "its project is set to run here", "prefer-busy": `${prefer} could not take it at the time`,
    "prefer-offline": `${prefer} was offline`, "no-prefer": "no preferred machine is set up",
  };
  return text[reason];
}
export interface Use extends PlacementEvidence { id: string; job?: string; threadId: string; startedAt: number; expiresAt: number; why?: UseWhy; retryOf?: string; placeReason?: PlaceReason;
  localReason?: string; commandName?: string;
  /** This run's declared estimate; uses saved before the field have the lease's. */
  estMs?: number;
  /** `pending` from its clockBegin until its own clockEnd passes (`done`): its command has not started. */
  clock?: "pending" | "done" }
export const CLOCK_RESULTS = ["in-range", "synced", "still-skewed", "failed", "skipped", "unconfirmed", "confirmed", "released"] as const;
export type ClockResult = (typeof CLOCK_RESULTS)[number];
export const STEP_STATES = ["none", "finished", "fenced", "unknown"] as const;
export type StepState = (typeof STEP_STATES)[number];
/** One clock check, step or recovery of a remote Docker VM (`clock-resync` audit event). */
export interface ClockRecord { result: ClockResult; stepState?: StepState; token?: string; beforeUs?: [number, number]; afterUs?: [number, number]; offsetUs?: number; detail?: string }
/** A machine's clock check: no new heavy lease or joined run there until it ends; `unconfirmed` waits until the VM token is closed. */
export interface ClockHold { useId: string; leaseId: string; threadId: string; token: string; state: "probing" | "stepping" | "unconfirmed"; since: number; profile?: string; machineId?: string }
export interface SlotRequest {
  id: string; hostId: string; pool: PoolName; threadId: string;
  job: string; estMs: number; priority: Priority; createdAt: number;
  /** Origin machine for an explicitly targeted acquire; hostId is the physical target. */
  targetOriginHostId?: string;
  uses?: Use[]; autoRelease?: boolean; graceUntil?: number | null;
  /** The requesting thread's project when the request was accepted (plain requests: the run's own binding). */
  projectId?: string;
  /** local-model only: a registered device or `local` (this Mac) pins the request; absent takes the first free device, then this Mac. */
  device?: string;
  /** heavy acquire only: may be granted on another configured machine when its own host is full. */
  spill?: boolean;
  place?: "auto" | "local"; needs?: string[];
  /** slots-run --check-docker-clock: the only request a machine with an unconfirmed clock step may take. */
  clockCheck?: boolean;
}
/** `blocked`: status only, why it waits when the queue and the machine check do not explain it. */
export type QueueEntry = SlotRequest & { blocked?: string };
export interface Lease {
  id: string; requestId: string; hostId: string; pool: PoolName; slotIndex: number;
  ownerThreadId: string; holderThreadId: string; job: string; estMs: number;
  grantedAt: number; lastHeartbeatAt: number; expiresAt: number; warnedAt: number | null;
  idle?: { since: number | null; alerted: boolean }; holdingSince?: number;
  uses?: Use[]; autoRelease?: boolean; graceUntil?: number | null;
  /** Registered device the lease runs on; absent means this Mac. */
  device?: string;
  /** Host of the request when a spilled lease runs on another machine (`hostId`). */
  homeHostId?: string;
  explicitHost?: true;
  /** Granted above the ordinary heavy capacity while the owner was away. */
  away?: true;
  /** Granted to a short run. */
  short?: true;
  /** Heavy only: relative to the thread's machine, with the reason and the preferred host at grant time. */
  placement?: "local" | "remote"; placeReason?: PlaceReason; preferHost?: string;
}
/** A short run goes before long ones in the queue; a machine with one heavy slot or none has no short rule. */
export const isShortRequest = (request: { pool: PoolName; estMs: number }, heavyCapacity: number) => request.pool === "heavy" && heavyCapacity > 1 && request.estMs <= SHORT_MS;
/** Whether a lease counts as short now; one that overran `SHORT_MS` counts as long. */
export const runsShort = (lease: Lease, now: number) => lease.short === true && now - lease.grantedAt <= SHORT_MS;
/** A short run's machine check of one reading: free memory, and a load under 5/3 of the limit; no good-reading streak. */
export const shortPasses = (reading: { memFreePct: number; load1: number }, memFreeMinPct: number, loadMax: number) => reading.memFreePct >= memFreeMinPct && reading.load1 < loadMax * 5 / 3;
export interface GateReadings { memFreePct: number; load1: number; at: number }
export interface GateState {
  latest: (GateReadings & { passed: boolean }) | null;
  streak: number; awayStreak: number; lastCountedAt: number | null;
}
export interface PortLease { hostId: string; threadId: string; port: number; createdAt: number }
/** `queue-wait` and `gate-hold` records come only from releases before 0.50.0; they stay readable. */
export type AuditType = "request" | "grant" | "release" | "expire" | "warn" | "revoke" |
  "use-expired" | "use-dropped" | "unclaimed" | "transfer" | "gate" | "prioritize" | "capacity" | "port" | "port-release" | "queue-wait" | "gate-hold" | "observer" | "unleased-load" | "idle-lease" | "place" | "place-end" | "avoidable-local" | "clock-resync" | "placement-digest" | "local-override-ignored" | "docker-health" | "wrapper-refused" | "input" | "orphan" | "observer-delivery" | "disk-hold" | "disk-clear" | "disk-reclaim";
export interface AuditEvent extends PlacementEvidence {
  seq: number; at: number; type: AuditType; hostId?: string; pool?: PoolName; device?: string;
  threadId?: string; requestId?: string; leaseId?: string; port?: number;
  readings?: GateReadings; reason?: string; manual?: boolean;
  /** `place` (one per heavy run: a use, or a lease granted without one) and `grant` (descriptive only). */
  placement?: "local" | "remote"; placeReason?: PlaceReason; preferHost?: string; avoidable?: true; useId?: string; retryOf?: string;
  /** Optional per-use metadata on a place event. */
  localReason?: string; commandName?: string;
  /** `place` only: the declared estimate, and whether the run started as a short one. */
  estMs?: number; short?: true;
  /** Whether this place event has per-use completion tracking. */
  timed?: true;
  outcome?: string;
  /** `input` events: how many files and bytes were carried, never their names. */
  files?: number; bytes?: number;
  /** Only on a `place-end` with outcome `setup-failed`; absent when the phase is unknown and on events recorded before it existed. */
  setupStep?: SetupStep;
  setupError?: string;
  placementShadow?: "needs-git" | "needs-input" | "needs-transport" | "preferred-unavailable" | "preferred-candidate";
  clock?: ClockRecord;
  /** `observer-delivery`: the copy sent to an observer recipient; never in the state ring. */
  delivery?: ObserverDelivery;
  /** `received` is true when a probe answer arrived (its unknown signals are then that host's own), false when none did; absent on mode events. `containers` is the old-container count: 0 is a clean inventory, null unknown. */
  dockerHealth?: { mode: "off" | "observe" | "hold"; files?: DockerHealth["files"]; reasons?: string[]; received?: boolean; containers?: number | null; filesUnknown?: DockerUnknownCode; containersUnknown?: DockerUnknownCode };
  /** `orphan`: one decision of the orphan sweep; `reason` and `outcome` repeat result and stage. No cwd, env or argv. */
  orphan?: { regId: string; stage: string; result: string; pgid?: number; members?: number; proofNote?: string };
  /** `place` of an avoidable run: its job and the preferred host's free heavy slots then (for the daily digest). */
  job?: string; preferFree?: number;
}
/** Older servers stored only accepted reasons, before adding the status field. */
export function acceptedLocalReason(run: Pick<AuditEvent, "localReason" | "localReasonStatus">): string | undefined {
  return run.localReason && (run.localReasonStatus === undefined || run.localReasonStatus === "accepted")
    ? run.localReason : undefined;
}
export function isAvoidablePlace(event: AuditEvent): boolean {
  return event.type === "place" && event.avoidable === true && !acceptedLocalReason(event);
}
export function visiblePlaceEvent(event: AuditEvent): AuditEvent {
  if (event.type !== "place" || !acceptedLocalReason(event)) return event;
  const { avoidable: _avoidable, preferFree: _preferFree, ...visible } = event;
  return visible;
}
export interface PlacementTime {
  slotMs: number;
  avoidableSlotMs: number;
  slotMsByHost: Record<string, number>;
  avoidableSlotMsByHost: Record<string, number>;
  avoidableByThread: { hostId: string; threadId: string | null; reason: PlaceReason; slotMs: number }[];
  avoidableByPath: ({ hostId: string; threadId: string | null; slotMs: number } & PathCategory)[];
  measuredIntervals: number;
  unmeasuredStarts: number;
  /** Only with a project filter: shares of runs whose project is unknown (they are not in the totals above). */
  unknownProject?: { slotMs: number; unmeasuredStarts: number };
}
export interface InputTransportSummary {
  staged: number; files: number; bytes: number;
  /** Declared inputs that stayed local, by refusal reason. */
  refused: Partial<Record<InputRefusal, number>>;
  modifiedDiscarded: number; checkUnknown: number;
  cleaned: number; cleanupRetries: number; cleanupPending: number;
  /** Copies still there at the window's end (exclusive), by machine: `confirmed` proven present, `unknown` presence not established. */
  remaining: Record<string, { confirmed: number; unknown: number }>;
  /** False when the window ends before the retained history starts: copies opened or removed back then may be missing from `remaining`. */
  remainingComplete: boolean;
}
/** Heavy runs counted from `place` events in [since, until); a run named by any retained `retryOf` is left out. */
export interface PlacementSummary {
  since: number; until: number; total: number; avoidable: number;
  hosts: Record<string, number>; avoidableByHost: Record<string, number>; reasons: Partial<Record<PlaceReason, number>>; byHost: Record<string, Partial<Record<PlaceReason, number>>>;
  /** Local heavy runs grouped by physical host and the reason accepted for that use. */
  localReasonByHost: Record<string, Record<string, number>>;
  /** Avoidable run counts by physical host, thread and placement reason. */
  avoidableByThread: { hostId: string; threadId: string | null; reason: PlaceReason; runs: number }[];
  outsidePaths: ({ hostId: string; threadId: string | null; runs: number; avoidable: number } & PathCategory)[];
  diagnostics?: {
    outsidePath: (PathCategory & { runs: number })[];
    notGit: { pathClass: PathCategory["pathClass"]; gitRootLookup: "failed" | "unknown"; runs: number }[];
    localReasonStatus: Partial<Record<NonNullable<PlacementEvidence["localReasonStatus"]> | "unknown", number>>;
    shadow: Record<string, number>;
    outcomes: Record<string, number>;
  };
  time?: PlacementTime;
  /** Short runs, and those of them that lasted longer than `SHORT_MS`; only from the `placement` report. */
  short?: { runs: number; overran: number };
  /** Carried inputs in the window (`slots-run --input`); present once any `input` event exists. */
  inputTransport?: InputTransportSummary;
  /** Only with a project filter: every count above is that project's; `unknown` is what has no recorded project, in the same window. */
  project?: { id: string; unknown: { runs: number; slotMs: number; unmeasuredStarts: number } };
  /** The preferred host in force at every counted run; absent when none was set or it changed within the window. */
  preferHost?: string;
}
export interface UsageSubject { key: string; threadIds: string[]; ancestorThreadIds?: string[]; cores: number }
export interface WatchState {
  lastEndAt: number | null; settings: string; heavyEndAt: Record<string, number>;
  subjects: Record<string, { threadIds: string[]; ancestorThreadIds?: string[]; intervals: { startAt: number; endAt: number; cores: number }[]; episode: boolean; lastAlertAt: number | null; seenAt: number }>;
}
export interface WatchRunStats { at: number; durationMs: number; cpuMs: number; psMs: number; lsofMs: number; lsofCalls: number }
export interface WatchDiagnostics { last: WatchRunStats | null; average10m: Omit<WatchRunStats, "at"> & { runs: number } }
export interface HostState {
  watch?: WatchState;
  gate: GateState;
  /** Inference devices local-models registered, in its order (grant preference). This Mac is not listed. */
  devices?: { name: string; capacity: number }[];
  clockHold?: ClockHold;
  dockerHealth?: DockerHealth;
  lastDockerLeaseGrant?: number;
  /** Newest accepted disk reading (time and free bytes of the volume holding the work mirrors); absent until the machine reports one. */
  diskAt?: number; diskFreeBytes?: number;
  /** New heavy work skips this machine while set: free disk fell below `diskFreeMinGb`; lifted after `gateSamples` good readings in a row. */
  diskHold?: DiskHold;
}
export interface DiskHold { since: number; freeBytes: number; at: number; okSamples: number }
export interface State {
  version: 1; nextId: number; nextAuditSeq: number;
  hosts: Record<string, HostState>;
  requests: SlotRequest[]; leases: Lease[]; ports: PortLease[]; audit: AuditEvent[];
  /** `place` events saved with the state until the audit files hold them, so a crash between the two loses no run. */
  placeOutbox?: AuditEvent[];
  /** When the last daily placement digest went out (or its 24 h count started). */
  lastDigestAt?: number;
}
export interface PoolSnapshot {
  hostId: string; pool: PoolName; capacity: number; leases: Lease[]; queue: QueueEntry[];
  /** Set on local-model entries of a registered (or just unregistered) device; absent for this Mac, whose queue also holds unpinned requests. */
  device?: string;
  mode?: { withModel: number; high: number; reason: "model-queued" | "model-running" | "hold-expired"; device?: string; admitting: boolean };
  /** Heavy only, set by the server from the machine's latest presence probe. */
  presence?: PresenceView;
}
/** `extra` is the heavy capacity added while away (0 when present or under a local-model mode). */
export interface PresenceView { away: boolean; idleMinutes: number | null; media?: string[]; extra: number; reason: string }
/** Heavy slots open on a machine now: its ordinary capacity plus those added while the owner is away. */
export const openSlots = (pool: { capacity: number; presence?: PresenceView }) => pool.capacity + (pool.presence?.extra ?? 0);
/** Panel and CLI line, e.g. `Away 23 min: 5 slots instead of 4` or `Present: media playing (audio)`. */
export const presenceText = (p: PresenceView, capacity: number) => p.away ? `Away ${p.idleMinutes ?? 0} min${p.reason === "display asleep" ? " (display asleep)" : ""}: ${p.extra ? `${capacity + p.extra} slot${capacity + p.extra === 1 ? "" : "s"} instead of ${capacity}` : "no extra slots"}` : `Present: ${p.reason}`;
/** Why more jobs run than a machine has slots open, when away grants are the cause. */
export const overText = (pool: { capacity: number; presence?: PresenceView; leases: Lease[] }) => pool.leases.length > openSlots(pool) && pool.leases.some(lease => lease.away)
  ? "Over the limit: the extra jobs started while you were away and will finish on their own" : undefined;
/** Panel and CLI line of one machine's Docker health, e.g. `Docker health · not closing this machine · check mode observe · files 13752/491520 · test containers 0 old · would hold: stale-container`. */
export function dockerHostText(h: DockerHostView): string {
  const signal = <T,>(value: DockerHostView["files"] | DockerHostView["containers"], known: (v: T) => string) => value.state === "known" ? known(value.value as T) : `unknown (${value.code})`;
  const mode = h.requested === h.mode || h.requested === "off" ? h.mode : `${h.mode} (${h.requested} requested)`;
  return ["Docker health", h.holding ? "closing this machine to new heavy work" : "not closing this machine", `check mode ${mode}`,
    `files ${signal<{ used: number; limit: number }>(h.files, v => `${v.used}/${v.limit}`)}`,
    `test containers ${signal<number>(h.containers, v => `${v} old`)}`,
    ...(h.reasons.length ? [`${h.holding ? "holding" : "would hold"}: ${h.reasons.join(", ")}`] : []),
    ...(h.delivery ? [h.delivery] : []), ...(h.note ? [h.note] : []),
    // Only the Docker health effect of an unknown inventory; an active hold shows its own reason instead.
    ...(h.containers.state === "unknown" && h.containers.code !== "disabled" && h.requested !== "off" && !h.holding ? ["Container inventory unknown does not by itself hold heavy runs"] : [])].join(" · ");
}
/** The machine's Docker health line, once any machine uses the feature (then off machines show too); undefined while it is unused everywhere. */
export const dockerHostLine = (view: Pick<StatusView, "dockerHosts">, hostId: string) =>
  view.dockerHosts?.some(h => h.requested !== "off" || h.holding) ? view.dockerHosts.filter(h => h.hostId === hostId).map(dockerHostText)[0] : undefined;
/** Runs a later local retry replaced; they are left out of every count and of the page. */
export const voidedRuns = (events: AuditEvent[]) => new Set(events.flatMap(e => e.type === "place" && e.retryOf ? [e.retryOf] : []));
/** One machine's last disk reading and its hold; `minBytes` is the threshold in force, 0 when off. */
export interface DiskView { freeBytes: number | null; at: number | null; minBytes: number; hold?: { since: number } }
export interface StatusSnapshot {
  at: number; pools: PoolSnapshot[];
  /** Machines that reported disk space or hold new heavy work for lack of it. */
  disk?: Record<string, DiskView>;
  dockerHealth?: Record<string, DockerHealth>;
  gates: Record<string, GateState>; ports: PortLease[]; audit: AuditEvent[];
}
/** What the `status` RPC returns: the engine snapshot plus server-resolved display data. */
export interface StatusView extends StatusSnapshot {
  /** Docker health of this Mac and every configured machine, each signal known and fresh or explicitly unknown. */
  dockerHosts?: DockerHostView[];
  /** Thread id -> title for every holder, owner and requester in the snapshot. */
  watcher?: WatchDiagnostics;
  titles: Record<string, string>;
  /** Use ID to the time (ms) since which that run waits for its work mirror, as its wrapper last reported; kept in memory only. */
  mirrorWaits?: Record<string, number>;
  /** Effective settings per host in the snapshot (thresholds for the UI). */
  hostSettings: Record<string, HostSettings>;
  /** The BB server host id; the only host whose gate is sampled in v1. */
  localHostId: string;
  deviceHosts?: Record<string, string>; modelHoldMinutes?: number;
  /** Display name from the SDK; null when unavailable. */
  localHostName?: string | null;
  settingsWarnings?: string[];
  /** Every bb host whose threads can lease, with its configured pools (capacity 0 included) and display name. */
  leaseHosts?: Record<string, { pools: PoolName[]; name: string | null; tools?: string[] }>;
  /** Heavy runs of the last 24 hours. */
  placementDay?: PlacementSummary;
  /** The last 50 copies sent to observer recipients, newest first. */
  deliveries?: AuditEvent[];
  /** Input copies on other machines not yet confirmed removed (their use ended and the cleanup is retrying or spent). */
  inputStaging?: InputRecord[];
  /** Latest orphan-sweep report per host: counters and at most 100 candidate rows each. */
  orphans?: OrphanReport;
}
/** A valid use ID; also the only form of `useId`/`retryOf` copied from the journal into a report. */
export const USE_ID = /^use-\d{1,18}$/;
export type ExplainIssue = "missing-start" | "no-end" | "no-outcome" | "conflict" | "missing-original";
/** One recorded use of a run. A value that is unknown, disputed between records or outside its code set is omitted. */
export interface ExplainAttempt {
  useId: string; host?: string; placement?: "local" | "remote"; reason?: PlaceReason; start?: number; end?: number;
  /** `exit:<n>`, `cancelled`, `setup-failed`, `docker-clock`, or `unknown` when none is recorded or the ending is disputed. */
  outcome: string; setupStep?: SetupStep; setupError?: string; retryOf?: string; issues?: ExplainIssue[];
}
/** `bb slots explain`: the asked use, the use it replaced and the uses that replaced it, oldest first. */
export interface ExplainReport {
  useId: string; attempts: ExplainAttempt[];
  /** Only when more attempts are linked than are shown. */
  total?: number; truncated?: true;
  /** `from` is the oldest journal day read, `to` the time of the answer. */
  searched: { from?: number; to: number };
}
/** `bb slots placement --summary`: runs and measured slot time per machine, and this Mac's avoidable share of runs. */
export interface PlacementBrief {
  since: number; until: number; project?: string; localHostId: string; total: number;
  hosts: Record<string, { runs: number; slotMs: number; avoidableSlotMs: number }>;
  /** `avoidable` of this Mac's `runs`; `share` is null when `why` says it cannot be computed. */
  local: { avoidable?: number; runs: number; share: number | null; why?: "not-measured" | "no-local-runs" };
  measuredIntervals: number; unmeasuredStarts: number;
  /** Only with a project filter: what has no recorded project, not counted above. */
  unknownProject?: { runs: number; slotMs: number; unmeasuredStarts: number };
}
export interface SlotsError {
  code: "invalid-input" | "not-found" | "forbidden" | "capacity" | "gate-closed" | "port-in-use" | "transferred" | "in-use"
    /** `bb slots mirror recover` only: the machine runs an older Slots, did not answer in time, or could not be reached. */
    | "unknown_method" | "timeout" | "unreachable"
    /** `bb slots explain` only: the journal exists but could not be read. */
    | "read-failed";
  message: string; readings?: GateReadings;
}
export type Result<T> = { ok: true; data: T; warning?: string } | { ok: false; error: SlotsError };
export interface RequestParams {
  hostId: string; pool: PoolName; threadId: string; job: string; estMs: number; priority?: Priority; device?: string;
  /** acquire, heavy only: allow a grant on another configured machine. */
  spill?: boolean;
  place?: "auto" | "local" | "project"; needs?: string[];
  /** acquire, heavy, local place only: the use's own reason; `retryOf` names the remote use this local run replaces. */
  why?: UseWhy; retryOf?: string; clockCheck?: boolean;
  /** Caller justification for overriding heavy placement. Empty means unspecified. */
  localReason?: string;
  placementWarning?: string;
  /** Waiting is implemented by the server, never by the reducer. */
  wait?: boolean; timeoutMs?: number;
  targetHostId?: string;
}
export type UseOutcome = ({ kind: "busy" } | { kind: "queued"; request: SlotRequest; useId: string } | { kind: "leased"; lease: Lease; useId: string });
export type RequestOutcome = { kind: "queued"; request: SlotRequest } | { kind: "leased"; lease: Lease };
export interface ReleaseParams { threadId: string; leaseId?: string; all?: boolean }
export interface ReleaseOutcome { released: string[]; returned: string[]; canceled: string[] }
export interface HeartbeatParams { threadId: string }
export interface HeartbeatOutcome { leases: Lease[] }
export interface GateParams { hostId: string; threadId: string }
export interface GateOutcome { passed: boolean; open: boolean; gate: GateState }
/** `mine`: only the calling thread's requests, leases and uses (`MineStatus`); `threadId` goes only with it and must be the caller's. */
export interface StatusParams { hostId?: string; mine?: boolean; threadId?: string }
export interface MineUse { id: string; expiresAt: number; clock?: "pending" | "done"; mirrorWaitSince?: number }
export interface MineItem {
  hostId: string; hostName?: string; pool: PoolName; device?: string; state: "queued" | "leased";
  requestId: string; leaseId?: string;
  /** Only the caller's own uses, at most 10; `useTotal` counts all of them. */
  uses?: MineUse[]; useTotal?: number;
  /** Queued: place and length of its pool queue on its machine (not a grant order), slots held and open now, and the stored facts that block it (null: unknown). */
  createdAt?: number; waitedMs?: number; position?: number; of?: number; held?: number; capacity?: number; blocked?: string | null;
  /** Leased: whether the caller owns the lease and whether it holds it now (they differ after a transfer). */
  owner?: boolean; holder?: boolean; expiresAt?: number;
  graceUntil?: number;
}
/** What a waiting CLI call reads about its own request, in place of the whole status: the lease it became, or the queued request with its place. `heartbeatIntervalMs` is that of the asked host. */
export interface WaitStatus { lease?: Lease; request?: SlotRequest; position?: number; heartbeatIntervalMs?: number }
/** `bb slots status --mine`: one snapshot of the caller's work on every machine; at most 10 items, `more` when `total` is above that. */
export interface MineStatus { at: number; total: number; more?: true; items: MineItem[] }
export interface TransferParams { threadId: string; leaseId?: string; toThreadId: string }
export interface PortParams { hostId: string; threadId: string; probe?: boolean }
export interface PrioritizeParams { requestId: string; priority: Priority }
export interface RevokeParams { leaseId: string; reason: string }
export interface GrantParams { requestId: string }
export interface SetCapacityParams { hostId: string; pool: PoolName; capacity: number; withModel?: boolean }
/** `device` value that pins this Mac; never a registered name. */
export const THIS_MAC = "local";
export interface DeviceInfo { name: string; capacity: number }
/** Without `devices` it reads; with it, it replaces the registered set. */
export interface DevicesParams { hostId?: string; devices?: { name: string; capacity?: number }[] }
export interface LogParams { since?: number; hostId?: string; limit?: number }
/** Server implements these methods with boundary validation; these types have no SDK dependency. */
/** `event` with `eventThread` (a thread id, or `""` to clear) changes one kind's recipient and nothing else. */
export interface ObserverParams { projectId?: string; threadId?: string; self?: boolean; toThreadId?: string; clear?: boolean; events?: string; event?: ObserverEvent; eventThread?: string }
export interface ObserverView { threadId: string | null; title: string | null; projectId?: string; source?: "manager" | "fallback"; tracker?: { id: string; name: string; url: string } | null; events: ObserverEvent[]; eventThreads: Partial<Record<ObserverEvent, string>> }
/** Why an observer notice went to its recipient: the kind's own setting, or the general observer. */
export type ObserverVia = "event-setting" | "general-observer";
/** One copy sent to an observer recipient and how it ended; recorded where the message is sent. */
export interface ObserverDelivery { event: ObserverEvent; recipient: string; via: ObserverVia; result: "sent" | "failed"; error?: string }
export const SETTING_KEYS = ["heavyCapacity", "heavyCapacityWithModel", "remoteHostsWithModel", "deviceHosts", "modelHoldMinutes", "localModelCapacity", "memFreeMinPct", "diskFreeMinGb", "loadMax", "gateSamples", "gateIntervalSeconds", "leaseTtlMinutes", "maxEstimateMinutes", "heartbeatIntervalMinutes", "observerThreadId", "observerProjectId", "observerEventThreads", "observerEvents", "portFrom", "portTo", "grantMode", "watchPolicy", "watchCores", "watchWindowSeconds", "idleLeaseMinutes", "remoteHosts", "machineTools", "heavyCapacityAway", "loadMaxAway", "remoteHostsAway", "remoteLoadMax", "remoteLoadMaxAway", "awayMinutes", "dockerClockSkewLimitMs", "dockerClockResync", "serviceCapacity", "inputTransport", "inputRoots"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
export type SettingValues = Record<SettingKey, number | string>;
export interface SettingsFormView { /** With `callerThreadId` from a thread on the BB server host: where BB keeps that thread storage (data folder, thread-storage, thread), for the wrapper to bind its export folder to. */ threadStorage?: string; values: SettingValues; defaults: SettingValues; maxima: Partial<Record<SettingKey, number>>; setKeys: SettingKey[]; cores: number; heavyDefault: number; hosts?: { id: string; name: string | null; connected: boolean }[] }
export interface SettingView { key: SettingKey; value: number | string; default: number | string; max?: number; set: boolean }
/** Why Slots would not grant a new local-model lease on the device now. */
export const NOT_READY_REASONS = ["unknown_host", "unknown_device", "manual_grant", "queued_ahead", "capacity", "gate_closed", "heavy_drain"] as const;
export type NotReadyReason = (typeof NOT_READY_REASONS)[number];
export type LocalModelReadiness = { state: "ready"; reasonCode: null } | { state: "not_ready"; reasonCode: NotReadyReason };
/** Internal reason of a refused grant; the public error keeps its code and message. */
export type DenyReason = "capacity" | "heavy_drain" | "gate_closed";
export type ProbeOutcome = { ready: true } | { ready: false; reason: DenyReason | "unknown_device" | "manual_grant" };
/** One machine's retained CPU records for a window, in write order; `next` is the cursor of the next page, `skipped` counts stored lines that were not strict records. */
export interface CpuHostView { hostId: string; local: boolean; records: CpuRecord[]; next: string | null; skipped: number }
export interface CpuView { since: number; until: number; sampling: "on" | "off"; hosts: CpuHostView[] }
export interface RpcMethods {
  /** Read-only: the per-minute whole-machine CPU series (this Mac and the machines in remoteHosts); any thread may read it. */
  cpu: { input: { hostId?: string; since?: number; until?: number; limit?: number; cursor?: string }; output: Result<CpuView> };
  /** slots-run only: a one-time registration id for the granted use; the launcher proves it on its host. `regId` is null when no cleanup right is given. */
  runBind: { input: { threadId: string; useId: string; regId: string; pid: number; launcherPid: number; why?: "ps" | "runs-dir" | "write" | "other" }; output: Result<{ bound: boolean; reason?: string }> };
  runRegister: { input: { threadId: string; useId: string; hostId?: string }; output: Result<{ regId: string | null; hostId?: string; reason?: string }> };
  orphans: { input: Record<string, never>; output: Result<OrphanReport> };
  orphansRefresh: { input: { hostId?: string }; output: Result<OrphanReport> };
  /** CLI only (`bb slots mirror recover`), not an agent tool: lists the unreturned markers of a machine, plans (read only) or recovers one mirror key into a verified backup. */
  mirrorRecover: { input: { hostId: string; mode: "list" | "plan" | "apply"; key?: string }; output: Result<import("./mirror-recover-schema.js").MirrorRecoverOutput> };
  windowCheck: { input: { hostId: string; leaseId?: string }; output: Result<import("./window-check.js").WindowResult> };
  localModelReadiness: { input: { hostId: string; device: string }; output: Result<LocalModelReadiness> };
  settingsRead: { input: Record<string, never>; output: Result<SettingsFormView> };
  config: { input: { operation?: "show" | "get" | "set" | "unset"; key?: SettingKey; value?: number | string; callerThreadId?: string }; output: Result<SettingsFormView | SettingView> };
  settingsWrite: { input: { values?: Partial<SettingValues>; unset?: SettingKey[] }; output: Result<SettingsFormView> };
  observer: { input: ObserverParams; output: Result<ObserverView> };
  request: { input: RequestParams; output: Result<RequestOutcome> };
  acquire: { input: RequestParams; output: Result<UseOutcome> };
  done: { input: { threadId: string; useId: string }; output: Result<null> };
  detach: { input: { threadId: string; useId: string }; output: Result<UseOutcome | { kind: "queued"; position: number }> };
  heartbeatUse: { input: { threadId: string; useId: string; mirrorWaitSince?: number }; output: Result<UseOutcome> };
  release: { input: ReleaseParams; output: Result<ReleaseOutcome> };
  heartbeat: { input: HeartbeatParams; output: Result<HeartbeatOutcome> };
  gate: { input: GateParams; output: Result<GateOutcome> };
  status: { input: StatusParams; output: Result<StatusView> };
  transfer: { input: TransferParams; output: Result<Lease> };
  port: { input: PortParams; output: Result<PortLease> };
  prioritize: { input: PrioritizeParams; output: Result<SlotRequest> };
  revoke: { input: RevokeParams; output: Result<ReleaseOutcome> };
  grant: { input: GrantParams; output: Result<Lease> };
  setCapacity: { input: SetCapacityParams; output: Result<{ capacity: number }> };
  log: { input: LogParams; output: Result<{ events: AuditEvent[] }> };
  devices: { input: DevicesParams; output: Result<{ devices: DeviceInfo[] }> };
  placement: { input: { since?: number; until?: number; projectId?: string; summary?: boolean }; output: Result<PlacementSummary | PlacementBrief> };
  /** Read-only and CLI only (`bb slots explain`), not an agent tool. */
  explain: { input: { useId: string }; output: Result<ExplainReport> };
  clockBegin: { input: { threadId: string; useId: string }; output: Result<ClockBeginOutcome> };
  clockStep: { input: { threadId: string; useId: string; profile: string; machineId: string }; output: Result<{ kind: "stepping" } | { kind: "refused"; reason: string }> };
  clockEnd: { input: ClockEndParams; output: Result<null> };
  clockConfirm: { input: { threadId: string; useId: string; token: string }; output: Result<null> };
  clockRelease: { input: { hostId: string; reason: string }; output: Result<null> };
  input: { input: InputReportParams; output: Result<null> };
}
/** slots-run reports what it did with a declared input; the server records it with the use's thread and host, never a name or path. */
export interface InputReportParams { threadId: string; useId: string; event: InputReport; files?: number; bytes?: number; classes?: (typeof INPUT_CLASSES)[number][]; reason?: InputRefusal }
export type ClockBeginOutcome = { kind: "held"; token: string; canStep: boolean } | { kind: "wait" } | { kind: "confirm"; token: string; profile?: string; machineId?: string };
export interface ClockEndParams { threadId: string; useId: string; result: Exclude<ClockResult, "unconfirmed" | "confirmed" | "released">; stepState: StepState; beforeUs?: [number, number]; afterUs?: [number, number]; offsetUs?: number; detail?: string }
export type RpcRequest<K extends keyof RpcMethods> = RpcMethods[K]["input"];
export type RpcResponse<K extends keyof RpcMethods> = RpcMethods[K]["output"];
export type Input =
  | { type: "wrapperRefused"; hostId: string; threadId: string; reason: string }
  | { type: "dockerHealth"; hostId: string; health?: DockerHealth; event?: NonNullable<AuditEvent["dockerHealth"]>; reason?: string }
  | { type: "usage"; hostId: string; startAt: number; endAt: number; valid: boolean; unknownCores: number; subjects: UsageSubject[]; resetKeys?: string[] }
  | { type: "request"; hostId: string; pool: PoolName; threadId: string; job: string; estMs: number; priority?: Priority; device?: string; projectId?: string }
  | { type: "devices"; hostId: string; devices: { name: string; capacity: number }[] }
  | ({ type: "acquire"; commandName?: string } & PlacementEvidence & Omit<RequestParams, "wait" | "timeoutMs">)
  | { type: "done" | "detach" | "heartbeatUse"; threadId: string; useId: string; outcome?: string; setupStep?: SetupStep; setupError?: string }
  | ({ type: "release" } & ReleaseParams)
  | ({ type: "heartbeat" } & HeartbeatParams)
  | ({ type: "gate" } & GateParams)
  /** `diskFreeBytes` was read at `diskAt` (default `at`): the time of the probe it came from, the same in every transition that carries it, so one probe counts once. */
  | ({ type: "gateSample"; hostId: string; diskFreeBytes?: number | null; diskAt?: number; defer?: boolean } & GateReadings)
  /** A disk reading (alone when its probe had no memory or load); `defer` applies it without scheduling, ahead of the pass's other machines' samples. */
  | { type: "diskSample"; hostId: string; diskFreeBytes: number; at: number; defer?: boolean }
  /** The threshold is off: lift the machine's hold at once, with no notice. */
  | { type: "diskClear"; hostId: string }
  /** One result of the idle-machine reclaim; recorded in the audit only. */
  | { type: "diskReclaim"; hostId: string; result: DiskReclaimResult | "unavailable"; removed: number; freedBytes: number; freeBefore?: number; freeAfter?: number }
  | ({ type: "transfer"; isChild: boolean } & TransferParams)
  | { type: "portLease"; hostId: string; threadId: string; port: number }
  | ({ type: "prioritize" } & PrioritizeParams)
  | ({ type: "revoke" } & RevokeParams)
  | ({ type: "grant" } & GrantParams)
  | ({ type: "setCapacity" } & SetCapacityParams)
  | { type: "threadEnded"; threadId: string; reason: "archived" | "deleted" }
  | { type: "observer" | "unleased-load" | "idle-lease"; hostId: string; previousThreadId: string | null; previousEvents: ObserverEvent[]; previousEnded?: boolean; title: string | null }
  /** One audit record for changed per-event recipients: `to: null` is a cleared route (`cause: "ended"` when its thread is gone). */
  | { type: "observerRoutes"; hostId: string; cause: "set" | "ended"; changes: { event: ObserverEvent; from: string | null; to: string | null }[] }
  | ({ type: "clockBegin"; token: string } & { threadId: string; useId: string })
  | ({ type: "clockStep" } & RpcMethods["clockStep"]["input"])
  | ({ type: "clockEnd" } & ClockEndParams)
  | ({ type: "clockConfirm" } & RpcMethods["clockConfirm"]["input"])
  | ({ type: "clockRelease" } & RpcMethods["clockRelease"]["input"])
  | { type: "inputEvent"; hostId: string; event: Pick<AuditEvent, "threadId" | "useId" | "projectId" | "outcome" | "reason" | "files" | "bytes"> }
  | { type: "digest"; hostId: string; events: AuditEvent[] }
  | { type: "localModelProbe"; hostId: string; device: string }
  /** `hosts`: grant only onto these machines in this pass (an early pass of one machine, whose peers may have a probe still pending). */
  | { type: "tick"; hosts?: string[] } | { type: "restored" };
export type NotificationMessage = { title: string; lines: { label?: string; value: string }[]; hint?: string };
export type Effect = ({ type: "notify"; threadId: string; reason: AuditType; watch?: { hostId: string; subject: UsageSubject; holderThreadId?: string }; observer?: { event: ObserverEvent; via: ObserverVia; hostId: string } } & NotificationMessage) |
  { type: "audit"; event: AuditEvent };
export type EngineOutput = UseOutcome | { kind: "queued"; position: number } | RequestOutcome | ReleaseOutcome | HeartbeatOutcome | GateOutcome |
  Lease | PortLease | SlotRequest | { capacity: number } | { devices: DeviceInfo[] } | ClockBeginOutcome | { kind: "stepping" } | { kind: "refused"; reason: string } | ProbeOutcome | null;
/**
 * `away`: machines whose presence probe in this sampler tick read away, with the probe's start on `clock`
 * (monotonic). Only a `tick` grants above the base heavy capacity, one slot per machine, on a sample at most 5 s old.
 */
export const DISK_RECLAIM_RESULTS = ["ok", "nothing", "skipped-df", "failed"] as const;
export type DiskReclaimResult = (typeof DISK_RECLAIM_RESULTS)[number];
/** `hostNames`: display names of other machines (for notices); an id without a name shows as its id. */
export interface Context { now: number; settings: Settings; hostNames?: Record<string, string | null>; away?: { samples: Record<string, number>; clock: () => number };
  /** The away reading for a `request` or `acquire`: only short starts read it, so ordinary grants wait for a tick. */
  shortAway?: Context["away"] }
export interface Transition { state: State; effects: Effect[]; result: Result<EngineOutput> }
