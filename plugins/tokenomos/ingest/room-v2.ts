import type { JsonValue, PluginBbSdk } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { roomCandidateSchema, roomV2ResultSchema } from '../contract.js';
import { effectiveFamily } from './family.js';
import { directAccounts, measure, poolProvider, POOL, type Need, type PoolProvider, type Row } from './quota-room.js';
import { readingOf, windowKey, type LimitAccount, type Source } from './usage-limits.js';

type Candidate = z.infer<typeof roomCandidateSchema>;
type Result = z.infer<typeof roomV2ResultSchema>;
type Reason = Extract<Result, { state: 'unknown' }>['reasonCode'];
type Route = Result['route'];

const routing = z.object({ claude: z.boolean(), codex: z.boolean() });
// `parent` must be present: null (no parent) or a parent in a stated mode. A missing field is not an isolated pool.
const statusSchema = z.object({
  accepting: z.boolean(), routing,
  parent: z.object({ mode: z.string() }).passthrough().nullable(),
});
const inventorySchema = z.object({ resources: z.array(z.unknown()) });
const inventoryRow = z.object({ id: z.string().min(1), accountKey: z.string().min(1).nullable().optional() });
// Account Pooler's computed `status` is the readiness fact: it already folds in holds, errors, shared windows and the
// exception for a spend-control restriction whose window still has room. Only the fields below are read, and a row of
// the provider that does not parse as a whole leaves the route unverified.
const rowSchema = z.object({
  id: z.string().min(1), provider: z.string(), kind: z.enum(['oauth', 'api-key']), enabled: z.boolean(),
  // The computed statuses Account Pooler reports (`held` while heldUntil is in the future); any other word, or a missing
  // eligibility field, leaves the row unread.
  status: z.enum(['ready', 'disabled', 'held', 'exhausted', 'error']),
  heldUntil: z.number().finite().nullable(),
  usageRestriction: z.object({ reason: z.string(), resetAt: z.number().finite().nullable() }).passthrough().nullable(),
});
type PoolRow = z.infer<typeof rowSchema>;

/** What one read of the local Account Pooler shows; anything not confirmed is `unverified`. */
/** `identities`: each Pooler resource's current account key, as its usage inventory names it now; null when it could not be read. */
export type PoolView = { kind: 'ok'; routing: z.infer<typeof routing>; rows: unknown[]; identities: Map<string, string | null> | null } | { kind: 'unverified' };
const unverified: PoolView = { kind: 'unverified' };

/** The Account Pooler read for this machine, once for the whole call; null when no candidate needs it. */
export async function readPoolView(sdk: PluginBbSdk, hostId: string, selfHost: string | null, candidates: Candidate[], timeoutMs: number): Promise<PoolView | null> {
  if (hostId !== selfHost || !candidates.some(c => poolProvider(c.providerId))) return null;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const [rawStatus, rawRows, rawInventory] = await Promise.all([
      sdk.plugins.callRpc({ pluginId: POOL, method: 'status.get', input: null, outputSchema: z.unknown(), signal }),
      sdk.plugins.callRpc({ pluginId: POOL, method: 'account.list', input: null, outputSchema: z.unknown(), signal }),
      sdk.plugins.callRpc({ pluginId: POOL, method: 'provider-usage.v1.listResources', input: {} as JsonValue, outputSchema: z.unknown(), signal }).catch(() => null),
    ]);
    const status = statusSchema.parse(rawStatus);
    const rows = z.array(z.unknown()).parse(rawRows);
    // The local account list does not describe the upstream router in proxy mode.
    if (!status.accepting || status.parent && status.parent.mode !== 'isolate') return unverified;
    const inventory = inventorySchema.safeParse(rawInventory);
    const identities = inventory.success ? new Map(inventory.data.resources.flatMap(raw => {
      const row = inventoryRow.safeParse(raw);
      return row.success ? [[row.data.id, row.data.accountKey ?? null] as const] : [];
    })) : null;
    return { kind: 'ok', routing: status.routing, rows, identities };
  } catch {
    return unverified;
  }
}

/**
 * The pool's enabled rows for one provider, by what they can do now:
 * `ready` is what Account Pooler calls ready; `limited` an OAuth row it computed as exhausted (part of the proof that
 * nothing is left); `pending` a row that is held or restricted and becomes eligible at `at`. `unknownRecovery` marks a
 * row that is out with no known end; `doubt` a restriction that ended after the row's status was computed.
 */
