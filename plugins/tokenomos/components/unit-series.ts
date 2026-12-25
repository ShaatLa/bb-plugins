import type { z } from 'zod';
import type { periodSchema, trendPeriodSchema } from '../delivery-contract';
import { fmtInt, fmtPercent, fmtSpan, fmtUsd } from './format';
import type { T } from './i18n';

/** The six numbers of Unit economics, read the same way by a tile and by a column of its trend window. */
export type TrendPeriod = z.infer<typeof trendPeriodSchema>;
type Period = z.infer<typeof periodSchema>;
export const asTrendPeriod = (p: Period): TrendPeriod => ({ ...p, prCount: p.prs.length });

export type Word = 'noData' | 'noClosed' | 'few' | 'noReviews' | 'noPrs';
/** A number, or the words that stand in for it. A missing value is never a zero. */
export type Value = { n: number | null; word: Word | null; incomplete: boolean; estimated: boolean; sub: string | null };
export type MetricId = 'full' | 'direct' | 'cycle' | 'quality' | 'closed' | 'pr';
/** `good` is the direction of a change for the better. */
export type Metric = { id: MetricId; kind: 'money' | 'time' | 'percent' | 'number'; good: 1 | -1; read: (p: TrendPeriod) => Value };

const none = (word: Word): Value => ({ n: null, word, incomplete: false, estimated: false, sub: null });
const num = (n: number, incomplete = false, estimated = false, sub: string | null = null): Value => ({ n, word: null, incomplete, estimated, sub });
const missing = (p: TrendPeriod) => !p.available || p.doneCards === null;
function sampled(s: TrendPeriod['medianDirectUsd']): Value {
  if (!s.samples || s.value === null) return none('noData');
  return s.samples < 5 ? none('few') : num(s.value, s.partial, s.estimated);
}
const ofDone = (p: TrendPeriod, s: TrendPeriod['medianDirectUsd']) => missing(p) ? none('noData') : p.doneCards === 0 ? none('noClosed') : sampled(s);

export const METRICS: Metric[] = [
  { id: 'full', kind: 'money', good: -1, read: p => missing(p) ? none('noData') : p.doneCards === 0 ? none('noClosed')
    : p.fullCostPerDoneCardUsd === null ? none('noData') : num(p.fullCostPerDoneCardUsd, p.fullCostCoverage.partial, p.fullCostCoverage.estimated) },
  { id: 'direct', kind: 'money', good: -1, read: p => ofDone(p, p.medianDirectUsd) },
  { id: 'cycle', kind: 'time', good: -1, read: p => ofDone(p, p.medianCycleMs) },
  { id: 'quality', kind: 'percent', good: 1, read: p => {
    const { reviewed, firstApprovals, firstApprovalFraction } = p.quality;
    if (missing(p) || reviewed === null) return none('noData');
    return !reviewed || firstApprovalFraction === null ? none('noReviews') : num(firstApprovalFraction, false, false, `${firstApprovals} / ${reviewed}`);
  } },
  { id: 'closed', kind: 'number', good: 1, read: p => missing(p) ? none('noData') : num(p.doneCards!) },
  { id: 'pr', kind: 'money', good: -1, read: p => missing(p) ? none('noData')
    : p.prCount === 0 ? none(p.prCoverage.partial ? 'noData' : 'noPrs') : sampled(p.medianPrUsd) },
];

export function formatNumber(kind: Metric['kind'], n: number, t: T): string {
  return kind === 'money' ? fmtUsd(n, t) : kind === 'time' ? fmtSpan(n, t) : kind === 'percent' ? fmtPercent(n, t) : fmtInt(n, t);
}
export function valueText(metric: Metric, v: Value, words: Record<Word, string>, t: T): string {
  // Full cost is a sum divided by a count: an incomplete one is a lower bound.
  const mark = metric.id === 'full' && v.incomplete ? '≥ ' : v.estimated ? '~ ' : '';
  return v.word ? words[v.word] : `${mark}${formatNumber(metric.kind, v.n!, t)}`;
}

/** Change from `before` to `now`: percentage points for a share, percent otherwise; null when there is nothing to compare. */
export function change(metric: Metric, now: Value, before: Value | undefined): { delta: number; good: boolean } | null {
  const points = metric.kind === 'percent';
  if (!before || now.n === null || before.n === null || (!points && before.n === 0)) return null;
  const delta = Math.round((points ? now.n - before.n : (now.n - before.n) / before.n) * 100);
  return { delta, good: delta * metric.good > 0 };
}
export function changeText(metric: Metric, delta: number, pp: string, t: T): string {
  const size = metric.kind === 'percent' ? `${fmtInt(Math.abs(delta), t)} ${pp}` : fmtPercent(Math.abs(delta) / 100, t);
  return `${delta > 0 ? '+' : delta < 0 ? '−' : ''}${size}`;
}

/** Median of the three nearest periods that have a value, oldest first; empty below three values. */
export function trendLine(values: (number | null)[]): { i: number; n: number }[] {
  const known = values.flatMap((n, i) => n === null ? [] : [{ i, n }]);
  if (known.length < 3) return [];
  return known.map(({ i }, j) => {
    const start = Math.max(0, Math.min(j - 1, known.length - 3));
    return { i, n: known.slice(start, start + 3).map(x => x.n).sort((a, b) => a - b)[1]! };
  });
}

const HOUR = 3_600_000;
const TIME_STEPS = [60_000, 300_000, 600_000, 1_800_000, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, 24 * HOUR, 48 * HOUR, 120 * HOUR, 240 * HOUR];
const NUMBER_STEPS = Array.from({ length: 8 }, (_, e) => [1, 2, 5].map(k => k * 10 ** (e - 1))).flat();

/** Top and grid step of the chart. One value above three times the next one is cut at `cut`, so that the others keep their height. */
export function axis(kind: Metric['kind'], values: (number | null)[]): { max: number; step: number; cut: number } {
  if (kind === 'percent') return { max: 1, step: 0.5, cut: Infinity };
  const [first = 0, second = 0, third] = values.filter((n): n is number => n !== null).sort((a, b) => b - a);
  const out = third !== undefined && second > 0 && first > 3 * second;
  const top = (out ? second * 1.25 : first) || 1;
  const step = (kind === 'time' ? TIME_STEPS : NUMBER_STEPS).find(s => top / s <= 4) ?? top;
  return { max: out ? top : Math.max(top, step), step, cut: out ? top : Infinity };
}

export function tickText(kind: Metric['kind'], n: number, t: T): string {
  if (kind === 'percent') return fmtPercent(n, t);
  if (kind === 'time') return n ? fmtSpan(n, t) : '0';
  const text = new Intl.NumberFormat(t.locale).format(n);
  return kind === 'money' ? `$${text}` : text;
}
