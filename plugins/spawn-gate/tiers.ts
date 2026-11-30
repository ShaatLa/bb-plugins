import { z } from "zod";
import { StartRefusal } from "./refusal";

export const tierName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "Use a tier name of lowercase letters, digits and hyphens that starts with a letter, at most 32 characters");
export const tierTarget = z.string().max(300).regex(/^[^/\s]+\/\S+$/, "Use <providerId>/<modelId>, for example codex/model-example");
export const modelTiers = z.record(tierName, tierTarget).refine(map => Object.keys(map).length <= 32, "Configure at most 32 model tiers");
export type ModelTiers = z.infer<typeof modelTiers>;
type Entry = { providerId?: string; model?: string; tier?: string };

/** Provider IDs contain no slash; local model IDs may. */
export function splitTarget(target: string) {
  const at = target.indexOf("/");
  return { providerId: target.slice(0, at), model: target.slice(at + 1) };
}

const listed = (tiers: ModelTiers) => Object.keys(tiers).sort().join(", ");

export function resolveTier(tiers: ModelTiers, tier: string) {
  // Own keys only: a tier may be named like an Object.prototype member.
  const target = Object.hasOwn(tiers, tier) ? tiers[tier] : undefined;
  if (target) return splitTarget(target);
  throw new StartRefusal("unknown_tier", Object.keys(tiers).length
    ? `Unknown model tier "${tier}". Use one of: ${listed(tiers)}.`
    : "This project has no model tiers. Set one with bb agent-spawn-gate config set modelTiers.<tier> <providerId>/<modelId>, or emit spawn.model.");
}

/** The refusal for a provider and model that is not a tier's current pair, or null when it is. */
export function modelRefusal(tiers: ModelTiers, providerId: string | null | undefined, model: string | null | undefined) {
  if (!providerId?.trim() || !model) {
    return new StartRefusal("tier_required", `Name a model tier for the child: ${listed(tiers)}. The project's tier settings choose the model.`);
  }
  const own = Object.entries(tiers).map(([tier, target]) => ({ tier, ...splitTarget(target) })).filter(entry => entry.providerId === providerId);
  if (own.some(entry => entry.model === model)) return null;
  const tokens = model.toLowerCase().split(/[^a-z0-9]+/);
  const match = own.find(entry => tokens.includes(entry.tier));
  if (match) {
    return new StartRefusal("model_not_current", `${model} is not the current ${match.tier} model. Name the tier ${match.tier} instead of a model ID; it starts ${match.model}.`);
  }
  if (own.length) {
    return new StartRefusal("model_not_current", `${model} is not a current ${providerId} model. Name a tier instead of a model ID: ${own.map(entry => `${entry.tier} (${entry.model})`).join(", ")}.`);
  }
  const all = Object.entries(tiers).map(([tier, target]) => `${tier} (${target})`).join(", ");
  return new StartRefusal("model_not_current", `${providerId} has no model tier in this project, so ${model} cannot start. Name a tier: ${all}.`);
}

/** Resolves tiers in place and refuses every provider and model pair the project's tiers do not allow. */
export function applyTiers(spawn: Entry, eligible: Entry[], tiers: ModelTiers) {
  for (const entry of [spawn, ...eligible]) {
    if (entry.tier !== undefined) {
      if (entry.model !== undefined) throw new StartRefusal("invalid_builder_output", `Name either tier ${entry.tier} or model ${entry.model}, not both.`);
      const target = resolveTier(tiers, entry.tier);
      if (entry.providerId && entry.providerId !== target.providerId) {
        throw new StartRefusal("invalid_builder_output", `Tier ${entry.tier} runs on ${target.providerId}. Set providerId to ${target.providerId}${entry === spawn ? " or omit it" : ""}.`);
      }
      Object.assign(entry, target);
      delete entry.tier;
    }
    if (!Object.keys(tiers).length) continue;
    if (entry.model !== undefined && !entry.providerId) throw new StartRefusal("invalid_builder_output", "Set spawn.providerId with spawn.model, or name a tier.");
    const refusal = modelRefusal(tiers, entry.providerId, entry.model);
    if (refusal) throw refusal;
  }
}
