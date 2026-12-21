import { describe, expect, it } from 'vitest';
import { preferredSchema } from '../contract.js';
import { providersOn, rankProviders } from './preferred.js';
import type { LimitAccount, LimitWindow } from './usage-limits.js';

const NOW = 1_700_000_000_000, M = 60_000, L = 7 * 24 * 60 * M, HOST = 'host_example';
const weekly = (usedPercent: number, model: string | null = null, label = 'Weekly limit'): LimitWindow =>
  ({ id: label, label, kind: 'weekly', usedPercent, resetsAt: NOW + L / 2, model });
const account = (providerId: string, windows: LimitWindow[], extra: Partial<LimitAccount> = {}): LimitAccount => {
  const source = { pluginId: `provider-${providerId}`, resourceId: `res-${providerId}` };
  return { providerId, label: providerId, plan: null, status: 'ok', message: null, observedAt: NOW - M, windows,
    accountId: `${providerId}\0acct-example`, source, sources: [source], sourceScopes: [{ ...source, scope: { kind: 'shared' } }], ...extra };
};
const rank = (accounts: LimitAccount[]) => {
  const { preferred, providers } = rankProviders(null, true, HOST, accounts, NOW);
  // The answer is what the public schema accepts.
  preferredSchema.parse({ version: 1, hostId: HOST, now: NOW, preferred, providers });
  return { preferred, providers };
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
});