type Routes = { ready: PoolRow[]; limited: PoolRow[]; pending: { row: PoolRow; at: number; open: boolean }[]; unknownRecovery: boolean; doubt: boolean };
/** No restriction at all is not the same as an active one that has no known end. */
const openEnded = (row: PoolRow) => !!row.usageRestriction && row.usageRestriction.resetAt == null;
/** The pool's rows for one provider, null when the list cannot be trusted. */
function poolRoutes(view: Extract<PoolView, { kind: 'ok' }>, provider: PoolProvider, now: number): Routes | null {
  const routes: Routes = { ready: [], limited: [], pending: [], unknownRecovery: false, doubt: false };
  const ids = new Set<string>();
  for (const raw of view.rows) {
    const identity = z.object({ provider: z.string() }).safeParse(raw);
    if (!identity.success) return null;
    if (identity.data.provider !== provider) continue;
    const parsed = rowSchema.safeParse(raw);
    if (!parsed.success || ids.has(parsed.data.id)) return null;
    const row = parsed.data;
    ids.add(row.id);
    if (!row.enabled) continue;
    // A row Pooler calls held with no hold left to wait for cannot be certified either way: no room from it, and no exhaustion.
    if (row.status === 'held' && !(row.heldUntil != null && row.heldUntil > now)) { routes!.doubt = true; continue; }
    const resetAt = row.usageRestriction?.resetAt ?? null;
    const restricted = resetAt !== null && resetAt > now ? resetAt : 0;
    if (row.heldUntil != null && row.heldUntil > now) { routes.pending.push({ row, at: Math.max(row.heldUntil, restricted), open: openEnded(row) }); continue; }
    if (row.status === 'ready') { routes.ready.push(row); continue; }
    // A restriction that ended after this row's status was computed has not been confirmed gone: not an exhaustion.
    if (row.usageRestriction && resetAt !== null && resetAt <= now) routes!.doubt = true;
    if (row.status === 'exhausted' && row.kind === 'oauth') routes.limited.push(row);
    else if (restricted) routes.pending.push({ row, at: restricted, open: false });
    else routes!.unknownRecovery = true;
  }
  return routes;
}

const ordered = (a: Row, b: Row) => b.score - a.score || b.validUntil - a.validUntil || b.observedAt - a.observedAt;
const NONE = Number.NEGATIVE_INFINITY;

/**
 * A result per candidate from one snapshot at one `now`, and the accounts whose reading alone left a candidate unknown
 * where only a newer observation is missing.
 *
 * Ready: a matched subscription that Account Pooler calls ready has positive room; the score is the best such
 * subscription's (the minimum over its windows), so account order and weaker subscriptions do not matter.
 * Exhausted: every subscription that is ready or computed as exhausted is matched and freshly measured with no room,
 * and no paid key is usable. It holds until the earliest moment a held or restricted account can become eligible, and
 * `retryAt` is the earliest recovery that can be verified, null when one cannot. Everything else is unknown.
 */
