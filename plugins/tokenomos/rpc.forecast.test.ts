import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { forecastSchema, limitsGetSchema } from './contract.js';
import { registerRpc } from './rpc.js';
import { MIGRATIONS } from './store/schema.js';

const NOW = 1700002400000, H = 3_600_000, D = 24 * H, M = 60_000, S = 1_000, L = 7 * D;
const hostId = 'host_example';
const asPlugin = { experimental_caller: { kind: 'plugin' as const, pluginId: 'example-plugin' } };
const AT = NOW - M;

type Win = { kind: string; id: string; label: string; usedPercent: number; resetsAt: string; model: string | null };
const win = (label: string, kind: string, usedPercent: number, resetsAt: number, model: string | null = null): Win =>
  ({ kind, id: label, label, usedPercent, resetsAt: new Date(resetsAt).toISOString(), model });
/** A weekly window of which `elapsed` of its length had passed when it was read. */
const weekly = (usedPercent: number, elapsed = 0.5) => win('Weekly limit', 'weekly', usedPercent, AT + L * (1 - elapsed));
const five = (usedPercent: number, resetsAt: number) => win('Five-hour limit', 'five-hour', usedPercent, resetsAt);
type Reading = { observedAt: number; windows: Win[] };
type Res = { plugin: string; id: string; providerId: string; reading: Reading; plan?: { id: string; multiplier?: number };
  fresh?: Reading; forcedDelay?: number; collectDelay?: number; fails?: boolean; scope?: unknown };
const source = (plugin: string, providerId: string, reading: Reading, rest: Partial<Res> = {}): Res => ({ plugin, id: `res-${providerId}`, providerId, reading, ...rest });
const claude = (windows: Win[] = [weekly(20)], rest: Partial<Res> = {}) => source('provider-claude-code', 'claude-code', { observedAt: AT, windows }, { plan: { id: 'max', multiplier: 20 }, ...rest });
const codex = (windows: Win[] = [weekly(30, 0.75)], rest: Partial<Res> = {}) => source('provider-codex', 'codex', { observedAt: AT, windows }, { plan: { id: 'pro' }, ...rest });

type State = { discoveryFails: boolean; discoveryDelay: number; listFails: Set<string>; listDelay: number; configDelay: number };
type Forecast = z.infer<typeof forecastSchema>;
let close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of close) await c(); close = []; });

