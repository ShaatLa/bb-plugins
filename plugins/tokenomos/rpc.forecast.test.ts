import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { forecastSchema, limitsGetSchema, limitsSchema } from './contract.js';
import { registerRpc } from './rpc.js';
import { MIGRATIONS } from './store/schema.js';
import { createStore } from './store/write.js';
import { recordStatements } from './store/statements.js';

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
  fresh?: Reading; forcedDelay?: number; collectDelay?: number; fails?: boolean; scope?: unknown; account?: string };
const source = (plugin: string, providerId: string, reading: Reading, rest: Partial<Res> = {}): Res => ({ plugin, id: `res-${providerId}`, providerId, reading, ...rest });
const claude = (windows: Win[] = [weekly(20)], rest: Partial<Res> = {}) => source('provider-claude-code', 'claude-code', { observedAt: AT, windows }, { plan: { id: 'max', multiplier: 20 }, ...rest });
const codex = (windows: Win[] = [weekly(30, 0.75)], rest: Partial<Res> = {}) => source('provider-codex', 'codex', { observedAt: AT, windows }, { plan: { id: 'pro' }, ...rest });

type State = { discoveryFails: boolean; discoveryDelay: number; listFails: Set<string>; listDelay: number; configDelay: number; settingsDelay: number };
type Forecast = z.infer<typeof forecastSchema>;
let close: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of close) await c(); close = []; });

