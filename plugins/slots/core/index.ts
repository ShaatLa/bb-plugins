import { dockerHealthReasons } from "../docker-health.js";
import { duration as minutes } from "../lib/duration.js";
import { updateWatch } from "./watch.js";
import {
  DEFAULT_SETTINGS, OBSERVER_EVENTS, POOLS, SHORT_MS, isShortRequest, runsShort, shortPasses, THIS_MAC, INPUT_REFUSALS, INPUT_PRESENT_CODES, type InputRecord, type InputRefusal, type InputTransportSummary, placeReasonText, voidedRuns, acceptedLocalReason, isAvoidablePlace, visiblePlaceEvent,
  type AuditEvent, type AuditType, type Context, type Effect, type EngineOutput, type NotificationMessage,
  type HostState, type DeviceInfo, type ObserverEvent, type ObserverVia, type GateState, type HostSettings, type PoolName, type Input, type Lease, type LogParams,
  type Priority, type Result, type Settings, type SlotsError, type State, type PlaceReason, type PlacementSummary, type Use, type ClockRecord, CLOCK_RESULTS, STEP_STATES,
  type StatusSnapshot, type MineItem, type MineStatus, type WaitStatus, type Transition, type DenyReason, type ProbeOutcome, type LocalModelReadiness,
} from "../contract.js";

const SERVICE_OFF = "The service pool is off (serviceCapacity 0); ask the manager to turn it on";
export function initialState(): State {
  return { version: 1, nextId: 1, nextAuditSeq: 1, hosts: {}, requests: [], leases: [], ports: [], audit: [] };
}
export function settingsFor(settings: Settings, hostId: string): HostSettings {
  return Object.hasOwn(settings.hosts, hostId) ? settings.hosts[hostId] : settings;
}
export function validateSettings(settings: Settings): string | null {
  const validHost = (s: HostSettings): boolean => Boolean(s && s.capacities && s.portRange) &&
    POOLS.every(p => (p === "service" && s.capacities[p] === undefined) || (Number.isSafeInteger(s.capacities[p]) && s.capacities[p]! >= 0)) &&
    (s.withModel === undefined || (Number.isSafeInteger(s.withModel) && s.withModel >= 0)) &&
    (s.heavyAway === undefined || (Number.isSafeInteger(s.heavyAway) && s.heavyAway >= 0)) &&
    (s.loadMaxAway === undefined || (Number.isFinite(s.loadMaxAway) && s.loadMaxAway > 0)) &&
    Number.isFinite(s.memFreeMinPct) && s.memFreeMinPct >= 0 && s.memFreeMinPct <= 100 &&
    (s.diskFreeMinGb === undefined || (Number.isSafeInteger(s.diskFreeMinGb) && s.diskFreeMinGb >= 0 && s.diskFreeMinGb <= 10000)) &&
    Number.isFinite(s.loadMax) && s.loadMax > 0 &&
    Number.isSafeInteger(s.gateSamples) && s.gateSamples > 0 &&
    Number.isSafeInteger(s.gateIntervalMs) && s.gateIntervalMs > 0 &&
    Number.isSafeInteger(s.leaseTtlMs) && s.leaseTtlMs > 0 &&
    Number.isSafeInteger(s.maxEstimateMs) && s.maxEstimateMs > 0 &&
    Number.isSafeInteger(s.heartbeatIntervalMs) && s.heartbeatIntervalMs > 0 &&
    s.heartbeatIntervalMs < s.leaseTtlMs &&
    (s.observerThreadId === null || text(s.observerThreadId)) &&
    Array.isArray(s.observerEvents) && s.observerEvents.every(e => OBSERVER_EVENTS.includes(e)) &&
    (s.observerEventThreads === undefined || (typeof s.observerEventThreads === "object" && s.observerEventThreads !== null && Object.entries(s.observerEventThreads).every(([event, id]) => OBSERVER_EVENTS.includes(event as ObserverEvent) && text(id)))) &&
    ["off", "warn"].includes(s.watchPolicy) && Number.isFinite(s.watchCores) && s.watchCores >= 1 &&
    Number.isInteger(s.watchWindowSeconds) && s.watchWindowSeconds >= 60 && s.watchWindowSeconds <= 900 &&
    Number.isInteger(s.idleLeaseMinutes) && s.idleLeaseMinutes >= 10 && s.idleLeaseMinutes <= 240 &&
    (s.grantMode === "auto" || s.grantMode === "manual") &&
    Number.isSafeInteger(s.portRange.from) && Number.isSafeInteger(s.portRange.to) &&
    s.portRange.from >= 1 && s.portRange.to <= 65535 && s.portRange.from <= s.portRange.to;
  return settings && settings.hosts && (settings.modelHoldMinutes === undefined || (Number.isSafeInteger(settings.modelHoldMinutes) && settings.modelHoldMinutes > 0)) && validHost(settings) && Object.values(settings.hosts).every(validHost)
    ? null : "Invalid settings (capacities, gate thresholds, TTL/heartbeat interval or port range)";
}
/** Bytes of free disk a machine needs (1 GB = 1e9 bytes); 0 = no check. */
export const diskMinBytes = (settings: HostSettings): number => (settings.diskFreeMinGb ?? 0) * 1e9;
const gb = (bytes: number) => (bytes / 1e9).toFixed(1);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
/**
 * Who gets the observer copy of an event, and why: the kind's own recipient, else the general observer.
 * Null when the kind is switched off in `observerEvents`, or nobody is set for it.
 */
export function observerRecipient(settings: HostSettings, event: ObserverEvent): { threadId: string; via: ObserverVia } | null {
  if (!settings.observerEvents.includes(event)) return null;
  const own = settings.observerEventThreads?.[event];
  if (own) return { threadId: own, via: "event-setting" };
  return settings.observerThreadId ? { threadId: settings.observerThreadId, via: "general-observer" } : null;
}
const priority = (value: unknown): value is Priority => value === "urgent" || value === "high" || value === "normal";
const rank = { urgent: 0, high: 1, normal: 2 };
const isShort = (request: { pool: PoolName; estMs: number }, settings: Settings, hostId: string) =>
  isShortRequest(request, settingsFor(settings, hostId).capacities.heavy);
/** Queue order: urgent, then short runs, then the rest; inside each group priority, then age. Short by the run's own machine, or by `hostId`. */
const sorted = (state: State, settings: Settings, hostId?: string) => state.requests.map((request, index) => ({ request, index, group: request.priority === "urgent" ? 0 : isShort(request, settings, hostId ?? request.hostId) ? 1 : 2 }))
  .sort((a, b) => a.group - b.group || rank[a.request.priority] - rank[b.request.priority] ||
    a.request.createdAt - b.request.createdAt || a.index - b.index).map(x => x.request);
const emptyGate = (): GateState => ({ latest: null, streak: 0, awayStreak: 0, lastCountedAt: null });
const modelHost = (hostId: string, device: string | undefined, settings: Settings): string | undefined =>
  device === undefined ? hostId : settings.deviceHosts && Object.hasOwn(settings.deviceHosts, device) ? settings.deviceHosts[device] : undefined;
const modelCandidates = (state: State, request: { hostId: string; device?: string }) =>
  (request.device === undefined ? [...(state.hosts[request.hostId]?.devices ?? []).map(d => d.name), undefined] : [request.device === THIS_MAC ? undefined : request.device]);
const freeModelSlot = (state: State, hostId: string, device: string | undefined, settings: Settings): boolean => {
  const capacity = device === undefined ? settingsFor(settings, hostId).capacities["local-model"] : state.hosts[hostId]?.devices?.find(d => d.name === device)?.capacity ?? 0;
  return state.leases.filter(l => l.pool === "local-model" && l.hostId === hostId && l.device === device).length < capacity;
};
const blockedDevice = (state: State, hostId: string, settings: Settings): string | undefined => {
  for (const request of state.requests.filter(r => r.pool === "local-model")) {
    for (const device of modelCandidates(state, request)) {
      if (modelHost(request.hostId, device, settings) !== hostId) continue;
      if (freeModelSlot(state, request.hostId, device, settings)) return device ?? THIS_MAC;
    }
  }
  return undefined;
};
/** Running heavy jobs above the number this machine allows next to a local model: the model waits until they finish. */
const heavyDrain = (state: State, machine: string, settings: Settings): { running: number; limit: number } | null => {
  const running = state.leases.filter(l => l.pool === "heavy" && l.hostId === machine).length;
  const limit = settingsFor(settings, machine).withModel ?? settingsFor(settings, machine).capacities.heavy;
  return running > limit ? { running, limit } : null;
};
const machineLabel = (ctx: Context, hostId: string) => ctx.hostNames?.[hostId] ? `${ctx.hostNames[hostId]} (${hostId})` : hostId;
const listsTools = (settings: Settings, hostId: string, needs: string[] = []) =>
  needs.every(tool => (settings.hosts[hostId]?.tools ?? settings.machineTools?.[hostId] ?? []).includes(tool));
type Placed = { hostId: string; needs?: string[]; place?: "auto" | "local"; spill?: boolean; targetOriginHostId?: string };
/** Machines the placement of a heavy run allows, connected or not: its own one, and for an auto run every configured one. */
const placementHosts = (settings: Settings, r: Placed): string[] => [...new Set([r.hostId,
  ...(!r.targetOriginHostId && (r.place === "auto" || r.spill) ? [...(settings.primaryHostId ? [settings.primaryHostId] : []), ...Object.keys(settings.hosts)] : [])])];
/** Why no machine this run may use can ever take it: none of them lists all its tools. Null while one does, connected or not. */
function missingTools(ctx: Context, r: Placed): string | null {
  const hosts = placementHosts(ctx.settings, r);
  if (hosts.some(hostId => listsTools(ctx.settings, hostId, r.needs))) return null;
  const missing = hosts.map(hostId => `${r.needs!.filter(tool => !listsTools(ctx.settings, hostId, [tool])).join(", ")} on ${machineLabel(ctx, hostId)}`);
  return `Missing tool ${missing.join("; ")}: not listed in the machineTools setting`;
}
/** The reasons of a queued request that the queue and the machine check do not explain. */
function specificWaits(state: State, ctx: Context, request: State["requests"][number]): string[] {
  if (request.pool === "heavy") {
    const lacks = missingTools(ctx, request);
    return lacks ? [lacks] : [];
  }
  if (request.pool !== "local-model") return [];
  // Heavy jobs are the reason only when they hold back every candidate with a free slot; one other candidate can still take the request.
  const drains = modelCandidates(state, request).filter(device => freeModelSlot(state, request.hostId, device, ctx.settings)).map(device => {
    const machine = modelHost(request.hostId, device, ctx.settings);
    const drain = machine ? heavyDrain(state, machine, ctx.settings) : null;
    return drain ? `heavy jobs on ${machineLabel(ctx, machine!)}: ${drain.running} running, needs at most ${drain.limit}` : null;
  });
  return drains.every(reason => reason !== null) ? [...new Set(drains)] : [];
}
const modelMode = (state: State, hostId: string, settings: Settings, now: number) => {
  const high = settingsFor(settings, hostId).capacities.heavy;
  const withModel = settingsFor(settings, hostId).withModel ?? high;
  const queued = blockedDevice(state, hostId, settings);
  const models = state.leases.filter(l => l.pool === "local-model" && modelHost(l.hostId, l.device, settings) === hostId);
  const running = models.find(l => now - l.grantedAt < (settings.modelHoldMinutes ?? 60) * 60000);
  const lease = running ?? models[0];
  if (!queued && !lease) return undefined;
  return { high, withModel, reason: queued ? "model-queued" as const : running ? "model-running" as const : "hold-expired" as const, device: queued ?? lease?.device ?? THIS_MAC, admitting: !queued };
};
/** Heavy order: a local-model mode first, then the away value when `away`, then the base value. */
export function capacityFor(state: State, hostId: string, pool: (typeof POOLS)[number], settings: Settings, device?: string, now = 0, away = false): number {
  if (pool === "heavy") {
    const mode = modelMode(state, hostId, settings, now);
    const base = settingsFor(settings, hostId).capacities.heavy;
    if (mode) return state.leases.some(l => l.pool === "local-model" && modelHost(l.hostId, l.device, settings) === hostId && now - l.grantedAt < (settings.modelHoldMinutes ?? 60) * 60000) ? mode.withModel : base;
    return away ? Math.max(base, settingsFor(settings, hostId).heavyAway ?? base) : base;
  }
  return device === undefined ? settingsFor(settings, hostId).capacities[pool] ?? 0 : state.hosts[hostId]?.devices?.find(d => d.name === device)?.capacity ?? 0;
}
/** Pool and device of a lease for notices, e.g. `local-model M1`. */
const slotName = (l: Lease) => `${l.pool}${l.device ? ` ${l.device}` : ""}${l.homeHostId ? ` on ${l.hostId}` : ""}`;
/** Host the lease's request came from; differs from `hostId` only for a spilled lease. */
const home = (l: Lease) => l.homeHostId ?? l.hostId;
/** Slot group of a lease or request: a device name, or undefined for this Mac (pinned with `local` or unpinned). */
const group = (item: { device?: string }) => item.device === THIS_MAC ? undefined : item.device;
const same = (item: { hostId: string; pool: PoolName; device?: string }, hostId: string, pool: PoolName, device?: string) =>
  item.hostId === hostId && item.pool === pool && group(item) === device;
