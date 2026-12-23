// Idle Compact checks large contexts after a provider-specific idle interval. A thread over its limit
// (a window share or a token count) is also compacted before its next message. A failed thread's first
// eligible dispatch runs the failure compaction policy (see compactFirst).
import { defineRpcContract, type BbPluginApi, type MessageDispatchHookContext, type MessageDispatchHookDecision, type PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const IDLE_MS = 50 * 60_000;
export const WARM_MS = 57 * 60_000;
const CODEX_IDLE_MS = 25 * 60_000;
const CODEX_WARM_MS = 29 * 60_000;

function idleTiming(providerId: string) {
  return providerId === "codex"
    ? { delayMs: CODEX_IDLE_MS, latestMs: CODEX_WARM_MS }
    : { delayMs: IDLE_MS, latestMs: WARM_MS };
}
export const LOG_RETENTION_MS = 30 * 86_400_000;
// bb fails a dispatch hook that has not answered within 10 s; the hook answers by CALL_MS so its answer arrives in time.
export const CALL_MS = 9_500;
const MARK_MS = 2_000;
const RETRY_LOOKUP_MS = 1_000;
// Core paces requeued dispatches for one second. Recheck the selected retry even if the stop beat requeue.
const RETRY_RELEASE_RECHECK_MS = 2_000;
const VERIFY_DELAY_MS = 60_000;
const VERIFY_WARN_MS = 5 * 60_000;
const recoverySenderNames = {
  "work-board": "Work Board",
  "agent-hub": "Agent Hub",
  slots: "Slots",
  "ci-dashboard": "CI Dashboard",
  "process-journal": "Process Journal",
} as const;
type RecoverySender = keyof typeof recoverySenderNames;
// The limit that compacts a thread before its next message: a unit, and a number kept for each unit, so switching the
// unit keeps the other number. "off": nothing compacts before a message.
const limitSchemas = { metric: z.enum(["percent", "tokens", "off"]), thresholdTokens: z.number().int().positive(), thresholdPercent: z.number().int().min(1).max(100) };
const limitKey = z.enum(["metric", "thresholdTokens", "thresholdPercent"]), projectId = z.string().min(1);
export type Metric = z.infer<typeof limitSchemas.metric>;
export type LimitKey = z.infer<typeof limitKey>;
export type Limits = { metric: Metric; thresholdTokens: number; thresholdPercent: number };
export type ProjectRow = { id: string; name: string } & Partial<Limits>;
export type LimitValues = { [K in LimitKey]?: Limits[K] | null };
const DEFAULT_LIMITS: Limits = { metric: "percent", thresholdTokens: 250_000, thresholdPercent: 80 };
// The window share at which a thread counts as nearly full: it compacts when idle, after a failure, and under a token limit.
const SAFETY_PERCENT = 85;
const overShare = (used: number | null, window: number | null, percent: number) => used != null && window != null && window > 0 && used / window * 100 >= percent;
const nearlyFull = (used: number | null, window: number | null) => overShare(used, window, SAFETY_PERCENT);
// The longest a failed thread's next message waits for its compaction: the longest seen took 228 s.
export const HOLD_MS = 5 * 60_000;

// A read-only log of the compactions this plugin dispatched, for other plugins (Tokenomos) through bb.sdk.plugins.callRpc,
// including those the user started with the thread header's Compact button (`compact`, trigger "manual").
// An entry's id is its storage key without the prefix: <ordering key>:<at>:<thread>, both times zero-padded ms, so ids sort
// in log order and stay stable across reloads.
// metric: what fired a "threshold" compaction.
export type Compaction = { id: string; threadId: string; at: number; trigger: "idle" | "threshold" | "manual" | "failure"; usedTokensBefore: number | null; contextWindow: number | null; metric?: Exclude<Metric, "off"> };
export const rpcContract = defineRpcContract({
  "compactions.list": {
    input: z.object({ since: z.number().int().nonnegative().optional(), after: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }).strict(),
    output: z.custom<{ items: Compaction[]; nextCursor?: string }>(),
  },
  // The limit, one field per call. Without projectId the common value; with it the project's own, null when it has none.
  // Setting null removes the stored value: the project's override, or the common value back to its default.
  "config.get": {
    input: z.object({ projectId: projectId.optional(), key: limitKey.optional() }).strict(),
    output: z.custom<LimitValues>(),
  },
  "config.set": {
    input: z.discriminatedUnion("key", [
      z.object({ projectId: projectId.optional(), key: z.literal("metric"), value: limitSchemas.metric.nullable() }).strict(),
      z.object({ projectId: projectId.optional(), key: z.literal("thresholdTokens"), value: limitSchemas.thresholdTokens.nullable() }).strict(),
      z.object({ projectId: projectId.optional(), key: z.literal("thresholdPercent"), value: limitSchemas.thresholdPercent.nullable() }).strict(),
    ]),
    output: z.custom<LimitValues>(),
  },
  "projects.list": {
    input: z.object({}).strict(),
    output: z.custom<{ items: ProjectRow[] }>(),
  },
  // `queue`: a thread in a turn gets the compaction when it next stops, before bb dispatches its next message; see `queue()`.
  compact: {
    input: z.object({ threadId: z.string().min(1), queue: z.boolean().optional() }).strict(),
    output: z.custom<{ ok: true; queued?: true }>(),
  },
  cancelQueuedCompact: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.custom<{ ok: true }>(),
  },
  // `running`: a compaction this plugin dispatched has not finished its turn yet.
  compactState: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.custom<{ queued: boolean; running: boolean }>(),
  },
});
const LOG = "log:";
// OWN marks a compaction this plugin dispatched: the idle (or failure) that ends that compaction turn starts no checks, so
// a thread still over the threshold afterwards is not compacted again until a real turn. shortcut: a marker whose end
// event was missed (a reload mid-turn) makes the next real stop skip its checks once.
const IDLE = "idle:", KEEP = "keep:", COMPACTED = "compacted:", OWN = "own:", CONTEXT = "context:";
// QUEUED: a compaction requested during a turn, not dispatched yet.
const QUEUED = "queued:";
// FAILED: a failed thread, compacted before its next message. HELD: the retry rows held behind that compaction, until a
// check has seen whether the compaction dropped them (see compactFirst).
const FAILED = "failed:", HELD = "held:", RETRY_RELEASE = "retry-release:";
// The limit: global:<key> and project:<id>:<key>, one kv key per stored value. MIGRATED: carried over from 0.11.0.
const GLOBAL = "global:", PROJECT = "project:", MIGRATED = "migrated:limits";
// Long enough for this load to finish before the reload that drops the old settings from the page.
const RELOAD_MS = 1_000;
// The limit as 0.11.0 declared it. bb returns only declared settings, so these are read once, to carry them over.
const oldSettings = {
  thresholdPercent: { type: "select", label: "Compact a full thread when context usage reaches", options: ["off", "70", "75", "80", "85", "90", "95"], default: "80" },
  metric: { type: "select", label: "Compact before the next message by", options: ["percent", "tokens"], experimental_optionLabels: { percent: "Window share", tokens: "Tokens" }, default: "percent" },
  thresholdTokens: { type: "number", label: "Compact before the next message above, tokens", experimental_schema: limitSchemas.thresholdTokens, default: 250_000 },
} satisfies PluginSettingDescriptors;
type Held = { rows: string[] | "inline"; until: number };
type RetryRelease = { rows: string[]; until: number; ready: boolean };
type ContextReading = { at: number; usedTokens: number; contextWindow: number | null };
type FailureMark = { at: number; usedTokens: number | null; contextWindow: number | null; lastProviderAt?: number; contextAt?: number; retryAt?: number };
type ThreadEvents = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>>;

function observedContext(at: number, usage?: { usedTokens?: number | null; modelContextWindow?: number | null } | null): ContextReading | undefined {
  const usedTokens = usage?.usedTokens;
  if (usedTokens != null && usedTokens > 0) return { at, usedTokens, contextWindow: usage?.modelContextWindow || null };
}

