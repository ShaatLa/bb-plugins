import { OBSERVER_EVENTS, PATH_CLASSES, PATH_TRIGGERS, INPUT_REPORTS, INPUT_REFUSALS, INPUT_CLASSES } from "./contract.js";
import { slotsVersion, type AcquireClient } from "./wrapper-version.js";
import { dockerHealthReasons } from "./docker-health.js";
import { cliCommand, defineCli, type BbPluginApi, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Invoke } from "./server.js";
import type { OrphanReport } from "./orphans.js";
import type { WindowResult } from "./window-check.js";
import { summarizeCpu, type CpuRecord, type CpuSummary } from "./cpu-series.js";
import type { CpuView, ExplainReport, LocalModelReadiness, PlacementBrief, PlacementSummary, Result, SettingsFormView, SettingView, ObserverView, RpcMethods, RequestOutcome, UseOutcome, StatusView, GateOutcome, HostSettings, Lease, AuditEvent, ReleaseOutcome, SlotRequest, MineItem, MineStatus, WaitStatus, PoolSnapshot } from "./contract.js";
import { dockerHostLine, isShortRequest, LOCAL_OVERRIDE_REASONS, openSlots, overText, presenceText, runsShort, SETUP_STEPS, isSetupError, WRAPPER_REASONS } from "./contract.js";
import { plural } from "./lib/plural.js";
import { duration } from "./lib/duration.js";
import { parseSince } from "./runtime.js";
import { REMOTE_READING_MS } from "./core/index.js";
import { MIRROR_KEY, type MirrorRecoverOutput } from "./mirror-recover-schema.js";
import { gitToplevel, recoverLines, worktreeKeys } from "./mirror-recover-render.js";
function dockerHealthLine(health: import("./docker-health.js").DockerHealth) {
  const reasons = dockerHealthReasons(health);
  const files = health.files ? `${health.files.used}/${health.files.limit} open files` : "file count unknown";
  return `  Docker health · ${health.mode} · ${files}${reasons.length ? ` · ${health.mode === "hold" ? "holding" : "would hold"}: ${reasons.join(", ")}` : ""}${health.mode === "hold" && reasons.length ? ` · ${health.delivery}` : ""}${health.thresholdWarning ? ` · ${health.thresholdWarning}` : ""}`;
}


/** One machine's free disk against its minimum; a hold says what it does. Nothing until the machine reported a reading or holds. */
function diskLines(view: StatusView, hostId: string) {
  const d = view.disk?.[hostId];
  if (!d) return [];
  const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
  return [`  Disk${d.hold ? " space low · holding new heavy work" : ""} · ${d.freeBytes === null ? "free space unknown" : `${gb(d.freeBytes)} free`}${d.minBytes > 0 ? ` · minimum ${gb(d.minBytes)}` : " · check off"}`];
}
/** A docker-health audit event: whether a probe answer arrived, and each signal known or unknown with its code. */
function dockerAuditParts(d: NonNullable<AuditEvent["dockerHealth"]>) {
  return [
    ...(d.received === undefined ? [] : [d.received ? "probe received" : "no probe answer"]),
    ...(d.files ? [`files ${d.files.used}/${d.files.limit}`] : d.files === null ? [`files unknown${d.filesUnknown ? ` (${d.filesUnknown})` : ""}`] : []),
    ...(d.containers === undefined ? [] : [d.containers === null ? `containers unknown${d.containersUnknown ? ` (${d.containersUnknown})` : ""}` : d.containers === 0 ? "containers clean" : `${d.containers} old containers`]),
  ];
}
/** The server's per-machine view; an older server's status falls back to the raw health. */
function dockerLines(view: StatusView, hostId: string) {
  if (view.dockerHosts) return dockerHostLine(view, hostId) ? [`  ${dockerHostLine(view, hostId)}`] : [];
  return view.dockerHealth?.[hostId] ? [dockerHealthLine(view.dockerHealth[hostId])] : [];
}
/** Which limit keeps new heavy runs off a machine now, judged as `poolGateOpen` does: a remote machine's reading counts for a minute only. */
function loadLines(view: StatusView, { hostId, presence }: PoolSnapshot) {
  const settings = view.hostSettings?.[hostId], latest = view.gates?.[hostId]?.latest;
  if (!settings || !latest || (settings.gated === false && view.at - latest.at > REMOTE_READING_MS)) return [];
  // While away, a fresh away check judges load by the away limit and every other check by the normal one.
  const { loadMax, memFreeMinPct } = settings, awayMax = presence?.away ? settings.loadMaxAway ?? loadMax : loadMax;
  const load = (label: string, limit: number) => latest.load1 >= limit ? [`  ${label}: load ${Math.round(latest.load1 * 100) / 100} (must be below ${limit})`] : [];
  return [
    ...(latest.memFreePct < memFreeMinPct ? [`  New heavy runs closed: memory free ${latest.memFreePct}% (minimum ${memFreeMinPct}%)`] : []),
    ...(awayMax === loadMax ? load("New heavy runs closed", loadMax) : [...load("Normal load check fails", loadMax), ...load("Away load check fails", awayMax)]),
  ];
}
/** Carried inputs of a report window, then the copies still not confirmed removed per machine. */
function inputTransportLines(summary: PlacementSummary, name: (hostId: string) => string): string[] {
  const t = summary.inputTransport;
  if (!t) return [];
  const refused = Object.entries(t.refused).map(([reason, n]) => `${reason} ${n}`).join(", ");
  return [`Carried inputs: ${t.staged} staged (${t.files} files, ${t.bytes} bytes) · refused ${refused || "none"} · modified and discarded ${t.modifiedDiscarded} · check unknown ${t.checkUnknown} · cleaned ${t.cleaned} · cleanup retries ${t.cleanupRetries} · cleanup pending ${t.cleanupPending}`,
    ...Object.entries(t.remaining).map(([host, n]) => `  not yet removed on ${name(host)}: ${n.confirmed} confirmed present, ${n.unknown} presence unknown`),
    ...(t.remainingComplete ? [] : ["  copies still there at the end of this window are only partly known: the audit keeps 14 days"])];
}
/** Input copies whose use ended and whose removal is retrying or spent. */
const inputStagingLines = (view: StatusView) => view.inputStaging?.length
  ? [`Input copies not yet removed: ${view.inputStaging.length}`, ...view.inputStaging.slice(0, 10).map(r => `  ${r.useId} · ${view.leaseHosts?.[r.hostId]?.name ?? r.hostId} · ${r.status === "pending" ? "cleanup pending" : "retrying"}${r.code ? ` · ${r.code}` : ""} · ${r.attempts} failed attempts`)] : [];
