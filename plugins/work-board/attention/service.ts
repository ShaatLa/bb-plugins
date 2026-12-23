import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { deliverWithReceipt, executorMarker, searchAttentionMarker, serialPerThread, type HistoryCursor, type Receipt } from "../steer";
import { resolveCardExecutor } from "../notices/card-executor";
import { errorMessage } from "../shared/errors";
import { managerProblemText, type ManagerLookup } from "../shared/attention";
import { publishProjectsChanged, publishSettingsChanged } from "../api";
import { isSideChatShapedThread } from "../shared/side-chat";
import { bumpRev, CURRENT_KEY_SQL, onAttentionChanged, onTrackerDirty, scanTracker } from "./ledger";
import { completeTransition, configuredManager, getModeRow, kindState, normalizeLegacyModes, requestMode, type AttentionMode, type KindState } from "./modes";
import { ATTENTION_KIND, MANAGER_SIGNALS, PILOT_SIGNALS } from "./observe";
import { capacityCandidates, checkCapacityCandidates } from "./capacity-wait";
import { readLead } from "./lead-idle-host";
import { createTasksStore } from "../db/store";
import { reminderCard } from "./dispatch-gate";
import { treatment } from "../pause/executor";
import { standaloneEnvelope } from "../notices/envelope";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const attentionMarker = (batchId: string) => `<!-- work-board-attention:${batchId} -->`;
const DEBOUNCE_MS = 2000;
const RECONCILE_CRON = "*/10 * * * *";
const FAILURE_BACKOFF_MS = 60_000;
const FAILURE_BACKOFF_CAP_MS = 30 * 60_000;
/** An inline send whose accepted-input event never arrives stops being "sending" and becomes unknown. */
export const PENDING_INLINE_MS = 10 * 60_000;
export const LATE_SEARCH_MS = 10 * 60_000;
const LATE_SEARCH_BATCH = 20;
/** An unreadable history gives an attempt up as unknown after this many failed passes spread over at least this long. */
export const HISTORY_ERROR_PASSES = 5;
export const HISTORY_ERROR_SPAN_MS = 30 * 60_000;

const SIGNAL_TEXT: Record<string, string> = {
  no_active_thread: "in progress with no active thread",
  no_open_pr: "in review or testing with no open PR",
  pr_state_unavailable: "in review or testing and the PR state could not be read",
  closed_unmerged_pr: "a linked PR was closed without merging",
};

interface AttemptRow {
  attempt_id: string;
  tracker_id: string;
  kind: string;
  generation: number;
  batch_id: string;
  recipient_thread_id: string;
  /** Old attempts may carry `sweep_fallback` or `parent`; new ones are always `manager`. */
  recipient_source: "manager" | "sweep_fallback" | "parent";
  started_at: string;
  transport_started_at: string | null;
  outcome: string;
  disposition: string | null;
  recovery_cursor: string | null;
}

const instances = new WeakMap<BbPluginApi, ReturnType<typeof createService>>();
export function attentionService(bb: BbPluginApi): ReturnType<typeof createService> {
  const found = instances.get(bb);
  if (found) return found;
  const created = createService(bb);
  instances.set(bb, created);
  return created;
}

