import { describe, expect, it } from 'vitest';
import { axis, change, changeText, METRICS, trendLine, valueText, type MetricId, type TrendPeriod, type Word } from './unit-series';
import { pctChange } from './format';
import { makeT } from './i18n';

const t = makeT('en');
const words: Record<Word, string> = { noData: 'no data', noClosed: 'no closed tasks', few: 'not enough data', noReviews: 'no reviews', noPrs: 'no PRs' };
const stat = (value: number | null, samples = 6, partial = false) => ({ value, samples, partial, estimated: false });
const clean = { partial: false, reasons: [] };
const period = (over: Partial<TrendPeriod> = {}): TrendPeriod => ({
  from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T12:00:00.000Z', available: true, fullCostPerDoneCardUsd: 10,
  fullCostCoverage: { ...clean, estimated: false }, doneCards: 6, medianDirectUsd: stat(4), medianCycleMs: stat(7_200_000), medianPrUsd: stat(3),
  prCoverage: clean, prCount: 6, quality: { firstApprovals: 3, reviewed: 6, withoutVerdict: 0, firstApprovalFraction: 0.5, rework: null, coverage: clean }, ...over,
});
const metric = (id: MetricId) => METRICS.find(m => m.id === id)!;
const read = (id: MetricId, over: Partial<TrendPeriod>) => valueText(metric(id), metric(id).read(period(over)), words, t);

describe('a number or the words for it', () => {
  const none = { samples: 0, value: null, partial: false, estimated: false };
  const unreviewed = { firstApprovals: 0, reviewed: 0, withoutVerdict: 0, firstApprovalFraction: null, rework: null, coverage: clean };
  const partial = { partial: true, reasons: ['pr_state_unknown'] };
  it.each<[string, MetricId, Partial<TrendPeriod>, string]>([
    ['an unavailable period', 'full', { available: false }, 'no data'],
    ['an unknown closed count', 'closed', { doneCards: null }, 'no data'],
    ['a measured zero of closed tasks', 'closed', { doneCards: 0 }, '0'],
    ['a zero count with partial usage', 'closed', { doneCards: 0, fullCostCoverage: { partial: true, reasons: ['backfill_incomplete'], estimated: false } }, '0'],
    ['full cost without closed tasks', 'full', { doneCards: 0, fullCostPerDoneCardUsd: null }, 'no closed tasks'],
    ['full cost without spend', 'full', { fullCostPerDoneCardUsd: null }, 'no data'],
    ['direct cost without closed tasks', 'direct', { doneCards: 0, medianDirectUsd: none }, 'no closed tasks'],
    ['direct cost without samples', 'direct', { medianDirectUsd: none }, 'no data'],
    ['direct cost under five samples', 'direct', { medianDirectUsd: stat(4, 4) }, 'not enough data'],
    ['a measured $0', 'direct', { medianDirectUsd: stat(0) }, '$0.00'],
    ['duration under five samples', 'cycle', { medianCycleMs: stat(4, 4) }, 'not enough data'],
    ['nothing reviewed', 'quality', { quality: unreviewed }, 'no reviews'],
    ['a measured 0%', 'quality', { quality: { ...unreviewed, reviewed: 2, firstApprovalFraction: 0 } }, '0%'],
    ['no merged PRs', 'pr', { prCount: 0, medianPrUsd: none }, 'no PRs'],
    ['no PRs with partial coverage', 'pr', { prCount: 0, medianPrUsd: none, prCoverage: partial }, 'no data'],
    ['merged PRs without a price', 'pr', { prCount: 3, medianPrUsd: none }, 'no data'],
    ['PRs under five samples', 'pr', { prCount: 3, medianPrUsd: stat(3, 3) }, 'not enough data'],
  ])('%s', (_, id, over, text) => expect(read(id, over)).toBe(text));
  it('keeps the incomplete and estimated marks of a number', () => {
    expect(metric('direct').read(period({ medianDirectUsd: { ...stat(4, 6, true), estimated: true } }))).toMatchObject({ incomplete: true, estimated: true });
    expect(read('full', { fullCostCoverage: { ...clean, estimated: true } })).toBe('~ $10.00');
    expect(read('full', { fullCostCoverage: { partial: true, reasons: ['project_spend_partial'], estimated: true } })).toBe('≥ $10.00');
  });
});

describe('change between two periods', () => {
  const value = (id: MetricId, over: Partial<TrendPeriod> = {}) => metric(id).read(period(over));
  it('is relative, in points for a share, and good in the metric direction', () => {
    const cost = change(metric('direct'), value('direct', { medianDirectUsd: stat(3) }), value('direct'))!;
    expect([changeText(metric('direct'), cost.delta, 'pp', t), cost.good]).toEqual(['−25%', true]);
    const share = change(metric('quality'), value('quality'), value('quality', { quality: { ...period().quality, firstApprovalFraction: 0 } }))!;
    expect([changeText(metric('quality'), share.delta, 'pp', t), share.good]).toEqual(['+50 pp', true]);
  });
  it('prints a relative change like the rest of the page', () => {
    const ru = makeT('ru');
    expect(changeText(metric('direct'), -25, 'pp', ru)).toBe(pctChange(3, 4, ru));
  });
  it('is absent against words or a zero', () => {
    expect(change(metric('direct'), value('direct'), value('direct', { available: false }))).toBeNull();
    expect(change(metric('closed'), value('closed'), value('closed', { doneCards: 0 }))).toBeNull();
    expect(change(metric('closed'), value('closed'), undefined)).toBeNull();
  });
});

describe('trend line', () => {
  it('is the median of the three nearest values, ignores one outlier and reaches both ends', () => {
    expect(trendLine([14, 16, 188, 18, 21]).map(p => p.n)).toEqual([16, 16, 18, 21, 21]);
  });
  it('skips empty periods and is absent under three values', () => {
    expect(trendLine([null, 1, null, 3, 2, null])).toEqual([{ i: 1, n: 2 }, { i: 3, n: 2 }, { i: 4, n: 2 }]);
    expect(trendLine([null, 1, 2])).toEqual([]);
  });
});

describe('axis', () => {
  it('cuts one outlier so that the other columns keep their height', () => {
    expect(axis('money', [14, 188, 21, 19, null])).toEqual({ max: 26.25, step: 10, cut: 26.25 });
  });
  it('does not cut an ordinary series, or a pair of values', () => {
    expect(axis('money', [14, 30, 21])).toEqual({ max: 30, step: 10, cut: Infinity });
    expect(axis('money', [1, 100])).toMatchObject({ cut: Infinity });
  });
  it('keeps a share at 0–100% and gives an empty series a scale', () => {
    expect(axis('percent', [0.2])).toEqual({ max: 1, step: 0.5, cut: Infinity });
    expect(axis('number', [null])).toEqual({ max: 1, step: 0.5, cut: Infinity });
  });
});
