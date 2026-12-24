import { z } from "zod";

export const repositorySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine(
    (value) => ![".", ".."].includes(value.split("/")[1]!),
    "Invalid repository",
  )
  .transform((value) => value.toLowerCase());
export const prUrlSchema = z
  .string()
  .url()
  .refine(
    (value) =>
      /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/.test(
        value,
      ),
    "Use a full https://github.com/owner/repo/pull/number URL",
  )
  .refine((value) => {
    const match = value.match(
      /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([0-9]+)$/,
    );
    return Boolean(
      match &&
        repositorySchema.safeParse(match[1]).success &&
        Number.isSafeInteger(Number(match[2])),
    );
  }, "Invalid repository or PR number");
const names = z
  .array(z.string().trim().min(1).max(200))
  .max(50)
  .refine(
    (values) => new Set(values).size === values.length,
    "Duplicate names",
  );
export const overlapRuleSchema = z.object({ pattern: z.string().trim().min(1).max(500), match: z.enum(["added", "changed"]) }).strict();
export const overlapSchema = z.object({ pr: z.object({ repository: repositorySchema, number: z.number().int().positive() }).strict(), otherTaskKey: z.string(), otherPr: z.object({ repository: repositorySchema, number: z.number().int().positive() }).strict(), rule: overlapRuleSchema.nullable(), files: z.array(z.string()) }).strict();
export type Overlap = z.infer<typeof overlapSchema>;
const portableGitSyncConfig = z
  .object({
    overlapRules: z.array(overlapRuleSchema).max(50).optional(),
    // Absent means "follow the rules": see `overlapEnabled`.
    overlapEnabled: z.boolean().optional(),
    enabled: z.boolean().default(false),
    repositories: z.array(repositorySchema).max(30).default([]),
    pollMinutes: z.number().int().min(1).max(60).default(5),
    lookbackDays: z.number().int().min(1).max(365).default(30),
    titleDiscovery: z.boolean().default(true),
    requiredChecks: names.default([]),
    // Required contexts posted after CI by a project gate; `pr wait` reports them but never waits for them.
    prWaitIgnoredChecks: names.default([]),
    postMergeWorkflows: names.max(10).default([]),
    postMergeDays: z.number().int().min(1).max(90).default(7),
  })
  .strict();
const uniqueRepositories = (value: { repositories: string[] }) =>
  new Set(value.repositories).size === value.repositories.length;
export const archivedGitSyncConfigSchema = portableGitSyncConfig.refine(uniqueRepositories, "Duplicate repositories");
export const gitSyncConfigSchema = portableGitSyncConfig.extend({
  postMergeBranches: names.optional(),
}).refine(uniqueRepositories, "Duplicate repositories");

export function watchesDeploymentBase(config: Pick<GitSyncConfig, "postMergeBranches">, base: string | null | undefined): boolean {
  return !config.postMergeBranches?.length || !base?.trim() || config.postMergeBranches.includes(base);
}
export const prLinkSchema = z
  .object({
    taskId: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
    provider: z.literal("github").default("github"),
    host: z.literal("github.com").default("github.com"),
    repository: repositorySchema,
    number: z.number().int().positive(),
    url: prUrlSchema,
    remoteId: z.string().nullable().default(null),
    role: z.enum(["delivers", "design", "related"]).default("related"),
    part: z
      .string()
      .regex(/^[1-9][0-9]*\/[1-9][0-9]*$/)
      .nullable()
      .default(null),
    source: z.enum(["manual", "title", "environment", "evidence"]),
    confirmed: z.boolean(),
    excluded: z.boolean().default(false),
    // Set only by an explicit `pr link --owner`; discovery and relinks keep it. PR messages go to this session first.
    ownerThreadId: z.string().regex(/^thr_/).optional(),
    createdAt: z.iso.datetime({ precision: 3 }),
    updatedAt: z.iso.datetime({ precision: 3 }),
  })
  .strict()
  .superRefine((value, ctx) => {
    const parsed = parsePrUrl(value.url);
    if (
      parsed.repository !== value.repository ||
      parsed.number !== value.number
    )
      ctx.addIssue({
        code: "custom",
        message: "PR URL does not match repository/number",
      });
    if (value.part) {
      const [part, count] = value.part.split("/").map(Number);
      if (value.role !== "delivers" || part! > count! || count! > 1000)
        ctx.addIssue({
          code: "custom",
          message: "Part k/m requires delivers, 1 <= k <= m <= 1000",
        });
    }
  });
