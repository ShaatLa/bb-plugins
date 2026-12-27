import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { deliveryInput, deliveryOutput, periodSchema, trendPeriodSchema } from "./delivery-contract.js";
import { effectiveFamily } from "./ingest/family.js";

// ---- Internal types (PLAN §3.1) ----

export type SourceId = "claude-file" | "codex-file" | "local-log" | "agy-log" | "bb-events";

export const RECOVERED = 1;
export const BACKFILLED = 2;
export const ESTIMATED = 4;

/** Prompt-size band edges (PLAN §3.7); a row's band is the number of edges strictly below its prompt. */
export const BAND_EDGES = [100_000, 272_000] as const;
export const bandOf = (promptTokens: number): number => BAND_EDGES.filter((edge) => edge < promptTokens).length;

export type UsageRow = {
  key: string;
  writeSplit?: boolean;
  providerThreadId?: string;
  ts: number;
  threadId: string; // "" outside bb
  projectId: string; // "" unknown, "~outside", "~local-calls"
  provider: string;
  model: string; // "unknown" when unknown
  tier: string; // pricing tier after normalisation
  tierRaw: string;
  promptTokens: number; // fresh + read + write
  band: number;
  conv: string; // "" main conversation; subagent/native-child file id otherwise
  freshIn: number;
  cacheRead: number;
  cacheWriteShort: number;
  cacheWriteLong: number;
  output: number;
  reasoning: number; // informational, inside output
  turnId: string | null;
  source: SourceId;
  flags: number;
};

export type ThreadDtoLike = {
  id: string;
  projectId?: string | null;
  providerId?: string | null;
  parentThreadId?: string | null;
  lifecycleOwnerThreadId?: string | null;
  sourceThreadId?: string | null;
  title?: string | null;
  titleFallback?: string | null;
  createdAt?: string | number | null;
  archivedAt?: string | number | null;
  deletedAt?: string | number | null;
};

export type ApplyResult = { inserted: number; updated: number; touchedThreads: string[] };

// ---- Shared schemas ----

export const USAGE_TAG = "usage";
const tags = () => [USAGE_TAG];
const num = z.number();
const count = z.number().int().nonnegative();
const nullableNum = num.nullable();

export const costSchema = z.object({
  usd: nullableNum,
  tokens: z.object({ freshIn: num, cacheRead: num, cacheWrite: num, output: num }),
  estimated: z.boolean(),
  partial: z.boolean(),
});
export type Cost = z.infer<typeof costSchema>;

export const savingSchema = z.object({ usd: nullableNum, tokens: num, partial: z.boolean(), excludesOwnCost: z.boolean() });
export type Saving = z.infer<typeof savingSchema>;

export const backfillSchema = z.object({ processedThreads: count, totalThreads: count, done: z.boolean(), startedAt: nullableNum });
export const compactionSchema = z.object({
  id: z.string(), threadId: z.string(), title: z.string(), at: num, beforeTokens: num, afterTokens: num,
  origin: z.enum(["bb", "idle-compact"]), saving: savingSchema,
});

export const ratesSchema = z.object({
  input: num.min(0), output: num.min(0), cacheRead: num.min(0), cacheWriteShort: num.min(0), cacheWriteLong: num.min(0),
});
export type Rates = z.infer<typeof ratesSchema>;

export const rangeSchema = z.enum(["day", "week", "month", "3m"]);
export type Range = z.infer<typeof rangeSchema>;

const threadIds = z.array(z.string().min(1)).min(1, "Pass at least one thread ID.").max(2000, "Pass at most 2000 thread IDs per call; a larger set needs several calls, and a thread shared between them counts in each.");

// ---- Public RPC (PLAN §6.1) ----

const costsInput = z.object({ threadIds, includeDescendants: z.boolean() });
// costs.sum only: breakdown adds per-thread and per-model rows to the total.
const breakdown = z.boolean().optional();
const costsSumInput = costsInput.extend({ breakdown });
// Time-window form: a call counts only while its thread was inside one of its spans (to: null = until now).
const span = z.object({ threadId: z.string().min(1), from: z.number().int().nonnegative(), to: z.number().int().nonnegative().nullable() })
  .refine(s => s.to === null || s.to >= s.from, { message: "to must be null (until now) or not earlier than from." });
const costsSpansInput = z.object({ spans: z.array(span).min(1, "Pass at least one span.").max(2000, "Pass at most 2000 spans per call."), includeDescendants: z.boolean(), breakdown });
const sumThread = z.object({ threadId: z.string(), title: z.string(), model: z.string(), cost: costSchema });
const sumModel = z.object({ provider: z.string(), model: z.string(), cost: costSchema, calls: count });

