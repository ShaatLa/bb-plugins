import { z } from 'zod';
const costSchema = z.object({ usd:z.number().nullable(), tokens:z.object({freshIn:z.number(),cacheRead:z.number(),cacheWrite:z.number(),output:z.number()}), partial:z.boolean(), estimated:z.boolean() });

const iso = z.iso.datetime({ offset: true });
export const deliveryInput = z.object({ projectId: z.string().min(1), from: iso, to: iso }).refine(x => Date.parse(x.from) <= Date.parse(x.to), 'from must not follow to');
const span = z.object({ from: iso, to: iso.nullable() });
export const cardSchema = z.object({ key: z.string(), title: z.string(), type: z.enum(['task','epic']), closedAt: iso.nullable(), outcome: z.enum(['done','canceled']).nullable(), statuses: z.array(z.object({ status: z.string().nullable(), from: iso, to: iso.nullable() })), sessions: z.array(z.object({ threadId: z.string(), role: z.string().nullable(), spans: z.array(span) })), reviews: z.array(z.object({ kind: z.enum(['code','plan']), verdict: z.enum(['approve','changes']), at: iso })), prs: z.array(z.object({ repository: z.string(), number: z.number(), url: z.string(), role: z.string(), state: z.string().nullable(), mergedAt: iso.nullable(), openedAt: z.string().nullable().optional(), additions: z.number().nullable().optional(), deletions: z.number().nullable().optional(), changedFiles: z.number().nullable().optional() })), pauses: z.array(z.object({ reason: z.string(), from: iso, to: iso.nullable() })).optional(), gaps: z.array(z.string()) });
export const managerSchema = z.object({ trackerId:z.string(), threadId:z.string().nullable(), from:iso.nullable(), to:iso.nullable() });
export const historySchema = z.object({ cards: z.array(cardSchema), managers:z.array(managerSchema).optional(), nextCursor: z.string().nullable() });
export type ExportManager = z.infer<typeof managerSchema>;
export const projectsSchema = z.object({ projects: z.array(z.object({ id: z.string(), name:z.string().optional(), prefix:z.string().optional(), linkedBbProjectId: z.string().nullable(), statuses: z.array(z.object({ id: z.string() })).optional(), workflowPolicy: z.object({ notStartedStatuses: z.array(z.string()).optional(), closedStatuses: z.array(z.string()).optional(), doneStatus: z.string().nullable().optional(), canceledStatus: z.string().nullable().optional() }).optional() })) });
const nullable = z.number().nullable();
const coverage = z.object({ partial: z.boolean(), reasons: z.array(z.string()) });
const estimateCoverage = coverage.extend({ estimated:z.boolean() });
const stat = z.object({ value: nullable, samples: z.number(), partial: z.boolean(), estimated:z.boolean() });
const share = z.object({value:nullable, partial:z.boolean(), estimated:z.boolean()});
const losses = z.object({ canceled: z.object({ cost: costSchema, cards: z.number() }), failed: z.object({ cost: costSchema, sessions: z.number() }).nullable() });
/** One model inside one role. Null values mean too few sessions (or, for the executor, reviewed tasks) for a conclusion. */
const modelRow = z.object({ role: z.enum(['executor','review','plan-review','critic']), model: z.string(), sessions: z.number(), medianUsd: stat.nullable(), medianWorkMs: stat.nullable(), reviewed: nullable, firstApprovals: nullable, firstApprovalFraction: nullable });
/** The part of CI Dashboard's buildTimes.v1 answer the PR path reads. */
export const buildTimesSchema = z.object({ checkedAt: z.string().nullable(), stale: z.boolean(), coveredSince: z.string().nullable(), items: z.array(z.object({ ref: z.string(), status: z.string(), buildMs: z.number().nullable(), queueMs: z.number().nullable(), reruns: z.number().nullable() })) });
/** Parts of one task's cycle. They never overlap: agent work wins over an owner wait, an owner wait over a pause. */
const timeShares = z.object({ work: z.number(), ownerWait: z.number(), pause: z.number(), other: z.number() });
const timeSplit = z.object({ ownerWaitMs: z.number(), pauseMs: z.number(), otherMs: z.number(), shares: timeShares.nullable(), coverage });
const cardTime = z.object({ shares: timeShares.nullable(), samples: z.number(), coverage });
const prRow = z.object({ repository:z.string(), number:z.number(), url:z.string(), cost:costSchema, split:z.boolean(), partial:z.boolean(), cards: z.array(z.object({ key:z.string(), title:z.string() })), openToMergeMs:nullable, additions:nullable, deletions:nullable, changedFiles:nullable, buildMs:nullable, queueMs:nullable, reruns:nullable, ciPartial:z.boolean() });
const prSummary = z.object({ merged: z.number(), openToMergeMs: stat, changedLines: stat, changedFiles: stat, buildMs: stat, queueMs: stat, reruns: z.object({ total: nullable, prs: nullable, samples: z.number(), partial: z.boolean() }) });
export const periodSchema = z.object({ from: z.string(), to: z.string(), available: z.boolean(), coverage, projectSpend: costSchema.nullable(), directSpend: costSchema.nullable(), coordination: costSchema.nullable(), doneCards: z.number().nullable(), fullCostPerDoneCardUsd: nullable, fullCostCoverage: estimateCoverage, medianDirectUsd:stat, medianCycleMs:stat, medianWorkMs:stat, medianPrUsd:stat, reworkShare:share, spendGroups:z.array(z.object({role:z.string(),total:costSchema,share})), cards: z.array(z.object({ key:z.string(), title:z.string(), type:z.enum(['task','epic']), reviewCount:z.number(), closedAt:iso.nullable(), outcome:z.string().nullable(), directCost:costSchema, cycleMs:nullable, cycleCoverage:coverage, workMs:nullable, sessionCount:nullable, coverage, timeSplit: timeSplit.nullable() })), cardTime, prs: z.array(prRow), prSummary, prCoverage: coverage, roles: z.array(z.object({ role:z.string(), total:costSchema, share, sessions:z.number(), medianUsd:stat, p90Usd:stat, medianWorkMs:stat, medianLifetimeMs:stat, medianTokens:stat })), quality: z.object({ firstApprovals:z.number().nullable(), reviewed:z.number().nullable(), withoutVerdict:z.number().nullable(), firstApprovalFraction:nullable, rework:costSchema.nullable(), coverage }), /** `changes` code verdicts recorded inside the period; rework spend can follow an earlier one. */ codeRejections: nullable, losses: losses.nullable(), models: z.array(modelRow) });
export const deliveryOutput = z.object({ version:z.literal(1), trackerId:z.string(), bbProjectId:z.string().nullable(), sharedSpendPool:z.boolean().nullable(), priceVersion:z.string(), current:periodSchema, previous:periodSchema, comparison:z.object({full:nullable,direct:nullable,cycle:nullable,quality:nullable,closed:nullable,pr:nullable}), differencesCoverage:estimateCoverage, differences:z.object({ projectSpendUsd:nullable, directSpendUsd:nullable, coordinationUsd:nullable, doneCards:nullable, fullCostPerDoneCardUsd:nullable, firstApprovalFraction:nullable, reworkUsd:nullable }) });