export function parsePrUrl(value: string) {
  const url = prUrlSchema.parse(value);
  const [, owner, repo, , number] = new URL(url).pathname.split("/");
  return {
    repository: `${owner}/${repo}`.toLowerCase(),
    number: Number(number),
  };
}
export function prIdentity(value: { repository: string; number: number }) {
  return `github:github.com:${value.repository.toLowerCase()}#${value.number}`;
}
const webUrl = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  }, "Expected a public HTTPS link");
export const checkSchema = z
  .object({
    name: z.string(),
    app: z.string(),
    appId: z.number().nullable(),
    sha: z.string(),
    url: webUrl.nullable(),
    state: z.enum([
      "passed",
      "failed",
      "pending",
      "skipped",
      "neutral",
      "cancelled",
      "unknown",
    ]),
    required: z.boolean().nullable(),
  })
  .strict();
export const coverageSchema = z
  .object({
    workflow: z.string(),
    state: z.enum(["pending", "passed", "failed", "skipped", "unknown"]),
    runId: z.number().nullable(),
    sha: z.string().nullable(),
    url: webUrl.nullable(),
    superseded: z.boolean(),
    originalRunId: z.number().nullable(),
    // When the shown run's latest attempt completed, and which attempt that was; absent on snapshots saved before.
    completedAt: z.string().nullable().optional(),
    attempt: z.number().int().positive().optional(),
  })
  .strict();
export const prSnapshotSchema = z
  .object({
    files: z.object({ entries: z.array(z.object({ filename: z.string(), status: z.enum(["added", "modified", "removed", "renamed"]), previous_filename: z.string().optional() }).strict()), truncated: z.boolean() }).optional(),
    repository: repositorySchema,
    number: z.number().int().positive(),
    remoteId: z.string(),
    url: prUrlSchema,
    title: z.string(),
    state: z.enum(["open", "draft", "merged", "closed"]),
    headSha: z.string().regex(/^[a-f0-9]{40}$/i),
    baseSha: z.string().regex(/^[a-f0-9]{40}$/i).optional(),
    mergeSha: z.string().nullable(),
    mergedAt: z.string().nullable(),
    // Open time and size; absent in a snapshot saved before 0.263.0, until the PR is read again.
    openedAt: z.string().optional(),
    additions: z.number().int().nonnegative().optional(),
    deletions: z.number().int().nonnegative().optional(),
    changedFiles: z.number().int().nonnegative().optional(),
    baseBranch: z.string(),
    updatedAt: z.string(),
    observedAt: z.iso.datetime({ precision: 3 }),
    checks: z.array(checkSchema),
    requirementsKnown: z.boolean(),
    ci: z.enum(["passing", "failing", "pending", "no_checks", "unknown"]),
    inMergeQueue: z.boolean().nullable().default(null),
    // The merge queue entry id; null when the PR is not queued, absent when the queue could not be read.
    queueEntryId: z.string().nullable().optional(),
    // When the current queue entry was enqueued; it names the entry's add event on the timeline.
    queueEnqueuedAt: z.string().nullable().optional(),
    autoMerge: z.boolean().nullable().default(null),
    mergeState: z.string().nullable(),
    mergeable: z.boolean().nullable(),
    review: z.string().nullable(),
    unresolvedThreads: z.number().int().nonnegative().nullable(),
    coverage: z.array(coverageSchema),
  })
  .strict();
export const prLinkStateSchema = z
  .object({
    link: prLinkSchema,
    snapshot: prSnapshotSchema.nullable(),
    stale: z.boolean(),
    error: z.string().nullable(),
  })
  .strict();
export type GitSyncConfig = z.infer<typeof gitSyncConfigSchema>;
/** Whether the shared-file rules apply. An absent key follows the rules, so configs saved before the key existed keep their behaviour. */
export const overlapEnabled = (config: Pick<GitSyncConfig, "overlapEnabled" | "overlapRules">) =>
  config.overlapEnabled ?? (config.overlapRules?.length ?? 0) > 0;