/** A lease serves a call: an unpinned call takes the thread's lease on any device, a pinned one only on its device. */
const serves = (l: Lease, hostId: string, pool: PoolName, device?: string) =>
  (l.explicitHost ? l.hostId : home(l)) === hostId && l.pool === pool && (device === undefined || l.device === group({ device }));
export function deviceList(state: State, hostId: string): DeviceInfo[] {
  return structuredClone(state.hosts[hostId]?.devices ?? []);
}
/** The stored reading against the limit in force now: the away load limit only with a fresh away flag, so a return restores the normal limit at once. */
function passes(gate: GateState, settings: HostSettings, away: boolean): boolean {
  const r = gate.latest;
  return r !== null && r.memFreePct >= settings.memFreeMinPct && r.load1 < (away ? settings.loadMaxAway ?? settings.loadMax : settings.loadMax);
}
export function gateOpen(gate: GateState, settings: HostSettings, away = false): boolean {
  return passes(gate, settings, away) && (away ? gate.awayStreak : gate.streak) >= settings.gateSamples;
}
/** A sample this old (monotonic) no longer grants a slot above the base heavy capacity. */
export const AWAY_SAMPLE_MS = 5_000;
/** Another machine's probe reading counts this long; with none newer the machine works as before presence probing (no check, no extra). */
export const REMOTE_READING_MS = 60_000;
/** This Mac's reading must be this fresh for a short start; its idle sampling step is 60 s. */
const SHORT_READING_MS = 120_000;
/** The machine check of a short start: `shortPasses` of a recent reading, under the limit in force. */
function shortGateOpen(gate: GateState, settings: HostSettings, now: number, away: boolean): boolean {
  const r = gate.latest, remote = settings.gated === false;
  // Another machine with no reading for a minute has no check, as for long runs; this Mac needs one.
  if (!r || now - r.at > (remote ? REMOTE_READING_MS : SHORT_READING_MS)) return remote;
  return shortPasses(r, settings.memFreeMinPct, away ? settings.loadMaxAway ?? settings.loadMax : settings.loadMax);
}
/** The local model runs on the GPU, so its pool checks only free (shared) memory in the latest reading. */
export function poolGateOpen(gate: GateState, settings: HostSettings, pool: PoolName, manual = false, now = 0, away = false): boolean {
  if (pool === "service") return true; // a light server: capacity is its only limit
  if (settings.gated === false) return !gate.latest || now - gate.latest.at > REMOTE_READING_MS || passes(gate, settings, away);
  if (pool === "local-model") return gate.latest !== null && gate.latest.memFreePct >= settings.memFreeMinPct;
  return passes(gate, settings, away) && (manual || gateOpen(gate, settings, away));
}
/** The machine check of grant() for one candidate, from stored readings only: why it holds the request, or null. A registered device has none. */
function machineCheck(gate: GateState, settings: Settings, request: { pool: PoolName; targetOriginHostId?: string }, hostId: string, device: string | undefined, manual: boolean, now: number, away: boolean, short = false): "stale" | "closed" | null {
  if (request.targetOriginHostId && hostId !== settings.primaryHostId && (!gate.latest || now - gate.latest.at > REMOTE_READING_MS)) return "stale";
  if (short) return shortGateOpen(gate, settingsFor(settings, hostId), now, away) ? null : "closed";
  // This Mac's readings say nothing about another device.
  return device === undefined && !poolGateOpen(gate, settingsFor(settings, hostId), request.pool, manual, now, away) ? "closed" : null;
}
/** A finished local-model lease stays with its thread this long, so the next turn re-acquires without a gate wait. */
export const LOCAL_MODEL_GRACE_MS = 90_000;
export function portCandidates(state: State, hostId: string, settings: Settings = DEFAULT_SETTINGS): number[] {
  const range = settingsFor(settings, hostId).portRange;
  const used = new Set(state.ports.filter(p => p.hostId === hostId).map(p => p.port));
  return Array.from({ length: range.to - range.from + 1 }, (_, i) => range.from + i).filter(p => !used.has(p));
}
export function logSince(state: State, filter: LogParams = {}): AuditEvent[] {
  const events = state.audit.filter(e => (filter.since === undefined || e.at >= filter.since) &&
    (filter.hostId === undefined || e.hostId === filter.hostId));
  return structuredClone(filter.limit === undefined ? events : filter.limit <= 0 ? [] : events.slice(-filter.limit));
}
export { voidedRuns };
/** With `projectId`, counts only that project's runs and reports the runs with no recorded project as `project.unknown.runs`; replaced attempts are still found across the whole log. */
export function placementSummary(events: AuditEvent[], since: number, until: number, voided: ReadonlySet<string>, projectId?: string, live?: { ids: ReadonlySet<string>; now: number }): PlacementSummary {
  const summary: PlacementSummary = { since, until, total: 0, avoidable: 0, hosts: {}, avoidableByHost: {}, localReasonByHost: Object.create(null), reasons: {}, byHost: {}, avoidableByThread: [], outsidePaths: [] };
  if (projectId !== undefined) summary.project = { id: projectId, unknown: { runs: 0, slotMs: 0, unmeasuredStarts: 0 } };
  const threads = new Map<string, PlacementSummary["avoidableByThread"][number]>();
  const paths = new Map<string, PlacementSummary["outsidePaths"][number]>();
  const diagnosticCounts = new Map<string, { trigger: NonNullable<AuditEvent["trigger"]>; pathClass: NonNullable<AuditEvent["pathClass"]>; runs: number }>();
  const gitCounts = new Map<string, NonNullable<PlacementSummary["diagnostics"]>["notGit"][number]>();
  const diagnostics: NonNullable<PlacementSummary["diagnostics"]> = {
    outsidePath: [], notGit: [], localReasonStatus: {}, shadow: {}, outcomes: {},
  };
  const id = (e: AuditEvent) => e.useId ?? e.leaseId;
  const ends = new Map(events.flatMap(e => {
    const key = id(e);
    return e.type === "place-end" && key && e.outcome ? [[key, e.outcome] as const] : [];
  }));
  const endedAt = new Map(events.flatMap(e => {
    const key = id(e);
    return e.type === "place-end" && key ? [[key, e.at] as const] : [];
  }));
  if (live) summary.short = { runs: 0, overran: 0 };
  const increment = (counts: Record<string, number>, key: string) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const prefers = new Set<string>();
  for (const e of events) {
    if (e.type !== "place" || !e.hostId || !e.placeReason || e.at < since || e.at >= until || (e.useId && voided.has(e.useId))) continue;
    if (projectId !== undefined && e.projectId !== projectId) {
      if (e.projectId === undefined) summary.project!.unknown.runs++;
      continue;
    }
    summary.total++;
    prefers.add(e.preferHost ?? "");
    increment(diagnostics.shadow, e.placementShadow ?? "unknown");
    const runId = id(e);
    if (live && e.short) {
      summary.short!.runs++;
      const end = runId ? endedAt.get(runId) ?? (live.ids.has(runId) ? Math.min(until, live.now) : undefined) : undefined;
      if (end !== undefined && end - e.at > SHORT_MS) summary.short!.overran++;
    }
    increment(diagnostics.outcomes, (runId ? ends.get(runId) : undefined) ?? "unknown");
    if (e.localReasonStatus || e.placeReason === "flag") {
      increment(diagnostics.localReasonStatus, e.localReasonStatus ?? (e.localReason ? "accepted" : "unknown"));
    }
    if (e.placeReason === "not-git") {
      const row = { pathClass: e.pathClass ?? "unknown" as const, gitRootLookup: e.gitRootLookup ?? "unknown" as const };
      const key = JSON.stringify(row);
      const previous = gitCounts.get(key);
      if (previous) previous.runs++;
      else gitCounts.set(key, { ...row, runs: 1 });
    }
    const acceptedReason = acceptedLocalReason(e);
    if (e.placement === "local" && acceptedReason) {
      const byReason = summary.localReasonByHost[e.hostId] ??= Object.create(null);
      increment(byReason, acceptedReason);
    }
    const avoidable = isAvoidablePlace(e);
    if (avoidable) {
      summary.avoidable++;
      summary.avoidableByHost[e.hostId] = (summary.avoidableByHost[e.hostId] ?? 0) + 1;
      const threadId = e.threadId ?? null;
      const key = JSON.stringify([e.hostId, threadId, e.placeReason]);
      const row = threads.get(key);
      if (row) row.runs++;
      else threads.set(key, { hostId: e.hostId, threadId, reason: e.placeReason, runs: 1 });
    }
    if (e.placeReason === "outside-path") {
      const { trigger = "unknown", pathClass = "unknown" } = e;
      const categoryKey = JSON.stringify([trigger, pathClass]);
      const category = diagnosticCounts.get(categoryKey);
      if (category) category.runs++;
      else diagnosticCounts.set(categoryKey, { trigger, pathClass, runs: 1 });
      const row = { hostId: e.hostId, threadId: e.threadId ?? null, trigger, pathClass };
      const key = JSON.stringify(row);
      const previous = paths.get(key);
      if (previous) { previous.runs++; previous.avoidable += Number(avoidable); }
      else paths.set(key, { ...row, runs: 1, avoidable: Number(avoidable) });
    }
    summary.hosts[e.hostId] = (summary.hosts[e.hostId] ?? 0) + 1;
    summary.reasons[e.placeReason] = (summary.reasons[e.placeReason] ?? 0) + 1;
    const byHost = summary.byHost[e.hostId] ??= {};
    byHost[e.placeReason] = (byHost[e.placeReason] ?? 0) + 1;
  }
  summary.avoidableByThread = [...threads.values()].sort((a, b) => b.runs - a.runs
    || a.hostId.localeCompare(b.hostId) || (a.threadId ?? "").localeCompare(b.threadId ?? "") || a.reason.localeCompare(b.reason));
  diagnostics.notGit = [...gitCounts.values()].sort((a, b) => b.runs - a.runs);
  diagnostics.outsidePath = [...diagnosticCounts.values()].sort((a, b) => b.runs - a.runs);
  summary.diagnostics = diagnostics;
  summary.outsidePaths = [...paths.values()].sort((a, b) => b.runs - a.runs);
  const [prefer] = prefers;
  if (prefers.size === 1 && prefer) summary.preferHost = prefer;
  return summary;
}
/** Local reasons a caller, the observer or Slots could change; `held-lease` only for a plain lease. */
const DAY = 86_400_000;
/** Clock results that get no message of their own; the daily digest counts them. */
const QUIET_CLOCK = new Set(["in-range", "synced", "skipped", "confirmed"]);
const AVOIDABLE = new Set<PlaceReason>(["direct", "flag", "not-git", "outside-path", "setup-failed", "docker-clock", "held-lease"]);
const FIX: Partial<Record<PlaceReason, string>> = {
  direct: "Run the command through slots-run so it can go to the preferred host; keep a plain lease only for work that must stay here.",
  flag: "Drop `--local` for portable work.",
  "not-git": "Run slots-run from inside a git worktree.",
  "outside-path": "Keep outputs inside the worktree (a remote run brings them back) instead of an absolute path outside it.",
  "setup-failed": "Remote setup failed before the command started; check that run's stderr and the preferred host.",
  "docker-clock": "The preferred host's Docker clock was out of range; see its clock check.",
  "held-lease": "The thread's plain lease kept this run here; release it when it is not needed.",
};
export function statusSnapshot(state: State, ctx: Context, hostId?: string | string[]): StatusSnapshot {
  const hosts = hostId === undefined ? [...new Set([...Object.keys(state.hosts), ...Object.keys(ctx.settings.hosts)])].sort() : [hostId].flat();
  const queue = sorted(state, ctx.settings);
  return structuredClone({
    at: ctx.now,
    // local-model splits per device: this Mac, registered devices, then unregistered ones still in use.
    pools: hosts.flatMap(host => POOLS.filter(pool => pool === "heavy" || settingsFor(ctx.settings, host).gated !== false).flatMap(pool => [undefined, ...(pool !== "local-model" ? [] : [...new Set([...deviceList(state, host).map(d => d.name),
      ...[...state.leases, ...state.requests].filter(x => x.hostId === host && x.pool === pool && group(x) !== undefined).map(x => x.device!).sort()])])].map(device => ({
      hostId: host, pool, ...(device === undefined ? {} : { device }),
      capacity: capacityFor(state, host, pool, ctx.settings, device, ctx.now),
      ...(pool === "heavy" && modelMode(state, host, ctx.settings, ctx.now) ? { mode: modelMode(state, host, ctx.settings, ctx.now) } : {}),
      leases: state.leases.filter(l => same(l, host, pool, device)),
      queue: queue.filter(r => same(r, host, pool, device)).map(r => {
        const blocked = specificWaits(state, ctx, r).join(" / ");
        return blocked ? { ...r, blocked } : r;
      }),
    })))),
    ...(hosts.some(host => state.hosts[host]?.diskFreeBytes !== undefined || state.hosts[host]?.diskHold) ? { disk: Object.fromEntries(hosts.flatMap(host => {
      const h = state.hosts[host];
      return h && (h.diskFreeBytes !== undefined || h.diskHold) ? [[host, { freeBytes: h.diskFreeBytes ?? h.diskHold?.freeBytes ?? null, at: h.diskAt ?? h.diskHold?.at ?? null, minBytes: diskMinBytes(settingsFor(ctx.settings, host)), ...(h.diskHold ? { hold: { since: h.diskHold.since } } : {}) }]] : [];
    })) } : {}),
    ...(hosts.some(host => state.hosts[host]?.dockerHealth) ? { dockerHealth: Object.fromEntries(hosts.flatMap(host => state.hosts[host]?.dockerHealth ? [[host, state.hosts[host].dockerHealth]] : [])) } : {}),
    gates: Object.fromEntries(hosts.map(host => [host, Object.hasOwn(state.hosts, host) ? state.hosts[host].gate : emptyGate()])),
    ports: state.ports.filter(p => hosts.includes(p.hostId)),
    // Every retained event (at most 50): the page keeps its 15 lines after dropping bookkeeping.
    audit: logSince(state, typeof hostId === "string" ? { hostId } : {}).filter(e => e.type !== "gate").map(visiblePlaceEvent).sort((a, b) => b.at - a.at || b.seq - a.seq),
  });
}