/** One past period of the trend window: only what the six numbers need. `prCount` counts merged PRs with or without a price. */
export const trendPeriodSchema = periodSchema.pick({from:true,to:true,available:true,fullCostPerDoneCardUsd:true,fullCostCoverage:true,doneCards:true,medianDirectUsd:true,medianCycleMs:true,medianPrUsd:true,prCoverage:true,quality:true}).extend({prCount:z.number()});

// Export contracts are projections of the same history and report schemas.
export const exportCardSchema = cardSchema.pick({key:true,type:true,gaps:true,reviews:true}).extend({outcome:periodSchema.shape.cards.element.shape.outcome,economics:periodSchema.shape.cards.element.omit({title:true}).nullable()});
export const exportSessionSchema = cardSchema.shape.sessions.element.extend({cardKey:cardSchema.shape.key});
export const exportPrSchema = periodSchema.shape.prs.element.omit({url:true,cards:true}).extend({cardKeys:z.array(cardSchema.shape.key)});
export const exportSpendSchema = z.object({threadId:cardSchema.shape.sessions.element.shape.threadId,from:z.number(),to:z.number(),hourly:z.boolean(),cost:periodSchema.shape.projectSpend.unwrap()});
export const exportManifestSchema = deliveryOutput.pick({version:true,trackerId:true,bbProjectId:true,sharedSpendPool:true,priceVersion:true}).extend({bbProjectId:z.string(),sharedSpendPool:z.boolean(),from:periodSchema.shape.from,to:periodSchema.shape.to,coverage:periodSchema.shape.coverage,cardTime:periodSchema.shape.cardTime,prSummary:periodSchema.shape.prSummary,prCoverage:periodSchema.shape.prCoverage,losses:periodSchema.shape.losses,models:periodSchema.shape.models});
export type ExportCard = z.infer<typeof exportCardSchema>;
export type ExportSession = z.infer<typeof exportSessionSchema>;
export type ExportPr = z.infer<typeof exportPrSchema>;
export type ExportSpend = z.infer<typeof exportSpendSchema>;
export type ExportManifest = z.infer<typeof exportManifestSchema>;
