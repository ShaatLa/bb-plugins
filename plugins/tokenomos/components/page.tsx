import { useState } from "react";
import { experimental_Icon as Icon, experimental_useRpcQuery as useQuery, useBbNavigate, useSettings } from "@get-bb/plugin-sdk/app";
import { Button } from "./ui/button";
import { rpcContract } from "../contract";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { METRICS, RANGE_SEGMENTS, parseSubPath, toSubPath, type By, type Metric } from "./format";
import type { Range } from "../contract";

const RANGE_KEY = "tokenomos:range", METRIC_KEY = "tokenomos:metric";
const readMetric = (): Metric => {
  try { const m = localStorage.getItem(METRIC_KEY); return (METRICS as readonly string[]).includes(m ?? "") ? (m as Metric) : "cost"; } catch { return "cost"; }
};
const remember = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* storage unavailable: the choice lasts this visit */ } };
const readRange = (): Range => {
  try { const r = localStorage.getItem(RANGE_KEY); return (RANGE_SEGMENTS as readonly string[]).includes(r ?? "") ? (r as Range) : "week"; } catch { return "week"; }
};
import { ActivityHeatmap, ActivityHeatmapSkeleton } from "./activity";
import { BackfillBanner, useBackfilling } from "./backfill";
import { useT, UNIT_WORDS } from "./i18n";
import { Kpis, KpisSkeleton } from "./kpis";
import { TokenMix, TokenMixSkeleton } from "./mix";
import { Card, Muted, scope, useHeld } from "./shared";
import { Compactions, Threads } from "./tables";
import { Watchlist } from "./watchlist";
import { Limits } from "./limits";
import { UsageChart, UsageChartSkeleton } from "./usage-chart";
import { UnitEconomics, UnitProjectSelect } from "./unit-economics";

// Token mix and Activity, and their skeletons, stand in the same grid.
const PAIR = "grid grid-cols-1 gap-4 lg:grid-cols-2";

// Radix Select forbids an empty item value, so "all projects" gets a sentinel.
const ALL = "__all__";