const threadCostSchema = z.object({
  threadId: z.string(), own: costSchema, total: costSchema, descendantCount: count, updatedAt: num,
});

// ---- UI RPC ----

const topThreadItem = z.object({
  threadId: z.string(), title: z.string(), projectId: z.string(), provider: z.string(), own: costSchema, total: costSchema,
  calls: count, tokens: num, rangeCost: costSchema, model: z.string(), projectName: z.string().nullable(), childCount: count,
});

const heatmapCell = z.object({
  weekday: count.max(6), hour: count.max(23), usd: nullableNum, tokens: num, calls: count,
});

export const watchlistItemSchema = z.object({
  threadId:z.string(), title:z.string(), provider:z.string(), model:z.string(), contextTokens:num,
  callsLastHour:count, readCostPerCallUsd:nullableNum, costLastHourUsd:nullableNum, lastCallAt:num,
});
export const wakeCostSchema = z.object({
  threadId:z.string(), provider:z.string(), model:z.string(), contextTokens:nullableNum,
  lastCallAt:nullableNum, idleMinutes:nullableNum, ttlMinutes:num, ttlSource:z.enum(['observed','assumed']),
  cacheLikelyExpired:z.boolean().nullable(), coldCostUsd:nullableNum, warmCostUsd:nullableNum,
});

const limitPart = z.object({ usd: num, calls: count });
/** A limit counts as running out only when the use projected to its reset is this percent of what is left: it still runs out at a tenth less spend. */
export const RUN_OUT_MARGIN = 110;
export const limitWindowSchema = z.object({
  id: z.string(), label: z.string(), kind: z.string(), model: z.string().nullable(), usedPercent: num, resetsAt: nullableNum,
  startsAt: nullableNum, elapsedShare: nullableNum, forecastPercent: nullableNum, runsOutAt: nullableNum,
  stale: z.boolean().optional(), seenAt: num.optional(),
  usage: z.object({ heavy: limitPart, other: limitPart, heavyShare: nullableNum, usdPerPercent: nullableNum, partial: z.boolean(),
    // Spend per hour over the last seven days, in the window's model scope; set for windows of a week or longer.
    recentUsdPerHour: nullableNum.optional() }).nullable(),
});
/** A plan size to check: not set, or the price of 1% of the weekly limit jumped from `baseline` while the size stayed. */
export const sizeAlertSchema = z.discriminatedUnion('kind', [
  // `fallback`: a size for the whole provider stands in meanwhile.
  z.object({ kind: z.literal('unset'), fallback: z.boolean() }),
  z.object({ kind: z.literal('changed'), price: num, baseline: num, size: num }),
]);
export const limitsSchema = z.object({
  heavyModels: z.array(z.string()),
  /** Target ceiling for the heavy-model share of cost, as a fraction; null when the user turned it off. */
  heavyTarget: nullableNum,
  accounts: z.array(z.object({
    providerId: z.string(), label: z.string(), plan: z.string().nullable(), planId: z.string().nullable().optional(), multiplier: nullableNum.optional(), status: z.string(), message: z.string().nullable(),
    observedAt: nullableNum, windows: z.array(limitWindowSchema), stale: z.boolean().optional(), sizeAlert: sizeAlertSchema.nullable().optional(),
  })),
});

const source = z.object({ pluginId: z.string(), resourceId: z.string() });
export const roomQuerySchema = z.strictObject({
  providerId: z.string().min(1), modelId: z.string().min(1), familyKey: z.string().min(1).optional(),
  route: z.enum(['direct', 'pooled']),
});
export const roomQueryKey = ({ providerId, modelId, familyKey, route }: z.infer<typeof roomQuerySchema>) =>
  JSON.stringify([providerId, modelId, familyKey ?? null, route]);
