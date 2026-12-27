import { definePluginApp, experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useState, type ReactNode } from "react";
import { Button } from "./components/ui/button";
import { Card } from "./components/ui/card";
import { Summary } from "./components/ui/summary";
import { LoadingSkeleton, Skeleton } from "./components/ui/skeleton";
import { plural } from "./lib/plural";
import { cn } from "./lib/utils";
import type { AuditEvent, Lease, PlaceReason, PlacementSummary, PoolSnapshot, StatusView } from "./contract";
import { DEFAULT_SETTINGS, dockerHostLine, isShortRequest, openSlots, overText, presenceText, runsShort, shortPasses, voidedRuns } from "./contract";
import { SlotsSettings } from "./settings";
import { useStatus } from "./use-status";

export { duration } from "./lib/duration";
import { duration } from "./lib/duration";

function ThreadLink({ id, titles }: { id: string; titles: StatusView["titles"] }) {
  const navigate = useBbNavigate();
  return <Button type="button" variant="link" className="h-auto min-w-0 max-w-full p-0 text-inherit" onClick={() => navigate.toThread(id)}><span className="truncate" title={titles[id]}>{titles[id] || "thread"}</span></Button>;
}

const empty = "text-sm text-muted-foreground";
const badge = "rounded border px-1.5 py-0.5 text-xs font-medium";
const warning = "text-amber-700 dark:text-amber-400";
/** Short runs share the green of long ones; stripes and the badge tell them apart. */
const kindClass = { long: "border-emerald-600 bg-emerald-600", short: "border-emerald-600 bg-emerald-50 text-emerald-600 dark:bg-emerald-950" };
const shortBadge = "border-emerald-600 text-emerald-600";
const stripes = { backgroundImage: "repeating-linear-gradient(135deg, currentColor 0 3px, transparent 3px 5px)" };
function Square({ kind }: { kind: keyof typeof kindClass }) {
  return <span aria-hidden data-kind={kind} style={kind === "short" ? stripes : undefined} className={cn("mr-1.5 inline-block size-2.5 rounded-[3px] border", kindClass[kind])} />;
}
const poolName = (pool: string) => pool === "heavy" ? "Heavy jobs" : pool === "service" ? "Servers" : "Local model";
/** Card title; local-model names its device once another device is registered. */
const poolTitle = (pool: PoolSnapshot, split: boolean, view?: StatusView) => (pool.pool !== "local-model" ? poolName(pool.pool) : pool.device ? `Local model · ${pool.device}` : split ? "Local model · this Mac" : "Local model") +
  (view && pool.hostId !== view.localHostId ? ` · ${view.leaseHosts?.[pool.hostId]?.name ?? pool.hostId}` : "");

function Tile({ label, heading = label, value, className, children }: { label: string; heading?: string; value: ReactNode; className?: string; children: ReactNode }) {
  return <Card role="region" aria-label={label} className={cn("min-w-0 space-y-2 p-4", className)}>
    <h2 className={cn(empty, "truncate")}>{heading}</h2><div className="text-lg font-semibold tabular-nums sm:text-2xl">{value}</div>
    <div className="space-y-2 text-xs text-muted-foreground">{children}</div>
  </Card>;
}

function Meter({ label, text, value, threshold, max, lowerIsBetter = false }: { label: string; text: string; value: number; threshold: number; max: number; lowerIsBetter?: boolean }) {
  const bad = lowerIsBetter ? value >= threshold : value < threshold;
  const near = lowerIsBetter ? value >= threshold * 0.85 : value <= threshold * 1.15;
  const state = bad ? "Outside limit" : near ? "Near limit" : "Within limit";
  return <div className="space-y-1">
    <div className="flex flex-wrap justify-between gap-x-2"><span className="tabular-nums">{text}</span><span className={cn(bad ? "text-destructive" : near ? warning : "text-muted-foreground")}>{state}</span></div>
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} aria-valuetext={`${value}, ${state.toLowerCase()}`} className="relative h-1.5 rounded-full bg-muted">
      <div className={cn("h-full rounded-full", bad ? "bg-destructive" : near ? "bg-amber-500" : "bg-emerald-600")} style={{ width: `${Math.min(100, Math.max(0, value / max * 100))}%` }} />
      <span aria-hidden className="absolute -top-1 h-3.5 w-px bg-foreground" style={{ left: `${threshold / max * 100}%` }} />
    </div>
  </div>;
}