// A runtime can accept input before it gets an account. Find turn boundaries without counting
// tool items, then inspect provider evidence inside the accepted turn's own sequence range.
function recentTurns(events: ThreadEvents) {
  const requests = new Map<string, boolean>();
  const turns = new Map<string, { requestId?: string; start?: number; stop?: { at: number; sequence: number; completed: boolean }; compacted?: boolean; limited?: boolean }>();
  for (const event of events) {
    if (event.type === "client/turn/requested") {
      const [input] = event.data.input;
      if (event.data.requestId) requests.set(event.data.requestId, input?.type === "text" && input.text.trim() === "/compact");
    }
    if (event.scope.kind !== "turn") continue;
    const turnId = event.scope.turnId;
    const turn = turns.get(turnId) ?? {};
    turns.set(turnId, turn);
    switch (event.type) {
      case "turn/input/accepted": turn.requestId = event.data.clientRequestId; turn.start = event.seq; break;
      case "turn/completed": turn.stop = { at: event.createdAt, sequence: event.seq, completed: event.data.status === "completed" }; break;
      case "provider/error":
        if (event.data.errorInfo?.httpStatusCode === 429 || event.data.errorInfo?.category === "rate-limit") turn.limited = true;
        break;
      case "thread/compacted": turn.compacted = true; break;
    }
  }
  return [...turns.entries()].flatMap(([turnId, turn]) => {
    const compact = turn.requestId && requests.get(turn.requestId);
    if (typeof compact !== "boolean" || !turn.stop || turn.start === undefined || turn.limited) return [];
    return [{ turnId, compact, compacted: turn.compacted === true, start: turn.start, stop: turn.stop }];
  }).sort((a, b) => b.stop.sequence - a.stop.sequence);
}
type Verification = { pending: number; warningAt?: number };
function isAgentHubDraft({ experimental_submission: submission, queuedMessages: [firstRow] }: MessageDispatchHookContext) {
  const data = submission?.pluginId === "agent-hub" ? submission.data : null;
  const draft = !!data && typeof data === "object" && !Array.isArray(data) && data.kind === "draft";
  const wait = firstRow?.waitingOn;
  return draft || (wait?.kind === "plugin" && wait.pluginId === "agent-hub" && wait.reason === "Draft");
}
// bb's server refuses to compact a thread that is not idle or errored (409), and runs the compaction as a turn. Its check
// reads a snapshot, though, and the dispatch that follows is not conditional: a turn (or a second compact) that starts in
// the few awaits between them still goes through. Same for `bb thread compact` and any plugin. bb is not changed for this.
const NOT_IDLE = /only be compacted while the thread is idle/, UNSUPPORTED = /does not support .*compaction/i;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, 200);
const hasHttpStatus = (error: unknown, status: number) => typeof error === "object" && error !== null && "status" in error && error.status === status;
const POOL_RESET = /No Account Pooler account is currently eligible\. Next account is expected to be available at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)\b/;
const CLAUDE_COMPACT_LIMIT = /^Error during compaction: API Error: Request rejected \(429\) · /;
function poolReset(error: string) {
  const reset = error.match(POOL_RESET)?.[1];
  if (reset === undefined) return;
  const at = Date.parse(reset);
  if (Number.isFinite(at) && new Date(at).toISOString() === (reset.includes(".") ? reset : reset.replace("Z", ".000Z"))) return at;
}
function isLimitFailure(error: string | null) {
  // bb appends the latest provider error's structured facts to the thread.failed summary.
  const facts = error?.match(/\(([^()]*)\)\s*$/)?.[1]?.split(", ");
  return facts?.[0] === "rate-limit" || facts?.includes("HTTP 429") === true;
}