export type PrLink = z.infer<typeof prLinkSchema>;
export type PrSnapshot = z.infer<typeof prSnapshotSchema>;
export type PrLinkState = z.infer<typeof prLinkStateSchema>;
type Observation = Pick<PrSnapshot, "state" | "mergeSha" | "mergedAt" | "updatedAt" | "observedAt">
  & { coverage: readonly Pick<PrSnapshot["coverage"][number], "workflow" | "state" | "runId" | "sha">[]; baseBranch: string | null };
type FreshnessConfig = Pick<GitSyncConfig, "pollMinutes" | "postMergeDays" | "lookbackDays" | "postMergeWorkflows" | "postMergeBranches">;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MERGED_BACKSTOP_MS = 6 * HOUR_MS;
/** Freshness of a successful observation. Pending deployment work can make the scheduler check sooner. */
export function observationTtl(value: Observation, config: FreshnessConfig, now: number, waitingForDeploy = false): number | null {
  const poll = config.pollMinutes * 60_000;
  if (value.state === "merged" && value.mergedAt) {
    const cutoff = Date.parse(value.mergedAt) + config.postMergeDays * DAY_MS;
    if (now > cutoff) return null;
    const excluded = !watchesDeploymentBase(config, value.baseBranch);
    const settled = excluded || config.postMergeWorkflows.every((workflow) =>
      value.coverage.some((entry) => entry.workflow === workflow && ["passed", "failed", "skipped"].includes(entry.state)));
    if (!settled) return poll;
    const complete = config.postMergeWorkflows.length === 0 || excluded || (Boolean(value.baseBranch?.trim()) &&
      config.postMergeWorkflows.every((workflow) => value.coverage.some((entry) =>
        entry.workflow === workflow && entry.state === "passed" && entry.runId !== null && entry.runId !== undefined &&
        typeof entry.sha === "string" && /^[a-f0-9]{40}$/i.test(entry.sha))));
    const interval = !waitingForDeploy && complete && /^[a-f0-9]{40}$/i.test(value.mergeSha ?? "") ? MERGED_BACKSTOP_MS : HOUR_MS;
    // Keep an in-window read before the cutoff even when the ordinary backstop is later.
    return Math.max(poll, Math.min(interval, cutoff - Date.parse(value.observedAt)));
  }
  if (value.state === "closed" && now - Date.parse(value.updatedAt) > config.lookbackDays * DAY_MS) return Math.max(poll, DAY_MS);
  return poll;
}
export const observationStale = (observedAt: string, ttl: number | null, now: number) =>
  ttl !== null && now - Date.parse(observedAt) > ttl;
