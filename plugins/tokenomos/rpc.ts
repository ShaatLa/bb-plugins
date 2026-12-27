import { experimental_PluginRpcRefusal, type BbPluginApi, type JsonValue, type PluginBbSdk, type PluginRpcHandlers } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { Database } from 'better-sqlite3';
import { rpcContract, type limitsGetInput, type roomV2Input } from './contract.js';
import { parseOverrides, type Overrides } from './pricing/price.js';
import * as read from './store/read.js';
import { watchlist, wakeCost } from './store/context';
import { prune } from './store/prune.js';
import { REFERENCE_MODELS, SETTINGS, type SettingKey } from './settings.js';
import { resolveModel } from './pricing/price.js';
import { blendedPace, DEFAULT_HEAVY_MODELS, exactSpend, limitReads, parseHeavy, previousPace, RECENT, recentRate, track, windowLength, windowPace, windowUsage, type LimitReads, type Tracked } from './store/limits.js';
import { createLimitCollector, readingOf, sameSource, reconcileReading, sameSources, supersedes, windowKey, withNewerReadings, withReading, type CollectorState, type LimitAccount, type LimitWindow, type Source } from './ingest/usage-limits.js';
import { MAX_AGE, readPool, scoreRoom, type Need } from './ingest/quota-room.js';
import { readPoolView, scoreRoomV2 } from './ingest/room-v2.js';
import { createForcedReads } from './ingest/room-refresh.js';
import { rankProviders, wholeProviders } from './ingest/preferred.js';
import { accountRef, forecastNeeds, isWeeklyGeneral, projectShares, weeklyForecast } from './store/forecast.js';
import { accept, isUnset, sizeOf, update, type PriceState, type Sample } from './store/plan-alert.js';
import { parseSizes } from './components/pool.js';
import { economics, exportDelivery, trend } from './delivery.js';
import { projectsSchema } from './delivery-contract.js';

