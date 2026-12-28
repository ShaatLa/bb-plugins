import { createHash } from 'node:crypto';
import type { PluginBbSdk } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { roomQuerySchema, roomScoreSchema } from '../contract.js';
import { resolveModel } from '../pricing/price.js';
import { windowLength } from '../store/limits.js';
import { providerScopes } from './family.js';
import { windowKey, type LimitAccount, type LimitWindow } from './usage-limits.js';

type Query = z.infer<typeof roomQuerySchema>;
/** `general`: the provider as a whole, measured by its provider-wide windows only (no model or family window). */
export type Measured = Pick<Query, 'providerId' | 'modelId' | 'familyKey'> & { general?: true };
type Score = z.infer<typeof roomScoreSchema>;
type Coverage = Score['coverage'];
export type PoolProvider = 'claude' | 'codex';

export const POOL = 'account-pool';
export const MAX_AGE = 30 * 60_000;
const unverifiedCoverage = { usable: null, measured: null, paidKeys: null };
export const poolProvider = (provider: string): PoolProvider | undefined =>
  provider === 'claude-code' ? 'claude' : provider === 'codex' ? 'codex' : undefined;
const routing = z.object({ claude: z.boolean(), codex: z.boolean() });
const statusSchema = z.object({
  accepting: z.boolean(), routing,
  parent: z.object({ mode: z.string(), availability: routing.optional() }).nullable(),
});
const accountSchema = z.object({
  id: z.string().min(1), provider: z.string(), kind: z.enum(['oauth', 'api-key']),
  enabled: z.boolean(), status: z.enum(['ready', 'disabled', 'exhausted', 'error']),
  heldUntil: z.number().finite().nullable(),
  usageRestriction: z.object({ reason: z.string(), resetAt: z.number().finite().nullable() }).nullable(),
});
type PoolAccount = z.infer<typeof accountSchema>;

export async function readPool(sdk: PluginBbSdk, hostId: string, selfHost: string | null, queries: Query[], timeoutMs: number) {
  if (hostId !== selfHost || !queries.some(q => q.route === 'pooled' && poolProvider(q.providerId))) return null;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const [rawStatus, rawRows] = await Promise.all([
      sdk.plugins.callRpc({ pluginId: POOL, method: 'status.get', input: null, outputSchema: z.unknown(), signal }),
      sdk.plugins.callRpc({ pluginId: POOL, method: 'account.list', input: null, outputSchema: z.unknown(), signal }),
    ]);
    const status = statusSchema.parse(rawStatus);
    const rows = z.array(z.unknown()).parse(rawRows);
    // The local account list does not describe the upstream router in proxy mode.
    if (!status.accepting || status.parent && status.parent.mode !== 'isolate') return null;
    return { status, rows };
  } catch {
    return null;
  }
}

type Pool = Awaited<ReturnType<typeof readPool>>;

function routableAccounts(value: Pool, provider: PoolProvider, now: number): PoolAccount[] | null {
  if (!value?.status.routing[provider]) return null;
  const rows: PoolAccount[] = [];
  const ids = new Set<string>();
  for (const raw of value.rows) {
    const identity = z.object({ provider: z.string() }).safeParse(raw);
    if (!identity.success) return null;
    if (identity.data.provider !== provider) continue;
    const parsed = accountSchema.safeParse(raw);
    if (!parsed.success || ids.has(parsed.data.id)) return null;
    const row = parsed.data;
    ids.add(row.id);
    if (!row.enabled || row.status !== 'ready' || row.heldUntil !== null && row.heldUntil > now) continue;
    const restriction = row.usageRestriction;
    if (restriction && (restriction.resetAt === null || restriction.resetAt > now)) {
      if (restriction.reason !== 'spend_control_reached') return null;
      continue;
    }
    rows.push(row);
  }
  return rows;
}

