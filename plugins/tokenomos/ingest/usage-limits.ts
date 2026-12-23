import { z } from 'zod';
import { windowLength } from '../store/limits.js';

/** One usage-limit window as a provider plugin reports it over the provider-usage.v1 protocol. */
export type LimitWindow = {
  id: string; label: string; kind: string; usedPercent: number; resetsAt: number | null; model: string | null;
  /** The account's latest report left this window out; these are its last numbers, seen at `seenAt`. */
  stale?: boolean; seenAt?: number;
  /** A carried window whose reset has passed with no new report: the boundary it had, to ask for a newer reading by, never a measurement. */
  resetWas?: number;
};
export type LimitAccount = {
  providerId: string; label: string; plan: string | null; status: string; message: string | null; observedAt: number | null; windows: LimitWindow[];
  /** The provider's plan id and, when it reports one, the plan's size relative to its base plan (5 for a 5x plan). */
  planId?: string | null; multiplier?: number | null;
  /** The source failed this time; these are its last good numbers, measured at `observedAt`. */
  stale?: boolean;
  /** The machine a host-scoped source reports this account from; null when several machines (or a shared source) report it. */
  host?: { id: string; name: string } | null;
  /** Stable id: provider id + provider-issued account key (or the source resource without one). */
  accountId?: string;
  /** The report the account's fresh windows come from, and every resource merged into it in that collection. */
  source?: Source | null; sources?: Source[];
  /** Route evidence is private; the public account host remains the merged display scope. */
  sourceScopes?: ScopedSource[];
  /** What each merged source reported on its own, for evidence about one exact resource (the top level is the selected source's). */
  readings?: SourceReading[];
};
export type Source = { pluginId: string; resourceId: string };
/** A point in this collector's own request order: `[epoch, n]`, so readings made before a restart sort first. */
export type Order = [number, number];
const laterThan = (a: Order, b: Order) => a[0] > b[0] || a[0] === b[0] && a[1] > b[1];
/**
 * What one source reported of the account. `requested` and `received` place the read in the collector's own order: a
 * reading proves it postdates another only when it was requested after the other's result came back.
 */
export type SourceReading = { source: Source; status: string; observedAt: number | null; windows: LimitWindow[]; requested?: Order; received?: Order };
export type Reading = Pick<LimitAccount, 'status' | 'message' | 'observedAt' | 'windows'>;
export const sameSource = (a: Source | null | undefined, b: Source | null | undefined) => !!a && !!b && a.pluginId === b.pluginId && a.resourceId === b.resourceId;
/** One resource's own report of the account, when it is held (the selected source's is the top level when no list is held). */
export function readingOf(account: LimitAccount, source: Source): SourceReading | null {
  const held = account.readings?.find(r => sameSource(r.source, source));
  if (held) return held;
  return sameSource(account.source, source) ? { source, status: account.status, observedAt: account.observedAt, windows: account.windows } : null;
}
/** Whether a reading was provably made after the result of another came back. */
export const postdates = (reading: SourceReading, other: SourceReading | null) =>
  !!other && !!reading.requested && !!other.received && laterThan(reading.requested, other.received);
/**
 * Whether a reading may replace the held one of its resource: its request provably came after the held result, or both
 * are good readings and the source itself dates it later. A reading never replaces a held failure unless its request came after.
 */
export const supersedes = (reading: SourceReading, held: SourceReading | null) =>
  !!held && (postdates(reading, held) || reading.status === 'ok' && held.status === 'ok' && reading.observedAt !== null && held.observedAt !== null && reading.observedAt > held.observedAt);
