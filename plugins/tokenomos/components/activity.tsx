import { useRef, useState } from "react";
import type { Range } from "../contract";
import { fmtMetric, fmtTokens, fmtUsd, hourLabel, weekdayName, type Metric, type Shown } from "./format";
import { seriesColor } from "./colors";
import { useT, type T } from "./i18n";
import { Card, Muted, SkeletonLine } from "./shared";
import { Skeleton } from "./ui/skeleton";
import type { SummaryOutput } from "./types";

type Cell = SummaryOutput["heatmap"]["cells"][number];
const LEVELS = 5;
// Tint steps of the one sequential hue over the card surface, light to strong; step 0 is "no activity".
const TINT = [14, 32, 50, 70, 92];
// The skeleton is laid out with the same classes.
const FRAME = "space-y-3", HEAD = "flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5";

const valueOf = (c: Cell, m: Shown) => (m === "usd" ? (c.usd ?? 0) : m === "calls" ? c.calls : c.tokens);
const level = (v: number, max: number) => (v <= 0 || max <= 0 ? -1 : Math.min(LEVELS - 1, Math.floor(Math.sqrt(v / max) * LEVELS - 1e-9)));
const tint = (lv: number) => (lv < 0 ? "var(--muted)" : `color-mix(in oklab, ${seriesColor(1)} ${TINT[lv]}%, transparent)`);

function describe(c: Cell, t: T, estimated: boolean) {
  const money = c.usd === null ? t("noPrice") : `${estimated ? "~" : ""}${fmtUsd(c.usd, t)}`;
  return `${money} · ${t("tokShort", { value: fmtTokens(c.tokens, t) })} · ${t("calls.count", { n: c.calls })}`;
}

/** The title, the hour labels, one row per weekday and the legend while the summary loads. */
export function ActivityHeatmapSkeleton({ range }: { range: Range }) {
  return (
    <Card className={FRAME}>
      <div className={HEAD}>
        <SkeletonLine className="text-sm" />
        <SkeletonLine className="text-xs" width="w-40" />
      </div>
      <div className="space-y-0.5">
        <SkeletonLine className="text-[10px] leading-none" width="w-full" />
        {/* The day range spans at most two weekdays. */}
        {Array.from({ length: range === "day" ? 2 : 7 }, (_, i) => <Skeleton key={i} data-row className="h-5 rounded-[2px]" />)}
      </div>
      <SkeletonLine className="justify-end text-xs" width="w-32" />
    </Card>
  );
}