/** e.g. `host_example · mode report · registered 12 · clean 9 · live 1 · would stop 1 · unknown 0 · probe 40 ms`, then up to 100 candidate rows. */
export function orphanLines(report: OrphanReport): string[] {
  const hosts = Object.entries(report.hosts);
  if (!hosts.length) return [`Orphan sweep · mode ${report.mode} · no registered runs`];
  return hosts.flatMap(([hostId, h]) => [
    `${hostId} · orphan sweep ${report.mode} · ${h.at ? `report ${new Date(h.at).toISOString().slice(11, 19)}Z · age ${Math.floor((h.ageMs ?? 0) / 60000)} min` : "never probed"} · registered ${h.registered} · checked ${h.counters.checked} · clean ${h.counters.clean} · live ${h.counters.live} · waiting for launcher ${h.counters.waitLauncher} · would stop ${h.counters.wouldStop} · unknown ${h.counters.unknown} · expired ${h.counters.expired}${h.overflow ? ` · registry full ${h.overflow}` : ""} · probe ${h.probeMs} ms${h.clock ? ` · clock ${h.clock.skewMs >= 0 ? "+" : ""}${h.clock.skewMs} ms (at most ${h.clock.worstMs} ms off${h.clock.trusted ? "" : ", not trusted: checks on this machine stay unknown"})` : ""}`,
    ...(h.lastRefresh && h.lastRefresh.status !== "complete" ? [`  last refresh ${h.lastRefresh.status === "partial" ? `partial: ${h.lastRefresh.unchecked.length} unchecked` : `failed: ${h.lastRefresh.reason === "sweep-busy" ? "sweep busy" : h.lastRefresh.reason}`} at ${new Date(h.lastRefresh.at).toISOString().slice(11, 19)}Z${h.lastRefresh.stampAt ? ` (stamp ${new Date(h.lastRefresh.stampAt).toISOString().slice(11, 19)}Z)` : ""}${h.lastRefresh.current === false ? " · last refresh older than the report" : ""}`] : []),
    ...(h.lastRefresh?.uncheckedRows ?? []).map(r => `  unchecked · ${r.regId} · ${r.useId} · ${r.leaseId} · ${r.thread} · ${r.reason}`),
    ...h.candidates.map(r => `  ${r.verdict} · ${r.threadId} · ${r.useId} · ${r.leaseId ?? ""} · ${r.members} process${r.members === 1 ? "" : "es"} in ${r.groups} group${r.groups === 1 ? "" : "s"} · ${r.reason}${r.evidence === "cached-proof" ? " (cached proof)" : ""}${r.unconfirmed ? ` · unconfirmed ${r.unconfirmed}` : ""} · ${r.confidence}${r.source === "fresh" ? ` · (fresh ${r.state ?? "unknown"})` : r.source === "stored" ? ` · (stored ${(r.lastAt ?? r.issuedAt) ? new Date((r.lastAt ?? r.issuedAt)!).toISOString().slice(11, 19) + "Z" : "never"})` : ""}${r.nextCheckAt ? ` · next ${new Date(r.nextCheckAt).toISOString()}` : ""}`),
    ...(h.skipped ? [`  ${h.skipped} more not shown`] : []),
    ...(h.pending ?? []).slice(0, 100).map(p => `  pending · ${p.regId} · ${p.useId} · ${p.leaseId} · ${p.thread} · ${p.reason}`),
    ...((h.pending?.length ?? 0) > 100 ? [`  +${h.pending!.length - 100} more pending rows (see --json)`] : []),
  ]);
}
/** One minute as a line: the window, then either the measured bounds or the flags that make it unknown. */
export function cpuRecordLine(r: CpuRecord): string {
  const at = new Date(r.t).toISOString();
  return r.valid
    ? `${at} valid · busy ${r.busyPct}% (between ${r.busyMinPct}% and ${r.busyMaxPct}%) · user ${r.userPct}% system ${r.systemPct}% idle ${r.idlePct}% · ${r.cpus} CPUs · load1 ${r.load1}`
    : `${at} INVALID ${r.flags.join(",")}${r.cpus ? ` · ${r.cpus} CPUs` : ""}`;
}
export interface CpuHostSummary extends CpuSummary { hostId: string; local: boolean; skipped: number }
/** A time endpoint of the CPU series: milliseconds since the epoch or an ISO UTC time; undefined when the text is neither. */
export function cpuEndpoint(value: string): number | undefined {
  const at = /^\d{1,16}$/.test(value) ? Number(value) : /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  return Number.isSafeInteger(at) && at >= 0 ? at : undefined;
}
const cpuSummaryLine = (h: CpuHostSummary) => `${h.hostId}${h.local ? " (this Mac)" : ""} · ${h.records} records · ${h.valid} valid${h.validShare === null ? "" : ` (${(h.validShare * 100).toFixed(2)}%)`} · flags: ${Object.entries(h.flags).map(([flag, n]) => `${flag} ${n}`).join(", ") || "none"}${h.skipped ? ` · ${h.skipped} stored lines unreadable` : ""}`;
const line = (text: string) => text.replace(/\s+/g, " ").slice(0, 200);
const leaseLine = (lease: Lease, now?: number) => `${lease.id} ${lease.pool}${lease.device ? ` ${lease.device}` : ""} #${lease.slotIndex}${now !== undefined && runsShort(lease, now) ? " short" : ""} · ${lease.holderThreadId} · ${line(lease.job)} · expires ${new Date(lease.expiresAt).toISOString()}${lease.placement ? ` · ${lease.placement}: ${lease.placeReason}` : ""}`;
/** e.g. `heavy 24h · This Mac 27 (79%) · M1 7 (21%) · reasons: held-lease 8, preferred 7 · avoidable 14` */
export const placementLine = (summary: PlacementSummary, name: (hostId: string) => string, label = "heavy 24h") => summary.total === 0 ? `${label} · no heavy runs` : [label,
  ...Object.entries(summary.hosts).sort((a, b) => b[1] - a[1]).map(([host, n]) => `${name(host)} ${n} (${Math.round(n / summary.total * 100)}%)`),
  `reasons: ${Object.entries(summary.reasons).sort((a, b) => b[1]! - a[1]!).map(([reason, n]) => `${reason} ${n}`).join(", ")}`, `avoidable ${summary.avoidable}`,
  ...(summary.short ? [`short ${summary.short.runs} (${summary.short.overran} overran)`] : [])].join(" · ");
