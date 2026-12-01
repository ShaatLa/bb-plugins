// Idle Compact checks large contexts after a provider-specific idle interval. A thread near its context
// limit is also checked before its next message. A failed thread's first eligible dispatch runs the
// failure compaction policy (see compactFirst).
import { defineRpcContract, type BbPluginApi, type MessageDispatchHookContext, type MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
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
const VERIFY_DELAY_MS = 60_000;
const VERIFY_WARN_MS = 5 * 60_000;
const recoverySenderNames = { "work-board": "Work Board", "agent-hub": "Agent Hub", slots: "Slots" } as const;
type RecoverySender = keyof typeof recoverySenderNames;
// The longest a failed thread's next message waits for its compaction: the longest seen took 228 s.
export const HOLD_MS = 5 * 60_000;

// A read-only log of the compactions this plugin dispatched, for other plugins (Tokenomos) through bb.sdk.plugins.callRpc,
// including those the user started with the thread header's Compact button (`compact`, trigger "manual").
// An entry's id is its storage key without the prefix: <ordering key>:<at>:<thread>, both times zero-padded ms, so ids sort
// in log order and stay stable across reloads.
export type Compaction = { id: string; threadId: string; at: number; trigger: "idle" | "threshold" | "manual" | "failure"; usedTokensBefore: number | null; contextWindow: number | null };
export const rpcContract = defineRpcContract({
  "compactions.list": {
    input: z.object({ since: z.number().int().nonnegative().optional(), after: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }).strict(),
    output: z.custom<{ items: Compaction[]; nextCursor?: string }>(),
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
const IDLE = "idle:", KEEP = "keep:", COMPACTED = "compacted:", OWN = "own:";
// QUEUED: a compaction requested during a turn, not dispatched yet.
const QUEUED = "queued:";
// FAILED: a failed thread, compacted before its next message. HELD: the retry rows held behind that compaction, until a
// check has seen whether the compaction dropped them (see compactFirst).
const FAILED = "failed:", HELD = "held:";
type Held = { rows: string[] | "inline"; until: number };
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
function isLimitFailure(error: string | null) {
  // bb appends the latest provider error's structured facts to the thread.failed summary.
  const facts = error?.match(/\(([^()]*)\)\s*$/)?.[1]?.split(", ");
  return facts?.[0] === "rate-limit" || facts?.includes("HTTP 429") === true;
}

export default async function plugin(bb: BbPluginApi, now: () => number = Date.now) {
  const settings = bb.settings.define({
    enabled: { type: "boolean", label: "Compact idle threads", description: "Compact idle threads after 25 minutes for Codex or 50 minutes for other providers, and compact nearly full or failed threads before their next message.", default: true },
    minTokens: { type: "number", label: "Minimum context, tokens", description: "Minimum context for idle and failure compaction, unless the thread reaches the window share.", default: 100_000 },
    thresholdPercent: { type: "select", label: "Compact a full thread when context usage reaches", description: "Share of the model's context window at which the thread compacts before its next message or at its provider's idle deadline.", options: ["off", "70", "75", "80", "85", "90", "95"], default: "80" },
  });
  let config = await settings.get();
  settings.onChange(next => { config = next; });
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
  // Idle threads found at or past the share when they stopped, with that share: compacted before their next message.
  // shortcut: kept in memory; after a plugin restart such a thread gets only the scheduled idle check.
  const beforeNext = new Map<string, number>();
  // shortcut: a message arriving while the stop check is still reading the usage (well under a second) runs on the full
  // context. Holding it until the check decided (0.5.0) kept a live message waiting ~30 s; do not hold on the check.
  // taken: queued requests a pending dispatch took; a cancel removes them, so a refused call does not bring them back.
  const taken = new Set<string>();
  // pending: a compact call has not returned yet. Unlike running, a stop that arrives first does not clear it.
  const pending = new Set<string>();
  // failed mirrors the FAILED keys. holdUntil: the deadline of the hold behind a failure compaction, past which the hook lets
  // the message go (expired: its timeout is logged). restored: HELD keys a previous instance left, checked once (checks).
  const failed = new Map<string, { usedTokens: number | null; contextWindow: number | null }>();
  const marking = new Map<string, Promise<void>>();
  const hasFailureDecision = (threadId: string) => failed.has(threadId) || marking.has(threadId);
  const releaseAfterLimit = new Set<string>();
  const verification = {
    "work-board": new Map<string, Verification>(),
    "agent-hub": new Map<string, Verification>(),
    slots: new Map<string, Verification>(),
  };
  const resetVerification = (threadId: string) => {
    for (const observations of Object.values(verification)) observations.delete(threadId);
  };
  const holdUntil = new Map<string, number>(), expired = new Set<string>();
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
    if (beforeNext.delete(threadId)) bb.log.info(`Compact ${threadId}: compaction before its next message dropped, thread ${why}`);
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

  // `full` marks a thread over the window share for compaction before its next message.
  // The scheduled idle check can also compact based on the minimum context size.
  async function attempt(threadId: string, since: number, live: () => boolean, timing: ReturnType<typeof idleTiming>, full = false): Promise<string> {
    // The window share once read; stale() re-evaluates it against the current setting, which may change mid-check.
    let share: number | null = null;
    const below = () => full && share != null && !(share >= Number(config.thresholdPercent));
    const stale = () => !live() ? "skipped: thread left idle during the check" : !config.enabled || (full && config.thresholdPercent === "off") ? "skipped: turned off" : below() ? `skipped: ${share!.toFixed(1)}% of the window, below ${config.thresholdPercent}%` : !full && now() - since > timing.latestMs ? `skipped: idle ${Math.round((now() - since) / 60_000)} min, past the idle compaction deadline` : null;
    if (!config.enabled) return "skipped: turned off";
    // A sleeping machine may fire the timer after the compaction deadline.
    if (stale()) return stale()!;
    if (inflight.has(threadId)) return "skipped: an earlier compaction has not finished";
    if (await bb.storage.kv.get(KEEP + threadId)) return "skipped: keeps its full context";
    const thread = await bb.sdk.threads.get({ threadId });
    if (thread.status !== "idle" || thread.archivedAt) return `skipped: thread is ${thread.archivedAt ? "archived" : thread.status}`;
    const { usedTokens: used, modelContextWindow: window } = (await bb.sdk.threads.timeline({ threadId })).contextWindowUsage ?? {};
    if (used == null) return "skipped: context size unknown";
    share = window ? used / window * 100 : null;
    const percent = share == null ? "?" : share.toFixed(1);
    if (full && share == null) return "skipped: context window size unknown";
    if (below()) return stale()!;
    // A thread that reaches the window share is also eligible at its idle check.
    const over = !full && share != null && config.thresholdPercent !== "off" && share >= Number(config.thresholdPercent);
    if (!full && !over && used < config.minTokens) return `skipped: ${used} tokens, below ${config.minTokens}`;
    // The usage figure may still show the pre-compaction size until the next turn.
    if (await bb.storage.kv.get<number>(COMPACTED + threadId) === used) return "skipped: no turn since the last compaction";
    if (stale()) return stale()!;
    if (full) { beforeNext.set(threadId, share!); return `${used} tokens at ${percent}% of the window; compacting before its next message, or after ${timing.delayMs / 60_000} min idle`; }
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
    const sender = queuedMessages.length ? queuedMessages[0].originPluginId : originPluginId;
    if (thread.status === "error" && hasFailureDecision(thread.id) &&
      (sender === "work-board" || sender === "agent-hub" || sender === "slots") &&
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
  async function retryBooked(threadId: string): Promise<boolean | null> {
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
        rows.some(row => row.threadId === threadId && row.payload.kind === "retry" && row.state !== "failed_exhausted" && row.waitingOn?.kind !== "superseded"));
      return await Promise.race([booked, timeout]);
    } catch {
      return null;
    } finally { clearTimeout(timer); }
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
  function decideFailure(context: MessageDispatchHookContext, started: number) {
    const { id } = context.thread;
    const remaining = CALL_MS - (now() - started);
    if (config.enabled && remaining > 0 && failed.has(id) && !queued.has(id) && !running.has(id) && !inflight.has(id)) {
      if (releaseAfterLimit.delete(id)) return { action: "proceed" } as const;
      return compactFirst(context, remaining);
    }
    return decide(context);
  }
  function decide({ thread }: MessageDispatchHookContext): MessageDispatchHookDecision {
    // A thread that stopped over the share is compacted first; its message then runs on the compacted context. The settings
    // are read again, as they may have changed while the thread was idle.
    const share = beforeNext.get(thread.id);
    if (share != null && (thread.status === "idle" || thread.status === "error")) {
      beforeNext.delete(thread.id);
      if (config.enabled && config.thresholdPercent !== "off" && share >= Number(config.thresholdPercent) && !queued.has(thread.id) && !running.has(thread.id)) {
        queued.add(thread.id);
        bb.log.info(`Compact ${thread.id}: ${share.toFixed(1)}% of the window; compacting before its next message`);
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
    return until != null ? { ...waiting, sendAt: until } : waiting;
  }

  // A failed thread is compacted before its next message, a retry or not. The compaction is dispatched inside the hook: bb
  // spares the rows claimed for this pass, but a compaction recorded once they are queued again supersedes a held retry for
  // good (bb's own compact-first relies on the same). So the hook awaits the call, up to CALL_MS. A slower acceptance can
  // drop the retry, a risk the owner accepted: nothing is re-sent (a cancel stands, nothing runs twice); checkHeld logs it.
  async function compactFirst({ thread, queuedMessages, initiator }: MessageDispatchHookContext, remaining: number): Promise<MessageDispatchHookDecision> {
    const threadId = thread.id, until = now() + HOLD_MS, mark = failed.get(threadId)!;
    const retries = queuedMessages.filter(row => row.payload.kind === "retry").map(row => row.id);
    // A retry dispatched inline (bb's resume after a restart, `bb thread retry`) gets its row only when the hook answers.
    const rows: Held["rows"] | null = retries.length ? retries : !queuedMessages.length && initiator === "system" ? "inline" : null;
    const kind = rows ? "retry" : "message";
    inflight.add(threadId); holdUntil.set(threadId, until);
    let answered = false, timer: ReturnType<typeof setTimeout> | undefined;
    const call = (async () => {
      let requested = false;
      try {
        try {
          await bb.storage.kv.set(OWN + threadId, until);
          if (rows) await bb.storage.kv.set(HELD + threadId, { rows, until });
          requested = true;
          await dispatch(threadId, true);
        } catch (error) {
          const limited = requested && hasHttpStatus(error, 429);
          await bb.storage.kv.delete(OWN + threadId).catch(() => {}); await bb.storage.kv.delete(HELD + threadId).catch(() => {});
          if (failed.get(threadId) === mark) {
            if (limited) {
              if (answered) releaseAfterLimit.add(threadId);
            } else await unmark(threadId).catch(cause => bb.log.warn(`Compact ${threadId}: failure mark not removed: ${message(cause)}`));
          }
          holdUntil.delete(threadId);
          const outcome = requested ? "compaction after its failure refused" : "could not prepare compaction after its failure";
          bb.log.warn(`Compact ${threadId}: ${outcome}: ${message(error)}; its ${kind} runs uncompacted`);
          if (answered) void bb.experimental_hooks.recheck("message.dispatch");
          return false;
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
    if (outcome === "slow") { bb.log.info(`Compact ${threadId}: the compact call has not returned after 9.5 s; its ${kind} waits for it`); return { ...waiting, sendAt: until }; }
    answered = true;
    if (!outcome) return { action: "proceed" };
    // Core spares claimed retry rows and the queue list omits them. An inline retry has no row yet.
    if (rows) void bb.storage.kv.delete(HELD + threadId).catch(error => bb.log.warn(`Compact ${threadId}: held retry record not removed: ${message(error)}`));
    return { ...waiting, sendAt: until };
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

  // At a failure (not of this plugin's own compaction turn) the thread is marked for compaction before its next message,
  // unless it is known to be small. A reading of 0 or none counts as unknown: bb reports 0 for some large threads.
  async function markFailed(threadId: string, live: () => boolean) {
    const skip = (why: string) => bb.log.info(`Compact ${threadId}: failed; skipped: ${why}`);
    if (!config.enabled) return skip("turned off");
    if (await bb.storage.kv.get(KEEP + threadId)) return skip("keeps its full context");
    const { usedTokens, modelContextWindow } = (await bb.sdk.threads.timeline({ threadId }).catch(() => null))?.contextWindowUsage ?? {};
    if (!live()) return;
    if (!config.enabled) return skip("turned off");
    const used = usedTokens || null, window = modelContextWindow || null;
    const full = config.thresholdPercent !== "off" && used != null && window != null && used / window * 100 >= Number(config.thresholdPercent);
    if (used != null && used < config.minTokens && !full) return skip(`${used} tokens, below ${config.minTokens}`);
    failed.set(threadId, { usedTokens: used, contextWindow: window });
    await bb.storage.kv.set(FAILED + threadId, { at: now(), usedTokens: used, contextWindow: window });
    if (live()) bb.log.info(`Compact ${threadId}: failed; will compact before its next message (${used ?? "unknown"} tokens)`);
  }
  const unmark = async (threadId: string) => { marking.delete(threadId); releaseAfterLimit.delete(threadId); failed.delete(threadId); await bb.storage.kv.delete(FAILED + threadId); };

  // The header button: any provider, regardless of the settings, size and keep. The server still refuses a thread that is
  // not idle or errored. OWN makes the stop ending this compaction turn start no checks, as for the plugin's own.
  // A threshold compaction (one the dispatch hook started) still follows the settings, keep and share up to the call, as
  // attempt() does; it returns the reason when it skips.
  async function manual(threadId: string, trigger: Compaction["trigger"] = "manual"): Promise<string | undefined> {
    if (inflight.has(threadId)) throw new Error("An earlier compaction of this thread has not finished; wait until compactState.running is false and call again, or call compact with queue: true to compact it at its next stop even if the earlier check skips");
    inflight.add(threadId);
    try {
      // usedTokensBefore is null when bb does not know the context size.
      const { usedTokens: used, modelContextWindow: window } = (await bb.sdk.threads.timeline({ threadId })).contextWindowUsage ?? {};
      await bb.storage.kv.set(OWN + threadId, true);
      const share = used != null && window ? used / window * 100 : null;
      const off = () => !config.enabled || config.thresholdPercent === "off" || share == null || share < Number(config.thresholdPercent);
      if (trigger === "threshold" && (off() || await bb.storage.kv.get(KEEP + threadId) || off())) {
        await bb.storage.kv.delete(OWN + threadId);
        return "skipped: kept, turned off or below the share since it stopped";
      }
      try { await dispatch(threadId); } catch (error) { await bb.storage.kv.delete(OWN + threadId); throw error; }
      record({ threadId, trigger, usedTokensBefore: used ?? null, contextWindow: window ?? null });
      // The usage figure may still show the pre-compaction size until the next turn.
      if (used != null) await bb.storage.kv.set(COMPACTED + threadId, used);
    } finally { release(threadId); }
    bb.log.info(`Compact ${threadId}: ${trigger === "manual" ? "compacted from the thread header" : "compacted before its next message"}`);
  }

  const atStop = async (threadId: string, period: number, timing: ReturnType<typeof idleTiming>) => {
    if (config.thresholdPercent === "off") return;
    await attempt(threadId, now(), () => periods.get(threadId) === period, timing, true).then(result => bb.log.info(`Compact ${threadId}: ${result}`), error => bb.log.warn(`Compact ${threadId} failed: ${message(error)}`));
  };

  // The stop that ends this plugin's own compaction turn: consume the marker and start nothing.
  // A compaction turn's stop (or archive) releases the messages the dispatch hook kept waiting behind it.
  const stopped = (threadId: string) => { holdUntil.delete(threadId); expired.delete(threadId); if (running.delete(threadId)) void bb.experimental_hooks.recheck("message.dispatch"); };
  const ownTurnEnded = async (threadId: string, failure?: { error: string | null }) => {
    try {
      if (restored.has(threadId)) await settle(threadId);
      const own = await bb.storage.kv.get<number | boolean>(OWN + threadId);
      if (!own) return false;
      if (typeof own === "number" && failed.has(threadId)) {
        if (failure && isLimitFailure(failure.error)) releaseAfterLimit.add(threadId);
        else await unmark(threadId).catch(error => bb.log.warn(`Compact ${threadId}: failure mark not removed: ${message(error)}`));
      }
      await bb.storage.kv.delete(OWN + threadId);
      bb.log.info(`Compact ${threadId}: ${failure ? "its compaction turn failed; releasing what waited on it" : "its compaction turn ended; no check until the next turn"}`);
      return true;
    } finally { stopped(threadId); }
  };
  bb.events.on("thread.idle", async ({ thread }) => {
    resetVerification(thread.id);
    const since = now(), period = ++generation;
    periods.set(thread.id, period);
    // A request still queued after this plugin's own compaction turn (one that turn did not cover) runs now rather than
    // leaving the thread's next message waiting.
    if (await ownTurnEnded(thread.id) || queued.has(thread.id)) { periods.delete(thread.id); return void runQueued(thread.id); }
    if (periods.get(thread.id) !== period) return;
    const timing = idleTiming(thread.providerId);
    void atStop(thread.id, period, timing);
    await bb.storage.kv.set(IDLE + thread.id, since);
    await schedule(thread.id, since, period, timing);
  });
  bb.events.on("thread.active", async ({ thread }) => {
    resetVerification(thread.id);
    releaseAfterLimit.delete(thread.id);
    await cancel(thread.id, "became active");
  });
  for (const event of ["thread.archived", "thread.deleted"] as const) bb.events.on(event, async ({ thread }) => {
    resetVerification(thread.id);
    stopped(thread.id);
    await unmark(thread.id);
    await unqueue(thread.id);
    await cancel(thread.id, event === "thread.archived" ? "archived" : "deleted");
  });
  // A failed thread gets no idle timer. Nothing is compacted at the failure itself: during an outage that compaction fails
  // too, and it would supersede the retry that resumes the thread. It is marked for compaction before its next message.
  bb.events.on("thread.failed", ({ thread: { id }, error }) => {
    // Register the work before any async read so a dispatch during failure handling can see it.
    const live = () => marking.get(id) === mark;
    const mark = Promise.resolve().then(async () => {
      await cancel(id, "failed");
      // Run a queued compaction at the stop so the next message is released when that turn ends.
      if (await ownTurnEnded(id, { error })) return void runQueued(id);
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
    const mark = await bb.storage.kv.get<{ usedTokens: number | null; contextWindow: number | null }>(key);
    if (!thread || thread.archivedAt || !mark) await bb.storage.kv.delete(key);
    else failed.set(threadId, { usedTokens: mark.usedTokens, contextWindow: mark.contextWindow });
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
  bb.onDispose(() => { periods.clear(); beforeNext.clear(); for (const { timer } of timers.values()) clearTimeout(timer); for (const timer of heldTimers) clearTimeout(timer); timers.clear(); });

  const usage = "Usage:\n  bb idle-compact status [--json]\n  bb idle-compact keep [thread-id]\n  bb idle-compact release [thread-id]";
  let keeping: Promise<unknown> = Promise.resolve();
  bb.cli.register({
    name: "idle-compact",
    summary: "Compact idle threads on supported providers and full or failed threads before their next message",
    commands: [
      { name: "status", summary: "Show settings, pending compactions and kept threads", usage: "bb idle-compact status [--json]" },
      { name: "keep", summary: "Exempt a thread from automatic compaction (Compact buttons and bb thread compact still work)", usage: "bb idle-compact keep [thread-id]" },
      { name: "release", summary: "Undo keep. A keep set from a thread is released only from that thread or a terminal; one set from a terminal or before 0.5.2, from anywhere", usage: "bb idle-compact release [thread-id]" },
    ],
    async run(argv, ctx) {
      const json = argv.includes("--json"), [command, ...rest] = argv.filter(arg => arg !== "--json");
      if (command === "status") {
        const pending = Object.fromEntries([...timers].map(([threadId, { dueAt }]) => [threadId, new Date(dueAt).toISOString()]));
        const kept = (await bb.storage.kv.list(KEEP)).map(key => key.slice(KEEP.length));
        const value = { enabled: config.enabled, idleMinutes: IDLE_MS / 60_000, minTokens: config.minTokens, thresholdPercent: config.thresholdPercent, pending, beforeNextMessage: [...beforeNext.keys()], failedBeforeNextMessage: [...failed.keys()], kept };
        return { exitCode: 0, stdout: json ? JSON.stringify(value) : [`enabled: ${value.enabled}`, `compacts after: ${CODEX_IDLE_MS / 60_000} min idle for Codex, ${value.idleMinutes} min for other providers, ${value.minTokens} tokens or more`, `compacts a full thread from: ${value.thresholdPercent === "off" ? "off" : `${value.thresholdPercent}% of the window, before its next message`}`, `pending: ${Object.entries(pending).map(([id, at]) => `${id} at ${at}`).join(", ") || "none"}`, `before next message: ${value.beforeNextMessage.join(", ") || "none"}`, `after a failure, before next message: ${value.failedBeforeNextMessage.join(", ") || "none"}`, `kept (no automatic compaction): ${kept.join(", ") || "none"}`].join("\n") };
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
          if (command === "keep") { await unmark(threadId); beforeNext.delete(threadId); periods.delete(threadId); clearIdleTimer(threadId); if (!by) await bb.storage.kv.set(KEEP + threadId, ctx.threadId ?? true); } else await bb.storage.kv.delete(KEEP + threadId);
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