/** "All projects" plus the known projects; a project from the URL that is not listed stays selectable. */
function ProjectSelect({ value, onChange }: { value?: string; onChange: (project?: string) => void }) {
  const t = useT();
  const { data } = useQuery({ contract: rpcContract, method: "projects", input: {} });
  const items = data?.items ?? [];
  return (
    <Select value={value ?? ALL} onValueChange={(v) => onChange(v === ALL ? undefined : v)}>
      <SelectTrigger aria-label={t("project.label")} className="w-auto min-w-40 max-w-56 gap-3"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{t("project.all")}</SelectItem>
        {value && !items.some((p) => p.projectId === value) && <SelectItem value={value}>{value}</SelectItem>}
        {items.map((p) => <SelectItem key={p.projectId} value={p.projectId}>{p.name}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** The expenses section. Its usage queries are here, so they run only while it is on screen. */
function Expenses({ range, by, project, metric }: { range: Range; by: By; project?: string; metric: Metric }) {
  const t = useT();
  const backfill = useBackfilling();
  const query = useQuery({ contract: rpcContract, method: "summary", input: { range, by, compactions: true, ...scope(project) } });
  // Reads keep old data during refresh; a range switch dims the held page instead of showing skeletons.
  const { value: summary, stale, key } = useHeld(query.data, `${range}/${by}/${project ?? ""}`);
  return (
    <>
      {!summary ? (query.error ? <Card><Muted>{t("loadError")}</Muted></Card> : (
        <div className="space-y-4" aria-busy="true" data-testid="skeleton">
          <KpisSkeleton />
          <UsageChartSkeleton />
        </div>
      )) : (
        <div className={stale ? "space-y-4 opacity-60 transition-opacity" : "space-y-4 transition-opacity"}>
          <Kpis summary={summary} incomplete={!!backfill} />
          <UsageChart summary={summary} by={key.split("/")[1] === "model" ? "model" : "provider"} metric={metric} stale={false} />
        </div>
      )}
      {/* Limits matter more than the token mix and hours, and do not depend on the range, so they sit between. */}
      <Limits />
      {summary ? (
        <div className={`${PAIR} transition-opacity${stale ? " opacity-60" : ""}`}>
          <TokenMix summary={summary} />
          <ActivityHeatmap summary={summary} metric={metric} range={summary.range} />
        </div>
      ) : !query.error && (
        <div className={PAIR} aria-busy="true" data-testid="skeleton-lower">
          <TokenMixSkeleton />
          <ActivityHeatmapSkeleton range={range} />
        </div>
      )}
      <Watchlist />
      <Threads range={range} project={project} />
      {/* A failed read is not an empty list. */}
      {(summary || !query.error) && <Compactions items={summary?.compactions} stale={stale} loading={query.isLoading} />}
      <BackfillBanner backfill={backfill} />
    </>
  );
}

export function TokenomosPage({ subPath }: { subPath: string }) {
  const nav = useBbNavigate();
  const t = useT();
  const [section, setSection] = useState("expenses");
  const [tracker, setTracker] = useState("__all__");
  // The metric is remembered in this browser too.
  const [metric, setMetricState] = useState<Metric>(readMetric);
  const setMetric = (m: Metric) => { setMetricState(m); remember(METRIC_KEY, m); };
  const defaultBy: By = useSettings().values?.defaultGrouping === "model" ? "model" : "provider";
  // The last range the user picked is remembered in this browser and used when the link names none.
  const { range, by, project } = parseSubPath(subPath, defaultBy, readRange());
  const go = (r: typeof range, b: By, p?: string) => {
    remember(RANGE_KEY, r);
    nav.toPluginPanel("tokenomos", { subPath: toSubPath(r, b, p), replace: true });
  };
  return (
    <div className="h-full overflow-y-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-6xl space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Tabs value={section} onValueChange={setSection}><TabsList aria-label={UNIT_WORDS[t.lang].section}><TabsTrigger value="expenses">{UNIT_WORDS[t.lang].expenses}</TabsTrigger><TabsTrigger value="unit">Unit economics</TabsTrigger></TabsList></Tabs>
          <Tabs value={range} onValueChange={(v) => go(v as typeof range, by, project)}>
            <TabsList aria-label={t("range.label")}>{RANGE_SEGMENTS.map((r) => <TabsTrigger key={r} value={r}>{t(`range.${r}`)}</TabsTrigger>)}</TabsList>
          </Tabs>
          {section === "unit" && <UnitProjectSelect project={tracker} onProjectChange={setTracker} />}
          {section === "expenses" && <><Tabs value={metric} onValueChange={(v) => setMetric(v as Metric)}>
            <TabsList aria-label={t("metric.label")}>{METRICS.map((m) => <TabsTrigger key={m} value={m}>{t(`metric.${m}`)}</TabsTrigger>)}</TabsList>
          </Tabs>
          <ProjectSelect value={project} onChange={(p) => go(range, by, p)} />
          <Tabs value={by} onValueChange={(v) => go(range, v as By, project)}>
            <TabsList aria-label={t("by.label")}>
              <TabsTrigger value="provider">{t("by.provider")}</TabsTrigger>
              <TabsTrigger value="model">{t("by.model")}</TabsTrigger>
            </TabsList>
          </Tabs>
          </>}
          <Button asChild variant="ghost" size="icon" className="ml-auto size-8 text-muted-foreground hover:text-foreground">
            <a href="/settings/plugins/tokenomos" aria-label={t("settings.open")} title={t("settings.open")}>
              <Icon name="Settings" className="size-4" aria-hidden />
            </a>
          </Button>
        </div>
        {section === "unit" ? <UnitEconomics range={range} project={tracker} /> : <Expenses range={range} by={by} project={project} metric={metric} />}
      </div>
    </div>
  );
}
