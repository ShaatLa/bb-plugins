import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { UrlLink, useRpc, useRealtime } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { SIGNALS_CHANGED } from "./ci-signals-contract";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./components/ui/select";
import { elapsed, timingDate } from "./ci-timing-format";
import { Input } from "./components/ui/input";
import type { Metrics } from "./metrics";
import { Card } from "./components/ui/card";
import { LoadingSkeleton, Skeleton } from "./components/ui/skeleton";
import { Button } from "./components/ui/button";
import { Summary } from "./components/ui/summary";
import type { JobSignals } from "./signals-panel";
import { signalTitle } from "./ci-problems";
import type { CiFilter } from "./ci-filter";
import { FilterMeta } from "./ci-filter-meta";

export { elapsed } from "./ci-timing-format";
export function passRate(counts: { passed: number; eligible: number }) {
  return counts.eligible ? `${(100 * counts.passed / counts.eligible).toFixed(1)}%` : "—";
}
function unavailable(repo: Metrics) {
  return repo.pending?.includes("ci") ? "Loading CI details…" : (repo.ci.error || repo.ci.seriesError ? "CI details unavailable. See the CI summary." : "Refresh to load workflow details.");
}

type Signal = NonNullable<JobSignals["repo"]>["signals"][number];
export const ago = (value: string, now: number) => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(value)) / 60000));
  return minutes < 60 ? `${minutes} min ago` : minutes < 1440 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} d ago`;
};
/** "45 s", "32 min", "1 h 5 min". */
export function duration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
}
const clock = (date: Date) => date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const dayDiff = (date: Date, now: number) => Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86400000);
/** Local time as "today 08:05", "yesterday 18:16" or "3 Nov, 14:05". */
export function when(value: string, now: number) {
  const date = new Date(value), days = dayDiff(date, now);
  return days === 0 ? `today ${clock(date)}` : days === 1 ? `yesterday ${clock(date)}` : `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${clock(date)}`;
}
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
export const percent = (counts: { passed: number; eligible: number }) => counts.eligible ? `${Math.round(100 * counts.passed / counts.eligible)}%` : "—";

/** A collapsed-by-default section of the CI health "Details": "Name · N — hint" summary, body on demand. */
export function Disclosure({ name, count, hint, children }: { name: string; count?: number; hint?: string; children: ReactNode }) {
  return <section aria-label={name}><details className="border-t border-border pt-3">
    <Summary className="text-sm">{name}{count === undefined ? "" : ` · ${count.toLocaleString()}`}{hint && <span className="text-xs text-muted-foreground"> — {hint}</span>}</Summary>
    <div className="mt-2 space-y-2">{children}</div>
  </details></section>;
}
const kindLabels: Record<Signal["kind"], string> = { pool_stall: "Stalled runner pools", runner_loss: "Runner losses", mass_cancel: "Mass runner losses", rerun_failed: "Reruns still failing", flake: "Flaky jobs", transient: "Network/tool errors", timeout: "Timeouts" };

/** Coverage notes and main/PR pass rates of the CI health card; lives inside its "Details". */
export function CiRunNotes({ repo }: { repo: Metrics }) {
  const data = repo.ciInsights;
  if (!data) return repo.pending?.includes("ci") ? <LoadingSkeleton label="Loading CI summary" /> : <p className="text-sm text-muted-foreground">{unavailable(repo)}</p>;
  const hint = [data.main && `${data.defaultBranch} ${percent(data.main)}`, `PRs ${percent(data.pullRequests)}`].filter(Boolean).join(" · ");
  return <Disclosure name="Pass rates" hint={hint}>
    {data.identified < data.total && <p className="text-xs text-muted-foreground">Workflow details available for {data.identified} of {data.total} runs. Refresh to complete coverage.</p>}
    {!data.defaultBranch && <p className="text-xs text-muted-foreground">Default branch is unavailable; main-branch checks could not be evaluated.</p>}
    <div className="grid grid-cols-2 gap-3 text-sm">
      {data.main && <p>{data.defaultBranch}: <strong className="tabular-nums">{passRate(data.main)}</strong><span className="block text-xs text-muted-foreground">{data.main.eligible.toLocaleString()} counted runs</span></p>}
      <p>PR workflows: <strong className="tabular-nums">{passRate(data.pullRequests)}</strong><span className="block text-xs text-muted-foreground">{data.pullRequests.eligible.toLocaleString()} counted runs</span></p>
    </div>
  </Disclosure>;
}

const outcomeLabels: Record<string, string> = { success: "passed", failure: "failed", cancelled: "cancelled", timed_out: "timed out", startup_failure: "failed to start" };

/** Job-level part of the CI health "Details": failure causes plus secondary blocks that only render when they have rows. */
export function CiJobCauses({ repo, signals, part }: { repo: Metrics; signals: JobSignals; part: "causes" | "details" }) {
  const { repo: job, now } = signals;
  if (signals.loading && part === "causes") return <LoadingSkeleton label="Loading failure causes" className="grid grid-cols-2 gap-3 space-y-0 border-t border-border pt-3 lg:border-t-0 lg:pt-0">{[0, 1, 2, 3].map((key) => <div key={key} className="space-y-2"><Skeleton className="h-3 w-16" /><Skeleton className="h-6 w-12" /></div>)}</LoadingSkeleton>;
  if (!job) return null;
  const counts = job.failureCounts, n = (key: string) => (counts as Record<string, number>)[key] ?? 0;
  const causes = [["Runner losses", n("runner_loss")], ["Flaky jobs", n("flake")], ["Network/tool errors", n("transient")], ["Real failures", n("real")]] as const;
  const open = job.signals.filter((signal) => signal.open);
  const stalled = new Set(open.filter((signal) => signal.kind === "pool_stall").map((signal) => signal.where.pool));
  const pools = [...job.live.pools].sort((a, b) => Number(stalled.has(b.pool)) - Number(stalled.has(a.pool)));
  const idle = pools.filter((pool) => !pool.queued && !pool.inProgress && !stalled.has(pool.pool));
  const busy = pools.filter((pool) => !idle.includes(pool));
  const lossCount = Object.values(job.runnerLosses.byPool).reduce((sum, tally) => sum + tally.count, 0);
  const lossGroups = ([["By pool", job.runnerLosses.byPool], ["By job", job.runnerLosses.byJob]] as const).map(([label, table]) => [label, Object.entries(table).sort((a, b) => b[1].count - a[1].count).slice(0, 5)] as const).filter(([, rows]) => rows.length);
  const lower = open.filter((signal) => signal.severity === "info");
  const lowerKinds = Object.entries(lower.reduce<Record<string, number>>((acc, signal) => ({ ...acc, [signal.kind]: (acc[signal.kind] ?? 0) + 1 }), {}));
  const resolved = job.signals.filter((signal) => !signal.open && now - Date.parse(signal.until ?? signal.since) <= 7 * 86400000);
  const since = Date.parse(repo.range.since), covered = job.coverage ?? job.backfill.coveredSince;
  const days = Math.round((Date.parse(job.window.until) - Date.parse(job.window.since)) / 86400000);
  const block = (name: string, count: number, hint: string | undefined, body: ReactNode) => count > 0 && <Disclosure name={name} count={count} hint={hint}>{body}</Disclosure>;
  const excluded = ([["superseded", "superseded by newer runs"], ["refused", "refused by design"], ["manual_cancel", "cancelled manually"], ["collateral_cancel", "cancelled with the run"], ["consequence", "aggregator jobs"], ["timeout", "timed out"], ["unknown", "without a recognizable cause"]] as const)
    .filter(([key]) => n(key) > 0).map(([key, label]) => `${n(key).toLocaleString()} ${label}`);
  const topJob = Object.entries(job.runnerLosses.byJob).sort((a, b) => b[1].count - a[1].count)[0]?.[0];
  const stillFailing = job.reruns.filter((run) => run.finalConclusion !== "success").length;
  if (part === "causes") return <section aria-label="Failure causes" className="space-y-3 border-t border-border pt-3 lg:border-t-0 lg:pt-0">
      <h5 className="text-sm font-medium">Failure causes</h5>
      <dl className="grid grid-cols-2 gap-3">{causes.map(([label, value]) => <div key={label}>
        <dt className="text-xs text-muted-foreground">{label}</dt>
        <dd className={`text-lg font-semibold tabular-nums ${label === "Runner losses" && value > 0 ? "text-destructive-text" : ""}`}>{value.toLocaleString()}</dd>
      </div>)}</dl>
      {excluded.length > 0 && <p className="text-xs text-muted-foreground">Excluded: {excluded.join(", ")}</p>}
      {job.backfill.remaining > 0 && <p className="text-xs text-muted-foreground">Loading job history: {job.backfill.remaining.toLocaleString()} attempts left</p>}
      {job.backfill.remaining > 0 && covered && since < Date.parse(covered) && <p className="text-xs text-muted-foreground">Job-level causes cover {new Date(covered).toLocaleString()} onward — history is still loading</p>}
      {job.backfill.remaining === 0 && since < Date.parse(job.window.since) && <p className="text-xs text-muted-foreground">Job-level causes are kept for the last {days} days</p>}
    </section>;
  return <>
    {block("Runner pools", pools.length, stalled.size ? `${stalled.size} stalled` : "all running", <>
      {busy.map((pool) => <p key={pool.pool} className={`text-sm ${stalled.has(pool.pool) ? "text-destructive-text" : ""}`}>{pool.pool} · {pool.inProgress.toLocaleString()} running · {pool.queued.toLocaleString()} waiting</p>)}
      {idle.length > 0 && <p className="text-xs text-muted-foreground">Idle: {idle.map((pool) => pool.pool).join(", ")}</p>}
    </>)}
    {!signals.loading && block("Runner losses", lossCount, topJob && `mostly ${topJob}`, lossGroups.map(([label, rows]) => <div key={label} className="space-y-1"><p className="text-xs text-muted-foreground">{label}</p>
      {rows.map(([name, tally]) => <p key={name} className="break-words text-sm">{name} <span className="text-xs text-muted-foreground">— {plural(tally.count, "loss", "losses")} · {duration(tally.runnerMs)} runner time</span></p>)}</div>))}
    {!signals.loading && block("Reruns", job.reruns.length, stillFailing ? `${stillFailing} still failing` : "all passed after rerun", job.reruns.slice(0, 10).map((run) => <p key={run.runId} className="text-sm">
      <UrlLink href={run.url} className="break-words hover:underline">{run.workflowName} #{run.runId}</UrlLink>
      <span className="text-xs text-muted-foreground"> ({run.headBranch ?? "unknown branch"}) {run.outcomes.map((outcome) => outcomeLabels[outcome ?? ""] ?? "unknown").join(" → ")} · {duration(run.repeatedRunnerMs)} repeated</span>
    </p>))}
    {block("Lower-priority events", lower.length, undefined, lowerKinds.map(([kind, count]) => <p key={kind} className="text-sm">{kindLabels[kind as Signal["kind"]]} <span className="text-xs text-muted-foreground">— {count.toLocaleString()} open</span></p>))}
    {!signals.loading && block("Resolved incidents", resolved.length, undefined, resolved.slice(0, 10).map((signal) => <p key={signal.id} className="text-sm">
      <UrlLink href={signal.where.url ?? `https://github.com/${repo.repository}/actions`} className="break-words hover:underline">{signalTitle(signal)}</UrlLink>
      <span className="text-xs text-muted-foreground"> — resolved {ago(signal.until ?? signal.since, now)}</span>
    </p>))}
    {!signals.loading && block("Mass runner losses", job.massCancels.length, undefined, job.massCancels.map((incident) => <p key={incident.since} className="text-sm" title={`Runners: ${incident.runners.join(", ")}`}>
      {when(incident.since, now)}–{dayDiff(new Date(incident.since), Date.parse(incident.until)) === 0 ? clock(new Date(incident.until)) : when(incident.until, now)} · {plural(incident.runners.length, "runner")} · {plural(incident.runIds.length, "run")}
    </p>))}
  </>;
}

