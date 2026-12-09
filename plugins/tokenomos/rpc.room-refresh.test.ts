import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import type { limitsGetSchema } from './contract.js';
import { registerRpc } from './rpc.js';
import { MIGRATIONS } from './store/schema.js';

// A room query that finds a stale or just-reset reading gets one bounded, shared chance at a newer one.
const NOW = 1700002400000, H = 3_600_000, M = 60_000, S = 1_000, L = 7 * 24 * H;
const hostId = 'host_example';
const asPlugin = { experimental_caller: { kind: 'plugin' as const, pluginId: 'example-plugin' } };
const claude = { providerId: 'claude-code', modelId: 'claude-sonnet-5-5', familyKey: 'sonnet' };
const codex = { providerId: 'codex', modelId: 'gpt-6.2-sol', familyKey: 'sol' };
const direct = { ...claude, route: 'direct' as const }, pooled = { ...claude, route: 'pooled' as const };
const codexDirect = { ...codex, route: 'direct' as const };

type Win = { kind: string; id: string; label: string; usedPercent: number; resetsAt: string; model: null };
const weekly = (usedPercent: number, resetsAt = NOW + L / 2): Win => ({ kind: 'weekly', id: 'weekly', label: 'Weekly limit', usedPercent, resetsAt: new Date(resetsAt).toISOString(), model: null });
const five = (usedPercent: number, resetsAt: number): Win => ({ kind: 'five-hour', id: 'five', label: 'Five-hour limit', usedPercent, resetsAt: new Date(resetsAt).toISOString(), model: null });
type Reading = { observedAt: number; windows: Win[] };
type Res = { plugin: string; id: string; providerId: string; key: string | null; reading: Reading; scope?: unknown;
  /** The account a `refresh: true` read reports, when it is not the one the resource reported before. */
  freshKey?: string;
  /** What a `refresh: true` read finds, once it has run; without it the source answers what it already had. */
  fresh?: Reading; forcedDelay?: number; collectDelay?: number; fails?: boolean };
const provider = (id: string, reading: Reading, rest: Partial<Res> = {}): Res => ({ plugin: 'provider-claude-code', id, providerId: 'claude-code', key: `acct-${id}`, reading, ...rest });
const codexSource = (reading: Reading, rest: Partial<Res> = {}): Res => ({ plugin: 'provider-codex', id: 'cx-1', providerId: 'codex', key: 'acct-cx', reading, ...rest });
const poolSource = (id: string, reading: Reading, rest: Partial<Res> = {}): Res => ({ plugin: 'account-pool', id, providerId: 'claude-code', key: `acct-${id}`, reading, ...rest });
const poolRow = (id: string) => ({ id, provider: 'claude', kind: 'oauth', enabled: true, status: 'ready', heldUntil: null, usageRestriction: null });
const idle = (): Reading => ({ observedAt: NOW - M, windows: [weekly(50)] });

type Limits = z.infer<typeof limitsGetSchema>;
type World = { reads: { id: string; refresh: boolean }[]; get: (roomFor?: (typeof direct | typeof pooled)[]) => Promise<Limits>; forced: () => string[]; close: () => Promise<void> };
let open: World[] = [];
afterEach(async () => { for (const t of open) await t.close(); open = []; });