export const limitsGetInput = z.object({
  hostId: z.string().min(1).optional(),
  roomFor: z.array(roomQuerySchema).max(32)
    .refine(rows => new Set(rows.map(roomQueryKey)).size === rows.length, 'Duplicate roomFor query').optional(),
}).refine(input => input.roomFor === undefined || input.hostId !== undefined, 'roomFor requires hostId');
const roomIdentity = roomQuerySchema.extend({
  hostId: z.string().min(1),
  coverage: z.object({ usable: count.nullable(), measured: count.nullable(), paidKeys: count.nullable() }),
});
const roomReason = z.enum(['routing_unverified', 'no_usable_accounts', 'paid_keys_only', 'account_unverified', 'incomplete_windows']);
const limitingWindow = z.object({ accountId: z.string(), key: z.string(), usedPercent: num, observedAt: num, resetsAt: num, lengthMs: num });
export const roomScoreSchema = z.discriminatedUnion('state', [
  roomIdentity.extend({
    state: z.literal('known'), score: z.number().finite().nonnegative(), reasonCode: z.null(),
    observedAt: num, validUntil: num, windows: z.array(limitingWindow).min(1),
  }),
  roomIdentity.extend({
    state: z.literal('unknown'), score: z.null(), reasonCode: roomReason,
    observedAt: z.null(), validUntil: z.null(), windows: z.tuple([]),
  }),
]);
/** Public `limits.get` v1: fields are only ever added; a breaking change gets a new method name. Semantics in README. */
export const limitsGetSchema = z.object({
  version: z.literal(1), now: num, roomScores: z.array(roomScoreSchema).max(32).optional(),
  accounts: z.array(z.object({
    accountId: z.string(), providerId: z.string(), label: z.string(), plan: z.string().nullable(),
    host: z.object({ id: z.string(), name: z.string() }).nullable(), source: source.nullable(), sources: z.array(source),
    status: z.string(), message: z.string().nullable(), observedAt: nullableNum, stale: z.boolean(),
    windows: z.array(z.object({
      key: z.string(), id: z.string(), label: z.string(), kind: z.string(), model: z.string().nullable(), usedPercent: num, resetsAt: nullableNum,
      startsAt: nullableNum, lengthMs: nullableNum, elapsedShare: nullableNum, forecastPercent: nullableNum, pace: nullableNum, runsOutAt: nullableNum,
      room: z.boolean().nullable(),
      forecast: z.object({
        method: z.enum(['previous-window', 'recent-spend', 'window-average']).nullable(),
        reason: z.enum(['exhausted', 'no-reset', 'too-early', 'no-previous-window']).nullable(),
        usdPerHour: nullableNum, usdPerPercent: nullableNum,
      }),
      asOf: num, stale: z.boolean(), seenAt: nullableNum,
    })),
  })),
});

/** `limits.room.v2`: exact candidates in, a route-aware state per candidate out. Times are epoch milliseconds (UTC). */
export const roomCandidateSchema = z.strictObject({
  providerId: z.string().min(1), modelId: z.string().min(1), familyKey: z.string().min(1).optional(),
});
export const roomCandidateKey = ({ providerId, modelId, familyKey }: z.infer<typeof roomCandidateSchema>) =>
  JSON.stringify([providerId, modelId, familyKey ?? null]);
export const roomV2Input = z.strictObject({
  hostId: z.string().min(1),
  candidates: z.array(roomCandidateSchema).min(1).max(32)
    .refine(rows => new Set(rows.map(roomCandidateKey)).size === rows.length, 'Duplicate candidate')
    // A model that names its own family cannot be measured by another one.
    .refine(rows => rows.every(row => !effectiveFamily(row.providerId, row.modelId, row.familyKey).conflict), 'familyKey contradicts the family the model names'),
});
export const roomV2UnknownReasons = ['route_unverified', 'account_unverified', 'incomplete_windows', 'paid_keys_only', 'no_usable_accounts', 'source_unavailable'] as const;
const roomV2Identity = roomCandidateSchema.extend({ route: z.enum(['direct', 'pooled', 'unknown']) });
/** Ready and exhausted stand only for a route that was confirmed. */
const roomV2Confirmed = roomCandidateSchema.extend({ route: z.enum(['direct', 'pooled']) });
export const roomV2ResultSchema = z.discriminatedUnion('state', [
  roomV2Confirmed.extend({ state: z.literal('ready'), score: z.number().finite().positive(), observedAt: num, validUntil: num }),
  roomV2Confirmed.extend({ state: z.literal('exhausted'), observedAt: num, validUntil: num, retryAt: nullableNum }),
  roomV2Identity.extend({ state: z.literal('unknown'), reasonCode: z.enum(roomV2UnknownReasons) }),
]);
export const roomV2Schema = z.strictObject({
  version: z.literal(2), hostId: z.string().min(1), results: z.array(roomV2ResultSchema).max(32),
});

