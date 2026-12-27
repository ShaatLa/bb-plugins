import type { Database } from 'better-sqlite3';
import { ESTIMATED, RECOVERED, type Cost, type Range, type Saving, type SourceId } from '../contract.js';
import { costUsd, ratesFor, listPrices, resolveModel, PRICE_TABLE_VERSION, type Overrides } from '../pricing/price.js';
import { diskStats } from './prune.js';
import { rollupVersion } from './write.js';

const HOUR = 3_600_000;
type Group = { model: string; tier: string; band: number; fresh_in: number; cache_read: number; cache_write_short: number; cache_write_long: number; output: number; calls: number; provider?: string };
const sums = ['fresh_in', 'cache_read', 'cache_write_short', 'cache_write_long', 'output', 'calls'].map(k => `SUM(${k}) AS ${k}`).join(',');
const empty = (): Cost => ({ usd: 0, tokens: { freshIn: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, partial: false, estimated: false });
function add(a: Cost, b: Cost) {
  a.usd = a.usd === null && b.usd === null ? null : (a.usd ?? 0) + (b.usd ?? 0);
  for (const k of ['freshIn', 'cacheRead', 'cacheWrite', 'output'] as const) a.tokens[k] += b.tokens[k];
  a.partial ||= b.partial; a.estimated ||= b.estimated;
  return a;
}
function priceContext(overrides: Overrides) {
  const verified = new Set(listPrices(overrides).filter(p => p.verified).map(p => p.model));
  return (r: Group): Cost => {
    const usd = r.provider === 'local-models' ? 0 : costUsd({ freshIn: r.fresh_in, cacheRead: r.cache_read, cacheWriteShort: r.cache_write_short, cacheWriteLong: r.cache_write_long, output: r.output }, r.model, r.tier, r.band, overrides);
    return { usd, tokens: { freshIn: r.fresh_in, cacheRead: r.cache_read, cacheWrite: r.cache_write_short + r.cache_write_long, output: r.output }, partial: usd === null, estimated: r.provider !== 'local-models' && usd !== null && !verified.has(resolveModel(r.model) ?? r.model) };
  };
}
function combine(rows: Group[], overrides: Overrides): Cost {
  const price = priceContext(overrides);
  if (!rows.length) return empty();
  return rows.map(price).reduce(add);
}

const TOP_MODELS_PER_PROVIDER = 3;

// Calendar buckets follow the server timezone, including daylight-saving transitions.
// The previous period is [previousFrom, previousTo): as long as the current one and right before it, except for
// a day, which compares with yesterday up to the same time.
export function rangeBounds(range: Range, now: number) {
  const count = { day: 1, week: 7, month: 30, '3m': 13 }[range];
  const step = range === '3m' ? 7 : 1;
  const end = new Date(now);
  end.setHours(0, 0, 0, 0); end.setDate(end.getDate() + 1);
  const starts = Array.from({ length: count }, (_, i) => { const d = new Date(end); d.setDate(d.getDate() - (count - i) * step); return +d; });
  const from = starts[0]!;
  if (range === 'day') {
    // Today since local midnight, the same day as the last bucket of a week; hourly buckets to the next midnight.
    const yesterday = new Date(from); yesterday.setDate(yesterday.getDate() - 1);
    const hours = Array.from({ length: Math.round((+end - from) / HOUR) }, (_, i) => from + i * HOUR);
    return { from, to: now, previousFrom: +yesterday, previousTo: +yesterday + (now - from), starts: hours };
  }
  return { from, to: now, previousFrom: from - (now - from), previousTo: from, starts };
}
/** The same stretch `k` periods earlier. Both ends move by local calendar days, so the time of day survives a clock change. */
export function shiftWindow(window: { from: number; to: number }, range: Range, k: number) {
  const days = k * { day: 1, week: 7, month: 30, '3m': 91 }[range];
  const back = (at: number) => { const d = new Date(at); d.setDate(d.getDate() - days); return +d; };
  return { from: back(window.from), to: back(window.to) };
}
/** The first hour with recorded usage, or `now` when nothing is recorded yet. */
export function recordedFrom(db: Database, now: number): number {
  return (db.prepare('SELECT MIN(hour) AS hour FROM usage_hourly').get() as { hour: number | null }).hour ?? now;
}
function flags(db: Database, from: number, to: number, outside: boolean, projectId?: string) {
  return db.prepare(`SELECT COALESCE(MAX((r.flags & ?) != 0 OR c.partial = 1),0) AS partial,
    COALESCE(MAX((r.flags & ?) != 0),0) AS estimated FROM usage_raw r LEFT JOIN thread_cov c ON c.thread_id=r.thread_id
    WHERE r.ts>=? AND r.ts<? ${outside ? '' : "AND r.project_id != '~outside'"} ${projectId === undefined ? '' : 'AND r.project_id=?'}`).get(RECOVERED, ESTIMATED, from, to, ...(projectId === undefined ? [] : [projectId])) as { partial: number; estimated: number };
}
export type SummaryOptions = { range: Range; by: 'provider' | 'model'; now: number; overrides: Overrides; referenceModel: string; includeOutsideBb: boolean; projectId?: string; compactions?: boolean };
export function summary(db: Database, o: SummaryOptions) {
  const { from, to, previousFrom, previousTo, starts } = rangeBounds(o.range, o.now);
  const filter = `${o.includeOutsideBb ? '' : "AND project_id != '~outside'"} ${o.projectId === undefined ? '' : 'AND project_id=?'}`;
  const params = o.projectId === undefined ? [] : [o.projectId];
  type Hour = Group & { hour: number; provider: string; reasoning: number };
  const allRows = db.prepare(`SELECT hour,provider,model,tier,band,${sums},SUM(reasoning) AS reasoning FROM usage_hourly
    WHERE hour>=? AND hour<=? ${filter} GROUP BY hour,provider,model,tier,band`).all(Math.floor(previousFrom / HOUR) * HOUR,to,...params) as Hour[];
  const rows = allRows.filter(r => r.hour>=from), previousRows = allRows.filter(r => r.hour<from && r.hour<previousTo);
  const price = priceContext(o.overrides);
  const totals = combine(rows, o.overrides), f = flags(db, from, to + 1, o.includeOutsideBb, o.projectId);
  totals.partial ||= !!f.partial; totals.estimated ||= !!f.estimated;
  // The model view keeps each provider's top models and folds the rest into `other:<provider>`.
  const modelCosts = new Map<string, { provider: string; model: string; usd: number }>();
  for (const r of rows) {
    const id = `${r.provider}\0${r.model}`, m = modelCosts.get(id) ?? { provider: r.provider, model: r.model, usd: 0 };
    m.usd += price(r).usd ?? 0; modelCosts.set(id, m);
  }
  const providerSpend = new Map<string, number>();
  for (const m of modelCosts.values()) providerSpend.set(m.provider, (providerSpend.get(m.provider) ?? 0) + m.usd);
  const top = new Set<string>(), perProvider = new Map<string, number>();
  for (const m of [...modelCosts.values()].sort((a,b) => b.usd-a.usd || a.model.localeCompare(b.model))) {
    const n = perProvider.get(m.provider) ?? 0;
    if (n < 10 && (n < TOP_MODELS_PER_PROVIDER || ((providerSpend.get(m.provider) ?? 0) > 0 && m.usd >= providerSpend.get(m.provider)! * 0.01 * (1 - 1e-12)))) { top.add(`${m.provider}\0${m.model}`); perProvider.set(m.provider, n+1); }
  }
  const modelProviders = new Map<string, Set<string>>();
  for (const r of rows) if (top.has(`${r.provider}\0${r.model}`)) {
    const providers = modelProviders.get(r.model) ?? new Set<string>(); providers.add(r.provider); modelProviders.set(r.model, providers);
  }
  const key = (r: Hour) => o.by === 'provider' ? r.provider : top.has(`${r.provider}\0${r.model}`) ? (modelProviders.get(r.model)!.size > 1 ? `${r.provider}:${r.model}` : r.model) : `other:${r.provider}`;
  const providerOf = new Map<string, string>();
  for (const r of rows) if (!providerOf.has(key(r))) providerOf.set(key(r), r.provider);
  const keys = [...providerOf.keys()];
  const buckets: { start: number; series: Record<string, Cost & { calls: number }>; localSavedUsd?: number }[] = starts.map(start => ({ start, series: Object.fromEntries(keys.map(k => [k, { ...empty(), calls: 0 }])) }));
  const breakdown = new Map(keys.map(k => [k, { key: k, label: k.startsWith(`${providerOf.get(k)}:`) && !k.startsWith("other:") ? k.slice(providerOf.get(k)!.length + 1) : k, provider: providerOf.get(k)!, cost: empty(), calls: 0 }]));
  const members = new Map<string, { model: string; cost: Cost; calls: number }>();
  if (o.by === 'model') for (const r of rows) {
    if (top.has(`${r.provider}\0${r.model}`)) continue;
    const id = `${r.provider}\0${r.model}`, old = members.get(id), c = price(r);
    if (old) { add(old.cost, c); old.calls += r.calls; }
    else members.set(id, { model: r.model, cost: c, calls: r.calls });
  }
  // Start accumulators at the first priced row so an entirely unknown group stays null.
  const seen = new Set<string>();
  rows.forEach(r => {
    let i = starts.length - 1; while (i > 0 && r.hour < starts[i]) i--;
    const k = key(r), c = price(r), b = breakdown.get(k)!;
    const bucket = buckets[i].series[k];
    buckets[i].series[k] = { ...(seen.has(`${i}:${k}`) ? add(bucket, c) : structuredClone(c)), calls: bucket.calls + r.calls };
    b.cost = seen.has(k) ? add(b.cost, c) : structuredClone(c); b.calls += r.calls;
    seen.add(`${i}:${k}`); seen.add(k);
    // Local calls cost $0; what the same tokens would cost on the reference model is drawn as a saving.
    if (r.provider === 'local-models') {
      const saved = price({ ...r, provider: '', model: o.referenceModel, tier: 'standard' }).usd;
      if (saved) buckets[i].localSavedUsd = (buckets[i].localSavedUsd ?? 0) + saved;
    }
  });
  const oldest = (db.prepare(`SELECT MIN(hour) AS hour FROM usage_hourly WHERE 1=1 ${filter}`).get(...params) as { hour: number | null }).hour;
  const previous = oldest === null || previousFrom < oldest ? null : combine(previousRows, o.overrides);
  if (previous) { const p = flags(db, previousFrom, previousTo, o.includeOutsideBb, o.projectId); previous.partial ||= !!p.partial; previous.estimated ||= !!p.estimated; }
  const localRows = rows.filter(r => r.provider === 'local-models');
  const local = combine(localRows.map(r => ({ ...r, provider: '', model: o.referenceModel, tier: 'standard' })), o.overrides);
  const denominator = totals.tokens.freshIn + totals.tokens.cacheRead + totals.tokens.cacheWrite;
  const compactions = compactionsInRange(db, o.range, o.overrides, o.now, o.projectId).items;
  const compactionSavings = sumSavings(compactions.map(i => i.saving));
  const threadRows = db.prepare(`SELECT thread_id,provider,model,tier,band,${sums} FROM usage_hourly
    WHERE hour>=? AND hour<=? AND thread_id!='' ${filter} GROUP BY thread_id,provider,model,tier,band`).all(from,to,...params) as (Group & { thread_id: string })[];
  const threadSpend = new Map<string, Cost>();
  for (const r of threadRows) if (r.calls) threadSpend.set(r.thread_id, threadSpend.has(r.thread_id) ? add(threadSpend.get(r.thread_id)!,price(r)) : price(r));
  const spends = [...threadSpend.values()].flatMap(c => c.usd === null ? [] : [c.usd]).sort((a,b) => a-b);
  const mid = Math.floor(spends.length/2);
  const calls = rows.reduce((n,r) => n+r.calls,0);
  const tokenCount = (c: Cost) => Object.values(c.tokens).reduce((a,b) => a+b,0);
  const components = ['freshIn','cacheWrite','cacheRead','output'] as const;
  const mixRows = components.map(component => {
    let usd: number | null = rows.length ? null : 0;
    for (const r of rows) {
      const rates = ratesFor(r.model,r.tier,r.band,o.overrides);
      if (r.provider !== 'local-models' && !rates) continue;
      const value = r.provider === 'local-models' ? 0 : component === 'freshIn' ? r.fresh_in*rates!.input
        : component === 'cacheRead' ? r.cache_read*rates!.cacheRead : component === 'output' ? r.output*rates!.output
        : r.cache_write_short*rates!.cacheWriteShort+r.cache_write_long*rates!.cacheWriteLong;
      usd = (usd ?? 0)+value/1e6;
    }
    const tokens = totals.tokens[component];
    return { component, tokens, usd, usdPerMTok: tokens && usd !== null ? usd/tokens*1e6 : null };
  });
  const cells = new Map<number, { weekday: number; hour: number; usd: number | null; tokens: number; calls: number }>();
  for (const r of rows) {
    const date = new Date(r.hour), weekday = (date.getDay()+6)%7, hour = date.getHours(), key = weekday*24+hour;
    const c = price(r), old = cells.get(key);
    cells.set(key,{ weekday,hour,usd: old ? old.usd === null && c.usd === null ? null : (old.usd ?? 0)+(c.usd ?? 0) : c.usd,
      tokens: (old?.tokens ?? 0)+tokenCount(c),calls: (old?.calls ?? 0)+r.calls });
  }
  const heatCells = [...cells.values()].sort((a,b) => a.weekday-b.weekday || a.hour-b.hour);
  const busiest = [...heatCells].sort((a,b) => b.calls-a.calls || b.tokens-a.tokens || (b.usd ?? 0)-(a.usd ?? 0))[0] ?? null;
  const kpis = { spendUsd: totals.usd, spendPrevUsd: previous?.usd ?? null, tokens: tokenCount(totals), tokensPrev: previous ? tokenCount(previous) : null,
    calls, callsPrev: previous ? previousRows.reduce((n,r) => n+r.calls,0) : null, threads: threadSpend.size,
    medianThreadUsd: spends.length ? spends.length%2 ? spends[mid] : (spends[mid-1]+spends[mid])/2 : null,
    perCallUsd: calls && totals.usd !== null ? totals.usd/calls : null, cacheHitRate: denominator ? totals.tokens.cacheRead/denominator : null,
    estimated: totals.estimated, partial: totals.partial };
  return { range: o.range, from, to, buckets, totals, previous, kpis, mix: { rows: mixRows, reasoningTokens: rows.reduce((n,r) => n+r.reasoning,0) }, heatmap: { cells: heatCells, busiest }, cacheReadShare: denominator ? totals.tokens.cacheRead / denominator : null,
    breakdown: [...breakdown.values()].map((b): typeof b & { members?: { model: string; cost: Cost; calls: number }[] } => b.key.startsWith('other:') && o.by === 'model' ? { ...b, members: [...members.entries()].filter(([id]) => id.startsWith(`${b.provider}\0`)).map(([,m]) => m).sort((a,b) => (b.cost.usd ?? -1)-(a.cost.usd ?? -1) || Object.values(b.cost.tokens).reduce((x,y)=>x+y,0)-Object.values(a.cost.tokens).reduce((x,y)=>x+y,0) || a.model.localeCompare(b.model)) } : b).sort((a,b) => (b.cost.usd ?? 0)-(a.cost.usd ?? 0)), compactionSavings, ...(o.compactions ? { compactions } : {}),
    localSavings: { usd: local.usd, tokens: Object.values(local.tokens).reduce((a,b) => a+b,0), partial: local.partial, excludesOwnCost: false, referenceModel: o.referenceModel } };
}

export type Compaction = { before_tokens: number; after_tokens: number; own_cost_known: number; before_known: number; after_known: number };
export type Effect = { model: string; tier: string; band: number; calls_hit: number; calls_miss: number; calls_cross: number; first_gap_hit: number; overhead_fresh_in: number; overhead_cache_read: number; overhead_cache_write: number; overhead_output: number };
export function compactionEstimate(effects: Effect[], c: Compaction, overrides: Overrides = {}): Saving {
  if (!c.before_known || !c.after_known) return { usd: null, tokens: 0, partial: true, excludesOwnCost: !c.own_cost_known };
  const delta = c.before_tokens - c.after_tokens;
  let usd: number | null = effects.length ? null : 0, tokens = 0, partial = false;
  for (const e of effects) {
    tokens += delta * (e.calls_hit + e.calls_miss + e.calls_cross);
    partial ||= e.calls_cross > 0;
    const r = ratesFor(e.model, e.tier, e.band, overrides);
    if (!r) { partial = true; continue; }
    const gross = delta * (e.calls_hit * r.cacheRead + e.calls_miss * r.cacheWriteLong);
    const rewrite = e.first_gap_hit ? c.after_tokens * (r.cacheWriteLong - r.cacheRead) : 0;
    // shortcut: overhead writes have no TTL split; use short until effects retain both lifetimes.
    const overhead = e.overhead_fresh_in*r.input + e.overhead_cache_read*r.cacheRead + e.overhead_cache_write*r.cacheWriteShort + e.overhead_output*r.output;
    usd = (usd ?? 0) + (gross - rewrite - overhead)/1e6;
  }
  return { usd, tokens, partial, excludesOwnCost: !c.own_cost_known };
}
function sumSavings(rows: Saving[]): Saving {
  return { usd: rows.length && rows.every(r => r.usd === null) ? null : rows.reduce((n,r) => n+(r.usd ?? 0),0), tokens: rows.reduce((n,r) => n+r.tokens,0), partial: rows.some(r => r.partial), excludesOwnCost: rows.some(r => r.excludesOwnCost) };
}
export function compactionsInRange(db: Database, range: Range, overrides: Overrides = {}, now = Date.now(), projectId?: string) {
  const { from, to } = rangeBounds(range, now);
  type Row = Compaction & { id: string; thread_id: string; title: string; at: number; origin: 'bb' | 'idle-compact' };
  const rows = db.prepare(`SELECT c.*,COALESCE(t.title,'') AS title FROM compactions c LEFT JOIN threads t ON t.id=c.thread_id
    WHERE c.at>=? AND c.at<=? ${projectId === undefined ? '' : 'AND t.project_id=?'} ORDER BY c.at DESC`).all(from,to,...(projectId === undefined ? [] : [projectId])) as Row[];
  const effects = db.prepare(`SELECT e.* FROM compaction_effect e JOIN compactions c ON c.id=e.compaction_id
    LEFT JOIN threads t ON t.id=c.thread_id WHERE c.at>=? AND c.at<=? ${projectId === undefined ? '' : 'AND t.project_id=?'}`)
    .all(from,to,...(projectId === undefined ? [] : [projectId])) as (Effect & { compaction_id: string })[];
  const grouped = new Map<string, Effect[]>();
  for (const e of effects) { const list = grouped.get(e.compaction_id) ?? []; list.push(e); grouped.set(e.compaction_id,list); }
  return { items: rows.map(c => ({ id: c.id, threadId: c.thread_id, title: c.title, at: c.at, beforeTokens: c.before_tokens, afterTokens: c.after_tokens, origin: c.origin, saving: compactionEstimate(grouped.get(c.id) ?? [],c,overrides) })) };
}

function tree(db: Database, ids: string[], descendants: boolean) {
  if (!descendants) return db.prepare('SELECT id AS root,id FROM threads WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as { root: string; id: string }[];
  // UNION deduplicates equal-depth paths; the final DISTINCT removes cycles across depths.
  return db.prepare(`WITH RECURSIVE reach(root,id,depth) AS (
    SELECT id,id,0 FROM threads WHERE id IN (SELECT value FROM json_each(?))
    UNION SELECT r.root,t.id,r.depth+1 FROM reach r JOIN threads t ON t.parent_id=r.id OR t.lifecycle_owner_id=r.id WHERE r.depth<32
  ) SELECT DISTINCT root,id FROM reach`).all(JSON.stringify(ids)) as { root: string; id: string }[];
}
/** Per-thread and per-model split of a costs.sum result; thread rows sum to the total. */
function breakdown(db: Database) {
  type Entry = { cost: Cost; models: Map<string, Cost> };
  const threads = new Map<string, Entry>(), models = new Map<string, { provider: string; model: string; cost: Cost; calls: number }>();
  const weight = (c: Cost) => [c.usd ?? 0, c.tokens.freshIn + c.tokens.cacheRead + c.tokens.cacheWrite + c.tokens.output];
  const byWeight = (a: Cost, b: Cost) => { const [x, y] = weight(a), [u, v] = weight(b); return u - x || v - y; };
  return {
    add(threadId: string, r: Group, c: Cost) {
      const t = threads.get(threadId) ?? { cost: empty(), models: new Map() };
      add(t.cost, structuredClone(c));
      t.models.set(r.model, add(t.models.get(r.model) ?? empty(), structuredClone(c)));
      threads.set(threadId, t);
      const key = `${r.provider ?? ''}\u0000${r.model}`, m = models.get(key) ?? { provider: r.provider ?? '', model: r.model, cost: empty(), calls: 0 };
      add(m.cost, structuredClone(c)); m.calls += r.calls;
      models.set(key, m);
    },
    touch(threadId: string, partial: boolean) {
      const t = threads.get(threadId) ?? { cost: empty(), models: new Map() };
      t.cost.partial ||= partial; threads.set(threadId, t);
    },
    result() {
      const titles = new Map((db.prepare('SELECT id,title FROM threads WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify([...threads.keys()])) as { id: string; title: string }[]).map(t => [t.id, t.title]));
      return {
        threads: [...threads].map(([threadId, t]) => ({ threadId, title: titles.get(threadId) ?? '', model: [...t.models].sort((a, b) => byWeight(a[1], b[1]))[0]?.[0] ?? '', cost: t.cost }))
          .sort((a, b) => byWeight(a.cost, b.cost)),
        models: [...models.values()].sort((a, b) => byWeight(a.cost, b.cost)),
      };
    },
  };
}
function threadData(db: Database, ids: string[], overrides: Overrides, onRow?: (threadId: string, r: Group, c: Cost) => void) {
  const rows = db.prepare(`SELECT tt.*,COALESCE(c.partial,0) AS partial FROM thread_tokens tt LEFT JOIN thread_cov c ON c.thread_id=tt.thread_id WHERE tt.thread_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as (Group & { thread_id: string; last_ts: number; partial: number })[];
  const price = priceContext(overrides), result = new Map<string, { cost: Cost; updatedAt: number }>();
  for (const r of rows) {
    const c = price(r); c.partial ||= !!r.partial;
    onRow?.(r.thread_id, r, c);
    const old = result.get(r.thread_id);
    result.set(r.thread_id, { cost: old ? add(old.cost,c) : c, updatedAt: Math.max(old?.updatedAt ?? 0,r.last_ts) });
  }
  for (const r of db.prepare('SELECT thread_id FROM thread_cov WHERE partial=1 AND thread_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as { thread_id: string }[]) {
    if (!result.has(r.thread_id)) result.set(r.thread_id,{ cost: { ...empty(), partial: true }, updatedAt: 0 });
  }
  return result;
}
export function threadCosts(db: Database, threadIds: string[], includeDescendants: boolean, overrides: Overrides = {}) {
  const edges = tree(db,threadIds,includeDescendants), data = threadData(db,[...new Set(edges.map(e => e.id))],overrides);
  const byRoot = new Map<string, string[]>();
  for (const e of edges) { const ids = byRoot.get(e.root); if (ids) ids.push(e.id); else byRoot.set(e.root, [e.id]); }
  const unknown = threadIds.some(id => !byRoot.has(id));
  const threads = [...byRoot].map(([threadId, ids]) => {
    const costs = ids.map(id => data.get(id)?.cost).filter((c): c is Cost => !!c);
    const total = costs.length ? costs.map(c => structuredClone(c)).reduce(add) : empty(); total.partial ||= unknown;
    const own = structuredClone(data.get(threadId)?.cost ?? empty()); own.partial ||= unknown;
    return { threadId, own, total, descendantCount: ids.length-1, updatedAt: Math.max(0,...ids.map(id => data.get(id)?.updatedAt ?? 0)) };
  });
  return { priceVersion: PRICE_TABLE_VERSION, threads };
}
export function costSum(db: Database, threadIds: string[], includeDescendants: boolean, overrides: Overrides = {}, withBreakdown = false) {
  const split = withBreakdown ? breakdown(db) : undefined;
  const edges = tree(db,threadIds,includeDescendants), ids = [...new Set(edges.map(e => e.id))], data = threadData(db,ids,overrides,split?.add);
  const costs = [...data.values()].map(d => d.cost), cost = costs.length ? costs.reduce(add) : empty();
  const roots = new Set(edges.map(e => e.root));
  cost.partial ||= threadIds.some(id => !roots.has(id));
  if (split) for (const [id, d] of data) split.touch(id, d.cost.partial);
  return { priceVersion: PRICE_TABLE_VERSION, cost, threadCount: ids.length, updatedAt: Math.max(0,...[...data.values()].map(d => d.updatedAt)), ...split?.result() };
}
export type Span = { threadId: string; from: number; to: number | null };
export type Interval = [number, number];
function merge(list: Interval[]): Interval[] {
  const out: Interval[] = [];
  for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}
type RangeGroup = Group & { last: number };
type RangeRow = [n: number, provider: string, model: string, tier: string, band: number, freshIn: number, cacheRead: number, writeShort: number, writeLong: number, output: number, calls: number, last: number];
const byDimensions = (a: RangeGroup, b: RangeGroup) => a.provider! < b.provider! ? -1 : a.provider! > b.provider! ? 1
  : a.model < b.model ? -1 : a.model > b.model ? 1 : a.tier < b.tier ? -1 : a.tier > b.tier ? 1 : a.band - b.band;
/**
 * The usage of each [from, to) range of a thread by provider, model, tier and band: cut ranges from raw records, the
 * others from hourly rollups, one read of each. The rows of a range arrive together and are summed here as plain
 * arrays, which costs less than a GROUP BY over every range.
 */
function rangeGroups(db: Database, ranges: { threadId: string; from: number; to: number; cut: boolean }[]) {
  const groups = ranges.map((): RangeGroup[] => []);
  for (const [cut, table, time, count] of [[true, 'usage_raw', 'ts', '1'], [false, 'usage_hourly', 'hour', 'u.calls']] as const) {
    // A range of the other table stays as null, so a row's array index is the range's number.
    const wanted = JSON.stringify(ranges.map(r => r.cut === cut ? [r.threadId, r.from, r.to] : null));
    const rows = db.prepare(`SELECT w.key,u.provider,u.model,u.tier,u.band,u.fresh_in,u.cache_read,u.cache_write_short,u.cache_write_long,u.output,${count},u.${time}
      FROM json_each(?) w CROSS JOIN ${table} u ON u.thread_id=w.value->>0 AND u.${time}>=w.value->>1 AND u.${time}<w.value->>2`).raw().all(wanted) as RangeRow[];
    for (const [n, provider, model, tier, band, fresh_in, cache_read, cache_write_short, cache_write_long, output, calls, last] of rows) {
      const found = groups[n]!, g = found.find(g => g.model === model && g.provider === provider && g.tier === tier && g.band === band);
      if (!g) { found.push({ provider, model, tier, band, fresh_in, cache_read, cache_write_short, cache_write_long, output, calls, last }); continue; }
      g.fresh_in += fresh_in; g.cache_read += cache_read; g.cache_write_short += cache_write_short; g.cache_write_long += cache_write_long;
      g.output += output; g.calls += calls; g.last = Math.max(g.last, last);
    }
  }
  // A fixed order of addition, so floating-point sums do not depend on the order calls were stored in.
  return groups.map(g => g.length > 1 ? g.sort(byDimensions) : g);
}
/**
 * costs.sum limited to time windows: a call counts only inside its thread's spans (a descendant
 * uses the union of its roots' spans). Whole hours come from hourly rollups; an hour cut by a span
 * edge is counted per call while raw rows are kept, and whole (marking the result estimated) after.
 */
export function costSumSpans(db: Database, spans: Span[], includeDescendants: boolean, o: { overrides?: Overrides; now: number; rawRetentionDays: number; breakdown?: boolean }) {
  const split = o.breakdown ? breakdown(db) : undefined;
  const rootSpans = new Map<string, Interval[]>();
  for (const s of spans) {
    const to = Math.min(s.to ?? o.now, o.now);
    const list = rootSpans.get(s.threadId) ?? [];
    if (to > s.from) list.push([s.from, to]);
    rootSpans.set(s.threadId, list);
  }
  const edges = tree(db, [...rootSpans.keys()], includeDescendants);
  const perThread = new Map<string, Interval[]>();
  for (const e of edges) perThread.set(e.id, [...(perThread.get(e.id) ?? []), ...rootSpans.get(e.root)!]);
  const rawFloor = Math.ceil((o.now - o.rawRetentionDays * 86_400_000) / HOUR) * HOUR;
  const price = priceContext(o.overrides ?? {});
  let cost = empty(), updatedAt = 0;
  const counted = new Set<string>();
  const roots = new Set(edges.map(e => e.root));
  cost.partial = [...rootSpans.keys()].some(id => !roots.has(id));
  // Every range of the request in the order its groups are added: thread by thread, cut edges before whole hours.
  const ranges: { threadId: string; from: number; to: number; cut: boolean }[] = [];
  for (const [threadId, list] of perThread) {
    const hours: Interval[] = [];
    for (const [a, b] of merge(list)) {
      // Whole hours come from the hourly rollup; only the cut hours at the edges need per-call rows.
      const A = Math.ceil(a / HOUR) * HOUR, B = Math.floor(b / HOUR) * HOUR;
      if (A < B) hours.push([A, B]);
      const edges: Interval[] = A > B ? [[a, b]] : [[a, A], [B, b]];
      for (const [x, y] of edges) {
        if (x >= y) continue;
        const h = Math.floor(x / HOUR) * HOUR;
        if (h >= rawFloor) ranges.push({ threadId, from: x, to: y, cut: true });
        else { hours.push([h, h + HOUR]); cost.estimated = true; }
      }
    }
    // Expanded hours of neighbouring spans may meet; merge so each hour counts once.
    for (const [h0, h1] of merge(hours)) ranges.push({ threadId, from: h0, to: h1, cut: false });
  }
  const groups = rangeGroups(db, ranges);
  for (const [n, { threadId }] of ranges.entries()) {
    for (const r of groups[n]!) {
      if (!r.calls) continue;
      const c = price(r);
      split?.add(threadId, r, c);
      counted.add(threadId); cost = add(cost, c); updatedAt = Math.max(updatedAt, r.last);
    }
  }
  const cov = db.prepare('SELECT thread_id FROM thread_cov WHERE partial=1 AND thread_id IN (SELECT value FROM json_each(?))').all(JSON.stringify([...counted])) as { thread_id: string }[];
  if (cov.length) cost.partial = true;
  for (const r of cov) split?.touch(r.thread_id, true);
  return { priceVersion: PRICE_TABLE_VERSION, cost, threadCount: counted.size, updatedAt, ...split?.result() };
}
type Ranked = { threadId: string; cost: Cost; calls: number; model: string };
/** Rankings of the last few period, project and price views; each holds one short entry per thread with spend. */
const KEPT_RANKINGS = 4;
const rankings = new WeakMap<Database, Map<string, { version: number; threads: Ranked[] }>>();
/** Threads by spend in the period, computed once while the rollup, prices and whole-hour bounds stay the same. */
function ranking(db: Database, from: number, to: number, overrides: Overrides, projectId?: string): Ranked[] {
  const kept = rankings.get(db) ?? new Map<string, { version: number; threads: Ranked[] }>();
  rankings.set(db, kept);
  // Rollup hours are whole, so `hour<=to` selects the same rows until the next hour starts.
  const key = JSON.stringify([from, Math.floor(to / HOUR), projectId ?? null, overrides]), version = rollupVersion(db);
  const held = kept.get(key);
  if (held?.version === version) return held.threads;
  const rows = db.prepare(`SELECT thread_id,provider,model,tier,band,${sums} FROM usage_hourly WHERE hour>=? AND hour<=? AND thread_id!=''
    ${projectId === undefined ? '' : 'AND project_id=?'} GROUP BY thread_id,provider,model,tier,band`).all(from,to,...(projectId === undefined ? [] : [projectId])) as (Group & { thread_id: string })[];
  const costs = new Map<string, Cost>(), calls = new Map<string,number>(), models = new Map<string,Map<string,number>>(), price = priceContext(overrides);
  for (const r of rows) {
    costs.set(r.thread_id,costs.has(r.thread_id) ? add(costs.get(r.thread_id)!,price(r)) : price(r));
    calls.set(r.thread_id,(calls.get(r.thread_id) ?? 0)+r.calls);
    const m = models.get(r.thread_id) ?? new Map<string,number>();
    m.set(r.model,(m.get(r.model) ?? 0)+r.calls); models.set(r.thread_id,m);
  }
  const threads = [...costs].sort((a,b) => (b[1].usd ?? 0)-(a[1].usd ?? 0) || a[0].localeCompare(b[0]))
    .map(([threadId, cost]) => ({ threadId, cost, calls: calls.get(threadId)!, model: [...models.get(threadId)!].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]))[0]![0] }));
  kept.delete(key); kept.set(key, { version, threads });
  if (kept.size > KEPT_RANKINGS) kept.delete(kept.keys().next().value!);
  return threads;
}
export function topThreads(db: Database, range: Range, offset: number, limit: number, overrides: Overrides = {}, now = Date.now(), projectId?: string, projectNames = new Map<string,string>()) {
  const { from,to } = rangeBounds(range,now);
  const ranked = ranking(db,from,to,overrides,projectId), page = ranked.slice(offset,offset+limit), ids = page.map(r => r.threadId);
  const lifetime = new Map(threadCosts(db,ids,true,overrides).threads.map(t => [t.threadId,t]));
  const info = db.prepare('SELECT id,title,project_id,provider_id FROM threads WHERE id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as { id: string; title: string; project_id: string; provider_id: string }[];
  const items = page.flatMap(({ threadId, cost: rangeCost, calls, model }) => {
    const t = info.find(t => t.id===threadId), all = lifetime.get(threadId);
    if (!t || !all) return [];
    return [{ threadId, title: t.title, projectId: t.project_id, provider: t.provider_id, own: all.own, total: all.total,
      calls, tokens: Object.values(rangeCost.tokens).reduce((a,b) => a+b,0), rangeCost, model,
      projectName: projectNames.get(t.project_id) ?? null, childCount: all.descendantCount }];
  });
  return { items, hasMore: ranked.length>offset+limit };
}
export function prices(overrides: Overrides = {}) { return { version: PRICE_TABLE_VERSION, entries: listPrices(overrides) }; }
// Every value `usage_raw.source` can hold, so source checks need not read that table.
const SOURCE_IDS: SourceId[] = ['claude-file','codex-file','local-log','agy-log','bb-events'];
export function backfillProgress(db: Database) {
  const saved = db.prepare("SELECT value FROM cursor WHERE name='backfill-progress'").get() as {value:string}|undefined;
  return saved ? JSON.parse(saved.value) as {processedThreads:number;totalThreads:number;done:boolean;startedAt:number|null} : {processedThreads:0,totalThreads:0,done:false,startedAt:null};
}
/** A source's `source_status` row wins; without one its threads' state stands in. */
function sourceHealth(db: Database) {
  const states = db.prepare('SELECT source,MAX(state) AS state FROM thread_source GROUP BY source').all() as { source: string; state: string }[];
  const health = db.prepare('SELECT source,last_ingest_at,last_error,state FROM source_status').all() as { source: string; last_ingest_at: number | null; last_error: string | null; state: string }[];
  return (id: string) => {
    const h = health.find(h => h.source === id);
    return { lastIngestAt: h?.last_ingest_at, lastError: h?.last_error ?? null, state: h?.state ?? states.find(t => t.source===id)?.state };
  };
}
export function status(db: Database) {
  const sources = db.prepare(`SELECT source AS id,MAX(ts) AS lastIngestAt,COUNT(*) AS rows FROM usage_raw GROUP BY source`).all() as { id: string; lastIngestAt: number | null; rows: number }[];
  for (const id of SOURCE_IDS) if (!sources.some(s => s.id===id)) sources.push({ id,lastIngestAt: null,rows: 0 });
  const health = sourceHealth(db);
  return { backfill: backfillProgress(db), sources: sources.map(s => { const h = health(s.id); return { ...s, lastIngestAt: h.lastIngestAt ?? s.lastIngestAt, lastError: h.lastError, state: h.state ?? (s.rows ? 'ok' : 'no-data') }; }),
    degradedThreads: (db.prepare("SELECT COUNT(*) AS n FROM thread_source WHERE state='degraded'").get() as { n: number }).n, disk: diskStats(db) };
}

/** A part of a cost that is spread evenly over time. */
export function fraction(cost: Cost, weight: number): Cost {
  const t = cost.tokens;
  return { usd: cost.usd === null ? null : cost.usd * weight, tokens: { freshIn: t.freshIn * weight, cacheRead: t.cacheRead * weight, cacheWrite: t.cacheWrite * weight, output: t.output * weight }, partial: cost.partial, estimated: cost.estimated || weight < 1 };
}

/**
 * Priced units of the project. A card session in another bb project adds only what it spent while it belonged to a card
 * (`sessions` holds those spans), so no other spend of that project gets in. Old hourly units are divided by time only at allocation.
 */
export async function deliveryUsage(db: Database, projectId: string, sessions: Map<string, Interval[]>, from: number, to: number, o: { now: number; rawRetentionDays: number; overrides: Overrides; priceOverridesError?: string | null }) {
  const rawFloor = Math.ceil((o.now - o.rawRetentionDays * 86_400_000) / HOUR) * HOUR;
  const start = from;
  type Row = Group & { thread_id: string; at: number; flags: number; cov: number; own: number };
  const ids = JSON.stringify([...sessions.keys()]);
  const columns = 'provider,model,tier,band,fresh_in,cache_read,cache_write_short,cache_write_long,output';
  const price = priceContext(o.overrides);
  const units: { threadId:string; model:string; from:number; to:number; hourly:boolean; cost:Cost }[] = [];
  for (const [table, timeColumn, lo, hi, isHourly] of [
    ['usage_raw','ts',Math.max(start,rawFloor),to,false],
    ['usage_hourly','hour',Math.floor(start/HOUR)*HOUR,Math.min(to,rawFloor),true],
  ] as const) {
    const stmt=db.prepare(`SELECT r.rowid AS rid,r.thread_id,r.${timeColumn} AS at,${columns.split(',').map(c=>'r.'+c).join(',')},${isHourly?'r.calls':'1'} AS calls,${isHourly?'0':'r.flags'} AS flags,COALESCE(c.partial,0) AS cov,r.project_id=? AS own FROM ${table} r LEFT JOIN thread_cov c ON c.thread_id=r.thread_id WHERE (r.project_id=? OR r.thread_id IN (SELECT value FROM json_each(?))) AND r.${timeColumn}>=? AND r.${timeColumn}<? AND (r.${timeColumn}>? OR (r.${timeColumn}=? AND r.rowid>?)) ORDER BY r.${timeColumn},r.rowid LIMIT 1000`);
    let lastAt=lo,lastId=0;
    for (;;) {
      const rows=stmt.all(projectId,projectId,ids,lastAt,hi,lastAt,lastAt,lastId) as (Row & {rid:number})[];
      for (const row of rows) {
        const cost=price(row); cost.partial ||= !!row.cov || !!(row.flags & RECOVERED); cost.estimated ||= !!(row.flags & ESTIMATED);
        const unit={threadId:row.thread_id,model:row.model,from:row.at,to:isHourly?row.at+HOUR:row.at,hourly:isHourly,cost};
        if (row.own) { units.push(unit); continue; }
        const spans=sessions.get(row.thread_id)!;
        if (!isHourly) { if (spans.some(([a,b])=>a<=row.at && row.at<b)) units.push(unit); }
        else {
          const inside=spans.map(([a,b]): Interval=>[Math.max(a,unit.from),Math.min(b,unit.to)]).filter(([a,b])=>a<b);
          for (const [a,b] of merge(inside)) units.push({...unit,from:a,to:b,cost:fraction(cost,(b-a)/HOUR)});
        }
      }
      if (rows.length<1000) break;
      const last=rows[rows.length-1]!; lastAt=last.at; lastId=last.rid;
      await new Promise<void>(resolve=>setImmediate(resolve));
    }
  }
  const health = sourceHealth(db);
  const failed = SOURCE_IDS.some(id => { const { state } = health(id); return state === 'error' || state === 'degraded'; });
  const reasons = [!backfillProgress(db).done ? 'backfill_incomplete' : '', failed ? 'ingestion_incomplete' : '', o.priceOverridesError ? 'price_overrides_invalid' : ''].filter(Boolean);
  return { units, reasons };
}

export function deliveryTurns(db: Database, ids: string[]) {
  return db.prepare('SELECT thread_id AS threadId,started_at AS startedAt,completed_at AS completedAt FROM turns WHERE thread_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as { threadId: string; startedAt: number; completedAt: number }[];
}