/** The account with one source's own reading replaced or added; the selected reading at the top level stays as it is. */
export const withSourceReading = (account: LimitAccount, reading: SourceReading): LimitAccount => ({
  ...account, readings: [...(account.readings ?? []).filter(r => !sameSource(r.source, reading.source)), reading],
});
/** The account with another reading of it: its route metadata (sources, scopes, host, label) stays, and it is no longer stale. */
export const withReading = (account: LimitAccount, reading: Reading, entry?: SourceReading): LimitAccount => {
  const { stale: _stale, ...base } = account;
  const next = { ...base, status: reading.status, message: reading.message, observedAt: reading.observedAt, windows: reading.windows };
  if (!account.source || !account.readings) return next;
  const own = readingOf(account, account.source);
  return withSourceReading(next, entry ?? { ...own, source: account.source, status: reading.status, observedAt: reading.observedAt, windows: reading.windows });
};
/** The account with a source's reading from an earlier snapshot back, only where it provably postdates the snapshot's own. */
export const withNewerReadings = (account: LimitAccount, other: LimitAccount): LimitAccount => {
  let next = account;
  for (const reading of other.readings ?? []) {
    const own = next.readings?.find(r => sameSource(r.source, reading.source)) ?? null;
    if (reading.status === 'ok' && supersedes(reading, own)) next = withSourceReading(next, reading);
  }
  return next;
};
/**
 * A targeted reading of one source brought into the held copy of the account: the merged account, or `held` itself when
 * nothing changes. The selected source's reading is the account's own and follows its observation time, as for every
 * reader; a source's entry of evidence is replaced only by a reading whose request provably came after the entry's result.
 */
export function reconcileReading(held: LimitAccount, fresh: LimitAccount, source: Source): LimitAccount {
  const entry = readingOf(fresh, source), heldEntry = readingOf(held, source);
  const newer = !!entry && (heldEntry === null || supersedes(entry, heldEntry));
  if (!sameSource(held.source, source)) return newer && entry ? withSourceReading(held, entry) : held;
  // A failed source is cleared only by a reading that supersedes the failure.
  if (!newer && heldEntry && heldEntry.status !== 'ok') return held;
  if (held.observedAt === null || held.observedAt < (fresh.observedAt ?? -Infinity) || held.stale) return withReading(held, fresh, newer && entry ? entry : heldEntry ?? undefined);
  return newer && entry ? withSourceReading(held, entry) : held;
}
/** Both accounts are reported by the same sources, in the same scopes. */
export const sameSources = (a: LimitAccount, b: LimitAccount) => JSON.stringify([a.source, a.sources, a.sourceScopes]) === JSON.stringify([b.source, b.sources, b.sourceScopes]);
type ScopedSource = Source & { scope: { kind: 'shared' } | { kind: 'host'; hostId: string } | null };
export type CallRpc = (pluginId: string, method: string, input: unknown, signal: AbortSignal) => Promise<unknown>;
export type Discover = (method: string) => Promise<{ pluginId: string }[]>;

// Other plugins' output is untrusted: parse it loosely and drop what does not fit.
const scopeSchema = z.object({ kind: z.string(), hostId: z.string().optional(), hostName: z.string().optional() }).nullish().catch(null);
const listSchema = z.object({ resources: z.array(z.object({ id: z.string().min(1), providerId: z.string().min(1), label: z.string(), accountKey: z.string().nullish(), scope: scopeSchema })) });
const windowSchema = z.object({
  id: z.string().optional(), label: z.string(), kind: z.string().optional(), usedPercent: z.number(), resetsAt: z.string().nullish(), model: z.string().nullish(),
});
const resourceSchema = z.object({
  accountKey: z.string().nullish(), observedAt: z.number().nullish(),
  usage: z.object({
    status: z.string(), planLabel: z.string().nullish(), message: z.string().nullish(), windows: z.array(windowSchema).optional(),
    plan: z.object({ id: z.string(), multiplier: z.number().positive().nullish() }).nullish().catch(null),
  }),
});

const LIST = 'provider-usage.v1.listResources', GET = 'provider-usage.v1.getResource';

/**
 * The plan name from an Account Pooler account's raw fields, or null to keep bb's label. bb names every Claude
 * `max_Nx` tier "Ultra" or "Max", a Team seat included, and shows some Codex plan ids raw.
 * shortcut: a copy of bb's plan naming; delete it (and its `account.list` call) once bb names these plans right.
 */