/** `limits.preferred.v1`: no candidates in; every provider the host sees, ranked, and the preferred one. */
export const preferredInput = z.strictObject({ hostId: z.string().min(1).optional() });
const providerRoute = z.strictObject({ providerId: z.string().min(1), route: z.enum(['direct', 'pooled']) });
const readyProvider = providerRoute.extend({ state: z.literal('ready'), score: z.number().finite().positive(), observedAt: num, validUntil: num });
export const preferredProviderSchema = z.discriminatedUnion('state', [
  readyProvider,
  providerRoute.extend({ state: z.literal('exhausted'), observedAt: num, validUntil: num, retryAt: nullableNum }),
  providerRoute.extend({ route: z.enum(['direct', 'pooled', 'unknown']), state: z.literal('unknown'), reasonCode: z.enum(roomV2UnknownReasons) }),
]);
export const preferredSchema = z.strictObject({
  version: z.literal(1), hostId: z.string().min(1), now: num,
  preferred: readyProvider.nullable(), providers: z.array(preferredProviderSchema).max(64),
});

/** `limits.forecast.v1`: one weekly forecast over every subscription of a machine, and each project's share of the spend. */
export const forecastInput = z.strictObject({ hostId: z.string().min(1).optional() });
export const forecastUnknownReasons = ['no_subscriptions', 'collection_failed', 'not_fresh', 'too_early', 'plan_size_unknown'] as const;
const sharesKnown = z.strictObject({
  state: z.literal('known'), period: z.strictObject({ from: num, to: num }),
  projects: z.array(z.strictObject({ projectId: z.string().min(1), percent: num })), outsidePercent: num, partial: z.boolean(),
});
const forecastShares = z.discriminatedUnion('state', [
  sharesKnown,
  z.strictObject({ state: z.literal('unknown'), reasonCode: z.enum(['no_spend', 'backfill_running']) }),
]);
const forecastUsualShares = z.discriminatedUnion('state', [
  sharesKnown,
  z.strictObject({ state: z.literal('unknown'), reasonCode: z.enum(['no_history', 'no_spend', 'backfill_running']) }),
]);
const forecastWho = { version: z.literal(1), hostId: z.string().min(1), now: num };
export const forecastSchema = z.discriminatedUnion('state', [
  z.strictObject({
    ...forecastWho, state: z.literal('known'), forecastPercent: num, measuredAt: num,
    subscriptions: z.array(z.strictObject({ accountId: z.string(), providerId: z.string(), label: z.string(), size: num, forecastPercent: num, resetsAt: num })).min(1),
    shares: forecastShares, usualShares: forecastUsualShares,
  }),
  z.strictObject({ ...forecastWho, state: z.literal('unknown'), reasonCode: z.enum(forecastUnknownReasons), accounts: z.array(z.strictObject({ accountId: z.string(), label: z.string() })) }),
]);

/** The previous period as the page needs it: its aggregates, and the number of merged PRs in place of the card and PR rows. */
const pagePreviousSchema = periodSchema.omit({ cards: true, prs: true }).extend({ prCount: z.number() });