// Settled merges come due up to this much early, by a fixed per-PR amount, so PRs observed together drift apart.
const SETTLED_SPREAD_MS = 30 * 60_000;
export function settledSpreadMs(identity: string) {
  let hash = 2166136261;
  for (let index = 0; index < identity.length; index++) hash = Math.imul(hash ^ identity.charCodeAt(index), 16777619);
  return (hash >>> 0) % SETTLED_SPREAD_MS;
}
/** Per-pass states are always due; longer-lived ones are due when they would go stale before the next pass. */
export function observationDue(observedAt: string, ttl: number | null, config: Pick<GitSyncConfig, "pollMinutes">, now: number) {
  const poll = config.pollMinutes * 60_000;
  return ttl !== null && (ttl <= poll || now - Date.parse(observedAt) >= ttl - poll);
}
/** The commit a card waits to be built and the last read of that build. */
export const commitWatchSchema = z.object({
  repository: repositorySchema,
  sha: z.string(),
  url: z.string(),
  registeredAt: z.string(),
  // Null while Work Board still reads the build.
  stopped: z.enum(["closed", "archived", "moved", "expired"]).nullable(),
  state: z.enum(["unchecked", "no_runs", "pending", "passed", "failed", "indeterminate"]),
  required: z.number(),
  total: z.number(),
  failed: z.array(z.string()),
  waiting: z.array(z.string()),
  reason: z.string().nullable(),
  observedAt: z.string().nullable(),
  notices: z.array(z.object({ text: z.string(), state: z.string(), threadId: z.string().nullable(), createdAt: z.string(), error: z.string().nullable() }).strict()),
}).strict();
export type CommitWatch = z.infer<typeof commitWatchSchema>;
export const gitSyncMethods = {
  prSummaries: {
    input: z.object({ taskIds: z.array(z.string()).max(500) }).strict(),
    output: z
      .object({
        summaries: z.array(
          z
            .object({
              taskId: z.string(),
              total: z.number(),
              merged: z.number(),
              failing: z.number(),
              pending: z.number(),
              stale: z.boolean(),
              overlaps: z.array(overlapSchema).default([]),
            })
            .strict(),
        ),
      })
      .strict(),
  },
  getGitSyncConfig: {
    input: z.object({ projectId: z.string() }).strict(),
    output: z
      .object({
        config: gitSyncConfigSchema,
        suggestedRepository: repositorySchema.nullable(),
        availableRepositories: z.array(repositorySchema).default([]),
        // True when the list holds only the linked BB project's repository.
        linkedBbProject: z.boolean().default(false),
      })
      .strict(),
  },
  setGitSyncConfig: {
    input: z
      // `baseConfig`: the stored configuration the new one was built on; the write is refused when it changed meanwhile.
      .object({ projectId: z.string(), config: gitSyncConfigSchema, baseConfig: gitSyncConfigSchema.optional() })
      .strict(),
    output: z.object({ config: gitSyncConfigSchema }).strict(),
  },
  listPrLinks: {
    input: z.object({ taskId: z.string() }).strict(),
    output: z.object({ links: z.array(prLinkStateSchema), overlaps: z.array(overlapSchema).default([]) }).strict(),
  },
  linkPr: {
    input: z
      .object({
        taskId: z.string(),
        url: prUrlSchema,
        role: z.enum(["delivers", "design", "related"]).default("delivers"),
        part: z.string().nullable().default(null),
        // The session that opened the PR; its lifecycle messages go there. Omitted keeps the current owner.
        ownerThreadId: z.string().regex(/^thr_/).optional(),
      })
      .strict(),
    // `note` is set when the confirmed link reminded the card's executors that it works without an approved plan.
    output: z.object({ link: prLinkSchema, note: z.string().optional() }).strict(),
  },
  unlinkPr: {
    input: z.object({ taskId: z.string(), url: prUrlSchema }).strict(),
    output: z.object({ excluded: z.literal(true) }).strict(),
  },
  listPrEvents: {
    input: z.object({ taskId: z.string(), limit: z.number().int().min(1).max(200).default(50) }).strict(),
    output: z.object({ events: z.array(z.object({
      deliveryId: z.string(), kind: z.string(), role: z.string(), state: z.string(), threadId: z.string().nullable(), attempts: z.number(),
      error: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(), pr: z.string(), text: z.string(),
    }).strict()) }).strict(),
  },
  getCommitWatch: {
    input: z.object({ taskId: z.string() }).strict(),
    output: z.object({ watch: commitWatchSchema.nullable() }).strict(),
  },
  watchCommit: {
    input: z.object({ taskId: z.string(), sha: z.string(), repository: z.string().optional() }).strict(),
    output: z.object({ watch: commitWatchSchema }).strict(),
  },
  clearCommitWatch: {
    input: z.object({ taskId: z.string() }).strict(),
    output: z.object({ cleared: z.boolean() }).strict(),
  },
  refreshCardPrs: {
    input: z.object({ taskId: z.string() }).strict(),
    output: z.object({ links: z.array(z.discriminatedUnion("status", [
      z.object({ url: prUrlSchema, status: z.literal("refreshed"), state: prSnapshotSchema.shape.state, observedAt: z.string() }),
      z.object({ url: prUrlSchema, status: z.enum(["skipped", "failed", "deferred"]), reason: z.string() }),
    ])) }).strict(),
  },
  syncGit: {
    input: z.object({ projectId: z.string() }).strict(),
    output: z
      .object({ checked: z.number(), errors: z.array(z.string()) })
      .strict(),
  },
} as const;

/** Refused whole-configuration write built on an older stored configuration. */
export const STALE_GIT_CONFIG = "Git/PR settings changed elsewhere; reload them and apply your edits again.";
