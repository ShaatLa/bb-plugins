import type { githubUsageSchema } from "./github-usage";
import type { z } from "zod";
import { mountDraftSettingsDisclosure } from "./settings-disclosure";
import { useEffect, useRef, useState } from "react";
import { minimumDate, presets, resolveRange, type RangeInput } from "./date-range";
import { definePluginApp, experimental_Icon as Icon, UrlLink, useRealtime, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import type { DashboardData, rpcContract } from "./server";
import { Button } from "./components/ui/button";
import { Card } from "./components/ui/card";
import { LoadingSkeleton } from "./components/ui/skeleton";
import { DashboardSkeleton } from "./dashboard-skeleton";
import { IntervalDialog, type IntervalSelection } from "./interval-dialog";
import { HistoryCharts, trendKeysBySource } from "./history-chart";
import { CiTiming, when } from "./ci-cards";
import { useCiFilter } from "./ci-filter";
import { RepositoryActivity, RepositoryDetails, CiOutcomes } from "./repository-details";
import { Tabs, TabsList, TabsTrigger } from "./components/ui/tabs";
import { metricsProgressSchema } from "./metrics-contract";
import { useSignalsBadge } from "./signals-panel";

type DashboardSnapshot = { configuration: string; selection: string; result: DashboardData };
// Keep the last view across sidebar navigation within this window; never persist repository data in browser storage.
let lastSnapshot: DashboardSnapshot | null = null;
const snapshots = new Map<string, DashboardSnapshot>();
let cacheGeneration = 0;
const snapshotKey = (configuration: string, selection: string) => JSON.stringify([configuration, selection]);
function rememberSnapshot(snapshot: DashboardSnapshot) {
  const earliest = minimumDate();
  for (const [key, cached] of snapshots) {
    if (cached.result.repositories.some((repo) => repo.range.since.slice(0, 10) < earliest)) snapshots.delete(key);
  }
  const key = snapshotKey(snapshot.configuration, snapshot.selection);
  snapshots.delete(key);
  snapshots.set(key, snapshot);
  if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value!);
}
let lastSelection: RangeInput = { days: 7 };
// The configured repositories in the server's order: streamed results arrive in any order, the selector and its default must not.
let repositoryOrder: string[] = [];
// Project names seen so far, so segments keep their names while another range loads.
const projectNames = new Map<string, string | null>();
// The picked repository is a UI choice, not repository data: it persists across visits; memory covers storage that is unavailable.
const REPOSITORY_KEY = "ci-dashboard:repository";
let memoryChoice: string | null = null;
function storedRepository() {
  try { return localStorage.getItem(REPOSITORY_KEY); } catch { return memoryChoice; }
}
function storeRepository(repository: string) {
  memoryChoice = repository;
  try { localStorage.setItem(REPOSITORY_KEY, repository); } catch { /* Memory keeps it for this window. */ }
}
function repositoryTitle(repository: string, projectName?: string | null) {
  const name = projectName?.trim() || (repository.split("/")[1] ?? repository).replace(/[-_]+/g, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function Dashboard() {
  const rpc = useRpc<typeof rpcContract>();
  const { values, isLoading } = useSettings();
  const repository = typeof values?.repository === "string" ? values.repository : "";
  const importProjects = values?.importBbRepositories !== false;
  const configuration = JSON.stringify([repository, importProjects, values?.draftWorkflow ?? "", values?.draftJob ?? "", values?.draftStep ?? ""]);
  const seconds = typeof values?.refreshSeconds === "number" ? values.refreshSeconds : 300;
  const [range, setRange] = useState<RangeInput>(() => lastSelection);
  const selection = JSON.stringify(range);
  const [mode, setMode] = useState(() => range && "days" in range ? String(range.days) : "custom");
  const today = new Date().toISOString().slice(0, 10);
  const earliest = minimumDate();
  const [start, setStart] = useState(() => range && "start" in range ? range.start : today);
  const [end, setEnd] = useState(() => range && "end" in range ? range.end : today);
  const [githubUsage, setGitHubUsage] = useState<z.infer<typeof githubUsageSchema>>();
  const [rangeError, setRangeError] = useState<string | null>(null);
  function applyRange(next: RangeInput) {
    try { resolveRange(next); }
    catch { setRangeError("Choose valid dates within the past year through today, with the start on or before the end."); return; }
    lastSelection = next;
    const cached = snapshots.get(snapshotKey(configuration, JSON.stringify(next)));
    if (cached) {
      rememberSnapshot(cached);
      lastSnapshot = cached;
      setData(cached);
    }
    setRange(next);
    setRangeError(null);
  }
  const [data, setData] = useState<DashboardSnapshot | null>(() => lastSnapshot);
  const [interval, setInterval] = useState<IntervalSelection | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [configurationRevision, setConfigurationRevision] = useState(0);
  const previousRefresh = useRef(refresh);
  const progressStarted = useRef(new Map<string, number>());
  useRealtime("metrics-progress", (payload) => {
    const event = metricsProgressSchema.safeParse(payload);
    if (!event.success || isLoading || event.data.selection !== selection) return;
    const { metrics, startedAt } = event.data;
    if (event.data.order) repositoryOrder = event.data.order;
    projectNames.set(metrics.repository, metrics.projectName);
    const progressKey = JSON.stringify([selection, metrics.repository]);
    if (startedAt < (progressStarted.current.get(progressKey) ?? 0)) return;
    progressStarted.current.set(progressKey, startedAt);
    const key = snapshotKey(configuration, selection);
    const previous = snapshots.get(key)?.result ?? { repositories: [], authSource: "anonymous" as const, discoveryError: null };
    const repositories = [...previous.repositories];
    const index = repositories.findIndex((repo) => repo.repository === metrics.repository);
    if (index >= 0) {
      const cached = repositories[index];
      const merged = { ...metrics };
      // Progress contains empty placeholders for unfinished fields, not replacement data.
      for (const field of ["deployments", "pullRequests", "ci", "reviewQueue", "production", "pullRequestsCreated", "commitActivity"] as const) {
        if (metrics.pending?.includes(field)) Object.assign(merged, { [field]: cached[field] });
      }
      if (metrics.pending?.includes("ci") || metrics.ci.error) {
        merged.ciOutcomes = cached.ciOutcomes;
        merged.ciInsights = cached.ciInsights;
      }
      if (metrics.ci.error && !metrics.pending?.includes("ci")) {
        merged.ci = { ...cached.ci, error: metrics.ci.error };
        merged.ciRange = cached.ciRange;
        merged.trends = cached.trends;
        merged.updatedAt = cached.updatedAt;
      }
      // Keep the previous trend series of any source that is still loading.
      const retained = Object.entries(cached.trends ?? {}).filter(([name]) => (Object.entries(trendKeysBySource) as [string, readonly string[]][]).some(([source, names]) => metrics.pending?.includes(source) && names.includes(name)));
      if (retained.length) merged.trends = { ...Object.fromEntries(retained), ...metrics.trends };
      // Retained values still describe the previous collection until this refresh completes.
      if (metrics.pending?.length) merged.updatedAt = cached.updatedAt;
      if (cached.refresh) merged.refresh = cached.refresh;
      repositories[index] = merged;
    }
    else repositories.push(metrics);
    const entry = { configuration, selection, result: { ...previous, repositories } };
    rememberSnapshot(entry);
    lastSnapshot = entry;
    setData(entry);
  });
  const shownSelection = useRef(selection);
  shownSelection.current = selection;
  // Completed runs were written into the stored views: read the current one again from the server, without GitHub requests.
  useRealtime("history-changed", () => {
    if (isLoading) return;
    snapshots.clear();
    const generation = cacheGeneration;
    void rpc.call("snapshot", range).then((result) => {
      if (!result || generation !== cacheGeneration || shownSelection.current !== selection) return;
      const entry = { configuration, selection, result };
      rememberSnapshot(entry);
      lastSnapshot = entry;
      setData(entry);
    }, () => { /* The next poll reads it. */ });
  });
  useRealtime("configuration-changed", () => {
    cacheGeneration++;
    repositoryOrder = [];
    projectNames.clear();
    snapshots.clear();
    progressStarted.current.clear();
    lastSnapshot = null;
    setData(null);
    setConfigurationRevision((n) => n + 1);
  });

  useEffect(() => {
    setError(null);
    if (isLoading) return;
    let disposed = false;
    const generation = cacheGeneration;
    const key = snapshotKey(configuration, selection);
    const force = refresh !== previousRefresh.current;
    previousRefresh.current = refresh;
    let timer: ReturnType<typeof setTimeout>;
    let usageRead = 0;
    async function readUsage() {
      const read = ++usageRead;
      try {
        const usage = await rpc.call("githubUsage", null);
        if (!disposed && read === usageRead) setGitHubUsage(usage);
      } catch { /* The metrics view is still usable if usage is unavailable. */ }
    }
    void readUsage();
    async function load(force = false, scheduled = false) {
      // The first load already has a usage read: it is read again only after a collection, or on a later tick.
      let rereadUsage = scheduled;
      setBusy(true);
      let nextRefresh = seconds * 1000;
      try {
        const cached = snapshots.get(key);
        if (cached && !disposed) {
          lastSnapshot = cached;
          setData(cached);
        }
        // Persisted snapshots seed a view; polling must not rewind fresh in-memory data. A period opened again asks the local store
        // once more: a collection of another period may have written a newer shared history.
        if (!cached || !scheduled) {
          const stored = await rpc.call("snapshot", range).catch(() => null);
          if (stored && generation === cacheGeneration) {
            const held = snapshots.get(key)?.result.repositories;
            const snapshot = { ...stored, repositories: stored.repositories.map((repo) => {
              const kept = held?.find((item) => item.repository === repo.repository);
              // A placeholder for a repository with nothing stored carries the current time: it never replaces held data.
              return kept && (repo.refresh?.state === "catching-up" || Date.parse(kept.updatedAt) >= Date.parse(repo.updatedAt)) ? kept : repo;
            }) };
            repositoryOrder = snapshot.repositories.map((repo) => repo.repository);
            for (const repo of snapshot.repositories) projectNames.set(repo.repository, repo.projectName ?? null);
            const entry = { configuration, selection, result: snapshot };
            rememberSnapshot(entry);
            if (!disposed) {
              lastSnapshot = entry;
              setData(entry);
            }
          }
        }
        if (disposed) return;
        const available = snapshots.get(key);
        if (!force && available && available.result.repositories.length > 0 && available.result.repositories.every((repo) => !repo.pending?.length && repo.refresh?.state !== "catching-up")) {
          const checkedAt = Math.min(...available.result.repositories.map((repo) => Date.parse(repo.updatedAt)));
          const age = Date.now() - checkedAt;
          const sameDay = !range || !("days" in range) || range.days !== 1 || available.result.repositories.every((repo) => repo.range.since === resolveRange(range).since);
          if (sameDay && age >= 0 && age < seconds * 1000) {
            nextRefresh = seconds * 1000 - age;
            return;
          }
        }
        rereadUsage = true;
        const result = await rpc.call("metrics", force ? { selection: range, force: true } : range);
        if (generation === cacheGeneration) {
          repositoryOrder = result.repositories.map((repo) => repo.repository);
          for (const repo of result.repositories) projectNames.set(repo.repository, repo.projectName ?? null);
          const entry = { configuration, selection, result };
          rememberSnapshot(entry);
          if (!disposed) {
            lastSnapshot = entry;
            setData(entry);
            setError(null);
          }
        }
      } catch {
        if (!disposed) setError("Refresh failed. Displayed values may be out of date. Check connectivity and plugin settings.");
      } finally {
        if (!disposed) {
          setBusy(false);
          if (rereadUsage) void readUsage();
          timer = setTimeout(() => load(false, true), nextRefresh);
        }
      }
    }
    void load(force);
    return () => { disposed = true; clearTimeout(timer); };
  }, [rpc, isLoading, configuration, configurationRevision, selection, seconds, refresh]);

  // Another range's numbers must not sit under this range's label; show the skeleton until its own data arrives.
  const current = data && (isLoading || (data.configuration === configuration && data.selection === selection)) ? data.result : null;
  const [chosen, setChosen] = useState(storedRepository);
  const loaded = current?.repositories ?? [];
  const order = [...repositoryOrder, ...loaded.map((repo) => repo.repository).filter((name) => !repositoryOrder.includes(name))];
  const selected = chosen && order.includes(chosen) ? chosen : order[0];
  const shown = loaded.filter((repo) => repo.repository === selected);
  if (isLoading && !current) return <p role="status" className="text-sm text-muted-foreground">Loading dashboard settings…</p>;
  return (
    <section aria-label="GitHub CI metrics" aria-busy={busy && !current} className="space-y-6">
      <div className="flex flex-wrap items-center gap-3" aria-label="Date range filters">
        {order.length > 1 && selected && <Tabs value={selected} onValueChange={(repository) => { storeRepository(repository); setChosen(repository); }}>
          <TabsList aria-label="Repository" className="h-auto flex-wrap">
            {order.map((repository) => <TabsTrigger key={repository} value={repository}>{repositoryTitle(repository, projectNames.get(repository))}</TabsTrigger>)}
          </TabsList>
        </Tabs>}
        <Tabs value={mode} activationMode="manual" onValueChange={(value) => {
          setMode(value);
          setRangeError(null);
          if (value !== "custom") applyRange({ days: Number(value) as typeof presets[number] });
        }}>
          <TabsList aria-label="Date range" className="h-auto flex-wrap">
            {presets.map((days, index) => <TabsTrigger key={days} value={String(days)} title={["1 day", "3 days", "1 week", "2 weeks", "1 month", "3 months"][index]}>{["1d", "3d", "1w", "2w", "1m", "3m"][index]}</TabsTrigger>)}
            <TabsTrigger value="custom" title="Custom dates">Custom</TabsTrigger>
          </TabsList>
        </Tabs>
        <Button variant="ghost" size="icon" className="shrink-0" disabled={busy} aria-label="Refresh" aria-busy={busy} onClick={() => setRefresh((n) => n + 1)}>
          <Icon name="ArrowReloadHorizontal" aria-hidden className={`size-4${busy ? " animate-spin motion-reduce:animate-none" : ""}`} />
        </Button>
      </div>
      {mode === "custom" && <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-xs text-muted-foreground"><span className="block">From (UTC)</span><input aria-label="From date" type="date" min={earliest} max={end && end < today ? end : today} value={start} onChange={(event) => setStart(event.target.value)} className="h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground" /></label>
        <label className="space-y-1 text-xs text-muted-foreground"><span className="block">Through (UTC)</span><input aria-label="Through date" type="date" min={start > earliest ? start : earliest} max={today} value={end} onChange={(event) => setEnd(event.target.value)} className="h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground" /></label>
        <Button variant="outline" size="sm" onClick={() => applyRange({ start, end })}>Apply dates</Button>
      </div>}
      {githubUsage && <p className="text-sm text-muted-foreground">
        GitHub requests in the last hour {githubUsage.requestsLastHour}
        {githubUsage.lowestCoreRemaining !== null && ` · Lowest REST core remaining ${githubUsage.lowestCoreRemaining}`}
        {githubUsage.reserveUntil && ` · REST reserve paused background requests until ${new Date(githubUsage.reserveUntil).toLocaleTimeString()}`}
        {githubUsage.backgroundPause && githubUsage.backgroundPause.reason !== "reserve" && ` · ${{
          "hourly-cap": "Hourly cap reached", "live-headroom": "Capacity held for live polling", github: "GitHub throttling", capacity: "Insufficient capacity",
        }[githubUsage.backgroundPause.reason]} until ${new Date(githubUsage.backgroundPause.until).toLocaleTimeString()}`}
      </p>}
      {rangeError && <p role="alert" className="text-sm text-destructive-text">{rangeError}</p>}
      {!current && !error && <DashboardSkeleton />}
      {error && <p role="alert" className="text-sm text-destructive-text">{error}</p>}
      {current?.discoveryError && <p role="alert" className="text-sm text-destructive-text">{current.discoveryError}</p>}
      {current?.repositories.length === 0 && <p className="text-sm text-muted-foreground">No GitHub repositories found. Add a BB project with a GitHub remote or list repositories in Settings → Plugins → CI Dashboard.</p>}
      {/* The selected repository is still loading while others have arrived: wait for it rather than show another. */}
      {current && loaded.length > 0 && !shown.length && <DashboardSkeleton />}
      {shown.map((repo) => <RepositorySection key={repo.repository} repo={repo} onSelect={(since, until) => setInterval({ repository: repo.repository, since, until })} />)}
      {interval && <IntervalDialog key={JSON.stringify(interval)} selection={interval} onClose={() => setInterval(null)} />}
    </section>
  );
}

type Repo = DashboardData["repositories"][number];
const waitReasons: Record<string, string> = { "live-headroom": "GitHub budget", "hourly-cap": "GitHub budget", reserve: "GitHub budget", "budget-too-small": "a larger GitHub budget", github: "the GitHub rate limit" };
/** One line saying why the numbers may be old: the wait for the GitHub budget, the catch-up progress, or what the snapshot carries. */
function refreshLine(refresh: Repo["refresh"]): string | null {
  if (!refresh || refresh.state === "ok") return null;
  const windows = refresh.windows && refresh.windows.total > 0 ? `${refresh.windows.stored} of ${refresh.windows.total} windows` : null;
  const until = refresh.until ? ` until ${new Date(refresh.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "";
  if (refresh.state === "catching-up") return `Catching up${windows ? `: ${windows}` : ""}${refresh.reason ? ` · waiting for ${waitReasons[refresh.reason] ?? refresh.reason}${until}` : ""}`;
  if (refresh.state === "waiting") return `Waiting for ${waitReasons[refresh.reason ?? ""] ?? refresh.reason ?? "GitHub"}${until}${windows ? ` · ${windows}` : ""}`;
  return `Degraded: ${refresh.reason ?? "some data is older than usual"}`;
}
function RepositorySection({ repo, onSelect }: { repo: Repo; onSelect: (since: string, until: string) => void }) {
  // One Workflow/Event choice for the whole repository: both charts and the CI run timings read it.
  const filter = useCiFilter(repo.repository, repo.trends?.workflows ?? []);
  const cards = [
    { title: "CI pass rate", pending: "ci", metric: repo.ci, format: (n: number) => `${n.toFixed(1)}%` },
    { title: "Deploy frequency", pending: "deployments", metric: repo.deployments, format: (n: number) => `${n.toFixed(1)} / day` },
    { title: "Open pull requests", pending: "pullRequests", metric: repo.pullRequests, format: (n: number) => n.toLocaleString() },
  ];
  const projectTitle = repositoryTitle(repo.repository, repo.projectName);
  const rangeTitle = repo.range.label === "today" ? "Today" : repo.range.label.startsWith("last ") ? `L${repo.range.label.slice(1)}` : "Custom range";
  const dates = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
    .formatRange(new Date(repo.range.since), new Date(repo.range.until));
  // Layout follows the width of this section (it sits beside the bb sidebar), not the window.
  return <section aria-label={repo.repository} className="@container space-y-3">
    <h3 className="break-words text-base font-semibold">
      <UrlLink href={`https://github.com/${repo.repository}`} title={`Open ${repo.repository} on GitHub`} className="inline-flex items-center gap-1.5 rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {projectTitle}<Icon name="ExternalLink" aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </UrlLink>
    </h3>
    <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" title={`${new Date(repo.range.since).toUTCString()} – ${new Date(repo.range.until).toUTCString()}`}>
      <span className="font-medium text-foreground">{rangeTitle}</span><span aria-hidden="true">·</span><span>{dates}</span><span className="rounded border border-border px-1.5 py-0.5 text-[10px]">UTC</span>
    </p>
    {/* Background refreshes keep cached values on screen; only an empty CI card needs the explanation. */}
    {repo.pending?.includes("ci") && repo.ci.value === null && repo.loading ? <p role="status" className="text-xs text-muted-foreground">
      Loading CI history from GitHub · {repo.loading.runs.toLocaleString()} runs so far{repo.loading.total > 0 ? ` · ${Math.floor(repo.loading.done / repo.loading.total * 100)}%` : ""} · first load of a longer range can take a few minutes
    </p> : null}
    <div className="grid grid-cols-1 gap-3 @min-[40rem]:grid-cols-3">
      {cards.map(({ title, pending, metric, format }) => (
        <Card key={title} className="space-y-2 p-4">
          <h4 className="text-sm text-muted-foreground">{title}</h4>
          {metric.value === null && repo.pending?.includes(pending) ? <LoadingSkeleton label={`Loading ${title}`} /> : <>
            <p className="whitespace-nowrap text-2xl font-semibold tabular-nums">{metric.value == null ? "—" : format(metric.value)}</p>
            <p className="text-xs text-muted-foreground">{metric.detail}</p>
          </>}
          {metric.error && <p role="alert" className="text-xs text-destructive-text">{metric.error}</p>}
        </Card>
      ))}
    </div>
    <CiTiming repo={repo} filter={filter} />
    <CiOutcomes repo={repo} showDetails />
    <RepositoryActivity repo={repo} />
    <HistoryCharts repo={repo} filter={filter} onSelect={onSelect} />
    <RepositoryDetails repo={repo} />
    <p className="text-xs text-muted-foreground" title={new Date(repo.updatedAt).toLocaleString()}>Last checked {when(repo.updatedAt, Date.now())}</p>
    {refreshLine(repo.refresh) ? <p role="status" className="text-xs text-muted-foreground">{refreshLine(repo.refresh)}</p> : null}
  </section>;
}

function DashboardPage() {
  return <div data-ci-dashboard-viewport className="h-full min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto w-full max-w-6xl p-4 md:p-6"><Dashboard /></div>
  </div>;
}

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "draft-settings-disclosure", mount: ({ signal }) => mountDraftSettingsDisclosure(signal) });
  app.slots.navPanel({
    id: "ci-dashboard", title: "CI Dashboard", icon: "ci-dashboard/pipeline", path: "dashboard", component: DashboardPage,
    ...{ experimental_useBadge: useSignalsBadge },
  });
});