type TimingStatus = { metric: "median" | "average" | "p95"; minutes: number | null; count: number; value: number | null; since: string | null; notified: boolean };
function TimingLimit({ repository, workflowId, event, onStatus }: { repository: string; workflowId: number; event: string; onStatus: (status: TimingStatus) => void }) {
  const rpc = useRpc<typeof rpcContract>(), rpcRef = useRef(rpc); rpcRef.current = rpc;
  const [status, setStatus] = useState<TimingStatus | null>(null);
  const [input, setInput] = useState(""), [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const sequence = useRef(0), editing = useRef(false), mounted = useRef(true), onStatusRef = useRef(onStatus); onStatusRef.current = onStatus;
  const selector = { repository, workflowId, event };
  const refresh = useCallback(() => {
    const request = ++sequence.current;
    void rpcRef.current.call("timingLimit", { repository, workflowId, event }).then((result) => {
      if (!mounted.current || request !== sequence.current) return;
      setLoadError(null); setStatus(result); onStatusRef.current(result); if (!editing.current) setInput(result.minutes === null ? "" : String(result.minutes));
    }).catch(() => { if (mounted.current && request === sequence.current) setLoadError("Could not load the timing limit."); });
  }, [repository, workflowId, event]);
  useEffect(() => { mounted.current = true; refresh(); return () => { mounted.current = false; sequence.current++; }; }, [refresh]);
  useRealtime(SIGNALS_CHANGED, useCallback((payload: unknown) => {
    if (!payload || typeof payload !== "object" || !("repository" in payload) || (payload as { repository?: string }).repository === repository) refresh();
  }, [repository, refresh]));
  const save = async (setting: { key: "metric"; value: "median" | "average" | "p95" } | { key: "minutes"; value: number | null }) => {
    setError(null); ++sequence.current;
    try { await rpcRef.current.call("config.set", { ...selector, ...setting }); if (mounted.current) refresh(); }
    catch { if (mounted.current) setError("Could not save the timing limit."); }
  };
  const saveMinutes = () => {
    const text = input.trim(), value = text === "" ? null : Number(text);
    if (value !== null && (!Number.isFinite(value) || value <= 0)) { editing.current = true; setError("Enter a positive number of minutes, or leave blank to turn off."); return; }
    editing.current = false; setError(null);
    if (value !== status?.minutes) void save({ key: "minutes", value });
  };
  if (!status) return <p className="text-xs text-muted-foreground">Loading timing limit…{loadError && ` ${loadError}`}</p>;
  return <section aria-label="CI timing limit" className="space-y-2 border-t border-border pt-3">
    <div className="flex flex-wrap items-center gap-2 text-sm"><span>Alert when</span><Select value={status.metric} onValueChange={(value) => void save({ key: "metric", value: value as TimingStatus["metric"] })}>
      <SelectTrigger aria-label="Limit metric" className="h-8 w-auto gap-2"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="median">median</SelectItem><SelectItem value="average">average</SelectItem><SelectItem value="p95">P95</SelectItem></SelectContent></Select>
      <span>of the last 20 runs is over</span><Input aria-label="Limit in minutes" placeholder="off" className="h-8 w-20 text-right" inputMode="decimal" value={input} onFocus={() => { editing.current = true; }} onChange={(e) => { editing.current = true; setInput(e.target.value); }} onBlur={saveMinutes} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} /> <span>min</span></div>
    <p className={`text-xs ${status.since ? "text-warning-text" : "text-muted-foreground"}`}>{status.minutes === null ? `Now ${elapsed(status.value)}. Enter a limit to get an alert.` : status.count < 20 ? `Waiting for 20 timed successful runs (${status.count}/20).` : status.since && status.value !== null && status.value > status.minutes * 60_000 ? `Now ${elapsed(status.value)}, over the limit since ${timingDate(status.since)}.${status.notified ? " The manager was notified." : ""}` : status.since ? `Now ${elapsed(status.value)}, within the limit; the incident remains open while awaiting recovery.` : `Now ${elapsed(status.value)}, within the limit.`}</p>
    {loadError && <p role="alert" className="text-xs text-destructive-text">{loadError}</p>}
    {error && <p role="alert" className="text-xs text-destructive-text">{error}</p>}
  </section>;
}

