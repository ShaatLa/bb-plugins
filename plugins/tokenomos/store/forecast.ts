import type { Database } from 'better-sqlite3';
import { costUsd, type Overrides } from '../pricing/price.js';
import { planSize } from '../components/pool.js';
import { applies, MAX_AGE, type Need } from '../ingest/quota-room.js';
import { windowKey, type LimitAccount, type LimitWindow } from '../ingest/usage-limits.js';
import { historyComplete, RECENT, steadyAt, windowLength } from './limits.js';

const HOUR = 3_600_000;

/** A window as `computeLimits` returns it: the reading with its pace. */
type Computed = LimitWindow & { asOf: number; rate: number | null; startsAt: number | null; elapsedShare: number | null };

export const accountRef = (a: LimitAccount) => ({ accountId: a.accountId ?? `${a.providerId}\0${a.label}`, label: a.label });

/**
 * The weekly provider-wide windows an account has reported, from its own snapshot and every source's history, so a
 * window that just reset and has no replacement yet is still expected. Keyed by `windowKey`.
 */
function expected(a: LimitAccount) {
  const out = new Map<string, LimitWindow[]>();
  for (const w of [...a.windows, ...(a.readings ?? []).flatMap(r => r.windows)]) {
    if (windowLength(w.kind, w.label) !== RECENT || applies({ providerId: a.providerId, modelId: '*', general: true }, w) !== true) continue;
    const key = windowKey(w);
    out.set(key, [...out.get(key) ?? [], w]);
  }
  return out;
}

function isFresh(a: LimitAccount, key: string, now: number) {
  const w = a.windows.find(x => windowKey(x) === key), at = a.observedAt;
  return a.status === 'ok' && !a.stale && at !== null && at <= now && now - at < MAX_AGE
    && !!w && !w.stale && w.resetsAt !== null && w.resetsAt > now && w.resetsAt - RECENT <= at;
}

/** The accounts where a newer observation would settle an expected window: just reset, or read too long ago. */
export function forecastNeeds(accounts: LimitAccount[], now: number) {
  const needs: { account: LimitAccount; need: Need }[] = [];
  for (const account of accounts) {
    if (account.status !== 'ok') continue;
    for (const [key, seen] of expected(account)) {
      if (isFresh(account, key, now)) continue;
      const held = account.windows.find(w => windowKey(w) === key);
      const over = (held ? [held] : seen).flatMap(w => {
        const at = w.resetsAt ?? w.resetWas;
        return at !== undefined && at <= now ? [{ resetsAt: at, lengthMs: RECENT }] : [];
      });
      if (over.length) needs.push({ account, need: { kind: 'reset', windows: over } });
      else if (account.observedAt !== null && now - account.observedAt >= MAX_AGE) needs.push({ account, need: { kind: 'age' } });
      else if (account.stale) needs.push({ account, need: { kind: 'stale' } });
    }
  }
  return needs;
}

/**
 * Percent used at the reset: the pace `computeLimits` picked, else the window's own average once it is a signal. One
 * formula on both sides of exhaustion, so the sum does not jump at 100%. Null: too early to tell.
 */
function atReset(w: Computed) {
  const { usedPercent, resetsAt, startsAt, asOf, rate, elapsedShare } = w;
  if (resetsAt === null || startsAt === null || elapsedShare === null) return null;
  if (rate !== null && asOf > startsAt) return usedPercent + rate * Math.max(0, resetsAt - asOf);
  return steadyAt(usedPercent, startsAt, RECENT, asOf) ? usedPercent / elapsedShare : null;
}

/**
 * The combined weekly forecast of the accounts, weighted by plan size, each window projected to its own reset. Unknown
 * unless every expected window of every account is fresh and every size is known. `computed` pairs with `accounts`.
 */