/** One request's lease, or its queued record and place among the requests of its host, pool and device; empty once it is gone. */
export function waitStatus(state: State, requestId: string, settings: Settings): Omit<WaitStatus, "heartbeatIntervalMs"> {
  const lease = state.leases.find(l => l.requestId === requestId);
  if (lease) return { lease: structuredClone(lease) };
  const request = state.requests.find(r => r.id === requestId);
  if (!request) return {};
  return { request: structuredClone(request), position: sorted(state, settings).filter(r => same(r, request.hostId, request.pool, group(request))).findIndex(r => r.id === requestId) + 1 };
}

/** Whether Slots would grant a new local-model lease on exactly this device now. Never persists or notifies: callers use only the result. */
export function localModelReadiness(state: State, ctx: Context, hostId: string, device: string): Result<LocalModelReadiness> {
  const probe = (from: State) => apply(from, { type: "localModelProbe", hostId, device }, ctx).result;
  const first = probe(state);
  if (!first.ok) return first;
  const ready: LocalModelReadiness = { state: "ready", reasonCode: null };
  const outcome = first.data as ProbeOutcome;
  if (outcome.ready) return { ok: true, data: ready };
  if (outcome.reason !== "unknown_device" && outcome.reason !== "manual_grant") {
    // Same pass without the queue: a grant now means requests ahead would take the slot first.
    const alone = probe({ ...state, requests: [] });
    if (!alone.ok) return alone;
    const next = alone.data as ProbeOutcome;
    return { ok: true, data: next.ready ? { state: "not_ready", reasonCode: "queued_ahead" } : { state: "not_ready", reasonCode: next.reason as DenyReason } };
  }
  return { ok: true, data: { state: "not_ready", reasonCode: outcome.reason } };
}

const ownedOrHeld = (lease: Lease, threadId: string) => lease.ownerThreadId === threadId || lease.holderThreadId === threadId;
const optedIn = (lease: Lease) => lease.explicitHost || lease.uses?.some(use => use.job !== undefined);

function dockerHeld(host?: HostState) {
  return host?.dockerHealth?.mode === "hold" && dockerHealthReasons(host.dockerHealth).length > 0;
}
/** Free disk below the threshold: no new heavy work on the machine until readings recover. */
const diskHeld = (host?: HostState) => host?.diskHold !== undefined;
/** The machine's Docker clock check keeps a run waiting; only a remote clock-check run may take an unconfirmed hold, to clear it. */
const clockHeld = (host: HostState | undefined, request: { clockCheck?: boolean; targetOriginHostId?: string }, hostId: string) => {
  const hold = host?.clockHold;
  // A caller targeting its own host skips the remote probe and cannot clear an unconfirmed hold.
  return !!hold && !(hold.state === "unconfirmed" && !!request.clockCheck && request.targetOriginHostId !== hostId);
};

/** The stored facts that keep a queued request waiting on its queue's machine; no dry-run grant, so null is "unknown", not "can start". */
function storedWaits(state: State, ctx: Context, request: State["requests"][number], away: boolean): string | null {
  const facts = specificWaits(state, ctx, request);
  const { hostId } = request, host = state.hosts[hostId];
  if (request.pool === "heavy") {
    if (dockerHeld(host)) facts.push("Docker health hold");
    if (diskHeld(host)) facts.push("disk space low");
    if (blockedDevice(state, hostId, ctx.settings)) facts.push("local model queued on this machine");
    if (clockHeld(host, request, hostId)) facts.push("Docker clock check in progress");
  }
  // This Mac's check holds a model request only when no registered device has a free slot for it.
  const devices = request.pool === "local-model" ? modelCandidates(state, request) : [undefined];
  if (devices.includes(undefined) && devices.every(device => device === undefined || !freeModelSlot(state, hostId, device, ctx.settings))) {
    const check = machineCheck(host?.gate ?? emptyGate(), ctx.settings, request, hostId, undefined, false, ctx.now, away, isShort(request, ctx.settings, hostId));
    if (check) facts.push(check === "stale" ? "waiting for a fresh machine check" : "machine check closed");
  }
  return facts.join(" / ") || null;
}

const MINE_LIMIT = 10;
/** What `status --mine` adds from the server's memory: a fresh away reading, mirror waits and names missing from `ctx.hostNames`. */
export interface MineOptions { away?: (hostId: string) => boolean; mirrorWaitSince?: (useId: string) => number | undefined; names?: Record<string, string> }
/**
 * One thread's requests, leases and uses on every machine, from one state. Reads only `requests` and `leases` (plus the queue's machine facts),
 * and carries no job text, command name or other thread's id. A queue position is the place in that pool's queue, not a promise of grant order.
 */
export function mineStatus(state: State, ctx: Context, threadId: string, options: MineOptions = {}): MineStatus {
  const uses = (list: Use[] | undefined): Pick<MineItem, "uses" | "useTotal"> => {
    const own = (list ?? []).filter(use => use.threadId === threadId);
    return own.length ? { useTotal: own.length, uses: own.slice(0, MINE_LIMIT).map(use => {
      const since = options.mirrorWaitSince?.(use.id);
      return { id: use.id, expiresAt: use.expiresAt, ...(use.clock ? { clock: use.clock } : {}), ...(since === undefined ? {} : { mirrorWaitSince: since }) };
    }) } : {};
  };
  const place = (item: { hostId: string; pool: PoolName; device?: string }) => {
    const hostName = options.names?.[item.hostId] ?? ctx.hostNames?.[item.hostId];
    return { hostId: item.hostId, ...(hostName ? { hostName } : {}), pool: item.pool, ...(group(item) === undefined ? {} : { device: group(item) }) };
  };
  const mine = (ids: (string | undefined)[], list: Use[] | undefined) => ids.includes(threadId) || !!list?.some(use => use.threadId === threadId);
  const leased = state.leases.filter(l => mine([l.ownerThreadId, l.holderThreadId], l.uses)).map((l): MineItem => ({
    ...place(l), state: "leased", requestId: l.requestId, leaseId: l.id, owner: l.ownerThreadId === threadId, holder: l.holderThreadId === threadId,
    expiresAt: l.expiresAt, ...(l.graceUntil == null ? {} : { graceUntil: l.graceUntil }), ...uses(l.uses),
  }));
  const queue = sorted(state, ctx.settings);
  const queued = queue.filter(r => mine([r.threadId], r.uses)).map((r): MineItem => {
    const ahead = queue.filter(x => same(x, r.hostId, r.pool, group(r)));
    const away = options.away?.(r.hostId) ?? false;
    return { ...place(r), state: "queued", requestId: r.id, createdAt: r.createdAt, waitedMs: Math.max(0, ctx.now - r.createdAt),
      position: ahead.findIndex(x => x.id === r.id) + 1, of: ahead.length,
      held: state.leases.filter(l => same(l, r.hostId, r.pool, group(r))).length,
      capacity: capacityFor(state, r.hostId, r.pool, ctx.settings, group(r), ctx.now, away),
      ...(r.graceUntil == null ? {} : { graceUntil: r.graceUntil }), blocked: storedWaits(state, ctx, r, away), ...uses(r.uses) };
  });
  const items = [...leased, ...queued];
  return { at: ctx.now, total: items.length, ...(items.length > MINE_LIMIT ? { more: true as const } : {}), items: items.slice(0, MINE_LIMIT) };
}

