import { describe, expect, it } from 'vitest';
import { collectLimits, createLimitCollector, poolPlanName, postdates, reconcileReading, withNewerReadings, type LimitAccount, type SourceReading } from './usage-limits.js';

const week = (usedPercent: number) => ({ kind: 'weekly', id: '0:Weekly', label: 'Weekly limit', usedPercent, resetsAt: '2026-11-25T01:00:00.000Z', model: null });
const usage = (accountKey: string | null, windows: unknown[]) => ({ accountKey, observedAt: 5, usage: { status: 'ok', planLabel: 'Max', windows } });

describe('collectLimits', () => {
  it('reads provider plugins first, keeps an account once by its key and never merges unknown keys', async () => {
    const plugins: Record<string, { list: unknown; get: Record<string, unknown> }> = {
      'account-pool': { list: { resources: [{ id: 'p1', providerId: 'claude-code', label: 'pooled', accountKey: 'acct-a' }, { id: 'p2', providerId: 'codex', label: 'pooled codex', accountKey: null }] },
        get: { p1: usage('acct-a', [week(99)]), p2: usage(null, [week(7)]) } },
      'provider-claude-code': { list: { resources: [{ id: 'r1', providerId: 'claude-code', label: 'Claude Code', accountKey: 'acct-a' }] }, get: { r1: usage('acct-a', [week(12)]) } },
      'provider-codex': { list: { resources: [{ id: 'r2', providerId: 'codex', label: 'Codex', accountKey: null }] }, get: { r2: usage(null, [week(100)]) } },
      tokenomos: { list: { resources: [] }, get: {} },
    };
    const calls: string[] = [];
    const accounts = (await collectLimits(
      async () => Object.keys(plugins).map(pluginId => ({ pluginId })),
      async (pluginId, method, input) => {
        calls.push(`${pluginId} ${method}`);
        return method.endsWith('listResources') ? plugins[pluginId]!.list : plugins[pluginId]!.get[(input as { resourceId: string }).resourceId];
      },
      'tokenomos',
    )).map(r => r.account);
    expect(accounts.map(a => [a.label, a.windows[0]?.usedPercent])).toEqual([['Claude Code', 12], ['Codex', 100], ['pooled codex', 7]]);
    expect(accounts[0]).toMatchObject({ providerId: 'claude-code', plan: 'Max', status: 'ok', observedAt: 5 });
    expect(accounts[0]!.windows[0]).toEqual({ id: '0:Weekly', label: 'Weekly limit', kind: 'weekly', usedPercent: 12, resetsAt: Date.UTC(2026, 10, 25, 1), model: null });
    expect(calls.some(c => c.startsWith('tokenomos'))).toBe(false);
  });

  it('names Claude and Codex plans from the Account Pooler fields, falling back to the source label', () => {
    expect(poolPlanName('claude', 'max', 'default_claude_max_20x')).toBe('Max 20x');
    expect(poolPlanName('claude', 'max', 'default_claude_max_5x')).toBe('Max 5x');
    expect(poolPlanName('claude', 'claude_team', 'default_claude_max_5x')).toBe('Team');
    expect(poolPlanName('claude', 'pro', null)).toBe('Pro');
    expect(poolPlanName('codex', 'self_serve_business_prolite', null)).toBe('Business Pro Lite');
    expect(poolPlanName('claude', 'max', null)).toBeNull();
    expect(poolPlanName('claude', 'enterprise', 'default_claude_max_5x')).toBeNull();
    expect(poolPlanName('codex', 'pro', null)).toBeNull();
  });

  it('puts the pooled plan name on the account, also where a provider plugin reports it, and keeps the label when the pool fails', async () => {
    const resource = (id: string, key: string, label: string) => ({ id, providerId: 'claude-code', label, accountKey: key });
    const pool = { resources: [resource('p1', 'acct-a', 'pooled'), resource('p2', 'acct-b', 'pooled')] };
    const plugin = { resources: [resource('r1', 'acct-a', 'Claude Code')] };
    const run = (poolAccounts: unknown) => collectLimits(async () => [{ pluginId: 'account-pool' }, { pluginId: 'provider-claude-code' }],
      async (pluginId, method, input) => {
        if (method === 'account.list') { if (poolAccounts instanceof Error) throw poolAccounts; return poolAccounts; }
        if (method.endsWith('listResources')) return pluginId === 'account-pool' ? pool : plugin;
        return usage((input as { resourceId: string }).resourceId === 'p2' ? 'acct-b' : 'acct-a', [week(1)]);
      }, 'tokenomos');
    const accounts = [
      { id: 'p1', provider: 'claude', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' },
      { id: 'p2', provider: 'claude', subscriptionType: 'claude_team', rateLimitTier: 'default_claude_max_5x' },
    ];
    expect((await run(accounts)).map(r => [r.account.label, r.account.plan])).toEqual([['Claude Code', 'Max 20x'], ['pooled', 'Team']]);
    expect((await run(new Error('down'))).map(r => r.account.plan)).toEqual(['Max', 'Max']);
  });

  it('names the machine a host-scoped resource comes from, unless several machines report the account', async () => {
    const host = (id: string) => ({ kind: 'host', hostId: id, hostName: 'Mac' });
    const list = { resources: [
      { id: 'a', providerId: 'claude-code', label: 'Claude Code', accountKey: 'acct', scope: host('host_a') },
      { id: 'b', providerId: 'claude-code', label: 'Claude Code', accountKey: 'acct', scope: host('host_b') },
      { id: 'c', providerId: 'codex', label: 'Codex', accountKey: null, scope: host('host_b') },
    ] };
    const got: Record<string, unknown> = { a: usage('acct', [week(12)]), b: usage('acct', [week(12)]), c: { accountKey: null, observedAt: null, usage: { status: 'expired' } } };
    const accounts = (await collectLimits(async () => [{ pluginId: 'provider-x' }],
      async (_p, method, input) => method.endsWith('listResources') ? list : got[(input as { resourceId: string }).resourceId], 'tokenomos')).map(r => r.account);
    expect(accounts.map(a => [a.label, a.status, a.host])).toEqual([['Claude Code', 'ok', null], ['Codex', 'expired', { id: 'host_b', name: 'Mac' }]]);
  });

  it('names the report an account comes from and every resource merged into it', async () => {
    const list = (id: string) => ({ resources: [{ id, providerId: 'claude-code', label: 'Claude Code', accountKey: 'acct' }] });
    const run = (providerFails: boolean) => collectLimits(async () => [{ pluginId: 'account-pool' }, { pluginId: 'provider-claude-code' }],
      async (pluginId, method) => {
        if (method === 'account.list') return [];
        if (method.endsWith('listResources')) return list(pluginId === 'account-pool' ? 'pool-1' : 'res-1');
        if (pluginId === 'provider-claude-code' && providerFails) throw new Error('offline');
        return usage('acct', [week(12)]);
      }, 'tokenomos');
    const provider = { pluginId: 'provider-claude-code', resourceId: 'res-1' }, pool = { pluginId: 'account-pool', resourceId: 'pool-1' };
    // The provider plugin's own report wins; Account Pooler stands in only when it fails.
    expect((await run(false)).map(r => r.account)).toMatchObject([{ accountId: 'claude-code\0acct', source: provider, sources: [provider, pool], status: 'ok' }]);
    expect((await run(true)).map(r => r.account)).toMatchObject([{ accountId: 'claude-code\0acct', source: pool, sources: [provider, pool], status: 'ok' }]);
  });

  it('reports a failing resource as an error and skips a plugin whose inventory is malformed', async () => {
    const accounts = (await collectLimits(
      async () => [{ pluginId: 'provider-a' }, { pluginId: 'provider-b' }],
      async (pluginId, method) => {
        if (pluginId === 'provider-b') return { resources: 'nope' };
        if (method.endsWith('listResources')) return { resources: [{ id: 'x', providerId: 'a', label: 'A' }] };
        throw new Error('offline');
      },
      'tokenomos',
    )).map(r => r.account);
    const source = { pluginId: 'provider-a', resourceId: 'x' };
    expect(accounts).toEqual([{ providerId: 'a', label: 'A', host: null, plan: null, status: 'error', message: 'offline', observedAt: null, windows: [],
      accountId: 'a\0provider-a\0x', source, sources: [source], sourceScopes: [{ ...source, scope: null }],
      readings: [{ source, status: 'error', observedAt: null, windows: [], requested: expect.any(Array), received: expect.any(Array) }] }]);
  });

  it('takes a failed provider plugin\'s account from an aggregator, and shows the last good numbers when both fail', async () => {
    let up = { provider: false, pool: true };
    const discover = async () => [{ pluginId: 'provider-claude-code' }, { pluginId: 'account-pool' }];
    const callRpc = async (pluginId: string, method: string) => {
      const pool = pluginId === 'account-pool';
      if (method.endsWith('listResources')) return { resources: [{ id: 'r', providerId: 'claude-code', label: pool ? 'pooled' : 'Claude Code', accountKey: 'acct' }] };
      if (!(pool ? up.pool : up.provider)) throw new Error('The operation was aborted due to timeout');
      return usage('acct', [week(pool ? 13 : 14)]);
    };
    const collect = createLimitCollector(discover, callRpc, 'tokenomos');
    expect((await collect(1000)).map(a => [a.label, a.status, a.windows[0]?.usedPercent, a.stale])).toEqual([['Claude Code', 'ok', 13, undefined]]);
    up = { provider: false, pool: false };
    expect(await collect(2000)).toEqual([expect.objectContaining({ label: 'Claude Code', status: 'ok', stale: true, message: 'The operation was aborted due to timeout', windows: [expect.objectContaining({ usedPercent: 13 })] })]);
    up = { provider: true, pool: true };
    expect((await collect(3000))[0]).toMatchObject({ windows: [{ usedPercent: 14 }] });
    expect((await collect(3000))[0]!.stale).toBeUndefined();
  });

  it('still merges a failed provider account into the aggregator\'s when the provider stops listing its key', async () => {
    let cold = false;
    const discover = async () => [{ pluginId: 'provider-claude-code' }, { pluginId: 'account-pool' }];
    const callRpc = async (pluginId: string, method: string) => {
      const pool = pluginId === 'account-pool';
      if (method.endsWith('listResources')) return { resources: [{ id: 'r', providerId: 'claude-code', label: pool ? 'pooled' : 'Claude Code', accountKey: pool || !cold ? 'acct' : null }] };
      if (cold && !pool) throw new Error('The operation was aborted due to timeout');
      return usage('acct', [week(pool ? 13 : 14)]);
    };
    const collect = createLimitCollector(discover, callRpc, 'tokenomos');
    await collect(1000);
    cold = true;
    expect((await collect(2000)).map(a => [a.label, a.status, a.windows[0]?.usedPercent])).toEqual([['Claude Code', 'ok', 13]]);
  });

  it('falls back to the last good report kept from before a restart, even when the cold source lists no key', async () => {
    let up = true;
    const discover = async () => [{ pluginId: 'provider-claude-code' }];
    const callRpc = async (_: string, method: string) => {
      if (method.endsWith('listResources')) return { resources: [{ id: 'r', providerId: 'claude-code', label: 'Claude Code', accountKey: up ? 'acct' : null }] };
      if (!up) throw new Error('The operation was aborted due to timeout');
      return usage('acct', [week(21)]);
    };
    const before = createLimitCollector(discover, callRpc, 'tokenomos');
    await before(1000);
    up = false;
    const after = createLimitCollector(discover, callRpc, 'tokenomos', 8000, JSON.parse(JSON.stringify(before.state())));
    expect((await after(2000)).map(a => [a.label, a.stale, a.windows[0]?.usedPercent])).toEqual([['Claude Code', true, 21]]);
  });

  it('keeps a window a successful report leaves out, marked stale, then empty once it resets', async () => {
    const fable = { kind: 'weekly', id: '1:Fable', label: 'Fable', usedPercent: 4, resetsAt: '2026-11-25T01:00:00.000Z', model: 'fable' };
    let windows: unknown[] = [week(10), fable];
    const callRpc = async (_: string, method: string) => method.endsWith('listResources')
      ? { resources: [{ id: 'r', providerId: 'claude-code', label: 'Claude Code', accountKey: 'acct' }] } : usage('acct', windows);
    const collect = createLimitCollector(async () => [{ pluginId: 'provider-claude-code' }], callRpc, 'tokenomos');
    const T = Date.parse('2026-11-24T12:00:00.000Z');
    await collect(T + 1000);
    windows = [week(11)];
    expect((await collect(T + 2000))[0]!.windows.map(w => [w.label, w.usedPercent, w.stale, w.seenAt])).toEqual([['Weekly limit', 11, undefined, undefined], ['Fable', 4, true, T + 1000]]);
    // Another source names the same window differently: it replaces the kept one, capitalized.
    windows = [week(11), { ...fable, id: 'weekly:fable', label: 'Weekly · fable', usedPercent: 5 }];
    expect((await collect(T + 2500))[0]!.windows.map(w => [w.label, w.usedPercent, w.stale])).toEqual([['Weekly limit', 11, undefined], ['Weekly · Fable', 5, undefined]]);
    // Past its reset the source leaves it out until it is used again: an empty window with no known reset.
    windows = [week(11)];
    const reset = Date.parse('2026-11-25T02:00:00.000Z');
    expect((await collect(reset))[0]!.windows.map(w => [w.label, w.usedPercent, w.resetsAt, w.stale])).toEqual([['Weekly limit', 11, Date.UTC(2026, 10, 25, 1), undefined], ['Weekly · Fable', 0, null, undefined]]);
    // A day without it in any report drops it from the account; the resource's own history keeps it until its window length after the reset.
    const late = (await collect(reset + 25 * 3_600_000))[0]!;
    expect(late.windows.map(w => w.label)).toEqual(['Weekly limit']);
    expect(late.readings![0]!.windows.map(w => [w.label, w.resetsAt])).toEqual([['Weekly limit', Date.UTC(2026, 10, 25, 1)], ['Weekly · Fable', null]]);
    expect((await collect(reset + 8 * 24 * 3_600_000))[0]!.readings![0]!.windows.map(w => w.label)).toEqual(['Weekly limit']);
  });
});

describe('per-source readings and their order', () => {
  const source = { pluginId: 'account-pool', resourceId: 'pool-1' };
  const reading = (status: string, requested: [number, number], received: [number, number], observedAt: number | null = 1): SourceReading =>
    ({ source, status, observedAt, windows: [], requested, received });
  const account = (...readings: SourceReading[]): LimitAccount => ({ providerId: 'p', label: 'P', plan: null, status: 'ok', message: null, observedAt: 1, windows: [], readings });

  it('proves a later reading only from its own request coming after the other result', () => {
    const snapshot = reading('ok', [1, 1], [1, 4]);
    expect(postdates(reading('ok', [1, 5], [1, 6]), snapshot)).toBe(true);
    expect(postdates(reading('ok', [1, 3], [1, 6]), snapshot)).toBe(false); // overlapped the snapshot's read
    expect(postdates(reading('ok', [2, 1], [2, 2]), snapshot)).toBe(true);  // a later process
    expect(postdates({ ...reading('ok', [1, 5], [1, 6]), requested: undefined }, snapshot)).toBe(false);
    expect(postdates(reading('ok', [1, 5], [1, 6]), null)).toBe(false);
  });

  it('keeps a current failure over an older good reading, and takes a good one requested after it', () => {
    const failed = account(reading('error', [1, 7], [1, 8], null)), earlier = account(reading('ok', [1, 2], [1, 3], 5));
    expect(withNewerReadings(failed, earlier).readings![0]!.status).toBe('error');
    const later = account(reading('ok', [1, 9], [1, 10], 9));
    expect(withNewerReadings(failed, later).readings![0]).toMatchObject({ status: 'ok', observedAt: 9 });
    // A source the snapshot does not report is not brought back.
    expect(withNewerReadings(account(), later).readings).toEqual([]);
  });

  it('reconciles a targeted reading into the held account by order, and the selected one by observation time', () => {
    const other = { pluginId: 'provider-p', resourceId: 'direct' };
    const direct = (observedAt: number): SourceReading => ({ source: other, status: 'ok', observedAt, windows: [], requested: [1, 1], received: [1, 2] });
    const held = { ...account(reading('ok', [1, 3], [1, 8], 5), direct(5)), source: other, observedAt: 5 };
    // Requested while the held entry was still being read and no later by the source's own clock: ordering is not proven.
    expect(reconcileReading(held, account(reading('ok', [1, 6], [1, 9], 5)), source)).toBe(held);
    // Both good, and the source dates the new one later: it is newer data, whatever the order of the requests.
    expect(reconcileReading(held, account(reading('ok', [1, 6], [1, 9], 9)), source).readings!.find(r => r.source === source)).toMatchObject({ observedAt: 9 });
    // A held failure is replaced only by a request made after it.
    const failed = { ...held, readings: [reading('error', [1, 3], [1, 8], null), direct(5)] };
    expect(reconcileReading(failed, account(reading('ok', [1, 6], [1, 9], 9)), source)).toBe(failed);
    const merged = reconcileReading(held, account(reading('ok', [1, 9], [1, 10], 9)), source);
    expect(merged.readings!.find(r => r.source === source)).toMatchObject({ observedAt: 9 });
    expect(merged.observedAt).toBe(5); // another source's reading never becomes the account's own
    // The selected source follows observation time for the account; its evidence entry follows the same rule as any other.
    const selected = { ...account(direct(9)), source: other, observedAt: 9 };
    const next = reconcileReading(held, { ...selected, readings: [{ ...direct(9), requested: [1, 2], received: [1, 5] }] }, other);
    expect(next.observedAt).toBe(9);
    expect(next.readings!.find(r => r.source === other)).toMatchObject({ observedAt: 9 });
  });
});
