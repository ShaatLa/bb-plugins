// Whether a plan size is missing or looks outdated: the price of 1% of a weekly limit, kept week by week.
import { planSize } from '../components/pool.js';
import type { LimitAccount } from '../ingest/usage-limits.js';
import { RECENT } from './limits.js';

type Plan = Pick<LimitAccount, 'providerId' | 'multiplier' | 'planId' | 'plan'>;

/** The setting allows 0 and arbitrarily long numbers; neither is a size. */
const validSizes = (sizes: Map<string, number>) => new Map([...sizes].filter(([, n]) => n > 0 && Number.isFinite(n)));

/** The size an account is weighed by: reported, else set for its plan, else set for its whole provider. */
export function sizeOf(account: Plan, sizes: Map<string, number>): number | null {
  const valid = validSizes(sizes);
  return planSize(account, valid) ?? valid.get(account.providerId) ?? null;
}

/** A plan needs its own size, so a new tier is unset even when a size for the whole provider stands in for it. */
export function isUnset(account: Plan, sizes: Map<string, number>): boolean {
  return account.planId || account.plan ? planSize(account, validSizes(sizes)) === null : sizeOf(account, sizes) === null;
}

/** Times the price of 1% must rise or fall, at an unchanged size, to be called a change of plan. */
export const JUMP = 3;
const KEEP_WEEKS = 5;

export type Sample = { resetsAt: number; price: number };
/** One provider's record. `basis` is the price overrides the prices were counted with. */
export type PriceState = {
  size: number | null; basis: string;
  weeks: Sample[];
  /** The latest sample of the current basis. */
  last?: Sample;
  /** The price that jumped and what it was compared with; stays until the size changes or the user accepts it. */
  flagged?: { price: number; baseline: number };
};

const sameWeek = (a: Sample, b: Sample) => Math.abs(a.resetsAt - b.resetsAt) < RECENT / 2;
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** The record after a read: a new size starts over, new prices forget the old ones, a jump is flagged. */
export function update(state: PriceState | undefined, size: number | null, basis: string, sample: Sample | null): PriceState {
  if (!state || state.size !== size) return { size, basis, weeks: sample ? [sample] : [], ...sample && { last: sample } };
  const held: PriceState = state.basis === basis ? state : { size, basis, weeks: [], ...state.flagged && { flagged: state.flagged } };
  if (!sample) return held;
  if (held.flagged) return { ...held, last: sample };
  const others = held.weeks.filter(w => !sameWeek(w, sample));
  if (others.length) {
    const baseline = median(others.map(w => w.price)), ratio = sample.price / baseline;
    if (ratio >= JUMP || ratio <= 1 / JUMP) return { ...held, last: sample, flagged: { price: sample.price, baseline } };
  }
  return { ...held, last: sample, weeks: [...others, sample].slice(-KEEP_WEEKS) };
}

/** The user says the size is right: the latest price is the usual one from now on. */
export function accept({ size, basis, last }: PriceState): PriceState {
  return { size, basis, weeks: last ? [last] : [], ...last && { last } };
}