function createService(bb: BbPluginApi) {
  const db: Database = bb.storage.database();
  const inflight = new Map<string, Promise<void>>();
  const pendingInline = new Map<string, number>();
  const lateSearchedAt = new Map<string, number>();
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let eligibleTimer: ReturnType<typeof setTimeout> | undefined;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  const dirty = new Set<string>();
  let draining: Promise<void> | undefined;
  const executorRetries = new Map<string, { count: number; after: number }>();
  let closed = false;

  const warn = (error: unknown) => { if (!closed) bb.log.warn(`Attention: ${errorMessage(error)}`); };
  const nowIso = () => new Date().toISOString();

  const updateAttempt = (attemptId: string, trackerId: string, assignments: string, ...values: unknown[]) =>
    db.prepare(`UPDATE attention_attempts SET ${assignments}, rev=? WHERE attempt_id=?`).run(...values, bumpRev(db, trackerId), attemptId);

  /**
   * One bounded pass of the history search for an attempt's marker, resumed from its stored cursor. A pass whose read failed is
   * counted in the cursor; after enough failures over enough time the search gives up (`unreadable`), keeping the cursor so later
   * evidence can still record the receipt.
   */
  async function search(attempt: AttemptRow, deadRowId?: string) {
    const read = attempt.recovery_cursor;
    const cursor = read ? (JSON.parse(read) as HistoryCursor) : {};
    const result = await searchAttentionMarker(bb, attempt.recipient_thread_id, attentionMarker(attempt.batch_id), attempt.started_at, cursor, deadRowId);
    let saved = result.cursor;
    let unreadable = false;
    if (result.error !== undefined) {
      const errors = cursor.errors ?? { count: 0, since: nowIso(), last: "" };
      saved = { ...result.cursor, errors: { count: errors.count + 1, since: errors.since, last: result.error } };
      unreadable = saved.errors!.count >= HISTORY_ERROR_PASSES && Date.now() - Date.parse(saved.errors!.since) >= HISTORY_ERROR_SPAN_MS;
    }
    // Written only if nobody moved the cursor since it was read (a second process); then this pass decides nothing negative.
    const written = db.prepare<[string, string, string | null]>("UPDATE attention_attempts SET recovery_cursor=? WHERE attempt_id=? AND recovery_cursor IS ?").run(JSON.stringify(saved), attempt.attempt_id, read).changes > 0;
    return { ...result, unreadable: written && unreadable, stale: !written, complete: written && result.complete, error: saved.errors?.last };
  }

  // Recovery of one attempt runs one pass at a time: an overlapping drain and switch-off would otherwise race on its cursor.
  const attemptLocks = new Map<string, Promise<unknown>>();
  function withAttemptLock<T>(attemptId: string, job: () => Promise<T>): Promise<T> {
    const run = (attemptLocks.get(attemptId) ?? Promise.resolve()).then(job);
    const tail = run.then(() => undefined, () => undefined);
    attemptLocks.set(attemptId, tail);
    void tail.then(() => { if (attemptLocks.get(attemptId) === tail) attemptLocks.delete(attemptId); });
    return run;
  }
  const reload = (attemptId: string) => db.prepare<[string], AttemptRow>("SELECT * FROM attention_attempts WHERE attempt_id=?").get(attemptId);

  /** A receipt only moves an attempt forward: acceptance is final, and an empty search never overwrites it. */
  const advanceAttempt = (attempt: Pick<AttemptRow, "attempt_id" | "tracker_id">, from: readonly string[], assignments: string, ...values: unknown[]): boolean => {
    const current = db.prepare<[string], { outcome: string }>("SELECT outcome FROM attention_attempts WHERE attempt_id=?").get(attempt.attempt_id)?.outcome;
    if (!current || !from.includes(current)) return false;
    updateAttempt(attempt.attempt_id, attempt.tracker_id, assignments, ...values);
    return true;
  };

  // A deletion event is authoritative even when a later read of the thread fails; the time is kept with the evidence.
  const deletedAt = new Map<string, string>();
  // Any archive, unarchive or delete event, and any change of a manager setting, moves the epoch: a read that started earlier
  // cannot be trusted, whichever thread it was about (a manager can be replaced and chosen again while a read is out).
  let epoch = 0;
  const invalidateLookups = () => { epoch++; };
  /** The first record of a deletion also invalidates reads still outstanding, whichever path established it. */
  const recordDeletion = (id: string) => { if (!deletedAt.has(id)) { deletedAt.set(id, nowIso()); invalidateLookups(); } };

  /**
   * The manager session as a recipient. `unusable` needs evidence (the setting is empty, a deletion event, or a successful read
   * that shows the cause); a read that failed for any other reason is only `unavailable`. A read that overlapped an event of the
   * manager is discarded and made again, so the answer is never older than the latest event.
   */
  async function lookupManager(manager: string | null): Promise<ManagerLookup> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = epoch;
      const result = await readManager(manager);
      if (epoch === started) return result;
    }
    return { status: "unavailable", error: "The manager session kept changing while it was read" };
  }

  async function readManager(manager: string | null): Promise<ManagerLookup> {
    const unusable = (cause: Extract<ManagerLookup, { status: "unusable" }>["cause"], detectedAt = nowIso()): ManagerLookup => ({ status: "unusable", cause, detectedAt });
    if (!manager) return unusable("none");
    if (deletedAt.has(manager)) return unusable("deleted", deletedAt.get(manager));
    try {
      const thread = await bb.sdk.threads.get({ threadId: manager });
      if (!thread || thread.id !== manager) return { status: "unavailable", error: "The thread read did not return the configured manager" };
      if (thread.deletedAt != null) {
        // The deletion is recorded like an event's, once, so a later failed read keeps it and its time.
        recordDeletion(manager);
        return unusable("deleted", deletedAt.get(manager));
      }
      if (thread.archivedAt != null) return unusable("archived");
      // The same eligibility as comment delivery: a side chat or a stopping thread is not a manager.
      if (isSideChatShapedThread(thread)) return unusable("side_chat");
      if (thread.status === "stopping") return unusable("stopping");
      return { status: "usable", threadId: manager };
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") return unusable("not_found");
      return { status: "unavailable", error: errorMessage(error) };
    }
  }

  /** Re-read a tracker's manager and tell the settings view; every pass publishes, so no open view stays on an older answer. */
  async function refreshManagerStatus(trackerId: string): Promise<void> {
    const manager = configuredManager(db, trackerId);
    await lookupManager(manager);
    // The setting may have moved while the read was outstanding: that read says nothing about the current manager.
    if (configuredManager(db, trackerId) !== manager) return;
    publishSettingsChanged(bb, trackerId);
  }

  /**
   * Occurrences a drain may claim now: open, unbaselined, valid, past grace and with no blocking attempt or recent failure. `except`
   * names an undecided unknown attempt whose own items do not block, so its Send again can be judged.
   */
  function claimable(trackerId: string, at: number, upcoming = false, except: string | null = null, signals: readonly string[] = MANAGER_SIGNALS): { id: string; task_key: string; signal: string; eligible_at: string }[] {
    const rows = db.prepare<[string, string, string, string | null], { id: string; task_key: string; signal: string; eligible_at: string }>(
      `SELECT o.id, ${CURRENT_KEY_SQL} AS task_key, o.signal, o.eligible_at FROM manager_attention o
       WHERE o.tracker_id=? AND o.kind=? AND o.cleared_at IS NULL AND o.sweep_baselined_generation IS NULL AND o.eligible_at${upcoming ? ">" : "<="}?
       AND o.signal IN (${signals.map((signal) => `'${signal}'`).join(", ")})
       AND COALESCE(o.executor_state,'') NOT IN ('pending','sending')
       AND NOT EXISTS (SELECT 1 FROM attention_unknown u WHERE u.tracker_id=o.tracker_id AND u.kind=o.kind AND u.task_id=o.task_id AND u.signal=o.signal)
       AND NOT EXISTS (SELECT 1 FROM attention_withdrawals w WHERE w.occurrence_id=o.id AND w.state='pending')
       AND NOT EXISTS (SELECT 1 FROM attention_attempt_items i JOIN attention_attempts a ON a.attempt_id=i.attempt_id WHERE i.occurrence_id=o.id AND a.attempt_id IS NOT ?
         AND NOT EXISTS (SELECT 1 FROM attention_withdrawals w WHERE w.attempt_id=i.attempt_id AND w.occurrence_id=i.occurrence_id AND w.state='done')
         AND (a.outcome IN ('claimed', 'sending', 'appended', 'queued', 'inline') OR (a.outcome='unknown' AND COALESCE(a.disposition, '')<>'retry')))
       ORDER BY ${upcoming ? "o.eligible_at" : "o.created_rev"}`,
    ).all(trackerId, ATTENTION_KIND, new Date(at).toISOString(), except);
    return rows.filter((row) => {
      const failures = db.prepare<[string], { n: number; last: string }>("SELECT COUNT(*) AS n, MAX(a.started_at) AS last FROM attention_attempt_items i JOIN attention_attempts a ON a.attempt_id=i.attempt_id WHERE i.occurrence_id=? AND a.outcome='failed'").get(row.id);
      if (!failures?.n) return true;
      return at - Date.parse(failures.last) >= Math.min(FAILURE_BACKOFF_MS * 2 ** (failures.n - 1), FAILURE_BACKOFF_CAP_MS);
    });
  }

  /** One transaction: the generation and the fence are checked, then the ids are claimed, so overlapping drains cannot share one. */
  function claim(trackerId: string, recipient: { threadId: string }, generation: number): { attempt: string; ids: { id: string; task_key: string; signal: string }[]; batch: string } | null {
    return db.transaction(() => {
      const row = getModeRow(db, trackerId);
      if (row.effective_mode !== "live" || row.requested_mode !== null || row.effective_generation !== generation) return null;
      // The manager was verified before this transaction: a replacement made meanwhile makes that lookup stale.
      if (configuredManager(db, trackerId) !== recipient.threadId) return null;
      const ids = claimable(trackerId, Date.now());
      if (!ids.length) return null;
      const attempt = randomUUID();
      const batch = randomUUID();
      db.prepare<[string, string, string, number, string, string, string, string, number]>(
        "INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, outcome, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?)",
      ).run(attempt, trackerId, ATTENTION_KIND, row.effective_generation, batch, recipient.threadId, "manager", nowIso(), bumpRev(db, trackerId));
      for (const { id } of ids) db.prepare<[string, string]>("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES (?, ?)").run(attempt, id);
      return { attempt, ids, batch };
    })();
  }

  function recordReceipt(attempt: Pick<AttemptRow, "attempt_id" | "tracker_id">, receipt: Receipt): void {
    const at = nowIso();
    const accepting = ["claimed", "sending", "unknown"];
    if (receipt.outcome === "appended" || receipt.outcome === "queued") advanceAttempt(attempt, accepting, "outcome=?, queued_message_id=?, accepted_at=COALESCE(accepted_at, ?)", receipt.outcome, receipt.queuedMessageId, at);
    else if (receipt.outcome === "inline") advanceAttempt(attempt, accepting, "outcome='inline', inline_event_ref=?, accepted_at=COALESCE(accepted_at, ?)", receipt.inlineEventRef, at);
    else if (receipt.outcome === "failed") advanceAttempt(attempt, ["sending"], "outcome='failed', error=?", receipt.error);
    else if (receipt.outcome === "unknown") advanceAttempt(attempt, ["sending"], "outcome='unknown', error=?", receipt.error);
    else { pendingInline.set(attempt.attempt_id, Date.now()); return; }
    pendingInline.delete(attempt.attempt_id);
  }

  function messageText(ids: { task_key: string; signal: string }[]): string {
    const lines = ids.map((row) => `- [${row.task_key}](/plugins/work-board/work-board/task/${row.task_key}): ${SIGNAL_TEXT[row.signal] ?? row.signal}`);
    return `\`Stale status\`: ${ids.length === 1 ? "1 card needs" : `${ids.length} cards need`} attention\n${lines.join("\n")}\n\nCheck each card: move it, ask the owner on the task, or leave a comment with the reason.`;
  }

  async function transport(claimed: NonNullable<ReturnType<typeof claim>>, recipientThreadId: string, trackerId: string): Promise<void> {
    const marker = attentionMarker(claimed.batch);
    // `sending` is its own write, made right before transport, so a restart can tell a claimed-only attempt from one that may have gone out.
    const moved = db.prepare<[string, number, string]>("UPDATE attention_attempts SET outcome='sending', transport_started_at=?, rev=? WHERE attempt_id=? AND outcome='claimed'")
      .run(nowIso(), bumpRev(db, trackerId), claimed.attempt).changes;
    if (!moved) return;
    let receipt: Receipt;
    try {
      receipt = await deliverWithReceipt(bb, recipientThreadId, messageText(claimed.ids), marker);
    } catch (error) {
      receipt = { outcome: "unknown", error: errorMessage(error) };
    }
    recordReceipt({ attempt_id: claimed.attempt, tracker_id: trackerId }, receipt);
  }

  const attemptsWhere = (trackerId: string, condition: string) =>
    db.prepare<[string], AttemptRow>(`SELECT * FROM attention_attempts WHERE tracker_id=? AND ${condition} ORDER BY started_at`).all(trackerId);

  /** Settle attempts nothing is currently driving, from evidence in the recipient's queue and accepted-input history. */
  async function recover(trackerId: string, throttleLate = false, withLate = true): Promise<void> {
    for (const listed of attemptsWhere(trackerId, "EXISTS (SELECT 1 FROM attention_withdrawals w WHERE w.attempt_id=attention_attempts.attempt_id AND w.state='pending')")) {
      await withAttemptLock(listed.attempt_id, async () => {
        const attempt = reload(listed.attempt_id);
        if (!attempt) return;
        try {
          const found = await search(attempt);
          if (found.receipt?.outcome === "queued" || found.receipt?.outcome === "appended") {
            const queuedId = found.receipt.queuedMessageId;
            await serialPerThread(attempt.recipient_thread_id, async () => {
              const queued = (await bb.sdk.threads.queuedMessages.list({ threadId: attempt.recipient_thread_id })).find(row => row.id === queuedId);
              if (!queued) return;
              const part = queued.content.length === 1 ? queued.content[0] : undefined;
              if (queued.originPluginId !== bb.pluginId || !part || part.type !== "text" || !standaloneEnvelope(part.text, bb.pluginId, "batch", queued.content.length) || !part.text.trimEnd().endsWith(attentionMarker(attempt.batch_id))) {
                db.prepare("DELETE FROM attention_withdrawals WHERE attempt_id=? AND state='pending'").run(attempt.attempt_id);
                return;
              }
              await bb.sdk.threads.queuedMessages.delete({ threadId: attempt.recipient_thread_id, queuedMessageId: queuedId });
              db.prepare("UPDATE attention_withdrawals SET state='done' WHERE attempt_id=? AND state='pending'").run(attempt.attempt_id);
            });
          } else if (found.receipt) {
            db.prepare("DELETE FROM attention_withdrawals WHERE attempt_id=? AND state='pending'").run(attempt.attempt_id);
          } else if (found.complete && !found.stale && !found.error) {
            db.prepare("UPDATE attention_withdrawals SET state='done' WHERE attempt_id=? AND state='pending'").run(attempt.attempt_id);
          }
        } catch (error) { warn(error); }
      });
    }
    for (const listed of attemptsWhere(trackerId, "outcome IN ('claimed', 'sending') ")) {
      if (inflight.has(listed.attempt_id)) continue;
      await withAttemptLock(listed.attempt_id, async () => {
        // Another pass may have decided it while this one waited.
        const attempt = reload(listed.attempt_id);
        if (!attempt || inflight.has(attempt.attempt_id)) return;
        if (attempt.outcome === "claimed") {
          // Nothing was sent: the occurrences are claimable again.
          advanceAttempt(attempt, ["claimed"], "outcome='failed', error='Interrupted before sending'");
          return;
        }
        if (attempt.outcome !== "sending") return;
        const { receipt: found, complete, unreadable, error } = await search(attempt);
        if (found) recordReceipt(attempt, found);
        else if (unreadable) recordReceipt(attempt, { outcome: "unknown", error: `History unreadable: ${error}` });
        // No evidence is a conclusion only once the whole history back to the attempt's start has been read.
        else if (complete && (!pendingInline.has(attempt.attempt_id) || Date.now() - pendingInline.get(attempt.attempt_id)! > PENDING_INLINE_MS)) recordReceipt(attempt, { outcome: "unknown", error: "No evidence of acceptance after a restart or timeout" });
      });
    }
    if (withLate) await recoverLate(trackerId, throttleLate);
  }

  /**
   * Evidence that arrives late, even after an owner resolution or a switch-off, is still the attempt's receipt. Each pass looks at
   * the attempts searched longest ago first, so no unknown attempt starves behind newer ones.
   */
  async function recoverLate(trackerId: string, throttle = false): Promise<void> {
    const due = attemptsWhere(trackerId, "outcome='unknown' ")
      .filter((attempt) => !throttle || Date.now() - (lateSearchedAt.get(attempt.attempt_id) ?? 0) >= LATE_SEARCH_MS)
      .sort((a, b) => (lateSearchedAt.get(a.attempt_id) ?? 0) - (lateSearchedAt.get(b.attempt_id) ?? 0))
      .slice(0, LATE_SEARCH_BATCH);
    for (const listed of due) {
      lateSearchedAt.set(listed.attempt_id, Date.now());
      await withAttemptLock(listed.attempt_id, async () => {
        const attempt = reload(listed.attempt_id);
        if (!attempt || attempt.outcome !== "unknown") return;
        const { receipt: found } = await search(attempt);
        if (found) recordReceipt(attempt, found);
      });
    }
  }

  /**
   * A queued row the host gave up on will never dispatch. Once the whole history shows its text was never accepted, the
   * attempt is a definite failure and the dead row is removed; until then nothing changes.
   */
  async function abandon(attemptId: string, queuedMessageId: string): Promise<void> {
    await withAttemptLock(attemptId, async () => {
      const attempt = reload(attemptId);
      if (!attempt || (attempt.outcome !== "queued" && attempt.outcome !== "appended")) return;
      const found = await search(attempt, queuedMessageId);
      if (found.receipt || !found.complete || found.error) return;
      advanceAttempt(attempt, ["queued", "appended"], "outcome='failed', error=?", "The host gave up on the queued message");
      await serialPerThread(attempt.recipient_thread_id, () => bb.sdk.threads.queuedMessages.delete({ threadId: attempt.recipient_thread_id, queuedMessageId }));
    });
  }

  /** A pending switch-off: wait for in-flight sends, settle what is left, then complete it once nothing is claimed or sending. */
  async function settleSwitchOff(trackerId: string): Promise<boolean> {
    // Only this tracker's claimed and sending attempts; unknown ones and other trackers' sends never hold it.
    const own = attemptsWhere(trackerId, "outcome IN ('claimed', 'sending') ").map((attempt) => inflight.get(attempt.attempt_id)).filter((run) => run !== undefined);
    await Promise.allSettled(own);
    await recover(trackerId, false, false);
    const done = completeTransition(db, trackerId);
    if (done) {
      bb.log.info(`attention ${ATTENTION_KIND} for ${trackerId}: switched off`);
      publishProjectsChanged(bb, trackerId);
      notifyChanged(trackerId);
    }
    return done;
  }

  async function drainTracker(trackerId: string): Promise<void> {
    const row = getModeRow(db, trackerId);
    if (row.effective_mode !== "live") return;
    if (row.requested_mode !== null) {
      if (row.transition_direction === "to_shadow") await settleSwitchOff(trackerId);
      return;
    }
    await recover(trackerId, true);
    await drainExecutors(trackerId);
    // Linked sessions that wait for capacity are looked at whenever any observed signal is due, so the executor's reminder is judged on fresh state; only a PR closed without merging is then claimed for the manager.
    if (!claimable(trackerId, Date.now(), false, null, PILOT_SIGNALS).length) return;
    // Only a verified, usable manager receives claims; otherwise the open occurrences stay pending and the lookup is retried next pass.
    const lookup = await lookupManager(configuredManager(db, trackerId));
    if (lookup.status !== "usable") return;
    try {
      const ids = new Set(db.prepare<[string], { id: string }>(`SELECT l.id FROM task_threads l JOIN manager_attention o ON o.task_id=l.task_id WHERE o.tracker_id=? AND o.signal='no_active_thread' AND o.cleared_at IS NULL`).all(trackerId).map(row => row.id));
      await checkCapacityCandidates(bb, createTasksStore(db), capacityCandidates(bb, trackerId).filter(row => ids.has(row.id)));
    } catch (error) { warn(error); }
    const recipient = { threadId: lookup.threadId };
    const claimed = claim(trackerId, recipient, row.effective_generation);
    if (!claimed) return;
    const run = transport(claimed, recipient.threadId, trackerId).catch(warn).finally(() => inflight.delete(claimed.attempt));
    inflight.set(claimed.attempt, run);
    await run;
  }

  type ExecutorRow = { id: string; task_id: string; task_key: string; signal: string; first_seen_at: string; eligible_at: string };
  const executorRows = (trackerId: string) => db.prepare<[string], ExecutorRow>(`SELECT o.id,o.task_id,o.task_key,o.signal,o.first_seen_at,o.eligible_at FROM manager_attention o
    WHERE o.tracker_id=? AND o.kind='stale-status' AND o.cleared_at IS NULL AND o.executor_state='pending'
    AND NOT EXISTS (SELECT 1 FROM attention_unknown u WHERE u.tracker_id=o.tracker_id AND u.kind=o.kind AND u.task_id=o.task_id AND u.signal=o.signal)
    ORDER BY o.created_rev`).all(trackerId);
  const executorValid = (row: ExecutorRow) => reminderCard(db, executorMarker(row.id)).valid && !db.prepare<[string], { found: number }>(`SELECT 1 AS found FROM manager_attention o JOIN attention_unknown u ON u.tracker_id=o.tracker_id AND u.kind=o.kind AND u.task_id=o.task_id AND u.signal=o.signal WHERE o.id=?`).get(row.id);
  function executorDue(row: ExecutorRow): number {
    if (row.signal !== "no_active_thread") return 0;
    const last = db.prepare<[string], { at: string | null }>(`SELECT MAX(executor_at) AS at FROM manager_attention WHERE task_id=? AND kind='stale-status' AND signal='no_active_thread' AND executor_state IN ('sent','unknown')`).get(row.task_id)?.at;
    return Math.max(Date.parse(row.first_seen_at) + 30_000, last ? Date.parse(last) + 600_000 : 0);
  }
  const executorReadyAt = (row: ExecutorRow) => Math.max(executorDue(row), executorRetries.get(row.id)?.after ?? 0);
  const stableLive = (trackerId: string, generation: number) => {
    const mode = getModeRow(db, trackerId);
    return !closed && mode.effective_mode === "live" && mode.requested_mode === null && mode.effective_generation === generation;
  };

  /** Whether the card has a lead whose session still exists; null when the host could not say. */
  async function liveLead(taskId: string): Promise<boolean | null> {
    const lead = db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND role='lead' AND historical_lead=0").get(taskId);
    if (!lead) return false;
    const read = await readLead(bb, lead.thread_id);
    return read.kind === "unknown" ? null : read.kind === "live";
  }

  async function drainExecutors(trackerId: string): Promise<void> {
    const generation = getModeRow(db, trackerId).effective_generation;
    const pending = executorRows(trackerId).filter(row => executorValid(row) && executorReadyAt(row) <= Date.now());
    for (const taskId of new Set(pending.map(row => row.task_id))) {
      if (!stableLive(trackerId, generation)) break;
      const group = db.transaction(() => pending.filter(row => row.task_id === taskId && executorValid(row) && executorReadyAt(row) <= Date.now() &&
        db.prepare<[string]>("UPDATE manager_attention SET executor_state='sending' WHERE id=? AND executor_state='pending' AND cleared_at IS NULL").run(row.id).changes > 0))();
      if (!group.length) continue;
      const outcomes = new Map(group.map(row => [row.id, "none" as "sent" | "none" | "failed" | "unknown" | "pending"]));
      try {
        // A card with a live lead gets the stopped-lead reminder instead; the flag itself stays visible.
        const covered = group.some((row) => row.signal === "no_active_thread") ? await liveLead(taskId) : false;
        const recipient = await resolveCardExecutor(bb, taskId);
        const fixes: Record<string, string> = { no_active_thread: "continue the work", no_open_pr: "open or link the PR", pr_state_unavailable: "check that the linked PR is reachable", closed_unmerged_pr: "reopen, replace or exclude the closed PR" };
        const rows = group.filter(executorValid).filter((row) => row.signal !== "no_active_thread" || covered === false);
        if (covered === null) for (const row of group) if (row.signal === "no_active_thread") outcomes.set(row.id, "pending");
        if (recipient.kind === "unknown") {
          for (const row of rows) outcomes.set(row.id, "pending");
        } else if (recipient.kind === "executor" && recipient.canRemind && stableLive(trackerId, generation) && rows.length) {
          const { thread } = recipient;
          const text = `${rows[0]!.task_key} is flagged by Work Board: ${rows.map(row => SIGNAL_TEXT[row.signal] ?? row.signal).join("; ")}. Within 10 minutes: ${rows.map(row => fixes[row.signal]).join("; ")}; or, if you wait for something, \`bb work-board pause ${rows[0]!.task_key} --reason "<why>" --for <duration>\`; or, if you are not working on it, \`bb work-board update ${rows[0]!.task_key} --status todo\`. If the card is already paused, nothing is needed. Otherwise the project manager is told.`;
          const marker = rows.map(row => executorMarker(row.id)).join("\n");
          let guarded = false;
          const receipt = await deliverWithReceipt(bb, thread.id, text, marker, { fresh: true, guard: () => {
            guarded = !recipient.current() || !stableLive(trackerId, generation) || !rows.every(row => executorValid(row) && !!db.prepare<[string], { found: number }>("SELECT 1 AS found FROM manager_attention WHERE id=? AND executor_state='sending'").get(row.id));
            return !guarded;
          } });
          const stale = receipt.outcome === "failed" && receipt.status === 409 && /(?:^|\b)Work Board withdrew a stale reminder for [^\n]+$/.test(receipt.error);
          if (guarded || stale) {
            // Nothing was accepted by this attempt. Survivors need one fresh pass.
            for (const row of rows) if (executorValid(row)) outcomes.set(row.id, "pending");
          } else {
            const outcome = receipt.outcome === "appended" || receipt.outcome === "queued" || receipt.outcome === "inline"
              ? "sent" : receipt.outcome === "failed" ? "failed" : "unknown";
            for (const row of rows) outcomes.set(row.id, outcome);
            if (receipt.outcome === "failed") bb.log.warn(`Executor notice failed for ${thread.id}: ${receipt.error}`);
          }
        }
      } catch (error) {
        for (const row of group) if (outcomes.get(row.id) === "none") outcomes.set(row.id, "failed");
        bb.log.warn(`Executor notice failed: ${errorMessage(error)}`);
      }
      const at = nowIso();
      const eligible = new Date(Date.now() + 600_000).toISOString();
      db.transaction(() => {
        for (const row of group) {
          let outcome = outcomes.get(row.id)!;
          if (outcome === "pending" && !executorValid(row)) outcome = "none";
          // A pause-mode switch conservatively marks every in-flight claim unknown. If this drain
          // proves that this row was never accepted, undo that provisional uncertainty.
          if (outcome !== "sent" && outcome !== "unknown") {
            const restored = stableLive(trackerId, generation) && treatment(db, trackerId, taskId) ? outcome : null;
            db.prepare<[string | null, string, string]>("UPDATE manager_attention SET executor_state=?,executor_at=NULL,eligible_at=? WHERE id=? AND executor_state='unknown'").run(restored, row.eligible_at, row.id);
          }
          db.prepare<[string, string | null, string, string, string]>("UPDATE manager_attention SET executor_state=?,executor_at=?,eligible_at=CASE WHEN ? IN ('sent','unknown') THEN MAX(eligible_at,?) ELSE eligible_at END WHERE id=? AND executor_state='sending'")
            .run(outcome, outcome === "sent" || outcome === "unknown" ? at : null, outcome, eligible, row.id);
        }
      })();
      for (const row of group) {
        const pending = db.prepare<[string], { state: string | null }>("SELECT executor_state AS state FROM manager_attention WHERE id=? AND cleared_at IS NULL").get(row.id)?.state === "pending";
        if (!pending) { executorRetries.delete(row.id); continue; }
        const count = (executorRetries.get(row.id)?.count ?? 0) + 1;
        // Retry one changed group promptly; repeated no-progress passes back off, at most ten minutes.
        const delay = count === 1 ? 0 : Math.min(30_000 * 2 ** Math.min(count - 2, 5), 600_000);
        executorRetries.set(row.id, { count, after: Date.now() + delay });
      }
    }
  }

  const activeTrackerIds = () => db.prepare<[string], { tracker_id: string }>("SELECT tracker_id FROM attention_modes WHERE kind=? AND (effective_mode<>'off' OR requested_mode IS NOT NULL)").all(ATTENTION_KIND).map((row) => row.tracker_id);

  function drain(): Promise<void> {
    draining ??= (async () => {
      for (const trackerId of activeTrackerIds()) await drainTracker(trackerId).catch(warn);
      scheduleEligible();
    })().finally(() => { draining = undefined; });
    return draining;
  }

  const notifyChanged = (_trackerId: string) => scheduleDrain();
  function scheduleDrain(delay = DEBOUNCE_MS) {
    if (closed || drainTimer) return;
    drainTimer = setTimeout(() => { drainTimer = undefined; void drain().catch(warn); }, delay);
    drainTimer.unref?.();
  }
  /** Milliseconds until the next occurrence that could actually be claimed comes due; accepted, blocked and unknown ones never count. */
  function nextEligibleDelay(): number | null {
    let soonest: number | null = null;
    const pendingIds = new Set<string>();
    for (const trackerId of activeTrackerIds()) {
      const row = getModeRow(db, trackerId);
      if (row.effective_mode !== "live" || row.requested_mode !== null) continue;
      for (const pending of executorRows(trackerId)) {
        pendingIds.add(pending.id);
        if (!executorValid(pending)) continue;
        const due = executorReadyAt(pending);
        if (soonest === null || due < soonest) soonest = due;
      }
      const next = claimable(trackerId, Date.now(), true)[0];
      if (next && (soonest === null || Date.parse(next.eligible_at) < soonest)) soonest = Date.parse(next.eligible_at);
    }
    for (const id of executorRetries.keys()) if (!pendingIds.has(id)) executorRetries.delete(id);
    return soonest === null ? null : Math.min(Math.max(soonest - Date.now() + 1000, 1000), 10 * 60_000);
  }
  // Grace is a time threshold, not a write, so the next occurrence to come due schedules its own drain.
  function scheduleEligible() {
    if (closed) return;
    clearTimeout(eligibleTimer);
    const delay = nextEligibleDelay();
    if (delay === null) return;
    eligibleTimer = setTimeout(() => scheduleDrain(0), delay);
    eligibleTimer.unref?.();
  }

  function scheduleScan(trackerId: string) {
    if (closed) return;
    dirty.add(trackerId);
    if (scanTimer) return;
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      for (const id of dirty) { try { db.transaction(() => scanTracker(db, id))(); } catch (error) { warn(error); } }
      dirty.clear();
    }, DEBOUNCE_MS);
    scanTimer.unref?.();
  }

  /** Startup and the ten-minute pass: rescan every active tracker, settle attempts, drain. */
  async function reconcileAll(): Promise<void> {
    // Resolve interrupted withdrawals even when attention was switched off after they began.
    for (const { tracker_id } of db.prepare<[], { tracker_id: string }>("SELECT DISTINCT a.tracker_id FROM attention_attempts a JOIN attention_withdrawals w ON w.attempt_id=a.attempt_id WHERE w.state='pending'").all())
      await recover(tracker_id, false, false).catch(warn);
    for (const trackerId of activeTrackerIds()) {
      try { db.transaction(() => scanTracker(db, trackerId))(); } catch (error) { warn(error); }
    }
    // Late receipts for unknown attempts are looked for whatever the mode, so a switch-off never strands them;
    // this pass is the periodic one, so it is not throttled.
    for (const { tracker_id } of db.prepare<[], { tracker_id: string }>("SELECT DISTINCT tracker_id FROM attention_attempts WHERE outcome='unknown'").all())
      await recoverLate(tracker_id).catch(warn);
    for (const { tracker_id } of db.prepare<[], { tracker_id: string }>("SELECT tracker_id FROM attention_manager WHERE manager IS NOT NULL").all())
      await refreshManagerStatus(tracker_id).catch(warn);
    await drain();
  }

  /** The owner's On or Off; a switch-off that waits for a send returns `switchingOff` at once and completes later. */
  async function setMode(input: { trackerId: string; mode: AttentionMode }, authorize?: () => void): Promise<KindState> {
    const row = getModeRow(db, input.trackerId);
    const before = row.effective_mode;
    let guard: { manager: string | null; generation: number } | undefined;
    if (input.mode === "live" && before !== "live" && row.requested_mode === null) {
      // Read the manager first; the request transaction then checks that neither the manager nor the generation moved.
      const manager = configuredManager(db, input.trackerId);
      const problem = managerProblemText(await lookupManager(manager));
      if (problem) throw new Error(problem);
      guard = { manager, generation: row.effective_generation };
    }
    const state = db.transaction(() => { authorize?.(); return requestMode(db, { ...input, guard }); })();
    bb.log.info(`attention ${ATTENTION_KIND} for ${input.trackerId}: ${before} → ${input.mode}`);
    // A send still in flight finishes in the background; its completion publishes the Off state, so the settings never wait on it.
    if (state.switchingOff) void settleSwitchOff(input.trackerId).catch(warn);
    scheduleDrain();
    return state;
  }

  /** Send again can reopen something: notices are on and at least one of the attempt's own occurrences is claimable without it. */
  function canRetry(attempt: Pick<AttemptRow, "attempt_id" | "tracker_id">): boolean {
    const row = getModeRow(db, attempt.tracker_id);
    if (row.effective_mode !== "live" || row.requested_mode !== null) return false;
    const items = new Set(db.prepare<[string], { occurrence_id: string }>("SELECT occurrence_id FROM attention_attempt_items WHERE attempt_id=?").all(attempt.attempt_id).map((item) => item.occurrence_id));
    return claimable(attempt.tracker_id, Date.now(), false, attempt.attempt_id).some((occurrence) => items.has(occurrence.id));
  }

  /** The owner's decision on an unknown attempt: accept the loss, or let its occurrences be claimed again. */
  async function resolveAttempt(attemptId: string, disposition: "waived_loss" | "retry"): Promise<void> {
    db.transaction(() => {
      const attempt = reload(attemptId);
      if (!attempt) throw new Error(`Attempt not found: ${attemptId}`);
      if (attempt.outcome !== "unknown" || attempt.disposition) throw new Error("Only an unresolved unknown attempt can be resolved");
      // Rechecked in the write: a retry that could reopen nothing would hide the attempt and send nothing.
      if (disposition === "retry" && !canRetry(attempt)) throw new Error("Nothing in this notice can be sent again: notices are off or its cards are no longer stale. Accept the loss instead.");
      updateAttempt(attemptId, attempt.tracker_id, "disposition=?, disposition_at=?", disposition, nowIso());
    })();
    log(`attention attempt ${attemptId}: ${disposition}`);
    scheduleDrain();
  }
  const log = (message: string) => bb.log.info(message);

  /**
   * The manager is told only about a PR closed without merging. Items of the other signals that an older version had put in an attempt that
   * is `claimed` but not yet sending are withdrawn (done), so they are never sent and the executor reminder is no longer gated by them. An
   * attempt already `sending` or `unknown` is left to the existing recovery: a message that may exist is never resent. Unclaimed items need
   * nothing: the claim no longer selects their signals.
   */
  function withdrawDroppedSignals(): number {
    const dropped = db.prepare<[], { attempt_id: string; occurrence_id: string }>(
      `SELECT i.attempt_id, i.occurrence_id FROM attention_attempt_items i JOIN attention_attempts a ON a.attempt_id=i.attempt_id JOIN manager_attention o ON o.id=i.occurrence_id
       WHERE a.outcome='claimed' AND o.kind='${ATTENTION_KIND}' AND o.signal NOT IN (${MANAGER_SIGNALS.map((signal) => `'${signal}'`).join(", ")})`).all();
    const at = nowIso();
    let count = 0;
    for (const item of dropped) count += db.prepare<[string, string, string]>("INSERT OR IGNORE INTO attention_withdrawals(attempt_id, occurrence_id, state, at, reason) VALUES (?,?,'done',?,'only a PR closed without merging reaches the manager')").run(item.attempt_id, item.occurrence_id, at).changes;
    if (count) log(`attention: ${count} stale-status item(s) of a signal that no longer reaches the manager were withdrawn before sending`);
    return count;
  }

  function register() {
    // Before the startup reconciliation and the first drain, so no legacy Shadow row is ever read as live.
    normalizeLegacyModes(db);
    withdrawDroppedSignals();
    db.prepare<[string, string]>("UPDATE manager_attention SET executor_state='unknown', executor_at=?, eligible_at=MAX(eligible_at,?) WHERE executor_state='sending'").run(nowIso(), new Date(Date.now() + 600_000).toISOString());
    const stops = [onAttentionChanged(notifyChanged), onTrackerDirty(scheduleScan)];
    // The settings follow the configured manager: an event for any other thread changes nothing.
    for (const type of ["thread.archived", "thread.unarchived", "thread.deleted"] as const) {
      bb.events.on(type, ({ thread }) => {
        invalidateLookups();
        if (type === "thread.deleted") recordDeletion(thread.id);
        for (const { tracker_id } of db.prepare<[string], { tracker_id: string }>("SELECT tracker_id FROM attention_manager WHERE manager=?").all(thread.id)) publishSettingsChanged(bb, tracker_id);
      });
    }
    bb.background.schedule("attention-reconcile", RECONCILE_CRON, () => reconcileAll());
    bb.onDispose(() => {
      closed = true;
      for (const stop of stops) stop();
      clearTimeout(drainTimer); clearTimeout(scanTimer); clearTimeout(eligibleTimer);
      instances.delete(bb);
    });
    // Events are not replayed: settle what a restart left half-sent without delaying plugin load.
    void reconcileAll().catch(warn);
  }

  /** A send another attention kind makes: while it runs, recovery leaves its attempt alone. */
  function track(attemptId: string, job: () => Promise<void>): Promise<void> {
    const run = job().catch(warn).finally(() => inflight.delete(attemptId));
    inflight.set(attemptId, run);
    return run;
  }

  return { register, drain, drainTracker, nextEligibleDelay, recordReceipt, track, recoverLate, reconcileAll, settleSwitchOff, setMode, resolveAttempt, canRetry, scheduleDrain, recover, abandon, lookupManager, invalidateLookups, lookupGeneration: () => epoch };
}