const iso = (at: number) => new Date(at).toISOString();
const slotMinutes = (ms: number) => (ms / 60_000).toFixed(2);
export function explainLines(report: ExplainReport): string[] {
  const at = (value?: number) => value === undefined ? "unknown" : iso(value);
  return [`${report.useId} · ${plural(report.total ?? report.attempts.length, "attempt")}${report.truncated ? ` · truncated, ${report.attempts.length} shown` : ""} · searched ${at(report.searched.from)}..${at(report.searched.to)}`,
    ...report.attempts.map(a => `${a.useId}${a.retryOf ? ` (retry of ${a.retryOf})` : ""} · ${a.placement ?? "placement unknown"} on ${a.host ?? "unknown machine"} (${a.reason ?? "reason unknown"}) · ${at(a.start)} → ${at(a.end)} · ${a.outcome === "unknown" ? "result unknown" : a.outcome}${a.setupStep ? ` at ${a.setupStep}` : ""}${a.setupError ? ` (${a.setupError})` : ""}${a.issues ? ` · issues: ${a.issues.join(", ")}` : ""}`)];
}
export function placementBriefLines(brief: PlacementBrief): string[] {
  const { local, unknownProject: unknown } = brief;
  const name = (host: string) => host === brief.localHostId ? `This Mac (${host})` : host;
  return [`heavy${brief.project ? ` project ${brief.project}` : ""} ${iso(brief.since)}..${iso(brief.until)} · ${plural(brief.total, "run")}`,
    ...Object.entries(brief.hosts).sort((a, b) => b[1].runs - a[1].runs).map(([host, h]) => `${name(host)} · ${plural(h.runs, "run")} · ${slotMinutes(h.slotMs)} slot-minutes, ${slotMinutes(h.avoidableSlotMs)} avoidable`),
    `Avoidable share of this Mac's runs: ${local.share !== null ? `${local.avoidable} of ${local.runs} (${(local.share * 100).toFixed(1)}%)` : local.why === "not-measured" ? "not measured" : "no local runs"}`,
    `Measured intervals: ${brief.measuredIntervals} · runs without a time measure: ${brief.unmeasuredStarts}`,
    ...(unknown ? [`Unknown project, not counted above: ${unknown.runs} runs, ${slotMinutes(unknown.slotMs)} slot-minutes, ${unknown.unmeasuredStarts} unmeasured starts`] : [])];
}
/** e.g. `queued req-1 · heavy · this Mac · 2 of 5 · 4/4 held · waited 3m · reason unknown`. */
function mineLine(item: MineItem) {
  const iso = (at: number) => new Date(at).toISOString();
  const uses = item.uses?.length ? `uses ${item.uses.map(u => `${u.id} (expires ${iso(u.expiresAt)}${u.clock ? `, clock check ${u.clock}` : ""}${u.mirrorWaitSince === undefined ? "" : `, waiting for the mirror since ${iso(u.mirrorWaitSince)}`})`).join(", ")}${item.useTotal! > item.uses.length ? ` · shown ${item.uses.length} of ${item.useTotal}` : ""}` : undefined;
  const role = item.owner && item.holder ? "owner and holder" : item.owner ? "owner, held by a child" : item.holder ? "holder, not owner" : "a use only";
  return [`${item.state} ${item.leaseId ? `${item.leaseId} (${item.requestId})` : item.requestId}`, `${item.pool}${item.device ? ` ${item.device}` : ""}`, item.hostName ?? item.hostId,
    ...(item.state === "queued" ? [`${item.position} of ${item.of}`, `${item.held}/${item.capacity} held`, `waited ${duration(item.waitedMs!)}`, item.blocked ? line(item.blocked) : "reason unknown"]
      : [role, `expires ${iso(item.expiresAt!)}`]),
    ...(item.graceUntil === undefined ? [] : [`grace until ${iso(item.graceUntil)}`]), ...(uses ? [uses] : [])].join(" · ");
}
function humanOutput(method: string, data: unknown): string {
  switch (method) {
    case "config": return "key" in (data as object) ? `${(data as SettingView).key} = ${(data as SettingView).value}` : Object.entries((data as SettingsFormView).values).map(([key, value]) => `${key} = ${value}`).join("\n");
    case "observer": {
      const view = data as ObserverView;
      const routes = Object.entries(view.eventThreads ?? {});
      return `Observer ${view.threadId ? `${view.threadId} · ${line(view.title ?? view.threadId)}` : "none"}${view.projectId ? ` · ${view.source === "manager" ? "Work Board manager" : "fallback"} (${view.tracker?.name ?? view.projectId})` : ""} · events: ${view.events.join(", ") || "none"}${routes.length ? ` · by event: ${routes.map(([event, id]) => `${event}=${id}`).join(", ")}` : ""}`;
    }
    case "localModelReadiness": {
      const { state, reasonCode } = data as LocalModelReadiness;
      return state === "ready" ? "ready" : `not_ready: ${reasonCode}`;
    }
    case "gate": {
      const { passed, gate, thresholds } = data as GateOutcome & { thresholds: Record<string, HostSettings> };
      const settings = Object.values(thresholds ?? {})[0];
      const reading = gate.latest;
      return `${passed ? "PASS" : "FAIL"} ${reading ? `memory free ${reading.memFreePct.toFixed(1)}% (min ${settings.memFreeMinPct}%) · load ${reading.load1.toFixed(1)} (max ${settings.loadMax}) · streak ${gate.streak}/${settings.gateSamples} · sampled ${new Date(reading.at).toISOString().slice(11)}` : "no readings"}`;
    }
    case "request": {
      const outcome = data as RequestOutcome;
      return outcome.kind === "leased" ? `Granted ${leaseLine(outcome.lease)}` :
        `Queued ${outcome.request.id} · ${outcome.request.pool}${outcome.request.device ? ` ${outcome.request.device}` : ""} · ${outcome.request.priority} · ${line(outcome.request.job)} · estimate ${Math.ceil(outcome.request.estMs / 60000)}m`;
    }
    case "status": {
      const view = data as StatusView;
      const shortHeld = (leases: Lease[]) => leases.filter(l => runsShort(l, view.at)).length;
      return [...(view.settingsWarnings ?? []).map(message => `Warning: ${message}`), ...view.pools.flatMap(p => [
        `${p.pool}${p.hostId !== view.localHostId ? ` · ${view.leaseHosts?.[p.hostId]?.name ?? p.hostId}` : ""}${p.pool === "local-model" ? ` · ${p.device ?? "this Mac"}` : ""} · ${p.leases.length}/${plural(openSlots(p), "slot")} held${shortHeld(p.leases) ? ` · ${shortHeld(p.leases)} short` : ""} · ${p.queue.length} queued`,
        ...(p.mode ? [`  ${p.mode.reason === "model-queued" ? "No new heavy jobs: local model queued" : p.mode.reason === "model-running" ? `Local model running · with model ${p.mode.withModel} · high ${p.mode.high}` : `Model hold over · heavy back to ${p.mode.high}`}`] : []),
        ...(p.presence ? [`  ${presenceText(p.presence, p.capacity)}`] : []),
        ...(overText(p) ? [`  ${overText(p)}`] : []),
        ...(p.pool === "heavy" ? loadLines(view, p) : []),
        ...(p.pool === "heavy" ? dockerLines(view, p.hostId) : []),
        ...(p.pool === "heavy" ? diskLines(view, p.hostId) : []),
        ...p.leases.map(l => `  ${leaseLine(l, view.at)} · ${line(view.titles[l.holderThreadId] ?? l.holderThreadId)}${(l.uses ?? []).map(u => view.mirrorWaits?.[u.id] === undefined ? "" : ` · ${u.id} waiting for the mirror since ${new Date(view.mirrorWaits[u.id]).toISOString()}`).join("")}`),
        ...p.queue.map(r => `  queued ${r.id}${isShortRequest(r, view.hostSettings[r.hostId]?.capacities.heavy ?? 0) ? " short" : ""}${p.pool === "local-model" && r.device === undefined ? " (any device)" : ""} · ${r.priority} · ${line(view.titles[r.threadId] ?? r.threadId)} · ${line(r.job)}${r.blocked ? ` · ${r.blocked}` : ""}`),
      ]), ...(view.orphans ? orphanLines(view.orphans) : []), ...(view.placementDay ? [placementLine(view.placementDay, host => host === view.localHostId ? "This Mac" : view.leaseHosts?.[host]?.name ?? host)] : []), ...inputStagingLines(view)].join("\n");
    }
    case "statusMine": {
      const view = data as MineStatus;
      const at = new Date(view.at).toISOString();
      if (!view.total) return `No requests, leases or uses of yours at ${at}.`;
      return [`Yours at ${at}${view.more ? ` · shown ${view.items.length} of ${view.total}` : ""}`, ...view.items.map(mineLine)].join("\n");
    }
    case "log": {
      const { events } = data as { events: AuditEvent[] };
      return events.length ? events.map(e => [new Date(e.at).toISOString(), e.type, e.pool, e.requestId, e.leaseId,
        e.threadId, e.useId, e.port, e.clock ? `clock ${e.clock.result}${e.clock.stepState && e.clock.stepState !== "none" ? ` step ${e.clock.stepState}` : ""}${e.clock.beforeUs ? ` ${e.clock.beforeUs.join("..")}` : ""}${e.clock.afterUs ? ` → ${e.clock.afterUs.join("..")} µs` : e.clock.beforeUs ? " µs" : ""}` : undefined, e.placement ? `${e.placement} ${e.placeReason}${e.avoidable ? " avoidable" : ""}${e.retryOf ? ` retry of ${e.retryOf}` : ""}` : undefined, e.readings ? `memory ${e.readings.memFreePct.toFixed(1)}% · load ${e.readings.load1.toFixed(1)}` : undefined,
        ...(e.dockerHealth ? [`docker ${e.dockerHealth.mode}${e.hostId ? ` ${e.hostId}` : ""}`, ...dockerAuditParts(e.dockerHealth)] : []),
        e.delivery ? `${e.delivery.event} → ${e.delivery.recipient} (${e.delivery.via}), ${e.delivery.result}${e.delivery.error ? `: ${line(e.delivery.error)}` : ""}` : undefined,
        e.type === "input" ? `${e.outcome}${e.files !== undefined ? ` ${e.files} files ${e.bytes ?? 0} bytes` : ""}` : undefined,
        e.reason ? line(e.reason) : undefined].filter(v => v !== undefined).join(" · ")).join("\n") : "No events.";
    }
    case "release": case "revoke": {
      const result = data as ReleaseOutcome;
      return `Released ${result.released.join(", ") || "none"} · returned ${result.returned.join(", ") || "none"} · canceled ${result.canceled.join(", ") || "none"}`;
    }
    case "heartbeat": return `Heartbeat refreshed ${(data as { leases: Lease[] }).leases.map(l => l.id).join(", ") || "no leases"}`;
    case "transfer": case "grant": return leaseLine(data as Lease);
    case "port": return `Port ${(data as { port: number }).port}`;
    case "prioritize": return `${(data as SlotRequest).id} priority ${(data as SlotRequest).priority}`;
    case "setCapacity": return `Capacity ${plural((data as { capacity: number }).capacity, "slot")}`;
    case "runBind": return (data as { bound: boolean; reason?: string }).bound ? "bound" : `refused ${(data as { reason?: string }).reason ?? "unknown"}`;
    case "runRegister": {
      const r = data as { regId: string | null; hostId?: string; reason?: string };
      return r.regId ? `${r.regId} ${r.hostId ?? ""}`.trim() : `none ${r.reason ?? "unknown"}`;
    }
    case "orphans": case "orphansRefresh": return orphanLines(data as OrphanReport).join("\n");
    case "mirrorRecover": return (Array.isArray(data) ? data as MirrorRecoverOutput[] : [data as MirrorRecoverOutput]).map(out => recoverLines(out).join("\n")).join("\n\n");
    case "windowCheck": {
      const w = data as WindowResult;
      const age = w.ageMs === null ? "unknown" : `${Math.floor(w.ageMs / 60000)} min`;
      return [`${w.hostId}: ${w.refusal ? `refused: ${w.refusal.code}${w.refusal.detail ? ` (${w.refusal.detail})` : ""}` : w.clean ? "clean" : "not clean"} · report ${w.at ? new Date(w.at).toISOString().slice(11, 19) + "Z" : "never"} · age ${age}`,
        ...w.blockers.map(b => b.kind === "lease" ? `  lease ${b.leaseId} · ${b.thread} · ${b.pool} · uses ${b.uses.join(", ")}` : `  ${b.kind} · ${b.regId} · ${b.useId} · ${b.leaseId} · ${b.thread} · ${b.verdict} · ${b.reason} · ${b.groups} groups · ${b.members} members · ${b.unconfirmed} unconfirmed`),
        ...w.unchecked.map(r => `  unchecked · ${r.regId} · ${r.useId} · ${r.leaseId} · ${r.thread} · ${r.reason}`),
        ...w.notes.map(r => `  note · ${r.regId} · ${r.useId} · ${r.leaseId} · ${r.thread} · ${r.reason}`)].join("\n");
    }
    case "cpu": {
      const view = data as CpuView;
      return [`CPU series ${new Date(view.since).toISOString()}..${new Date(view.until).toISOString()} · sampling ${view.sampling}`, ...view.hosts.flatMap(h => [
        `${h.hostId}${h.local ? " (this Mac)" : ""} · ${h.records.length} records${h.skipped ? ` · ${h.skipped} stored lines unreadable` : ""}${h.next ? ` · more: --host ${h.hostId} --cursor ${h.next}` : ""}`,
        ...h.records.map(r => `  ${cpuRecordLine(r)}`)])].join("\n");
    }
    case "cpuSummary": {
      const view = data as { since: number; until: number; sampling: string; hosts: CpuHostSummary[] };
      return [`CPU series ${new Date(view.since).toISOString()}..${new Date(view.until).toISOString()} · sampling ${view.sampling}`, ...view.hosts.map(cpuSummaryLine)].join("\n");
    }
    case "clock": {
      const outcome = data as { kind?: string; token?: string; canStep?: boolean; reason?: string } | null;
      return !outcome ? "Done." : outcome.kind === "held" ? `held ${outcome.token} canStep ${outcome.canStep}` : outcome.kind === "refused" ? `refused: ${outcome.reason}` : outcome.kind ?? "Done.";
    }
    case "explain": return explainLines(data as ExplainReport).join("\n");
    case "placementBrief": return placementBriefLines(data as PlacementBrief).join("\n");
    case "placement": {
      const summary = data as PlacementSummary;
      const runs = placementLine(summary, host => host, `heavy${summary.project ? ` project ${summary.project.id}` : ""} ${new Date(summary.since).toISOString()}..${new Date(summary.until).toISOString()}`);
      const outsideCount = summary.reasons["outside-path"] ?? 0;
      const detail = [
        ...(summary.avoidableByThread ?? []).slice(0, 10).map(row =>
          `  ${row.runs} avoidable · ${row.hostId} · ${row.threadId ?? "unknown thread"} · ${row.reason}`),
        ...(summary.diagnostics?.outsidePath ?? []).map(row =>
          `  ${row.runs} outside-path (${(100 * row.runs / outsideCount).toFixed(1)}%) · ${row.trigger} · ${row.pathClass}`),
        ...(summary.outsidePaths ?? []).slice(0, 10).map(row =>
          `  ${row.runs} outside-path · ${row.hostId} · ${row.threadId ?? "unknown thread"} · ${row.trigger} · ${row.pathClass}`),
        ...(summary.time?.avoidableByThread ?? []).slice(0, 10).map(row =>
          `  ${slotMinutes(row.slotMs)} avoidable slot-minutes · ${row.hostId} · ${row.threadId ?? "unknown thread"} · ${row.reason}`),
      ];
      if ([summary.avoidableByThread, summary.outsidePaths, summary.time?.avoidableByThread].some(rows => (rows?.length ?? 0) > 10)) {
        detail.push("  More rows in --json.");
      }
      // Counts above are the project's only; what has no recorded project is shown apart, never added in.
      const unknown = summary.project ? [`Unknown project, not counted above: ${summary.project.unknown.runs} runs, ${slotMinutes(summary.project.unknown.slotMs)} measured slot-minutes, ${summary.project.unknown.unmeasuredStarts} unmeasured starts`] : [];
      detail.push(...inputTransportLines(summary, host => host));
      if (!summary.time) return [runs, ...detail, ...unknown].join("\n");
      const time = summary.time;
      return `${[runs, ...detail].join("\n")}\nMeasured slot-minutes: ${slotMinutes(time.slotMs)}, avoidable: ${slotMinutes(time.avoidableSlotMs)} (${time.measuredIntervals} intervals, ${time.unmeasuredStarts} unmeasured starts)${unknown.map(row => `\n${row}`).join("")}`;
    }
    default: return "Done.";
  }
}
export function renderResult(method: string, result: Result<unknown>, json: boolean): PluginCliResult {
  if (method === "orphansRefresh" && !result.ok && String(result.error.code) === "unknown_method") result = { ok: false, error: { ...result.error, message: "this Slots has no refresh; update Slots" } };
  if (method === "windowCheck" && !result.ok && String(result.error.code) === "unknown_method") result = { ok: false, error: { ...result.error, message: "this Slots has no window check; update Slots" } };
  const gate = result.ok && method === "gate" ? result.data as { passed: boolean } : null;
  const window = method === "windowCheck" && result.ok ? result.data as WindowResult : null;
  return { exitCode: method === "windowCheck" ? !result.ok || window?.refusal ? 2 : window?.clean ? 0 : 1 : !result.ok || gate?.passed === false ? 1 : 0,
    stdout: json ? JSON.stringify(window ?? result) : result.ok ? humanOutput(method, result.data) : result.error.message };
}

