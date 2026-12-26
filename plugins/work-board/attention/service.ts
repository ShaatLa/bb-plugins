import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { searchAttentionMarker, serialPerThread, type HistoryCursor, type Receipt } from "../steer";
import { errorMessage } from "../shared/errors";
import { managerProblemText, type ManagerLookup } from "../shared/attention";
import { publishSettingsChanged } from "../api";
import { isSideChatShapedThread } from "../shared/side-chat";
import { bumpRev } from "./ledger";
import { configuredManager } from "./modes";
import { standaloneEnvelope } from "../notices/envelope";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const attentionMarker = (batchId: string) => `<!-- work-board-attention:${batchId} -->`;
const RECONCILE_CRON = "*/10 * * * *";
/** An inline send whose accepted-input event never arrives stops being "sending" and becomes unknown. */
export const PENDING_INLINE_MS = 10 * 60_000;
export const LATE_SEARCH_MS = 10 * 60_000;
const LATE_SEARCH_BATCH = 20;
/** An unreadable history gives an attempt up as unknown after this many failed passes spread over at least this long. */
export const HISTORY_ERROR_PASSES = 5;
export const HISTORY_ERROR_SPAN_MS = 30 * 60_000;

interface AttemptRow {
  attempt_id: string;
  tracker_id: string;
  kind: string;
  generation: number;
  batch_id: string;
  recipient_thread_id: string;
  /** `parent` is a lead's own reminder; old attempts may carry `sweep_fallback`. */
  recipient_source: "manager" | "sweep_fallback" | "parent";
  started_at: string;
  transport_started_at: string | null;
  outcome: string;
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

  /** Startup and the ten-minute pass: settle interrupted withdrawals and late receipts, and re-read the managers. */
  async function reconcileAll(): Promise<void> {
    // Resolve interrupted withdrawals even when notices were switched off after they began.
    for (const { tracker_id } of db.prepare<[], { tracker_id: string }>("SELECT DISTINCT a.tracker_id FROM attention_attempts a JOIN attention_withdrawals w ON w.attempt_id=a.attempt_id WHERE w.state='pending'").all())
      await recover(tracker_id, false, false).catch(warn);
    // Late receipts for unknown attempts are looked for whatever the mode, so a switch-off never strands them;
    // this pass is the periodic one, so it is not throttled.
    for (const { tracker_id } of db.prepare<[], { tracker_id: string }>("SELECT DISTINCT tracker_id FROM attention_attempts WHERE outcome='unknown'").all())
      await recoverLate(tracker_id).catch(warn);
    for (const { tracker_id } of db.prepare<[], { tracker_id: string }>("SELECT tracker_id FROM attention_manager WHERE manager IS NOT NULL").all())
      await refreshManagerStatus(tracker_id).catch(warn);
  }

  function register() {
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
      instances.delete(bb);
    });
    // Events are not replayed: settle what a restart left half-sent without delaying plugin load.
    void reconcileAll().catch(warn);
  }

  /** A send of a notice: while it runs, recovery leaves its attempt alone. */
  function track(attemptId: string, job: () => Promise<void>): Promise<void> {
    const run = job().catch(warn).finally(() => inflight.delete(attemptId));
    inflight.set(attemptId, run);
    return run;
  }

  return { register, recordReceipt, track, recoverLate, reconcileAll, recover, abandon, lookupManager, invalidateLookups, lookupGeneration: () => epoch };
}
