import { z } from "zod";
import { ciInsightsSchema } from "./ci-insights";
import { rangeSchema } from "./date-range";
import { commitActivitySchema } from "./commit-activity";

export const repositorySchema = z.string().max(200).regex(
  /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/,
  "Use a GitHub repository in owner/repo format",
);
const seriesSchema = z.array(z.object({ date: z.iso.datetime(), value: z.number().nonnegative().nullable() }));
/** A history chart series; `parts` splits `value` into components charted side by side (e.g. additions and deletions). */
const trendSeriesSchema = z.array(z.object({ date: z.iso.datetime(), value: z.number().nonnegative().nullable(), parts: z.array(z.object({ key: z.string(), value: z.number().nonnegative() })).optional(), count: z.number().int().nonnegative().optional() }));
const metricSchema = z.object({
  value: z.number().nonnegative().nullable(),
  detail: z.string(),
  error: z.string().nullable(),
  series: seriesSchema.nullable(),
  seriesError: z.string().nullable(),
});
const timestampSchema = z.iso.datetime({ offset: true });
export const secureUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}, "Expected an HTTPS link without embedded credentials");
/** What the published numbers rest on: windows read past their fresh bound, sources carried from an earlier complete load, and the oldest data behind them. */
export const qualitySchema = z.object({
  state: z.enum(["ok", "degraded"]), staleWindows: z.number().int().nonnegative(),
  staleSources: z.array(z.object({ source: z.string(), asOf: z.iso.datetime() })),
  oldestDataAt: z.iso.datetime().nullable(), windows: z.object({ stored: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
  /** Draft-rejection candidates counted as failures because their jobs could not be read yet. */
  uncheckedDrafts: z.number().int().nonnegative().optional(),
});
export type Quality = z.infer<typeof qualitySchema>;
/** Per repository wait information joined at read time next to a snapshot; never stored in it. */
export const refreshSchema = z.object({
  state: z.enum(["ok", "degraded", "waiting", "catching-up"]), reason: z.string().nullable(), until: z.iso.datetime().nullable(),
  windows: z.object({ stored: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).nullable(),
});
export type Refresh = z.infer<typeof refreshSchema>;
export const metricsSchema = z.object({
  repository: z.string(),
  updatedAt: z.string(),
  publishedAt: z.string().nullable().optional(),
  quality: qualitySchema.optional(),
  refresh: refreshSchema.optional(),
  range: rangeSchema,
  /** Set when the CI figures reach past `range.until`: completed runs were added after the verified read. */
  ciRange: rangeSchema.optional(),
  pending: z.array(z.string()).optional(),
  /** CI run-history listing progress while `ci` is pending; absent otherwise (older snapshots omit it). */
  loading: z.object({ runs: z.number().int().nonnegative(), done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).nullable().optional(),
  deployments: metricSchema,
  pullRequests: metricSchema,
  pullRequestsCreated: metricSchema,
  commitActivity: commitActivitySchema,
  ci: metricSchema,
  ciInsights: ciInsightsSchema.nullable().optional(),
  /** Extra history charts; optional so stored snapshots still parse, and each series appears once its source (CI runs or commits) has loaded. */
  trends: z.object({
    durationMedian: trendSeriesSchema, durationP90: trendSeriesSchema, runs: trendSeriesSchema, failedRuns: trendSeriesSchema,
    startDelay: trendSeriesSchema, commits: trendSeriesSchema, lines: trendSeriesSchema,
    /** The run-based series again per workflow (only workflows with runs in range), so one busy workflow cannot swamp the rest. */
    workflows: z.array(z.object({
      id: z.number().int().positive(), name: z.string(), total: z.number().int().nonnegative(), successMs: z.number().nonnegative(),
      durationMedian: trendSeriesSchema, durationP90: trendSeriesSchema, runs: trendSeriesSchema, failedRuns: trendSeriesSchema, startDelay: trendSeriesSchema,
      /** The same series per event (main event first); optional so stored snapshots still parse. */
      events: z.array(z.object({
        event: z.string(), total: z.number().int().nonnegative(), successMs: z.number().nonnegative(),
        durationMedian: trendSeriesSchema, durationP90: trendSeriesSchema, runs: trendSeriesSchema, failedRuns: trendSeriesSchema, startDelay: trendSeriesSchema,
      })).optional(),
    })),
  }).partial().optional(),
  ciOutcomes: z.record(z.string(), z.number().int().nonnegative()).nullable(),
  reviewQueue: z.object({
    total: z.number().int().nonnegative().nullable(),
    items: z.array(z.object({ number: z.number().int().positive(), title: z.string(), createdAt: timestampSchema, url: secureUrlSchema })).max(5),
    error: z.string().nullable(),
  }),
  production: z.object({
    deployment: z.object({ environment: z.string(), ref: z.string(), state: z.string(), createdAt: timestampSchema, updatedAt: timestampSchema, url: secureUrlSchema }).nullable(),
    error: z.string().nullable(),
  }),
});
export type Metrics = z.infer<typeof metricsSchema>;
export const metricsProgressSchema = z.object({
  // order: the collection's configured repositories in display order, so streamed results keep their place.
  selection: z.string(), startedAt: z.number(), order: z.array(z.string()).optional(), metrics: metricsSchema.extend({ projectName: z.string().nullable() }),
});

