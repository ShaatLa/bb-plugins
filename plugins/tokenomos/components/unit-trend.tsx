import { useEffect, useState, type CSSProperties } from 'react';
import { experimental_useRpcQuery as useQuery } from '@get-bb/plugin-sdk/app';
import { rpcContract, type Range } from '../contract';
import { Skeleton } from './ui/skeleton';
import { useT, UNIT_WORDS } from './i18n';
import { ddmm, hhmm, weekday } from './format';
import { axis, change, changeText, tickText, trendLine, valueText, type Metric, type TrendPeriod } from './unit-series';
import { cn } from '../lib/utils';

export const GOOD = { color: 'light-dark(#15803d, #4ade80)' };
const COLORS = { '--c': 'light-dark(#2563eb, #60a5fa)', '--m': 'light-dark(#ea580c, #fb923c)' } as CSSProperties;
const HATCH = 'repeating-linear-gradient(135deg, var(--c) 0 3px, color-mix(in srgb, var(--c) 35%, transparent) 3px 6px)';

/** The window behind a number: past periods of the page's kind as columns, with a median trend line. */
export function UnitTrend({ open, metric, title, hint, projectId, range, timeZone, current, previous }: {
  open: boolean; metric: Metric; title: string; hint: string; projectId: string; range: Range; timeZone: string; current: TrendPeriod; previous: TrendPeriod;
}) {
  const t = useT(), w = UNIT_WORDS[t.lang];
  // How many periods back the selected column is; 0 is the current one.
  const [back, setBack] = useState(0);
  useEffect(() => { if (!open) setBack(0); }, [open]);
  // The phone sheet keeps its content mounted after closing, so mounting alone would not keep the series on demand.
  const q = useQuery({ contract: rpcContract, method: 'delivery.trend', input: { projectId, range, to: current.to }, enabled: open });

  // Oldest on the left. The current and the previous period come from the page itself.
  const columns = [...(q.data?.periods ?? [])].reverse().concat(previous, current).map(period => {
    const from = new Date(period.from), to = new Date(period.to);
    const day = (d: Date) => ddmm(d, t, timeZone);
    const label = range === 'day' ? `${weekday(from, t, timeZone)}, ${day(from)}` : `${day(from)} – ${day(to)}`;
    return { period, label, end: day(to), value: metric.read(period) };
  }).map((column, i, all) => {
    const moved = change(metric, column.value, all[i - 1]?.value);
    return { ...column, text: valueText(metric, column.value, w, t), change: moved && { text: changeText(metric, moved.delta, w.pp, t), good: moved.good } };
  });
  const count = columns.length, selected = Math.max(0, count - 1 - back), shown = columns[selected]!;
  const loading = !q.data && !q.error;
  const values = columns.map(c => c.value.n);
  const { max, step, cut } = axis(metric.kind, values);
  const height = (n: number) => `${100 * Math.min(n, max) / max}%`;
  const grid: number[] = [];
  for (let at = 0; at <= max * 1.0001; at += step) grid.push(at);
  const line = trendLine(values);
  const points = line.map(p => `${(p.i + 0.5) * 100 / count},${100 - 100 * Math.min(p.n, max) / max}`).join(' ');
  const partial = columns.some(c => c.value.incomplete);
  const incomplete = w.incomplete.toLowerCase();

  return <div style={COLORS}>
    <h4 className="text-xs font-medium text-muted-foreground">{title}</h4>
    <div data-testid="trend-head">
      <div className="mt-0.5 flex items-baseline gap-2 tabular-nums">
        <b className={shown.value.word ? 'text-[13px] font-medium text-muted-foreground' : 'text-base font-semibold'}>{shown.text}</b>
        {shown.change && <span style={shown.change.good ? GOOD : undefined}>{shown.change.text}</span>}
        <span className="ml-auto whitespace-nowrap text-muted-foreground">{shown.label}</span>
      </div>
      <div className="min-h-[17px] tabular-nums text-muted-foreground">{[shown.value.sub, shown.value.incomplete && incomplete].filter(Boolean).join(' · ')}</div>
    </div>
    {loading ? <Skeleton className="mt-2 h-[132px] w-full" data-testid="trend-loading" /> : <>
      <div className="relative ml-11 mt-2 h-[132px]" style={cut < Infinity ? { marginTop: 18 } : undefined}>
        {grid.map(at => <div key={at} aria-hidden className="absolute inset-x-0 border-t border-border" style={{ bottom: height(at) }}>
          <span className="absolute -top-2 right-full mr-1.5 whitespace-nowrap text-[10px] leading-4 text-muted-foreground">{tickText(metric.kind, at, t)}</span>
        </div>)}
        <div className="absolute inset-0 flex">
          {columns.map((c, i) => {
            const pick = () => setBack(count - 1 - i);
            return <button key={c.period.from} type="button" data-column aria-pressed={i === selected}
              aria-label={[`${c.label}: ${c.text}`, c.change?.text, c.value.incomplete && incomplete].filter(Boolean).join(', ')}
              className={cn('relative min-w-0 flex-1 cursor-pointer rounded focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-ring', i === selected && 'bg-muted')}
              onClick={pick} onFocus={pick} onMouseEnter={pick}>
              {c.value.n === null ? <span className={cn('absolute bottom-1 left-1/2 z-[1] -translate-x-1/2 rotate-180 whitespace-nowrap py-[3px] text-[10px] leading-3 text-muted-foreground', i === selected ? 'bg-muted' : 'bg-background')} style={{ writingMode: 'vertical-rl' }}>{c.text}</span> : <>
                <span data-bar data-incomplete={c.value.incomplete || undefined} className="absolute inset-x-0 bottom-0 mx-auto min-h-[2px] w-[72%] max-w-[76px] rounded-t-[3px]" style={{ height: height(c.value.n), background: c.value.incomplete ? HATCH : 'var(--c)' }} />
                {c.value.n > cut && <>
                  <span aria-hidden className="absolute left-[4%] right-[4%] top-4 h-[5px] border-y border-muted-foreground bg-background" style={{ transform: 'skewY(-9deg)' }} />
                  <span aria-hidden className="absolute -left-2 -right-2 -top-[15px] whitespace-nowrap text-center text-[10px] leading-[14px]">{tickText(metric.kind, Math.round(c.value.n), t)}</span>
                </>}
              </>}
            </button>;
          })}
        </div>
        {line.length > 0 && <svg aria-hidden data-testid="trend-line" viewBox="0 0 100 100" preserveAspectRatio="none" className="pointer-events-none absolute inset-0 z-0 h-full w-full overflow-visible">
          {([['var(--background)', 5], ['var(--m)', 2]] as const).map(([stroke, width]) => <polyline key={stroke} fill="none" stroke={stroke} strokeWidth={width} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" points={points} />)}
        </svg>}
      </div>
      <div aria-hidden className="ml-11 mt-1 flex text-[10px] text-muted-foreground">
        {columns.map((c, i) => <span key={c.period.from} className={cn('min-w-0 flex-1 whitespace-nowrap text-center', i === selected && 'font-medium text-foreground')}>{c.end}</span>)}
      </div>
      {(line.length > 0 || partial) && <div className="mt-[7px] flex flex-wrap gap-x-3.5 gap-y-0.5 text-[11px] text-muted-foreground">
        {line.length > 0 && <span className="inline-flex items-center gap-[5px]"><i aria-hidden className="h-0.5 w-3.5" style={{ background: 'var(--m)' }} />{w.trendLegend}</span>}
        {partial && <span className="inline-flex items-center gap-[5px]"><i aria-hidden className="size-2.5 rounded-sm" style={{ background: HATCH }} />{incomplete}</span>}
      </div>}
    </>}
    {q.error && <p className="mt-1.5 text-muted-foreground">{w.readFailed}</p>}
    <p className="mt-1.5 leading-snug text-muted-foreground">{(range === 'day' ? w.cutDay : w.cutPeriod).replace('{time}', hhmm(new Date(current.to), t, timeZone))}</p>
    <p className="mt-1.5 leading-snug text-muted-foreground">{hint}</p>
  </div>;
}