function gateOpen(view: StatusView, hostId: string) {
  const gate = view.gates[hostId], settings = view.hostSettings[hostId];
  // Another machine's check is its latest probe reading; with none, or one older than a minute, no check applies (as poolGateOpen).
  if (settings?.gated === false) return !gate?.latest || view.at - gate.latest.at > 60_000 || gate.latest.passed;
  return !!(gate?.latest?.passed && settings && gate.streak >= settings.gateSamples);
}

function machineState(view: StatusView) {
  const gate = view.gates[view.localHostId], settings = view.hostSettings[view.localHostId];
  const latest = gate?.latest;
  if (!latest || !settings) return "Checking… (waiting for the first reading)";
  if (latest.memFreePct < settings.memFreeMinPct) return `Low memory — ${Math.round(latest.memFreePct)}% free, needs ${settings.memFreeMinPct}%`;
  if (latest.load1 >= settings.loadMax) return `Busy — load ${latest.load1.toFixed(1)} is ${latest.load1 === settings.loadMax ? "at" : "above"} ${settings.loadMax}`;
  if (gateOpen(view, view.localHostId)) return "Ready for heavy work";
  return `Checking… (${gate.streak} of ${plural(settings.gateSamples, "check")})`;
}

const machine = (view: StatusView, hostId: string) => hostId === view.localHostId ? "This Mac" : view.leaseHosts?.[hostId]?.name ?? hostId;
/** Name of the preferred machine recorded with the run, never the current setting: it may have changed since. */
const preferName = (view: StatusView, hostId?: string) => hostId ? machine(view, hostId) : "the preferred machine";
const titleOf = (view: StatusView, threadId?: string) => threadId && view.titles[threadId] || "A session";
/** Why a run stayed on this Mac, in everyday words; `prefer` names the preferred machine. */
export function plainCause(reason: PlaceReason | undefined, prefer: string) {
  switch (reason) {
    case "flag": return "it asked to stay here";
    case "direct": return "it was started in a way that can only run here";
    case "not-git": return "it was started outside a git project";
    case "outside-path": return "it uses files outside its project folder";
    case "setup-failed": return `it could not be started on ${prefer}`;
    case "docker-clock": return `${prefer}'s clock was off`;
    case "held-lease": return "it joined work already running here";
    case "needs": return `${prefer} lacks a tool it needs`;
    case "project": return "its project is set to run here";
    case "prefer-busy": return `${prefer} was busy`;
    case "prefer-offline": return `${prefer} was offline`;
    case "no-prefer": return "no other machine is set up to take it";
    default: return undefined;
  }
}
/** "Why here" lines of a heavy job on this Mac: one line when its runs share a reason, else one per run. Runs count as `place` does. */
export function whyHere(lease: Lease, view: StatusView, now: number): string[] {
  if (lease.pool !== "heavy" || lease.hostId !== view.localHostId) return [];
  const own = { threadId: lease.holderThreadId, at: lease.grantedAt, reason: lease.placeReason };
  const uses = (lease.uses ?? []).map(use => ({ threadId: use.threadId, at: use.startedAt, reason: use.placeReason ?? lease.placeReason }));
  // A lease taken by slots-run is no run of its own (no `place`), also while it waits out its grace with no current use.
  const runs = lease.autoRelease ? uses : [own, ...uses];
  if (!runs.some(run => run.reason && run.reason !== "preferred")) return [];
  const prefer = preferName(view, lease.preferHost);
  if (new Set(runs.map(run => run.reason)).size === 1) return [`Why here: ${plainCause(runs[0].reason, prefer)}`];
  return ["Why here:", ...runs.map(run => {
    const cause = plainCause(run.reason, prefer);
    const who = run.threadId === lease.holderThreadId ? "" : `${titleOf(view, run.threadId)} · `;
    return `${who}${duration(now - run.at)}${cause ? `: ${cause}` : ""}`;
  })];
}
const byCount = <K extends string>(counts: Partial<Record<K, number>>) => (Object.entries(counts) as [K, number][]).sort((a, b) => b[1] - a[1]);
function PlacementCard({ summary, view }: { summary: PlacementSummary; view: StatusView }) {
  return <Card role="region" aria-label="Heavy work in the last 24 hours" className="space-y-3 p-4 sm:p-5">
    <h2 className="text-sm font-medium">Heavy work · last 24 h</h2>
    {summary.total === 0 ? <p className={empty}>No heavy runs in the last 24 hours.</p> : <ul className="space-y-3 text-sm">{byCount(summary.hosts).map(([hostId, runs]) => {
      const share = Math.round(runs / summary.total * 100);
      return <li key={hostId} className="space-y-1">
        <div className="flex items-baseline justify-between gap-2"><span className="font-medium">{machine(view, hostId)}</span><span className="tabular-nums">{plural(runs, "run")} · {share}%</span></div>
        <div role="img" aria-label={`${share}% of heavy runs`} className="h-1.5 rounded-full bg-muted"><div className="h-full rounded-full bg-primary" style={{ width: `${share}%` }} /></div>
      </li>;
    })}</ul>}
  </Card>;
}
const CLOCK_WARNING = { "still-skewed": "'s clock is still off after a fix", failed: "'s clock could not be fixed", unconfirmed: " takes no heavy work until its clock fix is confirmed", released: " takes heavy work again after a clock check" } as const;
export interface ActivityLine { who?: string; text: string; warn?: true }
/** One Recent activity line: a heavy run or a warning that needs attention; bookkeeping events give none. */
export function activityLine(event: AuditEvent, view: StatusView): ActivityLine | undefined {
  const title = titleOf(view, event.threadId), what = event.pool === "local-model" ? "the local model" : event.pool === "service" ? "a server" : "heavy work";
  const where = machine(view, event.hostId ?? view.localHostId);
  const warn = (text: string): ActivityLine => ({ text, warn: true });
  switch (event.type) {
    case "place": {
      if (event.hostId && event.hostId !== view.localHostId) return { who: title, text: `Ran on ${where}` };
      const prefer = preferName(view, event.preferHost), cause = plainCause(event.placeReason, prefer);
      return { who: title, text: !cause ? "Ran on this Mac" : event.avoidable ? `Ran on this Mac, though ${prefer} had room: ${cause}` : `Ran on this Mac: ${cause}` };
    }
    case "warn": return warn(`${title} stopped checking in; its place for ${what} will be freed soon`);
    case "expire": return warn(`${title} stopped checking in, so its place for ${what} was freed`);
    case "revoke": return warn(`${title}'s place for ${what} was taken back by the manager`);
    case "idle-lease": return warn(`${title} is holding a place for heavy work without using it`);
    case "unleased-load": return warn(`${where} is busy with heavy work that nobody booked`);
    case "clock-resync": { const result = event.clock?.result; return result && result in CLOCK_WARNING ? warn(where + CLOCK_WARNING[result as keyof typeof CLOCK_WARNING]) : undefined; }
    default: return undefined;
  }
}

