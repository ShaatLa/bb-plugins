// The `--brief` answers of the CLI: pure projections of reports that are already computed.
import type { z } from 'zod';
import type { Cost, rpcContract } from './contract.js';
import type { deliveryOutput } from './delivery-contract.js';

type Delivery = z.infer<typeof deliveryOutput>;
type Summary = z.infer<typeof rpcContract.summary.output>;
type Period = Delivery['current'];

const money = ({ usd, estimated, partial }: Cost) => ({ usd, estimated, partial });
const bounds = ({ from, to, available, coverage }: Period) => ({ from, to, available, coverage });

/** The most expensive task of the current period and the role whose cost grew the most. No titles and no card list. */
export function deliveryBrief(d: Delivery) {
  const { current, previous } = d;
  const tasks = current.cards.filter(c => c.type === 'task');
  const priced = tasks.filter(c => c.directCost.usd !== null);
  const top = priced.reduce<Period['cards'][number] | null>((best, c) => (!best || c.directCost.usd! > best.directCost.usd! ? c : best), null);
  const before = new Map(previous.roles.map(r => [r.role, r]));
  const after = new Map(current.roles.map(r => [r.role, r]));
  const comparable = current.available && previous.available;
  const omittedRoles: string[] = [];
  let increase: { role: string; deltaUsd: number; previous: ReturnType<typeof money>; current: ReturnType<typeof money>; sessions: number[] } | null = null;
  if (comparable) for (const role of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(role), b = after.get(role);
    if (!a || !b || a.total.usd === null || b.total.usd === null) { omittedRoles.push(role); continue; }
    const deltaUsd = b.total.usd - a.total.usd;
    if (deltaUsd > (increase?.deltaUsd ?? 0)) increase = { role, deltaUsd, previous: money(a.total), current: money(b.total), sessions: [a.sessions, b.sessions] };
  }
  return {
    trackerId: d.trackerId, priceVersion: d.priceVersion, sharedSpendPool: d.sharedSpendPool,
    current: bounds(current), previous: bounds(previous),
    tasks: current.available ? {
      count: tasks.length, unpriced: tasks.length - priced.length,
      incomplete: tasks.filter(c => c.directCost.partial || c.coverage.partial).length,
      highestKnownWholeTask: top && { key: top.key, cost: money(top.directCost), coverage: top.coverage },
    } : null,
    roleComparison: comparable ? {
      omittedRoles,
      partial: [...previous.roles, ...current.roles].some(r => r.total.partial) || current.coverage.partial || previous.coverage.partial,
      largestKnownIncrease: increase,
    } : null,
  };
}

/** Totals of the range and of the period before it. The summary does not report the import progress. */
export function summaryBrief({ range, from, to, totals, previous, kpis, localSavings, compactionSavings }: Summary) {
  return {
    range, from, to,
    current: { ...money(totals), calls: kpis.calls, tokens: kpis.tokens },
    previous: previous && { ...money(previous), calls: kpis.callsPrev, tokens: kpis.tokensPrev },
    localSavings, compactionSavings,
    backfill: 'not_reported_by_summary' as const,
  };
}