export function CiTiming({ repo, filter }: { repo: Metrics; filter: CiFilter }) {
  const [selectedStatus, setSelectedStatus] = useState<{ pair: string; status: TimingStatus } | null>(null);
  const data = repo.ciInsights;
  // The shared choice names a workflow of this repository; if its timing is not in the summary there is nothing to show for it, never another workflow's numbers.
  const workflow = filter.workflow ? data?.workflows.find((row) => row.id === filter.workflow!.id) : undefined;
  const event = filter.events.length > 0 && filter.event !== "all" ? workflow?.events?.find((row) => row.event === filter.event) : undefined;
  const timing = filter.workflow ? event?.timing ?? workflow?.timing : data?.timing;
  const selectedEvent = filter.workflow?.events?.length === 1 ? filter.workflow.events[0]?.event : filter.event !== "all" ? filter.event : undefined;
  const pair = filter.workflow && selectedEvent ? JSON.stringify([repo.repository, filter.workflow.id, selectedEvent]) : null;
  const active = selectedStatus?.pair === pair ? selectedStatus.status : null;
  const limit = filter.workflow && selectedEvent && pair ? <TimingLimit key={pair} repository={repo.repository} workflowId={filter.workflow.id} event={selectedEvent} onStatus={(status) => setSelectedStatus({ pair, status })} /> : <p className="text-xs text-muted-foreground">Select a workflow and event to set a timing limit.</p>;
  const successful = event?.passed ?? workflow?.passed ?? repo.ciOutcomes?.success ?? 0;
  return <Card role="region" aria-label="CI run timings" className="space-y-4 border-border p-4 sm:p-5">
    <div className="space-y-1">
      <h4 className="text-sm font-medium">CI run timings</h4>
      <FilterMeta filter={filter} label="Timing" pickers notes={[<span key="note">successful runs only</span>]} />
    </div>
    {!data || !timing ? <>{limit}{repo.pending?.includes("ci") ? <LoadingSkeleton label="Loading CI timings" className="space-y-4">
      <div className="grid grid-cols-1 gap-4 @min-[20rem]:grid-cols-3">{[0, 1, 2].map((key) => <div key={key} className="space-y-2"><Skeleton className="h-3 w-20" /><Skeleton className="h-8 w-24 max-w-full" /></div>)}</div>
      <Skeleton className="h-3 w-3/4" /><div className="grid grid-cols-1 gap-4 @min-[40rem]:grid-cols-2"><Skeleton className="h-5 w-40" /><Skeleton className="h-5 w-40" /></div>
    </LoadingSkeleton> : <p className="text-sm text-muted-foreground">{data && filter.workflow ? "No timing for this workflow in the range." : unavailable(repo)}</p>}</> : <>
      <dl className="grid grid-cols-1 gap-4 @min-[20rem]:grid-cols-3 @min-[40rem]:gap-6">{([
        ["Median", timing.medianMs], ["Average", timing.averageMs], ["P95", timing.p95Ms],
      ] as const).map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-xs text-muted-foreground" title={label === "P95" ? "95% of measured successful runs finish within this time or faster; about 5% take longer." : undefined}>{label}</dt><dd className={`mt-1 break-words text-2xl font-semibold tracking-tight tabular-nums ${active?.since && active.minutes !== null && active.value !== null && active.value > active.minutes * 60_000 && label.toLowerCase() === active.metric ? "text-warning-text" : ""}`}>{elapsed(value)}</dd></div>)}</dl>
      {limit}
      {!workflow && <p className="text-xs text-muted-foreground">Short automation runs can dominate the combined median.</p>}
      <p className="text-xs text-muted-foreground">Total elapsed: {elapsed(timing.count ? timing.totalMs : null)}</p>
      {timing.count < successful && <p className="text-xs text-muted-foreground">Timing available for {timing.count} of {successful} successful runs</p>}
      <div className="grid grid-cols-1 items-start gap-4 @min-[40rem]:grid-cols-2">
      {data.workflows.length > 0 && <details className="border-t border-border pt-3">
        <Summary className="text-sm">By workflow · {data.workflows.length}</Summary>
        <div className="mt-3 flex items-center justify-between gap-3 text-xs text-muted-foreground"><span>Slowest averages first</span><span>Average</span></div>
        <ul aria-label="Workflow timings" className="mt-2 space-y-2">{[...data.workflows].sort((a, b) => (b.timing.averageMs ?? -1) - (a.timing.averageMs ?? -1) || a.id - b.id).map((workflow) => <li key={workflow.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-2 rounded-md bg-muted p-3">
          <UrlLink href={`https://github.com/${repo.repository}/actions/workflows/${workflow.id}`} className="min-w-0 break-words text-sm font-medium leading-snug hover:underline">{workflow.name}</UrlLink>
          <span className="whitespace-nowrap text-lg font-semibold tracking-tight tabular-nums">{elapsed(workflow.timing.averageMs)}</span>
          <div className="col-span-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>Median <span className="font-medium tabular-nums text-foreground">{elapsed(workflow.timing.medianMs)}</span></span>
            <span>P95 <span className="font-medium tabular-nums text-foreground">{elapsed(workflow.timing.p95Ms)}</span></span>
            <span className="tabular-nums">{workflow.timing.count}/{workflow.passed} successful timed</span>
            <span className="tabular-nums">{workflow.total - workflow.passed} excluded</span>
            <span className="tabular-nums">Total {elapsed(workflow.timing.count ? workflow.timing.totalMs : null)}</span>
          </div>
          {workflow.events && workflow.events.length >= 2 && <div className="col-span-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {workflow.events.map((row) => <span key={row.event}>{row.event} <span className="font-medium tabular-nums text-foreground">{elapsed(row.timing.medianMs)}</span> · <span className="tabular-nums">n {row.timing.count.toLocaleString()}</span></span>)}
          </div>}
        </li>)}</ul>
      </details>}
      {data.slowRuns.length > 0 && <details className="border-t border-border pt-3">
        <Summary className="text-sm">Longest successful runs · all workflows · top {data.slowRuns.length}</Summary>
        <ul aria-label="Longest CI runs" className="mt-3 space-y-2">{data.slowRuns.map((run) => <li key={run.id}>
          <UrlLink href={`https://github.com/${repo.repository}/actions/runs/${run.id}`} aria-label={`${run.name} · ${run.branch ?? "Unknown branch"} · #${run.id} · ${elapsed(run.durationMs)}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-2 rounded-md bg-muted p-3 hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="min-w-0 break-words text-sm font-medium leading-snug">{run.name}</span>
            <span className="whitespace-nowrap text-lg font-semibold tracking-tight tabular-nums">{elapsed(run.durationMs)}</span>
            <span className="col-span-2 flex min-w-0 items-baseline justify-between gap-3 text-xs text-muted-foreground"><span className="min-w-0 truncate" title={run.branch ?? "Unknown branch"}>{run.branch ?? "Unknown branch"}</span><span className="shrink-0 tabular-nums">#{run.id}</span></span>
          </UrlLink>
        </li>)}</ul>
      </details>}
      </div>
    </>}
  </Card>;
}
