import { describe, expect, it } from 'vitest';
import { preferredSchema } from '../contract.js';
import { providersOn, rankProviders } from './preferred.js';
import type { PoolView } from './room-v2.js';
import type { LimitAccount, LimitWindow } from './usage-limits.js';

const NOW = 1_700_000_000_000, M = 60_000, H = 60 * M, L = 7 * 24 * H, HOST = 'host_example';
const weekly = (usedPercent: number, model: string | null = null, label = 'Weekly limit', resetsAt = NOW + L / 2): LimitWindow =>
  ({ id: label, label, kind: 'weekly', usedPercent, resetsAt, model });
const account = (providerId: string, windows: LimitWindow[], extra: Partial<LimitAccount> = {}): LimitAccount => {
  const source = { pluginId: `provider-${providerId}`, resourceId: `res-${providerId}` };
  return { providerId, label: providerId, plan: null, status: 'ok', message: null, observedAt: NOW - M, windows,
    accountId: `${providerId}\0acct-example`, source, sources: [source], sourceScopes: [{ ...source, scope: { kind: 'shared' } }], ...extra };
};
const rank = (accounts: LimitAccount[], pool: PoolView | null = null) => {
  const { preferred, providers } = rankProviders(pool, true, HOST, accounts, NOW);
  // The answer is what the public schema accepts.
  preferredSchema.parse({ version: 1, hostId: HOST, now: NOW, preferred, providers });
  return { preferred, providers };
};
const poolOf = (rows: { id: string; provider: 'claude' | 'codex'; key: string }[]): PoolView => ({
  kind: 'ok',
  routing: { claude: true, codex: true },
  rows: rows.map(r => ({ id: r.id, provider: r.provider, kind: 'oauth', enabled: true, status: 'ready', heldUntil: null, usageRestriction: null })),
  identities: new Map(rows.map(r => [r.id, r.key])),
});
const pooledAccount = (providerId: string, resourceId: string, key: string, windows: LimitWindow[]): LimitAccount => {
  const source = { pluginId: 'account-pool', resourceId };
  return { providerId, label: providerId, plan: null, status: 'ok', message: null, observedAt: NOW - M, windows,
    accountId: `${providerId}\0${key}`, source, sources: [source], sourceScopes: [{ ...source, scope: { kind: 'shared' } }] };
};