export const rpcContract = defineRpcContract({
  "delivery.economics.v1": { tags, input: deliveryInput, output: deliveryOutput },
  "delivery.projects": { input:z.object({}), output:z.object({ projects:z.array(z.object({id:z.string(),name:z.string()})) }) },
  // `timeZone` is the server's: the windows are cut in it, so the page names their days in it.
  "delivery.page": { input:z.object({projectId:z.string().min(1),range:rangeSchema}), output:deliveryOutput.extend({previous:pagePreviousSchema,timeZone:z.string()}) },
  "delivery.trend": { input:z.object({projectId:z.string().min(1),range:rangeSchema,to:z.iso.datetime({offset:true})}), output:z.object({periods:z.array(trendPeriodSchema)}) },
  limits:{tags,input:z.object({}),output:limitsSchema},
  'limits.get': { tags, input: limitsGetInput, output: limitsGetSchema },
  'limits.room.v2': { tags, input: roomV2Input, output: roomV2Schema },
  'limits.preferred.v1': { tags, input: preferredInput, output: preferredSchema },
  'limits.forecast.v1': { tags, input: forecastInput, output: forecastSchema },
  // One global setting at a time; the value is validated by that setting's own schema on the server.
  'config.get': { input: z.object({}), output: z.object({ values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }) },
  'config.options': { input: z.object({}), output: z.object({ referenceModels: z.array(z.object({ model: z.string(), label: z.string(), provider: z.string().nullable() })) }) },
  // The user says the flagged plan size is right.
  'plan.accept': { input: z.object({ providerId: z.string().min(1) }), output: z.object({ ok: z.literal(true) }) },
  // `key` is checked against settings.ts on the server; importing it here would cycle through the price table.
  'config.set': { input: z.object({ key: z.string().min(1), value: z.union([z.string(), z.number(), z.boolean()]) }), output: z.object({ ok: z.literal(true) }) },
  watchlist:{tags,input:z.object({}),output:z.object({items:z.array(watchlistItemSchema).max(20)})},
  wakeCost:{tags,input:z.object({threadId:z.string().min(1)}),output:wakeCostSchema},
  "costs.threads": {
    tags,
    input: costsInput,
    output: z.object({ priceVersion: z.string(), threads: z.array(threadCostSchema) }),
  },
  "costs.sum": {
    tags,
    input: z.union([costsSumInput, costsSpansInput]),
    output: z.object({ priceVersion: z.string(), cost: costSchema, threadCount: count, updatedAt: num, threads: z.array(sumThread).optional(), models: z.array(sumModel).optional() }),
  },
  summary: {
    tags,
    // `compactions` adds the period's list, so the page shows it and `compactionSavings` from one read.
    input: z.object({ range: rangeSchema, by: z.enum(["provider", "model"]), projectId: z.string().optional(), compactions: z.boolean().optional() }),
    output: z.object({
      range: rangeSchema, from: num, to: num,
      buckets: z.array(z.object({ start: num, series: z.record(z.string(), costSchema.extend({ calls: count })), localSavedUsd: num.optional() })),
      kpis: z.object({
        spendUsd: nullableNum, spendPrevUsd: nullableNum, tokens: num, tokensPrev: nullableNum,
        calls: count, callsPrev: count.nullable(), threads: count, medianThreadUsd: nullableNum,
        perCallUsd: nullableNum, cacheHitRate: nullableNum, estimated: z.boolean(), partial: z.boolean(),
      }),
      mix: z.object({
        rows: z.array(z.object({
          component: z.enum(["freshIn", "cacheWrite", "cacheRead", "output"]),
          tokens: num, usd: nullableNum, usdPerMTok: nullableNum,
        })),
        reasoningTokens: num,
      }),
      heatmap: z.object({ cells: z.array(heatmapCell), busiest: heatmapCell.nullable() }),
      totals: costSchema,
      previous: costSchema.nullable(),
      cacheReadShare: nullableNum,
      breakdown: z.array(z.object({ key: z.string(), label: z.string(), provider: z.string(), cost: costSchema, calls: count, members: z.array(z.object({ model: z.string(), cost: costSchema, calls: count })).optional() })),
      compactionSavings: savingSchema,
      compactions: z.array(compactionSchema).optional(),
      localSavings: savingSchema.extend({ referenceModel: z.string() }),
    }),
  },
  topThreads: {
    tags,
    input: z.object({ range: rangeSchema, offset: z.number().int().min(0), limit: z.number().int().min(1).max(50), projectId: z.string().optional() }),
    output: z.object({ items: z.array(topThreadItem), hasMore: z.boolean() }),
  },
  projects: {
    tags,
    input: z.object({}),
    output: z.object({ items: z.array(z.object({ projectId: z.string(), name: z.string() })) }),
  },
  // The import banner alone: `status` also counts and groups whole tables.
  backfill: { tags, input: z.object({}), output: backfillSchema },
  status: {
    tags,
    input: z.object({}),
    output: z.object({
      sources: z.array(z.object({
        id: z.string(), lastIngestAt: nullableNum, rows: count, lastError: z.string().nullable(), state: z.string(),
      })),
      loop: z.object({ p99Ms: num.nonnegative(), maxMs: num.nonnegative() }).optional(),
      backfill: backfillSchema,
      degradedThreads: count,
      disk: z.object({ bytes: num, pages: num, freePages: num, rows: z.record(z.string(), num) }),
    }),
  },
  prices: {
    tags,
    input: z.object({}),
    output: z.object({
      version: z.string(),
      entries: z.array(z.object({ model: z.string(), rates: ratesSchema, overridden: z.boolean(), verified: z.boolean() })),
    }),
  },
  setPriceOverride: {
    input: z.object({ model: z.string().min(1), rates: ratesSchema.partial().nullable() }),
    output: z.object({ ok: z.literal(true) }),
  },
  prune: {
    input: z.object({}),
    output: z.object({ deletedRows: count }),
  },
});

export type TokenomosRpcContract = typeof rpcContract;