async function world(resources: Res[], o: { pool?: unknown[]; seed?: (db: { prepare(sql: string): { run(...a: unknown[]): unknown } }) => void } = {}): Promise<World> {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(NOW);
  const reads: { id: string; refresh: boolean }[] = [];
  const sleep = (ms: number | undefined) => ms ? new Promise(resolve => setTimeout(resolve, ms)) : undefined;
  const rpc = async ({ pluginId, method, input }: { pluginId: string; method: string; input: { resourceId?: string; refresh?: boolean } }) => {
    if (method === 'status.get') return { accepting: true, routing: { claude: true, codex: true }, parent: null };
    if (method === 'account.list') return o.pool ?? [];
    if (method.endsWith('listResources')) return { resources: resources.filter(r => r.plugin === pluginId).map(r => ({ id: r.id, providerId: r.providerId, label: r.providerId, accountKey: r.key, scope: r.scope ?? { kind: 'shared' } })) };
    const r = resources.find(x => x.id === input.resourceId && x.plugin === pluginId)!;
    reads.push({ id: r.id, refresh: !!input.refresh });
    if (input.refresh) {
      await sleep(r.forcedDelay);
      if (r.fails) throw new Error('source unavailable');
      if (r.fresh) r.reading = r.fresh;
      return { accountKey: r.freshKey ?? r.key, observedAt: r.reading.observedAt, usage: { status: 'ok', planLabel: 'Max 5x', windows: r.reading.windows } };
    }
    const { reading } = r; // an ordinary collection answers with what the source held when it asked
    await sleep(r.collectDelay);
    return { accountKey: r.key, observedAt: reading.observedAt, usage: { status: 'ok', planLabel: 'Max 5x', windows: reading.windows } };
  };
  const { bb, harness } = createFakePluginHost({ pluginId: 'tokenomos', sdk: { projects: { list: async () => [] }, system: { config: async () => ({ primaryHostId: hostId }) },
    plugins: { experimental_discoverRpc: async () => [...new Set(resources.map(r => r.plugin))].map(pluginId => ({ pluginId })), callRpc: rpc } } as never });
  const db = bb.storage.database(); bb.storage.migrate(db, MIGRATIONS);
  o.seed?.(db);
  const settings = bb.settings.define({ rawRetentionDays: { type: 'number', default: 30, label: 'Raw' }, rollupRetentionDays: { type: 'number', default: 200, label: 'Rollups' }, referenceModel: { type: 'string', default: 'claude-sonnet-5-5', label: 'Reference' }, includeOutsideBb: { type: 'boolean', default: false, label: 'Outside' }, priceOverrides: { type: 'string', default: '{}', label: 'Overrides' } });
  registerRpc(bb, db, settings);
  const get = async (roomFor?: (typeof direct | typeof pooled)[]) => await harness.behavior.callRpc('limits.get', { hostId, ...roomFor && { roomFor } }, asPlugin) as Limits;
  const t: World = { reads, get, forced: () => reads.filter(r => r.refresh).map(r => r.id), close: async () => { await harness.lifecycle.dispose(); vi.useRealTimers(); } };
  open.push(t);
  return t;
}
const at = (ms: number) => vi.setSystemTime(ms);
/** Starts a call and lets `ms` of fake time pass, returning the call's result. */
async function within<T>(call: Promise<T>, ms: number) { await vi.advanceTimersByTimeAsync(ms); return call; }