export function poolPlanName(provider: string, subscriptionType: string | null | undefined, rateLimitTier: string | null | undefined): string | null {
  if (provider === 'claude') {
    if (subscriptionType === 'claude_team') return 'Team';
    if (subscriptionType === 'pro') return 'Pro';
    const size = /max_(\d+)x/u.exec(rateLimitTier ?? '')?.[1];
    if (subscriptionType === 'max' && size) return `Max ${size}x`;
  }
  if (provider === 'codex' && subscriptionType === 'self_serve_business_prolite') return 'Business Pro Lite';
  return null;
}
/** A Claude plan's size relative to its base plan: 1 for Pro, else the pool's `max_Nx` tier; null for any other account. */
const poolPlanSize = (provider: string, subscriptionType: string | null | undefined, rateLimitTier: string | null | undefined): number | null => {
  if (provider !== 'claude') return null;
  return subscriptionType === 'pro' ? 1 : Number(/max_(\d+)x/u.exec(rateLimitTier ?? '')?.[1]) || null;
};
const POOL = 'account-pool';
const poolSchema = z.array(z.object({
  id: z.string(), provider: z.string(), subscriptionType: z.string().nullish().catch(null), rateLimitTier: z.string().nullish().catch(null),
})).catch([]);

/**
 * Every account's limit windows from the plugins that publish provider-usage.v1. Provider plugins come before
 * aggregators (account-pool), and an account reported twice is kept once, by its provider-issued accountKey,
 * preferring a successful report over a failed one. Accounts with an unknown key are never merged, as the
 * protocol requires. Each call gets its own timeout, so one slow resource does not fail its siblings.
 */
export async function collectLimits(discover: Discover, callRpc: CallRpc, selfId: string, timeoutMs = 8000, knownKeys = new Map<string, string>(), tick: () => Order = counter(), unlisted = new Set<string>()): Promise<{ id: string; account: LimitAccount }[]> {
  const plugins = [...new Set((await discover(LIST)).map(m => m.pluginId))].filter(p => p !== selfId)
    .sort((a, b) => Number(!a.startsWith('provider-')) - Number(!b.startsWith('provider-')) || a.localeCompare(b));
  // Account Pooler account ids are its provider-usage resource ids.
  const poolAccounts = plugins.includes(POOL)
    ? poolSchema.parse(await callRpc(POOL, 'account.list', null, AbortSignal.timeout(timeoutMs)).catch(() => []))
    : [];
  const poolPlans = new Map(poolAccounts.flatMap(a => { const name = poolPlanName(a.provider, a.subscriptionType, a.rateLimitTier); return name ? [[a.id, name] as const] : []; }));
  const poolSizes = new Map(poolAccounts.flatMap(a => { const size = poolPlanSize(a.provider, a.subscriptionType, a.rateLimitTier); return size ? [[a.id, size] as const] : []; }));
  const plans = new Map<string, string>(), sizes = new Map<string, number>();
  const perPlugin = await Promise.all(plugins.map(async pluginId => {
    try {
      const { resources } = listSchema.parse(await callRpc(pluginId, LIST, {}, AbortSignal.timeout(timeoutMs)));
      return await Promise.all(resources.map(async r => {
        // Resource ids are stable, so a key learned earlier still names the account when the source stops reporting it.
        const source = { pluginId, resourceId: r.id };
        const scope = resourceScope(r.scope);
        const sourceScopes = [{ ...source, scope }];
        const resource = `${pluginId}\0${r.id}`, listed = r.accountKey ?? knownKeys.get(resource);
        if (r.accountKey) knownKeys.set(resource, r.accountKey);
        const fallbackId = `${r.providerId}\0${listed ?? resource}`, plan = pluginId === POOL ? poolPlans.get(r.id) : undefined;
        const size = pluginId === POOL ? poolSizes.get(r.id) : undefined;
        const requested = tick();
        try {
          const raw = await callRpc(pluginId, GET, { resourceId: r.id, refresh: false }, AbortSignal.timeout(timeoutMs));
          const received = tick();
          const got = resourceSchema.parse(raw);
          const key = got.accountKey ?? listed;
          if (key) knownKeys.set(resource, key);
          const id = key ? `${r.providerId}\0${key}` : fallbackId;
          if (plan) plans.set(id, plan);
          if (size) sizes.set(id, size);
          const account = toAccount(r, got);
          return { id, account: { ...account, source, sourceScopes, readings: [{ source, status: account.status, observedAt: account.observedAt, windows: account.windows, requested, received }] } };
        } catch (error) {
          const account = failed(r, error);
          return { id: fallbackId, account: { ...account, source, sourceScopes, readings: [{ source, status: account.status, observedAt: null, windows: [], requested, received: tick() }] } };
        }
      }));
    } catch { unlisted.add(pluginId); return []; }
  }));
  const out = new Map<string, LimitAccount>();
  for (const { id, account } of perPlugin.flat()) {
    const kept = out.get(id);
    if (!kept) { out.set(id, { ...account, accountId: id, sources: [account.source!] }); continue; }
    const sources = [...kept.sources!, account.source!];
    const sourceScopes = [...kept.sourceScopes!, ...account.sourceScopes!];
    const readings = [...(kept.readings ?? []), ...(account.readings ?? [])];
    // An aggregator standing in for a failed provider plugin keeps the provider's own label.
    const next = kept.status !== 'ok' && account.status === 'ok' ? { ...account, accountId: id, label: kept.label, sources, sourceScopes, readings } : { ...kept, sources, sourceScopes, readings };
    // An account several machines (or a shared source) report belongs to none of them.
    out.set(id, kept.host?.id === account.host?.id ? next : { ...next, host: null });
  }
  // Set on the merged account, so it also replaces the label a provider plugin reports for the same account.
  // The pool's tier gives the size only where the source reports none.
  return [...out].map(([id, account]) => ({ id, account: { ...account, ...plans.has(id) && { plan: plans.get(id)! }, ...!account.multiplier && sizes.has(id) && { multiplier: sizes.get(id)! } } }));
}