describe('limits.preferred.v1 ranking', () => {
  it('prefers the most quota left for the time to reset, then lists exhausted and unknown providers', () => {
    const { preferred, providers } = rank([
      account('example-alpha', [weekly(90)]),
      account('example-beta', [weekly(40)]),
      account('example-gamma', [weekly(100)]),
      account('example-delta', [], { status: 'error', observedAt: null }),
      // Antigravity's general Gemini bucket is provider-wide; its Argon bucket is one family's and does not count.
      account('antigravity', [{ ...weekly(20, 'Gemini Models', '7d'), kind: 'custom' }, { ...weekly(100, 'Gemini 4 Argon', '7d · Argon'), kind: 'custom' }]),
    ]);
    expect(providers.map(p => [p.providerId, p.state])).toEqual([
      ['antigravity', 'ready'], ['example-beta', 'ready'], ['example-alpha', 'ready'], ['example-gamma', 'exhausted'], ['example-delta', 'unknown'],
    ]);
    expect(providers[0]).toMatchObject({ route: 'direct', score: expect.closeTo(1.6) });
    expect(providers[1]).toMatchObject({ score: expect.closeTo(1.2) });
    expect(providers[3]).toMatchObject({ retryAt: NOW + L / 2 });
    expect(preferred).toBe(providers[0]);
  });

  it('judges a provider by its provider-wide windows only: a full model or family window does not rule it out', () => {
    const { preferred } = rank([account('example-alpha', [weekly(40), weekly(100, 'example-large', 'Weekly · Large')])]);
    expect(preferred).toMatchObject({ providerId: 'example-alpha', state: 'ready' });
    // With no provider-wide window there is nothing to judge the whole provider by.
    expect(rank([account('example-alpha', [weekly(10, 'example-large', 'Weekly · Large')])]).providers[0]).toMatchObject({ state: 'unknown', reasonCode: 'incomplete_windows' });
  });

  it('prefers none when no provider has confirmed room', () => {
    expect(rank([account('example-gamma', [weekly(100)]), account('example-alpha', [weekly(10)], { observedAt: NOW - 31 * M })]).preferred).toBeNull();
    expect(rank([])).toEqual({ preferred: null, providers: [] });
  });

  it('sees only the providers this host reports or shares', () => {
    const other = account('example-remote', [weekly(10)], { host: { id: 'host_other', name: 'Other' } });
    const mine = account('example-local', [weekly(10)], { host: { id: HOST, name: 'This' } });
    expect(providersOn([other, mine, account('example-shared', [weekly(10)])], HOST)).toEqual(['example-local', 'example-shared']);
  });

  it('demotes a single-subscription provider with under 5% left 45 minutes before weekly reset', () => {
    // 0.51% left with 45 min remaining yields score ~1.14, beating a healthy pooled provider (~0.98) on raw score alone.
    const agy = account('antigravity', [
      { id: '5h', label: '5h', kind: 'custom', usedPercent: 5, resetsAt: NOW + 4 * H, model: 'Gemini Models' },
      { id: '7d', label: '7d', kind: 'custom', usedPercent: 99.49, resetsAt: NOW + 45 * M, model: 'Gemini Models' },
    ]);
    const pool = poolOf([{ id: 'pool-claude', provider: 'claude', key: 'acct-a' }]);
    const claude = pooledAccount('claude-code', 'pool-claude', 'acct-a', [weekly(51)]);
    const { preferred, providers } = rank([agy, claude], pool);
    expect(providers.map(p => [p.providerId, p.state])).toEqual([['claude-code', 'ready'], ['antigravity', 'ready']]);
    expect(providers[1]).toMatchObject({ providerId: 'antigravity', score: expect.closeTo(1.1424, 3) });
    expect(preferred).toBe(providers[0]);
  });

  it('demotes a single-subscription provider when any general window has under 5% left, even if another general window sets the score', () => {
    const lowNonLimiting = account('antigravity', [
      { id: '5h', label: '5h', kind: 'custom', usedPercent: 97, resetsAt: NOW + 3 * M, model: 'Gemini Models' },
      { id: '7d', label: '7d', kind: 'custom', usedPercent: 20, resetsAt: NOW + 5.6 * 24 * H, model: 'Gemini Models' },
    ]);
    const healthy = account('example-beta', [weekly(55)]);
    const { preferred, providers } = rank([lowNonLimiting, healthy]);
    expect(providers.map(p => p.providerId)).toEqual(['example-beta', 'antigravity']);
    expect(providers[1]).toMatchObject({ score: expect.closeTo(1.0) });
    expect(preferred).toBe(providers[0]);

    // A low model-scoped window does not demote when general windows have >= 5% left.
    const lowModelOnly = account('antigravity', [
      { id: '7d', label: '7d', kind: 'custom', usedPercent: 40, resetsAt: NOW + L / 2, model: 'Gemini Models' },
      { id: 'argon', label: '7d · Argon', kind: 'custom', usedPercent: 99, resetsAt: NOW + L / 2, model: 'Gemini 4 Argon' },
    ]);
    expect(rank([lowModelOnly, healthy]).preferred?.providerId).toBe('antigravity');
  });

  it('keeps a low-remaining single-subscription provider ready and preferred when no other ready provider exists', () => {
    const low = account('antigravity', [{ id: '7d', label: '7d', kind: 'custom', usedPercent: 98, resetsAt: NOW + 30 * M, model: 'Gemini Models' }]);
    const exhausted = account('example-gamma', [weekly(100)]);
    const unknown = account('example-delta', [], { status: 'error', observedAt: null });
    const { preferred, providers } = rank([exhausted, low, unknown]);
    expect(providers.map(p => [p.providerId, p.state])).toEqual([
      ['antigravity', 'ready'], ['example-gamma', 'exhausted'], ['example-delta', 'unknown'],
    ]);
    expect(preferred).toBe(providers[0]);
  });

  it('preserves ranking at or above 5% remaining and for pooled providers', () => {
    const atThreshold = account('example-alpha', [weekly(95, null, 'Weekly limit', NOW + 10 * M)]);
    const other = account('example-beta', [weekly(40)]);
    expect(rank([atThreshold, other]).preferred?.providerId).toBe('example-alpha');

    const pool = poolOf([
      { id: 'pool-claude-1', provider: 'claude', key: 'acct-1' },
      { id: 'pool-claude-2', provider: 'claude', key: 'acct-2' },
    ]);
    const pooled = [
      pooledAccount('claude-code', 'pool-claude-1', 'acct-1', [weekly(98, null, 'Weekly limit', NOW + 10 * M)]),
      pooledAccount('claude-code', 'pool-claude-2', 'acct-2', [weekly(50)]),
      other,
    ];
    const res = rank(pooled, pool);
    expect(res.providers.map(p => p.providerId)).toEqual(['claude-code', 'example-beta']);
    expect(res.preferred?.providerId).toBe('claude-code');
  });
});