function StatusContent({ view, now }: { view: StatusView; now: number }) {
  const [selectedMachine, selectMachine] = useState("");
  const settings = view.hostSettings[view.localHostId], latest = view.gates[view.localHostId]?.latest;
  const locals = view.pools.filter(pool => pool.hostId === view.localHostId && pool.pool === "local-model");
  const local = locals.length ? { leases: locals.flatMap(pool => pool.leases), capacity: locals.reduce((sum, pool) => sum + pool.capacity, 0) } : undefined;
  const servers = view.pools.find(pool => pool.hostId === view.localHostId && pool.pool === "service");
  const hostName = (hostId: string) => view.leaseHosts?.[hostId]?.name ?? hostId;
  // Heavy tile: every machine that can take work now; an offline machine's pool is left out, but its queued requests still wait.
  const heavies = view.pools.filter(pool => pool.pool === "heavy");
  const counted = heavies.filter(pool => pool.hostId === view.localHostId || view.hostSettings[pool.hostId]?.connected !== false);
  const heavyUsed = counted.reduce((sum, pool) => sum + pool.leases.length, 0), heavyCapacity = counted.reduce((sum, pool) => sum + openSlots(pool), 0);
  const heavyOver = counted.map(overText).find(Boolean);
  const heavyWaiting = heavies.reduce((sum, pool) => sum + pool.queue.length, 0);
  const perMachine = [...counted].sort((a, b) => Number(b.hostId === view.localHostId) - Number(a.hostId === view.localHostId));
  const localValue = !local ? "—" : local.capacity === 0 && !local.leases.length ? "No slots configured" : !local.leases.length ? "Free" : local.capacity > 1 ? `${local.leases.length} of ${local.capacity} in use` : "In use";
  const hostOrder = Object.keys(view.leaseHosts ?? {});
  // This Mac, then local-model devices (snapshot keeps registration order), then other hosts in leaseHosts order.
  const deviceHost = ({ device }: PoolSnapshot) => device ? view.deviceHosts?.[device] : undefined;
  const hostRank = (hostId: string) => hostId === view.localHostId ? 0 : 2 + (hostOrder.indexOf(hostId) + 1 || hostOrder.length + 1);
  // A matched device card follows its host's heavy card.
  const rank = (pool: PoolSnapshot) => deviceHost(pool) ? hostRank(deviceHost(pool)!) + 0.5 : pool.device ? 1 : hostRank(pool.hostId);
  const sections = new Map<string, { name: string; pools: PoolSnapshot[] }>();
  for (const pool of [...view.pools].sort((a, b) => rank(a) - rank(b))) {
    if (locals.length === 1 && pool === locals[0] && !pool.device && pool.capacity === 1 && !pool.leases.length && !pool.queue.length) continue;
    const mappedHost = deviceHost(pool), hostId = mappedHost ?? pool.hostId;
    const unlinked = !mappedHost && pool.device;
    const id = unlinked ? `device:${pool.device}` : `host:${hostId}`;
    const name = unlinked ? `${pool.device} · unlinked` : hostId === view.localHostId ? "This Mac" : `${hostName(hostId)}${view.hostSettings[hostId]?.connected === false ? " · offline" : ""}`;
    const section = sections.get(id);
    if (section) section.pools.push(pool);
    else sections.set(id, { name, pools: [pool] });
  }
  const activeId = sections.has(selectedMachine) ? selectedMachine : sections.keys().next().value;
  const active = activeId === undefined ? undefined : sections.get(activeId);
  const spare = Object.entries(view.hostSettings).filter(([hostId, host]) => hostId !== view.localHostId && host.connected !== false)
    .map(([hostId]) => ({ hostId, pool: view.pools.find(pool => pool.hostId === hostId && pool.pool === "heavy") }))
    .map(({ hostId, pool }) => ({ hostId, free: pool && pool.mode?.admitting !== false ? openSlots(pool) - pool.leases.length : 0 })).filter(host => host.free > 0);
  // A remote attempt that a local retry replaced is not a run of its own.
  const voided = voidedRuns(view.audit);
  const events = [...view.audit].sort((a, b) => b.at - a.at || b.seq - a.seq).filter(event => !(event.type === "place" && event.useId && voided.has(event.useId)))
    .flatMap(event => { const line = activityLine(event, view); return line ? [{ event, line }] : []; }).slice(0, 15);
  return <>
    {view.settingsWarnings?.map(message => <p key={message} role="alert" className="text-sm text-amber-700 dark:text-amber-400">{message}</p>)}
    <div className={cn("grid grid-cols-2 gap-3", servers ? "md:grid-cols-3 xl:grid-cols-[2fr_1fr_1fr_1fr]" : "xl:grid-cols-[2fr_1fr_1fr]")}>
      <Tile label="This Mac" heading={`This Mac${view.localHostName && view.localHostName !== view.localHostId ? ` · ${view.localHostName}` : ""}`} className={cn("col-span-2 xl:col-span-1", servers && "md:col-span-3")} value={<span className="block text-lg">{machineState(view)}</span>}>
        {latest && settings && <>
          <Meter label="Memory free" text={`Memory free ${Math.round(latest.memFreePct)}% · needs ${settings.memFreeMinPct}%`} value={latest.memFreePct} threshold={settings.memFreeMinPct} max={100} />
          <Meter label="Load (1 min)" text={`Load ${latest.load1.toFixed(1)} · limit ${settings.loadMax}`} value={latest.load1} threshold={settings.loadMax} max={Math.max(settings.loadMax * 1.25, latest.load1)} lowerIsBetter />
        </>}
        <p>{latest ? `Checked ${duration(now - latest.at)} ago` : "Waiting for the first machine reading."}</p>
      </Tile>
      <Tile label="Heavy slots" value={!counted.length ? "—" : heavyCapacity === 0 && !heavyUsed ? "No slots configured" : `${heavyUsed} of ${heavyCapacity} in use`}>
        <p>{heavyWaiting} waiting</p>
        {heavyOver && <p>{heavyOver}</p>}
        {perMachine.length > 1 && <ul className="space-y-0.5 tabular-nums">{perMachine.map(pool => {
          const short = pool.leases.filter(lease => runsShort(lease, now)).length;
          return <li key={pool.hostId}>{`${machine(view, pool.hostId)} · ${pool.leases.length}/${openSlots(pool)} in use`}{short > 0 && <> · <Square kind="short" />{short} short</>}</li>;
        })}</ul>}
      </Tile>
      <Tile label="Local model" value={localValue}>{local?.leases.length ? local.leases.map(lease => `${view.titles[lease.holderThreadId] || "thread"}${lease.device ? ` · ${lease.device}` : ""}`).join(", ") : "No active jobs"}</Tile>
      {servers && <Tile label="Servers summary" heading="Servers" className="col-span-2 md:col-span-1" value={`${servers.leases.length} of ${servers.capacity} in use`}>
        {servers.queue.length} waiting
      </Tile>}
    </div>
    {view.placementDay && <PlacementCard summary={view.placementDay} view={view} />}
    {sections.size > 1 && <div role="group" aria-label="Machines" className="inline-flex max-w-full flex-wrap gap-1 rounded-lg bg-[var(--surface-recessed,color-mix(in_oklab,var(--muted)_55%,transparent))] p-1 text-muted-foreground">
      {[...sections].map(([id, { name }]) => <Button key={id} type="button" variant="ghost" aria-pressed={id === activeId}
        className="h-7 max-w-full px-3 py-1 aria-pressed:bg-background aria-pressed:shadow-xs aria-pressed:hover:bg-background" onClick={() => selectMachine(id)}>
        <span className="truncate" title={name}>{name}</span>
      </Button>)}
    </div>}
    {active && <section key={activeId} className="space-y-2">
      <h2 className={sections.size > 1 ? "sr-only" : "pt-2 text-sm font-medium text-muted-foreground"}>{active.name}</h2>
      <div className="grid gap-3">{active.pools.map(pool => {
      const idle = !pool.leases.length && !pool.queue.length && pool.mode?.admitting !== false;
      const slots = openSlots(pool), over = overText(pool);
      const held = pool.leases.length, short = pool.leases.filter(lease => runsShort(lease, now)).length;
      const head = pool.queue[0], shortHead = head && isShortRequest(head, view.hostSettings[pool.hostId]?.capacities.heavy ?? 0);
      const reading = view.gates[pool.hostId]?.latest, checks = view.hostSettings[pool.hostId];
      const shortBlocked = !!reading && !!checks && !shortPasses(reading, checks.memFreeMinPct, checks.loadMax);
      // Short runs leave one slot to the others, unless a local model lowered the capacity below the usual one.
      const shortCapped = !!checks && pool.capacity >= checks.capacities.heavy && short >= slots - 1;
      const free = slots === 0 ? "No slots configured" : slots === 1 ? "Slot free" : `All ${plural(slots, "slot")} free`;
      return <Card role="region" aria-label={poolTitle(pool, locals.length > 1, view)} key={`${pool.hostId}/${pool.pool}/${pool.device ?? ""}`} className="min-w-0 space-y-2 px-4 py-3 sm:px-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="text-sm font-medium">{deviceHost(pool) ? `Local model · ${pool.device}` : poolName(pool.pool)}</h3>
        <div role="img" aria-label={`${held} of ${plural(slots, "slot")} in use${short ? `, ${short} short` : ""}`} className="flex flex-wrap gap-1.5">{Array.from({ length: Math.max(slots, held) }, (_, index) => {
          const kind = index < held - short ? "long" : index < held ? "short" : undefined;
          return <span data-held={index < held} data-kind={kind} key={index} style={kind === "short" ? stripes : undefined} className={cn("h-2.5 w-6 rounded-sm border", kind ? kindClass[kind] : "border-border bg-muted")} />;
        })}</div>
        <span className={cn(empty, "ml-auto flex flex-wrap gap-x-3 gap-y-1")}><span>{idle ? free : `${held} of ${slots} in use`}</span>{short > 0 && <>
          {held > short && <span><Square kind="long" />{held - short} long</span>}<span><Square kind="short" />{short} short</span></>}</span>
      </div>
      {pool.presence && <p className="text-xs text-muted-foreground">{presenceText(pool.presence, pool.capacity)}</p>}
      {over && <p className="text-xs text-muted-foreground">{over}</p>}
      {pool.pool === "heavy" && dockerHostLine(view, pool.hostId) && <p className="text-xs text-muted-foreground">{dockerHostLine(view, pool.hostId)}</p>}
      {pool.mode && <p className="text-xs text-muted-foreground">{pool.mode.reason === "model-queued" ? "No new heavy jobs: local model queued" : pool.mode.reason === "model-running" ? `Local model running · ${held} of ${pool.capacity} (normally ${pool.mode.high})` : `Local model running over ${view.modelHoldMinutes ?? 60} min: back to ${plural(pool.mode.high, "heavy job")}`}</p>}
      {pool.leases.length > 0 && <ul className="divide-y divide-border border-t border-border">{pool.leases.map(lease => {
        const elapsed = Math.max(0, now - lease.grantedAt), over = elapsed > lease.estMs;
        const heartbeatInterval = (view.hostSettings[lease.homeHostId ?? lease.hostId] ?? DEFAULT_SETTINGS).heartbeatIntervalMs;
        const warned = lease.warnedAt !== null;
        const renewalLate = warned || now - lease.lastHeartbeatAt >= heartbeatInterval;
        const renewalText = !renewalLate ? "renews automatically" : lease.expiresAt > now
          ? `expires in ${duration(lease.expiresAt - now)}`
          : `expired ${duration(now - lease.expiresAt)} ago`;
        const ports = view.ports.filter(port => port.hostId === lease.hostId && port.threadId === lease.holderThreadId);
        const reasons = whyHere(lease, view, now);
        return <li key={lease.id} className="space-y-1 py-2 last:pb-0 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <div className="flex min-w-0 flex-1 basis-64 items-center font-medium">{pool.pool === "heavy" && <Square kind={runsShort(lease, now) ? "short" : "long"} />}<ThreadLink id={lease.holderThreadId} titles={view.titles} />{runsShort(lease, now) && <span className={cn(badge, "ml-2 shrink-0", shortBadge)}>short</span>}</div>
            <div className="flex max-w-full items-center gap-2">
              <div role="progressbar" aria-label={`${lease.job} elapsed`} aria-valuemin={0} aria-valuemax={lease.estMs} aria-valuenow={Math.min(elapsed, lease.estMs)} aria-valuetext={`${duration(elapsed)} of ${duration(lease.estMs)}${over ? ", over estimate" : ""}, ${renewalText}${warned ? ", expiry warning sent" : ""}`} className="h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-muted"><div className={cn("h-full", over ? "bg-amber-500" : "bg-foreground/60")} style={{ width: `${Math.min(100, elapsed / lease.estMs * 100)}%` }} /></div>
              <p className="text-xs text-muted-foreground tabular-nums">{duration(elapsed)} of {duration(lease.estMs)} · {over && <span className={warning}>{duration(elapsed - lease.estMs)} over estimate · </span>}<span className={cn(renewalLate && warning)}>{renewalText}{warned && " · expiry warning sent"}</span></p>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <details className="min-w-0 flex-1 text-xs text-muted-foreground">
              <Summary className="w-fit flex-wrap">Job details {reasons.length === 1 && <span>· <span>{reasons[0]}</span></span>}</Summary>
              <div className="mt-1 space-y-1 break-words pl-5">
                <p className="text-sm text-foreground">{lease.job}</p>
                {reasons.length > 1 && <><p>{reasons[0]}</p><ul aria-label={`Why ${lease.job} runs here`}>{reasons.slice(1).map((line, index) => <li key={index}>{line}</li>)}</ul></>}
                {lease.holderThreadId !== lease.ownerThreadId && <p>Transferred to <ThreadLink id={lease.holderThreadId} titles={view.titles} /> from <ThreadLink id={lease.ownerThreadId} titles={view.titles} /></p>}
              </div>
            </details>
            {ports.length > 0 && <div className="flex flex-wrap justify-end gap-1">{ports.map(port => <span key={port.port} className={cn(badge, "text-muted-foreground")}>Port {port.port}</span>)}</div>}
          </div>
        </li>;
      })}</ul>}
      {pool.queue.length > 0 && <div className="space-y-2 border-t border-border pt-2">
          <h4 className="text-sm font-medium">Waiting · {pool.queue.length}</h4>
          {!pool.queue[0].blocked && <p className="text-xs text-muted-foreground">{pool.mode?.reason === "model-queued" ? `Next — local model queued on ${hostName(pool.hostId)}` : view.hostSettings[pool.hostId]?.grantMode === "manual" ? "Waiting for the manager to start it" : shortHead ? `Next — a short run, ${shortCapped ? "waiting: short runs hold all but one slot" : `waiting for ${shortBlocked ? "the machine check" : "a free slot"}`}` : !pool.device && pool.pool !== "service" && !gateOpen(view, pool.hostId) ? "Next — waiting for the machine check" : "Next — waiting for a free slot"}</p>}
          {pool.pool === "heavy" && pool.hostId === view.localHostId && spare.map(host => <p key={host.hostId} className="text-xs text-muted-foreground">{hostName(host.hostId)} has {plural(host.free, "free heavy slot")}, but the jobs waiting here can only run on this Mac.</p>)}
          <ol aria-label={`${poolTitle(pool, locals.length > 1, view)} queue`} className="divide-y divide-border">{pool.queue.map((request, index) => <li key={request.id} className="space-y-1 py-2 first:pt-0 last:pb-0 text-sm">
            <div className="flex flex-wrap items-baseline gap-2"><span className="text-xs text-muted-foreground">#{index + 1}</span><ThreadLink id={request.threadId} titles={view.titles} />{isShortRequest(request, view.hostSettings[pool.hostId]?.capacities.heavy ?? 0) && <span className={cn(badge, shortBadge)}>short</span>}{locals.length > 1 && pool.pool === "local-model" && !request.device && <span className={cn(badge, "text-muted-foreground")}>any device</span>}{request.priority !== "normal" && <span className={cn(badge, request.priority === "urgent" ? "border-destructive/30 text-destructive" : "border-amber-500/30 " + warning)}>{request.priority}</span>}</div>
            <p className="break-words">{request.job}</p><p className="text-xs text-muted-foreground tabular-nums">Estimate {duration(request.estMs)} · waiting {duration(now - request.createdAt)}</p>{request.blocked && <p className={cn("text-xs break-words", warning)}>{request.blocked}</p>}
          </li>)}</ol>
      </div>}
    </Card>;
    })}</div>
    </section>}
    {view.pools.length === 0 && <p className={empty}>No machines to show.</p>}
    <Card className="p-4 sm:p-5"><details>
      <Summary className="text-sm font-medium">Recent activity · {events.length}</Summary>
      {events.length === 0 ? <p className={cn(empty, "mt-3")}>No recent activity.</p> : <ol className="mt-3 divide-y divide-border text-sm">{events.map(({ event, line }) => <li key={event.seq} className="flex items-baseline justify-between gap-3 py-2">
        <div className="min-w-0">{line.who && <span className="block truncate font-medium">{line.who}</span>}<span className={line.warn ? warning : line.who ? "text-muted-foreground" : undefined}>{line.text}</span></div>
        <time className="shrink-0 text-xs text-muted-foreground tabular-nums" dateTime={new Date(event.at).toISOString()}>{duration(now - event.at)} ago</time>
      </li>)}</ol>}
    </details></Card>
  </>;
}

