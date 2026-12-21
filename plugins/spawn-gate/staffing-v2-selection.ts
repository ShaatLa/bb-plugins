import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import type { parseTemplate } from "./card";
import { cloudFamily, compareModelVersion, effortFor, localModelIdentity, localProvider, newestCloudModel } from "./model-families";
import { selectCandidate } from "./selection";
import type { pair } from "./staffing-v2-wire";
import { localFamilies, type StrengthCell } from "./strength-catalog";
import { splitTarget, type ModelTiers } from "./tiers";

type CardRules = ReturnType<typeof parseTemplate>["rules"];
type Pair = z.infer<typeof pair>;
type Sdk = BbPluginApi["sdk"];
type Route = { projectId: string; hostId: string; environmentId?: string };
type Models = Awaited<ReturnType<Sdk["providers"]["models"]>>;
export type ModelReads = Map<string, Promise<Models | null>>;


function getFamily(providerId: string, modelId: string) {
  return providerId === localProvider ? localModelIdentity(modelId) : cloudFamily(providerId, modelId);
}

export async function discoverPair(sdk: Sdk, cells: StrengthCell[], tiers: ModelTiers, rules: CardRules | undefined,
  role: string, pair: Pair, route: Route, signal: AbortSignal, reads: ModelReads = new Map()) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const placement = route.environmentId ? { environmentId: route.environmentId } : { projectId: route.projectId, hostId: route.hostId };
  const lookup = (key: string) => rules?.roles && Object.hasOwn(rules.roles, key) ? rules.roles[key] : undefined;
  const roleRules = { ...lookup("*"), ...lookup(role) };
  const tiersByProvider = Object.entries(tiers).map(([tier, value]) => ({ tier, ...splitTarget(value) }));
  const sets = await Promise.all(cells.filter(cell => cell.strength === pair.strength).map(async cell => {
    const { providerId, familyKey } = cell;
    const allowedFamilies = providerId === localProvider ? localFamilies(familyKey) : [familyKey];
    const provider = rules?.providers && Object.hasOwn(rules.providers, providerId) ? rules.providers[providerId] : undefined;
    if (provider?.roles && !provider.roles.includes(role)) return { candidates: [], unavailable: false };
    const policyTiers = tiersByProvider.filter(tier => tier.providerId === providerId &&
      allowedFamilies.includes(getFamily(providerId, tier.model)?.familyKey ?? "") &&
      (!roleRules.tiers || roleRules.tiers.some(item => item === tier.tier || item.startsWith(tier.tier + ":"))));
    if (!policyTiers.length) return { candidates: [], unavailable: false };
    let read = reads.get(providerId);
    if (!read) {
      read = Promise.resolve().then(() => sdk.providers.models({ ...placement, providerId, preferCached: false, signal: deadline }))
        .catch(() => null);
      reads.set(providerId, read);
    }
    const listed = await read;
    if (!listed || listed.modelLoadError) return { candidates: [], unavailable: true };
    const locals = new Map<string, { model: typeof listed.models[number]; version: number[] }[]>();
    if (providerId === localProvider) {
      for (const model of listed.models) {
        const match = localModelIdentity(model.id);
        if (!match || !allowedFamilies.includes(match.familyKey)) continue;
        const key = JSON.stringify([match.familyKey, match.device]);
        const variants = locals.get(key) ?? [];
        variants.push({ model, version: match.version });
        locals.set(key, variants);
      }
    }
    const latest = providerId === localProvider
      ? [...locals.values()].flatMap(variants => {
        variants.sort((a, b) => compareModelVersion(b.version, a.version));
        const [first, second] = variants;
        return second && compareModelVersion(first.version, second.version) === 0 ? [] : [first.model];
      })
      : [newestCloudModel(providerId, familyKey, listed.models)].filter(model => model !== null);
    const candidates = latest.flatMap(model => {
      const effort = effortFor(model, pair.effort);
      if (!effort) return [];
      const actualFamily = getFamily(providerId, model.id)?.familyKey;
      if (!actualFamily) return [];
      const allowed = policyTiers.filter(({ tier, model }) => getFamily(providerId, model)?.familyKey === actualFamily &&
        (!roleRules.tiers || roleRules.tiers.includes(tier) || roleRules.tiers.includes(`${tier}:${effort}`)));
      const exact = allowed.filter(configured => configured.model === model.id);
      const viable = exact.length ? exact : allowed;
      if (viable.length !== 1) return [];
      const tier = viable[0].tier;
      return [{ providerId, modelId: model.id, effort, tier, familyKey: actualFamily,
        aboveDefault: roleRules.aboveTiers?.includes(tier) === true,
        device: providerId === localProvider ? localModelIdentity(model.id)?.device : undefined }];
    });
    return { candidates, unavailable: latest.some(model => model.reasoningDiscovery !== "known") };
  }));
  signal.throwIfAborted();
  return { candidates: sets.flatMap(set => set.candidates), unavailable: sets.some(set => set.unavailable) };
}

export async function choosePair(bb: BbPluginApi, route: Route,
  candidates: Awaited<ReturnType<typeof discoverPair>>["candidates"], signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const [primaryHost, states] = await Promise.all([
    Promise.resolve().then(() => bb.sdk.system.config()).then(config => config.primaryHostId).catch(() => undefined),
    bb.sdk.system.providerStates({ hostId: route.hostId, signal: deadline }).catch(() => null),
  ]);
  return selectCandidate(bb, candidates.map(candidate => {
    return { ...candidate, hostId: route.hostId,
      available: states?.providers.filter(row => row.providerId === candidate.providerId && row.status === "ready").length === 1,
      local: candidate.device && primaryHost === route.hostId ? { hostId: route.hostId, device: candidate.device } : undefined,
    };
  }), signal);
}

/** Recheck only the chosen local device immediately before reservation. */
export async function recheckLocal(bb: BbPluginApi, candidate: Parameters<typeof selectCandidate>[1][number], signal: AbortSignal) {
  return selectCandidate(bb, [candidate], signal);
}