async function world(resources: Res[], o: { sizes?: string; pool?: unknown[]; state?: Partial<State>; outside?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(NOW);
  const state: State = { discoveryFails: false, discoveryDelay: 0, listFails: new Set(), listDelay: 0, configDelay: 0, ...o.state };
  const forced: string[] = [];
  const sleep = (ms: number | undefined) => ms ? new Promise(resolve => setTimeout(resolve, ms)) : undefined;
  const rpc = async ({ pluginId, method, input }: { pluginId: string; method: string; input: { resourceId?: string; refresh?: boolean } }) => {
    if (method === 'status.get') return { accepting: true, routing: { claude: true, codex: true }, parent: null };
    if (method === 'account.list') return o.pool ?? [];
    if (method.endsWith('listResources')) {
      if (state.listFails.has(pluginId)) { await sleep(state.listDelay); throw new Error('list failed'); }
      return { resources: resources.filter(r => r.plugin === pluginId).map(r => ({ id: r.id, providerId: r.providerId, label: r.providerId, accountKey: `acct-${r.providerId}`, scope: r.scope ?? { kind: 'shared' } })) };
    }
    const r = resources.find(x => x.id === input.resourceId && x.plugin === pluginId)!;
    const answer = (reading: Reading) => ({ accountKey: `acct-${r.providerId}`, observedAt: reading.observedAt, usage: { status: 'ok', plan: r.plan, windows: reading.windows } });
    if (input.refresh) {
      forced.push(r.id);
      await sleep(r.forcedDelay);
      if (r.fresh) r.reading = r.fresh;
      return answer(r.reading);
    }
    const { reading, fails } = r;
    await sleep(r.collectDelay);
    if (fails) throw new Error('source unavailable');
    return answer(reading);
  };
  const { bb, harness } = createFakePluginHost({ pluginId: 'tokenomos', sdk: { projects: { list: async () => [] }, system: { config: async () => { await sleep(state.configDelay); return { primaryHostId: hostId }; } },
    plugins: { experimental_discoverRpc: async () => {
      if (state.discoveryFails) { await sleep(state.discoveryDelay); throw new Error('discovery failed'); }
      return [...new Set(resources.map(r => r.plugin))].map(pluginId => ({ pluginId }));
    }, callRpc: rpc } } as never });
  const db = bb.storage.database(); bb.storage.migrate(db, MIGRATIONS);
  const settings = bb.settings.define({ rawRetentionDays: { type: 'number', default: 30, label: 'Raw' }, rollupRetentionDays: { type: 'number', default: 200, label: 'Rollups' }, referenceModel: { type: 'string', default: 'claude-sonnet-5-5', label: 'Reference' }, includeOutsideBb: { type: 'boolean', default: o.outside ?? false, label: 'Outside' }, priceOverrides: { type: 'string', default: '{}', label: 'Overrides' }, planMultipliers: { type: 'string', default: o.sizes ?? 'pro=5', label: 'Sizes' } });
  registerRpc(bb, db, settings);
  close.push(async () => { await harness.lifecycle.dispose(); vi.useRealTimers(); });
  /** Starts a call and lets the fake time of the targeted reads' budget pass. */
  const within = async <T>(call: Promise<T>, ms = 2_000) => { await vi.advanceTimersByTimeAsync(ms); return call; };
  const forecast = async (ms?: number) => within(harness.behavior.callRpc('limits.forecast.v1', {}, asPlugin) as Promise<Forecast>, ms);
  const room = async (ms = 2_000) => (await within(harness.behavior.callRpc('limits.get', { hostId, roomFor: [{ providerId: 'claude-code', modelId: 'claude-sonnet-5-5', familyKey: 'sonnet', route: 'direct' }] }, asPlugin) as Promise<z.infer<typeof limitsGetSchema>>, ms)).roomScores![0]!;
  return { db, harness, state, forced, forecast, room };
}
const known = (f: Forecast) => { expect(f.state).toBe('known'); return f as Extract<Forecast, { state: 'known' }>; };
const at = (ms: number) => vi.setSystemTime(ms);

describe('limits.forecast.v1', () => {
  it('weighs subscriptions by size, each projected to its own reset, over the general weekly windows only', async () => {
    const agy = (windows: Win[]) => source('provider-antigravity', 'antigravity', { observedAt: AT - M, windows });
    const general = win('7d · Gemini Models', 'custom', 45, AT - M + L / 10, 'gemini models');
    const argon = win('7d · Argon', 'custom', 100, AT + L / 2, 'gemini 4 argon');
    const t = await world([claude([weekly(20), five(100, NOW + H), win('Fable', 'weekly', 100, AT + L / 2, 'fable')]), codex(), agy([general, argon])], { sizes: 'pro=5, antigravity=1' });
    const f = known(await t.forecast());
    expect(f.subscriptions.map(s => [s.providerId, s.size, Math.round(s.forecastPercent), s.resetsAt])).toEqual(expect.arrayContaining([
      ['claude-code', 20, 40, AT + L / 2], ['codex', 5, 40, AT + L / 4], ['antigravity', 1, 50, Date.parse(general.resetsAt)],
    ]));
    expect(f.subscriptions).toHaveLength(3);
    expect(f.forecastPercent).toBeCloseTo((20 * 40 + 5 * 40 + 1 * 50) / 26);
    expect(f).toMatchObject({ version: 1, hostId, now: NOW, measuredAt: AT - M });
  });

  it('takes a Claude size from the pool tier when the source reports none', async () => {
    const pooled = source('account-pool', 'claude-code', { observedAt: AT, windows: [weekly(20)] });
    const t = await world([pooled, codex([weekly(60, 0.75)])], { pool: [{ id: pooled.id, provider: 'claude', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' }] });
    const f = known(await t.forecast());
    expect(f.subscriptions.find(s => s.providerId === 'claude-code')!.size).toBe(20);
    expect(f.forecastPercent).toBeCloseTo((20 * 40 + 5 * 80) / 25);
  });

  it('takes a Claude Pro from the pool as size 1, not the size set for another provider\'s Pro', async () => {
    const pooled = source('account-pool', 'claude-code', { observedAt: AT, windows: [weekly(20)] });
    const t = await world([pooled, codex([weekly(60, 0.75)])], { pool: [{ id: pooled.id, provider: 'claude', subscriptionType: 'pro', rateLimitTier: 'default_claude_ai' }] });
    const f = known(await t.forecast());
    expect(f.subscriptions.map(s => [s.providerId, s.size])).toEqual(expect.arrayContaining([['claude-code', 1], ['codex', 5]]));
    expect(f.forecastPercent).toBeCloseTo((1 * 40 + 5 * 80) / 6);
  });

  it('leaves out a login that only other machines report, and takes it on one of them', async () => {
    const reading = { observedAt: NOW - 31 * M, windows: [weekly(30, 0.75)] };
    const on = (id: string) => codex([], { id: `res-${id}`, reading, scope: { kind: 'host', hostId: id, hostName: id }, fresh: { observedAt: NOW, windows: [weekly(30, 0.75)] } });
    const t = await world([claude(), on('host_a'), on('host_b')]);
    expect(known(await t.forecast()).subscriptions.map(s => s.providerId)).toEqual(['claude-code']);
    expect(t.forced).toEqual([]);
    const there = t.harness.behavior.callRpc('limits.forecast.v1', { hostId: 'host_a' }, asPlugin) as Promise<Forecast>;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(known(await there).subscriptions.map(s => s.providerId).sort()).toEqual(['claude-code', 'codex']);
  });

  it('paces the general Gemini bucket by its own recent spend, not by Argon, which has a quota of its own', async () => {
    const general = win('7d · Gemini Models', 'custom', 10, AT + 6 * D, 'gemini models');
    const t = await world([source('provider-antigravity', 'antigravity', { observedAt: AT, windows: [general] })], { sizes: 'antigravity=1', outside: true });
    const add = (model: string, ago: number) => t.db.prepare("INSERT INTO usage_hourly(hour,provider,model,tier,band,project_id,thread_id,output) VALUES (?,'antigravity',?,'standard',0,'proj_a','thr_a',1000)")
      .run(Math.floor((NOW - ago) / H) * H, model);
    add('gemini-4-neon', 3 * H); add('gemini-4-neon', 8 * D);
    for (const s of ['agy-log', 'bb-events']) t.db.prepare("INSERT INTO source_status(source,state) VALUES (?,'ok')").run(s);
    t.db.prepare("INSERT INTO cursor(name,value) VALUES ('backfill-progress',?)").run(JSON.stringify({ done: true }));
    const alone = known(await t.forecast()).forecastPercent;
    const shown = await t.harness.behavior.callRpc('limits.get', {}, asPlugin) as z.infer<typeof limitsGetSchema>;
    expect(shown.accounts[0]!.windows[0]!.forecast.method).toBe('recent-spend');
    add('gemini-4-argon', 2 * H); add('gemini-4-argon', 2 * D); add('gemini-pro-orchestrator-g1-pro', 2 * D);
    expect(known(await t.forecast()).forecastPercent).toBeCloseTo(alone);
  });

  it('keeps one formula across exhaustion', async () => {
    for (const used of [99, 100]) {
      const t = await world([claude([weekly(used)])]);
      expect(known(await t.forecast()).forecastPercent).toBeCloseTo(used * 2);
    }
  });

  it('is unknown while a window that just reset has no replacement, also after a refresh that returns none', async () => {
    const over = codex([win('Weekly limit', 'weekly', 80, NOW + 30 * S)], { fresh: { observedAt: NOW + 30 * S, windows: [] } });
    const t = await world([claude(), over]);
    expect((await t.forecast()).state).toBe('known');
    at(NOW + 31 * S);
    for (let i = 0; i < 2; i++) expect(await t.forecast()).toMatchObject({ state: 'unknown', reasonCode: 'not_fresh', accounts: [{ accountId: 'codex\0acct-codex', label: 'codex' }] });
    expect(t.forced).toEqual(['res-codex']);
  });

  it.each([
    ['not_fresh', () => world([claude(), source('provider-codex', 'codex', { observedAt: NOW - 31 * M, windows: [weekly(30)] })])],
    ['too_early', () => world([claude([weekly(1, 1 / 168)])])],
    ['plan_size_unknown', () => world([claude(), codex()], { sizes: '' })],
    ['plan_size_unknown', () => world([claude(), source('provider-antigravity', 'antigravity', { observedAt: AT, windows: [weekly(30)] })], { sizes: 'antigravity=0' })],
    ['plan_size_unknown', () => world([claude(), codex()], { sizes: `codex=${'9'.repeat(400)}` })],
    ['no_subscriptions', () => world([claude([five(10, NOW + H)])])],
    ['collection_failed', () => world([claude()], { state: { discoveryFails: true } })],
  ] as const)('answers unknown with the reason %s', async (reasonCode, make) => {
    const t = await make();
    expect(await t.forecast()).toMatchObject({ state: 'unknown', reasonCode });
  });

  it('answers collection_failed at cold start when one plugin does not list, though another reports', async () => {
    const t = await world([claude(), codex()], { state: { listFails: new Set(['provider-codex']) } });
    expect(await t.forecast()).toMatchObject({ state: 'unknown', reasonCode: 'collection_failed', accounts: [] });
  });

  it('is unknown once a later collection of a resource fails', async () => {
    const source_ = claude();
    const t = await world([source_]);
    expect((await t.forecast()).state).toBe('known');
    source_.fails = true;
    at(NOW + 61 * S);
    await t.forecast();
    expect(await t.forecast()).toMatchObject({ state: 'unknown', reasonCode: 'not_fresh' });
  });

  it('splits the last seven days of recorded spend by project, to 100% with what belongs to no project', async () => {
    const t = await world([claude(), codex()]);
    const add = (projectId: string, provider: string, ago: number, output: number) => t.db.prepare('INSERT INTO usage_hourly(hour,provider,model,tier,band,project_id,thread_id,output) VALUES (?,?,?,?,0,?,?,?)')
      .run(Math.floor((NOW - ago) / H) * H, provider, 'claude-sonnet-5-5', 'standard', projectId, `thr_${projectId}`, output);
    add('proj_a', 'claude-code', 6 * D, 600);
    add('proj_b', 'codex', 0, 200); // after the oldest reading
    add('~outside', 'codex', D, 100);
    add('', 'claude-code', D, 100);
    add('proj_old', 'claude-code', 8 * D, 1_000);
    add('proj_local', 'local-models', D, 1_000);
    add('proj_later', 'codex', -H, 1_000); // an hour that has not started
    expect(known(await t.forecast()).shares).toEqual({ state: 'unknown', reasonCode: 'backfill_running' });
    t.db.prepare("INSERT INTO cursor(name,value) VALUES ('backfill-progress',?)").run(JSON.stringify({ done: true }));
    const shares = known(await t.forecast()).shares;
    expect(shares).toMatchObject({ state: 'known', partial: true, period: { from: Math.floor((Date.now() - 2 * S - L) / H) * H } });
    if (shares.state !== 'known') return;
    expect(shares.projects.map(p => [p.projectId, Math.round(p.percent)])).toEqual([['proj_a', 60], ['proj_b', 20]]);
    expect(shares.projects.reduce((n, p) => n + p.percent, shares.outsidePercent)).toBeCloseTo(100);
    t.db.prepare('DELETE FROM usage_hourly').run();
    expect(known(await t.forecast()).shares).toEqual({ state: 'unknown', reasonCode: 'no_spend' });
  });

  /** The first hour of the last seven days: the usual shares end right before it. */
  const WEEK = Math.floor((NOW - L) / H) * H;
  async function spent() {
    const t = await world([claude(), codex()]);
    const add = (projectId: string, hour: number, output: number, provider = 'claude-code') =>
      t.db.prepare('INSERT INTO usage_hourly(hour,provider,model,tier,band,project_id,thread_id,output) VALUES (?,?,?,?,0,?,?,?)')
        .run(hour, provider, 'claude-sonnet-5-5', 'standard', projectId, `thr_${projectId}`, output);
    t.db.prepare("INSERT INTO cursor(name,value) VALUES ('backfill-progress',?)").run(JSON.stringify({ done: true }));
    const usual = async () => known(await t.forecast()).usualShares;
    return { ...t, add, usual };
  }
  const percents = (s: Extract<Forecast, { state: 'known' }>['usualShares']) => {
    if (s.state !== 'known') throw new Error(s.reasonCode);
    expect(s.projects.reduce((n, p) => n + p.percent, s.outsidePercent)).toBeCloseTo(100);
    return { projects: s.projects.map(p => [p.projectId, Math.round(p.percent)]), outside: Math.round(s.outsidePercent) };
  };

  it('takes the usual shares from the whole spend of the 28 days before the last seven, and from nothing else', async () => {
    const t = await spent();
    t.add('proj_a', WEEK - 28 * D, 600); // the first hour of the period
    t.add('proj_b', WEEK - H, 300, 'codex'); // the last one
    t.add('~outside', WEEK - 10 * D, 100);
    t.add('proj_old', WEEK - 28 * D - H, 5_000);
    t.add('proj_week', WEEK, 5_000);
    t.add('proj_local', WEEK - D, 5_000, 'local-models');
    const usual = await t.usual();
    expect(usual).toMatchObject({ state: 'known', partial: true, period: { from: WEEK - 28 * D, to: WEEK } });
    // Each of the three took all of its own day, so a mean of daily shares would give a third each.
    expect(percents(usual)).toEqual({ projects: [['proj_a', 60], ['proj_b', 30]], outside: 10 });
  });

  it('takes a shorter history as it is, from its first hour', async () => {
    const t = await spent();
    t.add('proj_a', WEEK - 3 * D, 100);
    t.add('proj_b', WEEK - D, 300);
    t.add('proj_week', WEEK, 5_000);
    const usual = await t.usual();
    expect(usual).toMatchObject({ state: 'known', period: { from: WEEK - 3 * D, to: WEEK } });
    expect(percents(usual)).toEqual({ projects: [['proj_b', 75], ['proj_a', 25]], outside: 0 });
  });

  it('leaves the usual shares unknown, with the reason, when there is nothing to take them from', async () => {
    const t = await spent();
    const unknown = (reasonCode: string) => ({ state: 'unknown', reasonCode });
    expect(await t.usual()).toEqual(unknown('no_history'));
    t.add('proj_week', WEEK, 100);
    expect(await t.usual()).toEqual(unknown('no_history'));
    t.add('proj_old', WEEK - 29 * D, 100); // history, but no spend in the period
    expect(await t.usual()).toEqual(unknown('no_spend'));
    t.db.prepare("DELETE FROM cursor WHERE name='backfill-progress'").run();
    expect(await t.usual()).toEqual(unknown('backfill_running'));
  });
});

describe('a failed collection stays failed', () => {
  const failures = {
    'resource': (r: Res) => { r.fails = true; r.collectDelay = 500; },
    'resource list': (r: Res, s: State) => { s.listFails.add(r.plugin); s.listDelay = 500; },
    'discovery': (_: Res, s: State) => { s.discoveryFails = true; s.discoveryDelay = 500; },
  };
  const cases = Object.keys(failures).flatMap(kind => ['before', 'after'].map(when => [kind, when] as const));
  it.each(cases)('after a failed %s, a targeted read resolving %s the collection lands gives no readiness', async (kind, when) => {
    const res = claude([weekly(20), five(20, NOW + 30 * S)], { fresh: { observedAt: NOW + 30 * S, windows: [weekly(20), five(0, NOW + 30 * S + 5 * H)] } });
    const t = await world([res]);
    expect(await t.room()).toMatchObject({ state: 'known' });
    at(NOW + 61 * S);
    failures[kind as keyof typeof failures](res, t.state);
    if (when === 'after') res.forcedDelay = 1_000;
    await t.room(); // starts the failing collection and the targeted read
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.forced).toEqual(['res-claude-code']);
    expect(await t.room()).toMatchObject({ state: 'unknown' });
    expect(await t.forecast()).toMatchObject({ state: 'unknown', reasonCode: kind === 'resource' ? 'not_fresh' : 'collection_failed' });
  });

  it.each(['resource', 'resource list'] as const)('after a failed %s, a targeted read resolving while the collection is landing is not carried over', async kind => {
    const res = claude([weekly(20), five(20, NOW + 30 * S)], { fresh: { observedAt: NOW + 30 * S, windows: [weekly(20), five(0, NOW + 30 * S + 5 * H)] } });
    const t = await world([res]);
    await t.room();
    at(NOW + 61 * S);
    // The collection has its result at 100 ms, the targeted read answers at 200 ms, and both land at 500 ms.
    failures[kind](res, t.state);
    res.collectDelay &&= 100; t.state.listDelay &&= 100;
    t.state.configDelay = 500; res.forcedDelay = 200;
    await t.room();
    expect(t.forced).toEqual(['res-claude-code']);
    expect(await t.room()).toMatchObject({ state: 'unknown' });
  });

  it.each([['resource list', 'after'], ['resource list', 'while'], ['discovery', 'after']] as const)(
    'keeps the last accepted reading through a later failure when a targeted read resolves %s a failed %s', async (kind, when) => {
      const res = claude([weekly(20), five(20, NOW + 30 * S)], { fresh: { observedAt: NOW + 30 * S, windows: [weekly(72), five(0, NOW + 30 * S + 5 * H)] } });
      const t = await world([res]);
      const shown = async () => (await t.harness.behavior.callRpc('limits.get', { hostId }, asPlugin) as z.infer<typeof limitsGetSchema>).accounts[0]!;
      await t.room();
      at(NOW + 61 * S);
      failures[kind](res, t.state);
      // 'while': the collection has its result at 100 ms, the read answers at 200 ms, and it lands at 500 ms.
      if (when === 'while') { t.state.listDelay = 100; t.state.configDelay = 500; }
      res.forcedDelay = when === 'while' ? 200 : 1_000;
      await t.room();
      expect(t.forced).toEqual(['res-claude-code']);
      t.state.discoveryFails = false; t.state.configDelay = 0; t.state.listFails.add(res.plugin);
      at(NOW + 130 * S);
      await shown(); // starts the next collection, in which the list fails
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await shown()).toMatchObject({ stale: true, message: 'not reported' });
      expect((await shown()).windows.find(w => w.kind === 'weekly')!.usedPercent).toBe(20);
    });

  it('takes readings again once a collection succeeds', async () => {
    const t = await world([claude()]);
    t.state.listFails.add('provider-claude-code');
    expect(await t.forecast()).toMatchObject({ reasonCode: 'collection_failed' });
    t.state.listFails.clear();
    at(NOW + 61 * S);
    await t.forecast();
    expect((await t.forecast()).state).toBe('known');
  });
});

describe('a window past its reset', () => {
  const reset = NOW + 2 * M;
  it.each([['before', reset - 10 * S], ['after', reset + 10 * S]])('asks for a newer reading when it was left out just %s the reset', async (_, omitted) => {
    const res = claude([weekly(20), five(20, reset)], { fresh: { observedAt: reset + 20 * S, windows: [weekly(20), five(0, reset + 5 * H)] } });
    const t = await world([res]);
    await t.room();
    res.reading = { observedAt: omitted, windows: [weekly(20)] };
    at(omitted);
    await t.harness.behavior.callRpc('limits.get', {}, asPlugin); // starts the collection that leaves the window out
    await vi.advanceTimersByTimeAsync(10);
    expect(t.forced).toEqual([]);
    at(reset + 20 * S);
    expect(await t.room(100)).toMatchObject({ state: 'known', observedAt: reset + 20 * S });
    expect(t.forced).toEqual(['res-claude-code']);
  });
});