export default async function plugin(bb: BbPluginApi, now: () => number = Date.now) {
  const nativeSettings = {
    enabled: { type: "boolean", label: "Automatic compaction", default: true },
    minTokens: { type: "number", label: "Idle threads", description: "Compacted after 25 minutes idle for Codex, 50 for others, at this many tokens of context or 85% of the window. Failed threads use the same number.", default: 100_000 },
  } satisfies PluginSettingDescriptors;
  const carryOver = !await bb.storage.kv.get(MIGRATED);
  const settings = bb.settings.define((carryOver ? { ...nativeSettings, ...oldSettings } : nativeSettings) as typeof nativeSettings);
  let config = await settings.get();
  settings.onChange(next => { config = next; });
  // Mirrors the GLOBAL and PROJECT keys: the dispatch hook decides synchronously.
  const stored = new Map<string, Metric | number>();
  for (const prefix of [GLOBAL, PROJECT]) for (const key of await bb.storage.kv.list(prefix)) {
    const value = await bb.storage.kv.get<Metric | number>(key);
    if (value != null) stored.set(key, value);
  }
  const storageKey = (key: LimitKey, project?: string) => project === undefined ? GLOBAL + key : `${PROJECT}${project}:${key}`;
  const store = async (at: string, value: Metric | number | null) => {
    if (value === null) { await bb.storage.kv.delete(at); stored.delete(at); }
    else { await bb.storage.kv.set(at, value); stored.set(at, value); }
  };
  // What applies to a project (without one, the common value): its own, else the common one, else the default.
  const limit = <K extends LimitKey>(key: K, project?: string) => (stored.get(storageKey(key, project)) ?? stored.get(storageKey(key)) ?? DEFAULT_LIMITS[key]) as Limits[K];
  if (carryOver) {
    const old = config as unknown as { metric: "percent" | "tokens"; thresholdTokens: number; thresholdPercent: string };
    const shareOff = old.thresholdPercent === "off";
    // With the share off, the window-share metric compacted nothing before a message: that is "off" now.
    await store(storageKey("metric"), shareOff && old.metric === "percent" ? "off" : old.metric);
    await store(storageKey("thresholdTokens"), old.thresholdTokens);
    if (!shareOff) await store(storageKey("thresholdPercent"), Number(old.thresholdPercent));
    else for (const [at, value] of stored) if (at.startsWith(PROJECT) && value === "percent") await store(at, "off");
    await bb.storage.kv.set(MIGRATED, true);
  }
  // What makes a thread due for compaction before its next message, if anything does.
  function fired(used: number, window: number | null, project: string): Exclude<Metric, "off"> | null {
    const metric = limit("metric", project);
    if (metric === "off") return null;
    if (metric === "percent") return overShare(used, window, limit("thresholdPercent", project)) ? "percent" : null;
    const tokens = limit("thresholdTokens", project), overWindow = nearlyFull(used, window);
    // Over both limits, the lower one in tokens is named.
    if (used > tokens) return overWindow && window! * SAFETY_PERCENT / 100 < tokens ? "percent" : "tokens";
    return overWindow ? "percent" : null;
  }
  const limitValues = (project: string | undefined, key?: LimitKey): LimitValues =>
    Object.fromEntries((key ? [key] : limitKey.options).map(name => [name, project === undefined ? limit(name) : stored.get(storageKey(name, project)) ?? null]));
  async function setLimit(project: string | undefined, key: LimitKey, value: Metric | number | null) {
    if (project !== undefined) await bb.sdk.projects.get({ projectId: project }); // refuses a mistyped id
    await store(storageKey(key, project), value);
    return limitValues(project, key);
  }
  const timers = new Map<string, { timer: ReturnType<typeof setTimeout>; dueAt: number }>();
  // Each idle period gets a generation, set and cleared synchronously by the events; a check re-reads it after every await,
  // so an active, failed or archived event (or keep) that lands mid-check stops it, and a stale check never touches a newer period.
  const periods = new Map<string, number>(), inflight = new Set<string>();
  // queued mirrors the QUEUED keys; running holds the threads whose compaction turn (dispatched by this plugin) has not
  // ended. While either holds a thread, the dispatch hook keeps its next turn waiting.
  const queued = new Set<string>(), running = new Set<string>();
  // retry: threads whose queued compaction found another call holding the in-flight guard; whoever releases it runs it.
  const retry = new Map<string, Compaction["trigger"]>();
  const release = (threadId: string) => { inflight.delete(threadId); const trigger = retry.get(threadId); if (retry.delete(threadId)) void runQueued(threadId, trigger); };
  // The size each idle thread stopped at, below its limit too: the settings at its next message decide whether to compact.
  // shortcut: kept in memory; after a plugin restart such a thread gets only the scheduled idle check.
  const beforeNext = new Map<string, { used: number; window: number | null; projectId: string }>();
  const due = (threadId: string) => { const mark = beforeNext.get(threadId); return mark ? fired(mark.used, mark.window, mark.projectId) : null; };
  // shortcut: a message arriving while the stop check is still reading the usage (well under a second) runs on the full
  // context. Holding it until the check decided (0.5.0) kept a live message waiting ~30 s; do not hold on the check.
  // taken: queued requests a pending dispatch took; a cancel removes them, so a refused call does not bring them back.
  const taken = new Set<string>();
  // pending: a compact call has not returned yet. Unlike running, a stop that arrives first does not clear it.
  const pending = new Set<string>();
  // failed mirrors the FAILED keys. holdUntil: the deadline of the hold behind a failure compaction, past which the hook lets
  // the message go (expired: its timeout is logged). restored: HELD keys a previous instance left, checked once (checks).
  const failed = new Map<string, FailureMark>();
  const marking = new Map<string, Promise<void>>();
  const hasFailureDecision = (threadId: string) => failed.has(threadId) || marking.has(threadId);
  const releaseAfterLimit = new Set<string>();
  const verification = {
    "work-board": new Map<string, Verification>(),
    "agent-hub": new Map<string, Verification>(),
    slots: new Map<string, Verification>(),
    "ci-dashboard": new Map<string, Verification>(),
    "process-journal": new Map<string, Verification>(),
  };
  const resetVerification = (threadId: string) => {
    for (const observations of Object.values(verification)) observations.delete(threadId);
  };
  const holdUntil = new Map<string, number>(), expired = new Set<string>();
  const retryReleases = new Map<string, RetryRelease>();
  const clearRetryRelease = async (id: string, expected = retryReleases.get(id)) => {
    if (!expected || retryReleases.get(id) !== expected) return;
    retryReleases.delete(id);
    await bb.storage.kv.delete(RETRY_RELEASE + id).catch(error => bb.log.warn(`Compact ${id}: retry release hold not removed: ${message(error)}`));
  };
  const restored = new Map<string, Held>(), checks = new Map<string, Promise<void>>(), heldTimers: ReturnType<typeof setTimeout>[] = [];
  // Every compaction this plugin dispatches. running is set before the call, since the compaction's stop can arrive before
  // the call returns. A queued request runs at most once: bb has no acceptance a restart could read back, so its key goes
  // before the call and comes back only if the call is refused. A restart in between loses the request, never repeats it.
  async function dispatch(threadId: string, retainFailureMark = false) {
    beforeNext.delete(threadId);
    running.add(threadId);
    const wasQueued = queued.delete(threadId);
    if (wasQueued) taken.add(threadId);
    pending.add(threadId);
    try {
      if (wasQueued) await bb.storage.kv.delete(QUEUED + threadId);
      await bb.sdk.threads.compact({ threadId });
    } catch (error) {
      // State first, so a failing store cannot leave the hook holding the thread.
      if (taken.delete(threadId)) queued.add(threadId);
      if (retainFailureMark) running.delete(threadId); // compactFirst releases the hold after handling the refusal.
      else stopped(threadId);
      // Also stores a request made while the call was pending, which queue() kept in memory only.
      pending.delete(threadId);
      if (queued.has(threadId)) await bb.storage.kv.set(QUEUED + threadId, true).catch(cause => bb.log.warn(`Compact ${threadId}: queued request not saved again: ${message(cause)}`));
      throw error;
    }
    taken.delete(threadId); pending.delete(threadId);
    // A compaction for a failure keeps its mark until the turn ends, in case the provider is still limited.
    if (!retainFailureMark) {
      marking.delete(threadId);
      releaseAfterLimit.delete(threadId);
      if (failed.delete(threadId)) await bb.storage.kv.delete(FAILED + threadId).catch(error => bb.log.warn(`Compact ${threadId}: failure mark not removed: ${message(error)}`));
    }
    // The accepted compaction also covers a request made while the call was pending. If its stop already came, the hook's
    // recheck then ran with a request in place, so it runs again.
    const covered = queued.delete(threadId);
    if (covered) await bb.storage.kv.delete(QUEUED + threadId);
    if ((wasQueued || covered) && !running.has(threadId)) void bb.experimental_hooks.recheck("message.dispatch");
  }
  let generation = 0;

  const clearIdleTimer = (threadId: string) => {
    clearTimeout(timers.get(threadId)?.timer);
    timers.delete(threadId);
  };
  const cancel = async (threadId: string, why: string) => {
    periods.delete(threadId);
    clearIdleTimer(threadId);
    if (due(threadId)) bb.log.info(`Compact ${threadId}: compaction before its next message dropped, thread ${why}`);
    beforeNext.delete(threadId);
    await bb.storage.kv.delete(IDLE + threadId);
  };
  const schedule = async (threadId: string, since: number, period: number, timing: ReturnType<typeof idleTiming>) => {
    if (periods.get(threadId) !== period) return;
    clearIdleTimer(threadId);
    if (now() - since > timing.latestMs) {
      periods.delete(threadId);
      await bb.storage.kv.delete(IDLE + threadId);
      return;
    }
    const dueAt = since + timing.delayMs;
    const timer = setTimeout(() => {
      timers.delete(threadId);
      void check(threadId, since, period, timing).then(result => bb.log.info(`Idle compact ${threadId}: ${result}`), error => bb.log.warn(`Idle compact ${threadId} failed: ${message(error)}`));
    }, Math.max(0, dueAt - now()));
    timers.set(threadId, { timer, dueAt });
  };

  async function check(threadId: string, since: number, period: number, timing: ReturnType<typeof idleTiming>): Promise<string> {
    const live = () => periods.get(threadId) === period;
    try { return await attempt(threadId, since, live, timing); } finally { if (live()) { periods.delete(threadId); await bb.storage.kv.delete(IDLE + threadId); } }
  }

  // `full` saves the size a thread stopped at, for the limit check before its next message (see fired).
  // The scheduled idle check can also compact based on the minimum context size.
  async function attempt(threadId: string, since: number, live: () => boolean, timing: ReturnType<typeof idleTiming>, full = false): Promise<string> {
    // The size once read; stale() re-evaluates it against the current settings, which may change mid-check.
    let reading: { used: number; window: number | null } | null = null, project = "";
    const below = () => full && reading !== null && !fired(reading.used, reading.window, project);
    const belowReason = () => limit("metric", project) === "tokens" ? `skipped: ${reading!.used} tokens, not above ${limit("thresholdTokens", project)}` : !reading!.window ? "skipped: context window size unknown" : `skipped: ${(reading!.used / reading!.window! * 100).toFixed(1)}% of the window, below ${limit("thresholdPercent", project)}%`;
    const stale = () => !live() ? "skipped: thread left idle during the check" : !config.enabled || (full && limit("metric", project) === "off") ? "skipped: turned off" : below() ? belowReason() : !full && now() - since > timing.latestMs ? `skipped: idle ${Math.round((now() - since) / 60_000)} min, past the idle compaction deadline` : null;
    if (!config.enabled) return "skipped: turned off";
    // A sleeping machine may fire the timer after the compaction deadline.
    if (!live() || (!full && stale())) return stale()!;
    if (inflight.has(threadId)) return "skipped: an earlier compaction has not finished";
    if (await bb.storage.kv.get(KEEP + threadId)) return "skipped: keeps its full context";
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status !== "idle" || thread.archivedAt) return `skipped: thread is ${thread.archivedAt ? "archived" : thread.status}`;
    project = thread.projectId;
    const usage = (await bb.sdk.threads.timeline({ threadId })).contextWindowUsage;
    const { usedTokens: used, modelContextWindow: window } = usage ?? {};
    if (full && live()) {
      const observed = observedContext(since, usage);
      if (observed) void rememberContext(threadId, observed, live);
    }
    if (used == null) return "skipped: context size unknown";
    const share = window ? used / window * 100 : null;
    const percent = share == null ? "?" : share.toFixed(1);
    reading = { used, window: window ?? null };
    // A nearly full thread is also eligible at its idle check, whatever its limit before a message.
    if (!full && !nearlyFull(used, reading.window) && used < config.minTokens) return `skipped: ${used} tokens, below ${config.minTokens}`;
    // The usage figure may still show the pre-compaction size until the next turn.
    if (await bb.storage.kv.get<number>(COMPACTED + threadId) === used) return "skipped: no turn since the last compaction";
    // Saved before the limit is judged: the metric or number may change before the next message.
    if (full && live()) beforeNext.set(threadId, { ...reading, projectId: project });
    if (stale()) return stale()!;
    if (full) {
      const size = fired(used, reading.window, project) === "tokens" ? `${used} tokens > ${limit("thresholdTokens", project)}` : `${used} tokens at ${percent}% of the window`;
      return `${size}; compacting before its next message`;
    }
    // The in-flight guard is taken before any marker is written and held until they are cleaned up, so this check never
    // touches the markers of a compaction (automatic or from the header) that another call is dispatching.
    if (inflight.has(threadId)) return "skipped: an earlier compaction has not finished";
    inflight.add(threadId);
    try {
      // The attempt is recorded first, so a failed compaction is not retried on the same usage.
      await bb.storage.kv.set(COMPACTED + threadId, used);
      await bb.storage.kv.set(OWN + threadId, true);
      // shortcut: neither the SDK nor the server has a conditional compact, so a turn starting between this check and the
      // server's dispatch is not seen; only a bb change (a conditional dispatch) closes it.
      const reason = stale();
      if (reason) { await bb.storage.kv.delete(COMPACTED + threadId); await bb.storage.kv.delete(OWN + threadId); return reason; }
      try { await dispatch(threadId); }
      catch (error) { await bb.storage.kv.delete(OWN + threadId); if (NOT_IDLE.test(message(error))) return "skipped: the server found the thread no longer idle"; if (UNSUPPORTED.test(message(error))) return `skipped: provider ${thread.providerId} cannot compact`; throw error; }
    } finally { release(threadId); }
    record({ threadId, trigger: "idle", usedTokensBefore: used, contextWindow: window ?? null });
    return `compacted ${used} tokens after ${Math.round((now() - since) / 60_000)} min idle`;
  }

  // `at` is the real time the server accepted the compaction. The id starts with a separate ordering key: writes run one at
  // a time and the key strictly increases (max(at, previous + 1)), so ids are unique and every new id sorts after all
  // written ones; a reader's `after` cursor never passes an entry still to come. Reads wait for pending writes. `at` is
  // carried in the id too, so retention and `since` use the real time without reading values.
  // shortcut: an old instance whose compaction resolves after a reload can still write a lower id; per-instance only.
  // shortcut: each write and read lists every log key. One entry per accepted compaction for 30 days: 10 concurrent threads
  // compacting twice an hour around the clock is about 14,400 keys (~1 MB listed); index the log if that is ever reached.
  const ids = (keys: string[]) => keys.map(key => key.slice(LOG.length)).sort();
  const atOf = (id: string) => Number(id.slice(16, 31));
  let lastKey = 0, writes: Promise<unknown> = bb.storage.kv.list(LOG).then(keys => { const last = ids(keys).at(-1); lastKey = last ? Number(last.slice(0, 15)) : 0; }, error => bb.log.warn(`Compaction log: ${message(error)}`));
  const record = (entry: Omit<Compaction, "id" | "at">) => {
    const at = now();
    writes = writes.catch(() => {}).then(async () => {
      const key = lastKey = Math.max(at, lastKey + 1), id = `${String(key).padStart(15, "0")}:${String(at).padStart(15, "0")}:${entry.threadId}`;
      await bb.storage.kv.set(LOG + id, { ...entry, id, at });
      // At most 20 deletes per write, so a backlog after a quiet month is cleared over several writes.
      const oldest = now() - LOG_RETENTION_MS;
      for (const old of ids(await bb.storage.kv.list(LOG)).filter(id => atOf(id) < oldest).slice(0, 20)) await bb.storage.kv.delete(LOG + old);
    });
    // A failed log write must not report the compaction itself as failed.
    writes.catch(error => bb.log.warn(`Compaction log ${entry.threadId}: ${message(error)}`));
  };
  bb.rpc.register(rpcContract, {
    "config.get": async ({ projectId, key }) => limitValues(projectId, key),
    "config.set": async ({ projectId, key, value }) => setLimit(projectId, key, value),
    // Each project's own values only.
    "projects.list": async () => ({ items: (await bb.sdk.projects.list({ includePersonal: true })).map(({ id, name }) =>
      ({ id, name, ...Object.fromEntries(limitKey.options.flatMap(key => { const value = stored.get(storageKey(key, id)); return value === undefined ? [] : [[key, value]]; })) })) }),
    "compactions.list": async ({ since, after, limit = 100 }) => {
      await writes.catch(() => {});
      const oldest = now() - LOG_RETENTION_MS;
      const items: Compaction[] = [];
      let more = false;
      for (const id of ids(await bb.storage.kv.list(LOG))) {
        if ((after != null && id <= after) || (since != null && atOf(id) <= since) || atOf(id) < oldest) continue;
        // An entry pruned since the listing is skipped without counting.
        const entry = await bb.storage.kv.get<Compaction>(LOG + id);
        if (!entry) continue;
        if (items.length === limit) { more = true; break; }
        items.push(entry);
      }
      return more ? { items, nextCursor: items.at(-1)!.id } : { items };
    },
    compact: async ({ threadId, queue: later }) => {
      const refuseArchived = (thread: { archivedAt?: unknown }) => { if (thread.archivedAt) throw new Error("The thread is archived; Idle Compact never compacts an archived thread. Unarchive it first to compact it"); };
      if (!later) {
        refuseArchived(await bb.sdk.threads.get({ threadId }));
        try { await manual(threadId); } catch (error) { if (NOT_IDLE.test(message(error))) throw new Error(`${message(error)}; call again once it is idle or failed, or call compact with queue: true to compact it when it stops`); throw error; }
        return { ok: true as const };
      }
      // A repeat request, or one made while a compaction is already under way, adds nothing.
      if (queued.has(threadId)) return { ok: true as const, queued: true as const };
      // An accepted compaction covers the request; a check still in flight may skip, so the request is kept (see release).
      if (running.has(threadId) && !inflight.has(threadId)) return { ok: true as const };
      const thread = await bb.sdk.threads.get({ threadId });
      refuseArchived(thread);
      // While another call holds the in-flight guard the request is queued; release() runs it if that call compacts nothing.
      if (!inflight.has(threadId) && (thread.status === "idle" || thread.status === "error")) {
        try { await manual(threadId); return { ok: true as const }; } catch (error) { if (!NOT_IDLE.test(message(error))) throw error; }
      }
      await queue(threadId);
      return { ok: true as const, queued: true as const };
    },
    cancelQueuedCompact: async ({ threadId }) => { await unqueue(threadId); return { ok: true as const }; },
    compactState: async ({ threadId }) => ({ queued: queued.has(threadId), running: running.has(threadId) || inflight.has(threadId) }),
  });

  // A queued compaction runs at the thread's next stop (idle or failed). The `message.dispatch` hook keeps the thread's next
  // turn waiting until that compaction's own turn has ended, so a message queued in bb meanwhile runs on the compacted
  // context; recheck() then lets bb dispatch it. Compaction itself does not pass through the hook. A user's Send now on a
  // queued message bypasses the hook by design; the compaction then waits for the stop after that turn.
  async function queue(threadId: string) {
    queued.add(threadId);
    // A request made while a compact call is pending stays in memory: if that call is accepted it covers the request, and
    // a restart before then must not find a key and compact again. dispatch() stores it if the call is refused.
    if (!pending.has(threadId)) await bb.storage.kv.set(QUEUED + threadId, true);
    bb.log.info(`Compact ${threadId}: queued until the thread stops`);
    // The thread may have stopped between the status read and the request; its stop event has then already passed.
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status === "idle" || thread.status === "error") void runQueued(threadId);
  }
  async function unqueue(threadId: string) {
    const had = [queued.delete(threadId), taken.delete(threadId)].some(Boolean);
    await bb.storage.kv.delete(QUEUED + threadId);
    if (had) { bb.log.info(`Compact ${threadId}: queued compaction cancelled`); await bb.experimental_hooks.recheck("message.dispatch"); }
  }
  // shortcut: a request carried over to a later stop (its first call refused as not idle) is logged as manual.
  // runners: a runQueued call is executing this thread's request; a second one (a repeated hook pass) adds nothing, and must
  // not leave a retry that release() would start after the first one skipped or failed.
  const runners = new Set<string>();
  async function runQueued(threadId: string, trigger: Compaction["trigger"] = "manual") {
    if (!queued.has(threadId) || runners.has(threadId)) return;
    if (inflight.has(threadId)) { retry.set(threadId, trigger); return; }
    runners.add(threadId);
    try {
      const skipped = await manual(threadId, trigger);
      if (skipped) { bb.log.info(`Compact ${threadId}: ${skipped}`); await unqueue(threadId); }
    } catch (error) {
      // A thread that started a turn again (Send now) gets the compaction at its next stop; any other refusal drops the
      // request, since a thread left idle has no next stop to retry at and its waiting messages must go.
      if (NOT_IDLE.test(message(error))) return;
      bb.log.warn(`Compact ${threadId}: queued compaction failed: ${message(error)}`);
      await unqueue(threadId);
    } finally { runners.delete(threadId); }
  }
  const waiting = { action: "wait", reason: "Idle Compact is compacting the context first" } as const;
  bb.experimental_hooks.on("message.dispatch", context => {
    const started = now();
    const { thread, attempt, originPluginId, queuedMessages } = context;
    // Joining the running turn needs nothing new; only a turn that would start on the uncompacted context waits.
    if (attempt !== "start-turn") return { action: "proceed" };
    const left = restored.get(thread.id);
    if (left) return now() < left.until ? { ...waiting, sendAt: left.until } : settle(thread.id).then(() => decide(context));
    if (thread.status !== "idle" && thread.status !== "error") return decide(context);
    if (!config.enabled) return decide(context);
    const releasing = retryReleases.get(thread.id);
    if (releasing?.ready && now() >= releasing.until) void clearRetryRelease(thread.id, releasing);
    if (releasing?.ready && now() < releasing.until && !running.has(thread.id) && !holdUntil.has(thread.id)) {
      if (queuedMessages.some(row => row.payload.kind === "retry" && releasing.rows.includes(row.id))) return { action: "proceed" };
      return awaitRetryRelease(context, releasing);
    }
    const sender = queuedMessages.length ? queuedMessages[0].originPluginId : originPluginId;
    if (thread.status === "error" && limit("metric", thread.projectId) !== "off" && hasFailureDecision(thread.id) &&
      (sender === "work-board" || sender === "agent-hub" || sender === "slots" ||
        sender === "ci-dashboard" || sender === "process-journal") &&
      queuedMessages.every(row => row.originPluginId === sender && row.payload.kind !== "retry") &&
      (sender !== "agent-hub" || !isAgentHubDraft(context))) {
      return afterRetryLookup(context, started, sender);
    }
    return startFailureDecision(context, started);
  });
  async function afterRetryLookup(context: MessageDispatchHookContext, started: number, sender: RecoverySender): Promise<MessageDispatchHookDecision> {
    const threadId = context.thread.id;
    const observations = verification[sender];
    const observation = observations.get(threadId) ?? { pending: 0 };
    const senderName = recoverySenderNames[sender];
    const waitForVerification = (sendAt: number) => ({
      action: "wait", reason: `Idle Compact is verifying the ${senderName} retry queue`, sendAt,
    } as const);
    observation.pending++;
    observations.set(threadId, observation);
    const booked = await retryBooked(threadId);
    observation.pending--;
    // A lifecycle reset can leave the thread back in error before this read finishes.
    // Recheck with a fresh context instead of voting on behalf of the earlier attempt.
    if (observations.get(threadId) !== observation) return waitForVerification(now() + RETRY_LOOKUP_MS);
    const eligible = config.enabled && hasFailureDecision(threadId);
    if (booked !== null || !eligible) {
      observation.warningAt = undefined;
      if (!observation.pending) observations.delete(threadId);
      return booked === false && eligible ? startFailureDecision(context, started) : decide(context);
    }

    const checkedAt = now();
    const warningAt = observation.warningAt;
    if (warningAt == null || checkedAt >= warningAt) {
      if (warningAt != null) bb.log.warn(`Compact ${threadId}: ${senderName} retry queue still unavailable; its message waits for verification`);
      observation.warningAt = checkedAt + VERIFY_WARN_MS;
    }
    return waitForVerification(checkedAt + VERIFY_DELAY_MS);
  }
  async function retryBooked(threadId: string, ids?: string[]): Promise<boolean | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, RETRY_LOOKUP_MS);
    });
    try {
      const booked = bb.sdk.threads.queuedMessages.list({ threadId, signal: controller.signal }).then(rows =>
        rows.some(row => row.threadId === threadId && row.payload.kind === "retry" && row.state !== "failed_exhausted" && row.waitingOn?.kind !== "superseded" && (ids === undefined || ids.includes(row.id))));
      return await Promise.race([booked, timeout]);
    } catch {
      return null;
    } finally { clearTimeout(timer); }
  }
  async function awaitRetryRelease(context: MessageDispatchHookContext, releasing: RetryRelease): Promise<MessageDispatchHookDecision> {
    const id = context.thread.id;
    const booked = await retryBooked(id, releasing.rows);
    // Core omits claimed rows and protects those rows from supersession. An absent row can also have been canceled.
    if (booked === false || !config.enabled || retryReleases.get(id) !== releasing || now() >= releasing.until) return decide(context);
    return { action: "wait", reason: "Idle Compact is letting the compacted retry run first", sendAt: Math.min(now() + VERIFY_DELAY_MS, releasing.until) };
  }
  function startFailureDecision(context: MessageDispatchHookContext, started: number) {
    if (!config.enabled) return decide(context);
    const mark = marking.get(context.thread.id);
    if (mark) return afterMarking(context, started, mark);
    return decideFailure(context, started);
  }
  async function afterMarking(context: MessageDispatchHookContext, started: number, mark: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), MARK_MS); });
    const marked = await Promise.race([mark.then(() => true), timeout]);
    clearTimeout(timer);
    if (marked) return decideFailure(context, started);
    bb.log.warn(`Compact ${context.thread.id}: failure marking has not finished after 2 s; skipping failure compaction for this dispatch`);
    return decide(context);
  }
  function decideFailure(context: MessageDispatchHookContext, started: number, checkedPoolQueue = false) {
    const { id } = context.thread;
    const remaining = CALL_MS - (now() - started);
    const mark = failed.get(id);
    // "off" covers the failure compaction too: it runs before a message.
    if (config.enabled && limit("metric", context.thread.projectId) !== "off" && remaining > 0 && mark && !queued.has(id) && !running.has(id) && !inflight.has(id)) {
      if (releaseAfterLimit.delete(id)) return { action: "proceed" } as const;
      if (mark.retryAt !== undefined && mark.retryAt > now()) return waitingForPool(mark.retryAt);
      const aged = mark.lastProviderAt !== undefined && now() - mark.lastProviderAt >= idleTiming(context.thread.providerId).delayMs;
      if (nearlyFull(mark.usedTokens, mark.contextWindow) || (aged && mark.usedTokens !== null && mark.usedTokens >= config.minTokens)) {
        // The ordinary queue can wake before a booked retry whose scheduled time is later than the pool reset.
        // Let core claim the retry first: a compaction on behalf of another row would supersede it.
        if (mark.retryAt !== undefined && !checkedPoolQueue && !context.queuedMessages.some(row => row.payload.kind === "retry")) {
          const claimUntil = mark.retryAt + HOLD_MS;
          if (now() < claimUntil) return awaitBookedPoolRetry(context, started, mark, claimUntil);
        }
        return compactFirst(context, remaining, mark);
      }
    }
    return decide(context);
  }
  async function awaitBookedPoolRetry(context: MessageDispatchHookContext, started: number, mark: FailureMark, claimUntil: number): Promise<MessageDispatchHookDecision> {
    const id = context.thread.id;
    const retryAt = mark.retryAt;
    const booked = await retryBooked(id);
    if (!config.enabled || queued.has(id) || running.has(id) || inflight.has(id)) return decide(context);
    const checking = "Idle Compact is checking the retry queue before compacting";
    if (failed.get(id) !== mark) {
      return hasFailureDecision(id) ? { action: "wait", reason: checking, sendAt: now() + RETRY_LOOKUP_MS } : decide(context);
    }
    if (mark.retryAt !== retryAt) return decideFailure(context, started);
    if (booked === false || now() >= claimUntil) return decideFailure(context, started, true);
    return { action: "wait", reason: booked ? "Idle Compact is waiting for the booked retry to compact the context" : checking,
      sendAt: Math.min(now() + VERIFY_DELAY_MS, claimUntil) };
  }
  function decide({ thread, queuedMessages }: MessageDispatchHookContext): MessageDispatchHookDecision {
    // A thread over its limit is compacted first; its message then runs on the compacted context. The settings are those
    // of now, as they may have changed while the thread was idle.
    const mark = beforeNext.get(thread.id);
    if (mark && (thread.status === "idle" || thread.status === "error")) {
      const metric = config.enabled ? due(thread.id) : null;
      if (metric && !queued.has(thread.id) && !running.has(thread.id)) {
        beforeNext.delete(thread.id);
        queued.add(thread.id);
        const size = metric === "tokens" ? `${mark.used} tokens > ${limit("thresholdTokens", mark.projectId)}` : `${(mark.used / mark.window! * 100).toFixed(1)}% of the window`;
        bb.log.info(`Compact ${thread.id}: ${size}; compacting before its next message`);
        void runQueued(thread.id, "threshold");
        return waiting;
      }
    }
    // holdUntil also covers a failure compaction from the hook's start, before dispatch() sets running.
    if (!queued.has(thread.id) && !running.has(thread.id) && !holdUntil.has(thread.id)) return { action: "proceed" };
    // The hold behind a failure compaction ends at its deadline, even if that compaction has not ended. Stopping it instead
    // would pause the thread's queue (bb records a manual stop), and bb ends a hung turn itself.
    const until = holdUntil.get(thread.id);
    if (until != null && now() >= until) {
      if (!expired.has(thread.id)) { expired.add(thread.id); bb.log.info(`Compact ${thread.id}: released what waited on its compaction after 5 min; the compaction has not ended`); }
      return { action: "proceed" };
    }
    // An idle thread whose compaction is still queued: the stop event came before the request was stored.
    if (queued.has(thread.id) && (thread.status === "idle" || thread.status === "error")) void runQueued(thread.id);
    const release = retryReleases.get(thread.id);
    const selectedRetry = release && queuedMessages.some(row => row.payload.kind === "retry" && release.rows.includes(row.id));
    return until != null ? waitForCompaction(until, selectedRetry === true) : waiting;
  }
  function waitForCompaction(until: number, selectedRetry: boolean): MessageDispatchHookDecision {
    return { ...waiting, sendAt: selectedRetry ? Math.min(until, now() + RETRY_RELEASE_RECHECK_MS) : until };
  }

  function waitingForPool(sendAt: number): MessageDispatchHookDecision {
    return { action: "wait", reason: "Idle Compact is waiting for an Account Pooler account to compact the context", sendAt };
  }
  async function rebookPoolCompaction(threadId: string, mark: FailureMark, retryAt: number | undefined) {
    if (retryAt === undefined || !Number.isFinite(retryAt) || retryAt <= Math.max(now(), mark.retryAt ?? 0) || failed.get(threadId) !== mark) return;
    try {
      await bb.storage.kv.set(FAILED + threadId, { ...mark, retryAt });
    } catch (error) {
      bb.log.warn(`Compact ${threadId}: pool reset could not be saved: ${message(error)}`);
      return;
    }
    if (failed.get(threadId) !== mark) return;
    mark.retryAt = retryAt;
    bb.log.info(`Compact ${threadId}: compaction rate limited by Account Pooler; its next message waits until ${new Date(retryAt).toISOString()}`);
    return retryAt;
  }

  // A failed thread is compacted before its next message, a retry or not. The compaction is dispatched inside the hook: bb
  // spares the rows claimed for this pass, but a compaction recorded once they are queued again supersedes a held retry for
  // good (bb's own compact-first relies on the same). So the hook awaits the call, up to CALL_MS. A slower acceptance can
  // drop the retry, a risk the owner accepted: nothing is re-sent (a cancel stands, nothing runs twice); checkHeld logs it.
  async function compactFirst({ thread, queuedMessages, initiator }: MessageDispatchHookContext, remaining: number, mark: FailureMark): Promise<MessageDispatchHookDecision> {
    const threadId = thread.id, until = now() + HOLD_MS;
    const retries = queuedMessages.filter(row => row.payload.kind === "retry").map(row => row.id);
    // A retry dispatched inline (bb's resume after a restart, `bb thread retry`) gets its row only when the hook answers.
    const rows: Held["rows"] | null = retries.length ? retries : !queuedMessages.length && initiator === "system" ? "inline" : null;
    const kind = rows ? "retry" : "message";
    const releasing = mark.retryAt !== undefined && retries.length ? { rows: retries, until, ready: false } : undefined;
    inflight.add(threadId); holdUntil.set(threadId, until);
    let answered = false, timer: ReturnType<typeof setTimeout> | undefined;
    const call = (async () => {
      let requested = false;
      try {
        try {
          await bb.storage.kv.set(OWN + threadId, until);
          if (rows) await bb.storage.kv.set(HELD + threadId, { rows, until });
          if (releasing) {
            retryReleases.set(threadId, releasing);
            await bb.storage.kv.set(RETRY_RELEASE + threadId, releasing);
          }
          requested = true;
          await dispatch(threadId, true);
        } catch (error) {
          const limited = requested && hasHttpStatus(error, 429);
          await bb.storage.kv.delete(OWN + threadId).catch(() => {}); await bb.storage.kv.delete(HELD + threadId).catch(() => {});
          if (releasing) await clearRetryRelease(threadId, releasing);
          const reset = limited && thread.providerId === "claude-code" ? poolReset(String(error)) : undefined;
          const rebooked = await rebookPoolCompaction(threadId, mark, reset);
          if (!rebooked && failed.get(threadId) === mark) {
            if (limited) {
              if (answered) releaseAfterLimit.add(threadId);
            } else await unmark(threadId).catch(cause => bb.log.warn(`Compact ${threadId}: failure mark not removed: ${message(cause)}`));
          }
          holdUntil.delete(threadId);
          const outcome = requested ? "compaction after its failure refused" : "could not prepare compaction after its failure";
          if (!rebooked) bb.log.warn(`Compact ${threadId}: ${outcome}: ${message(error)}; its ${kind} runs uncompacted`);
          if (answered) void bb.experimental_hooks.recheck("message.dispatch");
          return rebooked ?? false;
        }
        record({ threadId, trigger: "failure", usedTokensBefore: mark.usedTokens, contextWindow: mark.contextWindow });
        // The usage figure may still show the pre-compaction size until the next turn.
        if (mark.usedTokens != null) await bb.storage.kv.set(COMPACTED + threadId, mark.usedTokens).catch(() => {});
        bb.log.info(`Compact ${threadId}: compaction after its failure accepted; its ${kind} waits until it ends, at most 5 min`);
        // The hook has answered: the held rows were queued again (an inline retry got its row), and this is the moment of a drop.
        if (rows && answered) await checkHeld(threadId, rows);
        return true;
      } finally { release(threadId); }
    })();
    const slow = new Promise<"slow">(resolve => { timer = setTimeout(() => { answered = true; resolve("slow"); }, remaining); });
    const outcome = await Promise.race([call, slow]);
    clearTimeout(timer);
    if (outcome === "slow") { bb.log.info(`Compact ${threadId}: the compact call has not returned after 9.5 s; its ${kind} waits for it`); return waitForCompaction(until, releasing !== undefined); }
    answered = true;
    if (typeof outcome === "number") return waitingForPool(outcome);
    if (!outcome) return { action: "proceed" };
    // Core spares claimed retry rows and the queue list omits them. An inline retry has no row yet.
    if (rows) void bb.storage.kv.delete(HELD + threadId).catch(error => bb.log.warn(`Compact ${threadId}: held retry record not removed: ${message(error)}`));
    // The compaction stop may already have rebooked it while the SDK call was pending.
    if (!running.has(threadId) && failed.get(threadId) === mark && mark.retryAt !== undefined && mark.retryAt > now()) return waitingForPool(mark.retryAt);
    return waitForCompaction(until, releasing !== undefined);
  }

  // Reads the queue once and logs each held retry that is gone or superseded. It changes nothing in the queue.
  async function checkHeld(threadId: string, rows: Held["rows"]) {
    try {
      const queue = await bb.sdk.threads.queuedMessages.list({ threadId });
      const live = (row: (typeof queue)[number]) => row.waitingOn?.kind !== "superseded";
      const lost = rows === "inline"
        ? queue.some(row => row.payload.kind === "retry" && live(row)) ? [] : [["inline", "gone"]]
        : rows.flatMap(id => { const row = queue.find(item => item.id === id); return !row ? [[id, "gone"]] : live(row) ? [] : [[id, "superseded"]]; });
      for (const [id, how] of lost) bb.log.warn(`Compact ${threadId}: its held retry ${id} is ${how} after its compaction was accepted; the thread may not resume on its own`);
    } catch (error) { bb.log.warn(`Compact ${threadId}: its held retry could not be checked: ${message(error)}`); }
    await bb.storage.kv.delete(HELD + threadId).catch(error => bb.log.warn(`Compact ${threadId}: held retry record not removed: ${message(error)}`));
  }
  // A HELD key a previous instance left: its compact call may still be accepted, so the hold stays until this compaction's
  // end or its deadline, and the check runs before the release. Every caller awaits the same check.
  const settle = (threadId: string) => {
    const left = restored.get(threadId);
    if (!left) return Promise.resolve();
    let check = checks.get(threadId);
    if (!check) { check = checkHeld(threadId, left.rows).finally(() => { restored.delete(threadId); checks.delete(threadId); }); checks.set(threadId, check); }
    return check;
  };

  const forgetContext = (threadId: string) => bb.storage.kv.delete(CONTEXT + threadId).catch(error => bb.log.warn(`Compact ${threadId}: old context reading not removed: ${message(error)}`));
  async function rememberContext(threadId: string, reading: ContextReading, live: () => boolean) {
    try {
      const recent = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1", signal: AbortSignal.timeout(RETRY_LOOKUP_MS),
        types: ["turn/input/accepted", "thread/compacted", "thread/context/cleared"] });
      if (!live()) return;
      if (recent[0]?.type === "thread/compacted" || recent[0]?.type === "thread/context/cleared") await bb.storage.kv.delete(CONTEXT + threadId);
      else await bb.storage.kv.set(CONTEXT + threadId, reading);
    } catch (error) { bb.log.warn(`Compact ${threadId}: context reading not saved: ${message(error)}`); }
  }
  async function recentFailureHistory(threadId: string) {
    const signal = AbortSignal.timeout(RETRY_LOOKUP_MS);
    const base = { threadId, order: "desc" as const, signal };
    function readFailed(error: unknown) {
      bb.log.warn(`Compact ${threadId}: could not read recent provider activity: ${message(error)}`);
      return undefined;
    }
    const [events, invalidations, usage] = await Promise.all([
      bb.sdk.threads.events.list({ ...base, limit: "100", types: ["client/turn/requested", "turn/input/accepted", "turn/completed", "provider/error", "thread/compacted"] }).catch(readFailed),
      bb.sdk.threads.events.list({ ...base, limit: "1", types: ["thread/compacted", "thread/context/cleared"] }).catch(readFailed),
      bb.sdk.threads.events.list({ ...base, limit: "16", types: ["thread/contextWindowUsage/updated"] }).catch(readFailed),
    ]);
    const invalidation = invalidations?.[0];
    let context: ContextReading | undefined, lastProviderAt: number | undefined, lastOrdinaryAt: number | undefined;
    for (const event of usage ?? []) {
      if (event.type !== "thread/contextWindowUsage/updated" || (invalidation && event.seq <= invalidation.seq)) continue;
      context = observedContext(event.createdAt, event.data.contextWindowUsage);
      if (context) break;
    }
    for (const turn of recentTurns(events ?? [])) {
      if (signal.aborted) break;
      if (turn.compact) {
        if (turn.compacted) lastProviderAt ??= turn.stop.at;
        continue;
      }
      const evidence = await bb.sdk.threads.events.list({ ...base, afterSeq: String(turn.start), beforeSeq: String(turn.stop.sequence),
        limit: "40", types: ["item/completed", "thread/tokenUsage/updated"] }).catch(readFailed);
      if (!evidence) break;
      const reached = evidence.some(event => {
        if (event.scope.kind !== "turn" || event.scope.turnId !== turn.turnId) return false;
        if (event.type === "thread/tokenUsage/updated") return event.data.tokenUsage.last.totalTokens > 0;
        return turn.stop.completed && event.type === "item/completed" && event.data.item.type === "agentMessage" &&
          event.data.item.text.trim() && !/^(?:API Error\b|Error during compaction\b)/i.test(event.data.item.text.trimStart());
      });
      if (reached) { lastOrdinaryAt = turn.stop.at; lastProviderAt ??= lastOrdinaryAt; break; }
    }
    return { context: invalidations === undefined ? undefined : context, lastProviderAt, lastOrdinaryAt,
      invalidatedAt: invalidation?.createdAt, checkedContextHistory: invalidations !== undefined };
  }
  // Retain a large failed thread's mark while it ages. Dispatch checks both limits on the next eligible turn.
  async function markFailed(threadId: string, live: () => boolean) {
    const skip = (why: string) => bb.log.info(`Compact ${threadId}: failed; skipped: ${why}`);
    if (!config.enabled) return skip("turned off");
    if (await bb.storage.kv.get(KEEP + threadId)) return skip("keeps its full context");
    const previous = failed.get(threadId), at = now();
    const [timeline, observed, history] = await Promise.all([
      bb.sdk.threads.timeline({ threadId }).catch(() => null),
      bb.storage.kv.get<ContextReading>(CONTEXT + threadId).catch(() => null),
      recentFailureHistory(threadId),
    ]);
    if (!live()) return;
    if (!config.enabled) return skip("turned off");
    const invalidatedAt = history.invalidatedAt ?? -Infinity;
    const remembered = previous?.contextAt !== undefined && previous.usedTokens !== null
      ? { at: previous.contextAt, usedTokens: previous.usedTokens, contextWindow: previous.contextWindow }
      : undefined;
    // The timeline can still project the old size across a context reset. Require a later
    // usage event or ordinary provider turn before trusting a fresh snapshot of that projection.
    const current = observedContext(at, timeline?.contextWindowUsage);
    const direct = invalidatedAt === -Infinity || (history.lastOrdinaryAt ?? -Infinity) > invalidatedAt ? current : undefined;
    const context = direct ?? (history.checkedContextHistory ? [history.context, observed, remembered]
      .filter((reading): reading is ContextReading => reading != null && (reading === history.context || reading.at > invalidatedAt))
      .sort((a, b) => b.at - a.at)[0] : undefined);
    if (observed && observed.at <= invalidatedAt) await forgetContext(threadId);
    if (!live()) return;
    const used = context?.usedTokens ?? null, window = context?.contextWindow ?? null;
    if (used !== null && used < config.minTokens && !nearlyFull(used, window)) {
      if (previous) await unmark(threadId);
      return skip(`${used} tokens, below ${config.minTokens}`);
    }
    const anchor = Math.max(history?.lastProviderAt ?? -Infinity, previous?.lastProviderAt ?? -Infinity);
    const lastProviderAt = Number.isFinite(anchor) && anchor <= at ? anchor : undefined;
    const mark: FailureMark = { at, usedTokens: used, contextWindow: window, ...(context && { contextAt: context.at }), ...(lastProviderAt !== undefined && { lastProviderAt }) };
    failed.set(threadId, mark);
    await bb.storage.kv.set(FAILED + threadId, mark);
    if (live()) bb.log.info(`Compact ${threadId}: failed; checking idle age and context before its next message (${used ?? "unknown"} tokens)`);
  }
  const unmark = async (threadId: string) => { marking.delete(threadId); releaseAfterLimit.delete(threadId); failed.delete(threadId); await bb.storage.kv.delete(FAILED + threadId); };

  // The header button: any provider, regardless of the settings, size and keep. The server still refuses a thread that is
  // not idle or errored. OWN makes the stop ending this compaction turn start no checks, as for the plugin's own.
  // A threshold compaction (one the dispatch hook started) still follows the settings, keep and limit up to the call, as
  // attempt() does; it returns the reason when it skips.
  async function manual(threadId: string, trigger: Compaction["trigger"] = "manual"): Promise<string | undefined> {
    if (inflight.has(threadId)) throw new Error("An earlier compaction of this thread has not finished; wait until compactState.running is false and call again, or call compact with queue: true to compact it at its next stop even if the earlier check skips");
    inflight.add(threadId);
    try {
      // usedTokensBefore is null when bb does not know the context size.
      const [timeline, thread] = await Promise.all([bb.sdk.threads.timeline({ threadId }), trigger === "threshold" ? bb.sdk.threads.get({ threadId }) : null]);
      const { usedTokens: used, modelContextWindow: window } = timeline.contextWindowUsage ?? {};
      await bb.storage.kv.set(OWN + threadId, true);
      const due = () => config.enabled && thread && used != null ? fired(used, window ?? null, thread.projectId) : null;
      if (trigger === "threshold" && (!due() || await bb.storage.kv.get(KEEP + threadId) || !due())) {
        await bb.storage.kv.delete(OWN + threadId);
        return "skipped: kept, turned off or below the limit since it stopped";
      }
      const metric = due();
      try { await dispatch(threadId); } catch (error) { await bb.storage.kv.delete(OWN + threadId); throw error; }
      record({ threadId, trigger, usedTokensBefore: used ?? null, contextWindow: window ?? null, ...(metric && { metric }) });
      // The usage figure may still show the pre-compaction size until the next turn.
      if (used != null) await bb.storage.kv.set(COMPACTED + threadId, used);
    } finally { release(threadId); }
    bb.log.info(`Compact ${threadId}: ${trigger === "manual" ? "compacted from the thread header" : "compacted before its next message"}`);
  }

  const atStop = async (threadId: string, period: number, timing: ReturnType<typeof idleTiming>) => {
    await attempt(threadId, now(), () => periods.get(threadId) === period, timing, true).then(result => bb.log.info(`Compact ${threadId}: ${result}`), error => bb.log.warn(`Compact ${threadId} failed: ${message(error)}`));
  };

  // The stop that ends this plugin's own compaction turn: consume the marker and start nothing.
  // A compaction turn's stop (or archive) releases the messages the dispatch hook kept waiting behind it.
  const stopped = (threadId: string) => { holdUntil.delete(threadId); expired.delete(threadId); if (running.delete(threadId)) void bb.experimental_hooks.recheck("message.dispatch"); };
  // Claude Code can finish /compact as completed while reporting a provider error in its output.
  // Match that text to a request in the owned turn. The contextCompaction item alone also appears on error.
  async function completedPoolReset(threadId: string, startedAt: number, lastAssistantText: string | null) {
    const text = lastAssistantText?.trim();
    if (!text || !CLAUDE_COMPACT_LIMIT.test(text)) return;
    const reset = poolReset(text);
    if (reset === undefined) return;
    try {
      const events = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "20", signal: AbortSignal.timeout(RETRY_LOOKUP_MS),
        types: ["client/turn/requested", "turn/completed", "thread/compacted", "item/completed"] });
      const stopIndex = events.findIndex(event => event.type === "turn/completed");
      const stop = events[stopIndex];
      if (stop?.type !== "turn/completed" || stop.data.status !== "completed" || stop.createdAt < startedAt) return;
      let matchedError = false;
      for (const event of events.slice(stopIndex + 1)) {
        if (event.createdAt < startedAt || event.type === "thread/compacted" || event.type === "turn/completed") return;
        if (event.type === "item/completed" && event.data.item.type === "agentMessage" && event.data.item.text.trim() === text) matchedError = true;
        if (event.type === "client/turn/requested") {
          const [input] = event.data.input;
          return matchedError && event.data.input.length === 1 && input?.type === "text" && input.text === "/compact" ? reset : undefined;
        }
      }
    } catch (error) {
      bb.log.warn(`Compact ${threadId}: could not confirm the pool reset for its compaction turn: ${message(error)}`);
    }
  }
  const ownTurnEnded = async (threadId: string, providerId: string, stop: { error: string | null } | { lastAssistantText: string | null }) => {
    try {
      if (restored.has(threadId)) await settle(threadId);
      const own = await bb.storage.kv.get<number | boolean>(OWN + threadId);
      if (!own) return false;
      const mark = failed.get(threadId);
      const limited = "error" in stop && isLimitFailure(stop.error);
      let rebooked = false;
      if (typeof own === "number" && mark) {
        if (providerId === "claude-code") {
          const reset = "error" in stop
            ? limited && stop.error ? poolReset(stop.error) : undefined
            : await completedPoolReset(threadId, own - HOLD_MS, stop.lastAssistantText);
          rebooked = (await rebookPoolCompaction(threadId, mark, reset)) !== undefined;
        }
      }
      const releasing = retryReleases.get(threadId);
      if (releasing) {
        if (rebooked) await clearRetryRelease(threadId, releasing);
        else if (!releasing.ready) {
          releasing.ready = true;
          releasing.until = now() + HOLD_MS;
          await bb.storage.kv.set(RETRY_RELEASE + threadId, releasing).catch(error => bb.log.warn(`Compact ${threadId}: retry release hold not saved: ${message(error)}`));
        }
      }
      // Persist the handoff to the queued retry before clearing the compaction requirement.
      if (typeof own === "number" && mark && !rebooked && failed.get(threadId) === mark) {
        if (limited) releaseAfterLimit.add(threadId);
        else await unmark(threadId).catch(error => bb.log.warn(`Compact ${threadId}: failure mark not removed: ${message(error)}`));
      }
      await bb.storage.kv.delete(OWN + threadId);
      if (!rebooked) bb.log.info(`Compact ${threadId}: ${"error" in stop ? "its compaction turn failed; releasing what waited on it" : "its compaction turn ended; no check until the next turn"}`);
      return true;
    } finally { stopped(threadId); }
  };
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    const id = thread.id;
    resetVerification(id);
    const since = now(), period = ++generation;
    periods.set(id, period);
    const mark = failed.get(id);
    const finishing = Promise.resolve().then(async () => {
      // A request still queued after this plugin's own compaction turn runs now.
      if (await ownTurnEnded(id, thread.providerId, { lastAssistantText }) || queued.has(id)) { periods.delete(id); return void runQueued(id); }
      if (mark && failed.get(id) === mark) {
        const history = await recentFailureHistory(id);
        if (failed.get(id) === mark && history?.lastProviderAt !== undefined && history.lastProviderAt >= mark.at) await unmark(id);
      }
      if (periods.get(id) !== period) return;
      const timing = idleTiming(thread.providerId);
      void atStop(id, period, timing);
      await bb.storage.kv.set(IDLE + id, since);
      await schedule(id, since, period, timing);
    }).catch(error => bb.log.warn(`Compact ${id}: idle handling failed: ${message(error)}`)).finally(() => {
      if (marking.get(id) === finishing) marking.delete(id);
    });
    // A warm failure may have been followed by a real provider turn. Recheck that mark before the next dispatch.
    if (mark && !running.has(id)) marking.set(id, finishing);
    return finishing;
  });
  bb.events.on("thread.active", async ({ thread }) => {
    resetVerification(thread.id);
    releaseAfterLimit.delete(thread.id);
    if (!running.has(thread.id) && !holdUntil.has(thread.id)) await clearRetryRelease(thread.id);
    await cancel(thread.id, "became active");
  });
  for (const event of ["thread.archived", "thread.deleted"] as const) bb.events.on(event, async ({ thread }) => {
    resetVerification(thread.id);
    stopped(thread.id);
    await unmark(thread.id);
    await clearRetryRelease(thread.id);
    await bb.storage.kv.delete(CONTEXT + thread.id);
    await unqueue(thread.id);
    await cancel(thread.id, event === "thread.archived" ? "archived" : "deleted");
  });
  // A failed thread gets no idle timer. Nothing is compacted at the failure itself: during an outage that compaction fails
  // too, and it would supersede the retry that resumes the thread. It is marked for compaction before its next message.
  bb.events.on("thread.failed", ({ thread: { id, providerId }, error }) => {
    // Register the work before any async read so a dispatch during failure handling can see it.
    const live = () => marking.get(id) === mark;
    const mark = Promise.resolve().then(async () => {
      await cancel(id, "failed");
      // Run a queued compaction at the stop so the next message is released when that turn ends.
      if (await ownTurnEnded(id, providerId, { error })) return void runQueued(id);
      releaseAfterLimit.delete(id);
      if (queued.has(id)) return void runQueued(id);
      if (live()) await markFailed(id, live);
    }).catch(error => {
      bb.log.warn(`Compact ${id}: failure marking did not finish: ${message(error)}`);
    }).finally(() => {
      if (live()) marking.delete(id);
    });
    marking.set(id, mark);
    return mark;
  });

  // Restore numeric idle timestamps with the thread's current provider policy.
  await Promise.all((await bb.storage.kv.list(IDLE)).map(async key => {
    const threadId = key.slice(IDLE.length);
    if (periods.has(threadId)) return;
    const period = ++generation;
    periods.set(threadId, period);
    const since = await bb.storage.kv.get<number>(key);
    const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
      if (hasHttpStatus(error, 404)) return null;
      bb.log.warn(`Idle compact ${threadId}: could not restore its idle timer: ${message(error)}`);
      return undefined;
    });
    if (periods.get(threadId) !== period) return;
    if (typeof since !== "number" || thread?.status !== "idle" || thread.archivedAt) {
      periods.delete(threadId);
      if (thread !== undefined) await bb.storage.kv.delete(key);
      return;
    }
    await schedule(threadId, since, period, idleTiming(thread.providerId));
  }));
  // Queued requests survive a restart; one whose thread stopped meanwhile runs now. The recheck releases messages a previous
  // instance kept waiting behind a compaction whose end this one never sees.
  // A compaction a previous instance dispatched may still be running: its thread's next turn keeps waiting until its stop.
  // A failure compaction's OWN value is its hold's deadline.
  for (const key of await bb.storage.kv.list(OWN)) {
    const thread = await bb.sdk.threads.get({ threadId: key.slice(OWN.length) }).catch(() => null);
    if (thread?.status !== "active") continue;
    running.add(thread.id);
    const until = await bb.storage.kv.get<number | boolean>(key);
    if (typeof until === "number") holdUntil.set(thread.id, until);
  }
  for (const key of await bb.storage.kv.list(FAILED)) {
    const threadId = key.slice(FAILED.length), thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    const mark = await bb.storage.kv.get<FailureMark>(key);
    if (!thread || thread.archivedAt || !mark) await bb.storage.kv.delete(key);
    else {
      if (!Number.isFinite(mark.retryAt)) delete mark.retryAt;
      if (mark.lastProviderAt !== undefined && (!Number.isFinite(mark.lastProviderAt) || mark.lastProviderAt > now())) delete mark.lastProviderAt;
      failed.set(threadId, mark);
    }
  }
  for (const key of await bb.storage.kv.list(RETRY_RELEASE)) {
    const id = key.slice(RETRY_RELEASE.length);
    const release = await bb.storage.kv.get<RetryRelease>(key);
    const thread = await bb.sdk.threads.get({ threadId: id }).catch(() => null);
    if (release && release.until > now() && thread && !thread.archivedAt && (release.ready ? thread.status !== "active" : running.has(id))) retryReleases.set(id, release);
    else await bb.storage.kv.delete(key);
  }
  // A hold whose compact call a previous instance never saw settle; see settle(). Loaded before the recheck below, which
  // must not release it.
  for (const key of await bb.storage.kv.list(HELD)) {
    const threadId = key.slice(HELD.length), held = await bb.storage.kv.get<Held>(key);
    if (!held) continue;
    restored.set(threadId, held);
    heldTimers.push(setTimeout(() => void settle(threadId).then(() => bb.experimental_hooks.recheck("message.dispatch")), Math.max(0, held.until - now())));
  }
  for (const key of await bb.storage.kv.list(QUEUED)) queued.add(key.slice(QUEUED.length));
  for (const threadId of queued) {
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    // A key still stored was never dispatched (dispatch deletes it first) or was refused.
    if (!thread || thread.archivedAt) await unqueue(threadId);
    else if (thread.status === "idle" || thread.status === "error") void runQueued(threadId);
  }
  await bb.experimental_hooks.recheck("message.dispatch");
  // The instance that carried the settings over still declares the old ones; a reload takes them off the page.
  const reload = carryOver ? setTimeout(() => void bb.sdk.plugins.reload({ pluginId: bb.pluginId }).catch(error => bb.log.warn(`Old settings stay on the page until the next load: ${message(error)}`)), RELOAD_MS) : undefined;
  bb.onDispose(() => { clearTimeout(reload); periods.clear(); beforeNext.clear(); for (const { timer } of timers.values()) clearTimeout(timer); for (const timer of heldTimers) clearTimeout(timer); timers.clear(); });

  const usage = "Usage:\n  bb idle-compact status [--json]\n  bb idle-compact keep [thread-id]\n  bb idle-compact release [thread-id]\n  bb idle-compact config get [metric|thresholdTokens|thresholdPercent] [--project <id>]\n  bb idle-compact config set <metric|thresholdTokens|thresholdPercent> <value|default> [--project <id>]";
  const expected: Record<LimitKey, string> = { metric: "percent, tokens, off", thresholdTokens: "a whole number of tokens above 0", thresholdPercent: "a whole number from 1 to 100" };
  // The `config get|set` command: the common limit, or with --project that project's own.
  async function configure(args: string[], json: boolean) {
    const at = args.indexOf("--project"), project = at < 0 ? undefined : args[at + 1];
    const [action, name, raw, ...extra] = at < 0 ? args : args.filter((_, i) => i !== at && i !== at + 1);
    const key = limitKey.safeParse(name);
    if ((at >= 0 && !project) || extra.length || (name !== undefined && !key.success) || !(action === "get" ? raw === undefined : action === "set" && key.success && raw !== undefined)) return { exitCode: 1, stderr: usage };
    try {
      let values: LimitValues;
      if (action === "get") values = limitValues(project, key.data);
      else {
        const parsed = rpcContract["config.set"].input.safeParse({ projectId: project, key: key.data, value: raw === "default" ? null : key.data === "metric" ? raw : Number(raw) });
        if (!parsed.success) return { exitCode: 1, stderr: `${name}: expected ${expected[key.data!]} or default` };
        values = await setLimit(project, parsed.data.key, parsed.data.value);
      }
      return { exitCode: 0, stdout: json ? JSON.stringify(values) : Object.entries(values).map(([field, value]) => `${field}: ${value ?? "default"}`).join("\n") };
    } catch (error) { return { exitCode: 1, stderr: `${project ?? name}: ${message(error)}` }; }
  }
  let keeping: Promise<unknown> = Promise.resolve();
  bb.cli.register({
    name: "idle-compact",
    summary: "Compact idle threads on supported providers and full or failed threads before their next message",
    commands: [
      { name: "config", summary: "Show or set the limit before a thread's next message, common or per project", usage: "bb idle-compact config get [<key>] | set <key> <value|default> [--project <id>]" },
      { name: "status", summary: "Show settings, pending compactions and kept threads", usage: "bb idle-compact status [--json]" },
      { name: "keep", summary: "Exempt a thread from automatic compaction (Compact buttons and bb thread compact still work)", usage: "bb idle-compact keep [thread-id]" },
      { name: "release", summary: "Undo keep. A keep set from a thread is released only from that thread or a terminal; one set from a terminal or before 0.5.2, from anywhere", usage: "bb idle-compact release [thread-id]" },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json"), [command, ...rest] = argv.filter(arg => arg !== "--json");
      if (command === "config") return configure(rest, json);
      if (command === "status") {
        const pending = Object.fromEntries([...timers].map(([threadId, { dueAt }]) => [threadId, new Date(dueAt).toISOString()]));
        const kept = (await bb.storage.kv.list(KEEP)).map(key => key.slice(KEEP.length));
        const value = { enabled: config.enabled, idleMinutes: IDLE_MS / 60_000, minTokens: config.minTokens, metric: limit("metric"), thresholdTokens: limit("thresholdTokens"), thresholdPercent: limit("thresholdPercent"), pending, beforeNextMessage: [...beforeNext.keys()].filter(due), failedBeforeNextMessage: [...failed.keys()], kept };
        const from = value.metric === "off" ? "off" : `${value.metric === "tokens" ? `more than ${value.thresholdTokens} tokens or ${SAFETY_PERCENT}` : value.thresholdPercent}% of the window, before its next message`;
        return { exitCode: 0, stdout: json ? JSON.stringify(value) : [`enabled: ${value.enabled}`, `compacts after: ${CODEX_IDLE_MS / 60_000} min idle for Codex, ${value.idleMinutes} min for other providers, ${value.minTokens} tokens or more, or ${SAFETY_PERCENT}% of the window`, `compacts a full thread from: ${from}`, `pending: ${Object.entries(pending).map(([id, at]) => `${id} at ${at}`).join(", ") || "none"}`, `before next message: ${value.beforeNextMessage.join(", ") || "none"}`, `after a failure, before next message: ${value.failedBeforeNextMessage.join(", ") || "none"}`, `kept (no automatic compaction): ${kept.join(", ") || "none"}`].join("\n") };
      }
      if (command === "keep" || command === "release") {
        // Serialized, so two concurrent keeps cannot both read an empty key and each record itself.
        const turn = keeping.then(async () => {
          const threadId = rest[0] ?? ctx.threadId;
          if (!threadId || rest.length > 1) return { exitCode: 1, stderr: usage };
          try { await bb.sdk.threads.get({ threadId }); } catch (error) { return { exitCode: 1, stderr: `${threadId}: ${message(error)}. Pass an existing thread id (for example thr_example), or none inside a thread to mean that thread.\n${usage}` }; }
          // A keep records the thread that set it (true when set outside a thread); only that thread or a terminal releases it.
          // shortcut: guards against an accidental release, not a deliberate one: a caller that clears BB_THREAD_ID looks like a terminal.
          const by = await bb.storage.kv.get<string | true>(KEEP + threadId);
          if (command === "release" && typeof by === "string" && ctx.threadId && ctx.threadId !== by) return { exitCode: 1, stderr: `${threadId}: kept by thread ${by}. Release it from that thread, or ask the owner to run \`bb idle-compact release ${threadId}\` in a terminal.` };
          if (command === "keep") { await unmark(threadId); await clearRetryRelease(threadId); beforeNext.delete(threadId); periods.delete(threadId); clearIdleTimer(threadId); if (!by) await bb.storage.kv.set(KEEP + threadId, ctx.threadId ?? true); } else await bb.storage.kv.delete(KEEP + threadId);
          return { exitCode: 0, stdout: json ? JSON.stringify({ threadId, keep: command === "keep" }) : `${threadId}: ${command === "keep" ? "exempt from automatic compaction" : "automatic compaction may reach it again"}` };
        });
        keeping = turn.catch(() => {});
        return turn;
      }
      if (command && command !== "help" && command !== "--help") return { exitCode: 1, stderr: usage };
      return { exitCode: 0, stdout: usage };
    },
  });
}