describe('limits.get roomFor waits for a newer reading', () => {
  it('rereads a window that reset within the minute since the last collection, and only that resource', async () => {
    const reset = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
      { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(0, NOW + 30 * S + 5 * H)] } });
    const other = codexSource(idle());
    const t = await world([reset, other]);
    expect((await t.get([direct, codexDirect])).roomScores?.map(r => r.state)).toEqual(['known', 'known']);
    at(NOW + 31 * S);
    const result = await t.get([direct, codexDirect]);
    expect(result.roomScores?.map(r => r.state)).toEqual(['known', 'known']);
    expect(result.roomScores?.[0]).toMatchObject({ observedAt: NOW + 30 * S });
    expect(t.forced()).toEqual(['res-1']);
    // The answer's accounts and scores come from the same reading.
    expect(result.accounts.find(a => a.providerId === 'claude-code')).toMatchObject({ observedAt: NOW + 30 * S, stale: false });
  });

  it('does not wait on, or force, anything for fresh scores or for a plain limits.get', async () => {
    const t = await world([provider('res-1', { ...idle(), observedAt: NOW - M }, { forcedDelay: 5_000, collectDelay: 0 })]);
    await t.get();
    at(NOW + 90 * S); // a plain read of an old snapshot still answers at once and refreshes in the background
    const started = Date.now();
    const plain = await t.get();
    expect(plain.roomScores).toBeUndefined();
    const room = await t.get([direct]);
    expect(room.roomScores?.[0]).toMatchObject({ state: 'known' });
    expect(Date.now()).toBe(started);
    expect(t.forced()).toEqual([]);
  });

  it('shares one targeted read between concurrent requests', async () => {
    const reset = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
      { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(10, NOW + 30 * S + 5 * H)] }, forcedDelay: 500 });
    const t = await world([reset]);
    await t.get([direct]);
    at(NOW + 31 * S);
    const calls = [t.get([direct]), t.get([direct]), t.get([direct])];
    const results = await within(Promise.all(calls), 600);
    expect(results.map(r => r.roomScores?.[0].state)).toEqual(['known', 'known', 'known']);
    expect(t.forced()).toEqual(['res-1']);
  });

  it('answers unknown at the 2 s budget when the source is slow, and the late reading serves the next call', async () => {
    const reset = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
      { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(10, NOW + 30 * S + 5 * H)] }, forcedDelay: 5_000 });
    const t = await world([reset]);
    await t.get([direct]);
    at(NOW + 31 * S);
    const begun = Date.now();
    const slow = await within(t.get([direct]), 2_000);
    expect(slow.roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'incomplete_windows' });
    expect(Date.now() - begun).toBe(2_000);
    await vi.advanceTimersByTimeAsync(3_100);
    expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'known' });
    expect(t.forced()).toEqual(['res-1']);
  });

  it('keeps unknown, at once, when the source fails or answers the same reading, and does not retry that boundary', async () => {
    for (const rest of [{ fails: true }, {}] as Partial<Res>[]) {
      const t = await world([provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] }, rest)]);
      await t.get([direct]);
      at(NOW + 31 * S);
      for (let i = 0; i < 2; i++) expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'incomplete_windows' });
      expect(t.forced()).toEqual(['res-1']);
      await t.close(); open = [];
    }
  });

  it('keeps another candidate\'s fresh score when this one times out, and a refreshed stronger one wins', async () => {
    const slow = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
      { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(0, NOW + 30 * S + 5 * H)] }, forcedDelay: 5_000 });
    const t = await world([slow, codexSource({ observedAt: NOW - M, windows: [weekly(60)] })]);
    await t.get([direct, codexDirect]);
    at(NOW + 31 * S);
    const timedOut = await within(t.get([direct, codexDirect]), 2_000);
    expect(timedOut.roomScores?.map(r => r.state)).toEqual(['unknown', 'known']);
    expect(t.forced()).toEqual(['res-1']);
    // Once its reading is in, the reset candidate scores higher than the other one.
    await vi.advanceTimersByTimeAsync(3_100);
    const [first, second] = (await t.get([direct, codexDirect])).roomScores!;
    expect(first.score).toBeGreaterThan(second.score!);
  });

  it('applies a fast source\'s fresh reading although another source is still slow', async () => {
    const fast = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
      { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(0, NOW + 30 * S + 5 * H)] }, forcedDelay: 200 });
    const slow = codexSource({ observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] }, { forcedDelay: 10_000 });
    const t = await world([fast, slow]);
    await t.get([direct, codexDirect]);
    at(NOW + 31 * S);
    const result = await within(t.get([direct, codexDirect]), 2_000);
    expect(result.roomScores?.map(r => r.state)).toEqual(['known', 'unknown']);
    expect(t.forced().sort()).toEqual(['cx-1', 'res-1']);
  });

  it.each([
    ['another account', 'acct-res-1', 'acct-other'],
    ['a key where the resource had none', null, 'acct-new'],
  ])('discards a reply for %s than the one the route was verified for, and leaves the old identity unknown', async (_, key, freshKey) => {
    const source = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
      { key, freshKey, fresh: { observedAt: NOW + 30 * S, windows: [weekly(10), five(0, NOW + 30 * S + 5 * H)] } });
    const t = await world([source]);
    await t.get([direct]);
    at(NOW + 31 * S);
    expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'incomplete_windows' });
    expect(t.forced()).toEqual(['res-1']);
    const accounts = (await t.get()).accounts;
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ observedAt: NOW - M });
  });

  it('drops a late reading when the account\'s sources or scopes changed in the meantime', async () => {
    const source = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
      { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(0, NOW + 30 * S + 5 * H)] }, forcedDelay: 5_000 });
    const t = await world([source]);
    await t.get([direct]);
    at(NOW + 31 * S);
    await within(t.get([direct]), 2_000);
    // Meanwhile a collection finds the resource in another scope.
    source.scope = { kind: 'host', hostId: hostId, hostName: 'Example Mac' };
    at(Date.now() + 30 * S);
    await t.get();
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(3_100);
    expect((await t.get()).accounts[0]).toMatchObject({ observedAt: NOW - M, host: { id: hostId } });
  });

  it('keeps the current route data of an ordinary collection when it retains a newer targeted reading', async () => {
    const source = provider('res-1', { observedAt: NOW - M, windows: [weekly(50)] }, { fresh: { observedAt: NOW + 40 * M, windows: [weekly(50)] }, forcedDelay: 300 });
    const t = await world([source]);
    await t.get();
    at(NOW + 40 * M);
    source.collectDelay = 1_000;
    source.scope = { kind: 'host', hostId: hostId, hostName: 'Example Mac' }; // seen by the collection that starts now
    const result = await within(t.get([direct]), 1_100);
    expect(result.roomScores?.[0]).toMatchObject({ state: 'known', observedAt: NOW + 40 * M });
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await t.get()).accounts[0]).toMatchObject({ observedAt: NOW + 40 * M, host: { id: hostId } });
  });

  it('judges every score again at the moment of answering', async () => {
    const slow = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] }, { forcedDelay: 5_000 });
    const t = await world([slow, codexSource({ observedAt: NOW - M, windows: [weekly(40), five(10, NOW + 31 * S + 1_500)] })]);
    await t.get([direct, codexDirect]);
    at(NOW + 31 * S);
    const result = await within(t.get([direct, codexDirect]), 2_000);
    // The other candidate was valid when the wait began and is over when it ends.
    expect(result.roomScores?.map(r => r.state)).toEqual(['unknown', 'unknown']);
    expect(t.forced()).toEqual(['res-1']);
  });

  it('retries a reading that is merely too old only after five minutes', async () => {
    const t = await world([provider('res-1', { observedAt: NOW - 31 * M, windows: [weekly(50)] })]);
    // The first collection runs at once, before the room is judged.
    for (let i = 0; i < 3; i++) await t.get([direct]);
    expect(t.forced()).toEqual(['res-1']);
    at(NOW + 5 * M + S);
    await t.get([direct]);
    expect(t.forced()).toEqual(['res-1', 'res-1']);
  });

  it('refreshes a long-idle snapshot while the ordinary collection is still running, and keeps the newer reading', async () => {
    const idleOne = provider('res-1', { observedAt: NOW - M, windows: [weekly(50)] },
      { fresh: { observedAt: NOW + 40 * M, windows: [weekly(50)] }, collectDelay: 0 });
    const t = await world([idleOne]);
    await t.get();
    at(NOW + 40 * M);
    idleOne.collectDelay = 1_000;
    const result = await within(t.get([direct]), 1_100);
    expect(result.roomScores?.[0]).toMatchObject({ state: 'known', observedAt: NOW + 40 * M });
    expect(t.forced()).toEqual(['res-1']);
    // The ordinary collection started before the targeted read, and reads the source's reading as it now stands.
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await t.get()).accounts[0]).toMatchObject({ observedAt: NOW + 40 * M });
  });

  it('on a cold start waits for the first collection within the budget, and no longer', async () => {
    const t = await world([provider('res-1', idle(), { collectDelay: 3_000 })]);
    const first = await within(t.get([direct]), 2_000);
    expect(first.roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'account_unverified' });
    expect(first.accounts).toEqual([]); // nothing finished within the budget: an empty snapshot, not a partial one
    expect(t.forced()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'known' });
  });

  it('does not read the pool once the budget is spent, and leaves the route unverified', async () => {
    const t = await world([poolSource('pool-1', idle(), { collectDelay: 3_000 })], { pool: [poolRow('pool-1')] });
    const result = await within(t.get([pooled]), 2_000);
    expect(result.roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'routing_unverified' });
  });

  it('after a restart waits for the ordinary collection to replace the restored stale snapshot, without forcing a read', async () => {
    const restoredAccount = { providerId: 'claude-code', label: 'claude-code', plan: null, status: 'ok', message: null, observedAt: NOW - 20 * M,
      windows: [{ id: 'weekly', label: 'Weekly limit', kind: 'weekly', usedPercent: 50, resetsAt: NOW + L / 2, model: null }],
      accountId: 'claude-code\0acct-res-1', source: { pluginId: 'provider-claude-code', resourceId: 'res-1' }, sources: [{ pluginId: 'provider-claude-code', resourceId: 'res-1' }],
      sourceScopes: [{ pluginId: 'provider-claude-code', resourceId: 'res-1', scope: { kind: 'shared' } }] };
    const t = await world([provider('res-1', idle(), { collectDelay: 300 })], {
      seed: db => db.prepare("INSERT INTO cursor(name,value) VALUES ('limits-last',?)").run(JSON.stringify({ at: NOW - 10 * M, accounts: [restoredAccount] })) });
    const result = await within(t.get([direct]), 400);
    expect(result.roomScores?.[0]).toMatchObject({ state: 'known', observedAt: NOW - M });
    expect(t.forced()).toEqual([]);
  });

  describe('a restored stale snapshot', () => {
    // What a restart restores: the last numbers, every account marked stale.
    const restore = (observedAt: number, resetsAt: number) => ({ providerId: 'claude-code', label: 'claude-code', plan: null, status: 'ok', message: null, observedAt,
      windows: [{ id: 'five', label: 'Five-hour limit', kind: 'five-hour', usedPercent: 20, resetsAt, model: null }],
      accountId: 'claude-code\0acct-res-1', source: { pluginId: 'provider-claude-code', resourceId: 'res-1' }, sources: [{ pluginId: 'provider-claude-code', resourceId: 'res-1' }],
      sourceScopes: [{ pluginId: 'provider-claude-code', resourceId: 'res-1', scope: { kind: 'shared' } }] });
    const seeded = (account: unknown) => ({ seed: (db: { prepare(sql: string): { run(...a: unknown[]): unknown } }) =>
      db.prepare("INSERT INTO cursor(name,value) VALUES ('limits-last',?)").run(JSON.stringify({ at: NOW - 10 * M, accounts: [account] })) });

    it('forces one read for a window that reset while the ordinary collection is still running', async () => {
      const source = provider('res-1', { observedAt: NOW - M, windows: [five(20, NOW - 30 * S)] },
        { collectDelay: 5_000, fresh: { observedAt: NOW, windows: [five(0, NOW + 5 * H)] } });
      const t = await world([source], seeded(restore(NOW - 20 * M, NOW - 30 * S)));
      expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'known', observedAt: NOW });
      expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'known' });
      expect(t.forced()).toEqual(['res-1']);
    });

    it('forces one read for a reading older than the limit, though nothing has reset', async () => {
      const source = provider('res-1', { observedAt: NOW - M, windows: [five(20, NOW + 2 * H)] },
        { collectDelay: 5_000, fresh: { observedAt: NOW, windows: [five(30, NOW + 2 * H)] } });
      const t = await world([source], seeded(restore(NOW - 40 * M, NOW + 2 * H)));
      expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'known', observedAt: NOW });
      await t.get([direct]);
      expect(t.forced()).toEqual(['res-1']);
    });

    it('only waits for the ordinary collection when stale is the single fault, and the budget ends unknown', async () => {
      const source = provider('res-1', idle(), { collectDelay: 5_000, fresh: { observedAt: NOW, windows: [five(30, NOW + 2 * H)] } });
      const t = await world([source], seeded(restore(NOW - 20 * M, NOW + 2 * H)));
      expect((await within(t.get([direct]), 2_000)).roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'incomplete_windows' });
      expect(t.forced()).toEqual([]);
    });
  });

  describe('for a pool', () => {
    const rows = (...ids: string[]) => ids.map(poolRow);
    it('rereads only the pool account whose window reset, and a second account\'s later reset gets its own read', async () => {
      const a = poolSource('pool-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 10 * S)] },
        { fresh: { observedAt: NOW + 10 * S, windows: [weekly(50), five(0, NOW + 10 * S + 5 * H)] } });
      const b = poolSource('pool-2', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
        { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(0, NOW + 30 * S + 5 * H)] } });
      const t = await world([a, b], { pool: rows('pool-1', 'pool-2') });
      expect((await t.get([pooled])).roomScores?.[0]).toMatchObject({ state: 'known', coverage: { usable: 2, measured: 2 } });
      at(NOW + 15 * S);
      expect((await t.get([pooled])).roomScores?.[0]).toMatchObject({ state: 'known' });
      expect(t.forced()).toEqual(['pool-1']);
      at(NOW + 35 * S);
      expect((await t.get([pooled])).roomScores?.[0]).toMatchObject({ state: 'known', coverage: { usable: 2, measured: 2 } });
      expect(t.forced()).toEqual(['pool-1', 'pool-2']);
    });

    it('never forces a read for an account Pooler would not route to, such as an exhausted one', async () => {
      const a = poolSource('pool-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] },
        { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50), five(0, NOW + 30 * S + 5 * H)] } });
      const out = poolSource('pool-out', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] }, { fresh: { observedAt: NOW + 30 * S, windows: [weekly(50)] } });
      const t = await world([a, out], { pool: [poolRow('pool-1'), { ...poolRow('pool-out'), status: 'exhausted' }] });
      await t.get([pooled]);
      at(NOW + 31 * S);
      expect((await t.get([pooled])).roomScores?.[0]).toMatchObject({ state: 'known', coverage: { usable: 1, measured: 1 } });
      expect(t.forced()).toEqual(['pool-1']);
    });

    it('does not force a read for an incomplete pool, a paid key only or a different route', async () => {
      const a = poolSource('pool-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 30 * S)] });
      const t = await world([a], { pool: rows('pool-1', 'unmatched') });
      await t.get([pooled]);
      at(NOW + 31 * S);
      expect((await t.get([pooled])).roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'account_unverified' });
      // Direct and pooled routes to the same account are told apart: a pool source is no direct one.
      expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'unknown', reasonCode: 'account_unverified' });
      expect(t.forced()).toEqual([]);
    });
  });

  it('allows one targeted read a minute for a resource, so a second reset within it waits for the next', async () => {
    const reading = (resetsAt: number, next: number) => ({ observedAt: resetsAt, windows: [weekly(50), five(0, next)] });
    // The first read finds a window that ends 20 s after the one it was asked about.
    const source = provider('res-1', { observedAt: NOW - M, windows: [weekly(50), five(20, NOW + 10 * S)] }, { fresh: reading(NOW + 10 * S, NOW + 35 * S) });
    const t = await world([source]);
    await t.get([direct]);
    at(NOW + 15 * S);
    await t.get([direct]);
    source.fresh = reading(NOW + 35 * S, NOW + 35 * S + 5 * H);
    at(NOW + 40 * S);
    expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'unknown' }); // the minute is not over
    expect(t.forced()).toEqual(['res-1']);
    at(NOW + 80 * S);
    expect((await t.get([direct])).roomScores?.[0]).toMatchObject({ state: 'known' });
    expect(t.forced()).toEqual(['res-1', 'res-1']);
  });
});