export type Settings = { rawRetentionDays: number; referenceModel: string; includeOutsideBb: boolean; priceOverrides: string; contextWatchTokens?:number; heavyModels?: string; heavyTargetPercent?: number; language?: string; planMultipliers?: string };
export type SettingsHandle = { get(): Promise<Settings>; experimental_set(values: Partial<Settings>): Promise<unknown> };
export function registerRpc(bb: BbPluginApi, db: Database, settings: SettingsHandle, sdk: PluginBbSdk = bb.sdk, loop?: () => { p99Ms: number; maxMs: number }, watchlistState?: (active:boolean)=>void) {
  const options = async () => {
    const s = await settings.get();
    let overrides: Overrides = {}, priceOverridesError: string | null = null;
    try { overrides = parseOverrides(s.priceOverrides); }
    catch (error) { priceOverridesError = `Invalid priceOverrides: ${error instanceof Error ? error.message : String(error)}`; }
    return { ...s, overrides, priceOverridesError, now: Date.now() };
  };
  let projectCache: { at: number; names: Map<string,string> } | undefined;
  let projectPending: Promise<void> | undefined;
  const projectNames = async () => {
    if (!projectCache || Date.now()-projectCache.at>=300_000) {
      projectPending ??= sdk.projects.list({ includePersonal: true }).then(items => {
        projectCache = { at: Date.now(), names: new Map(items.map(p => [p.id,p.name])) };
        projectCache.names.set('~outside','Outside bb'); projectCache.names.set('~local-calls','Local calls');
      }).finally(() => { projectPending = undefined; });
      await projectPending;
    }
    return projectCache!.names;
  };
  // Provider limits come from other plugins: at most one collection a minute, and only while someone reads them.
  // Readers get the last known accounts at once (kept in the db across restarts) while a stale copy refreshes in
  // the background; a finished refresh invalidates `usage`, so open views pick it up. Only the very first read waits.
  const LAST_LIMITS = 'limits-last';
  const persisted = (): { at: number; accounts: LimitAccount[] } & CollectorState | undefined => {
    try { return JSON.parse((db.prepare('SELECT value FROM cursor WHERE name=?').get(LAST_LIMITS) as { value: string } | undefined)?.value ?? 'null') ?? undefined; }
    catch { return undefined; }
  };
  // Numbers from before a restart are last known, not live: marked stale until the first refresh replaces them.
  const restored = persisted();
  let limitCache: { at: number; accounts: LimitAccount[] } | undefined = restored && { at: restored.at, accounts: restored.accounts.map(a => ({ ...a, stale: true })) };
  let limitPending: Promise<void> | undefined;
  // What the cached snapshot lost to the last finished collection: plugins that did not list, or everything when
  // discovery failed. The collector takes no targeted reading of them until a later collection succeeds.
  let failed: ReadonlySet<string> | 'all' = new Set();
  const lost = (source: Source | null | undefined) => failed === 'all' || !!source && failed.has(source.pluginId);
  const collectLimitsNow = createLimitCollector(
    async method => sdk.plugins.experimental_discoverRpc({ method }),
    (pluginId, method, input, signal) => sdk.plugins.callRpc({ pluginId, method, input: input as JsonValue, signal, outputSchema: z.unknown() }),
    bb.pluginId,
    undefined,
    restored,
  );
  // This machine: limits show only its accounts and shared ones, not other connected machines' logins.
  let selfHost: string | null = null;
  const refreshMachines = async () => {
    try { selfHost = (await sdk.system.config()).primaryHostId; } catch { /* unknown: no account is dropped */ }
  };
  // Each window's last fresh reading, and the last one of the window before: the account's own previous-window pace.
  const TRACKED = 'limits-windows';
  const tracked = (): Tracked => {
    try { return JSON.parse((db.prepare('SELECT value FROM cursor WHERE name=?').get(TRACKED) as { value: string } | undefined)?.value ?? 'null') ?? {}; }
    catch { return {}; }
  };
  const save = (name: string, value: unknown) => db.prepare('INSERT INTO cursor(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value));
  const trackReadings = (accounts: LimitAccount[], at: number) => {
    const t = tracked();
    for (const a of accounts) if (a.status === 'ok' && !a.stale && a.accountId) for (const w of a.windows) {
      const length = windowLength(w.kind, w.label);
      if (w.stale || w.resetsAt === null || length === null) continue;
      track(t, `${a.accountId}\0${windowKey(w)}`, { startsAt: w.resetsAt - length, resetsAt: w.resetsAt, observedAt: Math.min(a.observedAt ?? at, at), usedPercent: w.usedPercent }, length, at);
    }
    save(TRACKED, t);
  };
  const refreshLimits = () => limitPending ??= Promise.all([collectLimitsNow(), refreshMachines()]).then(([accounts]) => {
    if (!db.open) return; // A background refresh can finish after the plugin database closes.
    const had = limitCache !== undefined;
    failed = collectLimitsNow.unlisted();
    // A collection that started before a targeted read can finish after it: the newer reading stays, on the collection's
    // own route data. Over a source that failed in the collection, only a reading that supersedes the failure stays.
    const held = new Map((limitCache?.accounts ?? []).map(a => [a.accountId, a]));
    limitCache = { at: Date.now(), accounts: accounts.map(a => {
      const h = held.get(a.accountId);
      if (!h) return a;
      const own = a.source ? readingOf(a, a.source) : null, theirs = h.source ? readingOf(h, h.source) : null;
      const over = !!own && own.status !== 'ok';
      const keeps = !lost(h.source) && !h.stale && h.observedAt !== null && sameSource(h.source, a.source)
        && (over ? !!theirs && supersedes(theirs, own) : h.observedAt > (a.observedAt ?? -Infinity));
      const base = keeps ? withReading(a, h, (over ? theirs : own) ?? undefined) : a;
      return sameSources(h, a) ? withNewerReadings(base, { ...h, readings: h.readings?.filter(r => !lost(r.source)) }) : base;
    }) };
    trackReadings(limitCache.accounts, limitCache.at);
    if (accounts.length) save(LAST_LIMITS, { ...limitCache, ...collectLimitsNow.state() });
    if (had) bb.rpc.experimental_invalidate(['usage']);
  }, () => {
    // Discovery failed: every number held is now a last known one.
    failed = 'all';
    const had = limitCache;
    limitCache = had ? { at: had.at, accounts: had.accounts.map(a => ({ ...a, stale: true })) } : { at: Date.now(), accounts: [] };
    if (db.open && had?.accounts.some(a => !a.stale)) bb.rpc.experimental_invalidate(['usage']);
  }).finally(() => { limitPending = undefined; });
  let machinesKnown: Promise<void> | undefined;
  const limitAccounts = async () => {
    // A restart restores the accounts but not this machine's id; the first read learns it.
    await (machinesKnown ??= refreshMachines());
    if (!limitCache) await refreshLimits();
    else if (Date.now()-limitCache.at>=60_000) void refreshLimits();
    return limitCache!.accounts;
  };
  // Reference-model choices: the priced models bb's providers offer. Each successful answer is kept as the
  // fallback for the next time they cannot be reached; the built-in list is the last resort.
  const SAVED_MODELS = 'reference-models';
  const savedModels = () => {
    try { return JSON.parse((db.prepare('SELECT value FROM cursor WHERE name=?').get(SAVED_MODELS) as { value: string } | undefined)?.value ?? 'null') as { model: string; label: string; provider: string | null }[] | null; }
    catch { return null; }
  };
  const referenceModels = async () => {
    const items: { model: string; label: string; provider: string | null }[] = [], seen = new Set<string>();
    try {
      const providers = (await sdk.providers.list()).filter(p => p.id !== 'local-models');
      const lists = await Promise.all(providers.map(p => sdk.providers.models({ providerId: p.id, preferCached: true, signal: AbortSignal.timeout(5000) })
        .then(r => r.models.map(m => ({ model: m.model, label: m.displayName || m.model, provider: p.id })), () => [])));
      for (const m of lists.flat()) if (resolveModel(m.model) && !seen.has(m.model)) { seen.add(m.model); items.push(m); }
    } catch { /* providers unavailable: the fallback below */ }
    if (items.length) {
      db.prepare('INSERT INTO cursor(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(SAVED_MODELS, JSON.stringify(items));
      return items;
    }
    const saved = savedModels()?.filter(m => resolveModel(m.model));
    return saved?.length ? saved : REFERENCE_MODELS.map(model => ({ model, label: model, provider: null }));
  };
  // A room query asks for a score now: stale or just-reset numbers get one bounded chance to be replaced before it
  // is answered. The whole path, route read included, has this long; what is still unproven is unknown. The forecast
  // blocks no start, so it waits longer, long enough for a collection that takes 5-8 s; the rest of its 9 s answers.
  const ROOM_BUDGET_MS = 2_000, FORECAST_BUDGET_MS = 8_500, READ_TIMEOUT_MS = 8_000;
  const until = async <T>(p: Promise<T>, ms: number) => {
    let timer: unknown;
    try { return await Promise.race([p, new Promise<undefined>(resolve => { timer = setTimeout(resolve, Math.max(0, ms)); })]); } finally { clearTimeout(timer as number); }
  };
  // A newer reading of one account enters the cache as a new snapshot, onto the account as the cache holds it now:
  // an older or equal reading never replaces it, and neither does one read from sources the account no longer has.
  const applyReading = (asked: LimitAccount, fresh: LimitAccount, source: Source) => {
    if (!db.open || !limitCache) return;
    const held = limitCache.accounts.find(a => a.accountId === fresh.accountId);
    if (!held || !sameSources(held, asked)) return;
    const merged = reconcileReading(held, fresh, source);
    if (merged === held) return;
    limitCache = { at: limitCache.at, accounts: limitCache.accounts.map(a => a === held ? merged : a) };
    trackReadings([merged], Date.now());
    save(LAST_LIMITS, { ...limitCache, ...collectLimitsNow.state() });
    bb.rpc.experimental_invalidate(['usage']);
  };
  const forcedRead = createForcedReads(async (account, source) => {
    const fresh = await collectLimitsNow.refresh(account, AbortSignal.timeout(READ_TIMEOUT_MS), source);
    if (fresh) applyReading(account, fresh, source);
  });
  /**
   * The cache for a room question, after one bounded chance to replace readings that are only stale or just reset.
   * `read` fetches the route evidence once; `needsOf` says what a newer observation would settle, at a given moment.
   */
  const roomSnapshot = async <P>(start: number, read: (timeoutMs: number) => Promise<P>, needsOf: (pool: P, now: number, accounts: LimitAccount[]) => { account: LimitAccount; need: Need; source?: Source }[], budget = ROOM_BUDGET_MS) => {
    const deadline = start + budget;
    await until(machinesKnown ??= refreshMachines(), deadline - Date.now());
    // As for any reader, a snapshot a minute old starts the ordinary collection; it is not started more often.
    // With no snapshot at all there is nothing to judge, so the first collection is awaited, within the budget.
    if (!limitCache) await until(refreshLimits(), deadline - Date.now());
    else if (Date.now()-limitCache.at>=60_000) void refreshLimits();
    // Out of budget already: pooled routes stay unverified rather than read the pool with no time to do it.
    const left = deadline - Date.now();
    const pool = await read(Math.max(0, Math.min(5_000, left)));
    for (;;) {
      const now = Date.now(), needs = needsOf(pool, now, limitCache?.accounts ?? []);
      if (!needs.length || now >= deadline) break;
      // A collection already running may bring the reading; a stale mark alone is no reason to force one.
      const waits = needs.flatMap(({ account, need, source }) => forcedRead(account, need, now, source) ?? []);
      if (limitPending) waits.push(limitPending);
      if (!waits.length) break;
      await until(Promise.race(waits), deadline - now);
    }
    // The last whole snapshot, judged once more at the moment of answering. With no collection finished within the
    // budget (a cold start) that is an empty snapshot: no accounts, and every score unknown.
    return { pool, all: limitCache?.accounts ?? [], now: Date.now() };
  };
  const roomSnapshotV1 = (hostId: string, queries: NonNullable<z.infer<typeof limitsGetInput>['roomFor']>, start: number) =>
    roomSnapshot(start, ms => ms > 0 ? readPool(sdk, hostId, selfHost, queries, ms) : Promise.resolve(null),
      (pool, now, accounts) => scoreRoom(pool, hostId, queries, accounts, now).needs);
  const roomSnapshotV2 = (hostId: string, candidates: z.infer<typeof roomV2Input>['candidates'], start: number) =>
    roomSnapshot(start, ms => ms > 0 ? readPoolView(sdk, hostId, selfHost, candidates, ms) : Promise.resolve(null),
      (pool, now, accounts) => scoreRoomV2(pool, hostId === selfHost, hostId, candidates, accounts, now).needs);
  // The candidates are every provider the host sees, taken from the cache as it stands when the route is read.
  const roomSnapshotPreferred = (hostId: string, start: number) =>
    roomSnapshot(start, ms => ms > 0 ? readPoolView(sdk, hostId, selfHost, wholeProviders(limitCache?.accounts ?? [], hostId), ms) : Promise.resolve(null),
      (pool, now, accounts) => rankProviders(pool, hostId === selfHost, hostId, accounts, now).needs);
  // Each provider's price of 1% of its weekly limit, week by week: what a changed plan shows up in.
  const PLAN_PRICE = 'plan-price';
  const stored = <T>(name: string): Record<string, T> => {
    try { return JSON.parse((db.prepare('SELECT value FROM cursor WHERE name=?').get(name) as { value: string } | undefined)?.value ?? 'null') ?? {}; }
    catch { return {}; }
  };
  // Each provider's subscriptions that have had a weekly window, with its latest reset. Kept apart from the accounts:
  // their spend stays in the provider's sum after the window, the reading or the account itself is gone.
  const PLAN_ACCOUNTS = 'plan-accounts';
  const accountKey = (a: LimitAccount) => a.accountId ?? `${a.providerId}\0${a.label}`;
  const weeklyResets = (all: LimitAccount[]) => {
    const held = stored<Record<string, number>>(PLAN_ACCOUNTS), before = JSON.stringify(held);
    for (const a of all) for (const w of [...a.windows, ...(a.readings ?? []).flatMap(r => r.windows)]) {
      if (!isWeeklyGeneral(a.providerId, w)) continue;
      const accounts = held[a.providerId] ??= {}, id = accountKey(a);
      accounts[id] = Math.max(accounts[id] ?? 0, w.resetsAt ?? w.resetWas ?? 0);
    }
    if (JSON.stringify(held) !== before) save(PLAN_ACCOUNTS, held);
    return held;
  };
  type Options = Awaited<ReturnType<typeof options>>;
  type Held = { a: LimitAccount; w: LimitWindow | undefined };
  const readNow = ({ a, w }: Held, now: number) => a.status === 'ok' && !a.stale && !!w && !w.stale && a.observedAt !== null && now - a.observedAt < MAX_AGE
    && w.resetsAt !== null && w.resetsAt > now;
  /**
   * The accounts that are a provider's one subscription, none when there may be more: spend is not split by
   * subscription, so this decides both sampling and showing a changed price. Several accounts are one only while every
   * one shows the same fresh reading, as one login on two machines does.
   */
  const oneSubscription = (all: LimitAccount[], providerId: string, resets: Record<string, number>, now: number): Held[] => {
    const held = all.filter(a => a.providerId === providerId && accountKey(a) in resets)
      .map(a => ({ a, w: a.windows.find(w => isWeeklyGeneral(providerId, w)) }));
    const first = held[0];
    if (!first || held.length > 1 && !held.every(h => readNow(h, now) && Math.abs(h.w!.resetsAt! - first.w!.resetsAt!) <= 5 * 60_000
      && Math.abs(h.w!.usedPercent - first.w!.usedPercent) <= 1)) return [];
    // One that is no longer listed still counts while its week reaches into the current one.
    const listed = new Set(held.map(h => accountKey(h.a))), resetsAt = first.w?.resetsAt ?? resets[accountKey(first.a)]!;
    return Object.entries(resets).some(([id, reset]) => !listed.has(id) && reset > resetsAt - RECENT + 5 * 60_000) ? [] : held;
  };
  /** The price now of a provider's one subscription; null when it is not proven. */
  const priceSample = (held: Held[], providerId: string, o: Options, heavy: string[], rawFloor: number, reads: LimitReads): Sample | null => {
    const first = held[0];
    if (!first || !readNow(first, o.now)) return null;
    const a = first.a, w = first.w!, resetsAt = w.resetsAt!, asOf = Math.min(o.now, a.observedAt!);
    if (w.usedPercent < 3 || !reads.historyComplete(providerId, asOf)) return null;
    const s = exactSpend(db, providerId, resetsAt - RECENT, asOf, w.model, heavy, o.overrides, rawFloor, reads);
    // Under $10 is too little of a week to price.
    return s && !s.partial && s.usd >= 10 ? { resetsAt, price: s.usd / w.usedPercent } : null;
  };
  /** Records the price of each shown provider and returns how to tell an account's plan-size alert. */
  const watchPlans = (all: LimitAccount[], shown: LimitAccount[], o: Options, heavy: string[], rawFloor: number, reads: LimitReads) => {
    const sizes = parseSizes(o.planMultipliers ?? ''), states = stored<PriceState>(PLAN_PRICE), before = JSON.stringify(states);
    const resets = weeklyResets(all), sole = new Set<string>();
    for (const providerId of new Set(shown.map(a => a.providerId))) {
      const held = oneSubscription(all, providerId, resets[providerId] ?? {}, o.now);
      for (const h of held) sole.add(accountKey(h.a));
      // A failed account may have lost its plan, which would look like a new size and drop the history. A stored warning
      // is the one subscription's: while there may be more, another's plan must not clear it.
      const sized = shown.find(a => a.providerId === providerId && a.status === 'ok');
      if (sized && (held.length || !states[providerId]?.flagged)) states[providerId] = update(states[providerId], sizeOf(sized, sizes), o.priceOverrides, priceSample(held, providerId, o, heavy, rawFloor, reads));
    }
    if (JSON.stringify(states) !== before) save(PLAN_PRICE, states);
    return (a: LimitAccount) => {
      if (a.status === 'ok' && a.windows.some(w => isWeeklyGeneral(a.providerId, w)) && isUnset(a, sizes)) return { kind: 'unset' as const, fallback: sizeOf(a, sizes) !== null };
      const state = states[a.providerId];
      return state?.flagged && state.size !== null && sole.has(accountKey(a)) ? { kind: 'changed' as const, ...state.flagged, size: state.size } : null;
    };
  };
  /**
   * Limit windows with pace and forecast, everything derived as of `asOf`, when the percent was measured. A long window
   * with its previous window's reading projects that pace blended with the burn since the reset. Without one, the last
   * week's spend converts to percent only when it is the account's alone and complete: the provider's only account, usage outside bb counted, healthy and
   * complete history, all priced, at least 3% used. Otherwise a steady window projects its own average.
   */
  const computeLimits = async (hostId?: string, fixed?: { all: LimitAccount[]; now: number }, member?: (a: LimitAccount) => boolean) => {
    const o = { ...await options(), ...fixed && { now: fixed.now } }, heavy = parseHeavy(o.heavyModels ?? DEFAULT_HEAVY_MODELS), all = fixed?.all ?? await limitAccounts(), t = tracked();
    const rawFloor = Math.ceil((o.now - o.rawRetentionDays * 86_400_000) / 3_600_000) * 3_600_000;
    const perProvider = new Map<string, number>();
    for (const a of all) perProvider.set(a.providerId, (perProvider.get(a.providerId) ?? 0) + 1);
    const host = hostId ?? selfHost;
    const reads = limitReads(db);
    const shown = all.filter(member ?? (a => !a.host || !host || a.host.id === host));
    // The spend counted here is this machine's, so nothing is said about another one's plans.
    const sizeAlert = hostId && hostId !== selfHost ? () => null : watchPlans(all, shown, o, heavy, rawFloor, reads);
    // A window past its reset comes from a last known report; its numbers belong to a period that is over.
    const accounts = shown.map(a => {
      const live = a.windows.filter(w => w.resetsAt === null || w.resetsAt > o.now);
      // All windows over and no fresh report yet: say so, instead of "no data: ok".
      return { ...a, sizeAlert: sizeAlert(a), message: live.length || !a.windows.length ? a.message : a.message ?? 'reset, no fresh report yet', windows: live.map(w => {
        const length = windowLength(w.kind, w.label), startsAt = w.resetsAt === null || length === null ? null : w.resetsAt - length;
        const asOf = Math.min(o.now, (w.stale ? w.seenAt : a.observedAt) ?? o.now);
        const usage = startsAt === null ? null : windowUsage(db, a.providerId, startsAt, w.usedPercent, w.model, heavy, o.overrides, reads);
        let rate: number | null = null, method: 'previous-window' | 'recent-spend' = 'recent-spend', spend: { usdPerHour: number; usdPerPercent: number } | null = null;
        if (usage && startsAt !== null && length !== null && length >= RECENT) {
          const recent = recentRate(db, a.providerId, asOf, w.model, heavy, o.overrides, reads);
          usage.recentUsdPerHour = recent.usdPerHour;
          // With the previous window's pace known it is the only method all through the window: no switch, no jump.
          const prev = previousPace(t[`${a.accountId}\0${windowKey(w)}`], startsAt, length);
          if (prev !== null) { rate = blendedPace(prev, w.usedPercent, asOf - startsAt); method = 'previous-window'; }
          else if (w.usedPercent >= 3 && perProvider.get(a.providerId) === 1 && o.includeOutsideBb && !recent.partial && reads.historyComplete(a.providerId, asOf)) {
            const s = exactSpend(db, a.providerId, startsAt, asOf, w.model, heavy, o.overrides, rawFloor, reads);
            if (s && !s.partial && s.usd > 0) {
              spend = { usdPerHour: recent.usdPerHour, usdPerPercent: s.usd / w.usedPercent };
              rate = recent.usdPerHour / 3_600_000 / spend.usdPerPercent;
            }
          }
        }
        return { ...w, asOf, lengthMs: length, rate, ...windowPace(w.usedPercent, w.resetsAt, length, asOf, rate, method), spend, usage };
      }) };
    });
    return { o, heavy, accounts, all };
  };
  let watched: {at:number;key:string;value:ReturnType<typeof watchlist>}|undefined;
  const handlers: PluginRpcHandlers<typeof rpcContract> = {
    "delivery.economics.v1": async i => economics(db, sdk, i, await options()),
    "delivery.projects": async () => {
      const result = projectsSchema.parse(await sdk.plugins.callRpc({pluginId:'work-board',method:'listProjects',input:{},outputSchema:projectsSchema}));
      return {projects:result.projects.map(p=>({id:p.id,name:p.name??p.prefix??p.id}))};
    },
    "delivery.page": async i => {
      const o=await options(), current=read.rangeBounds(i.range,o.now);
      const report=await economics(db,sdk,{projectId:i.projectId,from:new Date(current.from).toISOString(),to:new Date(current.to).toISOString()},{...o,recordedFrom:read.recordedFrom(db,o.now)},read.shiftWindow(current,i.range,1));
      // The page lists nothing of the previous period: its rows stay here, the number of PRs goes instead.
      const {cards:_cards,prs,...previous}=report.previous;
      return {...report,previous:{...previous,prCount:prs.length},timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone};
    },
    "delivery.trend": async i => { const o=await options(); return trend(db,sdk,i,{...o,recordedFrom:read.recordedFrom(db,o.now)}); },
    watchlist: async () => {
      const o=await options(), threshold=o.contextWatchTokens ?? 300000, key=JSON.stringify([threshold,o.overrides]);
      if (!watched || o.now-watched.at>=30000 || watched.key!==key) watched={at:o.now,key,value:watchlist(db,o.now,threshold,o.overrides)};
      watchlistState?.(watched.value.items.length>0);return watched.value;
    },
    limits: async () => {
      const { o, heavy, accounts } = await computeLimits();
      const target = o.heavyTargetPercent ?? 50;
      return { heavyModels: heavy, heavyTarget: target > 0 ? target / 100 : null,
        accounts: accounts.map(({ host: _h, accountId: _i, source: _s, sources: _ss, sourceScopes: _scopes, readings: _r, ...a }) => ({ ...a,
          windows: a.windows.map(({ asOf: _a, lengthMs: _l, method: _m, reason: _r, spend: _sp, rate: _rt, resetWas: _rw, ...w }) => w) })) };
    },
    'limits.get': async i => {
      const start = Date.now(), { hostId, roomFor } = i;
      const room = hostId && roomFor ? await roomSnapshotV1(hostId, roomFor, start) : undefined;
      const { o, accounts } = await computeLimits(hostId, room);
      const roomScores = room && hostId && roomFor ? scoreRoom(room.pool, hostId, roomFor, room.all, room.now).scores : undefined;
      return { version: 1 as const, now: o.now, ...(roomScores ? { roomScores } : {}), accounts: accounts.map(a => ({
        accountId: a.accountId ?? `${a.providerId}\0${a.label}`, providerId: a.providerId, label: a.label, plan: a.plan, host: a.host ?? null,
        source: a.source ?? null, sources: a.sources ?? [], status: a.status, message: a.message, observedAt: a.observedAt, stale: !!a.stale,
        windows: a.windows.map(w => {
          const pace = w.forecastPercent === null ? null : w.forecastPercent / 100;
          // Missing evidence is never room: a stale reading or an unknown pace is null.
          const room = w.stale || a.stale ? null : w.usedPercent >= 100 ? false : pace === null ? null : pace < 1;
          return { key: windowKey(w), id: w.id, label: w.label, kind: w.kind, model: w.model, usedPercent: w.usedPercent, resetsAt: w.resetsAt,
            startsAt: w.startsAt, lengthMs: w.lengthMs, elapsedShare: w.elapsedShare, forecastPercent: w.forecastPercent, pace, runsOutAt: w.runsOutAt, room,
            forecast: { method: w.method, reason: w.reason, usdPerHour: w.spend?.usdPerHour ?? null, usdPerPercent: w.spend?.usdPerPercent ?? null },
            asOf: w.asOf, stale: !!w.stale, seenAt: w.seenAt ?? null };
        }) })) };
    },
    'limits.room.v2': async i => {
      const room = await roomSnapshotV2(i.hostId, i.candidates, Date.now());
      return { version: 2 as const, hostId: i.hostId, results: scoreRoomV2(room.pool, i.hostId === selfHost, i.hostId, i.candidates, room.all, room.now).results };
    },
    'limits.preferred.v1': async i => {
      const start = Date.now();
      await until(machinesKnown ??= refreshMachines(), ROOM_BUDGET_MS);
      const hostId = i.hostId ?? selfHost;
      if (!hostId) throw new Error('The id of this machine is unknown: pass hostId.');
      const room = await roomSnapshotPreferred(hostId, start);
      const { preferred, providers } = rankProviders(room.pool, hostId === selfHost, hostId, room.all, room.now);
      return { version: 1 as const, hostId, now: room.now, preferred, providers };
    },
    'limits.forecast.v1': async i => {
      const start = Date.now();
      await until(machinesKnown ??= refreshMachines(), ROOM_BUDGET_MS);
      const hostId = i.hostId ?? selfHost;
      if (!hostId) throw new Error('The id of this machine is unknown: pass hostId.');
      // By source scope, not `host`: an account that several other machines report has no host and is still not here.
      const member = (a: LimitAccount) => !!a.sourceScopes?.some(({ scope }) => scope?.kind === 'shared' || scope?.kind === 'host' && scope.hostId === hostId);
      const here = (all: LimitAccount[]) => all.filter(member);
      const room = await roomSnapshot(start, async () => null, (_, now, accounts) => forecastNeeds(here(accounts), now), FORECAST_BUDGET_MS);
      const who = { version: 1 as const, hostId, now: room.now };
      if (failed === 'all' || failed.size) return { ...who, state: 'unknown' as const, reasonCode: 'collection_failed' as const, accounts: here(room.all).filter(a => lost(a.source)).map(accountRef) };
      // No collection finished within the budget: nothing is known yet, which is not the same as no subscriptions.
      if (!limitCache) return { ...who, state: 'unknown' as const, reasonCode: 'not_fresh' as const, accounts: [] };
      const { o, accounts } = await computeLimits(hostId, room, member);
      const forecast = weeklyForecast(here(room.all), accounts, parseSizes(o.planMultipliers ?? ''), room.now);
      if (forecast.state === 'unknown') return { ...who, ...forecast };
      const providers = [...new Set(forecast.subscriptions.map(s => s.providerId))];
      return { ...who, ...forecast, ...projectShares(db, providers, room.now, o.overrides, o.includeOutsideBb) };
    },
    'plan.accept': async i => {
      const states = stored<PriceState>(PLAN_PRICE), state = states[i.providerId];
      if (state) save(PLAN_PRICE, { ...states, [i.providerId]: accept(state) });
      bb.rpc.experimental_invalidate(['usage']);
      return { ok: true };
    },
    wakeCost: async i => {const o=await options();return wakeCost(db,i.threadId,o.now,o.overrides);},
    'costs.threads': async i => read.threadCosts(db,i.threadIds,i.includeDescendants,(await options()).overrides),
    'costs.sum': async i => { const o = await options(); return 'spans' in i ? read.costSumSpans(db,i.spans,i.includeDescendants,{...o,breakdown:i.breakdown}) : read.costSum(db,i.threadIds,i.includeDescendants,o.overrides,i.breakdown); },
    summary: async i => read.summary(db,{ ...await options(), ...i }),
    topThreads: async i => { const o = await options(); return read.topThreads(db,i.range,i.offset,i.limit,o.overrides,o.now,i.projectId,await projectNames()); },
    projects: async () => {
      const names = await projectNames();
      const ids = db.prepare('SELECT DISTINCT project_id FROM usage_hourly ORDER BY project_id')
        .all() as { project_id: string }[];
      return { items: ids.map(p => ({ projectId: p.project_id, name: names.get(p.project_id) ?? p.project_id })) };
    },
    backfill: async () => read.backfillProgress(db),
    status: async () => {
      const o = await options(), result = read.status(db);
      if (o.priceOverridesError) result.sources.push({ id: 'priceOverrides', lastIngestAt: null, rows: 0, lastError: o.priceOverridesError, state: 'error' });
      return { ...result, ...(loop ? { loop: loop() } : {}) };
    },
    // Asked afresh each time the settings open, the only place this setting changes; no cache of our own.
    'config.options': async () => ({ referenceModels: await referenceModels() }),
    'config.get': async () => ({ values: { ...await settings.get() } as Record<string, string | number | boolean> }),
    'config.set': async i => {
      if (!Object.hasOwn(SETTINGS, i.key)) throw new Error(`Unknown setting: ${i.key}`);
      const value = SETTINGS[i.key as SettingKey].experimental_schema.parse(i.value);
      await settings.experimental_set({ [i.key]: value } as Partial<Settings>); bb.rpc.experimental_invalidate(['usage']); return { ok: true };
    },
    prices: async () => read.prices((await options()).overrides),
    setPriceOverride: async i => {
      const overrides = (await options()).overrides;
      if (i.rates === null) delete overrides[i.model]; else overrides[i.model] = { ...overrides[i.model], ...i.rates };
      const priceOverrides = JSON.stringify(overrides); parseOverrides(priceOverrides);
      await settings.experimental_set({ priceOverrides }); bb.rpc.experimental_invalidate(['usage']); return { ok: true };
    },
    prune: async () => { const o = await options(); const deletedRows = prune(db,o); bb.rpc.experimental_invalidate(['usage']); return { deletedRows }; },
  };
  bb.rpc.register(rpcContract,guardPublic(handlers));
  return Object.assign(handlers, { deliveryExport: async (input: z.infer<typeof import('./delivery-contract.js').deliveryInput>) => exportDelivery(db, sdk, input, await options()) });
}

/** The only methods other plugins may call; the rest belong to the Tokenomos page and CLI and may change at any time. */
export const PUBLIC_METHODS = new Set(['delivery.economics.v1', 'costs.sum', 'costs.threads', 'limits.get', 'limits.room.v2', 'limits.preferred.v1', 'limits.forecast.v1']);
/** Refuses other plugins on internal methods, naming the public method to use instead. The page and the CLI call as clients. */
function guardPublic<H extends Record<string, (input: never, ctx: { experimental_caller: { kind: string } }) => unknown>>(handlers: H): H {
  return Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, PUBLIC_METHODS.has(method) ? handler
    : (input: never, ctx: { experimental_caller: { kind: string } }) => {
      if (ctx?.experimental_caller?.kind === 'plugin') throw new experimental_PluginRpcRefusal({ code: 'forbidden',
        message: `Tokenomos "${method}" is internal to its page and CLI. Call "costs.sum" (spans for a time window, breakdown: true for per-model and per-thread rows), "costs.threads", "limits.get" for provider limit windows with pace and forecast, "limits.preferred.v1" for the provider with the most quota to use now, or "limits.forecast.v1" for the combined weekly forecast and project shares instead.` });
      return handler(input, ctx);
    }])) as H;
}