/** A request order of one process, for a caller that keeps none of its own. */
const counter = (): (() => Order) => { const epoch = Date.now(); let n = 0; return () => [epoch, ++n]; };

/** How long an account's last good report is shown after its source stops answering. */
const KEEP_LAST_GOOD_MS = 24 * 3_600_000;

/**
 * Remembers each account's last successful report and shows it, marked stale, while the source fails or drops
 * out, instead of hiding the numbers behind an error. A window a successful report leaves out (sources do not always
 * report every window) is kept the same way for a day; once it resets it shows as empty with no known reset, since
 * sources leave out a window that has not started again (no use since its reset). A model window is matched by kind and
 * model, since sources name it differently ("Fable", "Weekly · fable"); others by label.
 */
// Custom windows can share a model scope (an aggregate "Gemini Models" in 5h and 7d), so they keep their label.
export const windowKey = (w: LimitWindow) => w.kind !== 'custom' && w.model ? `${w.kind}:${w.model.toLowerCase()}` : w.label;

type Seen = Map<string, { at: number; w: LimitWindow }>;
export type CollectorState = { good?: [string, { at: number; account: LimitAccount }][]; keys?: [string, string][]; seen?: [string, [string, { at: number; w: LimitWindow }][]][] };

/** `seed` is a previous `state()`, so a restart still has the last good reports and account keys to fall back on. */
export function createLimitCollector(discover: Discover, callRpc: CallRpc, selfId: string, timeoutMs = 8000, seed: CollectorState = {}) {
  const lastGood = new Map(seed.good ?? []);
  const lastWindows = new Map<string, Map<string, { at: number; w: LimitWindow }>>();
  const knownKeys = new Map(seed.keys ?? []);
  const tick = counter();
  // The plugins whose resource list failed in the last finished collection; all of them when discovery failed.
  let unlisted: ReadonlySet<string> | 'all' = new Set<string>();
  // What each exact resource has reported, window by window, whichever source wins the account's display: a window it
  // reported once and leaves out now is not room, until the resource reports an actual window again.
  const seenBy = new Map<string, Seen>((seed.seen ?? []).map(([key, windows]) => [key, new Map(windows)]));
  // Keyed by the resource and the subscription it reports: a resource that is signed in again as another account starts clean.
  const carry = (source: Source, accountId: string | undefined, windows: LimitWindow[], now: number): LimitWindow[] => {
    const key = `${source.pluginId}\0${source.resourceId}\0${accountId ?? ''}`, seen = seenBy.get(key) ?? new Map();
    seenBy.set(key, seen);
    for (const w of windows) seen.set(windowKey(w), { at: now, w });
    const kept: LimitWindow[] = [];
    for (const [k, s] of seen) {
      if (s.at === now) continue;
      // Kept for a day, and until a window's own length after its reset, whichever is later.
      const until = Math.max(s.at + KEEP_LAST_GOOD_MS, s.w.resetsAt === null ? 0 : s.w.resetsAt + (windowLength(s.w.kind, s.w.label) ?? 0));
      if (now > until) seen.delete(k);
      else if (s.w.resetsAt !== null && s.w.resetsAt <= now) kept.push({ ...s.w, usedPercent: 0, resetsAt: null, resetWas: s.w.resetsAt });
      else kept.push({ ...s.w, stale: true, seenAt: s.at });
    }
    return kept.length ? [...windows, ...kept] : windows;
  };
  const withHistory = (account: LimitAccount, now: number): LimitAccount => account.readings
    ? { ...account, readings: account.readings.map(r => r.status === 'ok' ? { ...r, windows: carry(r.source, account.accountId, r.windows, now) } : r) } : account;
  const withMissing = (id: string, account: LimitAccount, now: number): LimitAccount => {
    const seen = lastWindows.get(id) ?? new Map<string, { at: number; w: LimitWindow }>();
    lastWindows.set(id, seen);
    for (const w of account.windows) seen.set(windowKey(w), { at: now, w });
    const kept: LimitWindow[] = [];
    for (const [key, s] of seen) {
      if (s.at === now) continue;
      if (now - s.at > KEEP_LAST_GOOD_MS) seen.delete(key);
      else if (s.w.resetsAt !== null && s.w.resetsAt <= now) kept.push({ ...s.w, usedPercent: 0, resetsAt: null, resetWas: s.w.resetsAt });
      else kept.push({ ...s.w, stale: true, seenAt: s.at });
    }
    return kept.length ? { ...account, windows: [...account.windows, ...kept] } : account;
  };
  const collect = async (now = Date.now()): Promise<LimitAccount[]> => {
    const lost = new Set<string>();
    const found = await collectLimits(discover, callRpc, selfId, timeoutMs, knownKeys, tick, lost).catch(error => { unlisted = 'all'; throw error; });
    const fresh = found.map(f => ({ ...f, account: withHistory(f.account, now) }));
    unlisted = lost;
    const out: LimitAccount[] = [];
    for (const [id, last] of lastGood) if (now - last.at > KEEP_LAST_GOOD_MS) lastGood.delete(id);
    for (const { id, account } of fresh) {
      const last = lastGood.get(id);
      // Kept with the windows this report left out, so a later fallback still has them.
      if (account.status === 'ok') { const full = withMissing(id, account, now); lastGood.set(id, { at: now, account: full }); out.push(full); }
      // The failures go with the last good numbers, so only a reading made after them can replace one.
      else if (last) out.push({ ...(account.readings ?? []).reduce(withSourceReading, last.account), stale: true, message: account.message ?? account.status });
      else out.push(account);
    }
    const ids = new Set(fresh.map(f => f.id));
    for (const [id, last] of lastGood) {
      if (!ids.has(id)) out.push({ ...last.account, stale: true, message: 'not reported' });
    }
    return out;
  };
  /**
   * One source's reading of an account, asked afresh (`refresh: true`): the selected source by default, or another of the
   * account's merged sources, whose reading then replaces only its own entry. Returns the account with that reading only
   * when it is a newer successful one than the one held; anything else (failure, unchanged reading) is null and changes nothing.
   */
  const refresh = async (account: LimitAccount, signal: AbortSignal, from?: Source, now = Date.now()): Promise<LimitAccount | null> => {
    const { accountId } = account;
    const source = from ?? account.source;
    if (!source || !accountId) return null;
    const selected = sameSource(source, account.source);
    // The source must be one the account is reported by, in this collection.
    if (!selected && !account.sources?.some(known => sameSource(known, source))) return null;
    const requested = tick();
    const raw = await callRpc(source.pluginId, GET, { resourceId: source.resourceId, refresh: true }, signal);
    const received = tick();
    // No reading of a failed plugin is taken, not even into the history a later fallback is built from.
    if (unlisted === 'all' || unlisted.has(source.pluginId)) return null;
    const got = resourceSchema.parse(raw);
    // The account is the one the source reports now, by the rules a collection uses (reported key, else the key known
    // for the resource, else the resource itself). A resource reassigned or reauthenticated in flight is not this account.
    const resource = `${source.pluginId}\0${source.resourceId}`;
    if (`${account.providerId}\0${got.accountKey ?? knownKeys.get(resource) ?? resource}` !== accountId) return null;
    const last = lastGood.get(accountId)?.account;
    if (last && !sameSources(last, account)) return null;
    const held = selected ? Math.max(account.observedAt ?? -Infinity, last?.observedAt ?? -Infinity) : readingOf(account, source)?.observedAt ?? -Infinity;
    if (got.usage.status !== 'ok' || typeof got.observedAt !== 'number' || !Number.isFinite(got.observedAt) || got.observedAt <= held) return null;
    const windows = windowsOf(got.usage);
    const entry: SourceReading = { source, status: 'ok', observedAt: got.observedAt, windows: carry(source, accountId, windows, now), requested, received };
    if (!selected) {
      if (last) lastGood.set(accountId, { at: lastGood.get(accountId)!.at, account: withSourceReading(last, entry) });
      return withSourceReading(account, entry);
    }
    const plan = source.pluginId !== POOL && got.usage.planLabel ? got.usage.planLabel : account.plan;
    const full = withMissing(accountId, { ...withReading(account, { status: 'ok', message: got.usage.message ?? null, observedAt: got.observedAt, windows }, entry),
      plan, planId: got.usage.plan?.id ?? account.planId, multiplier: got.usage.plan?.multiplier ?? account.multiplier }, now);
    lastGood.set(accountId, { at: now, account: full });
    return full;
  };
  return Object.assign(collect, { unlisted: () => unlisted, state: (): CollectorState => ({ good: [...lastGood], keys: [...knownKeys], seen: [...seenBy].map(([key, seen]) => [key, [...seen]] as [string, [string, { at: number; w: LimitWindow }][]]) }), refresh });
}