async function world(resources: Res[], o: { sizes?: string; pool?: unknown[]; state?: Partial<State>; outside?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(NOW);
  const state: State = { discoveryFails: false, discoveryDelay: 0, listFails: new Set(), listDelay: 0, configDelay: 0, settingsDelay: 0, ...o.state };
  const forced: string[] = [];
  const sleep = (ms: number | undefined) => ms ? new Promise(resolve => setTimeout(resolve, ms)) : undefined;
  const rpc = async ({ pluginId, method, input }: { pluginId: string; method: string; input: { resourceId?: string; refresh?: boolean } }) => {
    if (method === 'status.get') return { accepting: true, routing: { claude: true, codex: true }, parent: null };
    if (method === 'account.list') return o.pool ?? [];
    if (method.endsWith('listResources')) {
      if (state.listFails.has(pluginId)) { await sleep(state.listDelay); throw new Error('list failed'); }
      return { resources: resources.filter(r => r.plugin === pluginId).map(r => ({ id: r.id, providerId: r.providerId, label: r.providerId, accountKey: r.account ?? `acct-${r.providerId}`, scope: r.scope ?? { kind: 'shared' } })) };
    }
    const r = resources.find(x => x.id === input.resourceId && x.plugin === pluginId)!;
    const answer = (reading: Reading) => ({ accountKey: r.account ?? `acct-${r.providerId}`, observedAt: reading.observedAt, usage: { status: 'ok', plan: r.plan, windows: reading.windows } });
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
  const settings = bb.settings.define({ rawRetentionDays: { type: 'number', default: 30, label: 'Raw' }, referenceModel: { type: 'string', default: 'claude-sonnet-5-5', label: 'Reference' }, includeOutsideBb: { type: 'boolean', default: o.outside ?? false, label: 'Outside' }, priceOverrides: { type: 'string', default: '{}', label: 'Overrides' }, planMultipliers: { type: 'string', default: o.sizes ?? 'pro=5', label: 'Sizes' } });
  const get = settings.get.bind(settings);
  settings.get = async () => { await sleep(state.settingsDelay); return get(); };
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

describe('waiting for a collection already running', () => {
  /** Two subscriptions, the second left stale by a failed read, whose next collection is a minute due. */
  async function stale() {
    const second = source('provider-antigravity', 'antigravity', { observedAt: AT, windows: [weekly(30)] });
    const t = await world([claude(), second], { sizes: 'pro=5, antigravity=1' });
    known(await t.forecast());
    second.fails = true;
    at(NOW + 61 * S);
    await t.forecast();
    expect(await t.forecast()).toMatchObject({ reasonCode: 'not_fresh' });
    second.fails = false;
    at(NOW + 130 * S);
    return { ...t, second };
  }
  /** The answer of a call and the fake time it took. */
  async function timed<T>(call: () => Promise<unknown>) {
    const begun = Date.now();
    const done = call().then(value => ({ value: value as T, ms: Date.now() - begun }));
    await vi.advanceTimersByTimeAsync(10_000);
    return done;
  }
  const call = (t: Awaited<ReturnType<typeof world>>, method: string, input: object) => () => t.harness.behavior.callRpc(method, input, asPlugin);
  const antigravity = { providerId: 'antigravity', modelId: 'gemini-4-neon', familyKey: 'neon' };

  it('answers the forecast once a read of 7 s replaces the stale reading', async () => {
    const t = await stale();
    t.second.collectDelay = 7 * S;
    const { value, ms } = await timed<Forecast>(call(t, 'limits.forecast.v1', {}));
    expect(known(value).subscriptions).toHaveLength(2);
    expect(ms).toBe(7 * S);
  });

  it.each([['fails', true, 5 * S, 5_100], ['takes longer than the budget', false, 12 * S, 9 * S]])(
    'is not_fresh, naming the subscription, when the read %s', async (_, fails, collectDelay, latest) => {
      const t = await stale();
      Object.assign(t.second, { fails, collectDelay });
      t.state.settingsDelay = 100; // the work after the wait counts too
      const { value, ms } = await timed<Forecast>(call(t, 'limits.forecast.v1', {}));
      expect(value).toMatchObject({ state: 'unknown', reasonCode: 'not_fresh', accounts: [{ accountId: 'antigravity\0acct-antigravity', label: 'antigravity' }] });
      expect(ms).toBeLessThanOrEqual(latest);
    });

  it('answers the forecast at once while fresh readings are collected again', async () => {
    const res = claude();
    const t = await world([res]);
    known(await t.forecast());
    res.collectDelay = 7 * S;
    at(NOW + 61 * S);
    const { value, ms } = await timed<Forecast>(() => t.harness.behavior.callRpc('limits.forecast.v1', {}, asPlugin));
    known(value);
    expect(ms).toBe(0);
  });

  it.each([
    ['limits.room.v2', { hostId, candidates: [antigravity] }],
    ['limits.preferred.v1', {}],
    ['limits.get', { hostId, roomFor: [{ ...antigravity, route: 'direct' }] }],
  ] as const)('keeps the 2 s budget of %s', async (method, input) => {
    const old = { observedAt: NOW - 31 * M, windows: [win('7d · Gemini Models', 'custom', 30, AT + L / 2, 'gemini models')] };
    const t = await world([source('provider-antigravity', 'antigravity', old, { forcedDelay: 7 * S })], { sizes: 'antigravity=1' });
    await t.harness.behavior.callRpc('limits.get', {}, asPlugin); // a first collection, with nothing to wait for
    expect((await timed(call(t, method, input))).ms).toBe(2 * S);
    expect(t.forced).toEqual(['res-antigravity']);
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

describe('plan size alert', () => {
  const agy = (rest: Partial<Res> = {}) => source('provider-antigravity', 'antigravity', { observedAt: AT, windows: [] }, rest);
  /** $10 per million output tokens, so a week's spend and percent give the price of 1% by eye. */
  const RATES = JSON.stringify({ 'gemini-4-neon': { output: 10 }, 'gemini-4-argon': { output: 10 } });

  async function watch(resources: Res[], o: { sizes?: string } = {}) {
    const t = await world(resources, { sizes: o.sizes ?? 'antigravity=1' });
    const within = async <T>(call: Promise<T>) => { await vi.advanceTimersByTimeAsync(2_000); return call; };
    const set = (key: string, value: string) => within(t.harness.behavior.callRpc('config.set', { key, value }));
    await set('priceOverrides', RATES);
    for (const s of ['agy-log', 'bb-events']) t.db.prepare("INSERT INTO source_status(source,state) VALUES (?,'ok')").run(s);
    t.db.prepare("INSERT INTO cursor(name,value) VALUES ('backfill-progress',?)").run(JSON.stringify({ done: true }));
    const spend = (usd: number, at_: number, model = 'gemini-4-neon') => t.db.prepare("INSERT INTO usage_hourly(hour,provider,model,tier,band,project_id,thread_id,output) VALUES (?,'antigravity',?,'standard',0,?,'thr_a',?) ON CONFLICT DO UPDATE SET output=output+excluded.output")
      .run(Math.floor(at_ / H) * H, model, `proj_${at_}`, usd * 100_000);
    spend(1, NOW - 3 * L); // a week of history at least
    const read = async () => (await within(t.harness.behavior.callRpc('limits', {}) as Promise<z.infer<typeof limitsSchema>>)).accounts;
    /** Reads week `n` from now: `used` percent of the general window, `usd` spent in it. */
    const week = async (n: number, used: number, usd: number, extra: Win[] = []) => {
      const now = NOW + n * L;
      at(now);
      for (const r of resources) r.reading = { observedAt: Date.now(), windows: [win('7d · Gemini Models', 'custom', used, now + L / 2, 'gemini models'), ...extra] };
      if (usd) spend(usd, now - 3 * H);
      await read(); // a minute-old snapshot starts the next collection
      return read();
    };
    const alert = async (...args: Parameters<typeof week>) => (await week(...args))[0]!.sizeAlert;
    const accept = () => within(t.harness.behavior.callRpc('plan.accept', { providerId: 'antigravity' }));
    const stored = () => JSON.parse((t.db.prepare("SELECT value FROM cursor WHERE name='plan-price'").get() as { value: string }).value).antigravity;
    return { ...t, set, spend, read, week, alert, accept, stored };
  }

  it.each([['rose', 80, 4], ['fell', 25, 1.25]] as const)('flags a price of 1%% that %s over three times at the same size, until the size changes', async (_, usd, price) => {
    const t = await watch([agy()]);
    const first = usd === 80 ? 10 : 80;
    expect(await t.alert(0, 20, first)).toBeNull(); // no history yet
    const changed = { kind: 'changed', price, baseline: first / 20, size: 1 };
    expect(await t.alert(1, 20, usd)).toEqual(changed);
    expect(await t.alert(2, 20, usd)).toEqual(changed);
    expect(await t.alert(5, 1, 0)).toEqual(changed);
    await t.set('planMultipliers', 'antigravity=20');
    expect((await t.read())[0]!.sizeAlert).toBeNull();
    expect(await t.alert(6, 20, usd)).toBeNull();
  });

  it('takes the accepted price as the usual one, also when it is accepted below the sampling floor', async () => {
    const t = await watch([agy()]);
    await t.week(0, 20, 20);
    expect(await t.alert(1, 20, 80)).toMatchObject({ kind: 'changed' });
    expect(await t.alert(2, 1, 0)).toMatchObject({ kind: 'changed' });
    await t.accept();
    expect((await t.read())[0]!.sizeAlert).toBeNull();
    expect(t.stored().weeks.map((w: { price: number }) => w.price)).toEqual([4]);
    expect(await t.alert(3, 20, 80)).toBeNull();
    expect(await t.alert(4, 20, 20)).toMatchObject({ kind: 'changed', price: 1, baseline: 4 });
  });

  it.each([['under 3% is used', 2, 50], ['under $10 is spent', 20, 8]] as const)('compares nothing while %s', async (_, used, usd) => {
    const t = await watch([agy()]);
    await t.week(0, 20, 20);
    expect(await t.alert(1, used, usd)).toBeNull();
    expect(t.stored().weeks).toHaveLength(1);
  });

  it.each([['different resets', 0, 20], ['the same reset and a different percent', 0, 30]] as const)(
    'keeps no price for two subscriptions with %s, one login on each of two machines', async (name, _, otherUsed) => {
      const on = (id: string, account: string) => agy({ id: `res-${id}`, account, scope: { kind: 'host', hostId: id, hostName: id } });
      const resources = [on(hostId, 'acct-one'), on('host_other', 'acct-two')];
      const t = await watch(resources);
      for (const [n, usd] of [[0, 20], [1, 80]] as const) {
        const now = NOW + n * L;
        at(now);
        const reading = (used: number, reset: number) => ({ observedAt: now, windows: [win('7d · Gemini Models', 'custom', used, reset, 'gemini models')] });
        resources[0]!.reading = reading(20, now + L / 2);
        resources[1]!.reading = reading(otherUsed, now + L / 2 + (name === 'different resets' ? H : 0));
        t.spend(usd, now - 3 * H);
        await t.read();
        expect((await t.read()).map(a => a.sizeAlert)).toEqual([null]);
      }
      expect(t.stored().weeks).toEqual([]);
    });

  it('keeps the price of one subscription that two machines report the same', async () => {
    const on = (id: string) => agy({ id: `res-${id}`, account: `acct-${id}`, scope: { kind: 'host', hostId: id, hostName: id } });
    const t = await watch([on(hostId), on('host_other')]);
    await t.week(0, 20, 20);
    expect(await t.alert(1, 20, 80)).toMatchObject({ kind: 'changed' });
  });

  it.each(['returns no window for over a day', 'fails to read for over a day', 'is no longer listed'] as const)(
    'keeps no price while a second subscription that spent in this week %s', async (how) => {
      const on = (id: string) => agy({ id: `res-${id}`, account: `acct-${id}`, scope: { kind: 'host', hostId: id, hostName: id } });
      const resources = [on(hostId), on('host_other')];
      const t = await watch(resources);
      await t.week(0, 20, 20);
      const reading = (used: number, reset: number) => ({ observedAt: Date.now(), windows: [win('7d · Gemini Models', 'custom', used, reset, 'gemini models')] });
      const read = async () => { await t.read(); return (await t.read())[0]!.sizeAlert; };
      // The second spends $60 and its window resets; two days later it still has not come back.
      at(NOW + L - 2 * H);
      resources[0]!.reading = reading(20, NOW + 1.5 * L);
      resources[1]!.reading = reading(60, NOW + L - H);
      t.spend(60, Date.now());
      await read();
      at(NOW + L + 48 * H);
      resources[0]!.reading = reading(20, NOW + 1.5 * L);
      if (how === 'fails to read for over a day') resources[1]!.fails = true;
      else if (how === 'is no longer listed') resources.splice(1);
      else resources[1]!.reading = { observedAt: Date.now(), windows: [] };
      t.spend(20, Date.now() - 3 * H);
      expect(await read()).toBeNull();
      expect(t.stored().weeks).toHaveLength(1);
      if (how !== 'is no longer listed') return;
      // Once the spent week is behind, the one left is priced again.
      expect(await t.alert(2, 20, 20)).toBeNull();
      expect(t.stored().weeks.map((w: { price: number }) => w.price)).toEqual([1, 1]);
    });

  it.each(['reads live', 'has no live reading'] as const)(
    'shows no changed price once a second login appears, and keeps it for the first, which then %s', async (how) => {
      const first = agy(), resources = [first];
      const t = await watch(resources);
      await t.week(0, 20, 20);
      const changed = await t.alert(1, 20, 80);
      expect(changed).toMatchObject({ kind: 'changed', price: 4, baseline: 1 });
      const reading = (used: number, reset: number) => ({ observedAt: Date.now(), windows: [win('7d · Gemini Models', 'custom', used, reset, 'gemini models')] });
      const read = async () => { await t.read(); return (await t.read()).map(a => a.sizeAlert); };
      // Alone, it keeps the warning through a failed read.
      at(NOW + L + H);
      first.fails = true;
      expect(await read()).toEqual([changed]);
      first.fails = false;
      at(NOW + L + 2 * H);
      first.reading = reading(20, NOW + 1.5 * L);
      resources.push(agy({ id: 'res-second', account: 'acct-second', plan: { id: 'big', multiplier: 5 }, reading: reading(60, NOW + 1.7 * L) }));
      expect(await read()).toEqual([null, null]);
      if (how === 'has no live reading') {
        at(NOW + L + 48 * H);
        first.fails = true;
        resources[1]!.reading = reading(60, NOW + 1.7 * L);
        expect(await read()).toEqual([null, null]);
      }
      expect(t.stored().flagged).toEqual({ price: 4, baseline: 1 });
      // The second is gone and its week is behind.
      resources.splice(1);
      first.fails = false;
      expect(await t.alert(3, 20, 20)).toEqual(changed);
    });

  it('counts the general Gemini window and its spend, not Argon', async () => {
    const t = await watch([agy()]);
    const argon = (n: number) => [win('7d · Argon', 'custom', 50, NOW + n * L + L / 4, 'gemini 4 argon')];
    await t.week(0, 20, 20, argon(0));
    t.spend(500, NOW + L - 3 * H, 'gemini-4-argon');
    expect(await t.alert(1, 20, 20, argon(1))).toBeNull();
    expect(t.stored().weeks.map((w: { price: number }) => w.price)).toEqual([1, 1]);
  });

  it('compares nothing across a change of prices, keeps a warning through it and accepts only a price counted anew', async () => {
    const t = await watch([agy()]);
    const dearer = JSON.stringify({ 'gemini-4-neon': { output: 100 } });
    await t.week(0, 20, 20);
    await t.set('priceOverrides', dearer);
    expect(await t.alert(1, 20, 20)).toBeNull();
    expect(await t.alert(2, 20, 80)).toMatchObject({ kind: 'changed', price: 40, baseline: 10 });
    await t.set('priceOverrides', RATES);
    // Under the sampling floor: the warning stays, and there is no price under the new rates to accept.
    expect(await t.alert(3, 1, 0)).toEqual({ kind: 'changed', price: 40, baseline: 10, size: 1 });
    expect(t.stored().weeks).toEqual([]);
    await t.accept();
    expect(t.stored().weeks).toEqual([]);
    expect(await t.alert(4, 20, 20)).toBeNull();
    expect(t.stored().weeks.map((w: { price: number }) => w.price)).toEqual([1]);
  });

  it('flags a size that is neither reported nor set, until it is set', async () => {
    const t = await watch([agy()], { sizes: '' });
    expect(await t.alert(0, 20, 20)).toEqual({ kind: 'unset', fallback: false });
    await t.set('planMultipliers', 'antigravity=1');
    expect((await t.read())[0]!.sizeAlert).toBeNull();
  });

  it('flags a new Codex tier even when a size for the whole provider stands in, and never a reported size', async () => {
    const tier = codex();
    const t = await world([claude(), tier], { sizes: 'pro=5, codex=5' });
    const read = async () => {
      const call = t.harness.behavior.callRpc('limits', {}) as Promise<z.infer<typeof limitsSchema>>;
      await vi.advanceTimersByTimeAsync(2_000);
      return Object.fromEntries((await call).accounts.map(a => [a.providerId, a.sizeAlert]));
    };
    expect(await read()).toEqual({ 'claude-code': null, codex: null });
    tier.plan = { id: 'plus' };
    at(NOW + 61 * S);
    await read();
    expect(await read()).toEqual({ 'claude-code': null, codex: { kind: 'unset', fallback: true } });
  });

  it('says nothing, and records nothing, about another machine', async () => {
    const t = await watch([agy()], { sizes: '' });
    const call = t.harness.behavior.callRpc('limits.get', { hostId: 'host_other' });
    await vi.advanceTimersByTimeAsync(2_000);
    await call;
    expect(t.db.prepare("SELECT 1 FROM cursor WHERE name='plan-price'").get()).toBeUndefined();
  });
});

describe('limit windows that share reads', () => {
  const spend = (db: Parameters<typeof createStore>[0], key: string, model: string) => createStore(db).applyRows([{ key, ts: NOW - 2 * H, threadId: 'a', projectId: 'p', provider: 'claude-code', model, tier: 'standard', tierRaw: '', promptTokens: 0, band: 0, conv: '', freshIn: 1_000_000, cacheRead: 0, cacheWriteShort: 0, cacheWriteLong: 0, output: 0, reasoning: 0, turnId: null, source: 'claude-file', flags: 0 }]);
  type Limits = { accounts: { windows: { usage: { heavy: { calls: number }; other: { calls: number }; recentUsdPerHour?: number } }[] }[] };
  const calls = (r: Limits) => r.accounts[0]!.windows.map(w => w.usage.heavy.calls + w.usage.other.calls);
  const fable = (usedPercent: number, elapsed: number) => ({ ...weekly(usedPercent, elapsed), id: 'fable', label: 'Fable', model: 'Fable' });

  it.each([['the same', 0.5, 2, 1], ['different', 0.25, 3, 1]] as const)('reads windows with %s bounds and shows new spend on the next call', async (_, elapsed, groupings, checks) => {
    const { db, harness } = await world([claude([weekly(20), fable(10, elapsed)])], { outside: true });
    spend(db, 'opus', 'claude-opus-5-5'); spend(db, 'fable', 'claude-fable-5-2');
    const limits = () => harness.behavior.callRpc('limits', {}) as Promise<Limits>;
    await limits();
    const recorded = recordStatements(db), before = await limits();
    recorded.stop();
    expect(recorded.sql.filter(q => q.includes('FROM usage_hourly WHERE provider=?') && q.includes('GROUP BY'))).toHaveLength(groupings);
    expect(recorded.sql.filter(q => q.startsWith('SELECT MIN(hour) h'))).toHaveLength(checks);
    expect(calls(before)).toEqual([2, 1]);
    expect(before.accounts[0]!.windows[1]!.usage.recentUsdPerHour).toBeLessThan(before.accounts[0]!.windows[0]!.usage.recentUsdPerHour!);
    spend(db, 'later', 'claude-fable-5-2');
    expect(calls(await limits())).toEqual([3, 2]);
  });
});