export function scoreRoomV2(pool: PoolView | null, onSelfHost: boolean, hostId: string, candidates: Candidate[], accounts: LimitAccount[], now: number, general = false) {
  const needs: { account: LimitAccount; need: Need; source?: Source }[] = [];
  const minRemaining: (number | null)[] = [];
  const results = candidates.map((candidate, index): Result => {
    minRemaining[index] = null;
    const { providerId, modelId, familyKey } = candidate;
    const who = <R extends Route>(route: R) => ({ providerId, modelId, ...(familyKey ? { familyKey } : {}), route });
    const unknown = (route: Route, reasonCode: Reason): Result => ({ ...who(route), state: 'unknown', reasonCode });
    // A model that names its own family is measured by it, whatever the caller added.
    const family = effectiveFamily(providerId, modelId, familyKey);
    if (family.conflict) return unknown('unknown', 'account_unverified');
    const measured = { providerId, modelId, ...(family.family ? { familyKey: family.family } : {}), ...(general ? { general: true as const } : {}) };
    const providerAccounts = accounts.filter(account => account.providerId === providerId);
    const readyResult = (route: 'direct' | 'pooled', rows: Row[]): Result | null => {
      const best = [...rows].sort(ordered)[0];
      return best && best.score > 0 ? { ...who(route), state: 'ready', score: best.score, observedAt: best.observedAt, validUntil: best.validUntil } : null;
    };
    // The evidence for an account at one exact resource is that resource's own report of it: the selected report can be
    // another source's, without this candidate's model or family window. A window the account once had and no source
    // reports now stays as a carried, stale or reset-unknown window.
    const evidence = (account: LimitAccount, source: Source): Row | { need: Need } | null => {
      const own = readingOf(account, source);
      if (!own) return null;
      const keys = new Set(own.windows.map(windowKey));
      const carried = account.windows.filter(w => (w.stale || w.resetsAt === null) && !keys.has(windowKey(w)));
      return measure({ ...account, status: own.status, observedAt: own.observedAt, windows: [...own.windows, ...carried] }, measured, now);
    };
    const provider = poolProvider(providerId);
    // A pooled route is claimed only for a pool confirmed isolated, with every row of the provider readable, even before
    // any usage has been collected.
    const routes = provider && pool?.kind === 'ok' && onSelfHost && pool.routing[provider] ? poolRoutes(pool, provider, now) : null;
    if (provider && !routes) return unknown('unknown', 'route_unverified');
    if (!accounts.length) return unknown(provider ? 'pooled' : 'direct', 'source_unavailable');

    if (!provider) {
      const direct = directAccounts(providerAccounts, hostId);
      if (!direct) return unknown('direct', 'account_unverified');
      // The exact direct resource, with the history it keeps, not the report displayed for the account.
      const account = direct[0]!, source = account.source!;
      const row = evidence(account, source);
      if (row && !('need' in row)) {
        const ready = readyResult('direct', [row]);
        if (ready) {
          minRemaining[index] = row.minRemainingPercent;
          return ready;
        }
        return { ...who('direct'), state: 'exhausted', observedAt: row.observedAt, validUntil: row.validUntil,
          retryAt: Math.max(...row.windows.map(w => w.resetsAt)) };
      }
      if (row) needs.push({ account, need: row.need, source });
      return unknown('direct', 'incomplete_windows');
    }

    const view = pool as Extract<PoolView, { kind: 'ok' }>;
    const readyOauth = routes!.ready.filter(row => row.kind === 'oauth');
    const paidKeys = routes!.ready.length - readyOauth.length;
    if (!readyOauth.length && !routes!.limited.length) {
      if (paidKeys) return unknown('pooled', 'paid_keys_only');
      return unknown('pooled', routes!.doubt ? 'incomplete_windows' : 'no_usable_accounts');
    }
    // The account behind a pool row is the one whose key the pool's inventory names for that resource now. A resource that
    // was signed in again as another account, or whose current identity cannot be read, matches nothing.
    const accountOf = (row: PoolRow) => {
      const key = view.identities?.get(row.id);
      if (!key) return null;
      const matches = providerAccounts.filter(account => account.accountId === `${providerId}\0${key}` && account.sources?.some(source => source.pluginId === POOL && source.resourceId === row.id));
      return matches.length === 1 ? matches[0]! : null;
    };
    const rows = [...readyOauth.map(row => ({ row, isReady: true })), ...routes!.limited.map(row => ({ row, isReady: false }))].map(entry => {
      const account = accountOf(entry.row), source = { pluginId: POOL, resourceId: entry.row.id };
      return { ...entry, account, source, reading: account ? evidence(account, source) : null };
    });
    const unmatched = rows.filter(r => !r.account).length;
    const valid = rows.flatMap(r => r.reading && !('need' in r.reading) ? [{ ...r, row: r.row, ev: r.reading }] : []);
    // Positive room needs a ready row with positive evidence of its own; a computed-exhausted row never gives it,
    // and never takes it away from another resource that reaches the same account.
    const ready = readyResult('pooled', valid.filter(v => v.isReady).map(v => v.ev));
    if (ready) return ready;
    for (const r of rows) if (r.account && r.source && r.reading && 'need' in r.reading) needs.push({ account: r.account, need: r.reading.need, source: r.source });
    const complete = !unmatched && valid.length > 0 && valid.length === rows.length && valid.every(v => v.ev.score === 0);
    if (!complete) return unknown('pooled', unmatched ? 'account_unverified' : 'incomplete_windows');
    if (paidKeys) return unknown('pooled', 'paid_keys_only');
    if (routes!.doubt) return unknown('pooled', 'incomplete_windows');

    // Exhausted. It stands until a held or restricted account can be eligible again, and the earliest recovery is only
    // reported when each of them is known to bring room (or only to be a paid key) when it does and every end is known.
    const ends = valid.map(v => (v.isReady ? NONE : v.row.usageRestriction?.resetAt ?? NONE));
    let validUntil = Math.min(...valid.map(v => v.ev.validUntil), ...ends.map(end => end > now ? end : Infinity));
    let retry = Math.min(...valid.map((v, i) => Math.max(...v.ev.windows.map(w => w.resetsAt), ends[i]!)));
    let verified = !routes!.unknownRecovery && !valid.some(v => !v.isReady && openEnded(v.row));
    for (const { row, at, open } of routes!.pending) {
      validUntil = Math.min(validUntil, at);
      if (open) verified = false;
      if (row.kind === 'api-key') { retry = Math.min(retry, at); continue; }
      const account = accountOf(row);
      const reading = account && evidence(account, { pluginId: POOL, resourceId: row.id });
      if (reading && !('need' in reading)) retry = Math.min(retry, reading.score > 0 ? at : Math.max(at, ...reading.windows.map(w => w.resetsAt)));
      else verified = false;
    }
    return { ...who('pooled'), state: 'exhausted', observedAt: Math.min(...valid.map(v => v.ev.observedAt)), validUntil, retryAt: verified ? retry : null };
  });
  return { results, needs, minRemaining };
}