type AcquireGrant = Extract<UseOutcome, { kind: "leased" }>;
type DetachedAcquire = AcquireGrant | { kind: "queued"; position: number };

function acquireRetry(message: string, json: boolean): PluginCliResult {
  return { exitCode: 75, stdout: json ? JSON.stringify({ ok: false, error: { code: "timeout", message } }) : message };
}

function stoppedByPluginLifecycle(signal?: AbortSignal): boolean {
  // BB forwards the source reason. The plugin lifetime uses AbortController.abort(), while its HTTP adapter passes disconnects as strings.
  const reason = signal?.reason;
  return reason instanceof DOMException && reason.name === "AbortError";
}

/** The card key that starts a thread title ("EXA-12 impl: …"). */
export const cardKey = (title: string | null | undefined) => /^([A-Z][A-Z0-9]{0,9}-[0-9]{1,6})(?=[\s:·]|$)/.exec(title ?? "")?.[1];
export function registerCli(bb: BbPluginApi, invoke: Invoke, projectGet?: (id: string) => Promise<{ placement: "auto" | "local" }>, projectSet?: (id: string, value: "auto" | "local") => Promise<{ placement: "auto" | "local" }>, cardOf?: (threadId: string) => Promise<string | undefined>) {
  const json = { type: "boolean", description: "Return bounded JSON" } as const;
  const thread = { type: "string", description: "Caller thread when run outside a thread; inside a thread it must be your own" } as const;
  const pool = { type: "enum", values: ["heavy", "local-model", "service"], description: "Resource pool: heavy, local-model, or service (a long-lived server with a port on this Mac)", required: true } as const;
  const priority = { type: "enum", values: ["normal", "high", "urgent"], description: "Queue priority" } as const;
  const device = { type: "string", description: "local-model only: pin a registered inference device (e.g. M1) or `local` for this Mac; omitted takes the first free device, then this Mac" } as const;
  const id = (name: string, required = true) => [{ name, description: `${name} identifier`, required }] as const;
  // --thread is for callers outside a thread; inside one it must not act for another thread.
  const foreign = (own: string): Result<never> => ({ ok: false, error: { code: "forbidden", message: `--thread must be your own thread (${own}) or omitted; ask the other thread or the manager to act on its slots` } });
  async function call(method: keyof RpcMethods, params: Record<string, unknown>, ctx: PluginCliContext, needsThread = true, client?: AcquireClient) {
    if (needsThread && params.threadId && ctx.threadId && params.threadId !== ctx.threadId) return foreign(ctx.threadId);
    if (needsThread && !params.threadId) params.threadId = ctx.threadId;
    // The server picks the host from the caller thread (heavy runs on the thread's machine); only capacity names one.
    if (method === "setCapacity" && !params.hostId) params.hostId = (await bb.sdk.system.config()).primaryHostId;
    const defaultHost = ["request", "acquire", "gate", "port"].includes(method);
    if (method === "windowCheck") return invoke(method, params, defaultHost, client, ctx.signal, ctx.threadId);
    if (method === "orphansRefresh") return invoke(method, params, defaultHost, client, ctx.signal);
    return invoke(method, params, defaultHost, client);
  }
  const simple = (method: keyof RpcMethods, summary: string, needsThread = true) => cliCommand({ summary,
    options: { json, thread }, async run(input, ctx) {
      const params = needsThread ? { threadId: input.options.thread } : {};
      const result = await call(method, params, ctx, needsThread);
      if (method === "gate" && result.ok) {
        const status = await invoke("status", {});
        if (status.ok) Object.assign(result.data as object, { thresholds: (status.data as StatusView).hostSettings });
      }
      return renderResult(method, result, !!input.options.json);
    },
  });
  bb.cli.register(defineCli({ name: "slots", summary: "Advisory local resource leases and machine gate", commands: {
    config: cliCommand({ summary: "Get, set or unset one Machine Slots setting; without a key, list all", options: { json, project: { type: "string", description: "Project ID for placement" } }, positionals: [
      { name: "operation", description: "show (alias get), set or unset; with a key, only that key is returned", required: false },
      { name: "key", description: "Setting name", required: false },
      { name: "value", description: "New value", required: false },
    ], async run(i, ctx) {
      if (i.options.project) {
        const op = i.positionals.operation ?? "get", key = i.positionals.key, value = i.positionals.value;
        if ((key && key !== "placement") || !projectGet || !projectSet || !["get", "show", "set"].includes(op) || (op === "set" && (key !== "placement" || (value !== "auto" && value !== "local")))) return { exitCode: 1, stdout: "Use config get placement or config set placement auto|local --project <id>" };
        try { const result = op === "set" ? await projectSet(i.options.project, value as "auto" | "local") : await projectGet(i.options.project); return { exitCode: 0, stdout: i.options.json ? JSON.stringify(result) : `placement = ${result.placement}` }; } catch (error) { return { exitCode: 1, stdout: String(error) }; }
      }
      const operation = i.positionals.operation ?? "show";
      return renderResult("config", await invoke("config", { operation, ...(i.positionals.key ? { key: i.positionals.key } : {}), ...(i.positionals.value !== undefined ? { value: i.positionals.value } : {}), ...(ctx.threadId && !i.positionals.key && (operation === "show" || operation === "get") ? { callerThreadId: ctx.threadId } : {}) }), !!i.options.json); } }),
    observer: cliCommand({ summary: "Show or change the observer, its event filter and the recipient of one event kind (`observer route <event> <thread|none>`)", positionals: [
      { name: "operation", description: "route: set the recipient of one event kind", required: false },
      { name: "event", description: "Event kind, e.g. unleased-load", required: false },
      { name: "recipient", description: "Thread ID, or none to send that kind to the observer again", required: false },
    ], options: {
      json, thread: { type: "string", description: "New observer thread ID" },
      self: { type: "boolean", description: "Set the calling thread as the fallback observer" },
      clear: { type: "boolean", description: "Clear the fallback observer" },
      events: { type: "string", description: "Comma-separated observer event names (empty disables)" },
    }, async run(i, c) {
      if (i.positionals.operation !== undefined) {
        const { operation, event, recipient } = i.positionals;
        const bad = (message: string) => renderResult("observer", { ok: false, error: { code: "invalid-input", message } }, !!i.options.json);
        if (operation !== "route") return bad("usage: observer route <event> <thread|none>");
        if (!event || !(OBSERVER_EVENTS as readonly string[]).includes(event)) return bad(`event must be one of ${OBSERVER_EVENTS.join(", ")}`);
        if (!recipient) return bad("usage: observer route <event> <thread|none>");
        return renderResult("observer", await invoke("observer", { event, eventThread: recipient === "none" ? "" : recipient }), !!i.options.json);
      }
      return renderResult("observer", await invoke("observer", { ...(i.options.self ? { self: true, threadId: c.threadId } : {}),
        ...(i.options.thread !== undefined ? { toThreadId: i.options.thread } : {}), ...(i.options.clear ? { clear: true } : {}),
        ...(i.options.events !== undefined ? { events: i.options.events } : {}) }), !!i.options.json);
    } }),
    request: cliCommand({ summary: "Queue heavy work; optionally wait for a grant", options: {
      json, thread, pool, job: { type: "string", required: true, description: "Job description (max 2000 characters)" },
      est: { type: "duration", defaultUnit: "m", required: true, description: "Estimated duration (35m)" }, priority, device,
      wait: { type: "boolean", description: "Wait for a grant; disconnect withdraws the request" },
      timeout: { type: "duration", defaultUnit: "m", description: "Wait deadline (default 30m, maximum 60m)" },
    }, async run(input, ctx) {
      const o = input.options;
      const timeout = o.timeout ?? 1800000;
      if (timeout <= 0 || timeout > 3600000) return renderResult("request", { ok: false, error: { code: "invalid-input", message: "timeout must be positive and at most 60m" } }, !!o.json);
      if (o.thread && ctx.threadId && o.thread !== ctx.threadId) return renderResult("request", foreign(ctx.threadId), !!o.json);
      const caller = o.thread ?? ctx.threadId;
      let result = await call("request", { threadId: caller, pool: o.pool, job: o.job, estMs: o.est, ...(o.priority ? { priority: o.priority } : {}), ...(o.device ? { device: o.device } : {}) }, ctx);
      if (!result.ok || !o.wait || (result.data as RequestOutcome).kind !== "queued") return renderResult("request", result, !!o.json);
      const requestId = ((result.data as RequestOutcome) as Extract<RequestOutcome, {kind: "queued"}>).request.id;
      const deadline = Date.now() + timeout;
      try {
        while (Date.now() < deadline) {
          await sleep(Math.min(3000, deadline - Date.now()), undefined, { signal: ctx.signal });
          result = await invoke("waitStatus", { requestId });
          if (ctx.signal?.aborted) throw new Error("canceled");
          if (!result.ok) break;
          const view = result.data as WaitStatus;
          if (view.lease) return renderResult("request", { ok: true, data: { kind: "leased", lease: view.lease } }, !!o.json);
          if (!view.request) throw new Error("Request was canceled");
        }
        if (!result.ok) return renderResult("request", result, !!o.json);
        const current = await invoke("waitStatus", { requestId });
        if (ctx.signal?.aborted) throw new Error("canceled");
        if (!current.ok) return renderResult("request", current, !!o.json);
        const view = current.data as WaitStatus;
        if (view.lease) return renderResult("request", { ok: true, data: { kind: "leased", lease: view.lease } }, !!o.json);
        if (!view.request) return renderResult("request", { ok: false, error: { code: "not-found", message: "canceled" } }, !!o.json);
        const message = `still queued at position ${view.position} (${requestId}); run the same command again to keep waiting`;
        return { exitCode: 75, stdout: o.json ? JSON.stringify({ ok: false, error: { code: "timeout", message } }) : message };
      } catch (error) {
        if (!ctx.signal?.aborted) return renderResult("request", { ok: false, error: { code: "not-found", message: String(error) } }, !!o.json);
        const withdrawn = await invoke("release", { threadId: caller, leaseId: requestId });
        if (!withdrawn.ok) {
          const current = await invoke("waitStatus", { requestId });
          const lease = current.ok ? (current.data as WaitStatus).lease : undefined;
          if (lease) await invoke("release", { threadId: caller, leaseId: lease.id });
        }
        return renderResult("request", { ok: false, error: { code: "not-found", message: String(error) } }, !!o.json);
      }
    } }),
    acquire: cliCommand({ summary: "Acquire a use and wait for a slot", options: {
      json, thread, pool, job: { type: "string", required: true, description: "Job description" },
      est: { type: "duration", defaultUnit: "m", required: true, description: "Estimated duration" }, priority, device,
      direct: { type: "boolean", description: "Acquire directly without slots-run (required for direct heavy acquires; optional in other pools)" },
      "path-trigger": { type: "enum", values: PATH_TRIGGERS, description: "Internal: wrapper path trigger category" },
      "path-class": { type: "enum", values: PATH_CLASSES, description: "Internal: wrapper path class" },
      "grant-host": { type: "boolean", description: "Internal: include the physical host in a local wrapper grant" },
      "command-name": { type: "string", description: "Internal: executable name sent by slots-run" },
      "wrapper-version": { type: "string", description: "Version supplied by a printed slots-run wrapper" },
      "target-host": { type: "string", description: "Heavy only: book this configured host ID, without fallback" },
      place: { type: "enum", values: ["project", "auto", "local"], description: "Placement policy" },
      anywhere: { type: "boolean", description: "Allow another machine" },
      local: { type: "boolean", description: "Stay on this machine with an allowed --local-reason" },
      "local-reason": { type: "string", description: LOCAL_OVERRIDE_REASONS.join(", ") },
      needs: { type: "string", description: "Comma-separated required tools" },
      spill: { type: "boolean", description: "heavy only: when this machine is full, allow a lease on another configured machine (slots-run then runs the command there)" },
      why: { type: "enum", values: [...WRAPPER_REASONS], description: "slots-run only: why this heavy run stays local" },
      "retry-of": { type: "string", description: "slots-run only: the remote use this local retry replaces" },
      "clock-check": { type: "boolean", description: "slots-run only: this run checks the remote Docker clock first" },
      timeout: { type: "duration", defaultUnit: "m", description: "Wait deadline (default 30m, maximum 60m)" },
    }, async run(i, c) {
      if (i.options.thread && c.threadId && i.options.thread !== c.threadId) return renderResult("acquire", foreign(c.threadId), !!i.options.json);
      const o = i.options, caller = o.thread ?? c.threadId, timeout = o.timeout ?? 1800000;
      if (timeout <= 0 || timeout > 3600000) return renderResult("acquire", { ok: false, error: { code: "invalid-input", message: "timeout must be positive and at most 60m" } }, !!o.json);
      const targetHostId = o["target-host"];
      if (targetHostId !== undefined && (o.anywhere || o.spill || o.local || [o.place, o["local-reason"], o.why, o["retry-of"]].some(value => value !== undefined))) {
        return renderResult("acquire", { ok: false, error: { code: "invalid-input", message: "--target-host cannot be combined with placement or wrapper flags" } }, !!o.json);
      }
      const place = o.local ? "local" : o.anywhere || o.spill ? "auto" : o.place;
      const localReason = o["local-reason"] ?? (o.local ? "" : undefined);
      const params: Record<string, unknown> = { threadId: caller, pool: o.pool, job: o.job, estMs: o.est, ...(targetHostId === undefined ? {} : { targetHostId }), ...(o.priority ? { priority: o.priority } : {}), ...(o.device ? { device: o.device } : {}), ...(place ? { place } : {}), ...(localReason === undefined ? {} : { localReason }), ...(o.needs ? { needs: o.needs.split(",") } : {}), ...(o.why ? { why: o.why } : {}), ...(o["retry-of"] ? { retryOf: o["retry-of"] } : {}), ...(o["clock-check"] ? { clockCheck: true } : {}) };
      const client = { direct: o.direct, wrapperVersion: o["wrapper-version"], commandName: o["command-name"], trigger: o["path-trigger"], pathClass: o["path-class"] };
      const deadline = Date.now() + timeout;
      // Only the wrapper of this Slots version reads the card; looked up beside the acquire, and a failed lookup changes nothing else.
      const cardLookup = o.pool === "heavy" && o["wrapper-version"] !== undefined && caller ? cardOf?.(caller).catch(() => undefined) : undefined;
      let result = await call("acquire", params, c, true, client);
      const warning = result.ok ? result.warning : undefined;
      const withWarning = (output: PluginCliResult): PluginCliResult =>
        warning ? { ...output, stderr: warning } : output;
      while (result.ok && (result.data as UseOutcome).kind === "busy" && Date.now() < deadline && !c.signal?.aborted) {
        try { await sleep(Math.min(3000, deadline - Date.now()), undefined, { signal: c.signal }); } catch { return { exitCode: 1, stdout: "canceled" }; }
        result = await call("acquire", params, c, true, client);
      }
      if (result.ok && (result.data as UseOutcome).kind === "busy") return withWarning({ exitCode: 75, stdout: "lease busy; timed out" });
      if (!result.ok) return renderResult("acquire", result, !!o.json);
      const initial = result.data as Exclude<UseOutcome, { kind: "busy" }>, useId = initial.useId;
      const use = { threadId: caller, useId };
      let ttl: number | undefined;
      const success = async (outcome: AcquireGrant, interval: number) => {
        const renewSeconds = Math.max(30, Math.floor(interval / 3000)), card = await cardLookup;
        const host = targetHostId !== undefined || outcome.lease.homeHostId ? ` host ${outcome.lease.hostId}` : o["grant-host"] ? ` local-host ${outcome.lease.hostId}` : "";
        return withWarning({ exitCode: 0, stdout: o.json ? JSON.stringify({ ok: true, data: { ...outcome, renewSeconds, ...(card ? { card } : {}) }, warning })
          : `use ${useId} lease ${outcome.lease.id} renew ${renewSeconds}${host}${host && card ? ` card ${card}` : ""}` });
      };
      const failUse = async (failure: Result<never>): Promise<PluginCliResult> => {
        await invoke("done", use);
        return withWarning(renderResult("acquire", failure, !!o.json));
      };
      const interrupted = async (detached?: Result<unknown>): Promise<PluginCliResult> => {
        if (initial.kind !== "queued" || !stoppedByPluginLifecycle(c.signal)) {
          return failUse({ ok: false, error: { code: "not-found", message: "canceled" } });
        }
        const unconfirmed = () => withWarning(acquireRetry("Slots reloaded while waiting. Queue position could not be confirmed; retry the same command.", !!o.json));
        try { detached ??= await invoke("detach", use); }
        catch { return unconfirmed(); } // The old instance may already be closing. Let the original use expire.
        if (!detached.ok) return unconfirmed();
        const outcome = detached.data as DetachedAcquire;
        if (outcome.kind === "leased") {
          // A reload can interrupt the first status lookup before we know the host's renewal interval.
          const grantedUse = outcome.lease.uses?.find(entry => entry.id === useId);
          const interval = ttl ?? (grantedUse && grantedUse.expiresAt - grantedUse.startedAt);
          return interval ? success(outcome, interval) : unconfirmed();
        }
        const grace = ttl === undefined ? "one heartbeat interval" : `${ttl / 60000}m`;
        return withWarning(acquireRetry(`Slots reloaded while waiting at position ${outcome.position}; retry the same command within ${grace} to keep it.`, !!o.json));
      };
      try {
        const home = initial.kind === "queued" ? initial.request.hostId
          : targetHostId !== undefined ? initial.lease.hostId : initial.lease.homeHostId ?? initial.lease.hostId;
        const started = await invoke("waitStatus", { hostId: home });
        if (started.ok) ttl = (started.data as WaitStatus).heartbeatIntervalMs;
        if (c.signal?.aborted) return interrupted();
        if (!started.ok) return failUse(started);
        if (ttl === undefined) return failUse({ ok: false, error: { code: "not-found", message: "Host settings not found" } });
        if (initial.kind === "leased") return success(initial, ttl);
        const requestId = initial.request.id;
        const renewMs = Math.max(30, Math.floor(ttl / 3000)) * 1000;
        let lastRenew = Date.now();
        while (Date.now() < deadline) {
          await sleep(Math.min(3000, deadline - Date.now()), undefined, { signal: c.signal });
          // Poll this request read-only; heartbeatUse (a mutating, persisted call) only on grant, on renewal, or when the use vanished.
          const polled = await invoke("waitStatus", { requestId });
          if (c.signal?.aborted) return interrupted();
          if (!polled.ok) return failUse(polled);
          const { lease, request } = polled.data as WaitStatus;
          const useAlive = !!(lease ?? request)?.uses?.some(u => u.id === useId);
          if (!lease && useAlive && Date.now() - lastRenew < renewMs) continue;
          result = await invoke("heartbeatUse", use);
          lastRenew = Date.now();
          if (c.signal?.aborted) return interrupted();
          if (!result.ok) return failUse(result);
          const outcome = result.data as UseOutcome;
          if (outcome.kind === "leased") return success(outcome, ttl);
        }
        if (c.signal?.aborted) return interrupted();
        result = await invoke("detach", use);
        if (c.signal?.aborted) return interrupted(result);
        if (!result.ok) return renderResult("acquire", result, !!o.json);
        const outcome = result.data as DetachedAcquire;
        if (outcome.kind === "leased") return success(outcome, ttl);
        return withWarning(acquireRetry(`still queued at position ${outcome.position}; retry within ${ttl / 60000}m to keep it`, !!o.json));
      } catch (error) {
        if (c.signal?.aborted) return interrupted();
        return failUse({ ok: false, error: { code: "not-found", message: String(error) } });
      }
    } }),
    done: cliCommand({ summary: "Finish a wrapper use", options: { json, thread,
      outcome: { type: "string", description: "Internal: observed wrapper outcome" },
      "setup-error": { type: "string", description: "Internal: setup failure code" },
      "setup-step": { type: "enum", values: SETUP_STEPS, description: "Internal: preparation phase that failed; only with --outcome setup-failed" },
    }, positionals: id("use"), async run(i,c) {
      const error = i.options["setup-error"];
      if (error !== undefined && (!isSetupError(error) || i.options.outcome !== "setup-failed")) return { exitCode: 1, stdout: "Invalid --setup-error or outcome" };
      const step = i.options["setup-step"];
      if (step !== undefined && i.options.outcome !== "setup-failed") return { exitCode: 1, stdout: "--setup-step goes only with --outcome setup-failed" };
      const result = await call("done", { threadId: i.options.thread, useId: i.positionals.use }, c, true, { outcome: i.options.outcome, ...(error !== undefined ? { setupError: error } : {}), ...(step !== undefined ? { setupStep: step } : {}) });
      if (!result.ok && result.error.code === "not-found") return { exitCode: 0, stdout: i.options.json ? JSON.stringify(result) : "Done." };
      return renderResult("done", result, !!i.options.json);
    } }),
    input: cliCommand({ summary: "slots-run only: record what a run did with a declared --input (staged, refused, modified-discarded, check-unknown)", options: { json, thread,
      use: { type: "string", required: true, description: "Use ID" }, event: { type: "enum", values: INPUT_REPORTS, required: true, description: "What happened" },
      files: { type: "integer", min: 0, max: 1000, description: "Files carried (staged)" }, bytes: { type: "integer", min: 0, max: 10485760, description: "Bytes carried (staged)" },
      class: { type: "string", description: `Root classes of the carried inputs, comma-separated: ${INPUT_CLASSES.join(", ")} (staged)` },
      reason: { type: "enum", values: INPUT_REFUSALS, description: "Why the input stays local (refused)" } },
    async run(i, c) {
      const o = i.options, classes = o.class === undefined ? undefined : o.class.split(",").filter(Boolean);
      return renderResult("input", await call("input", { threadId: o.thread, useId: o.use, event: o.event, ...(o.files !== undefined ? { files: o.files } : {}), ...(o.bytes !== undefined ? { bytes: o.bytes } : {}),
        ...(classes ? { classes } : {}), ...(o.reason ? { reason: o.reason } : {}) }, c), !!o.json);
    } }),
    wrapper: cliCommand({ summary: "Print the slots-run shell wrapper", options: {}, async run() {
      if (process.platform === "win32") return { exitCode: 1, stdout: "slots-run requires macOS or Linux" };
      const wrapper = await readFile(new URL(import.meta.url.includes("/dist/") ? "../slots-run.sh" : "./slots-run.sh", import.meta.url), "utf8");
      return { exitCode: 0, stdout: wrapper.replace("wrapper_version='@SLOTS_WRAPPER_VERSION@'", `wrapper_version='${slotsVersion}'`) };
    } }),
    release: cliCommand({ summary: "Release one lease or cancel one queued request; without an ID only when you hold exactly one", options: { json, thread, all: { type: "boolean", description: "Release every lease and cancel every request of your thread" } }, positionals: id("id", false),
      async run(i, c) { return renderResult("release", await call("release", { threadId: i.options.thread, ...(i.positionals.id ? { leaseId: i.positionals.id } : {}), ...(i.options.all ? { all: true } : {}) }, c), !!i.options.json); } }),
    heartbeat: cliCommand({ summary: "Extend held leases or a use", options: { json, thread, use: { type: "string", description: "Use ID" },
      "mirror-wait": { type: "integer", min: 0, max: 9999999999, description: "slots-run only, with --use: epoch seconds since which the run waits for its work mirror; 0 clears" } }, async run(i,c) {
      const wait = i.options["mirror-wait"];
      if (wait !== undefined && !i.options.use) return { exitCode: 1, stdout: "--mirror-wait goes only with --use" };
      if (!i.options.use) return renderResult("heartbeat", await call("heartbeat", { threadId: i.options.thread }, c), !!i.options.json);
      const result = await call("heartbeatUse", { threadId: i.options.thread, useId: i.options.use, ...(wait !== undefined ? { mirrorWaitSince: wait * 1000 } : {}) }, c);
      const output = renderResult("heartbeatUse", result, !!i.options.json);
      if (!result.ok && (result.error.code === "not-found" || result.error.code === "forbidden")) output.exitCode = 2;
      return output;
    } }), gate: simple("gate", "Take a fresh machine sample; exit 1 on failure"),
    status: cliCommand({ summary: "Show pools, queue, gate and effective settings; `bb slots status --mine` shows only your requests, leases and uses",
      options: { json, thread: { ...thread, description: "Only with --mine, and only your own thread ID; it may be omitted and does not replace the BB thread context" }, mine: { type: "boolean", description: "Only your thread's requests, leases and uses on every machine: queued or granted, position, held/capacity, stored reason" } },
      async run(i, c) {
        if (!i.options.mine) return renderResult("status", await invoke("status", {}), !!i.options.json);
        return renderResult("statusMine", await invoke("status", { mine: true, ...(i.options.thread ? { threadId: i.options.thread } : {}) }, false, undefined, c.signal, c.threadId), !!i.options.json);
      } }),
    transfer: cliCommand({ summary: "Transfer a lease to a QA child", options: { json, thread, to: { type: "string", required: true, description: "Child thread ID" }, lease: { type: "string", description: "Lease ID (required if ambiguous)" } },
      async run(i,c) { return renderResult("transfer", await call("transfer", { threadId: i.options.thread, toThreadId: i.options.to, ...(i.options.lease ? { leaseId: i.options.lease } : {}) }, c), !!i.options.json); } }),
    port: simple("port", "Lease an available loopback port for a held lease"),
    prioritize: cliCommand({ summary: "Change queue priority (manager only; other agents ask the manager)", options: { json, priority: { ...priority, required: true } }, positionals: id("request"),
      async run(i,c) { return renderResult("prioritize", await call("prioritize", { requestId: i.positionals.request, priority: i.options.priority },c,false), !!i.options.json); } }),
    revoke: cliCommand({ summary: "Revoke a lease with a reason (manager only; other agents ask the manager)", options: { json, reason: { type: "string", required: true, description: "Reason sent to the holder" } }, positionals: id("lease"),
      async run(i,c) { return renderResult("revoke", await call("revoke", { leaseId: i.positionals.lease, reason: i.options.reason },c,false), !!i.options.json); } }),
    grant: cliCommand({ summary: "Grant out of queue order; still checks capacity and gate (manager only)", options: { json }, positionals: id("request"),
      async run(i,c) { return renderResult("grant", await call("grant", { requestId: i.positionals.request },c,false), !!i.options.json); } }),
    capacity: cliCommand({ summary: "Persist pool capacity without revoking live leases (manager only)", options: { json, pool, "with-model": { type: "integer", min: 0, max: 10000, description: "Heavy capacity while a model is running" }, host: { type: "string", description: "Another machine listed in remoteHosts (id or name); default this Mac" } }, positionals: [{ name: "count", description: "Nonnegative capacity", required: false }],
      async run(i,c) {
        let hostId: string | undefined;
        if (i.options.host) {
          const status = await invoke("status", {});
          const hosts = status.ok ? (status.data as StatusView).leaseHosts ?? {} : {};
          hostId = Object.keys(hosts).find(id => id === i.options.host) ?? Object.keys(hosts).find(id => hosts[id].name === i.options.host);
          if (!hostId) return renderResult("setCapacity", { ok: false, error: { code: "not-found", message: `Machine ${i.options.host} is not in remoteHosts; add it with \`bb slots config set remoteHosts <host_id>=<n>\`` } }, !!i.options.json);
        }
        return renderResult("setCapacity", await call("setCapacity", { pool: i.options.pool, capacity: i.options["with-model"] ?? Number(i.positionals.count), ...(i.options["with-model"] !== undefined ? { withModel: true } : {}), ...(hostId ? { hostId } : {}) },c,false), !!i.options.json); } }),
    clock: cliCommand({ summary: "Docker clock check of a remote run (slots-run uses begin, step, end and confirm); release is for the manager only", options: { json, thread,
        use: { type: "string", description: "Use ID" }, profile: { type: "string", description: "Colima profile" }, "machine-id": { type: "string", description: "VM /etc/machine-id" },
        result: { type: "enum", values: ["in-range", "synced", "still-skewed", "failed", "skipped"], description: "Check result" }, "step-state": { type: "enum", values: ["none", "finished", "fenced", "unknown"], description: "What is known about the clock step" },
        before: { type: "string", description: "Skew range before, low,high microseconds" }, after: { type: "string", description: "Skew range after, low,high microseconds" },
        offset: { type: "string", description: "Applied step, microseconds" }, detail: { type: "string", description: "Short cause" }, token: { type: "string", description: "Clock token" },
        host: { type: "string", description: "Machine (release)" }, reason: { type: "string", description: "What you checked by hand (release)" } },
      positionals: [{ name: "operation", description: "begin, step, end, confirm or release", required: true }],
      async run(i, c) {
        const o = i.options, op = i.positionals.operation, json = !!o.json;
        const bad = (message: string) => renderResult("clock", { ok: false, error: { code: "invalid-input", message } }, json);
        const range = (value?: string) => value === undefined ? undefined : /^-?\d+,-?\d+$/.test(value) ? value.split(",").map(Number) as [number, number] : null;
        if (op === "release") return o.host && o.reason ? renderResult("clock", await call("clockRelease", { hostId: o.host, reason: o.reason }, c, false), json) : bad("release needs --host and --reason");
        if (!o.use) return bad(`${op} needs --use`);
        const base = { threadId: o.thread, useId: o.use };
        if (op === "begin") return renderResult("clock", await call("clockBegin", base, c), json);
        if (op === "step") return o.profile && o["machine-id"] ? renderResult("clock", await call("clockStep", { ...base, profile: o.profile, machineId: o["machine-id"] }, c), json) : bad("step needs --profile and --machine-id");
        if (op === "confirm") return o.token ? renderResult("clock", await call("clockConfirm", { ...base, token: o.token }, c), json) : bad("confirm needs --token");
        if (op !== "end") return bad("operation must be begin, step, end, confirm or release");
        const before = range(o.before), after = range(o.after);
        if (!o.result || !o["step-state"] || before === null || after === null || (o.offset !== undefined && !/^-?\d+$/.test(o.offset))) return bad("end needs --result and --step-state; --before/--after take low,high and --offset an integer");
        return renderResult("clock", await call("clockEnd", { ...base, result: o.result, stepState: o["step-state"], ...(before ? { beforeUs: before } : {}), ...(after ? { afterUs: after } : {}),
          ...(o.offset !== undefined ? { offsetUs: Number(o.offset) } : {}), ...(o.detail ? { detail: o.detail.slice(0, 200) } : {}) }, c), json);
      } }),
    run: cliCommand({ summary: "slots-run internals: `register --use <id>` prints a registration id or `none <reason>`; `bind` records a local process proof", options: { json, thread, use: { type: "string", description: "Use ID" }, host: { type: "string", description: "Machine the command runs on (remote runs); must be the lease's machine" }, reg: { type: "string", description: "Registration ID" }, pid: { type: "integer", min: 2, max: 2147483647, description: "Group leader PID" }, launcher: { type: "integer", min: 2, max: 2147483647, description: "Launcher PID" }, why: { type: "enum", values: ["ps", "runs-dir", "write", "other"], description: "Proof failure" } },
      positionals: [{ name: "operation", description: "register", required: true }],
      async run(i, c) {
        if (i.positionals.operation === "bind") {
          const o = i.options;
          if (!o.use || !o.reg || !/^reg-[a-z0-9]{24}$/.test(o.reg) || !o.pid || !o.launcher) return { exitCode: 1, stdout: "invalid bind arguments" };
          const result = await call("runBind", { threadId: o.thread, useId: o.use, regId: o.reg, pid: o.pid, launcherPid: o.launcher, ...(o.why ? { why: o.why } : {}) }, c);
          const rendered = renderResult("runBind", result, !!o.json);
          return result.ok && !(result.data as { bound: boolean }).bound ? { ...rendered, exitCode: 1 } : rendered;
        }
        if (i.positionals.operation !== "register" || !i.options.use) return renderResult("runRegister", { ok: false, error: { code: "invalid-input", message: "usage: run register --use <id>" } }, !!i.options.json);
        return renderResult("runRegister", await call("runRegister", { threadId: i.options.thread, useId: i.options.use, ...(i.options.host ? { hostId: i.options.host } : {}) }, c), !!i.options.json);
      } }),
    mirror: cliCommand({ summary: "Recover files left only in a work mirror on another machine: `recover --host <machine> (--key <key> | --worktree [<path>]) [--dry-run]` saves them into a verified backup and removes the marker; `recover --host <machine> --dry-run` alone lists the old markers",
      options: { json, host: { type: "string", required: true, description: "Machine that holds the mirror" }, key: { type: "string", description: "Mirror key (16 hex digits, -git after them for a Git snapshot run)" }, worktree: { type: "boolean", description: "Recover the mirrors of a worktree; the worktree is the path after the flag, default the current directory" }, "dry-run": { type: "boolean", description: "Show what would happen and change nothing" } },
      positionals: [{ name: "operation", description: "recover", required: true }, { name: "path", description: "Worktree path for --worktree" }],
      async run(i, c) {
        const o = i.options, asJson = !!o.json;
        const bad = (message: string) => renderResult("mirrorRecover", { ok: false, error: { code: "invalid-input", message } }, asJson);
        if (i.positionals.operation !== "recover") return bad("usage: mirror recover --host <machine> (--key <key> | --worktree [<path>]) [--dry-run]");
        if (o.key !== undefined && o.worktree) return bad("choose --key or --worktree, not both");
        if (o.key !== undefined && !MIRROR_KEY.test(o.key)) return bad("--key is 16 hexadecimal digits, with -git after them for a Git snapshot run");
        if (i.positionals.path !== undefined && !o.worktree) return bad("a path goes with --worktree");
        const finish = (results: MirrorRecoverOutput[]) => {
          const rendered = renderResult("mirrorRecover", { ok: true, data: results }, asJson);
          return results.some(r => r.result === "refused" && (!o["dry-run"] || r.code !== "no-marker")) ? { ...rendered, exitCode: 1 } : rendered;
        };
        const ask = (mode: "list" | "plan" | "apply", key?: string) => call("mirrorRecover", { hostId: o.host, mode, ...(key ? { key } : {}) }, c, false);
        if (o.key === undefined && !o.worktree) {
          if (!o["dry-run"]) return bad("without --key or --worktree only --dry-run is allowed: it lists the markers on that machine and changes nothing");
          const listed = await ask("list");
          return listed.ok ? finish([listed.data as MirrorRecoverOutput]) : renderResult("mirrorRecover", listed, asJson);
        }
        let keys: string[];
        if (o.key !== undefined) keys = [o.key];
        else {
          // A relative path is the caller's: it is resolved against the directory the command was typed in, not the plugin process's.
          const top = await gitToplevel(resolvePath(c.cwd ?? process.cwd(), i.positionals.path ?? "."));
          if (!top) return bad("--worktree: that path is not in a git worktree");
          const candidates = worktreeKeys(top);
          const listed = await ask("list");
          if (!listed.ok) return renderResult("mirrorRecover", listed, asJson);
          const view = listed.data as Extract<MirrorRecoverOutput, { result: "list" }>;
          // A machine with more markers than the list shows is asked about both keys directly.
          keys = view.total > view.markers.length ? candidates : candidates.filter(k => view.markers.some(m => m.key === k));
          if (!keys.length) return { exitCode: 0, stdout: asJson ? JSON.stringify({ ok: true, data: [] }) : "No unreturned marker for this worktree on that machine." };
        }
        const results: MirrorRecoverOutput[] = [];
        for (const key of keys) {
          const answer = await ask(o["dry-run"] ? "plan" : "apply", key);
          if (!answer.ok) {
            // What an earlier key already did stays in the answer: its backup folder is where the files are now.
            if (!results.length) return renderResult("mirrorRecover", answer, asJson);
            const text = [...results.map(r => recoverLines(r).join("\n")), `Stopped at ${key}: ${answer.error.message}`].join("\n\n");
            return { exitCode: 1, stdout: asJson ? JSON.stringify({ ok: false, error: answer.error, completed: results, key }) : text };
          }
          const out = answer.data as MirrorRecoverOutput;
          if (!(o.worktree && out.result === "refused" && out.code === "no-marker")) results.push(out);
        }
        if (!results.length) return { exitCode: 0, stdout: asJson ? JSON.stringify({ ok: true, data: [] }) : "No unreturned marker for this worktree on that machine." };
        return finish(results);
      } }),
    orphans: cliCommand({ summary: "Orphan sweep report (read only)", options: { json, refresh: { type: "boolean", description: "Probe now" }, host: { type: "string", description: "Machine to probe" } }, async run(i, c) { const method = i.options.refresh ? "orphansRefresh" : "orphans"; return renderResult(method, await call(method, i.options.refresh && i.options.host ? { hostId: i.options.host } : {}, c, false), !!i.options.json); } }),
    "window-check": cliCommand({ summary: "Check a machine before or during a window", options: { json, host: { type: "string", required: true, description: "Machine to probe" }, lease: { type: "string", description: "Your heavy lease to exclude" } }, async run(i, c) { return renderResult("windowCheck", await call("windowCheck", { hostId: i.options.host, ...(i.options.lease !== undefined ? { leaseId: i.options.lease } : {}) }, c, false), !!i.options.json); } }),
    explain: cliCommand({ summary: "Why did a run go where it went and how did each attempt end: the remote use and its local retry from either ID, e.g. `bb slots explain use-123` (read only, journal of 14 days)", options: { json },
      positionals: [{ name: "useId", description: "Use ID, e.g. use-123", required: true }],
      async run(i, c) { return renderResult("explain", await call("explain", { useId: i.positionals.useId }, c, false), !!i.options.json); } }),
    placement: cliCommand({ summary: "Count heavy runs per machine and placement reason in a window (default the last 24 h); --summary gives runs, slot time and this Mac's avoidable share per machine", options: { json, summary: { type: "boolean", description: "Only per machine: runs, slot time (avoidable apart) and this Mac's avoidable share of runs, e.g. `bb slots placement --summary --since 168h`" }, since: { type: "string", description: "Duration (24h) or ISO UTC time" }, until: { type: "string", description: "ISO UTC time; default now" }, project: { type: "string", description: "Exact BB project ID: count only that project's runs and report runs of unknown project apart" } },
      async run(i, c) {
        const now = Date.now(), until = i.options.until ? Date.parse(i.options.until) : undefined;
        if (until !== undefined && (!/^\d{4}-\d\d-\d\dT/.test(i.options.until!) || !Number.isFinite(until))) return renderResult("placement", { ok: false, error: { code: "invalid-input", message: "until must be an ISO UTC time, e.g. 2026-12-01T21:00:00Z" } }, !!i.options.json);
        return renderResult(i.options.summary ? "placementBrief" : "placement", await call("placement", { since: parseSince(i.options.since ?? "24h", now), ...(until !== undefined ? { until } : {}), ...(i.options.project !== undefined ? { projectId: i.options.project } : {}), ...(i.options.summary ? { summary: true } : {}) }, c, false), !!i.options.json);
      } }),
    cpu: cliCommand({ summary: "Per-minute whole-machine CPU use of this Mac and the machines in remoteHosts (read only, kept 7 days); --summary gives the share of valid records and the count per flag",
      options: { json, host: { type: "string", description: "One machine id; default every machine" }, since: { type: "string", description: "Duration (1h) or ISO UTC time; default 1h" }, until: { type: "string", description: "ISO UTC time; default now" },
        limit: { type: "integer", min: 1, max: 10080, description: "Records per machine per page (default and maximum 10080)" }, cursor: { type: "string", description: "Next-page cursor of one machine (needs --host)" },
        summary: { type: "boolean", description: "Only per machine: records, valid, share valid and the count per flag" } },
      async run(i, c) {
        const now = Date.now(), bad = (message: string) => renderResult("cpu", { ok: false, error: { code: "invalid-input", message } }, !!i.options.json);
        let until: number | undefined;
        if (i.options.until) { until = cpuEndpoint(i.options.until); if (until === undefined) return bad("until must be an ISO UTC time, e.g. 2026-12-01T21:00:00Z, or milliseconds since the epoch"); }
        let since: number;
        try { since = cpuEndpoint(i.options.since ?? "") ?? parseSince(i.options.since ?? "1h", now); } catch (error) { return bad(String(error instanceof Error ? error.message : error)); }
        const base = { since, ...(until !== undefined ? { until } : {}), ...(i.options.host !== undefined ? { hostId: i.options.host } : {}), ...(i.options.limit !== undefined ? { limit: i.options.limit } : {}) };
        if (!i.options.summary) return renderResult("cpu", await call("cpu", { ...base, ...(i.options.cursor !== undefined ? { cursor: i.options.cursor } : {}) }, c, false), !!i.options.json);
        if (i.options.cursor !== undefined) return bad("--summary reads every page itself; drop --cursor");
        const first = await call("cpu", base, c, false);
        if (!first.ok) return renderResult("cpu", first, !!i.options.json);
        const view = first.data as CpuView, hosts: CpuHostSummary[] = [];
        // Every page reads the same range: the first response's resolved `until`, so a default "now" does not move between pages.
        const pageBase = { ...base, until: view.until };
        for (const h of view.hosts) {
          let records = [...h.records], skipped = h.skipped, next = h.next;
          while (next) {
            const more = await call("cpu", { ...pageBase, hostId: h.hostId, cursor: next }, c, false);
            if (!more.ok) return renderResult("cpu", more, !!i.options.json);
            const part = (more.data as CpuView).hosts[0];
            if (part.next === next) return bad(`the cursor ${next} of ${h.hostId} did not advance; the summary would be incomplete`);
            records = records.concat(part.records); skipped += part.skipped; next = part.next;
          }
          hosts.push({ hostId: h.hostId, local: h.local, skipped, ...summarizeCpu(records) });
        }
        return renderResult("cpuSummary", { ok: true, data: { since: view.since, until: view.until, sampling: view.sampling, hosts } }, !!i.options.json);
      } }),
    "local-model-readiness": cliCommand({ summary: "Read-only check: would Slots grant a new local-model lease on this exact device now? Prints ready or not_ready with a reason; both exit 0", options: { json,
        host: { type: "string", required: true, description: "BB server host id that serves the local-model queue" }, device: { type: "string", required: true, description: "Registered device name or `local`, exactly as acquire takes it" } },
      async run(i, c) { return renderResult("localModelReadiness", await call("localModelReadiness", { hostId: i.options.host, device: i.options.device }, c, false), !!i.options.json); } }),
    log: cliCommand({ summary: "Read audit JSONL (retained 14 days)", options: { json, since: { type: "string", description: "Duration (2h) or ISO UTC time" }, limit: { type: "integer", min: 1, max: 1000, description: "Maximum events (1–1000, default 100)" } },
      async run(i,c) { return renderResult("log", await call("log", { ...(i.options.since ? { since: parseSince(i.options.since, Date.now()) } : {}), ...(i.options.limit !== undefined ? { limit: i.options.limit } : {}) },c,false), !!i.options.json); } }),
  } }));
}
