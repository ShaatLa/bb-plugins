import { z } from "zod";
import { tierName } from "./tiers";

const providerId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/);
const model = z.string().min(1).max(1000);
const candidate = z.object({ providerId, model: model.optional(), tier: tierName.optional(), reasoningLevel: model.optional() }).strict();
export const providerPolicy = z.object({
  eligible: z.array(candidate).min(1).max(16)
    .refine(items => new Set(items.map(item => item.providerId)).size === items.length, "List each eligible provider once"),
  reason: z.string().max(2000).optional(),
  orderedFallback: z.boolean().optional(),
  pinned: z.boolean().optional(),
  reviewAuthorFallback: providerId.optional(),
}).strict();

const tokenomosId = "tokenomos";
const poolId = "account-pool";
const nullableNumber = z.number().nonnegative().nullable();
const forecast = z.object({ method: z.enum(["previous-window", "recent-spend", "window-average"]).nullable(),
  reason: z.enum(["exhausted", "no-reset", "too-early", "no-previous-window"]).nullable() });
export const paceFallback = z.object({
  fromProviderId: providerId, toProviderId: providerId, pace: z.number(), threshold: z.number(),
});
export const paceOverride = z.object({
  providerId, pace: z.number(), threshold: z.number(), reason: z.string().min(1).max(2000),
});
export const paceNotice = z.object({
  providerId, pace: z.number(), threshold: z.number(),
  reasonCode: z.enum(["no_eligible_alternative", "no_alternative_with_room"]),
});
export const paceSource = z.object({
  providerId, sourceKind: z.enum([tokenomosId, poolId, "provider"]),
});
export const paceReport = z.object({
  override: paceOverride.optional(),
  fallback: paceFallback.optional(),
  notice: paceNotice.optional(),
  threshold: z.number(),
  overridden: z.boolean(),
  providers: z.array(z.object({
    ...paceSource.partial({ sourceKind: true }).shape,
    source: z.string().nullable(), window: z.string().nullable(),
    forecastPercent: nullableNumber.optional(), forecast: forecast.optional(),
    usedPercent: z.number().nullable(), elapsedShare: z.number().nullable(), pace: z.number().nullable(),
  })),
});