export function applies(query: Measured, window: LimitWindow): boolean | null {
  const scope = window.model?.toLowerCase();
  if (window.model === null) return true;
  // Antigravity's general Gemini bucket is its provider-wide window; every other scoped window belongs to a model or family.
  if (query.general) return query.providerId === 'antigravity' && scope === 'gemini models';
  if (scope === query.modelId.toLowerCase() || scope === query.familyKey?.toLowerCase()) return true;
  if (query.providerId === 'antigravity') {
    // The provider exposes a general Gemini bucket and a separate Argon bucket.
    const family = query.familyKey?.toLowerCase();
    if (scope === 'gemini models' && family && providerScopes.get('antigravity')!.includes(family)) return family !== 'argon';
    if (scope === 'gemini 4 argon' && family) return family === 'argon';
  }
  if (query.familyKey && scope && providerScopes.get(query.providerId)?.includes(scope)) return false;
  if (scope && resolveModel(scope) === scope) return resolveModel(query.modelId) === scope;
  return null;
}

/** Why a measurement is missing for a reason only a newer observation can cure. */
export type Need = { kind: 'stale' } | { kind: 'age' } | { kind: 'reset'; windows: { resetsAt: number; lengthMs: number }[] };
export type Row = { score: number; minRemainingPercent: number; windows: Score['windows'][number][]; observedAt: number; validUntil: number };

