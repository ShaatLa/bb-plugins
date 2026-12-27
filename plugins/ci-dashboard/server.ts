import { createGitHubQuota, quotaMigrations } from "./github-quota";
import { githubUsageSchema, QuotaDeferred } from "./github-usage";
import { sendOrAppend } from "./queued-notice";
import { registerRecoveryWait } from "./recovery-wait";
import { defaultDraftRules, draftRules, draftNameSchema, draftSettingLabels } from "./draft-deferrals";
import { createHash, randomUUID } from "node:crypto";
import { elapsed, timingMetricLabel } from "./ci-timing-format";
import { timingMetricSchema, timingSelectorSchema, timingSettingSchema, timingTransition, timingValue, timingWindow, timingEvidence, type TimingMetric } from "./ci-timing-limit";
import { setTimeout as delay } from "node:timers/promises";
import { cliCommand, defineCli, defineRpcContract, type BbPluginApi, type PluginRpcHandlers, type PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { minimumDate, rangeInputSchema, rangeSchema, resolveRange, type RangeInput, type DateRange } from "./date-range";
import { githubRequest, historicalRecordsSchema, loadMetrics, currentPullRequests, currentReviewQueue, carriedDetail, metricsSchema, repositorySchema, revalidateHistory, type GitHubRequest, type GitHubResponse, type HistoricalRecords, type Metrics, type Quality, type Refresh } from "./metrics";
import { clearSegments, createSegmentStore, pruneSegments, segmentMigrations, SETTLE, UNIT_SENDS } from "./ci-history-segments";
import { joinFinished, type HistoryBudget } from "./ci-history-loader";
import type { GitHubPause } from "./github-usage";
import { resolveGithubToken } from "./auth";
import { dispatchProduction, productionTargetFrom } from "./production";
import { githubRepository, repositoriesSettingSchema, splitRepositories, uniqueRepositories } from "./repositories";
import { cardDetailsInput, cardDetailsOutput, loadCardDetails } from "./card-details";
import { createGitHubCache } from "./github-cache";
import { capOpenSignals, cleanupCache, compress, decompress, deepDays, deepIdleMs, jobMaxBytes, purgeDeadResponses, shallowFloor, storageStats } from "./cache-cleanup";
import { ciOutputSchema, ciQuerySchema, ciReportSchema, ciReport, ciFailureGroupsReport, ciSliceReport, type CiQuery } from "./agent-ci";
import { inspect, relatedRefs, type InspectInput } from "./ci-inspect";
import { classifyJobs, detectMassCancel, laneTimings, queueOnlyJobs, runnerLosses, summarizeReruns, timingSamples, type MassCancel, type TimingSample } from "./ci-classify";
import { createArtifactFetcher, createBackfill, createJobStore, createLogFetcher, jobMigrations, normalizeJob, type FlakeConfig } from "./ci-jobs";
import { flakeSettings, flakeSignaturesSchema } from "./flake-signatures";
import { buildTimeMigrations, buildTimesInputSchema, buildTimesOutputSchema, createBuildTimes } from "./build-times";
import type { ClassifiedJob, JobRecord, PoolQueueState, RerunSummary, Signal } from "./ci-jobs-types";
import { createIncidentTracker, detectStalls, fetchCompletedRuns, fetchLiveJobs, fetchRunsByConclusion, finishedRuns, poolQueueStates } from "./ci-live";
import { buildSignals, shouldPush, sortSignals, summarizeAnalysis } from "./ci-signals";
import { compactSignalsRow, handledSchema, investigateInputSchema, investigateOutputSchema, navigationBadgeOutputSchema, problemActionInputSchema, problemActionOutputSchema, repositorySignalsSchema, signalsInputSchema, signalsOutputSchema, SIGNALS_CHANGED, type Handled, type SignalsChanged, type SignalsOutput } from "./ci-signals-contract";
import { buildProblems, problemContext, seedPrompt, withoutBenignAlerts } from "./ci-problems";
import { alertStreak, summarizeCi, type CiInsights, type Run } from "./ci-insights";
import { parseRef } from "./ci-refs";
import { slowTimingEvidence, slowTimingNotice, deploymentMode, acceptEvents, attachPrHeads, confirmRemovals, deployRunOutcome, defaultRedEvents, deploymentEvents, dispatch, emptyGlobal, emptyRepoState, enabledEvents, globalStateSchema, isThreadId, massCancelEvent, observerThreadsSchema, OBSERVER_TYPE_LABELS, OBSERVER_TYPES, parseObserverThreads, queueRemovalEvents, REJECTED, repoStateSchema, runnerLossEvents, stallEvent, subscriptionNotice, fit, syncGlobal, type ObserverEvent, type ObserverGlobal, type Rendered } from "./ci-observer";

const dashboardSchema = z.object({
  repositories: z.array(metricsSchema.extend({ projectName: z.string().nullable() })),
  authSource: z.enum(["plugin", "environment", "gh", "anonymous"]),
  discoveryError: z.string().nullable(),
});
export type DashboardData = z.infer<typeof dashboardSchema>;
export const rpcContract = defineRpcContract({
  metrics: { input: z.union([rangeInputSchema, z.object({ selection: rangeInputSchema, force: z.literal(true) }).strict()]), output: dashboardSchema },
  githubUsage: { input: z.null(), output: githubUsageSchema },
  snapshot: { input: rangeInputSchema, output: dashboardSchema.nullable() },
  cardDetails: { input: cardDetailsInput, output: cardDetailsOutput },
  deployProduction: { input: z.null(), output: z.object({ url: z.url() }) },
  interval: {
    input: z.object({ repository: repositorySchema, since: z.iso.datetime(), until: z.iso.datetime() }).strict(),
    output: metricsSchema,
  },
  signals: { input: signalsInputSchema, output: signalsOutputSchema },
  navigationBadge: { input: z.null(), output: navigationBadgeOutputSchema },
  problemAction: { input: problemActionInputSchema, output: problemActionOutputSchema },
  investigate: { input: investigateInputSchema, output: investigateOutputSchema },
  "config.get": { input: timingSelectorSchema.extend({ key: z.enum(["metric", "minutes"]) }), output: z.union([timingMetricSchema, z.number(), z.null()]) },
  "config.set": { input: timingSelectorSchema.and(timingSettingSchema), output: z.union([timingMetricSchema, z.number(), z.null()]) },
  timingLimit: { input: timingSelectorSchema, output: z.object({ metric: timingMetricSchema, minutes: z.number().nullable(), count: z.number(), value: z.number().nullable(), since: z.string().nullable(), notified: z.boolean() }) },
});

export const ciRpcContract = defineRpcContract({ ci: { input: ciQuerySchema, output: ciOutputSchema } });

const actorName = z.string().trim().min(1).max(60);
// Settings that feed cached GitHub data; the signals settings must not invalidate it.
const dashboardSettingKeys = ["importBbRepositories", "repository", "draftWorkflow", "draftJob", "draftStep", "token"] as const;

export const settingDescriptors = {
    importBbRepositories: {
      type: "boolean", label: "Include GitHub repositories from BB projects", default: true,
    },
    repository: {
      type: "string",
      label: "Additional GitHub repositories (owner/repo, one per line or comma-separated)",
      default: "",
      experimental_multiline: true,
      experimental_schema: repositoriesSettingSchema,
    },
    draftWorkflow: { type: "string", label: draftSettingLabels.draftWorkflow, default: defaultDraftRules.workflow, experimental_schema: draftNameSchema },
    draftJob: { type: "string", label: draftSettingLabels.draftJob, default: defaultDraftRules.job, experimental_schema: draftNameSchema },
    draftStep: { type: "string", label: draftSettingLabels.draftStep, default: defaultDraftRules.step, experimental_schema: draftNameSchema },
    productionRepository: { type: "string", label: "Production deploy: repository (owner/repo, blank hides the action)", default: "", experimental_schema: z.string().trim().max(200).refine((value) => !value || repositorySchema.safeParse(value).success, "Use owner/repo") },
    productionWorkflow: { type: "string", label: "Production deploy: workflow file name (required with a repository)", default: "", experimental_schema: z.string().trim().max(200).regex(/^[\w.-]*$/, "Use a workflow file name such as deploy.yaml") },
    productionRef: { type: "string", label: "Production deploy: branch or tag to deploy", default: "main", experimental_schema: z.string().trim().min(1).max(200) },
    token: { type: "string", label: "GitHub token override (blank uses system authorization)", secret: true },
    refreshSeconds: {
      type: "number",
      label: "Refresh interval in seconds (30–3600)",
      default: 300,
      experimental_schema: z.number().int().min(30).max(3600),
    },
    stallMinutes: { type: "number", label: "Runner pool stall threshold in minutes (3–120)", default: 10, experimental_schema: z.number().int().min(3).max(120) },
    jobBudgetPerHour: { type: "number", label: "Job-history backfill requests per hour (100–4000, within the shared GitHub budget)", default: 1500, experimental_schema: z.number().int().min(100).max(4000) },
    jobHistoryDays: { type: "number", label: "Days of job history kept for signals (1–30)", default: 14, experimental_schema: z.number().int().min(1).max(30) },
    aggregatorJobs: { type: "string", label: "Aggregator job names that only fail because another job did (comma-separated)", default: "", experimental_schema: z.string().max(2000) },
    refusalSteps: { type: "string", label: "By-design refusal steps: a failure on these steps is an intentional gate refusal (comma-separated)", default: "", experimental_schema: z.string().max(2000) },
    policyJobs: { type: "string", label: "Policy job names whose failures are never treated as flakes (comma-separated)", default: "", experimental_schema: z.string().max(2000) },
    flakeSignatures: { type: "string", label: "Known flake signatures, one per line: <regex> => <label> (case-insensitive regex; the label, e.g. FLAKE-1, is shown as evidence; # starts a comment; blank = off)", default: "", experimental_multiline: true, experimental_schema: flakeSignaturesSchema },
    flakeArtifacts: { type: "string", label: "Run artifact names scanned for flake signatures (comma-separated globs with *, e.g. test-results-*; blank = never download artifacts)", default: "", experimental_schema: z.string().max(500) },
    investigateNotes: { type: "string", label: "Team notes appended to every Investigate prompt (rerun limits, incident links; free text)", default: "", experimental_multiline: true, experimental_schema: z.string().max(4000) },
    observerThreads: { type: "string", label: "Observer threads: BB thread ids that receive CI event messages (comma-separated, thr_…; blank = no manual subscribers). Agents can also subscribe themselves with the ci_dashboard_manage tool", default: "", experimental_schema: observerThreadsSchema },
    observeWorkBoardManagers: { type: "boolean", label: "Observer recipients: managers of linked Work Board projects receive CI events for their repository", default: false },
    observeQueueRemoval: { type: "boolean", label: "Observer events: PR removed from the merge queue", default: true },
    observeRunnerLoss: { type: "boolean", label: "Observer events: runner lost on a merge queue or default-branch push run", default: true },
    observeDefaultRed: { type: "boolean", label: "Observer events: workflow red on the default branch", default: true },
    observePoolStall: { type: "boolean", label: "Observer events: runner pool stall", default: true },
    observeMassCancel: { type: "boolean", label: "Observer events: many jobs lost or cancelled within 2 minutes", default: true },
    observeDeployments: { type: "select", label: "Observer events: deployments", options: ["all", "failures", "off"], experimental_optionLabels: { all: "All finished deployments", failures: "Failures only (failure, error, gate refusal)", off: "Off" }, default: "all" },
    claimTimeoutHours: { type: "number", label: "Problem claims (investigating, fix pending) are released after this many hours without the problem resolving (0 = never, 0–720)", default: 24, experimental_schema: z.number().int().min(0).max(720) },
    observerQuietMinutes: { type: "number", label: "Observer quiet window in minutes: at most one message per event key in it (0–1440)", default: 30, experimental_schema: z.number().int().min(0).max(1440) },
    observerBatchMinutes: { type: "number", label: "Observer digest interval in minutes (0 = send each event immediately; N = one digest every N minutes, 0–1440)", default: 0, experimental_schema: z.number().int().min(0).max(1440) },
    runnerLossLimit: { type: "number", label: "Runner losses allowed per head commit, shown as N/limit in observer messages (0 = not shown, 0–1000)", default: 0, experimental_schema: z.number().int().min(0).max(1000) },
    actorOwnerSre: { type: "string", label: "Signals: display name for runner owner / SRE", default: "Runner owner / SRE", experimental_schema: actorName },
    actorPrAuthor: { type: "string", label: "Signals: display name for the PR author", default: "PR author", experimental_schema: actorName },
    actorLead: { type: "string", label: "Signals: display name for the lead", default: "Lead", experimental_schema: actorName },
    actorManager: { type: "string", label: "Signals: display name for the manager", default: "Manager", experimental_schema: actorName },
  } satisfies PluginSettingDescriptors;

export default async function plugin(bb: BbPluginApi) {
  registerRecoveryWait(bb);
  const settings = bb.settings.define(settingDescriptors);
  let startupError = "CI Dashboard is starting; retry shortly.";
  let available = false;
  const ready = Promise.resolve().then(async () => {
    await bb.storage.kv.delete("prSubscriptions");
    initialize();
    available = true;
  }).catch((error: unknown) => {
    startupError = "CI Dashboard startup failed; reload ci-dashboard to retry.";
    bb.log.error(`${startupError} ${describe(error)}`);
  });
  function requireReady() { if (!available) throw new Error(startupError); }
  type Values = Awaited<ReturnType<typeof settings.get>>;
  let deploying = false;
  const controller = new AbortController();
  bb.onDispose(() => controller.abort());
  let database: ReturnType<typeof bb.storage.database>;
  let quota: ReturnType<typeof createGitHubQuota>;
  let cachedRequest: ReturnType<typeof createGitHubCache>;
  let jobStore: ReturnType<typeof createJobStore>;
  let buildTimes: ReturnType<typeof createBuildTimes>;
  function initialize() {
    database = bb.storage.database();
    bb.storage.migrate(database, [
      "CREATE TABLE dashboard_snapshots (selection TEXT PRIMARY KEY, configuration TEXT NOT NULL, data TEXT NOT NULL, refreshed_at INTEGER NOT NULL)",
      "ALTER TABLE dashboard_snapshots ADD COLUMN history TEXT",
      "CREATE TABLE repository_history (repository TEXT NOT NULL, configuration TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(repository, configuration))",
      "CREATE TABLE github_responses (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, checked_at INTEGER NOT NULL)",
      "ALTER TABLE github_responses ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE repository_history ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0",
      ...jobMigrations,
      ...quotaMigrations,
      ...segmentMigrations,
      "CREATE TABLE ci_timing_limits (repository TEXT NOT NULL, workflow_id INTEGER NOT NULL, event TEXT NOT NULL, metric TEXT NOT NULL DEFAULT 'median', workflow_name TEXT, minutes REAL, episode TEXT, since TEXT, notified_at INTEGER, count INTEGER NOT NULL DEFAULT 0, value REAL, PRIMARY KEY(repository, workflow_id, event))",
      ...buildTimeMigrations,
    ]);
    database.prepare("UPDATE github_responses SET last_used_at = checked_at WHERE last_used_at = 0").run();
    database.prepare("UPDATE repository_history SET last_used_at = ? WHERE last_used_at = 0").run(Date.now());
    try {
      // Routine maintenance stays out of the log; only failures are worth a line.
      purgeDeadResponses(database);
    } catch { bb.log.warn("Cache purge failed; a later cleanup will retry without interrupting metrics."); }
    quota = createGitHubQuota(database);
    cachedRequest = createGitHubCache(database, quota);
    jobStore = createJobStore(database);
    buildTimes = createBuildTimes(database);
    clean(true);
  }
  const repositoryPending = new Map<string, Promise<Metrics>>();
  const historySchema = z.object({
    metrics: metricsSchema, records: historicalRecordsSchema, coverage: rangeSchema, checkedAt: z.number(), authSource: dashboardSchema.shape.authSource.optional(), projectName: z.string().nullable().optional(),
    /** Sources carried from an earlier complete load, with the time of that load; cleared by a real load of the source. */
    carried: z.record(z.string(), z.number()).optional(),
    /** Set when this history replaced one older than a day: observers do not announce events of runs before it individually. `catchUpFrom` is the check time of the replaced history. */
    catchUpBefore: z.number().optional(), catchUpFrom: z.number().optional(),
  });
  type RepositoryHistory = z.infer<typeof historySchema>;
  let lastStarted = 0;
  let repositoryList: { configuration: string; names: string[] } | null = null;
  let generation = 0;
  const pending = new Map<string, Promise<DashboardData>>();
  // Finished full collections, so a forced refresh right after one returns it instead of repeating ~150 requests.
  const recentFull = new Map<string, { at: number; result: DashboardData }>();
  // Per repository wait after a budget pause: background callers return the stored snapshot until it passes; progress of the running attempt for the status line.
  type Gate = { pause: GitHubPause; reason: string; until: number };
  const gates = new Map<string, Gate>();
  const attemptProgress = new Map<string, { stored: number; total: number }>();
  /** Wait state is kept per repository and stage: a pause of the other sources never stops the Actions tail, and only an Actions pause (or a failure) holds back the repository's snapshot. */
  const gateKey = (config: string, repository: string, stage: "actions" | "other" = "actions") => JSON.stringify(stage === "actions" ? [config, repository] : [config, repository, stage]);
  /** Sends of the tail stage in the last attempt per repository: the next attempt keeps that many free for its tail reads. */
  const lastTail = new Map<string, number>();
  /** Backoff after a failed background attempt: one minute, doubling to half an hour, reset by a success. */
  const failures = new Map<string, number>();
  let nextCleanup = 0;
  // When a range older than the 90-day preset was last requested; stored history deeper than that is trimmed after a week without one.
  // Persisted so a restart does not reset the clock; the first run grants a full grace period.
  let lastDeepAt = Date.now(), deepPersisted = 0, deepTouched = false;
  void ready.then(() => available ? bb.storage.kv.get<number>("deep-range-at") : undefined).then((at) => {
    if (!available) return;
    if (typeof at === "number") { deepPersisted = at; if (!deepTouched) lastDeepAt = at; } else { deepPersisted = lastDeepAt; return bb.storage.kv.set("deep-range-at", lastDeepAt); }
  }).catch(() => { /* Without the stored time the in-memory grace period applies. */ });
  function markDeep(range: DateRange) {
    if (Date.parse(range.since) >= Date.now() - (deepDays + 1) * 86_400_000) return;
    deepTouched = true; lastDeepAt = Date.now();
    if (lastDeepAt - deepPersisted >= 3_600_000) { deepPersisted = lastDeepAt; void bb.storage.kv.set("deep-range-at", lastDeepAt).catch(() => {}); }
  }
  let lastClean = 0;
  function clean(compact = false) {
    // The normal metrics paths run this per request; once per 5 minutes is enough (startup, the hourly pass and the size caps are unaffected).
    if (!compact && Date.now() - lastClean < 300_000) return;
    lastClean = Date.now();
    if (compact) nextCleanup = Date.now() + 3_600_000;
    try {
      const floor = Date.now() - lastDeepAt >= deepIdleMs ? shallowFloor() : undefined;
      cleanupCache(database, repositoryList?.names, compact && pending.size === 0 && repositoryPending.size === 0, floor);
      pruneSegments(database, { active: repositoryList?.names, floor: floor ? Date.parse(floor) : undefined });
    } catch { bb.log.warn("Cache maintenance failed; a later cleanup will retry without interrupting metrics."); }
  }
  function currentTimings(result: DashboardData) {
    return result.repositories.every((repo) => !repo.ciInsights || (repo.trends?.workflows?.every((workflow) => workflow.events) && repo.ciInsights.workflows.every((workflow) => workflow.events) && repo.ciInsights.timing.basis === "success" && repo.ciInsights.draftPolicy === "job-evidence-v1"));
  }
  function parseStoredDashboard(data: string): DashboardData {
    const parsed: unknown = JSON.parse(data);
    const header = dashboardSchema.omit({ repositories: true }).parse(parsed);
    const entries = z.object({ repositories: z.array(z.unknown()) }).parse(parsed).repositories;
    const repositories = entries.flatMap((entry) => {
      const row = dashboardSchema.shape.repositories.element.safeParse(entry);
      return row.success ? [row.data] : [];
    });
    return { ...header, repositories };
  }
  function parseStoredHistories(data: string | Uint8Array): Record<string, HistoricalRecords> {
    const entries = z.record(z.string(), z.unknown()).parse(JSON.parse(decompress(data)));
    const histories: Record<string, HistoricalRecords> = {};
    for (const [name, value] of Object.entries(entries)) {
      const repo = repositorySchema.safeParse(name), records = historicalRecordsSchema.safeParse(value);
      if (repo.success && records.success) histories[name] = records.data;
    }
    return histories;
  }
  function usable(repo: Metrics) {
    return currentTimings({ repositories: [{ ...repo, projectName: null }], authSource: "anonymous", discoveryError: null });
  }
  function failedRequired(repo: Metrics) {
    return (repo.ciOutcomes === null && repo.ci.error !== null) || repo.deployments.error !== null || repo.commitActivity.error !== null;
  }
  function rangeRecords(records: HistoricalRecords, range: DateRange): HistoricalRecords {
    const contains = (date: string) => Date.parse(date) >= Date.parse(range.since) && Date.parse(date) <= Date.parse(range.until);
    return { ...records, deployments: records.deployments.filter((row) => contains(row.created_at)), runs: records.runs.filter((row) => contains(row.created_at)), commits: records.commits.filter((row) => contains(row.committedDate)) };
  }
  /** The records with the confirmed completed runs they do not hold, or null when they hold them all. */
  function withCompleted(records: HistoricalRecords, completed: ReadonlyMap<number, Run> | undefined, since: number, until = Infinity): HistoricalRecords | null {
    const runs = new Map(records.runs.map((run) => [run.id, run]));
    return completed && joinFinished(runs, completed.values(), since, until) ? { ...records, runs: [...runs.values()] } : null;
  }
  /** The last instant a view of this selection takes runs from; "today" ends with its own day. */
  const selectionEnd = (range: DateRange) => range.label === "today" ? Math.min(Date.parse(range.until), Date.parse(range.since) + 86_400_000 - 1) : Date.parse(range.until);
  const runsBeyond = (records: HistoricalRecords, from: string, end: number) => records.runs.some((run) => { const time = Date.parse(run.created_at); return time > Date.parse(from) && time <= end; });
  /** The run series of `next` with the commit series of `previous`; an RPC result holds no `undefined` values. */
  function runTrends(next: NonNullable<Metrics["trends"]>, previous: Metrics["trends"]): NonNullable<Metrics["trends"]> {
    const { commits: _commits, lines: _lines, ...runs } = next;
    return { ...runs, ...(previous?.commits ? { commits: previous.commits } : {}), ...(previous?.lines ? { lines: previous.lines } : {}) };
  }
  /** The CI fields of a view computed again from its records, reaching the runs confirmed after its own range (up to `end`); the other metrics stay as they are. No requests. */
  async function recomputeCi<T extends Metrics>(repository: string, metrics: T, records: HistoricalRecords, end: number, values: Awaited<ReturnType<typeof settings.get>>): Promise<T> {
    const last = selectionEnd({ ...metrics.range, until: new Date(end).toISOString() });
    const until = records.runs.reduce((latest, run) => { const time = Date.parse(run.created_at); return time <= last && time > latest ? time : latest; }, Date.parse(metrics.range.until));
    const local = await loadMetrics(repository, undefined, controller.signal, { ...metrics.range, until: new Date(until).toISOString() }, { metrics, records }, undefined, { localOnly: true, draftRules: draftRules(values) });
    return { ...metrics, ...(until > Date.parse(metrics.range.until) ? { ciRange: local.range } : {}), ci: local.ci, ciOutcomes: local.ciOutcomes, ciInsights: local.ciInsights, ...(local.trends ? { trends: runTrends(local.trends, metrics.trends) } : {}) };
  }
  /** A repository with no stored history yet shows the CI of the runs the live pass confirmed. Nothing is stored: its first collection stays as it was. */
  async function confirmedMetrics<T extends Metrics>(metrics: T, values: Awaited<ReturnType<typeof settings.get>>): Promise<T> {
    const { range } = metrics, open = range.label === "today" || range.label.startsWith("last ");
    const end = selectionEnd(open ? { ...range, until: new Date().toISOString() } : range);
    const rt = runtimes.get(metrics.repository);
    const records = withCompleted({ deployments: [], runs: [], commits: [], branch: rt?.defaultBranch ?? null }, rt?.completed, Date.parse(range.since), end);
    if (!records) return metrics;
    const result = await recomputeCi(metrics.repository, metrics, records, end, values);
    return { ...result, ci: { ...result.ci, detail: `${result.ci.detail} · partial, history is still loading` } };
  }
  /**
   * Writes the completed runs the live pass confirmed into the stored history and, when something is new, into the cached selections, so that a history load waiting
   * for the budget does not hide them. Coverage, check time and publication time stay with the verified read. A row another writer changed meanwhile is left for the next pass.
   */
  async function mergeCompleted(repository: string, values: Awaited<ReturnType<typeof settings.get>>, added: boolean, read: GitHubRequest) {
    const rt = runtimes.get(repository), config = configuration(values), version = generation;
    if (!rt?.completed.size) return;
    const current = () => version === generation && !controller.signal.aborted;
    let changed = false;
    const row = database.prepare("SELECT data FROM repository_history WHERE repository = ? AND configuration = ?").get(repository, config) as { data: string | Uint8Array } | undefined;
    let history: RepositoryHistory | undefined;
    try { if (row) history = historySchema.parse(JSON.parse(decompress(row.data))); } catch { /* Invalid history is rebuilt by the next load. */ }
    const records = history && withCompleted(history.records, rt.completed, Date.parse(history.coverage.since));
    if (history && records) {
      const next: RepositoryHistory = { ...history, records, metrics: await recomputeCi(repository, history.metrics, records, Date.now(), values) };
      if (current() && database.prepare("UPDATE repository_history SET data = ? WHERE repository = ? AND configuration = ? AND data = ?").run(compress(JSON.stringify(next)), repository, config, row!.data).changes) {
        applyHistory(rt, next);
        changed = true;
      }
    }
    // Nothing stored yet: problems come from the confirmed runs, judged on the repository's own default branch.
    if (!row) {
      rt.defaultBranch ??= ((await read(`/repos/${repository}`)).body as { default_branch?: string }).default_branch ?? null;
      const runs = [...rt.completed.values()], { alerts } = summarizeCi(runs, rt.defaultBranch);
      if (current() && (alerts.length || rt.alerts)) applyAlerts(rt, runs, alerts);
    }
    // A first load waiting for the budget shows these runs from memory: open views read again.
    if (added && !row && gates.has(gateKey(config, repository))) changed = true;
    if (added || changed) {
      const snapshots = database.prepare("SELECT selection, data, history FROM dashboard_snapshots WHERE configuration = ? AND history IS NOT NULL").all(config) as { selection: string; data: string; history: string | Uint8Array }[];
      for (const snapshot of snapshots) {
        try {
          const key: unknown = JSON.parse(snapshot.selection), end = selectionEnd(resolveRange(rangeInputSchema.parse(Array.isArray(key) ? key[1] : key)));
          const dashboard = parseStoredDashboard(snapshot.data), histories = parseStoredHistories(snapshot.history);
          const index = dashboard.repositories.findIndex((item) => item.repository === repository), entry = dashboard.repositories[index];
          const merged = entry && histories[repository] && withCompleted(histories[repository], rt.completed, Date.parse(entry.range.since), end);
          if (!merged) continue;
          dashboard.repositories[index] = await recomputeCi(repository, entry, merged, end, values);
          histories[repository] = merged;
          if (current() && database.prepare("UPDATE dashboard_snapshots SET data = ?, history = ? WHERE selection = ? AND configuration = ? AND data = ?").run(JSON.stringify(dashboard), compress(JSON.stringify(histories)), snapshot.selection, config, snapshot.data).changes) changed = true;
        } catch { /* An invalid or expired selection is rebuilt when it is next read. */ }
      }
    }
    if (changed) bb.realtime.publish("history-changed", { repository });
  }
  function storeRows(selection: string, config: string, data: DashboardData, histories: Record<string, HistoricalRecords>, version: number, onlyMissing = false, allowed?: string[], prepare?: (previous: DashboardData | null) => void): DashboardData | null {
    if (version !== generation || controller.signal.aborted) return null;
    const row = database.prepare("SELECT data, history FROM dashboard_snapshots WHERE selection = ? AND configuration = ?").get(selection, config) as { data: string; history: string | Uint8Array | null } | undefined;
    let previous: DashboardData | null = null, stored: Record<string, HistoricalRecords> = {};
    try { if (row) previous = parseStoredDashboard(row.data); } catch { /* Invalid older row. */ }
    try { if (row?.history) stored = parseStoredHistories(row.history); } catch { /* Invalid older history. */ }
    prepare?.(previous);
    const repositories = (previous?.repositories ?? []).filter((item) => !allowed || allowed.includes(item.repository));
    if (allowed) for (const name of Object.keys(stored)) if (!allowed.includes(name)) delete stored[name];
    for (const item of data.repositories) {
      const index = repositories.findIndex((entry) => entry.repository === item.repository);
      // A view derived from stored data never replaces one read at the same time or later.
      if (onlyMissing && index >= 0 && usable(repositories[index]) && Date.parse(repositories[index].updatedAt) >= Date.parse(item.updatedAt)) continue;
      if (index >= 0) repositories[index] = item; else repositories.push(item);
      if (histories[item.repository]) stored[item.repository] = histories[item.repository];
      else delete stored[item.repository];
    }
    const result = { ...data, repositories };
    database.prepare("INSERT INTO dashboard_snapshots (selection, configuration, data, refreshed_at, history) VALUES (?, ?, ?, ?, ?) ON CONFLICT(selection) DO UPDATE SET configuration = excluded.configuration, data = excluded.data, refreshed_at = excluded.refreshed_at, history = excluded.history")
      .run(selection, config, JSON.stringify(result), Date.now(), compress(JSON.stringify(stored)));
    return result;
  }
  function touchSnapshot(result: DashboardData, selection: string, config: string, touch = true) {
    if (touch) database.prepare("UPDATE dashboard_snapshots SET refreshed_at = ? WHERE selection = ? AND configuration = ?").run(Date.now(), selection, config);
    for (const repo of result.repositories) database.prepare("UPDATE repository_history SET last_used_at = ? WHERE repository = ? AND configuration = ?").run(Date.now(), repo.repository, config);
    return result;
  }
  function selectionKey(input: RangeInput) {
    const selection = rangeInputSchema.parse(input) ?? { days: 7 };
    return JSON.stringify("days" in selection && selection.days === 1 ? ["calendar-day-v1", selection]
      : "days" in selection && selection.days === 3 ? ["half-day-buckets-v1", selection] : selection);
  }
  function configuration(values: Awaited<ReturnType<typeof settings.get>>) {
    const rules = draftRules(values);
    // Preserve existing caches on upgrade when the recognition rule has not changed.
    const custom = JSON.stringify(rules) === JSON.stringify(defaultDraftRules) ? [] : [rules];
    return createHash("sha256").update(JSON.stringify(["ci-exclude-cancelled-skipped-v1", "review:none", values.repository, values.importBbRepositories, values.token ?? "", ...custom])).digest("hex");
  }
  // Agent tools go only to sessions in projects whose GitHub repository the dashboard shows. configure is synchronous, so it reads these cached values;
  // registration stays synchronous (services must exist before startup finishes), and until the first read no session gets the tools.
  let agentScope: Values | undefined;
  settings.get().then((values) => { agentScope ??= values; }, (error) => bb.log.warn(`CI Dashboard: settings unavailable for agent tools: ${describe(error)}`));
  bb.agents.configure(({ project }) => {
    const repo = githubRepository(project.gitRemoteUrl)?.toLowerCase();
    const shown = !!repo && !!agentScope && (agentScope.importBbRepositories || splitRepositories(agentScope.repository).some((name) => name.toLowerCase() === repo));
    return { tools: shown ? ["ci_dashboard_metrics", "ci_dashboard_manage"] : [], skills: ["ci-dashboard"] };
  });
  settings.onChange((next, prev) => {
    agentScope = next;
    if (!available) return;
    // A changed observer list takes effect now (confirmation to new subscribers) instead of at the next loop; the loop reads fresh settings anyway.
    if (next.observerThreads !== prev.observerThreads) void repositoryNames(next).then((names) => syncObservers(next, names)).catch((error) => logOnce(`CI observer sync failed: ${describe(error)}`));
    // Job rows and incident state never depend on settings; only the cached dashboard data does.
    if (dashboardSettingKeys.every((key) => next[key] === prev[key])) { bb.realtime.publish(SIGNALS_CHANGED, {}); return; }
    generation++;
    repositoryList = null;
    // What the live pass holds in memory was read for the previous repositories and credential.
    runtimes.clear();
    recentFull.clear();
    gates.clear();
    lastTail.clear();
    failures.clear();
    attemptProgress.clear();
    clearSegments(database);
    database.prepare("DELETE FROM dashboard_snapshots").run();
    database.prepare("DELETE FROM repository_history").run();
    database.prepare("DELETE FROM github_responses").run();
    bb.realtime.publish("configuration-changed", {});
  });
  type CollectOutcome = { placeholders: Set<string> };
  const describeQuality = (quality: Quality) => [
    ...quality.staleSources.map((item) => `${item.source} carried from ${item.asOf.slice(0, 10)}`),
    ...(quality.staleWindows ? [`${quality.staleWindows} of ${quality.windows.total} history windows older than their fresh bound`] : []),
    ...(quality.uncheckedDrafts ? [`${quality.uncheckedDrafts} draft candidates unverified`] : []),
  ].join("; ") || "data older than its fresh bound";
  /** Wait information for one repository: the gate while a pause lasts, else the quality of the snapshot being shown. */
  function refreshOf(config: string, repo: Metrics, placeholder: boolean): Refresh {
    const id = gateKey(config, repo.repository), gate = gates.get(id), waiting = !!gate && gate.until > Date.now();
    const windows = attemptProgress.get(id) ?? repo.quality?.windows ?? null;
    const until = waiting ? new Date(gate!.until).toISOString() : null;
    if (placeholder) return { state: "catching-up", reason: waiting ? gate!.reason : null, until, windows };
    if (waiting) return { state: "waiting", reason: gate!.reason, until, windows };
    if (repo.quality?.state === "degraded") return { state: "degraded", reason: describeQuality(repo.quality), until: null, windows: repo.quality.windows };
    return { state: "ok", reason: null, until: null, windows: null };
  }
  function repositorySet(values: Awaited<ReturnType<typeof settings.get>>): string[] {
    const config = configuration(values);
    if (repositoryList?.configuration === config) return repositoryList.names;
    const names = splitRepositories(values.repository);
    const shared = database.prepare("SELECT repository FROM repository_history WHERE configuration = ?").all(config) as { repository: string }[];
    for (const row of shared) if (repositorySchema.safeParse(row.repository).success) names.push(row.repository);
    const snapshots = database.prepare("SELECT data FROM dashboard_snapshots WHERE configuration = ? ORDER BY refreshed_at DESC LIMIT 8").all(config) as { data: string }[];
    for (const row of snapshots) try { names.push(...parseStoredDashboard(row.data).repositories.map((repo) => repo.repository)); } catch { /* Invalid snapshot. */ }
    return uniqueRepositories(names);
  }
  async function joinRefresh(data: DashboardData, placeholders?: ReadonlySet<string>, range = data.repositories[0]?.range ?? resolveRange(null)): Promise<DashboardData> {
    const values = await settings.get();
    const config = configuration(values);
    const known = repositoryList?.configuration === config ? repositoryList.names : uniqueRepositories(splitRepositories(values.repository));
    // A configured repository with nothing stored is shown as a placeholder next to the completed ones, in configured order.
    const missing = known ? known.filter((name) => !data.repositories.some((repo) => repo.repository === name)) : [];
    const all = [...data.repositories, ...missing.map((name) => ({ ...placeholderMetrics(name, range), projectName: null }))];
    all.sort((a, b) => (known.indexOf(a.repository) < 0 ? Infinity : known.indexOf(a.repository)) - (known.indexOf(b.repository) < 0 ? Infinity : known.indexOf(b.repository)));
    const empty = (repo: Metrics) => repo.ciOutcomes === null && repo.ci.detail === "No data yet";
    const today = resolveRange({ days: 1 });
    return { ...data, repositories: await Promise.all(all.map(async (repo) => {
      const cold = empty(repo);
      let view = cold ? await confirmedMetrics(repo, values) : repo, rolled = false;
      // A Today view of an earlier day gives way to the new day once that day has confirmed runs; it keeps the time of the verified read.
      if (repo.range.label === "today" && Date.parse(repo.range.since) < Date.parse(today.since)) {
        const { ciRange: _ciRange, ciInsights: _ciInsights, trends: _trends, ...kept } = repo;
        const blank = { ...kept, ...placeholderMetrics(repo.repository, today), updatedAt: repo.updatedAt, pullRequests: repo.pullRequests, reviewQueue: repo.reviewQueue, production: repo.production };
        const next = await confirmedMetrics(blank, values);
        if (next !== blank) { view = next; rolled = true; }
      }
      return { ...view, refresh: refreshOf(config, repo, (placeholders?.has(repo.repository) ?? false) || cold || rolled) };
    })) };
  }
  async function metrics(input: RangeInput, force = false): Promise<DashboardData> {
    const version = generation;
    const values = await settings.get();
    const config = configuration(values);
    const selection = selectionKey(input);
    const key = `${version}:${config}:${selection}`;
    const pendingKey = JSON.stringify([key, force]);
    const existing = pending.get(pendingKey);
    if (existing) return joinRefresh(await existing);
    const recent = force ? recentFull.get(key) : undefined;
    if (recent && Date.now() - recent.at < 60_000 && !quota.usage().backgroundPause) return joinRefresh(recent.result);
    const histories: Record<string, HistoricalRecords> = {};
    const outcome: CollectOutcome = { placeholders: new Set() };
    const commit = (repo: Metrics, records: HistoricalRecords, published: boolean, projectName: string | null, authSource: DashboardData["authSource"], discoveryError: string | null) => {
      if (failedRequired(repo) || version !== generation || controller.signal.aborted) return;
      let shouldPublish = published;
      const entry = { ...repo, projectName };
      if (!storeRows(selection, config, { repositories: [entry], authSource, discoveryError }, { [repo.repository]: records }, version, false, undefined, (previous) => {
        const old = previous?.repositories.find((item) => item.repository === repo.repository);
        shouldPublish ||= !!old && Date.parse(repo.updatedAt) > Date.parse(old.updatedAt);
        repo.publishedAt = shouldPublish ? new Date().toISOString() : old?.publishedAt ?? null;
        entry.publishedAt = repo.publishedAt;
      })) return;
      if (shouldPublish) {
        const windows = repo.quality?.windows, backfill = runtimeFor(repo.repository).backfill;
        bb.log.info(`published ${repo.repository} at ${repo.publishedAt}: windows ${windows ? `${windows.stored}/${windows.total}` : "unknown"}, stale ${repo.quality?.staleWindows ?? "unknown"}, backfill remaining ${backfill?.observed ? backfill.status.remaining : "unknown"}`);
      }
    };
    const request = collect(input, values, histories, force, version, outcome, commit).then(async (result) => {
      if (version === generation && !controller.signal.aborted) {
        if (result.repositories.length && !result.repositories.some(failedRequired) && Object.keys(histories).length === result.repositories.length) {
          for (const [stale, entry] of recentFull) if (Date.now() - entry.at >= 60_000) recentFull.delete(stale);
          recentFull.set(key, { at: Date.now(), result });
        }
        clean();
      }
      if (!force && result.repositories.some(failedRequired)) {
        const saved = await snapshotRead(input, false);
        if (saved) return { ...result, repositories: result.repositories.map((repo) => {
          if (!failedRequired(repo)) return repo;
          const previous = saved.repositories.find((item) => item.repository === repo.repository);
          return previous ? { ...previous, pullRequests: repo.pullRequests, reviewQueue: repo.reviewQueue } : repo;
        }) };
      }
      return result;
    });
    pending.set(pendingKey, request);
    try { return await joinRefresh(await request, outcome.placeholders); }
    catch (error) {
      if (!(error instanceof QuotaDeferred)) throw error;
      const snapshot = await handlers.snapshot(input);
      if (!snapshot) throw error;
      return snapshot;
    } finally { pending.delete(pendingKey); }
  }
  // Lower-cased repository -> id of the BB project linked to it; refreshed by every successful discovery.
  let projectIds = new Map<string, string>();
  async function discover(values: Values) {
    const repositories = splitRepositories(repositoriesSettingSchema.parse(values.repository));
    const projectNames = new Map<string, string>(), linked = new Map<string, string>();
    let discoveryError: string | null = null;
    if (values.importBbRepositories) {
      try {
        const projects = await bb.sdk.projects.list({ includePersonal: true, signal: controller.signal });
        for (const project of projects) {
          const repo = githubRepository(project.gitRemoteUrl);
          if (repo) {
            repositories.push(repo);
            if (!projectNames.has(repo.toLowerCase())) { projectNames.set(repo.toLowerCase(), project.name); linked.set(repo.toLowerCase(), project.id); }
          }
        }
      } catch {
        controller.signal.throwIfAborted();
        discoveryError = "Unable to discover BB project repositories. Additional repositories are still shown; retry to update the project list.";
      }
    }
    // A failed discovery keeps the last known links instead of disabling "New session".
    if (!discoveryError) projectIds = linked;
    return { names: uniqueRepositories(repositories), projectNames, discoveryError };
  }
  async function collect(input: RangeInput, values: Awaited<ReturnType<typeof settings.get>>, histories: Record<string, HistoricalRecords>, force: boolean, version: number, outcome: CollectOutcome, commit: (repo: Metrics, records: HistoricalRecords, published: boolean, projectName: string | null, authSource: DashboardData["authSource"], discoveryError: string | null) => void): Promise<DashboardData> {
    const range = resolveRange(input);
    markDeep(range);
    const { names, projectNames, discoveryError } = await discover(values);
    const { token, source } = await resolveGithubToken(values.token, controller.signal);
    if (version === generation && !discoveryError) {
      repositoryList = { configuration: configuration(values), names };
      clean();
    }
    return {
      repositories: await Promise.all(names.map(async (repo) => {
        const projectName = projectNames.get(repo.toLowerCase()) ?? null;
        const config = configuration(values);
        let old: Metrics | undefined;
        let count: PromiseSettledResult<Awaited<ReturnType<typeof currentPullRequests>>> | undefined;
        let reviews: PromiseSettledResult<Awaited<ReturnType<typeof currentReviewQueue>>> | undefined;
        let cachedCount: { metric: Awaited<ReturnType<typeof currentPullRequests>>; checkedAt: number } | undefined;
        if (!force) {
          const cacheKey = JSON.stringify([config, createHash("sha256").update(token ?? "").digest("hex")]);
          const query = encodeURIComponent(`repo:${repo} is:pr is:open`);
          const row = database.prepare("SELECT data, checked_at FROM github_responses WHERE cache_key = ?").get(JSON.stringify([cacheKey, `/search/issues?q=${query}&per_page=1`])) as { data: string; checked_at: number } | undefined;
          if (row) {
            try {
              const response = JSON.parse(row.data);
              const metric = await currentPullRequests(repo, async () => response);
              cachedCount = { metric, checkedAt: row.checked_at };
            } catch { /* Invalid cached response cannot supply a value or its time. */ }
          }
          const live = cachedRequest(cacheKey, token, controller.signal, 0, false, () => version === generation && !controller.signal.aborted, "live");
          [count, reviews] = await Promise.allSettled([currentPullRequests(repo, live, values.refreshSeconds * 1000), currentReviewQueue(repo, live, values.refreshSeconds * 1000)]);
          if (count.status === "rejected" || reviews.status === "rejected") {
            const row = database.prepare("SELECT data FROM dashboard_snapshots WHERE selection = ? AND configuration = ?").get(selectionKey(input), config) as { data: string } | undefined;
            try { if (row) old = parseStoredDashboard(row.data).repositories.find((item) => item.repository === repo); } catch { /* Invalid older row. */ }
          }
        }
        const current = (metrics: Metrics, carried?: Record<string, number>): Metrics => {
          let result = metrics;
          if (count?.status === "fulfilled") result = { ...result, pullRequests: count.value };
          else if (count?.status === "rejected") {
            const previous = cachedCount?.metric ?? (old?.pullRequests.value != null ? old.pullRequests : result.pullRequests);
            if (previous.value != null) {
              const staleAsOf = old?.quality?.staleSources.find((item) => item.source === "pullRequests")?.asOf;
              const existing = /^As of (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC/.exec(previous.detail);
              const asOf = cachedCount?.checkedAt ?? (staleAsOf ? Date.parse(staleAsOf) : existing ? Date.parse(existing[1]!.replace(" ", "T") + ":00Z") : Date.parse(old?.updatedAt ?? result.updatedAt));
              result = { ...result, pullRequests: { ...previous, detail: carriedDetail(previous.detail, asOf, true) } };
            }
          }
          if (reviews?.status === "fulfilled") result = { ...result, reviewQueue: reviews.value };
          else if (reviews?.status === "rejected" && old?.reviewQueue.total != null) result = { ...result, reviewQueue: old.reviewQueue };
          const refreshed = new Set<string>();
          if (count?.status === "fulfilled") refreshed.add("pullRequests");
          if (reviews?.status === "fulfilled") refreshed.add("reviewQueue");
          for (const source of refreshed) if (carried) delete carried[source];
          if (result.quality && refreshed.size) {
            const staleSources = result.quality.staleSources.filter((item) => !refreshed.has(item.source));
            const state = result.quality.staleWindows || staleSources.length || result.quality.uncheckedDrafts ? "degraded" : "ok";
            result = { ...result, quality: { ...result.quality, staleSources, state } };
          }
          return result;
        };
        try {
          const loaded = await collectRepository(repo, input, range, values, token, force, version, projectName, source, (records) => { histories[repo] = records; }, (metrics, records, published) => commit(metrics, records, published, projectName, source, discoveryError), names, current);
          return { ...current(loaded), projectName };
        } catch (error) {
          if (!(error instanceof QuotaDeferred)) throw error;
          // `old` may be the row read above for a failed live read: the stored view can be newer than it.
          const saved = (await snapshotRead(input, false))?.repositories.find((item) => item.repository === repo) ?? old;
          if (!saved) outcome.placeholders.add(repo);
          let loaded = saved ?? placeholderMetrics(repo, range);
          if (loaded.deployments.value != null) {
            const staleAsOf = loaded.quality?.staleSources.find((item) => item.source === "deployments")?.asOf;
            const previousTime = /As of (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC/.exec(loaded.deployments.detail);
            const asOf = staleAsOf ? Date.parse(staleAsOf) : previousTime ? Date.parse(previousTime[1]!.replace(" ", "T") + ":00Z") : Date.parse(loaded.updatedAt);
            loaded = { ...loaded, deployments: { ...loaded.deployments, detail: carriedDetail(loaded.deployments.detail, asOf) } };
          }
          loaded = current(loaded);
          // A PR-only update must not replace the historical records or move their publication time.
          if (saved && version === generation && !controller.signal.aborted) {
            const row = database.prepare("SELECT data FROM dashboard_snapshots WHERE selection = ? AND configuration = ?").get(selectionKey(input), config) as { data: string } | undefined;
            if (row) {
              try {
                const snapshot = parseStoredDashboard(row.data);
                const index = snapshot.repositories.findIndex((item) => item.repository === repo);
                if (index >= 0) {
                  const entry = snapshot.repositories[index]!;
                  if (JSON.stringify(entry.pullRequests) !== JSON.stringify(loaded.pullRequests) || JSON.stringify(entry.reviewQueue) !== JSON.stringify(loaded.reviewQueue) || entry.deployments.detail !== loaded.deployments.detail || JSON.stringify(entry.quality) !== JSON.stringify(loaded.quality)) {
                    snapshot.repositories[index] = { ...entry, pullRequests: loaded.pullRequests, reviewQueue: loaded.reviewQueue, deployments: loaded.deployments, ...(loaded.quality ? { quality: loaded.quality } : {}) };
                    database.prepare("UPDATE dashboard_snapshots SET data = ? WHERE selection = ? AND configuration = ? AND data = ?").run(JSON.stringify(snapshot), selectionKey(input), config, row.data);
                  }
                }
              } catch { /* Invalid older row is left for the next complete publication. */ }
            }
          }
          return { ...loaded, projectName };
        }
      })),
      authSource: source,
      discoveryError,
    };
  }
  /** What a repository shows before its first snapshot exists; never stored. */
  function placeholderMetrics(repository: string, range: DateRange): Metrics {
    const empty = { value: null, detail: "No data yet", error: null, series: null, seriesError: null };
    return { repository, updatedAt: new Date().toISOString(), range, deployments: empty, pullRequests: empty, ci: empty, pullRequestsCreated: empty, ciOutcomes: null,
      commitActivity: { commits: null, additions: null, deletions: null, branch: null, error: null }, reviewQueue: { total: null, items: [], error: null }, production: { deployment: null, error: null } };
  }
  /** The sources a stored snapshot carried and the time each was read (its quality says so), so a history rebuilt from it keeps the original times. */
  function carriedOf(metrics: Metrics): Record<string, number> | undefined {
    const sources = metrics.quality?.staleSources ?? [];
    return sources.length ? Object.fromEntries(sources.map((item) => [item.source, Date.parse(item.asOf)])) : undefined;
  }
  /** `readOnly` leaves the stored rows alone: no last-used mark and no recovered history written. */
  function readHistory(repository: string, config: string, { readOnly = false } = {}): RepositoryHistory | undefined {
    const row = database.prepare("SELECT data FROM repository_history WHERE repository = ? AND configuration = ?").get(repository, config) as { data: string | Uint8Array } | undefined;
    if (row) { try {
      const result = historySchema.parse(JSON.parse(decompress(row.data)));
      if (!readOnly) database.prepare("UPDATE repository_history SET last_used_at = ? WHERE repository = ? AND configuration = ?").run(Date.now(), repository, config);
      return result;
    } catch { /* Fall back to validated snapshots. */ } }
    const snapshots = database.prepare("SELECT data, history FROM dashboard_snapshots WHERE configuration = ? AND history IS NOT NULL ORDER BY refreshed_at DESC LIMIT 8").all(config) as { data: string; history: string | Uint8Array }[];
    let best: RepositoryHistory | undefined;
    for (const snapshot of snapshots) {
      try {
        const dashboard = dashboardSchema.parse(JSON.parse(snapshot.data));
        const metrics = dashboard.repositories.find((repo) => repo.repository === repository);
        const records = z.record(repositorySchema, historicalRecordsSchema).parse(JSON.parse(decompress(snapshot.history)))[repository];
        if (metrics && records && (!best || Date.parse(metrics.range.until) - Date.parse(metrics.range.since) > Date.parse(best.coverage.until) - Date.parse(best.coverage.since))) {
          const carried = carriedOf(metrics);
          best = { metrics, records, coverage: metrics.range, checkedAt: Date.parse(metrics.updatedAt), authSource: dashboard.authSource, ...(carried ? { carried } : {}) };
        }
      } catch { /* Ignore incomplete legacy history. */ }
    }
    if (best && !readOnly && !controller.signal.aborted) database.prepare("INSERT INTO repository_history (repository, configuration, data, last_used_at) VALUES (?, ?, ?, ?) ON CONFLICT(repository, configuration) DO NOTHING").run(repository, config, compress(JSON.stringify(best)), Date.now());
    return best;
  }
  /** Sets the wait of a repository from a budget pause: the time the next unit of work fits the rolling hour (read from the actual send times), and never less than one refresh interval. A unit larger than the budget can ever hold is a configuration fault: it is checked again after an hour, not retried. */
  function setGate(id: string, repository: string, error: QuotaDeferred, token: string | undefined, ttl: number, stage: "actions" | "other" = "actions") {
    const at = Date.now(), pause = error.pause;
    const capacity = quota.backgroundCapacity(token);
    const unit = stage === "actions" ? Math.max(UNIT_SENDS, error.unit ?? 0) : UNIT_SENDS;
    const free = pause.reason === "live-headroom" || pause.reason === "hourly-cap" ? quota.slotsFreeAt(unit, "background", token) : pause.until;
    const never = stage === "actions" && (pause.reason === "capacity" || unit > capacity || free === Infinity);
    const gate: Gate = { pause, reason: never ? `capacity (a unit of ${unit} requests, background budget ${capacity} an hour)` : pause.reason, until: never ? at + 3_600_000 : Math.max(at + ttl, Number.isFinite(free) ? free : at + 3_600_000) };
    gates.set(id, gate);
    // One line per wait, not one per retry: nothing is started again before `until`.
    bb.log.info(`CI ${stage === "other" ? "sources" : "history"} for ${repository} waits for the GitHub budget (${gate.reason}) until ${new Date(gate.until).toISOString()}.`);
  }
  /** The class of a failure, for the gate reason: the log line keeps the message. */
  function errorKind(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && error.name === "ZodError") return "parse";
    if (/Run counts changed|Incomplete run history|outside the time window|overlapping|more than 1,000|run history is (incomplete|too old)/i.test(message)) return "pagination";
    if (/^GitHub (returned|rate limit)/.test(message)) return "http";
    if (error instanceof Error && (error.name === "TimeoutError" || /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket/i.test(`${message} ${String(error.cause ?? "")}`))) return "network";
    return "unknown";
  }
  /** A failed background attempt waits out a backoff of its own (and keeps the previous snapshot): no repository retries every tick. */
  function setErrorGate(id: string, repository: string, error: unknown) {
    const at = Date.now(), delay = Math.min(30 * 60_000, (failures.get(id) ?? 30_000) * 2);
    failures.set(id, delay);
    const gate: Gate = { pause: { reason: "github", until: at + delay }, reason: `error:${errorKind(error)}`, until: at + delay };
    gates.set(id, gate);
    bb.log.warn(`CI history for ${repository} failed (${gate.reason}); the next attempt is not before ${new Date(gate.until).toISOString()}. ${error instanceof Error ? error.message : String(error)}`.slice(0, 400));
  }
  /**
   * One attempt per repository, cache path included: a selection that arrives while another runs waits for it and looks again when it settles, and only the one that
   * finds no flight registers its own, synchronously, before anything else awaits. Everything after (gate, stored state, plan, requests) runs under that flight.
   */
  async function collectRepository(repository: string, input: RangeInput, range: DateRange, values: Awaited<ReturnType<typeof settings.get>>, token: string | undefined, force: boolean, version: number, projectName: string | null, authSource: DashboardData["authSource"], onHistory: (records: HistoricalRecords) => void, onComplete: (metrics: Metrics, records: HistoricalRecords, published: boolean) => void, order: string[], current: (metrics: Metrics, carried?: Record<string, number>) => Metrics): Promise<Metrics> {
    const key = JSON.stringify([version, configuration(values), repository]);
    for (let running = repositoryPending.get(key); running; running = repositoryPending.get(key)) await running.catch((error) => { if (!(error instanceof QuotaDeferred)) throw error; });
    let settleFlight!: { resolve: (metrics: Metrics) => void; reject: (error: unknown) => void };
    const flight = new Promise<Metrics>((resolve, reject) => { settleFlight = { resolve, reject }; });
    flight.catch(() => { /* Waiting selections read the outcome themselves. */ });
    repositoryPending.set(key, flight);
    try {
      const metrics = await collectRepositoryLocked(repository, input, range, values, token, force, version, projectName, authSource, onHistory, onComplete, order, current);
      settleFlight.resolve(metrics);
      return metrics;
    } catch (error) {
      settleFlight.reject(error);
      throw error;
    } finally { if (repositoryPending.get(key) === flight) repositoryPending.delete(key); }
  }
  async function collectRepositoryLocked(repository: string, input: RangeInput, range: DateRange, values: Awaited<ReturnType<typeof settings.get>>, token: string | undefined, force: boolean, version: number, projectName: string | null, authSource: DashboardData["authSource"], onHistory: (records: HistoricalRecords) => void, onComplete: (metrics: Metrics, records: HistoricalRecords, published: boolean) => void, order: string[], current: (metrics: Metrics, carried?: Record<string, number>) => Metrics): Promise<Metrics> {
    const config = configuration(values);
    const gateId = gateKey(config, repository);
    const ttl = values.refreshSeconds * 1000;
    // Background callers wait out a budget pause: nothing is started until it has passed. A foreground refresh bypasses it.
    const gate = force ? undefined : gates.get(gateId);
    if (gate && gate.until > Date.now()) throw new QuotaDeferred(gate.pause);
    const source = readHistory(repository, config);
    const canWrite = () => version === generation && !controller.signal.aborted;
    const request = cachedRequest(JSON.stringify([config, createHash("sha256").update(token ?? "").digest("hex")]), token, controller.signal, ttl, force, canWrite);
    const startedAt = lastStarted = Math.max(Date.now(), lastStarted + 1);
    let exactLoaded = false, exactMetrics: DashboardData["repositories"][number] | undefined;
    let lastPublished = 0, lastPending = "";
    const progress = (metrics: Metrics) => {
      // Pending changes always go out; ticks that only advance listing progress are limited to one per 2 s.
      const pendingKey = (metrics.pending ?? []).join();
      if (metrics.loading && pendingKey === lastPending && Date.now() - lastPublished < 2000) return;
      lastPending = pendingKey;
      lastPublished = Date.now();
      if (!force && metrics.ci.error && !exactLoaded) {
        exactLoaded = true;
        const exactRow = database.prepare("SELECT data FROM dashboard_snapshots WHERE selection = ? AND configuration = ?").get(selectionKey(input), config) as { data: string } | undefined;
        try { if (exactRow) exactMetrics = parseStoredDashboard(exactRow.data).repositories.find((item) => item.repository === repository); } catch { /* Invalid older row. */ }
      }
      const visible = !force && exactMetrics && metrics.ci.error ? { ...metrics, ci: { ...exactMetrics.ci, error: metrics.ci.error }, ciOutcomes: exactMetrics.ciOutcomes, ciInsights: exactMetrics.ciInsights, trends: exactMetrics.trends, updatedAt: exactMetrics.updatedAt, ...(exactMetrics.ciRange ? { ciRange: exactMetrics.ciRange } : {}) } : metrics;
      if (canWrite()) bb.realtime.publish("metrics-progress", { selection: JSON.stringify(input ?? { days: 7 }), startedAt, order, metrics: { ...visible, projectName } });
    };
    let asOf = range;
    if (source) { try { asOf = resolveRange(input, new Date(source.coverage.until)); } catch { /* A newer calendar selection requires fresh coverage. */ } }
    if (!force && source && Date.now() - Date.parse(source.metrics.updatedAt) >= 0 && Date.now() - Date.parse(source.metrics.updatedAt) < ttl && Date.parse(asOf.since) >= Date.parse(source.coverage.since) && Date.parse(asOf.until) <= Date.parse(source.coverage.until)
      && (Date.parse(range.until) <= Date.parse(source.coverage.until) || Date.now() - Date.parse(source.coverage.until) < ttl)) {
      // One repository history serves every contained view; PR creation counts remain range-specific.
      // Cached loads only ever add draft classifications to the stored runs; rewrite the row only when one was added.
      const classified = () => source.records.runs.reduce((count, run) => count + (run.draftDeferred === undefined ? 0 : 1), 0), before = classified();
      const storedRow = database.prepare("SELECT data FROM repository_history WHERE repository = ? AND configuration = ?").get(repository, config) as { data: string | Uint8Array } | undefined;
      let metrics = await loadMetrics(repository, token, controller.signal, asOf, { metrics: source.metrics, records: source.records }, undefined, { request, draftRules: draftRules(values), carriedSources: source.carried, onProgress: progress, onWarning: (message) => { if (canWrite()) bb.log.warn(`Dashboard metrics for ${repository}: ${message}`); } });
      // Not over a row written meanwhile: it may hold completed runs this one does not.
      // Build times learn the classifications with that write: coverage does not move, so nothing would ingest this history later.
      if (storedRow && canWrite() && classified() !== before) database.transaction(() => {
        if (database.prepare("UPDATE repository_history SET data = ? WHERE repository = ? AND configuration = ? AND data = ?").run(compress(JSON.stringify(source)), repository, config, storedRow.data).changes) buildTimes.note(repository, source.records.runs);
      })();
      const end = selectionEnd({ ...asOf, until: range.until }), confirmed = runsBeyond(source.records, asOf.until, end) && !boundedView(input, config, repository, source.metrics.updatedAt, asOf.until);
      if (confirmed) metrics = await recomputeCi(repository, metrics, source.records, end, values);
      metrics = current(metrics);
      onComplete(metrics, rangeRecords(source.records, confirmed ? { ...asOf, until: new Date(end).toISOString() } : asOf), false);
      return metrics;
    }
    let start = Date.parse(range.since), finish = Date.parse(range.until);
    // A range after the stored coverage extends it (the span between is loaded with it): otherwise a history left behind by a failed stretch could never advance again.
    // Only a range wholly older than the stored coverage (a custom past range) is served from its own snapshot row.
    const overlaps = !!source && finish >= Date.parse(source.coverage.since);
    if (source && overlaps) {
      start = Math.min(start, Date.parse(source.coverage.since));
      finish = Math.max(finish, Date.parse(source.coverage.until));
      if (Date.parse(range.since) >= Date.now() - 90 * 86_400_000) start = Math.max(start, Date.now() - 90 * 86_400_000);
    }
    start = Math.max(start, Date.parse(minimumDate()));
    return await fullLoad();
    async function fullLoad(): Promise<Metrics> {
      // The snapshot claims the history through the cutoff, a settle lag behind the start of this attempt: the cells of the fixed grid attest it, so nothing here depends on how long the attempt lasts.
      const attemptAt = Date.now(), cutoff = Math.min(finish, attemptAt - SETTLE);
      const coverage: DateRange = { since: new Date(Math.floor(start / 86_400_000) * 86_400_000).toISOString(), until: new Date(cutoff).toISOString(), label: "repository history", bucketMs: 86_400_000 };
      let records: HistoricalRecords | undefined, carried: Record<string, number> = {}, failure: unknown;
      const segments = createSegmentStore(database, repository, config);
      segments.dropUncovered(source ? { since: Date.parse(source.coverage.since), until: Date.parse(source.coverage.until) } : null);
      const historyBounds = { start: Date.parse(coverage.since), end: cutoff };
      // Background work spends what the non-live budget has free; a foreground refresh goes through the quota as foreground traffic and is not metered here.
      const fits = (sends: number) => quota.slotsFreeAt(sends, "background", token) <= Date.now();
      const budget: HistoryBudget | undefined = force ? undefined : { fits, freeAt: (sends) => quota.slotsFreeAt(sends, "background", token), capacity: () => quota.backgroundCapacity(token) };
      // The tail of the next attempt needs what this one's tail needed: deferrable work leaves it free (never more than half of what background traffic may ever send).
      const reservation = Math.min(Math.max(lastTail.get(gateId) ?? 0, 12), Math.floor(quota.backgroundCapacity(token) / 2));
      const otherId = gateKey(config, repository, "other");
      const operation = loadMetrics(repository, token, controller.signal, range, undefined, (value, info) => { records = value; carried = info.carried; }, {
        request, draftRules: draftRules(values), historyRange: coverage, previous: source?.records, partitionCi: true,
        segments: { store: segments, coverage: source ? { since: Date.parse(source.coverage.since), until: Date.parse(source.coverage.until) } : undefined, budget, reservation, forceRecent: force, finished: runtimes.get(repository)?.completed, onStats: (stats) => lastTail.set(gateId, stats.tailSends), onWindows: (state) => attemptProgress.set(gateId, { stored: state.stored, total: state.total }) },
        otherStage: force ? undefined : { fits, reservation, held: () => { const held = gates.get(otherId); return held && held.until > Date.now() ? new QuotaDeferred(held.pause) : null; },
          pause: () => { const free = quota.slotsFreeAt(1 + reservation, "background", token); return new QuotaDeferred({ reason: "live-headroom", until: Number.isFinite(free) ? free : Date.now() + 3_600_000 }); } },
        carry: source ? { records: source.records, metrics: source.metrics, asOf: source.checkedAt, carried: source.carried ?? {}, coverage: { since: Date.parse(source.coverage.since), until: Date.parse(source.coverage.until) } } : undefined,
        onDeferred: (error, stage) => { if (stage === "actions") setGate(gateId, repository, error, token, ttl); else if (!((gates.get(otherId)?.until ?? 0) > Date.now())) setGate(otherId, repository, error, token, ttl, "other"); },
        onFailure: (error) => { failure ??= error; },
        onProgress: progress, onWarning: (message) => { if (canWrite()) bb.log.warn(`Dashboard metrics for ${repository}: ${message}`); },
      }).then(async (loaded) => {
        let metrics = current(loaded, carried);
        if (failure && !force && canWrite()) setErrorGate(gateId, repository, failure);
        if (records && canWrite()) {
          // Runs confirmed while this load ran, or created past its cutoff, stay in what it publishes.
          const merged = withCompleted(records, runtimes.get(repository)?.completed, Date.parse(coverage.since));
          let shown = range;
          if (merged) {
            // A preset reaches now, not the instant this load was asked for.
            const end = selectionEnd({ ...range, until: resolveRange(input).until });
            records = merged; shown = { ...range, until: new Date(end).toISOString() };
            metrics = await recomputeCi(repository, metrics, merged, end, values);
          }
          const checkedAt = Date.now();
          // A history that replaces one older than a day marks the catch-up: observers do not announce the events of the runs it brings in one by one.
          const gap = source && checkedAt - source.checkedAt > 86_400_000;
          const catchUpBefore = Math.max(source?.catchUpBefore ?? 0, gap ? checkedAt : 0);
          const catchUpFrom = gap ? source!.checkedAt : source?.catchUpFrom;
          const result: RepositoryHistory = { metrics, records, coverage, checkedAt, projectName, authSource, ...(Object.keys(carried).length ? { carried } : {}), ...(catchUpBefore ? { catchUpBefore, ...(catchUpFrom ? { catchUpFrom } : {}) } : {}) };
          // A range that does not touch the stored coverage is served from its own snapshot row; it must not replace the shared history.
          if (!source || overlaps) {
            database.transaction(() => {
              database.prepare("INSERT INTO repository_history (repository, configuration, data, last_used_at) VALUES (?, ?, ?, ?) ON CONFLICT(repository, configuration) DO UPDATE SET data = excluded.data, last_used_at = excluded.last_used_at").run(repository, config, compress(JSON.stringify(result)), Date.now());
              // The published history now holds the runs of the leaves it covers; other ranges' leaves are left alone.
              segments.published(historyBounds.start, historyBounds.end);
              buildTimes.ingest(repository, result);
            })();
            // The signals take it at once: an alert this history closes is not shown or announced until their next periodic read.
            const rt = runtimes.get(repository);
            if (rt) applyHistory(rt, result);
            else evaluateTiming(repository, result.records.runs);
          }
          // Range snapshots store only records covered by their own captions.
          const selectedRecords = rangeRecords(records, shown);
          onHistory(selectedRecords);
          onComplete(metrics, selectedRecords, true);
          attemptProgress.delete(gateId);
          gates.delete(gateId);
          failures.delete(gateId);
          // Pieces past their recheck bound are read again with requests to spare (oldest first, a few per cycle, the tail reservation stays free); a pause here costs nothing.
          if (!force) {
            try { await revalidateHistory({ repository, request, store: segments, start: historyBounds.start, end: historyBounds.end, coverage: { since: historyBounds.start, until: historyBounds.end }, budget, reservation, finished: runtimes.get(repository)?.completed }); }
            catch (error) { if (canWrite()) logOnce(`Dashboard history revalidation for ${repository} failed: ${describe(error)}`); }
          }
        }
        return metrics;
      });
      try { return await operation; }
      catch (error) {
        if (error instanceof QuotaDeferred && canWrite()) setGate(gateId, repository, error, token, ttl);
        else if (!(error instanceof QuotaDeferred) && !force && canWrite()) setErrorGate(gateId, repository, error);
        throw error;
      }
    }
  }
  bb.background.service("snapshot-refresh", {
    async start(signal) {
      await ready;
      if (!available || signal.aborted) return;
      const stop = () => controller.abort();
      signal.addEventListener("abort", stop, { once: true });
      try {
        while (!signal.aborted) {
          if (Date.now() >= nextCleanup && pending.size === 0 && repositoryPending.size === 0) clean(true);
          if (Date.now() >= nextRetain) await retain().catch(() => {});
          try { await metrics(null); }
          catch (error) { if (!signal.aborted && !(error instanceof QuotaDeferred)) bb.log.warn("Dashboard background refresh failed."); }
          const { refreshSeconds } = await settings.get();
          await delay(refreshSeconds * 1000, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally { signal.removeEventListener("abort", stop); }
    },
  });
  // Job-level signals: live pool polling, budgeted job backfill, classification, incident tracking and push.
  type RepositorySignals = SignalsOutput["repositories"][number];
  type View = Omit<RepositorySignals, "signals" | "problems" | "projectId">;
  type Incidents = { open: Signal[]; recent: Signal[] };
  type Runtime = {
    /** Last GitHub ask per pending queue removal key, so a PR is rechecked at a slow pace instead of every loop. */
    removalChecked?: Map<string, number>;
    repository: string; signal: AbortSignal; etags: Map<string, GitHubResponse>; liveKnown: boolean; pools: PoolQueueState[]; liveJobs?: JobRecord[]; truncated: boolean; runsTruncated?: boolean; polledAt: string | null; stalls: Signal[];
    defaultBranch: string | null; historyReadAt: number; alerts?: CiInsights["alerts"]; handled?: Record<string, Handled>;
    /** From the history read with `alerts`: events of runs before it are not announced one by one (catch-up after a long gap). */
    catchUpBefore?: number; catchUpFrom?: number;
    /** Runs of the previous live poll, and those that left it since (fast path: fetched ahead of the history refresh). Run ids of each alert's failure streak, for observer verdicts. */
    liveRunIds?: Set<number>; finished: Set<number>; completed: Map<number, Run>; alertStreaks: Map<number, number[]>;
    /** Start of the last listing of recently completed runs that succeeded, and of the failed ones. */
    completionsAt?: number; failuresAt?: number;
    /** Failed runs of the history read with `alerts`: a rerun of one is looked up. */
    failed?: Run[];
    backfill?: { key: string; enqueued: string; run: ReturnType<typeof createBackfill>; observed?: true; status: { processed: number; remaining: number; pausedUntil: number | null; failed: number } };
    analysis?: { key: string; at: number; since: string; classified: ClassifiedJob[]; reruns: RerunSummary[]; massCancels: MassCancel[]; queueOnly: Set<number>; samples: TimingSample[]; laneTimings: ReturnType<typeof laneTimings>; summary: ReturnType<typeof summarizeAnalysis> };
    incidents?: Incidents; persisted?: string; resultIds?: string; tracker: ReturnType<typeof createIncidentTracker>; view?: View; signature?: string;
  };
  const runtimes = new Map<string, Runtime>();
  const loggedErrors = new Set<string>();
  let nextPrune = 0;
  const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
  function logOnce(message: string) {
    if (loggedErrors.has(message)) return;
    if (loggedErrors.size >= 100) loggedErrors.clear();
    loggedErrors.add(message);
    bb.log.warn(message);
  }
  const actorNames = (values: Values) => ({ owner_sre: values.actorOwnerSre, pr_author: values.actorPrAuthor, lead: values.actorLead, manager: values.actorManager });
  const zeroSummary = (repository: string) => summarizeAnalysis({ classified: [], reruns: [], massCancels: [], losses: runnerLosses([]), repository });
  const emptyView = (repository: string, days: number, now: number): View => ({
    repository, updatedAt: null, error: null, live: { pools: [], truncated: false, polledAt: null },
    window: { since: new Date(now - days * 86_400_000).toISOString(), until: new Date(now).toISOString() },
    ...zeroSummary(repository), backfill: { remaining: 0, failed: 0, pausedUntil: null, coveredSince: null },
  });
  function runtimeFor(repo: string): Runtime {
    let rt = runtimes.get(repo);
    if (!rt) {
      const created: Runtime = { repository: repo, signal: controller.signal, etags: new Map(), liveKnown: false, pools: [], truncated: false, polledAt: null, stalls: [], defaultBranch: null, historyReadAt: 0, finished: new Set(), completed: new Map(), alertStreaks: new Map(),
        tracker: createIncidentTracker(() => created.incidents, (state) => { created.incidents = state; }) };
      runtimes.set(repo, rt = created);
    }
    return rt;
  }
  // Conclusions a later attempt can replace unseen. GitHub lists runs by each of them, but not by startup_failure.
  const listedConclusions = ["failure", "cancelled", "timed_out", "action_required", "stale"];
  const mayBeRerun = (run: Run) => run.conclusion === "startup_failure" || listedConclusions.includes(run.conclusion ?? "");
  /** Runs known as unsuccessful that GitHub still lets be rerun (30 days), newest first; a confirmed attempt replaces the stored one. */
  const rerunnable = (rt: Runtime, now: number) => [...new Map([...rt.failed ?? [], ...rt.completed.values()].map((run) => [run.id, run])).values()]
    .filter((run) => mayBeRerun(run) && now - Date.parse(run.created_at) < 30 * 86_400_000).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  /** What the signals use from the stored run history. */
  function applyHistory(rt: Runtime, history: RepositoryHistory) {
    evaluateTiming(rt.repository, history.records.runs);
    rt.defaultBranch = history.records.branch ?? history.metrics.ciInsights?.defaultBranch ?? null;
    rt.catchUpBefore = history.catchUpBefore; rt.catchUpFrom = history.catchUpFrom;
    rt.failed = history.records.runs.filter(mayBeRerun);
    if (history.metrics.ciInsights) applyAlerts(rt, history.records.runs, history.metrics.ciInsights.alerts);
  }
  function applyAlerts(rt: Runtime, runs: Run[], alerts: CiInsights["alerts"]) {
    rt.alerts = alerts;
    rt.alertStreaks = new Map(alerts.map((alert) => [alert.runId, alertStreak(runs, alert).map((run) => run.id)]));
  }
  type TimingRow = { repository: string; workflow_id: number; event: string; metric: TimingMetric; workflow_name: string | null; minutes: number | null; episode: string | null; since: string | null; notified_at: number | null; count: number; value: number | null };
  const timingRows = (repo: string) => database.prepare("SELECT * FROM ci_timing_limits WHERE repository = ?").all(repo.toLowerCase()) as TimingRow[];
  function evaluateTiming(repo: string, runs: Run[]) {
    for (const row of timingRows(repo)) {
      const sample = timingWindow(runs, row.workflow_id, row.event), value = timingValue(sample, row.metric);
      const open = timingTransition(!!row.episode, row.minutes, sample.length, value);
      const episode = open ? row.episode ?? `slow_ci:${randomUUID()}` : null;
      database.prepare("UPDATE ci_timing_limits SET count = ?, value = ?, workflow_name = ?, episode = ?, since = ?, notified_at = ? WHERE repository = ? AND workflow_id = ? AND event = ?")
        .run(sample.length, value, sample[0]?.name ?? row.workflow_name, episode, episode ? row.since ?? new Date().toISOString() : null, episode && row.episode ? row.notified_at : null, row.repository, row.workflow_id, row.event);
    }
  }
  function timingRow(repo: string, workflowId: number, event: string) {
    return timingRows(repo).find((row) => row.workflow_id === workflowId && row.event === event);
  }
  function timingStatus(row?: TimingRow) {
    return { metric: row?.metric ?? "median" as const, minutes: row?.minutes ?? null, count: row?.count ?? 0, value: row?.value ?? null, since: row?.since ?? null, notified: row?.notified_at != null };
  }
  /** The comparison of the weekly notice, Investigate and a slow_ci: read: the last 20 successful runs now and a week ago, and the jobs of those attempts only. */
  function compareTiming(repo: string, runs: Run[], row: TimingRow, now: number) {
    if (row.value === null || row.minutes === null) return undefined;
    const current = timingWindow(runs, row.workflow_id, row.event), old = timingWindow(runs, row.workflow_id, row.event, now - 7 * 86_400_000);
    const jobs = jobStore.listAttemptJobs(repo, [...current, ...old].map((run) => ({ runId: run.id, attempt: run.run_attempt ?? 1 })));
    return { metric: row.metric, value: row.value, minutes: row.minutes, previous: old.length === 20 ? timingValue(old, row.metric) : null, currentCount: current.length, previousCount: old.length, evidence: timingEvidence(current, old, jobs) };
  }
  /** The "Timing comparison" lines of a slow_ci: problem; undefined for any other id. */
  function timingLines(repo: string, id: string, runs: Run[] | undefined): string[] | undefined {
    const row = id.startsWith("slow_ci:") ? timingRows(repo).find((item) => item.episode === id) : undefined;
    if (!row) return undefined;
    const compared = runs && compareTiming(repo, runs, row, Date.now());
    return compared ? slowTimingEvidence(compared) : ["Timing comparison unavailable (stored history is missing)."];
  }
  async function loadIncidents(repo: string, rt: Runtime) {
    rt.incidents ??= await bb.storage.kv.get<Incidents>(`incidents:${repo}`);
    return rt.incidents;
  }
  async function repositoryNames(values: Values) {
    return repositoryList?.configuration === configuration(values) ? repositoryList.names : (await discover(values)).names;
  }
  async function loadHandled(repo: string, rt: Runtime) {
    if (!rt.handled) {
      const stored = z.record(z.string(), handledSchema).safeParse(await bb.storage.kv.get(`handled:${repo}`));
      rt.handled ??= stored.success ? stored.data : {};
    }
    return rt.handled;
  }
  async function saveHandled(repo: string, rt: Runtime) {
    // shortcut: keep the 200 most recent entries; pruning of closed problems keeps this far below the cap in practice.
    rt.handled = Object.fromEntries(Object.entries(rt.handled ?? {}).sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at)).slice(0, 200));
    await bb.storage.kv.set(`handled:${repo}`, rt.handled);
  }
  const problemsOf = async (repo: string, rt: Runtime) => {
    const handled = await loadHandled(repo, rt);
    const problems = buildProblems(repo, (await loadIncidents(repo, rt))?.open ?? [], withoutBenignAlerts(rt.alerts ?? [], rt.analysis?.classified ?? []), handled);
    for (const row of timingRows(repo)) if (row.episode && row.since) problems.push({ id: row.episode, severity: "warning", title: `CI is slower than its limit: ${row.workflow_name ?? `Workflow ${row.workflow_id}`} · ${row.event}`, what: `${timingMetricLabel(row.metric)} of the last 20 runs is ${elapsed(row.value)}, the limit is ${row.minutes}m.`, impact: "Successful CI runs are taking longer than the configured limit.", where: {}, since: row.since, handled: handled[row.episode] ?? null });
    return problems.sort((a, b) => Number(b.severity === "critical") - Number(a.severity === "critical") || Date.parse(b.since) - Date.parse(a.since));
  };
  async function configuredRepository(repository: string, values: Values) {
    const found = (await repositoryNames(values)).find((name) => name.toLowerCase() === repository.toLowerCase());
    if (!found) throw new Error("Repository is not configured in CI Dashboard or could not be discovered. Pass a configured owner/repo such as acme/app, or add it in plugin settings and retry.");
    return found;
  }
  // Same numbers for the navigationBadge RPC and the SIGNALS_CHANGED payload, so the badge needs no extra RPC. Handled problems do not count.
  type Problems = Awaited<ReturnType<typeof problemsOf>>;
  async function badgeCounts(values: Values, known?: string, problems?: Problems) {
    const open = (await Promise.all((await repositoryNames(values)).map(async (repo) => (repo === known && problems ? problems : await problemsOf(repo, runtimeFor(repo))).filter((problem) => !problem.handled)))).flat();
    return { count: open.length, critical: open.filter((problem) => problem.severity === "critical").length };
  }
  // One repository's change: the UI refetches only that row.
  const changed = async (values: Values, repository: string, known?: Problems): Promise<SignalsChanged> => ({ ...await badgeCounts(values, repository, known), repository });
  // --- observer threads ---
  // Subscriptions and per-type start times are shared by all repositories; sent keys and the digest queue are per repository.
  let observerGlobal: ObserverGlobal | undefined;
  let observerChain: Promise<unknown> = Promise.resolve();
  const serialObserver = <T>(job: () => Promise<T>) => { const run = observerChain.then(job, job); observerChain = run.catch(() => {}); return run; };
  const threadGone = /\b404\b|not found|archived|deleted/i;
  async function removeObserver(threadId: string, why: string) {
    const values = await settings.get(), ids = parseObserverThreads(values.observerThreads);
    if (!ids.includes(threadId)) return;
    await settings.experimental_set({ observerThreads: ids.filter((id) => id !== threadId).join(", ") });
    logOnce(`CI observer: ${threadId} removed from observer threads (${why})`);
  }
  // Marks the sender for the receiving agent, like bb's own thread-message header.
  const withHeader = (text: string) => `[bb message from plugin:${bb.pluginId}]\n\n${text}`;
  async function notify(threadId: string, text: string) {
    try { await sendOrAppend(bb, { threadId, text }); }
    catch (error) {
      // Logged once per thread; the event is not retried (it is already marked sent), and a thread that no longer exists is dropped.
      logOnce(`CI observer: message to ${threadId} failed: ${describe(error)}`);
      if (threadGone.test(describe(error))) await removeObserver(threadId, "thread no longer available").catch((e) => logOnce(`CI observer: could not drop ${threadId}: ${describe(e)}`));
    }
  }
  // Check every pass: a thread may have been archived while the plugin was stopped.
  async function observerScope(threadId: string): Promise<string | null> {
    let projectId: string;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.archivedAt || thread.deletedAt) { await removeObserver(threadId, thread.archivedAt ? "thread archived" : "thread deleted"); return null; }
      projectId = thread.projectId;
    } catch (error) {
      logOnce(`CI observer: no project for ${threadId}: ${describe(error)}`);
      if (threadGone.test(describe(error))) await removeObserver(threadId, "thread no longer available").catch((e) => logOnce(`CI observer: could not drop ${threadId}: ${describe(e)}`));
      return null;
    }
    try { return githubRepository((await bb.sdk.projects.get({ projectId })).gitRemoteUrl)?.toLowerCase() ?? null; }
    catch (error) { logOnce(`CI observer: no project repository for ${threadId}: ${describe(error)}`); return null; }
  }
  // Resolve each project at delivery time; missing or older Work Board leaves manual observers intact.
  async function managerScopes(values: Values): Promise<Map<string, string>> {
    const scopes = new Map<string, string>();
    if (!values.observeWorkBoardManagers) return scopes;
    try {
      const projects = await bb.sdk.projects.list({ includePersonal: true, signal: controller.signal });
      for (const project of projects) {
        const repo = githubRepository(project.gitRemoteUrl)?.toLowerCase();
        if (!repo) continue;
        try {
          const answer = await bb.sdk.plugins.callRpc({ pluginId: "work-board", method: "projectManager.v1", input: { bbProjectId: project.id }, outputSchema: z.object({ status: z.string(), manager: z.object({ threadId: z.string() }).optional() }), signal: controller.signal });
          if (answer.status === "assigned" && answer.manager && isThreadId(answer.manager.threadId)) scopes.set(answer.manager.threadId, repo);
        } catch { /* Work Board may be absent, old, or temporarily unavailable. */ }
      }
    } catch (error) { logOnce(`CI observer: could not list projects for Work Board managers: ${describe(error)}`); }
    return scopes;
  }
  /** One line to the observers of the problem's repository when a claim is dropped by the plugin (never when an agent or a person releases it, or when the problem resolves). */
  async function echoClaimDropped(values: Values, repo: string, title: string, id: string, reason: string) {
    const text = `${fit(`Claim dropped · ${title}`, undefined, ` · problem \`${id}\` · ${reason}`)}`;
    const recipients = await managerScopes(values);
    for (const threadId of parseObserverThreads(values.observerThreads)) { const scope = await observerScope(threadId); if (scope) recipients.set(threadId, scope); }
    for (const [threadId, scope] of recipients) if (scope === repo.toLowerCase()) await notify(threadId, text);
  }
  /** Brings subscriptions and event-type start times in line with the settings; new subscribers get the one-line confirmation and no history. */
  function syncObservers(values: Values, repositories: string[]) {
    return serialObserver(async () => {
      if (!observerGlobal) { const stored = globalStateSchema.safeParse(await bb.storage.kv.get("observers")); observerGlobal = stored.success ? stored.data as ObserverGlobal : emptyGlobal(); }
      const before = JSON.stringify(observerGlobal), enabled = enabledEvents(values);
      const manual = parseObserverThreads(values.observerThreads);
      const added = syncGlobal(observerGlobal, values.observeWorkBoardManagers ? [...manual, "@work-board"] : manual, enabled, Date.now()).filter((id) => id !== "@work-board");
      if (JSON.stringify(observerGlobal) !== before) await bb.storage.kv.set("observers", observerGlobal);
      for (const id of added) {
        const scope = await observerScope(id);
        // A thread the lookup found gone was just dropped from the list and gets nothing.
        if (!parseObserverThreads((await settings.get()).observerThreads).includes(id)) continue;
        await notify(id, subscriptionNotice(repositories.filter((repo) => repo.toLowerCase() === scope), enabled, values.observerQuietMinutes, values.observerBatchMinutes, deploymentMode(values.observeDeployments)));
      }
      return observerGlobal;
    });
  }
  async function observeTiming(repo: string, values: Values, now: number, problems: Problems, scopes: ReadonlyMap<string, string | null>) {
    const recipients = [...scopes].filter(([, scope]) => scope === repo.toLowerCase()).map(([id]) => id);
    if (recipients.length) {
      const due = timingRows(repo).filter((row) => row.episode && row.minutes !== null && row.value !== null && row.value > row.minutes * 60_000 && (row.notified_at === null || now - row.notified_at >= 7 * 86_400_000) && problems.find((p) => p.id === row.episode)?.handled?.state !== "dismissed");
      if (!due.length) return;
      const history = readHistory(repo, configuration(values));
      if (history) for (const row of due) {
        if (!row.episode || row.minutes === null || row.value === null) continue;
        const compared = compareTiming(repo, history.records.runs, row, now)!;
        const text = slowTimingNotice({ repository: repo, workflow: row.workflow_name ?? `workflow ${row.workflow_id}`, event: row.event, id: row.episode, ...compared });
        database.prepare("UPDATE ci_timing_limits SET notified_at = ? WHERE repository = ? AND workflow_id = ? AND event = ? AND episode = ?").run(now, row.repository, row.workflow_id, row.event, row.episode);
        for (const id of recipients) await notify(id, text);
        bb.realtime.publish(SIGNALS_CHANGED, await changed(values, repo));
      }
    }
  }
  async function observe(repo: string, rt: Runtime, values: Values, token: string | undefined, opened: Signal[], now: number, signal: AbortSignal, problems: Problems, scopes: ReadonlyMap<string, string | null>, global: ObserverGlobal) {
    if (!Object.keys(global.threads).length) return;
    const enabled = enabledEvents(values), days = values.jobHistoryDays;
    const config = { enabled, quietMs: values.observerQuietMinutes * 60_000, batchMs: values.observerBatchMinutes * 60_000, historyMs: (days + 1) * 86_400_000, now };
    const stored = repoStateSchema.safeParse(await bb.storage.kv.get(`observer:${repo}`));
    const state = stored.success ? stored.data : emptyRepoState(), before = JSON.stringify(state);
    // After a long gap the recovered history brings in the runs of that gap: their red, runner-loss, queue-removal and mass-cancel events are not sent one by one.
    // A pure comparison against the marker stored with the history: nothing is written for filtered events, and it repeats harmlessly every cycle.
    const catchUp = rt.catchUpBefore ?? 0;
    const flood = (event: ObserverEvent) => catchUp > 0 && event.at < catchUp && (event.type === "red" || event.type === "loss" || event.type === "queue" || event.type === "mass");
    const events: ObserverEvent[] = [];
    if (rt.analysis) {
      const { classified, massCancels } = rt.analysis;
      // Queue removals are built even with removals off: they decide whether a merge queue runner loss stands alone.
      if (enabled.queue || enabled.loss) events.push(...queueRemovalEvents(repo, classified, values.runnerLossLimit, token && rt.backfill ? now : undefined, { has: (key) => state.sent[key] !== undefined }));
      if (enabled.red) events.push(...defaultRedEvents(repo, classified, withoutBenignAlerts(rt.alerts ?? [], classified), rt.alertStreaks));
      for (const opening of opened) {
        const event = opening.kind === "pool_stall" && enabled.stall ? stallEvent(opening, rt.pools, now) : opening.kind === "mass_cancel" && enabled.mass ? massCancelEvent(opening, massCancels) : null;
        if (event) events.push(event);
      }
    }
    if ((enabled.deploy && Object.keys(global.threads).length) && token && rt.backfill) {
      const backfill = rt.backfill.run, scope = configuration(values);
      // Conditional requests (ETag) through the shared response cache with no freshness window; every request is charged to the backfill budget.
      const cached = cachedRequest(JSON.stringify([scope, createHash("sha256").update(token).digest("hex")]), token, signal, 0, false, () => !signal.aborted);
      // The deployment list is asked at most every five minutes; the statuses of the deployments it names are checked on every pass.
      try { events.push(...await deploymentEvents({ request: (path, init) => backfill.spend(signal, () => cached(path, init, path.includes("/deployments?") ? { freshMs: 300_000 } : undefined)), repository: repo, state, since: now - days * 86_400_000, now, landedPullRequest: jobStore.landedPullRequest, runOutcome: deployRunOutcome(rt.analysis?.classified ?? []) })); }
      catch (error) { signal.throwIfAborted(); if (!/Budget exhausted/.test(describe(error))) logOnce(`CI observer deployments for ${repo}: ${describe(error)}`); }
    }
    // Only group runs whose PR really left the queue are removals; a group cancelled because the one ahead left is not.
    const confirmed = await confirmRemovals(events.filter((event) => !flood(event)), state, async (number) => {
      if (!token || !rt.backfill) throw new Error("No token for the merge queue timeline. Configure the secret token in plugin settings or sign in with gh on the BB server.");
      const [owner, name] = repo.split("/");
      const { body } = await rt.backfill.run.spend(signal, () => githubRequest("/graphql", token, signal, { method: "POST", body: JSON.stringify({ query: REMOVED_FROM_QUEUE, variables: { owner, name, number } }) }, undefined, { quota }));
      const parsed = removedFromQueueSchema.parse(body);
      // GitHub also records a RemovedFromMergeQueueEvent when the PR merges: that is not a removal.
      // Without the removed commit only the time window could match, and a merged PR's last removal may be the merge itself.
      const pr = parsed.data.repository?.pullRequest;
      return (pr?.timelineItems.nodes ?? []).filter((node) => !/merged/i.test(node.reason ?? "") && (node.beforeCommit?.oid || pr?.state !== "MERGED"))
        .map((node) => ({ at: Date.parse(node.createdAt), sha: node.beforeCommit?.oid ?? null }));
    }, now, rt.removalChecked ??= new Map());
    if (enabled.loss && rt.analysis) confirmed.push(...runnerLossEvents(repo, rt.analysis.classified, rt.defaultBranch, values.runnerLossLimit).filter((event) => !flood(event)));
    const accepted = acceptEvents(state, global, confirmed.filter((event) => !event.deploy || (deploymentMode(values.observeDeployments) !== "off" && (deploymentMode(values.observeDeployments) === "all" || event.deploy.state !== "success"))), config);
    // Lines about a problem that is open name its id, so an agent can claim it with ci_dashboard_manage.
    const openProblems = new Set(problems.map((problem) => problem.id));
    const artifacts = flakeSettings(values.flakeSignatures, values.flakeArtifacts).artifacts, rendered: Rendered[] = [];
    // Fixed at acceptance: an observer whose lookup failed, or whose project was elsewhere, never gets this event, even from a later digest.
    const to = [...scopes].filter(([, scope]) => scope === repo.toLowerCase()).map(([threadId]) => threadId);
    for (const event of accepted) {
      const tests = event.tests && rt.backfill ? await rt.backfill.run.failedTests(repo, event.tests.run, event.tests.jobs, artifacts, signal) : null;
      const messages = tests?.length ? rt.backfill!.run.cachedFailureMessages(repo, event.tests!.run, artifacts) : null;
      rendered.push({ key: event.key, type: event.type, at: event.at, to, text: event.render(tests, event.problem && openProblems.has(event.problem) ? event.problem : undefined, messages) });
    }
    if (deploymentMode(values.observeDeployments) !== "all") state.pending = state.pending.filter((event) => event.type !== "deploy" || (deploymentMode(values.observeDeployments) === "failures" && !event.key.endsWith(":success")));
    // A red line, held or just built, is not sent once its failure streak has ended. Judged on every stored run: rt.alerts follow the range the last load asked for.
    const isRed = (line: Rendered) => line.type === "red";
    const history = state.pending.some(isRed) || rendered.some(isRed) ? readHistory(repo, configuration(values)) : undefined;
    let stands = (_line: Rendered) => true;
    if (history ? history.metrics.ciInsights : rt.completed.size) {
      const runs = history?.records.runs ?? [...rt.completed.values()], branch = history ? history.records.branch ?? history.metrics.ciInsights!.defaultBranch ?? null : rt.defaultBranch;
      const open = new Set(summarizeCi(runs, branch).alerts.filter((alert) => alert.kind === "main").flatMap((alert) => alertStreak(runs, alert).map((run) => run.id)));
      stands = (line) => !isRed(line) || open.has(Number(line.key.split(":")[1]));
    }
    state.pending = state.pending.filter(stands);
    const messages = dispatch(state, rendered.filter(stands), global, config);
    // One line per marker (the announced marker is kept in the observer state, so it survives restarts): no counts, because late backfill batches would make a number wrong.
    const resume: { threadId: string; text: string }[] = [];
    if (catchUp > 0 && state.resumed !== catchUp) {
      state.resumed = catchUp;
      const gapDays = rt.catchUpFrom ? Math.max(1, Math.round((catchUp - rt.catchUpFrom) / 86_400_000)) : null;
      const text = `CI history resumed${gapDays ? ` after ${gapDays} day${gapDays === 1 ? "" : "s"}` : ""}; events for runs before ${new Date(catchUp).toISOString().slice(0, 10)} are not sent individually`;
      for (const [threadId, scope] of scopes) if (scope === repo.toLowerCase() && (global.threads[threadId] ?? Infinity) <= catchUp) resume.push({ threadId, text });
    }
    // State first: a crash while sending loses a message instead of repeating it.
    if (JSON.stringify(state) !== before) await bb.storage.kv.set(`observer:${repo}`, state);
    for (const message of [...resume, ...messages]) if (scopes.get(message.threadId) === repo.toLowerCase()) await notify(message.threadId, message.text);
  }
  const REMOVED_FROM_QUEUE = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state timelineItems(itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT],last:20){nodes{... on RemovedFromMergeQueueEvent{createdAt reason beforeCommit{oid}}}}}}}";
  const removedFromQueueSchema = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({ state: z.string().optional(), timelineItems: z.object({ nodes: z.array(z.object({ createdAt: z.string(), reason: z.string().nullable().optional(), beforeCommit: z.object({ oid: z.string() }).nullable().optional() })) }) }).nullable() }).nullable() }) });
  const failureLog = (repo: string, signal: AbortSignal, errors: string[]) => (stage: string, error: unknown) => {
    signal.throwIfAborted();
    errors.push(`${stage}: ${describe(error)}`);
    if (!(error instanceof QuotaDeferred)) logOnce(`CI signals for ${repo}: ${stage}: ${describe(error)}`);
  };
  function backfillFor(rt: Runtime, values: Values, token: string) {
    const key = `${createHash("sha256").update(token).digest("hex")}:${values.jobBudgetPerHour}`;
    if (rt.backfill?.key !== key) rt.backfill = { key, enqueued: "", status: { processed: 0, remaining: 0, pausedUntil: null, failed: 0 }, run: createBackfill({
      store: jobStore, budgetPerHour: values.jobBudgetPerHour, request: (path, init) => githubRequest(path, token, rt.signal, init, undefined, { quota }), fetchText: createLogFetcher(token, controller.signal, quota), fetchArtifact: createArtifactFetcher(token, controller.signal, quota) }) };
    return rt.backfill;
  }
  type Poll = { errors: string[]; liveDeferred: boolean };
  /** The live part of a pass: pool state, and the runs that finished since the last one, written into the history at once. All of it is live traffic. */
  async function pollLive(repo: string, values: Values, token: string, signal: AbortSignal): Promise<Poll> {
    const rt = runtimeFor(repo);
    rt.signal = signal;
    const now = Date.now(), nowIso = new Date(now).toISOString();
    const poll: Poll = { errors: [], liveDeferred: false };
    const fail = failureLog(repo, signal, poll.errors);
    const live: GitHubRequest = (path, init) => githubRequest(path, token, rt.signal, init, undefined, { interactive: true, quota, traffic: "live" });
    try { // 1. live pool state; the ETag map keeps unchanged pages free and is pruned to the paths seen in this poll.
      const used = new Map<string, GitHubResponse>();
      const request: GitHubRequest = async (path, init) => { const response = await githubRequest(path, token, rt.signal, init, rt.etags.get(path), { interactive: true, quota, traffic: "live" }); used.set(path, response); return response; };
      const state = await fetchLiveJobs(request, repo, (raw, { run, attempt }) => normalizeJob(raw, {
        repository: repo, runId: run.id, attempt, workflowName: run.name ?? "", event: run.event ?? "", headBranch: run.head_branch ?? null, headSha: run.head_sha ?? "",
        pullRequests: (run.pull_requests ?? []).map((pr: number | { number: number }) => typeof pr === "number" ? pr : pr.number),
      }));
      const starts = jobStore.recentStarts({ repository: repo, since: new Date(now - 3 * 3_600_000).toISOString(), until: nowIso });
      rt.pools = poolQueueStates(state.jobs, starts, now); rt.liveJobs = state.jobs;
      // Before polledAt: what the answer calls checked includes these attempts.
      buildTimes.note(repo, state.runs);
      for (const id of finishedRuns(rt.liveRunIds, { runIds: state.runIds, truncated: state.runsTruncated }, rt.runsTruncated)) rt.finished.add(id);
      // shortcut: at most 200 runs wait for their fetch; a burst beyond that falls back to the periodic history refresh.
      while (rt.finished.size > 200) rt.finished.delete(rt.finished.values().next().value!);
      rt.liveRunIds = new Set(state.runIds);
      rt.stalls = detectStalls(rt.pools, { stallMinutes: values.stallMinutes }, now);
      Object.assign(rt, { etags: used, truncated: state.truncated, runsTruncated: state.runsTruncated, polledAt: nowIso, liveKnown: true });
    } catch (error) { poll.liveDeferred = error instanceof QuotaDeferred; fail("live poll", error); }
    let added = false;
    const completed = (run: Run) => {
      const held = rt.completed.get(run.id);
      if (held && (held.run_attempt ?? 1) >= (run.run_attempt ?? 1)) return;
      buildTimes.note(repo, [run]);
      rt.completed.set(run.id, run);
      added = true;
    };
    try { // 1b. completed runs. One listing covers several, and the ones no poll saw; a run it does not hold is read by its id.
      const backfill = backfillFor(rt, values, token).run;
      if (rt.finished.size > 1 || now - (rt.completionsAt ?? 0) >= 240_000) {
        // Overlaps the previous listing: GitHub lists some runs late. A long gap is left to the history load.
        const since = Math.max(now - 2 * 3_600_000, rt.completionsAt ? rt.completionsAt - 600_000 : now - 1_800_000);
        const runs = await fetchCompletedRuns(live, repo, since, now);
        rt.completionsAt = now;
        for (const run of runs) { rt.finished.delete(run.id); completed(run); }
        backfill.enqueueFinished(repo, runs);
      }
      // A rerun can start and finish between two polls, and keeps the creation time the listing above goes by.
      // Every seven minutes is within the ten a completed run may take, at half the requests of a lookup each listing.
      const known = now - (rt.failuresAt ?? 0) >= 420_000 ? rerunnable(rt, now) : [];
      if (known.length) {
        // Set before the requests: a listing that fails is not retried at every pass. A refusal by the quota sent nothing: the next pass tries again.
        rt.failuresAt = now;
        const lists = new Map<string, Awaited<ReturnType<typeof fetchRunsByConclusion>>>();
        try {
          for (const conclusion of listedConclusions) if (known.some((run) => run.conclusion === conclusion)) lists.set(conclusion, await fetchRunsByConclusion(live, repo, conclusion));
        } catch (error) {
          if (error instanceof QuotaDeferred) rt.failuresAt = undefined;
          throw error;
        }
        // Without a listing of their own, the newest startup failures are read by id, and any that keeps a problem open.
        let startups = 10;
        for (const run of known) {
          const listed = [...lists.values()].map((list) => list.runs.get(run.id)).find(Boolean);
          if (listed) {
            if ((listed.run_attempt ?? 1) > (run.run_attempt ?? 1)) { completed(listed); backfill.enqueueFinished(repo, [listed]); }
            continue;
          }
          const open = rt.alerts?.some((alert) => alert.runId === run.id);
          if (run.conclusion === "startup_failure" ? startups-- > 0 || open
            // A timeout that keeps a problem open is read by id even past what its listing covers.
            : Date.parse(run.created_at) > lists.get(run.conclusion!)!.since || run.conclusion === "timed_out" && open) rt.finished.add(run.id);
        }
      }
      await backfill.resolveFinished(repo, rt.finished, signal, completed, live);
    } catch (error) { fail("completed runs", error); }
    // shortcut: the newest 1000 are kept; an older row has long been in the published history.
    while (rt.completed.size > 1000) rt.completed.delete(rt.completed.keys().next().value!);
    try { await mergeCompleted(repo, values, added, live); }
    catch (error) { fail("completed runs", error); }
    return poll;
  }
  async function signalsRepository(repo: string, values: Values, token: string | undefined, signal: AbortSignal, scopes: ReadonlyMap<string, string | null>, global: ObserverGlobal, poll: Poll | undefined) {
    const rt = runtimeFor(repo);
    rt.signal = signal;
    const now = Date.now(), nowIso = new Date(now).toISOString(), days = values.jobHistoryDays;
    const errors = [...poll?.errors ?? []], liveDeferred = poll?.liveDeferred ?? false;
    const fail = failureLog(repo, signal, errors);
    await loadIncidents(repo, rt);
    const names = (list: string) => list.split(",").map((name) => name.trim()).filter(Boolean);
    const aggregatorJobs = names(values.aggregatorJobs), policyJobs = names(values.policyJobs), refusalSteps = names(values.refusalSteps);
    const flake = flakeSettings(values.flakeSignatures, values.flakeArtifacts);
    const flakeConfig: FlakeConfig | undefined = flake.rules.length ? { repository: repo, ...flake, classify: { aggregatorJobs, policyJobs, refusalSteps }, since: new Date(now - days * 86_400_000).toISOString() } : undefined;
    // New failed jobs or re-scanned signatures change the classification: do not wait for the five-minute recompute.
    let dirty = false;
    if (!token) fail("authorization", "GitHub authorization is required for job-level signals");
    else {
      try { // 2. backfill with plain requests: the 512-entry response cache would be evicted by job pages.
        const backfill = backfillFor(rt, values, token);
        const history = !backfill.enqueued || now - rt.historyReadAt >= 300_000 ? readHistory(repo, configuration(values)) : undefined;
        if (history) {
          rt.historyReadAt = now;
          buildTimes.ingestIfNewer(repo, history);
          applyHistory(rt, history);
          const stamp = `${history.checkedAt}:${days}`;
          // Runs stored before 0.2.0 lack head_sha and PR numbers; every job response carries its own head_sha, so they are still backfilled.
          if (backfill.enqueued !== stamp) {
            backfill.enqueued = stamp;
            backfill.run.enqueue(repo, history.records.runs.filter((run) => run.conclusion !== null && run.conclusion !== "skipped" && !run.draftDeferred && Date.parse(run.created_at) >= now - days * 86_400_000)
              .map((run) => ({ id: run.id, run_attempt: run.run_attempt ?? 1, status: "completed", conclusion: run.conclusion, name: run.name ?? null, event: run.event ?? "", head_branch: run.head_branch ?? null, head_sha: run.head_sha ?? "", pull_requests: run.pull_requests ?? [], created_at: run.created_at })));
          }
        }
        const stepped = await backfill.run.step(signal, flakeConfig);
        backfill.status = stepped;
        backfill.observed = true;
        dirty = stepped.storedFailures > 0 || stepped.signaturesUpdated > 0;
      } catch (error) { fail("backfill", error); }
    }
    // 3. analysis, recomputed at most every five minutes even while the backfill stores rows (the live pool state above stays per minute) unless the backfill stored failures.
    const analysisKey = JSON.stringify([days, aggregatorJobs, policyJobs, refusalSteps, flake.hash]);
    let recompute = !rt.analysis || rt.analysis.key !== analysisKey || now - rt.analysis.at >= 300_000 || dirty;
    const analyze = () => {
      try {
        const since = new Date(now - days * 86_400_000).toISOString(), jobs = jobStore.listJobs({ repository: repo, since, until: nowIso });
        const classified = classifyJobs(jobs, { aggregatorJobs, policyJobs, refusalSteps, flakeRules: flake.rules, flakeHash: flake.hash }), reruns = summarizeReruns(jobs), massCancels = detectMassCancel(classified);
        attachPrHeads(jobs, classified);
        for (const group of massCancels) for (const c of group.jobs) c.job.massLoss = true;
        const queueOnly = queueOnlyJobs(jobs, classified), samples = timingSamples(jobs);
        rt.analysis = { key: analysisKey, at: now, since, classified, reruns, massCancels, queueOnly, samples, laneTimings: laneTimings(jobs, now), summary: summarizeAnalysis({ classified, reruns, massCancels, losses: runnerLosses(classified), repository: repo, queueOnly, samples }) };
      } catch (error) { fail("analysis", error); }
    };
    if (recompute) analyze();
    // 3b. Merge queue failures built on a failed group ahead are marked on the stored jobs; marking changes the classification, so it is redone.
    if (token && rt.analysis && rt.backfill) {
      try { if (await rt.backfill.run.resolveInherited(repo, rt.analysis.classified, signal, flake.artifacts)) { analyze(); recompute = true; } }
      catch (error) { fail("inherited failures", error); }
    }
    // 4. signals and push. Without a successful live poll the stall state is unknown, so incidents are left untouched instead of resolved.
    let opened: Signal[] = [];
    if (rt.analysis && rt.liveKnown && !liveDeferred) {
      try {
        ({ opened } = rt.tracker.update(capOpenSignals(buildSignals({ classified: rt.analysis.classified, reruns: rt.analysis.reruns, massCancels: rt.analysis.massCancels, stalls: rt.stalls, defaultBranch: rt.defaultBranch, repository: repo, now })), now));
        const names = actorNames(values);
        for (const opening of opened) if (shouldPush(opening, rt.defaultBranch, now)) {
          try { await bb.sdk.plugins.callRpc({ pluginId: "push-notifications", method: "notifications.send", input: { title: opening.title, body: `${opening.what} · ${names[opening.actor]}` }, outputSchema: z.unknown(), signal }); }
          catch (error) { signal.throwIfAborted(); logOnce(`CI signals push for ${repo} failed: ${describe(error)}`); }
        }
        const text = JSON.stringify(rt.incidents);
        if (text !== rt.persisted) { await bb.storage.kv.set(`incidents:${repo}`, rt.incidents); rt.persisted = text; }
      } catch (error) { fail("signals", error); }
    }
    // The problem list is built once per pass and rebuilt only when the handled state below changes.
    let problems = await problemsOf(repo, rt);
    // 4b. observer threads: classified events pushed to agents that watch CI.
    try { await observeTiming(repo, values, now, problems, scopes); }
    catch (error) { signal.throwIfAborted(); logOnce(`CI timing observer for ${repo} failed: ${describe(error)}`); }
    try { await observe(repo, rt, values, token, opened, now, signal, problems, scopes, global); }
    catch (error) { signal.throwIfAborted(); logOnce(`CI observer for ${repo} failed: ${describe(error)}`); }
    // Handled entries of problems that closed are dropped, but only once the source of that kind of problem is known.
    try {
      const handled = await loadHandled(repo, rt), open = new Set(problems.map((problem) => problem.id)), jobKnown = !!rt.analysis && rt.liveKnown;
      const stale = Object.keys(handled).filter((id) => !open.has(id) && (id.startsWith("run:") ? rt.alerts !== undefined : id.startsWith("slow_ci:") ? true : jobKnown));
      if (stale.length) { for (const id of stale) delete handled[id]; await saveHandled(repo, rt); problems = await problemsOf(repo, rt); }
      // A claim that outlives claimTimeoutHours with its problem still open is dropped (the claimant stalled or forgot to release).
      const limit = values.claimTimeoutHours * 3_600_000, titles = new Map(problems.map((problem) => [problem.id, problem.title]));
      const expired = limit > 0 ? Object.entries(handled).filter(([id, entry]) => entry.state !== "dismissed" && titles.has(id) && now - Date.parse(entry.at) > limit).map(([id]) => id) : [];
      if (expired.length) {
        for (const id of expired) delete handled[id];
        await saveHandled(repo, rt);
        problems = await problemsOf(repo, rt);
        for (const id of expired) await echoClaimDropped(values, repo, titles.get(id)!, id, `no resolution within ${values.claimTimeoutHours} h`);
      }
    } catch (error) { logOnce(`CI signals handled state for ${repo} not pruned: ${describe(error)}`); }
    // 5. view for the RPC (kept in memory and kv) and a realtime nudge when something visible changed.
    const status = rt.backfill?.status;
    const oldest = (database.prepare("SELECT MIN(created_at) AS oldest FROM ci_jobs WHERE repository = ?").get(repo) as { oldest: string | null }).oldest;
    rt.view = { repository: repo, updatedAt: nowIso, error: errors.join("; ") || null, live: { pools: rt.pools, truncated: rt.truncated, polledAt: rt.polledAt },
      window: { since: new Date(now - days * 86_400_000).toISOString(), until: nowIso }, ...(rt.analysis?.summary ?? zeroSummary(repo)),
      backfill: { remaining: status?.remaining ?? 0, failed: status?.failed ?? 0, pausedUntil: status?.pausedUntil ? new Date(status.pausedUntil).toISOString() : null, coveredSince: oldest } };
    const openIds = JSON.stringify((rt.incidents?.open ?? []).map((item) => item.id).sort());
    const problemState = JSON.stringify(problems.map((problem) => [problem.id, problem.handled?.state]));
    const signature = JSON.stringify([openIds, problemState, timingRows(repo), rt.pools.map((pool) => [pool.pool, pool.queued, pool.inProgress])]);
    // The stored view is only a restart fallback: pool counts alone do not justify a write.
    if (recompute || openIds !== rt.resultIds) {
      try { await bb.storage.kv.set(`result:${repo}`, rt.view); rt.resultIds = openIds; } catch (error) { logOnce(`CI signals result for ${repo} not persisted: ${describe(error)}`); }
    }
    if (signature !== rt.signature) { rt.signature = signature; bb.realtime.publish(SIGNALS_CHANGED, await changed(values, repo, problems).catch((): SignalsChanged => ({ repository: repo }))); }
  }
  // Hourly: drop data of repositories that are no longer configured, enforce the job-data ceiling and log disk use when it moved.
  let nextRetain = 0, loggedTotal = -Infinity;
  const mb = (bytes: number) => (bytes / 1_048_576).toFixed(1);
  async function retain() {
    const values = await settings.get();
    // Only a complete discovery may decide what is "no longer configured".
    if (repositoryList?.configuration !== configuration(values)) return;
    nextRetain = Date.now() + 3_600_000;
    const active = new Set(repositoryList.names.map((name) => name.toLowerCase()));
    try {
      jobStore.pruneRepositories([...active]);
      for (const prefix of ["result:", "incidents:", "handled:", "observer:"]) for (const key of await bb.storage.kv.list(prefix)) if (!active.has(key.slice(prefix.length).toLowerCase())) await bb.storage.kv.delete(key);
      for (const repo of runtimes.keys()) if (!active.has(repo.toLowerCase())) runtimes.delete(repo);
      // Attempt plans of an earlier layout are gone: the fixed grid needs none.
      for (const key of await bb.storage.kv.list("history-plan:")) await bb.storage.kv.delete(key);
      const capped = jobStore.capBytes(jobMaxBytes);
      if (capped.removedDays) logOnce(`CI job data exceeded ${mb(jobMaxBytes)} MB; dropped its ${capped.removedDays} oldest day(s).`);
    } catch (error) { logOnce(`CI retention failed: ${describe(error)}`); }
    try {
      const stats = storageStats(database);
      if (Math.abs(stats.dbFile - loggedTotal) > 1_048_576) {
        loggedTotal = stats.dbFile;
        bb.log.info(`Storage: total ${mb(stats.dbFile)} MB (jobs ${mb(stats.jobs)}, history ${mb(stats.history)}, http cache ${mb(stats.httpCache)}, snapshots ${mb(stats.snapshots)}, free pages ${mb(stats.freePages)})`);
      }
    } catch { /* Statistics are informational. */ }
  }
  async function signalsPass(signal: AbortSignal) {
    const version = generation, values = await settings.get();
    const names = await repositoryNames(values);
    if (!names.length) return;
    const { token } = await resolveGithubToken(values.token, signal);
    const global = await syncObservers(values, names).catch((error) => { signal.throwIfAborted(); logOnce(`CI observer sync failed: ${describe(error)}`); return observerGlobal; });
    // Each observer's repository is resolved once per pass, before any repository sends. One at a time: a lookup can drop a gone thread,
    // and two drops reading the same observerThreads list at once would restore each other's thread.
    const scopes = new Map<string, string | null>();
    for (const id of Object.keys(global?.threads ?? {})) if (id !== "@work-board") scopes.set(id, await observerScope(id));
    const managers = await managerScopes(values);
    const effective: ObserverGlobal = { types: { ...global?.types }, threads: { ...global?.threads } };
    delete effective.threads["@work-board"];
    for (const [id, repo] of managers) { scopes.set(id, repo); effective.threads[id] ??= 0; }
    // Every repository's live part runs before any job work: completed runs do not wait for a backlog.
    const polls = new Map<string, Poll>();
    for (const repo of token ? names : []) {
      // Changed settings drop the live state: nothing more is read into it with the superseded credential.
      if (version !== generation) break;
      try { polls.set(repo, await pollLive(repo, values, token!, signal)); }
      catch (error) { signal.throwIfAborted(); logOnce(`CI signals for ${repo} failed: ${describe(error)}`); }
    }
    for (const repo of names) {
      try { await signalsRepository(repo, values, token, signal, scopes, effective, polls.get(repo)); }
      catch (error) { signal.throwIfAborted(); logOnce(`CI signals for ${repo} failed: ${describe(error)}`); }
    }
    if (Date.now() >= nextPrune) {
      nextPrune = Date.now() + 3_600_000;
      try { jobStore.prune(new Date(Date.now() - (values.jobHistoryDays + 1) * 86_400_000).toISOString()); } catch (error) { logOnce(`CI job store prune failed: ${describe(error)}`); }
    }
  }
  bb.background.service("ci-signals", {
    async start(signal) {
      await ready;
      if (!available || signal.aborted) return;
      let firstPass = true;
      try {
        while (!signal.aborted) {
          try {
            await signalsPass(signal);
            if (firstPass && !signal.aborted) {
              bb.log.info("ci-signals completed its first pass.");
              firstPass = false;
            }
          }
          catch (error) { if (signal.aborted) break; logOnce(`CI signals pass failed: ${describe(error)}`); }
          await delay(60_000, undefined, { signal });
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    },
  });
  async function readView(repo: string, rt: Runtime, days: number): Promise<View> {
    if (!rt.view) {
      const stored = repositorySignalsSchema.omit({ signals: true, problems: true, projectId: true }).safeParse(await bb.storage.kv.get(`result:${repo}`));
      rt.view = stored.success ? stored.data : emptyView(repo, days, Date.now());
    }
    return rt.view;
  }
  // Cuts the in-memory analysis to the dashboard range (no GitHub calls). Without an analysis (right after a restart) the stored view is returned as is.
  function rangedView(rt: Runtime, view: View, range: { since?: string; until?: string } | null): View & { coverage?: string | null } {
    if (!range?.since && !range?.until) return view;
    const coverage = view.backfill.coveredSince;
    if (!rt.analysis) return { ...view, coverage };
    const from = range.since ? Date.parse(range.since) : -Infinity, to = range.until ? Date.parse(range.until) : Infinity;
    const classified = rt.analysis.classified.filter(({ job }) => { const at = Date.parse(job.completedAt ?? job.createdAt); return at >= from && at <= to; });
    // RerunSummary has no timestamps: a rerun belongs to the range through its failed jobs.
    const runs = new Set(classified.map(({ job }) => job.runId));
    const reruns = rt.analysis.reruns.filter((run) => runs.has(run.runId));
    const samples = rt.analysis.samples.filter((sample) => { const at = Date.parse(sample.completedAt); return at >= from && at <= to; });
    return { ...view, ...summarizeAnalysis({ classified, reruns, massCancels: detectMassCancel(classified), losses: runnerLosses(classified), repository: view.repository, queueOnly: rt.analysis.queueOnly, samples }), coverage };
  }
  /**
   * Whether the stored view of a selection holds a repository at the verified coverage: it is older than the history, or already ends
   * there. No stored view, or one showing confirmed runs of this history, is not held there.
   */
  function boundedView(input: RangeInput, config: string, repository: string, historyUpdatedAt: string, coverageEnd: string) {
    const row = database.prepare("SELECT data FROM dashboard_snapshots WHERE selection = ? AND configuration = ?").get(selectionKey(input), config) as { data: string } | undefined;
    try {
      const shown = row && parseStoredDashboard(row.data).repositories.find((item) => item.repository === repository);
      return !!shown && (Date.parse(shown.updatedAt) < Date.parse(historyUpdatedAt) || Date.parse(shown.ciRange?.until ?? shown.range.until) <= Date.parse(coverageEnd));
    } catch { return false; }
  }
  const historyClockSchema = z.object({ metrics: z.object({ updatedAt: z.iso.datetime() }), coverage: rangeSchema });
  /** Whether a stored shared history was read after a snapshot entry and covers the selection. Only its two clocks are validated here. */
  function newerHistory(data: string | Uint8Array, input: RangeInput, entry: Metrics) {
    try {
      const { metrics, coverage } = historyClockSchema.parse(JSON.parse(decompress(data)));
      return Date.parse(metrics.updatedAt) > Date.parse(entry.updatedAt) && Date.parse(resolveRange(input, new Date(coverage.until)).since) >= Date.parse(coverage.since);
    } catch { return false; }
  }
  /** The stored snapshot for a selection, rebuilt from the shared history when its own row is missing or older than a history that covers it; `touch` false leaves refreshed_at of an existing row alone. */
  async function snapshotRead(input: RangeInput, touch: boolean): Promise<DashboardData | null> {
    resolveRange(input);
    const version = generation, values = await settings.get();
    if (version !== generation) return null;
    const config = configuration(values), selection = selectionKey(input), names = repositorySet(values);
    const authoritative = repositoryList?.configuration === config;
    const row = database.prepare("SELECT data FROM dashboard_snapshots WHERE selection = ? AND configuration = ?").get(selection, config) as { data: string } | undefined;
    let exact: DashboardData | null = null;
    try { if (row) exact = parseStoredDashboard(row.data); } catch { /* Invalid snapshot. */ }
    const seed = exact?.repositories.filter((repo) => usable(repo) && (!authoritative || names.includes(repo.repository))) ?? [];
    const stored = database.prepare("SELECT repository, data FROM repository_history WHERE configuration = ?").all(config) as { repository: string; data: string | Uint8Array }[];
    const outdated = new Set(seed.filter((repo) => stored.some((entry) => entry.repository === repo.repository && newerHistory(entry.data, input, repo))).map((repo) => repo.repository));
    if (exact && !outdated.size && names.every((name) => seed.some((repo) => repo.repository === name)) && seed.length === exact.repositories.length) return touchSnapshot(exact, selection, config, touch);
    const missing = names.filter((name) => outdated.has(name) || !seed.some((repo) => repo.repository === name));
    const common = stored.filter((entry) => missing.includes(entry.repository));
    const shared = common.flatMap((entry) => { try { return [historySchema.parse(JSON.parse(decompress(entry.data)))]; } catch { return []; } });
    type Candidate = { selection: string; data: string; history: string | Uint8Array };
    const parseCandidates = (rows: Candidate[]) => rows.flatMap((candidate) => {
      try { return [{ ...candidate, source: parseStoredDashboard(candidate.data), records: undefined as ReturnType<typeof parseStoredHistories> | undefined, invalid: false }]; }
      catch { return []; }
    });
    const primary = parseCandidates(shared.length ? [{ selection: "", data: JSON.stringify({ repositories: shared.map((entry) => ({ ...entry.metrics, range: entry.coverage, projectName: entry.projectName ?? null })), authSource: shared[0].authSource ?? "anonymous", discoveryError: null }), history: JSON.stringify(Object.fromEntries(shared.map((entry) => [entry.metrics.repository, entry.records]))) }] : []);
    const carriedBy = new Map(shared.map((entry) => [entry.metrics.repository, entry.carried]));
    // The shared history comes first. The reserve snapshots and their histories are loaded once, when it does not serve a repository.
    let reserve: typeof primary | undefined;
    function* candidates() {
      yield* primary;
      yield* reserve ??= parseCandidates(database.prepare("SELECT selection, data, history FROM dashboard_snapshots WHERE configuration = ? AND history IS NOT NULL ORDER BY refreshed_at DESC LIMIT 8").all(config) as Candidate[]);
    }
    const rebuilt: DashboardData["repositories"] = [], histories: Record<string, HistoricalRecords> = {};
    let base = exact;
    for (const name of missing) {
      // An outdated entry gives way to the shared history only, never to another stored snapshot.
      for (const candidate of outdated.has(name) ? primary : candidates()) {
        const { source } = candidate;
        const repo = source.repositories.find((item) => item.repository === name);
        if (!repo || candidate.invalid) continue;
        if (!candidate.records) {
          try { candidate.records = parseStoredHistories(candidate.history); }
          catch { candidate.invalid = true; continue; }
        }
        const records = candidate.records;
        if (!records[name]) continue;
        let range: DateRange;
        try { range = resolveRange(input, new Date(repo.range.until)); } catch { continue; }
        if (Date.parse(range.since) < Date.parse(repo.range.since) || Date.parse(range.until) > Date.parse(repo.range.until)) continue;
        let metrics = await loadMetrics(name, undefined, controller.signal, range, { metrics: repo, records: records[name] }, undefined, { localOnly: true, draftRules: draftRules(values), carriedSources: candidate.selection === "" ? carriedBy.get(name) : carriedOf(repo) });
        const previous = exact?.repositories.find((item) => item.repository === name);
        // A view that replaces an older stored one ends at the verified coverage; a first view keeps the runs confirmed since.
        const replaces = !!previous && Date.parse(previous.updatedAt) < Date.parse(metrics.updatedAt);
        const end = selectionEnd({ ...range, until: resolveRange(input).until }), confirmed = !replaces && runsBeyond(records[name], range.until, end);
        if (confirmed) metrics = await recomputeCi(name, metrics, records[name], end, values);
        if (outdated.has(name)) {
          // The history holds no created-PR count: the one read for the very same interval stays. The page collects at once while a mark
          // is pending, so a view that replaces a stored one keeps only the marks that one had.
          const same = previous!.range.since === metrics.range.since && previous!.range.until === metrics.range.until;
          metrics = { ...metrics, ...(same ? { pullRequestsCreated: previous!.pullRequestsCreated } : {}), pending: metrics.pending?.filter((item) => previous!.pending?.includes(item)) };
        }
        rebuilt.push({ ...metrics, projectName: repo.projectName, publishedAt: previous?.publishedAt ?? null });
        histories[name] = rangeRecords(records[name], confirmed ? { ...range, until: new Date(end).toISOString() } : range);
        base ??= source;
        break;
      }
    }
    if (version !== generation || controller.signal.aborted || !base) return null;
    const obsolete = authoritative && exact?.repositories.some((repo) => !names.includes(repo.repository));
    if (!rebuilt.length && !obsolete) {
      for (const repo of seed) database.prepare("UPDATE repository_history SET last_used_at = ? WHERE repository = ? AND configuration = ?").run(Date.now(), repo.repository, config);
      return seed.length && exact ? { ...exact, repositories: seed } : null;
    }
    const result = storeRows(selection, config, { ...base, repositories: rebuilt }, histories, version, true, authoritative ? names : undefined);
    if (!result) return null;
    clean();
    return touchSnapshot({ ...result, repositories: result.repositories.filter(usable) }, selection, config, touch);
  }
  /**
   * One repository of the signals RPC. `preloaded` is a history the caller has already read, so it is not loaded twice; false means the caller does not use
   * the history age: nothing is read and the row has no historyAgeSeconds and historyState.
   */
  async function signalsRow(repo: string, values: Values, input: z.infer<typeof signalsInputSchema>, preloaded?: { history: RepositoryHistory | undefined } | false) {
    const rt = runtimeFor(repo), incidents = await loadIncidents(repo, rt);
    const view = rangedView(rt, await readView(repo, rt, values.jobHistoryDays), input);
    const { observed: _observed, ...unobservedBackfill } = view.backfill;
    const aged = preloaded !== false && !input?.compact;
    let history = preloaded ? preloaded.history : undefined;
    const storedHistory = preloaded || !aged ? undefined : database.prepare("SELECT data FROM repository_history WHERE repository = ? AND configuration = ?").get(repo, configuration(values)) as { data: string | Uint8Array } | undefined;
    try { if (storedHistory) history = historySchema.parse(JSON.parse(decompress(storedHistory.data))); } catch { /* Invalid history is unavailable. */ }
    const historyAgeSeconds = history ? Math.floor((Date.now() - history.checkedAt) / 1000) : null;
    const historyState = !history ? "none" as const : historyAgeSeconds! >= values.refreshSeconds || (history.metrics.quality?.staleWindows ?? 0) > 0 ? "stale" as const : "fresh" as const;
    const row = { ...view, backfill: { ...unobservedBackfill, ...(rt.backfill?.observed ? { observed: true as const, remaining: rt.backfill.status.remaining } : {}) }, ...(aged ? { historyAgeSeconds, historyState } : {}), signals: sortSignals([...(incidents?.open ?? []), ...(incidents?.recent ?? [])]),
      problems: await problemsOf(repo, rt), projectId: projectIds.get(repo.toLowerCase()) ?? null };
    // Only the UI asks for compact rows; agent views and inspect keep the full ones.
    return input?.compact ? compactSignalsRow(row, Date.now()) as typeof row : row;
  }
  async function signalsRepositories(values: Values, repository: string | undefined) {
    const names = await repositoryNames(values);
    const wanted = repository ? names.filter((name) => name.toLowerCase() === repository.toLowerCase()) : names;
    if (repository && !wanted.length) throw new Error("Repository is not configured in CI Dashboard or could not be discovered. Pass a configured owner/repo such as acme/app, or add it in plugin settings and retry.");
    return wanted;
  }
  async function signalsReport(input: z.infer<typeof signalsInputSchema>, preloaded?: false): Promise<SignalsOutput> {
    const values = await settings.get();
    const wanted = await signalsRepositories(values, input?.repository);
    return { actors: actorNames(values), repositories: await Promise.all(wanted.map((repo) => signalsRow(repo, values, input, preloaded))) };
  }
  const handlers: PluginRpcHandlers<typeof rpcContract> = {
    async "config.get"({ repository, workflowId, event, key }) {
      const repo = await configuredRepository(repository, await settings.get());
      const row = timingRow(repo, workflowId, event);
      return key === "metric" ? row?.metric ?? "median" : row?.minutes ?? null;
    },
    async "config.set"(input) {
      const values = await settings.get(), repo = await configuredRepository(input.repository, values);
      const history = readHistory(repo, configuration(values));
      database.transaction(() => {
        database.prepare("INSERT INTO ci_timing_limits(repository, workflow_id, event) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(repo.toLowerCase(), input.workflowId, input.event);
        if (input.key === "metric") database.prepare("UPDATE ci_timing_limits SET metric = ? WHERE repository = ? AND workflow_id = ? AND event = ?").run(input.value, repo.toLowerCase(), input.workflowId, input.event);
        else database.prepare("UPDATE ci_timing_limits SET minutes = ? WHERE repository = ? AND workflow_id = ? AND event = ?").run(input.value, repo.toLowerCase(), input.workflowId, input.event);
        if (history) evaluateTiming(repo, history.records.runs);
        else if (input.key === "minutes" && input.value === null) database.prepare("UPDATE ci_timing_limits SET episode = NULL, since = NULL, notified_at = NULL WHERE repository = ? AND workflow_id = ? AND event = ?").run(repo.toLowerCase(), input.workflowId, input.event);
      })();
      bb.realtime.publish(SIGNALS_CHANGED, await changed(values, repo));
      return input.value;
    },
    async timingLimit({ repository, workflowId, event }) {
      const values = await settings.get(), repo = await configuredRepository(repository, values);
      const row = timingRow(repo, workflowId, event);
      if (row) return timingStatus(row);
      const history = readHistory(repo, configuration(values));
      const sample = history ? timingWindow(history.records.runs, workflowId, event) : [];
      return { ...timingStatus(), count: sample.length, value: timingValue(sample, "median") };
    },
    signals: (input) => signalsReport(input),
    async navigationBadge() { return badgeCounts(await settings.get()); },
    async problemAction({ repository, id, action }) {
      const values = await settings.get();
      const repo = await configuredRepository(repository, values), rt = runtimeFor(repo), handled = await loadHandled(repo, rt);
      if (action === "dismiss") {
        if (!(await problemsOf(repo, rt)).some((problem) => problem.id === id)) throw new Error("This problem is no longer open. Re-read ci_dashboard_metrics view=problems and use a current problems[].id.");
        handled[id] = { state: "dismissed", by: "user", at: new Date().toISOString() };
      } else delete handled[id];
      await saveHandled(repo, rt);
      bb.realtime.publish(SIGNALS_CHANGED, await changed(values, repo));
      return { handled: rt.handled![id] ?? null };
    },
    async investigate({ repository, id, threadId }) {
      const values = await settings.get();
      const repo = await configuredRepository(repository, values), rt = runtimeFor(repo);
      const problem = (await problemsOf(repo, rt)).find((item) => item.id === id);
      if (!problem) throw new Error("This problem is no longer open. Re-read ci_dashboard_metrics view=problems and use a current problems[].id.");
      // Built from what is already in memory: investigating makes no GitHub requests.
      const backfill = rt.backfill?.status, stored = readHistory(repo, configuration(values));
      const prompt = seedPrompt(repo, problem, problemContext(problem, {
        repository: repo, classified: rt.analysis?.classified ?? [], reruns: rt.analysis?.reruns ?? [], massCancels: rt.analysis?.massCancels ?? [], pools: rt.pools, alerts: rt.alerts ?? [],
        defaultBranch: rt.defaultBranch, backfill: backfill && { remaining: backfill.remaining, failed: backfill.failed, pausedUntil: backfill.pausedUntil ? new Date(backfill.pausedUntil).toISOString() : null },
        coverage: rt.view?.backfill.coveredSince ?? null, analysisAt: rt.analysis?.at ?? null, polledAt: rt.polledAt, now: Date.now(),
        runs: stored?.records.runs, deployments: stored?.records.deployments, liveJobs: rt.liveJobs, windowDays: values.jobHistoryDays, notes: values.investigateNotes, actors: actorNames(values), timingEvidence: timingLines(repo, id, stored?.records.runs),
        refs: relatedRefs(problem, { classified: rt.analysis?.classified ?? [], massCancels: rt.analysis?.massCancels ?? [], pools: rt.pools, alerts: rt.alerts ?? [], runs: stored?.records.runs }, 8),
      }), bb.pluginId);
      let target = threadId;
      if (target) await bb.sdk.threads.send({ threadId: target, originPluginId: bb.pluginId, mode: "queue-if-active", input: [{ type: "text", text: withHeader(prompt), mentions: [] }] });
      else {
        const projectId = projectIds.get(repo.toLowerCase());
        if (!projectId) throw new Error(`No BB project is linked to ${repo}. Link the repository to a BB project, or send the problem to an existing session.`);
        // Provider and model are omitted so BB uses the project's defaults.
        target = (await bb.sdk.threads.spawn({ projectId, environment: { type: "project-default" }, title: `Investigate: ${problem.title}`.slice(0, 120), prompt })).id;
      }
      (await loadHandled(repo, rt))[id] = { state: "investigating", threadId: target, by: "user", at: new Date().toISOString() };
      await saveHandled(repo, rt);
      bb.realtime.publish(SIGNALS_CHANGED, await changed(values, repo));
      return { threadId: target };
    },
    async cardDetails(input) {
      const values = await settings.get();
      const { token } = await resolveGithubToken(values.token, controller.signal);
      return loadCardDetails(input, token, controller.signal, draftRules(values), quota);
    },
    async deployProduction() {
      if (deploying) throw new Error("A production deployment request is already in progress. Check the workflow on GitHub and wait for the current request before retrying.");
      deploying = true;
      try {
        const values = await settings.get();
        const { repository, importBbRepositories, token: override } = values;
        const target = productionTargetFrom(values);
        if (!target) throw new Error("Production deployment is not configured. Set the production repository and workflow in settings.");
        const wanted = target.repository.toLowerCase();
        let allowed = splitRepositories(repositoriesSettingSchema.parse(repository))
          .some((repo) => repo.toLowerCase() === wanted);
        if (!allowed && importBbRepositories) {
          const projects = await bb.sdk.projects.list({ includePersonal: true, signal: controller.signal });
          allowed = projects.some((project) => githubRepository(project.gitRemoteUrl)?.toLowerCase() === wanted);
        }
        if (!allowed) throw new Error("The production repository must be included in the configured dashboard repositories before deploying.");
        const { token } = await resolveGithubToken(override, controller.signal);
        return await dispatchProduction(target, token, controller.signal, quota);
      } finally { deploying = false; }
    },
    async interval({ repository, since, until }) {
      const start = Date.parse(since), end = Date.parse(until);
      if (start < Date.parse(minimumDate()) || start > end || end > Date.now()) throw new Error("Invalid statistics interval. Pass ISO UTC since/until endpoints within the past year through now, with since on or before until.");
      const values = await settings.get();
      const { token } = await resolveGithubToken(values.token, controller.signal);
      const range: DateRange = { since, until, label: "selected interval", bucketMs: Math.max(1, end - start) };
      // Inside the stored coverage everything but the created-PR count is already local: one search instead of dozens of requests.
      const stored = readHistory(repository, configuration(values));
      const local = stored && Date.parse(stored.coverage.since) <= start && end <= Date.parse(stored.coverage.until) ? { metrics: stored.metrics, records: stored.records } : undefined;
      return loadMetrics(repository, token, controller.signal, range, local, undefined, { draftRules: draftRules(values), request: (path, init, options) => githubRequest(path, token, controller.signal, init, undefined, { ...options, interactive: true, quota, traffic: "foreground" }) });
    },
    metrics: (input) => input && "selection" in input ? metrics(input.selection, input.force) : metrics(input),
    githubUsage: () => quota.usage(),
    snapshot: async (input) => {
      const data = await snapshotRead(input, true);
      if (data) return joinRefresh(data);
      // Nothing stored yet: the runs the live pass confirmed are still shown.
      if (![...runtimes.values()].some((rt) => rt.completed.size)) return null;
      const { source } = await resolveGithubToken((await settings.get()).token, controller.signal);
      const view = await joinRefresh({ repositories: [], authSource: source, discoveryError: null }, undefined, resolveRange(input));
      return view.repositories.some((repo) => repo.ciOutcomes) ? view : null;
    },
  };
  bb.rpc.register(rpcContract, Object.fromEntries(Object.entries(handlers).map(([key, handler]) => [key, (input: never) => { requireReady(); return handler(input); }])) as PluginRpcHandlers<typeof rpcContract>);
  bb.cli.register(defineCli({ name: "ci-dashboard", summary: "Inspect CI Dashboard settings", commands: {
    config: cliCommand({ summary: "Read or change one timing limit setting", positionals: [
      { name: "action", description: "get or set", required: true }, { name: "key", description: "metric or minutes", required: true }, { name: "value", description: "Value (null disables minutes)", required: false },
    ], options: { repository: { type: "string", description: "Configured owner/repo" }, workflow: { type: "string", description: "Numeric workflow ID" }, event: { type: "string", description: "Workflow event" } }, async run(i) {
      requireReady();
      const selector = timingSelectorSchema.parse({ repository: i.options.repository, workflowId: Number(i.options.workflow), event: i.options.event });
      const { action, key, value } = i.positionals;
      if (action === "get" && value === undefined) {
        const result = await handlers["config.get"]({ ...selector, key: z.enum(["metric", "minutes"]).parse(key) });
        return { exitCode: 0, stdout: JSON.stringify(result) };
      }
      if (action !== "set" || value === undefined) throw new Error("Use config get <key> or config set <key> <value>");
      const setting = timingSettingSchema.parse({ key, value: key === "minutes" ? value === "null" || value === "" ? null : Number(value) : value });
      const result = await handlers["config.set"]({ ...selector, ...setting });
      return { exitCode: 0, stdout: JSON.stringify(result) };
    } }),
  } }));
  /** ref=...: one small inspection from memory and the local store (no GitHub requests). */
  async function inspectRef(ref: string, repository: string | undefined, offset?: number) {
    const values = await settings.get(), names = await repositoryNames(values);
    if (!repository && names.length !== 1) throw new Error(names.length ? `Several repositories are configured; pass repository (${names.join(", ")}).` : "No repository is configured in CI Dashboard. Set repository to an owner/repo such as acme/app in plugin settings, or enable importBbRepositories for linked BB projects.");
    const repo = repository ? await configuredRepository(repository, values) : names[0]!, rt = runtimeFor(repo);
    // A detailed commit read (`offset` set) and a slow_ci: read load the history once, without writing, and use it for everything.
    const slow = ref.trim().startsWith("slow_ci:");
    const preloaded = offset !== undefined || slow ? { history: readHistory(repo, configuration(values), { readOnly: true }) } : undefined;
    // Only the detailed commit read shows the history age, and it has preloaded the history.
    const row = await signalsRow(repo, values, { repository: repo }, preloaded ?? false);
    const stored = preloaded ? preloaded.history : readHistory(repo, configuration(values));
    const observer = repoStateSchema.safeParse(await bb.storage.kv.get(`observer:${repo}`)), artifacts = flakeSettings(values.flakeSignatures, values.flakeArtifacts).artifacts;
    const backfill = rt.backfill?.status;
    return inspect(ref, {
      repository: repo, classified: rt.analysis?.classified ?? [], reruns: rt.analysis?.reruns ?? [], massCancels: rt.analysis?.massCancels ?? [], pools: rt.pools, alerts: rt.alerts ?? [],
      defaultBranch: rt.defaultBranch, backfill: backfill && { remaining: backfill.remaining, failed: backfill.failed, pausedUntil: backfill.pausedUntil ? new Date(backfill.pausedUntil).toISOString() : null },
      coverage: rt.view?.backfill.coveredSince ?? null, analysisAt: rt.analysis?.at ?? null, polledAt: rt.polledAt, now: Date.now(),
      // Before the first history is published, only the runs confirmed by the live pass are known.
      runs: stored?.records.runs ?? [...rt.completed.values()], deployments: stored?.records.deployments, liveJobs: rt.liveJobs, windowDays: values.jobHistoryDays, actors: actorNames(values),
      problems: row.problems, signals: row.signals, poolTimings: row.poolTimings,
      queueStatus: (key) => !observer.success ? "pending" : observer.data.sent[REJECTED + key] !== undefined ? "rejected" : observer.data.sent[key] !== undefined ? "confirmed" : "pending",
      cachedTests: (run) => rt.backfill?.run.cachedFailedTests(repo, run, artifacts) ?? null,
      cachedMessages: (run) => rt.backfill?.run.cachedFailureMessages(repo, run, artifacts) ?? null,
      ...(slow ? { timingEvidence: timingLines(repo, ref.trim(), stored?.records.runs) } : {}),
      ...(offset === undefined ? {} : { coverage: row.backfill.coveredSince, detail: { offset, historyState: row.historyState, historyAgeSeconds: row.historyAgeSeconds,
        backfill: row.backfill.observed ? { remaining: row.backfill.remaining, failed: row.backfill.failed } : null } }),
    } satisfies InspectInput);
  }
  async function readCi(input: CiQuery) {
    requireReady();
    if (input.detail && !(input.ref && parseRef(input.ref).kind === "sha")) throw new Error('detail applies only to a sha: ref, for example {"ref":"sha:0123456","detail":"failures"}.');
    if (input.offset !== undefined && !input.detail) throw new Error('offset applies only together with detail="failures" on a sha: ref.');
    if (input.ref) return inspectRef(input.ref, input.repository, input.detail ? input.offset ?? 0 : undefined);
    const signalsInput = input.repository ? { repository: input.repository } : null;
    // Lane timings are for agents only: read from the analysis on request instead of riding in every stored and UI view.
    if (input.view === "lanes") { const signals = await signalsReport(signalsInput, false); return ciSliceReport({ ...signals, repositories: signals.repositories.map((row) => ({ ...row, laneTimings: runtimeFor(row.repository).analysis?.laneTimings })) }, "lanes", input.event); }
    if (input.view === "failureGroups") {
      const values = await settings.get(), config = configuration(values), wanted = await signalsRepositories(values, input.repository);
      return ciFailureGroupsReport({ repositories: await Promise.all(wanted.map(async (repo) => {
        const history = readHistory(repo, config, { readOnly: true });
        const row = await signalsRow(repo, values, { repository: repo }, { history });
        const rt = runtimeFor(repo), analysis = rt.analysis;
        if (!analysis) return row;
        // Job rows carry no workflow id: it comes from the run records.
        const runs = [...history?.records.runs ?? [], ...rt.completed.values()];
        const workflowIds = new Map(runs.flatMap((run) => run.workflow_id === undefined ? [] : [[run.id, run.workflow_id] as const]));
        return { ...row, analysis: { classified: analysis.classified, since: analysis.since, until: new Date(analysis.at).toISOString(), workflowIds } };
      })) });
    }
    // Of the slices only view=signals carries the history age.
    if (input.view !== "summary") return ciSliceReport(await signalsReport(signalsInput, input.view === "signals" ? undefined : false), input.view, input.event);
    resolveRange(input.selection);
    // Stored data only: with nothing stored, metrics() below also starts the collection.
    const stored = input.refresh ? null : await snapshotRead(input.selection, true);
    const snapshot = stored && await joinRefresh(stored);
    let data: DashboardData;
    try { data = snapshot ?? await metrics(input.selection, input.refresh); }
    catch (error) {
      if (!(error instanceof QuotaDeferred)) throw error;
      const values = await settings.get();
      if (input.repository) await configuredRepository(input.repository, values);
      return { source: "collection" as const, discoveryError: error.message, repositories: [], githubUsage: await handlers.githubUsage(null) };
    }
    const { refreshSeconds } = await settings.get();
    // Signals must never break the run-level summary.
    let signals: SignalsOutput = { repositories: [], actors: actorNames({} as Values) };
    try { signals = await signalsReport(signalsInput, false); } catch (error) { logOnce(`CI signals unavailable for summary: ${describe(error)}`); }
    return ciReport(data, input, refreshSeconds, snapshot !== null, signals, await handlers.githubUsage(null));
  }
  bb.rpc.register(ciRpcContract, { ci: readCi }, {
    experimental_discoverable: true,
    experimental_description: "Read-only CI Dashboard summaries: pass rates, outcomes, workflow health, estimated elapsed timings and job-level signals (runner pool stalls, runner losses, reruns, flakes). Pass view=stall|losses|failures|reruns|signals for one job-level slice only (also view=problems|lanes|failureGroups; a sha: ref takes detail=failures), or ref=<job:ID|run:ID|queue:RUN:ATTEMPT|pool:NAME|pr:N|sha:SHA|problem id> for one drill-down. Cached by default; timestamps and staleness are explicit.",
  });
  bb.rpc.register(defineRpcContract({ "buildTimes.v1": { input: buildTimesInputSchema, output: buildTimesOutputSchema } }), { "buildTimes.v1": async ({ repository, refs }) => {
    requireReady();
    const values = await settings.get(), repo = await configuredRepository(repository, values), rt = runtimes.get(repo);
    return buildTimes.report(repo, refs, { polledAt: rt?.polledAt ?? null, truncated: rt?.truncated ?? false }, values.refreshSeconds, Date.now());
  } }, {
    experimental_discoverable: true,
    experimental_description: "Read-only build time, machine-queue time and rerun count for up to 200 PRs (pr:<number>) or commits (sha:<40 hex>) of one repository, from stored data only. status none or partial marks missing data; check stale and coveredSince.",
  });
  bb.agents.registerTool({
    name: "ci_dashboard_metrics",
    description: "Read-only CI data for CI Dashboard repositories (pass rate, failures, timings in ms, job-level signals); never writes to GitHub. view=problems lists open problems with ids for ci_dashboard_manage. Rows carry refs: pass ref=<ref> for one small inspection and follow its related refs instead of asking for big dumps (view=failureGroups: repeated failures by step; ref=sha:… detail=failures: failed steps and attempts of a commit). Check stale, pending, updatedAt and errors (refresh:true collects fresh run-level data), and backfill.remaining and backfill.coveredSince before concluding something did not happen. Details: ci-dashboard skill.",
    parameters: ciQuerySchema,
    presentation: { label: { pending: "Reading CI Dashboard", completed: "Read CI Dashboard" } },
    async execute(input, { signal }) {
      signal.throwIfAborted();
      const result = await readCi(input);
      signal.throwIfAborted();
      return JSON.stringify(result);
    },
  });
  // Observer threads can be changed by the agents themselves: a new manager session subscribes (or takes over) and unsubscribes when it stops watching.
  for (const event of ["thread.archived", "thread.deleted"] as const) bb.events.on(event, async ({ thread }) => {
    await ready;
    if (!available) return;
    const why = event === "thread.archived" ? "thread archived" : "thread deleted";
    try { await removeObserver(thread.id, why); }
    catch (error) { logOnce(`CI observer: could not drop ${thread.id}: ${describe(error)}`); }
    try { await releaseClaimsOf(thread.id, why); }
    catch (error) { logOnce(`CI claims: could not release claims of ${thread.id}: ${describe(error)}`); }
  });
  /** Problems claimed by agents (see ci_dashboard_manage). A thread that is archived or deleted stops investigating; fix_pending claims outlive their thread. */
  async function releaseClaimsOf(threadId: string, why: string) {
    const values = await settings.get();
    for (const repo of await repositoryNames(values)) {
      const rt = runtimeFor(repo), handled = await loadHandled(repo, rt);
      const ids = Object.keys(handled).filter((id) => handled[id]!.state === "investigating" && handled[id]!.threadId === threadId);
      if (!ids.length) continue;
      const titles = new Map((await problemsOf(repo, rt)).map((problem) => [problem.id, problem.title]));
      for (const id of ids) delete handled[id];
      await saveHandled(repo, rt);
      for (const id of ids) if (titles.has(id)) await echoClaimDropped(values, repo, titles.get(id)!, id, why);
      bb.realtime.publish(SIGNALS_CHANGED, await changed(values, repo));
    }
  }
  const PROBLEM_ACTIONS = ["take", "fix_pending", "release", "dismiss"] as const, OBSERVER_ACTIONS = ["subscribe", "unsubscribe", "replace", "list"] as const;
  const manageInput = z.object({
    action: z.enum([...PROBLEM_ACTIONS, ...OBSERVER_ACTIONS], {
      error: (issue) => {
        // RPC hides ordinary schema issues; throw so callers receive the removal instructions.
        if (issue.input === "subscribe_pr" || issue.input === "unsubscribe_pr") throw new Error(`${issue.input} was removed in 0.8.0: PR events are no longer delivered by CI Dashboard. Remove this call.`);
        return undefined;
      },
    }).describe("Problem actions take, fix_pending, release, dismiss need id; observer actions take at most threadId."),
    id: z.string().min(1).max(300).optional().describe("Problem id from view=problems, an observer line or a ref."),
    repository: repositorySchema.optional().describe("Problem actions: owner/repo; required when several are configured."),
    threadId: z.string().optional().describe("BB thread id; defaults to this thread. Only take, fix_pending, subscribe, unsubscribe and replace accept it."),
    ref: z.string().trim().min(1).max(80).optional().describe('fix_pending only: the fix as "#12", "FIX-1" or a URL; not a CI ref.'),
  }).strict();
  function validateManage(input: z.infer<typeof manageInput>) {
    const accepted: Record<typeof input.action, string[]> = {
      take: ["id", "repository", "threadId"], fix_pending: ["id", "repository", "threadId", "ref"],
      release: ["id", "repository"], dismiss: ["id", "repository"],
      subscribe: ["threadId"], unsubscribe: ["threadId"], replace: ["threadId"], list: [],
    };
    const fields = accepted[input.action];
    for (const key of ["id", "repository", "threadId", "ref"] as const) {
      if (input[key] !== undefined && !fields.includes(key)) throw new Error(`action=${input.action} does not use ${key}; pass only action${fields.length ? ", " + fields.join(", ") : ""}.${key === "ref" ? " Pass ref with action=fix_pending once the fix PR/card exists." : " Remove " + key + " and retry."}`);
    }
    if (input.action === "fix_pending" && input.ref && /^(?:job|run|queue|pool|pr|sha|pool_stall|runner_loss|mass_cancel|rerun_failed|flake|transient|timeout|slow_ci):/i.test(input.ref)) {
      throw new Error("fix_pending ref must identify the fix, not CI data; pass #12, FIX-1 or a URL instead.");
    }
  }
  async function manage(input: z.infer<typeof manageInput>, ctx: { threadId: string; signal: AbortSignal }) {
    validateManage(input);
    return (PROBLEM_ACTIONS as readonly string[]).includes(input.action) ? manageProblem(input as never, ctx) : manageObservers(input as never, ctx);
  }
  bb.rpc.register(defineRpcContract({ manage: { input: manageInput, output: z.unknown() } }), { manage: async (input) => {
    requireReady();
    validateManage(input);
    if (!input.threadId && ["take", "subscribe", "replace", "unsubscribe"].includes(input.action)) throw new Error("threadId is required when called over RPC; pass an active BB thread id, e.g. thr_example, or use ci_dashboard_manage from that thread.");
    return manage(input, { threadId: input.threadId ?? "", signal: controller.signal });
  } }, { experimental_discoverable: true, experimental_description: "Manage CI observers and problem claims. Only action-specific fields are accepted. RPC requires threadId for take and subscription changes. Claim results include previous; replace returns removed thread ids." });
  async function manageProblem({ action, id, repository, threadId, ref }: z.infer<typeof manageInput> & { action: typeof PROBLEM_ACTIONS[number] }, ctx: { threadId: string; signal: AbortSignal }) {
    if (!id) throw new Error(`action=${action} needs id: a problem id from ci_dashboard_metrics view=problems.`);
    const values = await settings.get(), names = await repositoryNames(values);
    if (!repository && names.length !== 1) throw new Error(names.length ? `Several repositories are configured; pass repository (${names.join(", ")}).` : "No repository is configured in CI Dashboard. Set repository to an owner/repo such as acme/app in plugin settings, or enable importBbRepositories for linked BB projects.");
    const repo = repository ? await configuredRepository(repository, values) : names[0]!, rt = runtimeFor(repo), handled = await loadHandled(repo, rt);
    if (!(await problemsOf(repo, rt)).some((problem) => problem.id === id)) throw new Error(`Problem ${id} is not open (unknown id, or it already resolved). Re-read ci_dashboard_metrics view=problems and use a current problems[].id.`);
    const previous = handled[id] ?? null, at = new Date().toISOString();
    if (action === "release") delete handled[id];
    else if (action === "dismiss") handled[id] = { state: "dismissed", by: "agent", at };
    else if (action === "take") {
      const target = threadId ?? ctx.threadId;
      if (!isThreadId(target)) throw new Error(`"${target.slice(0, 40)}" is not a BB thread id. Pass an existing BB thread id, e.g. thr_example.`);
      const thread = await bb.sdk.threads.get({ threadId: target }).catch(() => null);
      if (!thread || thread.archivedAt) throw new Error(`Thread ${target} does not exist or is archived, so it cannot work on a problem. Pass an active worker threadId; for the tool, omit it to use the calling thread.`);
      handled[id] = { state: "investigating", threadId: target, by: "agent", at };
    } else {
      if (!ref) throw new Error("fix_pending needs ref: a PR number like #12, a tracker key like FIX-1 or a URL.");
      if (threadId) {
        if (!isThreadId(threadId)) throw new Error(`"${threadId.slice(0, 40)}" is not a BB thread id. Pass an existing BB thread id, e.g. thr_example.`);
        const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
        if (!thread || thread.archivedAt) throw new Error(`Thread ${threadId} does not exist or is archived. Pass an active worker threadId, or omit threadId to keep the current worker.`);
      }
      const keep = threadId ?? handled[id]?.threadId;
      handled[id] = { state: "fix_pending", ref, ...(keep ? { threadId: keep } : {}), by: "agent", at };
    }
    await saveHandled(repo, rt);
    bb.realtime.publish(SIGNALS_CHANGED, await changed(values, repo));
    return { repository: repo, id, previous, handled: rt.handled![id] ?? null };
  }
  async function manageObservers({ action, threadId }: z.infer<typeof manageInput> & { action: typeof OBSERVER_ACTIONS[number] }, ctx: { threadId: string }) {
    const target = threadId ?? ctx.threadId, current = parseObserverThreads((await settings.get()).observerThreads);
    let next = current;
    if (action === "unsubscribe") next = current.filter((id) => id !== target);
    else if (action !== "list") {
      if (!isThreadId(target)) throw new Error(`"${target.slice(0, 40)}" is not a BB thread id. Pass an existing BB thread id, e.g. thr_example.`);
      const thread = await bb.sdk.threads.get({ threadId: target }).catch(() => null);
      if (!thread || thread.archivedAt) throw new Error(`Thread ${target} does not exist or is archived, so it cannot observe CI. Pass an active threadId; for the tool, omit it to use the calling thread.`);
      next = action === "replace" ? [target] : [...new Set([...current, target])];
    }
    if (next.join() !== current.join()) await settings.experimental_set({ observerThreads: next.join(", ") });
    const values = await settings.get(), enabled = enabledEvents(values);
    // The subscription confirmation goes out now, not at the next loop.
    await syncObservers(values, await repositoryNames(values));
    return { ...(action === "replace" ? { removed: current.filter((id) => !next.includes(id)) } : {}), observerThreads: parseObserverThreads(values.observerThreads), events: OBSERVER_TYPES.filter((type) => enabled[type]).map((type) => OBSERVER_TYPE_LABELS[type]),
      quietMinutes: values.observerQuietMinutes, batchMinutes: values.observerBatchMinutes };
  }
  // All writes live here; ci_dashboard_metrics stays read-only.
  bb.agents.registerTool({
    name: "ci_dashboard_manage",
    description: "Change CI Dashboard state; nothing is written to GitHub (reads: ci_dashboard_metrics). Claims show who deals with a CI problem: take when you or a worker start (pass the worker's threadId when you delegate), fix_pending with ref once a fix PR or card exists, release to hand it back, dismiss when nobody needs to act. Observers get CI event lines pushed so nobody has to poll: subscribe, replace (become the only observer), unsubscribe, list. Pass only the fields the action accepts. Details: ci-dashboard skill.",
    parameters: manageInput,
    presentation: { label: { pending: "Updating CI Dashboard", completed: "Updated CI Dashboard" } },
    async execute(input, ctx) {
      requireReady();
      ctx.signal.throwIfAborted();
      const result = await manage(input, ctx);
      return JSON.stringify(result);
    },
  });
  await ready;
}
