import type { z } from 'zod';
import type { preferredProviderSchema } from '../contract.js';
import { scoreRoomV2, type PoolView } from './room-v2.js';
import type { LimitAccount } from './usage-limits.js';

type Ranked = z.infer<typeof preferredProviderSchema>;

/** The model id of a whole-provider candidate: no model or family window applies to it, only the provider-wide ones. */
export const WHOLE_PROVIDER = '*';

/** The providers this host sees: those with an account reported from it or shared, in a stable order. */
export function providersOn(accounts: LimitAccount[], hostId: string): string[] {
  return [...new Set(accounts.filter(a => !a.host || a.host.id === hostId).map(a => a.providerId))].sort();
}

export const wholeProviders = (accounts: LimitAccount[], hostId: string) =>
  providersOn(accounts, hostId).map(providerId => ({ providerId, modelId: WHOLE_PROVIDER }));

const byRetry = (a: number | null, b: number | null) => (a ?? Infinity) - (b ?? Infinity);

/**
 * Every provider the host sees, as `limits.room.v2` judges it by its provider-wide windows, ranked: ready by score
 * (most quota left per remaining window time first, which is the quota a reset would waste), then exhausted by the
 * earliest verified recovery, then unknown. The preferred provider is the first ready one; with none ready there is none.
 */
export function rankProviders(pool: PoolView | null, onSelfHost: boolean, hostId: string, accounts: LimitAccount[], now: number) {
  const candidates = wholeProviders(accounts, hostId);
  const { results, needs } = scoreRoomV2(pool, onSelfHost, hostId, candidates, accounts, now, true);
  const providers: Ranked[] = results.map(({ modelId: _m, familyKey: _f, ...rest }) => rest as Ranked);
  const rank = (r: Ranked) => (r.state === 'ready' ? 0 : r.state === 'exhausted' ? 1 : 2);
  providers.sort((a, b) => rank(a) - rank(b)
    || (a.state === 'ready' && b.state === 'ready' ? b.score - a.score || b.validUntil - a.validUntil : 0)
    || (a.state === 'exhausted' && b.state === 'exhausted' ? byRetry(a.retryAt, b.retryAt) : 0)
    || a.providerId.localeCompare(b.providerId));
  const first = providers[0];
  return { preferred: first?.state === 'ready' ? first : null, providers, needs };
}