/** Weekday × hour grid in one hue: tint = the chosen metric relative to the busiest cell. */
export function ActivityHeatmap({ summary, metric, range }: { summary: SummaryOutput; metric: Metric; range: Range }) {
  const t = useT();
  const [hover, setHover] = useState<{ cell: Cell | null; weekday: number; hour: number; left: number; top: number; align: "start" | "center" | "end" } | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const { cells } = summary.heatmap;
  const estimated = summary.kpis.estimated || summary.kpis.partial;
  const shown: Shown = metric === "cost" ? (cells.some((c) => c.usd !== null) ? "usd" : "tokens") : metric;
  const byKey = new Map(cells.map((c) => [c.weekday * 24 + c.hour, c]));
  const max = Math.max(0, ...cells.map((c) => valueOf(c, shown)));
  const busiest = cells.reduce<Cell | null>((best, c) => (valueOf(c, shown) > (best ? valueOf(best, shown) : 0) ? c : best), null);
  // The day range is the last 24 hours, so it spans up to two weekdays: draw those rows, oldest first.
  // The week range is the last 7 calendar days: start at its first day so today is the bottom row.
  const end = new Date(summary.to), today = (end.getDay() + 6) % 7, start = new Date(summary.from), first = (start.getDay() + 6) % 7;
  const days = range === "day" ? (first === today ? [today] : [first, today]) : Array.from({ length: 7 }, (_, i) => ((range === "week" ? first : 0) + i) % 7);
  // Hours after now on today's row have not happened yet, and on the day range the hours before its start on
  // yesterday's row are outside it: leave both blank instead of grey "0 calls".
  const future = (wd: number, h: number) => (range === "day" || range === "week") && wd === today && wd === days[days.length - 1] && h > end.getHours();
  const before = (wd: number, h: number) => range === "day" && wd !== today && wd === first && h < start.getHours();
  // A tooltip is up to ~220 px wide: near either edge of the grid it opens inward so it stays inside the card.
  const show = (weekday: number, hour: number, el: HTMLElement) => {
    const left = el.offsetLeft + el.offsetWidth / 2, width = grid.current?.clientWidth ?? 0;
    setHover({ cell: byKey.get(weekday * 24 + hour) ?? null, weekday, hour, left, top: el.offsetTop, align: left < 112 ? "start" : width - left < 112 ? "end" : "center" });
  };
  const money = (v: number) => (shown === "usd" ? `${estimated ? "~" : ""}${fmtMetric(shown, v, t)}` : shown === "calls" ? t("calls.count", { n: v }) : fmtMetric(shown, v, t));
  return (
    <Card className={FRAME}>
      <div className={HEAD}>
        <h2 className="text-sm font-medium text-foreground">{t("activity.title")}</h2>
        {busiest && <span className="text-xs text-muted-foreground tabular-nums">{t("activity.busiest", { when: `${weekdayName(busiest.weekday, t)} ${hourLabel(busiest.hour)}`, value: money(valueOf(busiest, shown)) })}</span>}
      </div>
      {!busiest ? <Muted>{t("chart.empty")}</Muted> : (
        <>
          <div ref={grid} role="grid" aria-label={t("activity.aria")} className="relative grid grid-cols-[2rem_repeat(24,minmax(0,1fr))] items-center gap-0.5" onPointerLeave={() => setHover(null)}>
            <span />
            {Array.from({ length: 24 }, (_, h) => <span key={h} aria-hidden className="text-center text-[10px] leading-none text-muted-foreground tabular-nums">{h % 3 === 0 ? String(h).padStart(2, "0") : ""}</span>)}
            {days.map((wd) => (
              <div key={wd} role="row" className="contents">
                <span className="pr-1 text-xs text-muted-foreground">{weekdayName(wd, t)}</span>
                {Array.from({ length: 24 }, (_, h) => {
                  if (future(wd, h) || before(wd, h)) return <span key={h} aria-hidden className="h-5" />;
                  const cell = byKey.get(wd * 24 + h);
                  const lv = cell ? level(valueOf(cell, shown), max) : -1;
                  return (
                    <span key={h} role="gridcell" tabIndex={0} data-level={lv}
                      aria-label={`${weekdayName(wd, t)} ${hourLabel(h)}: ${cell ? describe(cell, t, estimated) : t("calls.count", { n: 0 })}`}
                      className="h-5 rounded-[2px] outline-none transition-opacity hover:opacity-80 focus-visible:ring-1 focus-visible:ring-ring"
                      style={{ background: tint(lv) }}
                      onPointerEnter={(e) => show(wd, h, e.currentTarget)} onFocus={(e) => show(wd, h, e.currentTarget)} onBlur={() => setHover(null)} />
                  );
                })}
              </div>
            ))}
            {hover && (
              <div role="tooltip" className={`pointer-events-none absolute z-10 ${hover.align === "start" ? "-translate-x-4" : hover.align === "end" ? "-translate-x-[calc(100%-1rem)]" : "-translate-x-1/2"} -translate-y-full whitespace-nowrap rounded-md border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md`} style={{ left: hover.left, top: hover.top - 4 }}>
                <div className="text-muted-foreground">{weekdayName(hover.weekday, t)} {hourLabel(hover.hour)}</div>
                <div className="tabular-nums">{hover.cell ? describe(hover.cell, t, estimated) : t("calls.count", { n: 0 })}</div>
              </div>
            )}
          </div>
          <div className="flex items-center justify-end gap-1.5 text-xs text-muted-foreground" aria-hidden>
            {t("activity.less")}
            {[-1, ...TINT.map((_, i) => i)].map((lv) => <span key={lv} className="size-2.5 rounded-[2px]" style={{ background: tint(lv) }} />)}
            {t("activity.more")}
          </div>
        </>
      )}
    </Card>
  );
}