export function measure(account: LimitAccount, query: Measured, now: number): Row | { need: Need } | null {
  const observedAt = account.observedAt;
  if (!account.accountId || account.status !== 'ok' || observedAt === null || !Number.isFinite(observedAt) || observedAt > now) return null;
  const accountId = createHash('sha256').update(account.accountId).digest('hex');
  let validUntil = observedAt + MAX_AGE;
  const seen = new Set<string>();
  const windows: { score: number; evidence: Score['windows'][number] }[] = [];
  const over: { resetsAt: number; lengthMs: number }[] = [];
  for (const window of account.windows) {
    const applicable = applies(query, window);
    if (applicable === false) continue;
    const { resetsAt, usedPercent } = window;
    const key = windowKey(window);
    const lengthMs = windowLength(window.kind, window.label);
    // A window the account reported and left out after its reset: no measurement, only a reason to ask for a newer reading.
    if (applicable === true && window.resetsAt === null && window.resetWas !== undefined && lengthMs && !seen.has(key)) {
      seen.add(key);
      over.push({ resetsAt: window.resetWas, lengthMs });
      continue;
    }
    // Left out of the latest report and past its reset since: the same gap, not a silent one.
    if (applicable === true && window.stale && resetsAt !== null && resetsAt <= now && lengthMs && !seen.has(key)) {
      seen.add(key);
      over.push({ resetsAt, lengthMs });
      continue;
    }
    if (applicable === null || window.stale || seen.has(key) || !lengthMs || !Number.isFinite(lengthMs) ||
        resetsAt === null || !Number.isFinite(resetsAt) || resetsAt - lengthMs > observedAt ||
        !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return null;
    seen.add(key);
    // A window that reset after the reading is a freshness gap; every other fault stays unknown.
    if (resetsAt <= now) { over.push({ resetsAt, lengthMs }); continue; }
    validUntil = Math.min(validUntil, resetsAt);
    const remaining = Math.max(resetsAt - now, Math.min(60_000, lengthMs));
    windows.push({ score: (1 - usedPercent / 100) / (remaining / lengthMs),
      evidence: { accountId, key, usedPercent, observedAt, resetsAt, lengthMs } });
  }
  if (!windows.length && !over.length) return null;
  // A reset or an age past the limit is a reason a newer reading can be asked for, whether or not the held one is
  // stale; a stale mark with neither is only a wait for the ordinary collection.
  if (over.length) return { need: { kind: 'reset', windows: over } };
  if (now - observedAt >= MAX_AGE) return { need: { kind: 'age' } };
  if (account.stale) return { need: { kind: 'stale' } };
  const score = Math.min(...windows.map(w => w.score));
  const minRemainingPercent = Math.min(...windows.map(w => 100 - w.evidence.usedPercent));
  return { score, minRemainingPercent, windows: windows.filter(w => w.score === score).map(w => w.evidence), observedAt, validUntil };
}

export function directAccounts(accounts: LimitAccount[], hostId: string) {
  const candidates = accounts.filter(account => account.sourceScopes?.some(source => source.pluginId !== POOL &&
    (source.scope?.kind === 'shared' || source.scope?.kind === 'host' && source.scope.hostId === hostId)));
  // A second direct source with unknown scope may also be the placement's login.
  if (accounts.some(account => account.sourceScopes?.some(source => source.pluginId !== POOL && !source.scope))) return null;
  if (candidates.length !== 1) return null;
  const [candidate] = candidates;
  const exact = candidate.sourceScopes?.filter(source => source.pluginId !== POOL &&
    (source.scope?.kind === 'shared' || source.scope?.kind === 'host' && source.scope.hostId === hostId));
  if (exact?.length !== 1 || candidate.source?.pluginId !== exact[0].pluginId ||
      candidate.source.resourceId !== exact[0].resourceId) return null;
  return candidates;
}

/**
 * Scores for the queries from one snapshot at one `now`, and the accounts whose reading alone left a query unknown:
 * only where a newer observation is the single thing missing (no other fault in the pool or its windows).
 */
export function scoreRoom(pool: Pool, hostId: string, queries: Query[], accounts: LimitAccount[], now: number) {
  const needs: { account: LimitAccount; need: Need }[] = [];
  const scores = queries.map((query): Score => {
    const identity = { hostId, ...query };
    const unknown = (reasonCode: Extract<Score, { state: 'unknown' }>['reasonCode'], coverage: Coverage = unverifiedCoverage): Score => ({
      ...identity, state: 'unknown', score: null, reasonCode, observedAt: null, validUntil: null, coverage, windows: [],
    });
    const providerAccounts = accounts.filter(account => account.providerId === query.providerId);
    let subscriptions: LimitAccount[];
    let paidKeys = 0;
    let usable = 1;
    if (query.route === 'pooled') {
      const provider = poolProvider(query.providerId);
      const routes = provider && routableAccounts(pool, provider, now);
      if (!routes) return unknown('routing_unverified');
      usable = routes.length;
      paidKeys = routes.filter(row => row.kind === 'api-key').length;
      const coverage = { usable, paidKeys, measured: 0 };
      if (!usable) return unknown('no_usable_accounts', coverage);
      if (paidKeys === usable) return unknown('paid_keys_only', coverage);
      const matched = new Map<string, LimitAccount>();
      for (const route of routes) {
        if (route.kind !== 'oauth') continue;
        const matches = providerAccounts.filter(account => account.sources?.some(
          source => source.pluginId === POOL && source.resourceId === route.id));
        if (matches.length !== 1 || !matches[0].accountId) return unknown('account_unverified', coverage);
        matched.set(matches[0].accountId, matches[0]);
      }
      subscriptions = [...matched.values()];
      usable = subscriptions.length + paidKeys;
    } else {
      const direct = directAccounts(providerAccounts, hostId);
      if (!direct) return unknown('account_unverified');
      subscriptions = direct;
    }
    const measured = subscriptions.map(account => measure(account, query, now));
    const valid = measured.filter((row): row is Row => row !== null && !('need' in row));
    const coverage = { usable, paidKeys, measured: valid.length };
    if (valid.length !== measured.length) {
      if (measured.every(row => row !== null)) measured.forEach((row, i) => { if (row && 'need' in row) needs.push({ account: subscriptions[i], need: row.need }); });
      return unknown('incomplete_windows', coverage);
    }
    return {
      ...identity, state: 'known', reasonCode: null, coverage,
      score: valid.reduce((sum, account) => sum + account.score, 0) / valid.length,
      observedAt: Math.min(...valid.map(account => account.observedAt)),
      validUntil: Math.min(...valid.map(account => account.validUntil)),
      windows: valid.flatMap(account => account.windows),
    };
  });
  return { scores, needs };
}