export function weeklyForecast(accounts: LimitAccount[], computed: { windows: Computed[] }[], sizes: Map<string, number>, now: number) {
  // The setting allows 0 and arbitrarily long numbers; neither is a size.
  const valid = new Map([...sizes].filter(([, n]) => n > 0 && Number.isFinite(n)));
  const unknown = <R extends string>(reasonCode: R, of: LimitAccount[]) => ({ state: 'unknown' as const, reasonCode, accounts: of.map(accountRef) });
  const rows = accounts.map((account, i) => ({ account, keys: [...expected(account).keys()], windows: computed[i]!.windows }))
    // An account with no weekly window is no part of the sum, unless it failed and so may only look that way.
    .filter(r => r.keys.length || r.account.status !== 'ok');
  if (!rows.length) return unknown('no_subscriptions', []);
  const old = rows.filter(r => !r.keys.length || !r.keys.every(key => isFresh(r.account, key, now)));
  if (old.length) return unknown('not_fresh', old.map(r => r.account));
  const measured = rows.map(r => {
    const windows = r.keys.map(key => r.windows.find(w => windowKey(w) === key)!);
    const forecasts = windows.map(w => ({ forecastPercent: atReset(w), resetsAt: w.resetsAt! }));
    const size = planSize(r.account, valid) ?? valid.get(r.account.providerId) ?? null;
    return { account: r.account, size, forecasts };
  });
  const early = measured.filter(m => m.forecasts.some(f => f.forecastPercent === null));
  if (early.length) return unknown('too_early', early.map(m => m.account));
  const unsized = measured.filter(m => m.size === null);
  if (unsized.length) return unknown('plan_size_unknown', unsized.map(m => m.account));
  const subscriptions = measured.map(({ account, size, forecasts }) => {
    // With more than one weekly window the one that runs highest is the subscription's.
    const top = forecasts.reduce((a, b) => b.forecastPercent! > a.forecastPercent! ? b : a);
    return { ...accountRef(account), providerId: account.providerId, size: size!, forecastPercent: top.forecastPercent!, resetsAt: top.resetsAt };
  });
  return {
    state: 'known' as const,
    forecastPercent: subscriptions.reduce((n, s) => n + s.size * s.forecastPercent, 0) / subscriptions.reduce((n, s) => n + s.size, 0),
    // The oldest of the readings: the forecast is no newer than that.
    measuredAt: Math.min(...measured.map(m => m.account.observedAt!)),
    subscriptions,
  };
}

/** Spend that belongs to no bb project: unknown, outside bb, or a local call of no thread. */
const NO_PROJECT = new Set(['', '~outside', '~local-calls']);
type Spend = { project_id: string; model: string; tier: string; band: number; fresh_in: number; cache_read: number; cache_write_short: number; cache_write_long: number; output: number };

/**
 * Each project's share of the API-equivalent spend bb recorded for the providers over one weekly window length up to
 * `now`. Hour granularity: the hour the period starts in is counted whole. No split by subscription or machine exists.
 */
export function projectShares(db: Database, providers: string[], now: number, overrides: Overrides, includeOutsideBb: boolean) {
  const backfill = db.prepare("SELECT value FROM cursor WHERE name='backfill-progress'").get() as { value: string } | undefined;
  let done = false;
  try { done = JSON.parse(backfill?.value ?? 'null')?.done === true; } catch { /* unreadable: not done */ }
  if (!done) return { state: 'unknown' as const, reasonCode: 'backfill_running' as const };
  const from = Math.floor((now - RECENT) / HOUR) * HOUR;
  const rows = db.prepare(`SELECT project_id,model,tier,band,SUM(fresh_in) fresh_in,SUM(cache_read) cache_read,SUM(cache_write_short) cache_write_short,SUM(cache_write_long) cache_write_long,SUM(output) output
    FROM usage_hourly WHERE provider IN (${providers.map(() => '?').join(',')}) AND hour>=? AND hour<=? GROUP BY project_id,model,tier,band`).all(...providers, from, now) as Spend[];
  let total = 0, outside = 0, partial = !includeOutsideBb || providers.some(p => !historyComplete(db, p, now));
  const projects = new Map<string, number>();
  for (const r of rows) {
    const usd = costUsd({ freshIn: r.fresh_in, cacheRead: r.cache_read, cacheWriteShort: r.cache_write_short, cacheWriteLong: r.cache_write_long, output: r.output }, r.model, r.tier, r.band, overrides);
    if (usd === null) { partial = true; continue; }
    total += usd;
    if (NO_PROJECT.has(r.project_id)) outside += usd;
    else projects.set(r.project_id, (projects.get(r.project_id) ?? 0) + usd);
  }
  if (!(total > 0)) return { state: 'unknown' as const, reasonCode: 'no_spend' as const };
  return {
    state: 'known' as const, period: { from, to: now },
    projects: [...projects].map(([projectId, usd]) => ({ projectId, percent: usd / total * 100 })).sort((a, b) => b.percent - a.percent),
    outsidePercent: outside / total * 100, partial,
  };
}