function windowsOf(u: z.infer<typeof resourceSchema>['usage']): LimitWindow[] {
  return (u.windows ?? []).map((w, i) => {
    const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
    // Sources lowercase a model family after the separator ("Weekly · fable"); names are capitalized as bb writes them.
    const label = w.label.replace(/(^|· )(\p{Ll})/gu, (_, sep: string, c: string) => sep + c.toUpperCase());
    return { id: w.id ?? `${i}:${label}`, label, kind: w.kind ?? 'custom', usedPercent: w.usedPercent, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, model: w.model ?? null };
  });
}

function toAccount(r: z.infer<typeof listSchema>['resources'][number], got: z.infer<typeof resourceSchema>): LimitAccount {
  const u = got.usage;
  return {
    providerId: r.providerId, label: r.label, host: hostOf(r), plan: u.planLabel ?? null, planId: u.plan?.id ?? null, multiplier: u.plan?.multiplier ?? null, status: u.status, message: u.message ?? null, observedAt: got.observedAt ?? null,
    windows: windowsOf(u),
  };
}

const resourceScope = (scope: z.infer<typeof scopeSchema>): ScopedSource['scope'] => {
  if (scope?.kind === 'shared') return { kind: 'shared' };
  return scope?.kind === 'host' && scope.hostId ? { kind: 'host', hostId: scope.hostId } : null;
};

const hostOf = ({ scope: s }: z.infer<typeof listSchema>['resources'][number]) =>
  s?.kind === 'host' && s.hostId ? { id: s.hostId, name: s.hostName || s.hostId } : null;

const failed = (r: z.infer<typeof listSchema>['resources'][number], error: unknown): LimitAccount => ({
  providerId: r.providerId, label: r.label, host: hostOf(r), plan: null, status: 'error', message: error instanceof Error ? error.message : String(error), observedAt: null, windows: [],
});