/** Pure transaction: failed operations return the original state and no effects. */
export function apply(original: State, input: Input, ctx: Context): Transition {
  const fail = (code: SlotsError["code"], message: string, readings?: SlotsError["readings"]): Transition => ({
    state: original, effects: [], result: { ok: false, error: { code, message, ...(readings ? { readings } : {}) } },
  });
  const invalid = validateSettings(ctx.settings);
  if (invalid || !Number.isSafeInteger(ctx.now) || ctx.now < 0) return fail("invalid-input", invalid ?? "Invalid clock");
  if ("hostId" in input && !text(input.hostId)) return fail("invalid-input", "hostId is required");
  if ("threadId" in input && !text(input.threadId)) return fail("invalid-input", "threadId is required");
  if ("pool" in input && !POOLS.includes(input.pool)) return fail("invalid-input", "Unknown pool");
  const state = structuredClone(original);
  const effects: Effect[] = [];
  let data: EngineOutput = null;
  const host = (id: string) => {
    if (!Object.hasOwn(state.hosts, id)) Object.defineProperty(state.hosts, id, {
      value: { gate: emptyGate() }, enumerable: true, writable: true, configurable: true,
    });
    return state.hosts[id];
  };
  const audit = (type: AuditType, fields: Omit<AuditEvent, "type" | "seq" | "at"> = {}) => {
    const event: AuditEvent = { seq: state.nextAuditSeq++, at: ctx.now, type, ...fields };
    // Keep the new diagnostic out of the state ring so older releases can still load it.
    if (type !== "gate" && type !== "place-end" && type !== "local-override-ignored" && type !== "docker-health" && type !== "wrapper-refused" && type !== "input" && type !== "disk-hold" && type !== "disk-clear" && type !== "disk-reclaim") state.audit.push(event);
    state.audit = state.audit.slice(-50);
    effects.push({ type: "audit", event: structuredClone(event) });
    return event;
  };
  const notify = (threadId: string, reason: AuditType, message: NotificationMessage, observer?: Extract<Effect, { type: "notify" }>["observer"]) => effects.push({ type: "notify", threadId, reason, ...message, ...(observer ? { observer } : {}) });
  const observer = (hostId: string, reason: ObserverEvent, message: NotificationMessage, ...recipients: string[]) => {
    const route = observerRecipient(settingsFor(ctx.settings, hostId), reason);
    if (route && !recipients.includes(route.threadId)) notify(route.threadId, reason, message, { event: reason, via: route.via, hostId });
  };
  const fields = (l: Lease) => ({ hostId: l.hostId, pool: l.pool, ...(l.device ? { device: l.device } : {}), threadId: l.holderThreadId, requestId: l.requestId, leaseId: l.id });
  const refresh = (l: Lease) => {
    l.lastHeartbeatAt = ctx.now;
    l.expiresAt = ctx.now + Math.max(settingsFor(ctx.settings, l.hostId).leaseTtlMs, Math.min(l.estMs, settingsFor(ctx.settings, l.hostId).maxEstimateMs) + 900_000);
    l.warnedAt = null;
  };
  // The owner keeps a local-model lease alive while its child holds it: the child is never asked to.
  const keeps = (l: Lease, id: string) => l.holderThreadId === id || (l.pool === "local-model" && l.ownerThreadId === id);
  const heartbeat = (id: string) => state.leases.filter(l => keeps(l, id)).forEach(refresh);
  const registered = (hostId: string) => (state.hosts[hostId]?.devices ?? []).map(d => d.name);
  const prefer = ctx.settings.preferHost;
  /** Why the preferred host cannot take auto heavy work with these tools, or null when it is a candidate. */
  const targetAvailable = (hostId: string) => !diskHeld(state.hosts[hostId]) && (hostId === ctx.settings.primaryHostId
    || Object.hasOwn(ctx.settings.hosts, hostId) && ctx.settings.hosts[hostId].connected !== false);
  const preferBlock = (needs: string[] = []): PlaceReason | null =>
    !prefer || !(prefer === ctx.settings.primaryHostId || ctx.settings.hosts[prefer]) ? "no-prefer"
      : prefer !== ctx.settings.primaryHostId && ctx.settings.hosts[prefer].connected === false ? "prefer-offline"
      : listsTools(ctx.settings, prefer, needs) ? null : "needs";
  /** Where a request may be granted, in preference order: local-model devices, or its own host then, with spill, other connected machines. */
  const candidates = (r: Placed & { pool: PoolName; device?: string }): { hostId: string; device?: string }[] =>
    r.pool === "local-model" ? (r.device === undefined ? [...registered(r.hostId), undefined] : [group(r)]).map(device => ({ hostId: r.hostId, device }))
      : [...new Set([...((r.place === "auto" || r.spill) && preferBlock(r.needs) === null ? [prefer!] : []),
        ...placementHosts(ctx.settings, r).filter(h => h === r.hostId || h === ctx.settings.primaryHostId || ctx.settings.hosts[h]?.connected !== false)])]
        .filter(h => listsTools(ctx.settings, h, r.needs)).map(hostId => ({ hostId }));
  const gateless = (hostId: string) => settingsFor(ctx.settings, hostId).gated === false;
  const serviceOff = (hostId: string, pool: PoolName) => pool === "service" && capacityFor(state, hostId, pool, ctx.settings) === 0;
  const checkDevice = (hostId: string, pool: PoolName, device?: string): string | null => {
    if (device === undefined) return null;
    if (pool !== "local-model") return "A device applies only to the local-model pool; drop --device for heavy work";
    const names = registered(hostId);
    return device === THIS_MAC || names.includes(device) ? null : `Device ${device} is not registered (registered: ${names.join(", ") || "none"}). Pass --device ${THIS_MAC} for this Mac, or omit --device to take the first free device; local-models registers the devices it reaches.`;
  };
  const reset = (id: string) => { host(id).gate.streak = 0; host(id).gate.awayStreak = 0; host(id).gate.lastCountedAt = null; };
  const cleanupPorts = () => {
    state.ports = state.ports.filter(p => {
      if (state.leases.some(l => l.hostId === p.hostId && l.holderThreadId === p.threadId)) return true;
      audit("port-release", { hostId: p.hostId, threadId: p.threadId, port: p.port });
      return false;
    });
  };
  const free = (l: Lease, type: "release" | "expire" | "revoke", reason: string, by: string | null = null) => {
    if (l.pool === "heavy") { const h = host(l.hostId); h.watch ??= { lastEndAt: null, settings: "", heavyEndAt: {}, subjects: {} }; h.watch.heavyEndAt[l.holderThreadId] = ctx.now; }
    state.leases = state.leases.filter(x => x.id !== l.id);
    audit(type, { ...fields(l), reason });
    const message: NotificationMessage = { title: type === "release" ? "Slot released" : type === "expire" ? "Lease expired" : "Lease revoked", lines: [{ value: l.job }, { label: "Lease", value: `\`${l.id}\` · ${slotName(l)} slot ${l.slotIndex}` }, ...(reason === `${type}d` ? [] : [{ label: "Reason", value: type === "revoke" ? reason : `\`${reason}\`` }])] };
    const initiator = by; // the thread that released (CLI release, or its own last `done`) already knows
    // A local-model child holding its parent's lease is not woken for its end; the owner still hears unless it ended the lease itself.
    for (const id of new Set([l.holderThreadId, l.ownerThreadId])) if (id !== initiator && !(l.pool === "local-model" && id !== l.ownerThreadId)) notify(id, type, message);
    observer(l.hostId, type, message, l.holderThreadId, l.ownerThreadId);
  };
  /** Machines that already got their one slot above the base value in this pass. */
  const extra = new Set<string>();
  /** Set by a scoped tick: only these machines may take a grant in this pass. */
  let scope: Set<string> | undefined;
  const fresh = (away: Context["away"], hostId: string) => away !== undefined && Object.hasOwn(away.samples, hostId) && away.clock() - away.samples[hostId] <= AWAY_SAMPLE_MS;
  const freshAway = (hostId: string) => fresh(ctx.away, hostId);
  /** The away reading a short run is judged by: the tick's, or the latest cached one. */
  const freshShortAway = (hostId: string) => freshAway(hostId) || fresh(ctx.shortAway, hostId);
  /** Free heavy slots on the preferred host now, by the same checks as grant(); 0 when it could not take the job. */
  const room = (needs: string[] = []) => {
    if (preferBlock(needs) !== null) return 0;
    const h = prefer!;
    if (state.hosts[h]?.clockHold || dockerHeld(state.hosts[h]) || diskHeld(state.hosts[h]) || blockedDevice(state, h, ctx.settings) || !poolGateOpen(state.hosts[h]?.gate ?? emptyGate(), settingsFor(ctx.settings, h), "heavy", false, ctx.now, freshAway(h))) return 0;
    return Math.max(0, capacityFor(state, h, "heavy", ctx.settings, undefined, ctx.now) - state.leases.filter(l => same(l, h, "heavy", undefined)).length);
  };
  /** One `place` event per heavy run; an avoidable one while the preferred host had room also goes to the observer. */
  const recordPlace = (lease: Lease, reason: PlaceReason, needs: string[] = [], use?: Use, projectId?: string) => {
    const spare = (use && acceptedLocalReason(use)) || !AVOIDABLE.has(reason) || (reason === "held-lease" && lease.autoRelease) ? 0 : room(needs);
    const placementShadow = reason === "not-git" ? "needs-git"
      : reason === "outside-path" ? "needs-input"
      : !use?.commandName ? "needs-transport"
      : lease.hostId === prefer || room(needs) > 0 ? "preferred-candidate"
      : "preferred-unavailable";
    const threadId = use?.threadId ?? lease.holderThreadId;
    const event = audit("place", { ...fields(lease), threadId, timed: true, estMs: use?.estMs ?? lease.estMs, ...(runsShort(lease, ctx.now) ? { short: true as const } : {}), placementShadow, placement: lease.placement, placeReason: reason, ...(prefer ? { preferHost: prefer } : {}), ...(spare ? { avoidable: true as const, job: (use?.job ?? lease.job).slice(0, 200), preferFree: spare } : {}),
      ...(projectId ? { projectId } : {}),
      ...(use ? { useId: use.id, ...(use.retryOf ? { retryOf: use.retryOf } : {}) } : {}),
      ...(use?.localReason ? { localReason: use.localReason } : {}),
      ...(use?.commandName ? { commandName: use.commandName } : {}),
      ...(use?.trigger ? { trigger: use.trigger } : {}), ...(use?.pathClass ? { pathClass: use.pathClass } : {}),
      ...(use?.gitRootLookup ? { gitRootLookup: use.gitRootLookup } : {}),
      ...(use?.localReasonStatus ? { localReasonStatus: use.localReasonStatus } : {}) });
    (state.placeOutbox ??= []).push(structuredClone(event));
    if (spare) observer(lease.hostId, "avoidable-local", { title: "Heavy work ran off the preferred host", lines: [{ value: lease.job }, { label: "Thread", value: `\`${threadId}\`` },
      { label: "Reason", value: `\`${reason}\` · ${placeReasonText(reason, prefer)}` }, { label: "Lease", value: `\`${lease.id}\`${use ? ` · use \`${use.id}\`` : ""} on \`${lease.hostId}\`` },
      { label: "Preferred host", value: `\`${prefer}\` had ${spare} free heavy slot${spare === 1 ? "" : "s"}` }], hint: FIX[reason] }, threadId);
  };
  const findUse = (useId: string) => {
    for (const lease of state.leases) { const use = lease.uses?.find(u => u.id === useId); if (use) return { lease, use }; }
    return undefined;
  };
  /** No command can be running on the machine but this use's: no plain lease, and every other use still waits for its own clock check. */
  const canStep = (hostId: string, useId: string) => state.leases.filter(l => l.hostId === hostId && l.pool === "heavy")
    .every(l => l.autoRelease && (l.uses ?? []).every(u => u.id === useId || u.clock === "pending"));
  const ms = (range?: [number, number]) => range ? range.map(us => `${us >= 0 ? "+" : ""}${(us / 1000).toFixed(1)}`).join("..") + " ms" : "";
  const clockAudit = (hostId: string, threadId: string, useId: string, record: ClockRecord, hint?: string) => {
    const lease = state.leases.find(l => l.uses?.some(u => u.id === useId)) ?? state.leases.find(l => l.id === state.hosts[hostId]?.clockHold?.leaseId);
    audit("clock-resync", { hostId, pool: "heavy", threadId, useId, ...(lease ? { leaseId: lease.id, requestId: lease.requestId } : {}), clock: record });
    const skew = [ms(record.beforeUs), ms(record.afterUs)].filter(Boolean).join(" → ");
    if (QUIET_CLOCK.has(record.result)) return; // counted in the daily digest instead
    observer(hostId, "clock-resync", { title: `Docker clock check on ${hostId}: ${record.result}`, lines: [...(lease ? [{ value: lease.job }] : []), { label: "Thread", value: `\`${threadId}\`` },
      { label: "Result", value: `${record.result}${record.stepState && record.stepState !== "none" ? ` · step ${record.stepState}` : ""}` }, ...(skew ? [{ label: "Skew", value: skew }] : []),
      ...(record.detail ? [{ label: "Detail", value: record.detail }] : []), ...(record.token ? [{ label: "Token", value: `\`${record.token}\`` }] : [])], ...(hint ? { hint } : {}) }, threadId);
  };
  /** A step whose end nobody confirmed: the machine takes only clock-check runs until one closes the token in the VM. */
  const unconfirm = (hostId: string, detail: string) => {
    const hold = state.hosts[hostId].clockHold!;
    hold.state = "unconfirmed";
    clockAudit(hostId, hold.threadId, hold.useId, { result: "unconfirmed", token: hold.token, detail },
      `New heavy work skips \`${hostId}\` until a \`slots-run --check-docker-clock\` run closes token \`${hold.token}\` in its VM. If that VM is gone, check by hand, then \`bb slots clock release --host ${hostId} --reason "…"\`.`);
  };
  /** What keeps a request off one candidate besides its capacity and machine check, or null. */
  const held = (request: State["requests"][number], hostId: string, device: string | undefined): [DenyReason, SlotsError["code"], string] | null => {
    const { pool } = request;
    if (request.targetOriginHostId && pool === "heavy" && diskHeld(state.hosts[hostId])) return ["capacity", "capacity", "Disk space low on host"];
    if (request.targetOriginHostId && !targetAvailable(hostId)) return ["capacity", "capacity", "Selected host is unavailable"];
    if (pool === "heavy" && state.leases.some(lease => same(lease, hostId, pool, device) &&
      ownedOrHeld(lease, request.threadId) && (request.targetOriginHostId || optedIn(lease)))) return ["capacity", "capacity", "Thread already has a heavy slot on this host"];
    if (scope && !scope.has(hostId)) return ["gate_closed", "gate-closed", "Waiting for the machine check of that machine"];
    const machine = pool === "local-model" ? modelHost(hostId, device, ctx.settings) : hostId;
    if (pool === "heavy" && blockedDevice(state, hostId, ctx.settings)) return ["capacity", "capacity", "Local model queued on this machine"];
    if (pool === "local-model" && machine && heavyDrain(state, machine, ctx.settings)) return ["heavy_drain", "capacity", "Waiting for heavy jobs to finish"];
    if (pool === "heavy" && dockerHeld(state.hosts[hostId])) return ["capacity", "capacity", "Docker health hold"];
    if (pool === "heavy" && diskHeld(state.hosts[hostId])) return ["capacity", "capacity", "Disk space low on host"];
    if (pool === "heavy" && clockHeld(state.hosts[hostId], request, hostId)) return ["capacity", "capacity", "Docker clock check in progress"];
    return null;
  };
  /** Whether a queued heavy run could take a slot of `hostId` but for the machine check. */
  const couldTake = (request: State["requests"][number], hostId: string) => request.pool === "heavy" &&
    settingsFor(ctx.settings, request.hostId).grantMode === "auto" && candidates(request).some(c => c.hostId === hostId && !held(request, hostId, c.device)) &&
    state.leases.filter(l => same(l, hostId, "heavy", undefined)).length < capacityFor(state, hostId, "heavy", ctx.settings, undefined, ctx.now, freshShortAway(hostId));
  /** The short rule on a machine: not while a local model lowers its capacity. */
  const shortRule = (request: State["requests"][number], hostId: string) => isShort(request, ctx.settings, hostId) &&
    capacityFor(state, hostId, "heavy", ctx.settings, undefined, ctx.now) >= settingsFor(ctx.settings, hostId).capacities.heavy;
  /** Short runs leave one slot to the others. */
  const shortCapped = (request: State["requests"][number], hostId: string) => shortRule(request, hostId) &&
    state.leases.filter(l => same(l, hostId, "heavy", undefined) && runsShort(l, ctx.now)).length >= capacityFor(state, hostId, "heavy", ctx.settings, undefined, ctx.now, freshShortAway(hostId)) - 1;
  /** An urgent long run queued ahead of this one, waiting only for the machine check: a short run does not jump it. */
  const urgentAhead = (request: State["requests"][number], hostId: string) => {
    const queue = sorted(state, ctx.settings);
    return queue.slice(0, queue.findIndex(r => r.id === request.id)).some(r => r.priority === "urgent" && !isShort(r, ctx.settings, hostId) && couldTake(r, hostId));
  };
  /** The queue ranks a run by its own machine, a slot goes by the rank on the machine that has it: the two differ only between machines with and without the short rule. */
  const outranked = (request: State["requests"][number], hostId: string) => {
    const here = sorted(state, ctx.settings, hostId), queue = sorted(state, ctx.settings);
    return here.slice(0, here.indexOf(request)).some(r => queue.indexOf(r) > queue.indexOf(request) && couldTake(r, hostId) && !shortCapped(r, hostId));
  };
  /** `shortOnly` is the arrival attempt of a short run: it starts without the pause or not at all. */
  const grant = (requestId: string, manual: boolean, shortOnly = false): Result<Lease> | { ok: false; error: SlotsError; reason: DenyReason } => {
    const request = state.requests.find(r => r.id === requestId);
    if (!request) return { ok: false, error: { code: "not-found", message: "Request not found" } };
    const { pool } = request;
    let failure: SlotsError | null = null, why: DenyReason = "capacity";
    const deny = (reason: DenyReason, code: SlotsError["code"], message: string, readings?: SlotsError["readings"]) => { failure = { code, message, ...(readings ? { readings } : {}) }; why = reason; };
    let hostId = request.hostId, device: string | undefined, index = 0, aboveBase = false, skipped = false;
    // An unpinned local-model request takes the first free registered device, then this Mac; a spilled heavy one its own host, then other machines.
    const options = candidates(request);
    if (!options.length) deny("capacity", "capacity", "No connected machine lists the required tools");
    for ({ hostId, device } of options) {
      const hold = held(request, hostId, device);
      if (hold) { deny(...hold); continue; }
      if (!manual && pool === "heavy" && outranked(request, hostId)) { deny("capacity", "capacity", "Waiting behind a run ranked first on this machine"); continue; }
      const gate = host(hostId).gate;
      const capacity = capacityFor(state, hostId, pool, ctx.settings, device, ctx.now);
      // A manual grant ignores the short rule.
      const short = !manual && shortRule(request, hostId);
      // A short start skips the pause between grants, unless that would jump an urgent long run.
      const skip = short && !urgentAhead(request, hostId);
      if (shortOnly && !skip) { deny("gate_closed", "gate-closed", "Waiting for a scheduling pass"); continue; }
      const check = machineCheck(gate, ctx.settings, request, hostId, device, manual, ctx.now, skip ? freshShortAway(hostId) : freshAway(hostId), skip);
      if (check === "stale") { deny("gate_closed", "gate-closed", "Selected host is waiting for a fresh machine check"); continue; }
      if (check === "closed") { deny("gate_closed", "gate-closed", "Host gate is closed", gate.latest ?? undefined); continue; }
      const leases = state.leases.filter(l => same(l, hostId, pool, device));
      if (short && shortCapped(request, hostId)) {
        deny("capacity", "capacity", "Short runs hold all but one slot"); continue;
      }
      skipped = skip;
      index = 0;
      while (leases.some(l => l.slotIndex === index)) index++;
      if (leases.length < capacity && index < capacity) { failure = null; break; }
      // Owner away: only the tick's pass grants above the base value, one slot per machine, re-checking the sample age now.
      if (input.type === "tick" && pool === "heavy" && !extra.has(hostId) && freshAway(hostId)) {
        const away = capacityFor(state, hostId, pool, ctx.settings, device, ctx.now, true);
        if (leases.length < away) { extra.add(hostId); aboveBase = true; failure = null; break; }
      }
      deny("capacity", "capacity", "Pool is at capacity");
    }
    if (failure) return { ok: false, error: failure, reason: why };
    const originHostId = request.targetOriginHostId ?? request.hostId;
    const lease: Lease = { id: `lease-${state.nextId++}`, requestId, hostId, pool, slotIndex: index,
      ownerThreadId: request.threadId, holderThreadId: request.threadId, job: request.job, estMs: request.estMs,
      grantedAt: ctx.now, lastHeartbeatAt: ctx.now, expiresAt: 0, warnedAt: null,
      uses: request.uses ?? [], autoRelease: request.autoRelease ?? false, graceUntil: request.graceUntil ?? null, ...(device === undefined ? {} : { device }), ...(hostId === originHostId ? {} : { homeHostId: originHostId }), ...(request.targetOriginHostId ? { explicitHost: true } : {}), ...(aboveBase ? { away: true } : {}), ...(isShort(request, ctx.settings, hostId) ? { short: true } : {}) };
    refresh(lease);
    // Per run: the preferred host first, then the use's own local reason, then an auto run kept local by another run of the request, then why the preferred host was not taken.
    const auto = request.place === "auto" || !!request.spill;
    const reasonOf = (use?: Use): PlaceReason => hostId === prefer ? "preferred" : use?.why ?? (use && !auto ? "held-lease" : auto ? preferBlock(request.needs) ?? "prefer-busy" : "direct");
    if (pool === "heavy") {
      Object.assign(lease, { placement: hostId === originHostId ? "local" : "remote", placeReason: reasonOf(lease.autoRelease ? lease.uses?.[0] : undefined), ...(prefer ? { preferHost: prefer } : {}) });
      for (const use of lease.uses ?? []) use.placeReason = reasonOf(use);
    }
    state.leases.push(lease);
    if (pool === "heavy" || pool === "service") host(hostId).lastDockerLeaseGrant = state.nextId;
    state.requests = state.requests.filter(r => r.id !== requestId);
    if (device === undefined && pool !== "service" && !skipped && !gateless(hostId)) reset(hostId); // a grant on another device or machine, or a short start, leaves this Mac's streak alone
    audit("grant", { ...fields(lease), manual, ...(lease.placement ? { placement: lease.placement, placeReason: lease.placeReason, ...(prefer ? { preferHost: prefer } : {}) } : {}) });
    // A plain request is a run of its own, and so is each use that joined it; an acquire lease whose waiters all detached has no run yet (its waiter's return is the run).
    if (pool === "heavy") for (const use of [...(lease.autoRelease ? [] : [undefined]), ...(lease.uses ?? [])]) recordPlace(lease, use?.placeReason ?? lease.placeReason!, request.needs, use, use ? use.projectId : request.projectId);
    const message: NotificationMessage = { title: "Slot granted", lines: [{ value: lease.job }, { label: "Lease", value: `\`${lease.id}\` · ${slotName(lease)} slot ${index}` }], hint: pool === "service" ? `Reserve its port with \`bb slots port\`; release with \`bb slots release ${lease.id}\` when the server stops.` : `Run heavy commands through \`slots-run\` (\`bb slots wrapper\`); release with \`bb slots release ${lease.id}\`.` };
    // A live use means a waiter (slots-run, acquire RPC) already sees the grant; a message would only cost a turn.
    if (!lease.uses?.length) notify(lease.holderThreadId, "grant", message);
    observer(hostId, "grant", message, lease.holderThreadId);
    return { ok: true, data: lease };
  };
  /** A new short run does not wait for a scheduling pass: the queued short runs are tried at once, in order. */
  const arrive = (request: State["requests"][number]) => {
    const short = (r: State["requests"][number]) => isShort(r, ctx.settings, r.hostId) && settingsFor(ctx.settings, r.hostId).grantMode === "auto";
    if (short(request)) for (const queued of sorted(state, ctx.settings).filter(short)) grant(queued.id, false, true);
  };
  const schedule = () => {
    for (const request of sorted(state, ctx.settings).sort((a, b) => Number(a.pool === "heavy") - Number(b.pool === "heavy"))) {
      if (settingsFor(ctx.settings, request.hostId).grantMode === "auto") grant(request.id, false);
    }
  };
  /** `name (id)` when the machine has a display name, else the id; the label both disk notices use. */
  const diskLabel = (hostId: string) => { const name = ctx.hostNames?.[hostId]; return name ? `${name} (\`${hostId}\`)` : `\`${hostId}\``; };
  /**
   * One machine's disk reading, counted once: only a reading strictly newer than the last accepted one, not in the future and (for another
   * machine) no older than a probe reading stays valid, changes anything. A missing reading never sets or lifts a hold. Schedules nothing:
   * the caller schedules once after every change of the same probe.
   */
  const applyDisk = (hostId: string, bytes: number | null | undefined, at: number) => {
    if (bytes === null || bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(at) || at < 0 || at > ctx.now) return;
    if (hostId !== ctx.settings.primaryHostId && ctx.now - at > REMOTE_READING_MS) return;
    const h = host(hostId);
    if (h.diskAt !== undefined && at <= h.diskAt) return;
    h.diskAt = at; h.diskFreeBytes = bytes;
    const settings = settingsFor(ctx.settings, hostId), limit = diskMinBytes(settings);
    if (limit <= 0) return;
    const label = diskLabel(hostId), numbers = `${gb(bytes)} GB free, minimum ${gb(limit)} GB`;
    if (bytes < limit) {
      const first = !h.diskHold;
      h.diskHold = { since: h.diskHold?.since ?? at, freeBytes: bytes, at, okSamples: 0 };
      if (!first) return;
      audit("disk-hold", { hostId, reason: `disk ${numbers}`, bytes });
      observer(hostId, "gate-hold", { title: "Disk space low", lines: [{ value: `${label} has ${numbers}. New heavy work skips it until space is freed.` }, { label: "Host", value: label }, { label: "Free", value: `${gb(bytes)} GB` }, { label: "Minimum", value: `${gb(limit)} GB` }] });
      return;
    }
    if (!h.diskHold) return;
    h.diskHold.freeBytes = bytes; h.diskHold.at = at; h.diskHold.okSamples++;
    if (h.diskHold.okSamples < settings.gateSamples) return;
    delete h.diskHold;
    audit("disk-clear", { hostId, reason: `disk ${numbers}`, bytes });
    observer(hostId, "gate-hold", { title: "Disk space recovered", lines: [{ value: `${label} has ${numbers}. Only the disk condition ended; load and memory still decide whether the machine takes work.` }, { label: "Host", value: label }, { label: "Free", value: `${gb(bytes)} GB` }, { label: "Minimum", value: `${gb(limit)} GB` }] });
  };
  const release = (threadId: string, leaseId?: string, reason = "released", ended = false, quiet = false) => {
    const result = { released: [] as string[], returned: [] as string[], canceled: [] as string[] };
    for (const l of [...state.leases]) {
      if (leaseId !== undefined && l.id !== leaseId) continue;
      if (l.ownerThreadId === threadId) { free(l, "release", reason, reason === "released" ? threadId : null); result.released.push(l.id); }
      else if (l.holderThreadId === threadId) {
        for (const use of l.uses ?? []) audit("use-dropped", { ...fields(l), reason: use.id });
        l.uses = []; l.holderThreadId = l.ownerThreadId; refresh(l);
        audit("transfer", { ...fields(l), reason: "returned-to-owner" });
        const message: NotificationMessage = { title: "Slot returned to you", lines: [{ value: l.job }, { label: "Lease", value: `\`${l.id}\` · ${slotName(l)} slot ${l.slotIndex}` }] };
        // A local-model thread has nothing to do with the notice, and reading it costs a full model turn; the owner hears from its child's report.
        if (l.pool !== "local-model") notify(l.ownerThreadId, "transfer", message);
        observer(l.hostId, "transfer", message, l.ownerThreadId);
        result.returned.push(l.id);
      }
    }
    if (ended || leaseId === undefined || leaseId.startsWith("req-")) state.requests = state.requests.filter(r => {
      if (r.threadId !== threadId || (leaseId !== undefined && r.id !== leaseId)) return true;
      result.canceled.push(r.id);
      audit("release", { hostId: r.hostId, pool: r.pool, threadId, requestId: r.id, reason });
      if (!quiet) observer(r.hostId, "release", { title: "Slot released", lines: [{ value: r.job }, { label: "Request", value: `\`${r.id}\` · ${r.pool}` }, { label: "Thread", value: `\`${threadId}\`` }, ...(reason === "released" ? [] : [{ label: "Reason", value: `\`${reason}\`` }])] });
      return false;
    });
    return result;
  };
  switch (input.type) {
    case "inputEvent": audit("input", { hostId: input.hostId, ...input.event }); break;
    case "wrapperRefused":
      audit("wrapper-refused", { hostId: input.hostId, threadId: input.threadId, reason: input.reason });
      break;
    case "dockerHealth": {
      const current = host(input.hostId);
      const wasHeld = dockerHeld(current);
      if (input.health) current.dockerHealth = input.health;
      else delete current.dockerHealth;
      if (input.event) audit("docker-health", { hostId: input.hostId, reason: input.reason, dockerHealth: input.event });
      if (wasHeld && !dockerHeld(current)) schedule();
      break;
    }
    case "usage": {
      if (![input.startAt, input.endAt].every(n => Number.isSafeInteger(n) && n >= 0) || !Number.isFinite(input.unknownCores) || input.unknownCores < 0 || input.subjects.some(s => !text(s.key) || !s.threadIds.length || s.threadIds.some(t => !text(t)) || !Number.isFinite(s.cores) || s.cores < 0)) return fail("invalid-input", "Invalid usage");
      for (const alert of updateWatch(host(input.hostId), state.leases, input, ctx)) {
        audit(alert.reason, { hostId: input.hostId, reason: [alert.message.title, ...alert.message.lines.map(line => line.value), alert.message.hint].filter(Boolean).join("; ") });
        const recipients = alert.reason === "unleased-load" && alert.subject.threadIds.length === 1 ? [...alert.subject.threadIds] : [];
        const config = settingsFor(ctx.settings, input.hostId);
        const route = observerRecipient(config, alert.reason);
        const watch = { hostId: input.hostId, subject: alert.subject, holderThreadId: alert.holderThreadId };
        for (const threadId of recipients) effects.push({ type: "notify", threadId, reason: alert.reason, ...alert.message, watch });
        if (route && !recipients.includes(route.threadId)) effects.push({ type: "notify", threadId: route.threadId, reason: alert.reason, ...alert.message, watch, observer: { event: alert.reason, via: route.via, hostId: input.hostId } });
      }
      break;
    }
    case "request": {
      if (!text(input.job) || !Number.isSafeInteger(input.estMs) || input.estMs <= 0 ||
          !Number.isSafeInteger(ctx.now + input.estMs + 900_000) ||
          (input.priority !== undefined && !priority(input.priority))) return fail("invalid-input", "Job, positive estimate and valid priority required, e.g. --job \"full test suite\" --est 20m");
      const estCap = settingsFor(ctx.settings, input.hostId).maxEstimateMs;
      if (input.estMs > estCap) return fail("invalid-input", `Estimate ${minutes(input.estMs)} is above the ${minutes(estCap)} ceiling. Pass a realistic estimate with a unit, e.g. --est 45m or --est 2h (a bare --est number means minutes; the tool's estMs is milliseconds). Heartbeats keep a longer job's lease alive.`);
      const deviceError = checkDevice(input.hostId, input.pool, input.device);
      if (deviceError) return fail("invalid-input", deviceError);
      // An off pool takes no call at all, a holder's included; its lease still renews through heartbeat, heartbeatUse and port.
      if (serviceOff(input.hostId, input.pool)) return fail("capacity", SERVICE_OFF);
      host(input.hostId);
      const lease = state.leases.find(l => serves(l, input.hostId, input.pool, input.device) &&
        (l.holderThreadId === input.threadId || l.ownerThreadId === input.threadId));
      heartbeat(input.threadId);
      if (lease) { data = { kind: "leased", lease }; break; }
      const existing = state.requests.find(r => r.hostId === input.hostId && r.pool === input.pool && r.device === input.device && r.threadId === input.threadId && !r.targetOriginHostId);
      if (existing) { data = { kind: "queued", request: existing }; break; }
      const request = { id: `req-${state.nextId++}`, hostId: input.hostId, pool: input.pool,
        threadId: input.threadId, job: input.job, estMs: input.estMs, priority: input.priority ?? "normal", createdAt: ctx.now, ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.device === undefined ? {} : { device: input.device }) };
      state.requests.push(request);
      audit("request", { hostId: request.hostId, pool: request.pool, threadId: request.threadId, requestId: request.id });
      if (request.pool !== "heavy" || gateless(request.hostId)) schedule();
      else arrive(request);
      const granted = state.leases.find(l => l.requestId === request.id);
      data = granted ? { kind: "leased", lease: granted } : { kind: "queued", request }; break;
    }
    case "acquire": {
      if (!text(input.job) || !Number.isSafeInteger(input.estMs) || input.estMs <= 0 ||
          !Number.isSafeInteger(ctx.now + input.estMs + 900_000) ||
          (input.priority !== undefined && !priority(input.priority))) return fail("invalid-input", "Job, positive estimate and valid priority required, e.g. --job \"full test suite\" --est 20m");
      const target = input.targetHostId;
      const requestedHost = target ?? input.hostId;
      if (target !== undefined && (!text(target) || input.pool !== "heavy" ||
        target !== ctx.settings.primaryHostId && !Object.hasOwn(ctx.settings.hosts, target) ||
        [input.place, input.spill, input.localReason, input.why, input.retryOf].some(value => value !== undefined))) {
        return fail("invalid-input", "Explicit targets require a configured heavy host without placement overrides");
      }
      const estCap = settingsFor(ctx.settings, requestedHost).maxEstimateMs;
      if (input.estMs > estCap) return fail("invalid-input", `Estimate ${minutes(input.estMs)} is above the ${minutes(estCap)} ceiling. Pass a realistic estimate with a unit, e.g. --est 45m or --est 2h (a bare --est number means minutes; the tool's estMs is milliseconds). Heartbeats keep a longer job's lease alive.`);
      if (input.spill && input.pool !== "heavy") return fail("invalid-input", "--spill applies only to heavy work; local-model already picks a device");
      const deviceError = checkDevice(input.hostId, input.pool, input.device);
      if (deviceError) return fail("invalid-input", deviceError);
      if (serviceOff(input.hostId, input.pool)) return fail("capacity", SERVICE_OFF);
      const lease = state.leases.find(l => (target ? same(l, target, input.pool, undefined) : serves(l, input.hostId, input.pool, input.device)) && ownedOrHeld(l, input.threadId));
      if (lease && lease.holderThreadId !== input.threadId) return fail("transferred", "Lease is held by another thread");
      const place = input.place === "auto" || input.spill ? "auto" : "local";
      let request = state.requests.find(r => r.hostId === requestedHost && r.pool === input.pool && r.device === input.device && r.threadId === input.threadId && Boolean(r.targetOriginHostId) === Boolean(target));
      const joined = request && (request.place === "local" || (!request.place && !request.spill)) ? "local" : place;
      const needs = [...new Set([...(request?.needs ?? []), ...(input.needs ?? [])])];
      // A run no machine of its placement lists the tools for would stay queued for good.
      const lacks = input.pool === "heavy" ? missingTools(ctx, { hostId: requestedHost, place: joined, needs, ...(target ? { targetOriginHostId: input.hostId } : {}) }) : null;
      if (lacks) return fail("invalid-input", lacks);
      if (lease && input.pool === "heavy" && (state.hosts[lease.hostId]?.clockHold || dockerHeld(state.hosts[lease.hostId]) || diskHeld(state.hosts[lease.hostId]))) { data = { kind: "busy" }; break; }
      if (lease && ((target ? !targetAvailable(target) : lease.hostId !== input.hostId && place === "local") || (input.pool === "heavy" && !listsTools(ctx.settings, lease.hostId, input.needs)))) { data = { kind: "busy" }; break; }
      if (request && input.pool === "heavy") {
        request.place = joined;
        request.spill = joined === "auto";
        request.needs = needs;
        if (input.clockCheck) request.clockCheck = true;
      }
      if (!lease && !request) {
        request = { id: `req-${state.nextId++}`, hostId: requestedHost, pool: input.pool, threadId: input.threadId,
          ...(target ? { targetOriginHostId: input.hostId } : {}), job: input.job, estMs: input.estMs, priority: input.priority ?? "normal", createdAt: ctx.now, autoRelease: true, ...(input.projectId ? { projectId: input.projectId } : {}), ...(input.device === undefined ? {} : { device: input.device }), ...(input.pool === "heavy" ? { place, needs: input.needs ?? [], ...(input.clockCheck ? { clockCheck: true } : {}) } : {}) };
        state.requests.push(request);
        audit("request", { hostId: request.hostId, pool: request.pool, threadId: request.threadId, requestId: request.id });
      }
      if (input.placementWarning) audit("local-override-ignored", {
        hostId: input.hostId, pool: input.pool, threadId: input.threadId, reason: input.placementWarning,
        ...(request ? { requestId: request.id } : {}),
      });
      const booking = lease ?? request!;
      const why = input.pool === "heavy" && place === "local" ? input.why ?? "direct" : undefined;
      const use: Use = { id: `use-${state.nextId++}`, threadId: input.threadId, startedAt: ctx.now, estMs: input.estMs,
        expiresAt: ctx.now + settingsFor(ctx.settings, requestedHost).heartbeatIntervalMs, ...(target ? { job: input.job } : {}), ...(why ? { why } : {}), ...(input.pool === "heavy" && input.retryOf ? { retryOf: input.retryOf } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.localReason ? { localReason: input.localReason } : {}),
        ...(input.commandName ? { commandName: input.commandName } : {}),
        ...(input.trigger ? { trigger: input.trigger } : {}), ...(input.pathClass ? { pathClass: input.pathClass } : {}),
        ...(input.gitRootLookup ? { gitRootLookup: input.gitRootLookup } : {}),
        ...(input.localReasonStatus ? { localReasonStatus: input.localReasonStatus } : {}) };
      (booking.uses ??= []).push(use); booking.graceUntil = null;
      if (!lease) {
        if (booking.pool !== "heavy" || request!.place === "auto" || request!.spill || gateless(booking.hostId)) schedule();
        else arrive(request!);
        const granted = state.leases.find(l => l.requestId === booking.id);
        if (granted) { data = { kind: "leased", lease: granted, useId: use.id }; break; }
      }
      if (lease) {
        refresh(lease); lease.expiresAt = Math.max(lease.expiresAt, use.expiresAt);
        if (lease.pool === "heavy") { use.placeReason = lease.hostId === prefer ? "preferred" : use.why ?? "held-lease"; recordPlace(lease, use.placeReason, input.needs, use, use.projectId); }
        data = { kind: "leased", lease, useId: use.id };
      }
      else data = { kind: "queued", request: request!, useId: use.id };
      break;
    }
    case "done": case "detach": case "heartbeatUse": {
      const target = [...state.leases, ...state.requests].find(item => item.uses?.some(use => use.id === input.useId));
      if (!target) return fail("not-found", "Use not found; it may have expired. Start a new one with `bb slots acquire`");
      const use = target.uses!.find(use => use.id === input.useId)!;
      if (use.threadId !== input.threadId) return fail("forbidden", "Use belongs to another thread; finish only uses your thread started");
      const lease = "holderThreadId" in target ? target : undefined;
      if (input.type === "heartbeatUse") {
        use.expiresAt = ctx.now + settingsFor(ctx.settings, target.hostId).heartbeatIntervalMs;
        if (lease) { refresh(lease); lease.expiresAt = Math.max(lease.expiresAt, use.expiresAt); }
        data = lease ? { kind: "leased", lease, useId: use.id } : { kind: "queued", request: target as import("../contract.js").SlotRequest, useId: use.id };
      } else if (input.type === "detach" && lease) data = { kind: "leased", lease, useId: use.id };
      else {
        target.uses = target.uses!.filter(u => u.id !== use.id);
        if (target.autoRelease && !target.uses.length) {
          if (input.type === "detach") target.graceUntil = ctx.now + settingsFor(ctx.settings, target.hostId).heartbeatIntervalMs;
          else if (lease && lease.pool === "local-model") lease.graceUntil = ctx.now + LOCAL_MODEL_GRACE_MS;
          else if (lease) free(lease, "release", "last use completed", input.threadId);
          else release(input.threadId, target.id, "last use completed");
        }
        if (input.type === "detach") data = { kind: "queued", position: sorted(state, ctx.settings).filter(r => same(r, target.hostId, target.pool, group(target))).findIndex(r => r.id === target.id) + 1 };
      }
      break;
    }
    case "gateSample": {
      const gate = host(input.hostId).gate;
      if (!Number.isFinite(input.memFreePct) || input.memFreePct < 0 || input.memFreePct > 100 ||
          !Number.isFinite(input.load1) || input.load1 < 0 || !Number.isSafeInteger(input.at) || input.at < 0 ||
          input.at > ctx.now || (gate.latest && input.at < gate.latest.at)) return fail("invalid-input", "Invalid or out-of-order gate readings");
      const settings = settingsFor(ctx.settings, input.hostId);
      applyDisk(input.hostId, input.diskFreeBytes, input.diskAt ?? input.at); // first, so this sample's grants see the hold it sets or lifts
      const readings = { memFreePct: input.memFreePct, load1: input.load1, at: input.at };
      // The away load limit applies only with this tick's away reading for the machine.
      const passed = input.memFreePct >= settings.memFreeMinPct && input.load1 < (ctx.away && Object.hasOwn(ctx.away.samples, input.hostId) ? settings.loadMaxAway ?? settings.loadMax : settings.loadMax);
      gate.latest = { ...readings, passed };
      audit("gate", { hostId: input.hostId, readings });
      // `streak` counts only samples under the normal limit; `awayStreak` those under the limit in force (the away one with this tick's away reading), so an away pass never counts toward the normal gate.
      if (!(input.memFreePct >= settings.memFreeMinPct && input.load1 < settings.loadMax)) gate.streak = 0;
      if (!passed) reset(input.hostId);
      // Sampler ticks land a few ms early; a strict interval would skip every other reading.
      else if (gate.lastCountedAt === null || input.at - gate.lastCountedAt >= settings.gateIntervalMs * 0.9) {
        gate.awayStreak = Math.min(gate.awayStreak + 1, settings.gateSamples);
        if (input.memFreePct >= settings.memFreeMinPct && input.load1 < settings.loadMax) gate.streak = Math.min(gate.streak + 1, settings.gateSamples);
        gate.lastCountedAt = input.at;
      }
      if (!input.defer) schedule(); // a local-model request needs only memory, so try even when the full gate failed
      data = { passed, open: gateOpen(gate, settings), gate }; break;
    }
    case "diskSample": {
      if (!Number.isSafeInteger(input.diskFreeBytes) || input.diskFreeBytes < 0 || !Number.isSafeInteger(input.at) || input.at < 0 || input.at > ctx.now) return fail("invalid-input", "Invalid disk reading");
      applyDisk(input.hostId, input.diskFreeBytes, input.at);
      if (!input.defer) schedule();
      break;
    }
    case "diskClear": {
      const h = state.hosts[input.hostId];
      if (h?.diskHold) { delete h.diskHold; audit("disk-clear", { hostId: input.hostId, reason: "disk threshold is off" }); schedule(); }
      break;
    }
    case "diskReclaim": {
      if (!Number.isSafeInteger(input.removed) || input.removed < 0 || !Number.isSafeInteger(input.freedBytes) || input.freedBytes < 0) return fail("invalid-input", "Invalid reclaim result");
      // Both readings come only from a reclaim that cleared the Go cache of Slots.
      const { freeBefore, freeAfter } = input, cleared = freeBefore !== undefined && freeAfter !== undefined;
      const space = cleared ? ` (${gb(freeBefore)} GB free before, ${gb(freeAfter)} GB after)` : "";
      audit("disk-reclaim", { hostId: input.hostId, outcome: input.result, files: input.removed, bytes: input.freedBytes, reason: `reclaim ${input.result}: ${cleared ? "Go build cache cleared, " : ""}${input.removed} mirror(s) removed, ${gb(input.freedBytes)} GB freed${space}` });
      break;
    }
    case "gate": {
      heartbeat(input.threadId);
      const gate = host(input.hostId).gate;
      data = { passed: gate.latest?.passed ?? false, open: gateOpen(gate, settingsFor(ctx.settings, input.hostId)), gate }; break;
    }
    case "heartbeat": heartbeat(input.threadId); data = { leases: state.leases.filter(l => keeps(l, input.threadId)) }; break;
    case "release": {
      if (input.leaseId !== undefined) {
        // A request id also names the lease it was granted as.
        const lease = state.leases.find(l => l.id === input.leaseId || l.requestId === input.leaseId);
        const request = state.requests.find(r => r.id === input.leaseId);
        if (!lease && !request) return fail("not-found", "Lease or request not found; list your leases and requests with `bb slots status`");
        if (request && request.threadId !== input.threadId) return fail("forbidden", "Request belongs to another thread; only the thread that queued it can cancel it");
        if (lease && lease.ownerThreadId !== input.threadId && lease.holderThreadId !== input.threadId) return fail("forbidden", "Lease is held by another thread; release only your own leases (see `bb slots status`)");
      } else if (!input.all) {
        // A bare release must not quietly free more than the caller meant.
        const mine = [...state.leases.filter(l => l.ownerThreadId === input.threadId || l.holderThreadId === input.threadId).map(l => l.id),
          ...state.requests.filter(r => r.threadId === input.threadId).map(r => r.id)];
        if (mine.length > 1) return fail("invalid-input", `Your thread has ${mine.length} leases or requests (${mine.join(", ")}). Release one with \`bb slots release <id>\`, or all of them with \`bb slots release --all\``);
      }
      data = release(input.threadId, state.leases.find(l => l.requestId === input.leaseId)?.id ?? input.leaseId); break;
    }
    case "threadEnded": data = release(input.threadId, undefined, input.reason, true); break;
    case "transfer": {
      if (!text(input.toThreadId) || input.toThreadId === input.threadId) return fail("invalid-input", "Transfer needs a different target thread: --to <child-thread-id>");
      const owned = state.leases.filter(l => l.ownerThreadId === input.threadId && (input.leaseId === undefined || l.id === input.leaseId));
      if (owned.length !== 1) return fail(owned.length ? "invalid-input" : "forbidden", owned.length ? "You own several leases; pass --lease <id> (see `bb slots status`)" : "You own no lease to transfer; only the lease owner can transfer it");
      if (!input.isChild) return fail("forbidden", "Target must be a child thread you spawned; transfer only to your own children");
      const lease = owned[0];
      if (lease.uses?.length || lease.graceUntil != null) return fail("in-use", "Lease has active uses or grace; transfer after its slots-run or acquire uses finish");
      if (state.leases.some(l => l.id !== lease.id && l.pool === lease.pool && ownedOrHeld(l, input.toThreadId) &&
          (home(l) === home(lease) || l.hostId === lease.hostId && (optedIn(l) || optedIn(lease)))) ||
          state.requests.some(r => r.hostId === home(lease) && r.pool === lease.pool && r.threadId === input.toThreadId)) return fail("invalid-input", "Target already has an open request or lease in this pool; the child can use its own slot instead");
      lease.holderThreadId = input.toThreadId; refresh(lease);
      audit("transfer", { ...fields(lease), reason: `from ${input.threadId}` });
      const message: NotificationMessage = { title: "Slot transferred to you", lines: [{ value: lease.job }, { label: "Lease", value: `\`${lease.id}\` · ${slotName(lease)} slot ${lease.slotIndex}` }], hint: `Run heavy commands through \`slots-run\` (\`bb slots wrapper\`); release with \`bb slots release ${lease.id}\`.` };
      // A transferred local-model lease only marks the child as the GPU user; the child has nothing to do with the notice, and reading it costs a full model turn.
      if (lease.pool !== "local-model") notify(lease.holderThreadId, "transfer", message);
      observer(lease.hostId, "transfer", message, lease.holderThreadId);
      data = lease; break;
    }
    case "portLease": {
      if (!state.leases.some(l => l.hostId === input.hostId && l.holderThreadId === input.threadId)) return fail("forbidden", "Port requires a lease held by your thread; get one first with slots-run or `bb slots request --wait` (`--pool service` for a long-lived server)");
      heartbeat(input.threadId);
      const existing = state.ports.find(p => p.hostId === input.hostId && p.threadId === input.threadId);
      if (existing) { data = existing; break; }
      const range = settingsFor(ctx.settings, input.hostId).portRange;
      if (!Number.isSafeInteger(input.port) || input.port < range.from || input.port > range.to) return fail("invalid-input", "Port outside configured range");
      if (state.ports.some(p => p.hostId === input.hostId && p.port === input.port)) return fail("port-in-use", "Port already leased");
      const port = { hostId: input.hostId, threadId: input.threadId, port: input.port, createdAt: ctx.now };
      state.ports.push(port); audit("port", { hostId: input.hostId, threadId: input.threadId, port: input.port });
      data = port; break;
    }
    case "prioritize": {
      if (!priority(input.priority)) return fail("invalid-input", "Unknown priority");
      const request = state.requests.find(r => r.id === input.requestId);
      if (!request) return fail("not-found", "Request not found");
      request.priority = input.priority;
      audit("prioritize", { hostId: request.hostId, pool: request.pool, threadId: request.threadId, requestId: request.id, reason: input.priority });
      data = request; break;
    }
    case "revoke": {
      if (!text(input.reason)) return fail("invalid-input", "Revocation reason required: --reason \"why the lease is taken back\"");
      const lease = state.leases.find(l => l.id === input.leaseId);
      if (!lease) return fail("not-found", "Lease not found");
      free(lease, "revoke", input.reason);
      data = { released: [lease.id], returned: [], canceled: [] }; break;
    }
    case "grant": {
      const result = grant(input.requestId, true);
      if (!result.ok) return fail(result.error.code, result.error.message, result.error.readings);
      data = result.data; break;
    }
    case "setCapacity": {
      if (!Number.isSafeInteger(input.capacity) || input.capacity < 0) return fail("invalid-input", "Capacity must be a nonnegative integer");
      host(input.hostId);
      audit("capacity", { hostId: input.hostId, pool: input.pool, reason: String(input.capacity) });
      observer(input.hostId, "capacity", { title: "Capacity changed", lines: [{ value: `${input.pool} capacity set to ${input.capacity}.` }, { label: "Host", value: `\`${input.hostId}\`` }] });
      data = { capacity: input.capacity }; break;
    }
    case "devices": {
      const next = new Map<string, number>();
      for (const d of input.devices) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(d.name) || d.name === THIS_MAC || !Number.isSafeInteger(d.capacity) || d.capacity < 0 || d.capacity > 100 || next.has(d.name)) return fail("invalid-input", `Invalid or duplicate device ${JSON.stringify(d.name)}: a name is 1–32 letters, digits, '.', '_' or '-', not "${THIS_MAC}"; capacity 0–100`);
        next.set(d.name, d.capacity);
      }
      const h = host(input.hostId), previous = new Map((h.devices ?? []).map(d => [d.name, d.capacity]));
      const changes = [...[...previous.keys()].filter(name => !next.has(name)).map(name => [name, "removed"]),
        ...[...next].filter(([name, capacity]) => previous.get(name) !== capacity).map(([name, capacity]) => [name, `capacity ${capacity}`])];
      const reordered = [...previous.keys()].filter(name => next.has(name)).join() !== [...next.keys()].filter(name => previous.has(name)).join();
      if (changes.length || reordered) {
        h.devices = [...next].map(([name, capacity]) => ({ name, capacity }));
        for (const [device, reason] of changes) audit("capacity", { hostId: input.hostId, pool: "local-model", device, reason });
        if (changes.length) observer(input.hostId, "capacity", { title: "Capacity changed", lines: [...changes.map(([device, reason]) => ({ value: `local-model ${device}: ${reason}.` })), { label: "Host", value: `\`${input.hostId}\`` }] });
        schedule();
      }
      data = { devices: deviceList(state, input.hostId) }; break;
    }
    case "clockBegin": case "clockStep": case "clockEnd": case "clockConfirm": {
      const found = findUse(input.useId);
      if (!found) return fail("not-found", "Use not found or not granted yet; the clock check starts once the use holds a lease");
      if (found.use.threadId !== input.threadId) return fail("forbidden", "Use belongs to another thread");
      if (found.lease.pool !== "heavy") return fail("invalid-input", "The Docker clock check applies only to heavy work");
      const hostId = found.lease.hostId, h = host(hostId), hold = h.clockHold;
      const owned = hold?.useId === input.useId && hold.state !== "unconfirmed";
      if (input.type === "clockBegin") {
        if (!/^[a-z0-9]{24}$/.test(input.token)) return fail("invalid-input", "Invalid clock token");
        // A run that passed its check may be running its command; letting it look pending again would allow a step under it.
        if (found.use.clock === "done") return fail("invalid-input", "This run already passed its clock check and may be running; start a new run for another check");
        found.use.clock = "pending";
        if (hold?.state === "unconfirmed") data = { kind: "confirm", token: hold.token, ...(hold.profile ? { profile: hold.profile } : {}), ...(hold.machineId ? { machineId: hold.machineId } : {}) };
        else if (hold && !owned) data = { kind: "wait" };
        else {
          h.clockHold ??= { useId: input.useId, leaseId: found.lease.id, threadId: input.threadId, token: input.token, state: "probing", since: ctx.now };
          data = { kind: "held", token: h.clockHold.token, canStep: canStep(hostId, input.useId) };
        }
      } else if (input.type === "clockStep") {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(input.profile) || !/^[0-9a-f]{32}$/.test(input.machineId)) return fail("invalid-input", "Invalid Colima profile or machine id");
        if (!owned) data = { kind: "refused", reason: "the clock check is not held by this use" };
        else if (!canStep(hostId, input.useId)) data = { kind: "refused", reason: "another run on this machine may be running" };
        else { Object.assign(hold!, { state: "stepping", profile: input.profile, machineId: input.machineId }); data = { kind: "stepping" }; }
      } else if (input.type === "clockEnd") {
        const range = (r?: [number, number]) => r === undefined || (r.length === 2 && r.every(Number.isSafeInteger) && r[0] <= r[1]);
        if (!(CLOCK_RESULTS.slice(0, 5) as readonly string[]).includes(input.result) || !STEP_STATES.includes(input.stepState) || !range(input.beforeUs) || !range(input.afterUs) ||
            (input.offsetUs !== undefined && !Number.isSafeInteger(input.offsetUs)) || (input.detail?.length ?? 0) > 200) return fail("invalid-input", "Invalid clock check report");
        const passed = input.result === "in-range" || input.result === "synced";
        if (!owned && (passed || input.stepState !== "none")) return fail("invalid-input", "A passing clock check or a clock step needs the clock check held by this use");
        if (owned && hold!.state === "probing" && input.stepState !== "none") return fail("invalid-input", "Report a clock step only after clockStep");
        if (passed) found.use.clock = "done";
        const record: ClockRecord = { result: input.result, stepState: input.stepState, ...(owned && input.stepState !== "none" ? { token: hold!.token } : {}),
          ...(input.beforeUs ? { beforeUs: input.beforeUs } : {}), ...(input.afterUs ? { afterUs: input.afterUs } : {}), ...(input.offsetUs !== undefined ? { offsetUs: input.offsetUs } : {}), ...(input.detail ? { detail: input.detail } : {}) };
        clockAudit(hostId, input.threadId, input.useId, record); // in-range too: its measured range stays matched to the run's useId
        if (owned && input.stepState === "unknown") unconfirm(hostId, "the step's end is unknown and its token could not be closed");
        else if (owned) { delete h.clockHold; schedule(); }
      } else {
        if (hold?.state !== "unconfirmed" || hold.token !== input.token) return fail("invalid-input", "No unconfirmed clock step with this token on this machine");
        delete h.clockHold;
        clockAudit(hostId, input.threadId, input.useId, { result: "confirmed", token: input.token, detail: `closed in the VM by ${input.useId}` });
      }
      break;
    }
    // Read-only readiness: a hypothetical normal-priority acquire on this device runs through the same pass as a real one; the caller discards the state and effects.
    case "localModelProbe": {
      const { hostId, device } = input;
      if (device !== THIS_MAC && !registered(hostId).includes(device)) { data = { ready: false, reason: "unknown_device" }; break; }
      if (settingsFor(ctx.settings, hostId).grantMode !== "auto") { data = { ready: false, reason: "manual_grant" }; break; }
      const id = `req-${state.nextId++}`;
      state.requests.push({ id, hostId, pool: "local-model", threadId: "\0readiness-probe", job: "readiness probe", estMs: 1, priority: "normal", createdAt: ctx.now, device });
      schedule();
      if (state.leases.some(l => l.requestId === id)) { data = { ready: true }; break; }
      const denied = grant(id, false);
      data = denied.ok ? { ready: true } : { ready: false, reason: "reason" in denied ? denied.reason : "capacity" };
      break;
    }
    case "digest": {
      // The first call starts the count; afterwards one digest per 24 h covering everything since the last one (a longer pause too), none for an empty period.
      if (state.lastDigestAt === undefined || ctx.now - state.lastDigestAt >= DAY) {
        const first = state.lastDigestAt === undefined, since = state.lastDigestAt ?? ctx.now;
        state.lastDigestAt = ctx.now;
        if (first) break;
        const summary = placementSummary(input.events, since, ctx.now + 1, voidedRuns(input.events));
        const voided = voidedRuns(input.events);
        const avoidable = input.events.filter(e => isAvoidablePlace(e) && e.at >= since && e.at <= ctx.now && !(e.useId && voided.has(e.useId)));
        const clocks = input.events.filter(e => e.type === "clock-resync" && e.at >= since && e.at <= ctx.now && e.clock && QUIET_CLOCK.has(e.clock.result));
        if (!summary.total && !clocks.length) break;
        const count = <T>(items: T[], key: (item: T) => string) => [...items.reduce((m, item) => m.set(key(item), (m.get(key(item)) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
        const free = avoidable.map(e => e.preferFree ?? 0);
        const lines = [
          { label: "Runs", value: Object.entries(summary.hosts).sort((a, b) => b[1] - a[1]).map(([h, n]) => `\`${h}\` ${n} (${Math.round(n / summary.total * 100)}%)`).join(" · ") || "none" },
          ...(avoidable.length ? [
            { label: "Avoidable", value: `${avoidable.length} of ${summary.total}: ${count(avoidable, e => e.placeReason!).map(([r, n]) => `${r} ${n}`).join(", ")}` },
            { label: "Jobs", value: count(avoidable, e => (e.job ?? "").slice(0, 80)).slice(0, 5).map(([job, n]) => `${job || "(no job)"} ×${n}`).join("; ") },
            { label: "Preferred host", value: `${Math.min(...free)}–${Math.max(...free)} free heavy slots at those runs` },
          ] : []),
          ...(clocks.length ? [{ label: "Clock", value: count(clocks, e => `\`${e.hostId}\` ${e.clock!.result}`).map(([k, n]) => `${k} ${n}`).join(", ") }] : []),
        ];
        audit("placement-digest", { hostId: input.hostId, reason: lines.map(l => `${l.label}: ${l.value}`).join("; ").slice(0, 2000) });
        observer(input.hostId, "placement-digest", { title: `Heavy work, last ${Math.round((ctx.now - since) / 3_600_000)} h`, lines, hint: "Per run: `bb slots placement --since 24h` and `bb slots log`." });
      }
      break;
    }
    case "clockRelease": {
      if (!text(input.reason)) return fail("invalid-input", "Release reason required: --reason \"what you checked by hand\"");
      const hold = state.hosts[input.hostId]?.clockHold;
      if (!hold) return fail("not-found", "No Docker clock check on this machine");
      delete state.hosts[input.hostId].clockHold;
      clockAudit(input.hostId, hold.threadId, hold.useId, { result: "released", token: hold.token, detail: input.reason.trim().slice(0, 200) });
      schedule();
      break;
    }
    case "tick": {
      if (input.hosts) scope = new Set(input.hosts);
      for (const target of [...state.requests, ...state.leases]) {
        const expired = (target.uses ?? []).filter(u => ctx.now >= u.expiresAt);
        for (const use of expired) audit("use-expired", { hostId: target.hostId, pool: target.pool, threadId: use.threadId, reason: use.id });
        if (expired.length) target.uses = target.uses!.filter(u => ctx.now < u.expiresAt);
        if (target.autoRelease && !(target.uses?.length) && (expired.length > 0 || (target.graceUntil != null && ctx.now >= target.graceUntil))) {
          if (!expired.length) audit("unclaimed", { hostId: target.hostId, pool: target.pool, reason: target.id });
          // An unclaimed local-model lease is the idle grace ending; its thread is not waiting, so no message.
          if ("holderThreadId" in target) free(target, "release", expired.length ? "use expired" : "unclaimed", !expired.length && target.pool === "local-model" ? target.holderThreadId : null);
          else {
            // The waiter stopped renewing (its process ended or the thread went idle), or a timed-out wait was not repeated: tell the thread it is no longer queued.
            const tell = target.pool !== "local-model"; // a local-models thread's withSlot sees its use vanish; a message would cost it a model turn
            // An unclaimed wait keeps the release observer's own notice, unless that observer is the thread told here.
            release(target.threadId, target.id, expired.length ? "use expired" : "unclaimed", false, expired.length > 0 || (tell && observerRecipient(settingsFor(ctx.settings, target.hostId), "release")?.threadId === target.threadId));
            const retryWithin = minutes(settingsFor(ctx.settings, target.hostId).heartbeatIntervalMs);
            const message: NotificationMessage = { title: "Queued request dropped", lines: [{ value: target.job }, { label: "Request", value: `\`${target.id}\` · ${target.pool}` }, { label: "Reason", value: expired.length ? "use expired while queued; you are no longer in the queue" : `the wait was not repeated within ${retryWithin}; you are no longer in the queue` }],
              hint: `Queue again: rerun your original \`slots-run\` or \`bb slots acquire\` command with the same arguments, and keep it running until it is granted; after exit 75, rerun it within ${retryWithin}.` };
            if (tell) notify(target.threadId, "expire", message);
            // One observer notice of an expired use: on `expire` when the observer follows it, else on `release` as before.
            if (expired.length) observer(target.hostId, settingsFor(ctx.settings, target.hostId).observerEvents.includes("expire") ? "expire" : "release", message, ...(tell ? [target.threadId] : []));
          }
        }
      }
      for (const lease of [...state.leases]) {
        if (ctx.now >= lease.expiresAt) free(lease, "expire", "expired");
        else if (lease.warnedAt === null && ctx.now >= lease.expiresAt - settingsFor(ctx.settings, lease.hostId).heartbeatIntervalMs) {
          lease.warnedAt = ctx.now; audit("warn", fields(lease));
          const message: NotificationMessage = { title: "Expiry warning", lines: [{ value: lease.job }, { label: "Lease", value: `\`${lease.id}\` · ${slotName(lease)}` }, { label: "Expires", value: `in ${minutes(lease.expiresAt - ctx.now)}` }], hint: `Run \`bb slots heartbeat\` to keep it, or \`bb slots release ${lease.id}\`.` };
          // The owner of a transferred local-model lease keeps it alive; its child is not woken for the warning.
          const warned = lease.pool === "local-model" ? lease.ownerThreadId : lease.holderThreadId;
          notify(warned, "warn", message);
          observer(lease.hostId, "warn", message, warned);
        }
      }
      schedule();
      break;
    }
    case "observer": {
      const settings = settingsFor(ctx.settings, input.hostId);
      const next = settings.observerThreadId;
      audit("observer", { hostId: input.hostId, reason: `${input.previousThreadId ?? "none"} → ${next ?? "none"}; events: ${input.previousEvents.join(",")} → ${settings.observerEvents.join(",")}` });
      if (next) notify(next, "observer", { title: "Observer changed", lines: [{ value: "You are now the Machine Slots observer." }, { label: "Events", value: settings.observerEvents.join(", ") || "no events" }] });
      if (!input.previousEnded && input.previousThreadId && input.previousThreadId !== next) notify(input.previousThreadId, "observer", { title: "Observer changed", lines: [{ value: `Observer handed over to ${input.title ?? "none"}.` }] });
      break;
    }
    case "observerRoutes": {
      if (!input.changes.length) break;
      const changes = input.changes.map(c => `${c.event} ${c.from ?? "none"} → ${c.to ?? "none"}`).join(", ");
      audit("observer", { hostId: input.hostId, reason: `routes ${input.cause === "ended" ? "cleared (thread ended)" : "changed"}: ${changes}` });
      break;
    }
    case "restored":
      for (const id of Object.keys(state.hosts)) { reset(id); const w = state.hosts[id].watch; if (w) { w.lastEndAt = null; for (const s of Object.values(w.subjects)) { s.intervals = []; s.episode = false; } } }
      for (const l of state.leases) l.idle = { since: null, alerted: false };
      // Runs after every settings save: a switched-off service pool drops its queue, its leases stay.
      for (const r of state.requests.filter(r => serviceOff(r.hostId, r.pool))) {
        release(r.threadId, r.id, "service pool off");
        notify(r.threadId, "release", { title: "Queued request dropped", lines: [{ value: r.job }, { label: "Request", value: `\`${r.id}\` · service` }, { label: "Reason", value: "the service pool is off (serviceCapacity 0)" }] });
      }
      break;
    default: return fail("invalid-input", "Unknown operation");
  }
  for (const old of original.leases.filter(l => l.pool === "heavy")) {
    const current = state.leases.find(l => l.id === old.id);
    // Compare the tracked runs before/after any reducer transition so explicit
    // release, expiry, transfer, cancellation and done share one accounting path.
    const end = (use?: Use) => {
      const done = input.type === "done" && use?.id === input.useId ? input : undefined;
      const outcome = done?.outcome;
      const event = audit("place-end", { ...fields(old), threadId: use?.threadId ?? old.holderThreadId,
        ...(use ? { useId: use.id } : {}), ...(outcome ? { outcome } : {}),
        ...(outcome === "setup-failed" && done?.setupStep ? { setupStep: done.setupStep } : {}),
        ...(outcome === "setup-failed" && done?.setupError ? { setupError: done.setupError } : {}) });
      (state.placeOutbox ??= []).push(structuredClone(event));
    };
    if (!current && !old.autoRelease) end();
    for (const use of old.uses ?? []) {
      if (!current?.uses?.some(active => active.id === use.id)) end(use);
    }
    if (!current || current.holderThreadId !== old.holderThreadId) { const h = host(old.hostId); h.watch ??= { lastEndAt: null, settings: "", heavyEndAt: {}, subjects: {} }; h.watch.heavyEndAt[old.holderThreadId] = ctx.now; }
  }
  for (const l of state.leases.filter(l => l.pool === "heavy")) {
    const old = original.leases.find(o => o.id === l.id);
    if (!old || old.holderThreadId !== l.holderThreadId) { l.idle = { since: null, alerted: false }; l.holdingSince = ctx.now; }
  }
  // A clock check whose run ended: before its step nothing can change the clock; during it, the step may still land.
  for (const [hostId, h] of Object.entries(state.hosts)) {
    const hold = h.clockHold;
    if (!hold || hold.state === "unconfirmed" || state.leases.some(l => l.hostId === hostId && l.uses?.some(u => u.id === hold.useId))) continue;
    if (hold.state === "probing") { delete h.clockHold; schedule(); } else unconfirm(hostId, "the run ended during the clock step");
  }
  if (original.leases.some(l => !state.leases.some(current => current.id === l.id)) || original.requests.some(r => r.pool === "local-model" && !state.requests.some(current => current.id === r.id))) schedule();
  cleanupPorts();
  return { state, effects, result: { ok: true, data: structuredClone(data) } };
}

/** The audit keeps 14 days; an instant older than that cannot be rebuilt from the retained events. */
const INPUT_HISTORY_MS = 14 * 86_400_000;
/**
 * Carried-input counts of [since, until) from `input` events, plus the copies still there at `until` (exclusive), rebuilt from the retained
 * lifecycle: a copy counts from its `staged` event, including one staged before `since`, until its `cleaned` event; a cleanup event after the
 * cutoff changes nothing. Its latest cleanup answer before the cutoff decides `confirmed` (proven present) or `unknown`. A live record
 * stands in only when its stage event is gone, and its answer counts only when it was given before the cutoff. When `until` is older than
 * the retained history, `remainingComplete` is false: copies already removed or opened back then may be missing. Absent when there is nothing to report.
 */
export function inputTransportSummary(events: AuditEvent[], since: number, until: number, records: InputRecord[], projectId: string | undefined, now: number): InputTransportSummary | undefined {
  const summary: InputTransportSummary = { staged: 0, files: 0, bytes: 0, refused: {}, modifiedDiscarded: 0, checkUnknown: 0, cleaned: 0, cleanupRetries: 0, cleanupPending: 0, remaining: {}, remainingComplete: until >= now - INPUT_HISTORY_MS };
  let any = false;
  const copies = new Map<string, { hostId: string; projectId?: string; code?: string; open: boolean }>();
  for (const e of events) {
    if (e.type !== "input" || e.at >= until) continue;
    if (e.useId && e.hostId) {
      const copy = e.outcome === "staged" ? undefined : copies.get(e.useId);
      if (e.outcome === "staged") copies.set(e.useId, { hostId: e.hostId, ...(e.projectId ? { projectId: e.projectId } : {}), open: true });
      else if (e.outcome === "cleaned") copies.set(e.useId, { ...(copy ?? { hostId: e.hostId, ...(e.projectId ? { projectId: e.projectId } : {}) }), open: false });
      else if (e.outcome === "cleanup-retry" || e.outcome === "cleanup-pending") copies.set(e.useId, { ...(copy ?? { hostId: e.hostId, ...(e.projectId ? { projectId: e.projectId } : {}) }), code: e.reason, open: true });
    }
    if (e.at < since || (projectId !== undefined && e.projectId !== projectId)) continue;
    any = true;
    if (e.outcome === "staged") { summary.staged++; summary.files += e.files ?? 0; summary.bytes += e.bytes ?? 0; }
    else if (e.outcome === "refused") { const reason = (INPUT_REFUSALS as readonly string[]).includes(e.reason ?? "") ? e.reason as InputRefusal : "unsafe-source"; summary.refused[reason] = (summary.refused[reason] ?? 0) + 1; }
    else if (e.outcome === "modified-discarded") summary.modifiedDiscarded++;
    else if (e.outcome === "check-unknown") summary.checkUnknown++;
    else if (e.outcome === "cleaned") summary.cleaned++;
    else if (e.outcome === "cleanup-retry") summary.cleanupRetries++;
    else if (e.outcome === "cleanup-pending") summary.cleanupPending++;
  }
  for (const r of records) {
    if (r.at >= until || copies.has(r.useId)) continue;
    copies.set(r.useId, { hostId: r.hostId, ...(r.projectId ? { projectId: r.projectId } : {}), ...(r.lastAt !== undefined && r.lastAt < until && r.code ? { code: r.code } : {}), open: true });
  }
  for (const copy of copies.values()) {
    if (!copy.open || (projectId !== undefined && copy.projectId !== projectId)) continue;
    const host = (summary.remaining[copy.hostId] ??= { confirmed: 0, unknown: 0 });
    if (copy.code && (INPUT_PRESENT_CODES as readonly string[]).includes(copy.code)) host.confirmed++; else host.unknown++;
    any = true;
  }
  if (!summary.remainingComplete && (copies.size || events.some(e => e.type === "input"))) any = true;
  return any ? summary : undefined;
}