function SlotsPage() {
  const { view, error, now, refresh, busy } = useStatus();
  return <div className="h-full min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto w-full max-w-6xl space-y-3 p-4 md:p-6">
      <header className="flex items-center justify-between gap-3 py-2">
        <div><h1 className="text-base font-semibold">Machine Slots</h1><p className={empty}>{view?.localHostName && view.localHostName !== view.localHostId ? view.localHostName : "This machine"}</p></div>
        <div className="flex items-center gap-2"><span className="text-xs text-muted-foreground">{view ? `Updated ${duration(now - view.at)} ago` : "Waiting for status"}</span><Button variant="ghost" size="icon" className="shrink-0" disabled={busy} aria-label="Refresh" aria-busy={busy} onClick={refresh}>
          <Icon name="ArrowReloadHorizontal" fallback="RotateCcw" aria-hidden className={`size-4${busy ? " animate-spin motion-reduce:animate-none" : ""}`} />
        </Button></div>
      </header>
      {error && <div role="alert" className="text-sm text-destructive">Unable to refresh status.{view && " Showing the last successful status."}<span className="block text-xs">Retrying automatically every 30 seconds while visible.</span></div>}
      {!view && !error && <LoadingSkeleton label="Loading Slots status…"><div className="grid grid-cols-2 gap-3 xl:grid-cols-[2fr_1fr_1fr]">{[0, 1, 2].map(key => <Card key={key} className={cn("space-y-3 p-4", key === 0 && "col-span-2 xl:col-span-1")}><Skeleton className="h-4 w-24" /><Skeleton className="h-8 w-24" /><Skeleton className="h-3 w-3/4" /></Card>)}</div></LoadingSkeleton>}
      {view && <StatusContent view={view} now={now} />}
    </div>
  </div>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({ id: "settings", title: "Machine Slots", description: "Machine capacity, checks, leases and manager notifications.", component: SlotsSettings });
  app.slots.navPanel({ id: "slots", title: "Slots", icon: "Layers", path: "slots", component: SlotsPage });
});
