import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { publishProjectsChanged, publishSettingsChanged } from "../api";
import { HISTORY_ERROR_PASSES, HISTORY_ERROR_SPAN_MS, LATE_SEARCH_MS, PENDING_INLINE_MS } from "../attention/service";
import { configuredManager, getModeRow } from "../attention/modes";
import { ATTENTION_KIND } from "../attention/observe";
import { getChecksEnvironment } from "../global-settings";
import { errorMessage } from "../shared/errors";
import { deliverWithReceipt, searchAttentionMarker, type HistoryCursor, type Receipt as SteerReceipt } from "../steer";
import { CHECK_FIELDS, CHECKS_PREFIX, completeConfig, effectiveConfig, parseField, readDraft, writeEnabled, writeField, type CheckField, type ChecksConfig } from "./config";
import { checksHistory } from "./history";
import { scanArchivedWorktrees, scanTuning, type ScanProject } from "./archived-worktrees";
import { formatNotification } from "./notification";
import { agentHubEnabled, callNotice, choosePayload, classifyNoticeError, noticeTitle, type NoticeReply } from "./notice";
import { assertNoOtherOwner, isDraining, owners, runs, stateMismatch } from "./ownership";
import { parseAlert, reportContents, splitFindings, staleStatusKind } from "./reports";
import { openEpisodes } from "./alerts";
import type { AlertEpisode, OwedFailure } from "./store";
import { CheckoutRefreshError, execute, KILL_GRACE_MS, GIT_TIMEOUT_MS } from "./runner";
import { checksStore, type AttemptRow, type NoticeRow, type State } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const MAX_REFRESH_BACKOFF_MS = 3_600_000;
const LATE_SEARCH_BATCH = 20;
const PUSH_TITLE = "Repository checks: manager unreachable";
const repositoryUrl = z.string().min(1).max(2000).refine((url) => !url.startsWith("-"));
const MANAGER_UNSET = "Manager is unset. Set the manager field to an available thread ID.";
const NOTICE_WAITING = "Waiting for Agent Hub to confirm the notice";
const NOTICE_UNKNOWN = "Notice outcome unknown: Agent Hub may already have it. Choose Retry to send the report to the manager; it may duplicate.";
export const checksMarker = (reportId: string, attemptId: string) => `<!-- work-board-checks:${reportId}:${attemptId} -->`;

/** Tests shorten these; production uses the defaults of the 0.61 recovery and the 60 s Git limit. */
export const checksTuning = { lateSearchMs: LATE_SEARCH_MS, gitTimeoutMs: GIT_TIMEOUT_MS, killGraceMs: KILL_GRACE_MS };

type Outcome = { status: "none" | "cleared" | "blocked"; error?: string };
type Freshness = { trackerId: string; link: string; manager: string; config: string; context: string; runtimeContext: string; keys: Set<string> };
const instances = new WeakMap<BbPluginApi, ReturnType<typeof createService>>();
export function checksService(bb: BbPluginApi): ReturnType<typeof createService> {
  const found = instances.get(bb);
  if (found) return found;
  const created = createService(bb);
  instances.set(bb, created);
  return created;
}

function createService(bb: BbPluginApi) {
  const db: Database = bb.storage.database();
  const store = checksStore(db);
  const history = checksHistory(db);
  const controller = new AbortController();
  const lateSearchedAt = new Map<string, number>();
  bb.onDispose(() => { controller.abort(); instances.delete(bb); });

  const tracker = (trackerId: string) => {
    const row = db.prepare<[string], { link: string | null; prefix: string }>("SELECT linked_bb_project_id AS link, prefix FROM projects WHERE id=?").get(trackerId);
    if (!row) throw new Error(`Project not found: ${trackerId}`);
    return row;
  };
  const dataDir = () => {
    const file = db.prepare<[], { name: string; file: string }>("PRAGMA database_list").all().find((row) => row.name === "main")?.file;
    if (!file) throw new Error("Repository checks need a file-backed database");
    return dirname(file);
  };
  /** Explicit commands (UI, CLI, config) keep the wide channel; only the scheduled tick uses the settings-only one. */
  const changed = (trackerId: string) => publishProjectsChanged(bb, trackerId);
  const tickChanged = (trackerId: string) => publishSettingsChanged(bb, trackerId);

  /** The manager as a recipient of a report: a missing, archived, deleted, failed or unreachable thread cannot receive one. */
  async function usableManager(manager: string) {
    const thread = await bb.sdk.threads.get({ threadId: manager });
    if (!thread || thread.archivedAt || thread.deletedAt) throw new Error("Manager missing, archived or deleted. Set the manager field to an available thread ID.");
    if (thread.status === "error" || thread.runtime.displayStatus === "error") throw new Error("Manager thread failed. Recover the thread or set the manager field to an available thread ID.");
    if (thread.runtime.displayStatus === "waiting-for-host") throw new Error("Manager host unreachable. Bring the host online or set the manager field to an available thread ID.");
  }

  async function push(link: string, state: State, error: unknown) {
    try {
      await bb.sdk.plugins.callRpc({ pluginId: "push-notifications", method: "notifications.send", input: { title: PUSH_TITLE, body: `${link}: ${String(error)}` }, outputSchema: z.unknown() });
      state.pushError = null;
    } catch (alert) {
      if (controller.signal.aborted) throw alert;
      state.pushError = String(alert);
      bb.log.error(`Repository checks push failed: ${String(alert)}`);
    }
  }

  const committedFor = (trackerId: string, link: string): Buffer | null => {
    const row = store.delivery(trackerId);
    return row?.committed && row.committed_project === link ? row.committed : null;
  };

  /**
   * Admission of the tracker: `validate` states the caller's own conditions and `apply` takes effect (enable, or reserve the run),
   * both in one synchronous transaction, so overlapping admissions cannot both win.
   */
  const admit = (trackerId: string, validate: (link: string | null) => void, apply: (link: string) => void) => db.transaction(() => {
    const { link } = tracker(trackerId);
    validate(link);
    if (!link) throw new Error("Link a bb project to this tracker first.");
    apply(link);
  })();
  /** A tick that finds nothing to do (busy, idle, another owner) returns quietly, as it always has. */
  class Skipped extends Error {}

  function proofValid(proof: Freshness | undefined, row: NonNullable<ReturnType<typeof store.delivery>>, manager: string | null): boolean {
    const keys = splitFindings(row.pending_body ?? "").alerts;
    if (!keys.length) return true;
    if (!proof || manager !== proof.manager || tracker(proof.trackerId).link !== proof.link || row.pending_project !== proof.link) return false;
    const staged = (store.state(proof.trackerId).alertOutbox ?? []).filter((episode) => episode.report === row.report_id && episode.state === "staged");
    if (staged.some((episode) => episode.context !== undefined && episode.context !== proof.context)) return false;
    const draft = readDraft(db, proof.trackerId), config = completeConfig(draft), current = store.delivery(proof.trackerId);
    return draft.enabled && config.ok && JSON.stringify(config.config) === proof.config && configuredManager(db, proof.trackerId) === proof.manager &&
      current?.report_id === row.report_id && current.pending_tick === row.pending_tick && current.pending_body === row.pending_body && current.pending_exit === row.pending_exit &&
      (current.pending_snapshot?.equals(row.pending_snapshot ?? Buffer.alloc(0)) ?? row.pending_snapshot === null) && keys.every((key) => proof.keys.has(key));
  }

  /** Re-read host-owned inputs immediately before a guarded write; a failed read cannot establish freshness. */
  async function verifyHost(proof: Freshness | undefined, row: NonNullable<ReturnType<typeof store.delivery>>): Promise<boolean> {
    if (!splitFindings(row.pending_body ?? "").alerts.length) return true;
    if (!proof) return false;
    try {
      const config = completeConfig(readDraft(db, proof.trackerId));
      if (!config.ok) return false;
      const remote = config.config.remote ?? (await bb.sdk.projects.get({ projectId: proof.link }))?.gitRemoteUrl;
      const { bbCli, runtimePath } = await getChecksEnvironment(bb);
      return JSON.stringify([remote, bbCli, runtimePath]) === proof.runtimeContext;
    } catch { return false; }
  }

  // ---- delivery -------------------------------------------------------------------------------------------------

  // ---- the alert outbox ----------------------------------------------------------------------------------------

  /** An episode the manager has not been told of: waiting for the slot, or staged in a report that was not accepted and whose outcome is not unknown. */
  const alertUnsent = (episode: AlertEpisode) => episode.state === "pending" || (episode.state === "staged" && !reportUnknown(episode.report));
  const reportUnknown = (reportId: string | undefined) => !!reportId && (db.prepare<[string, string], { n: number }>("SELECT (SELECT COUNT(*) FROM checks_attempts WHERE report_id = ? AND outcome = 'unknown') + (SELECT COUNT(*) FROM checks_notice_attempts WHERE report_id = ? AND outcome = 'unknown') AS n").get(reportId, reportId)!.n > 0);
  /** Closed episodes are history: the newest few stay for the status. */
  const pruneOutbox = (outbox: AlertEpisode[]) => { const closed = outbox.filter((episode) => episode.state !== "pending" && episode.state !== "staged"); const drop = new Set(closed.slice(0, Math.max(0, closed.length - 20))); return outbox.filter((episode) => !drop.has(episode)); };
  const consumeRetry = (trackerId: string, reportId: string, state: State, except = "", started = false) => {
    if (!started && state.retryReportId !== reportId) return;
    db.transaction(() => {
      store.supersedeOpen(trackerId, reportId, except);
      store.supersedeOpenNotices(trackerId, reportId, except);
      delete state.retryReportId;
      store.save(trackerId, state);
    })();
  };
  /** Rebuild only a report for which every previous write is known not to have landed. */
  function rebuildUnsent(trackerId: string, state: State, tickId: string, proof?: Freshness) {
    const row = store.delivery(trackerId);
    if (!row?.report_id || !splitFindings(row.pending_body ?? "").alerts.length) return;
    const uncertain = store.attempts(trackerId, row.report_id).some((a) => ["sending", "unknown", "superseded", "appended", "queued", "inline"].includes(a.outcome)) ||
      store.notices(trackerId, row.report_id).some((a) => ["sending", "unknown", "superseded", "accepted"].includes(a.outcome));
    if (uncertain) return;
    const alerts = splitFindings(row.pending_body ?? "").alerts;
    const keep = proof ? alerts.filter((key) => proof.keys.has(key) && (state.alertOutbox ?? []).some((episode) => episode.report === row.report_id && episode.key === key && episode.context === proof.context)) : [];
    if (keep.length === alerts.length) return;
    const body = (row.pending_body ?? "").split(/\r?\n/).filter((line) => !parseAlert(line)).join("\n").trim();
    const hasFailure = (row.pending_exit ?? 0) >= 2;
    const newId = randomUUID();
    const disabled = !readDraft(db, trackerId).enabled;
    if (disabled) state.alertKeys = state.alertKeys?.filter((key) => !alerts.includes(key));
    state.alertOutbox = state.alertOutbox?.map((episode) => {
      if (episode.report !== row.report_id || episode.state !== "staged") return episode;
      if (keep.includes(episode.key)) return { ...episode, report: newId };
      return { ...episode, state: disabled || (proof && episode.context === proof.context && !proof.keys.has(episode.key)) ? "waived" : "pending", report: undefined };
    });
    for (const episode of state.owedFailures ?? []) if (episode.report === row.report_id) episode.report = hasFailure ? newId : undefined;
    db.transaction(() => {
      db.prepare("UPDATE checks_delivery SET report_id=NULL, pending_project=NULL, pending_exit=NULL, pending_tick=NULL, pending_body=NULL, pending_snapshot=NULL, pending_at=NULL WHERE tracker_id=? AND report_id=?").run(trackerId, row.report_id);
      if (hasFailure || keep.length) store.stage(trackerId, { reportId: newId, project: row.pending_project!, exit: row.pending_exit ?? 1, tick: tickId, body: `${body ? `${body}\n` : ""}${keep.map((key) => `ALERT ${key}\n`).join("")}`, snapshot: row.pending_snapshot });
      store.save(trackerId, state);
    })();
  }
  /** The accepted report's episodes are sent; the state is a copy that is published only after the commit. */
  const settleEpisodes = (state: State, reportId: string, to: AlertEpisode["state"]) => { state.alertOutbox = state.alertOutbox?.map((episode) => (episode.report === reportId && episode.state === "staged" ? { ...episode, state: to } : episode)); };

  /**
   * The accepted (or waived) report's failure episodes are reported. "Reported to the manager" is set only on the open current episode, and only if it is
   * one of them: a closed episode never suppresses a later one. A staged failure report without episodes (written before them) covers the open one.
   */
  const settleFailures = (state: State, reportId: string, code: number, fingerprint: string, manager: string | undefined) => {
    const mine = (state.owedFailures ?? []).filter((episode) => episode.report === reportId);
    state.owedFailures = state.owedFailures?.filter((episode) => episode.report !== reportId);
    const current = state.currentFailure;
    if (!current || !(mine.some((episode) => episode.id === current.id) || (!mine.length && code >= 2))) return;
    current.manager = manager;
    state.lastFailure = { fingerprint, ...(manager ? { manager } : {}) };
  };

  /**
   * Durable delivery: promote the candidate, clear the pending report and record the delivery, in one transaction. First confirmed
   * receipt wins. The new state is built on a copy and published into the caller's object only after the commit, so a failed
   * promotion leaves both the database and the in-memory state as they were.
   */
  function accept(attempt: AttemptRow, receipt: Extract<SteerReceipt, { outcome: "appended" | "queued" | "inline" }>, state: State, tickId: string): boolean {
    let next: State | undefined;
    const accepted = db.transaction(() => {
      const row = store.delivery(attempt.tracker_id);
      if (!row?.report_id || row.report_id !== attempt.report_id) {
        // The report is delivered already (or reset): a late receipt acknowledges nothing.
        store.advance(attempt.attempt_id, ["sending", "unknown"], "outcome='superseded'");
        return false;
      }
      const at = new Date().toISOString();
      store.advance(attempt.attempt_id, ["sending", "unknown", "superseded"], "outcome=?, queued_message_id=?, inline_event_ref=?, accepted_at=COALESCE(accepted_at, ?)",
        receipt.outcome, receipt.outcome === "inline" ? null : receipt.queuedMessageId, receipt.outcome === "inline" ? receipt.inlineEventRef : null, at);
      store.supersedeOpen(attempt.tracker_id, row.report_id, attempt.attempt_id);
      store.supersedeOpenNotices(attempt.tracker_id, row.report_id);
      const code = row.pending_exit ?? 0;
      const { fingerprint, changes } = reportContents(code, row.pending_body ?? "");
      next = structuredClone(state);
      delete next.retryReportId;
      settleEpisodes(next, row.report_id, "sent");
      // The baseline belongs to the manager this attempt was sent to, not to whatever the setting says now.
      settleFailures(next, row.report_id, code, fingerprint, attempt.manager_thread_id);
      if (code < 2) next.lastReport = { fingerprint, changes, at: Date.now(), manager: attempt.manager_thread_id };
      next.deliveredAt = Date.now(); next.deliveredTickId = row.pending_tick ?? undefined; next.deliveredReportId = row.report_id;
      next.deliveredTo = attempt.manager_thread_id;
      // The paths of the delivered report are reported now, in the same transaction as the promotion.
      next.receipt = { mode: receipt.outcome, id: receipt.outcome === "inline" ? receipt.inlineEventRef : receipt.queuedMessageId };
      // The delivery problem this acceptance resolves goes; an execution failure (script or refresh) stays.
      next.deliveryError = null; next.managerError = null; next.pushError = null; next.fallbackReason = null;
      store.promote(attempt.tracker_id, row.report_id);
      history.delivered(tickId);
      store.save(attempt.tracker_id, next);
      return true;
    })();
    return publish(accepted, next, state);
  }

  /** Publishes a committed state into the caller's object. */
  function publish(accepted: boolean, next: State | undefined, state: State): boolean {
    if (accepted && next) { for (const key of Object.keys(state)) delete (state as Record<string, unknown>)[key]; Object.assign(state, next); }
    return accepted;
  }

  /**
   * The notice route's acceptance, guarded by the report id like `accept`: any valid `{ id, created }` reply counts, since a replay can be the
   * call that creates the item. The baseline belongs to the manager at the first call (none when it was unset), and no Work Board push goes out.
   */
  function acceptNotice(notice: NoticeRow, reply: NoticeReply, state: State, tickId: string, covered: readonly { key: string; at: number }[] = []): boolean {
    let next: State | undefined;
    const accepted = db.transaction(() => {
      const row = store.delivery(notice.tracker_id);
      if (!row?.report_id || row.report_id !== notice.report_id) {
        store.advanceNotice(notice.attempt_id, ["sending", "unknown"], "outcome='superseded'");
        return false;
      }
      if (!store.advanceNotice(notice.attempt_id, ["sending", "unknown"], "outcome='accepted', notice_id=?, accepted_at=?", reply.id, new Date().toISOString())) return false;
      store.supersedeOpen(notice.tracker_id, row.report_id);
      store.supersedeOpenNotices(notice.tracker_id, row.report_id, notice.attempt_id);
      const code = row.pending_exit ?? 0;
      const { fingerprint, changes } = reportContents(code, row.pending_body ?? "");
      const manager = notice.manager_thread_id ? { manager: notice.manager_thread_id } : {};
      next = structuredClone(state);
      delete next.retryReportId;
      settleEpisodes(next, row.report_id, "sent");
      if (reply.created) next.alertOutbox = next.alertOutbox?.map((episode) => episode.state === "pending" && covered.some((entry) => entry.key === episode.key && entry.at === episode.at) ? { ...episode, state: "sent" } : episode);
      settleFailures(next, row.report_id, code, fingerprint, notice.manager_thread_id ?? undefined);
      if (code < 2) next.lastReport = { fingerprint, changes, at: Date.now(), ...manager };
      next.deliveredAt = Date.now(); next.deliveredTickId = row.pending_tick ?? undefined; next.deliveredReportId = row.report_id;
      next.deliveredTo = "agent-hub";
      next.receipt = { mode: "notice", id: reply.id };
      next.deliveryError = null; next.pushError = null;
      store.promote(notice.tracker_id, row.report_id);
      history.delivered(tickId);
      history.noticed(tickId);
      store.save(notice.tracker_id, next);
      return true;
    })();
    return publish(accepted, next, state);
  }

  /** One bounded pass of the history search for an attempt's marker; a pass that cannot read is counted, and enough of them give up. */
  async function search(attempt: AttemptRow) {
    const read = attempt.recovery_cursor;
    const cursor = read ? (JSON.parse(read) as HistoryCursor) : {};
    const result = await searchAttentionMarker(bb, attempt.manager_thread_id, attempt.marker, attempt.started_at, cursor);
    let saved = result.cursor, unreadable = false;
    if (result.error !== undefined) {
      const errors = cursor.errors ?? { count: 0, since: new Date().toISOString(), last: "" };
      saved = { ...result.cursor, errors: { count: errors.count + 1, since: errors.since, last: result.error } };
      unreadable = saved.errors!.count >= HISTORY_ERROR_PASSES && Date.now() - Date.parse(saved.errors!.since) >= HISTORY_ERROR_SPAN_MS;
    }
    const written = db.prepare<[string, string, string | null]>("UPDATE checks_attempts SET recovery_cursor=? WHERE attempt_id=? AND recovery_cursor IS ?").run(JSON.stringify(saved), attempt.attempt_id, read).changes > 0;
    return { ...result, unreadable: written && unreadable, complete: written && result.complete, error: saved.errors?.last };
  }

  async function markUnknown(attempt: AttemptRow, reason: string, state: State, link: string) {
    // The outcome and its count commit together: a failure between them leaves neither.
    const marked = db.transaction(() => {
      if (!store.advance(attempt.attempt_id, ["sending"], "outcome='unknown', error=?", reason)) return false;
      history.deliveryUnknown(attempt.tick_id);
      return true;
    })();
    if (!marked) return;
    state.deliveryError = `Delivery outcome unknown (${reason}). Choose Retry in the repository checks settings to send the report again; it may duplicate.`;
    await push(link, state, new Error(state.deliveryError));
  }

  const isConfirmed = (receipt: SteerReceipt): receipt is Extract<SteerReceipt, { outcome: "appended" | "queued" | "inline" }> =>
    receipt.outcome === "appended" || receipt.outcome === "queued" || receipt.outcome === "inline";

  /** Settles what a stored attempt can still tell: open attempts every pass, unknown and superseded ones as late evidence. */
  async function settle(trackerId: string, link: string, reportId: string, state: State, tickId: string) {
    const stillPending = () => store.delivery(trackerId)?.report_id === reportId;
    for (const listed of store.attempts(trackerId, reportId, ["sending"])) {
      if (!stillPending()) return;
      const attempt = store.attempt(listed.attempt_id);
      if (!attempt || attempt.outcome !== "sending") continue;
      const { receipt, complete, unreadable, error } = await search(attempt);
      if (receipt && isConfirmed(receipt)) accept(attempt, receipt, state, tickId);
      else if (unreadable) await markUnknown(attempt, `History unreadable: ${error}`, state, link);
      // No evidence is a conclusion only once the whole history back to the attempt's start has been read, and an inline send gets its grace.
      else if (complete && (!attempt.pending_since || Date.now() - Date.parse(attempt.pending_since) > PENDING_INLINE_MS)) await markUnknown(attempt, "No evidence of acceptance after a restart or timeout", state, link);
    }
    const late = store.attempts(trackerId, reportId, ["unknown", "superseded"])
      .filter((attempt) => Date.now() - (lateSearchedAt.get(attempt.attempt_id) ?? 0) >= checksTuning.lateSearchMs)
      .sort((a, b) => (lateSearchedAt.get(a.attempt_id) ?? 0) - (lateSearchedAt.get(b.attempt_id) ?? 0))
      .slice(0, LATE_SEARCH_BATCH);
    for (const listed of late) {
      if (!stillPending()) return;
      lateSearchedAt.set(listed.attempt_id, Date.now());
      const attempt = store.attempt(listed.attempt_id);
      if (!attempt || !["unknown", "superseded"].includes(attempt.outcome)) continue;
      const { receipt } = await search(attempt);
      if (receipt && isConfirmed(receipt)) accept(attempt, receipt, state, tickId);
    }
  }

  /** The report stays pending on this pass: counted on its staged tick and pushed, with the notice route's problem (if any) in the alert. */
  async function deliveryFailed(link: string, state: State, pendingTick: string, error: unknown, note?: string): Promise<Outcome> {
    state.managerError = String(error);
    history.deliveryFailed(pendingTick);
    await push(link, state, note ? `${String(error)} (${note})` : error);
    return { status: "blocked", error: String(error) };
  }

  // ---- notice route ---------------------------------------------------------------------------------------------

  /** One call of the receiver for a stored row. Only the first call can prove a refusal; a replay that fails proves nothing. */
  async function tryNotice(notice: NoticeRow, markdown: string, state: State, tickId: string, first: boolean, proof?: Freshness):
    Promise<{ kind: "reply"; accepted: boolean } | { kind: "refused" | "unavailable" | "possible" | "skipped"; error: string }> {
    let reply: NoticeReply;
    const row = store.delivery(notice.tracker_id)!;
    if (!(await verifyHost(proof, row))) return { kind: "skipped", error: "Repository alert freshness could not be verified." };
    if (!proofValid(proof, row, notice.manager_thread_id)) return { kind: "skipped", error: "Repository alert freshness could not be verified." };
    const deliveredKeys = new Set(splitFindings(row.pending_body ?? "").alerts);
    const covered = (state.alertOutbox ?? []).filter((episode) => episode.state === "pending" && episode.context === proof?.context && deliveredKeys.has(episode.key) && proof?.keys.has(episode.key)).map(({ key, at }) => ({ key, at }));
    if (first && state.retryReportId === notice.report_id) {
      // The new call may be refused or lose its reply; neither outcome resolves earlier unknown evidence.
      const next = structuredClone(state);
      delete next.retryReportId;
      store.save(notice.tracker_id, next);
      publish(true, next, state);
    }
    try {
      reply = await callNotice(bb, controller.signal, { tickId: notice.tick_id, projectId: notice.bb_project_id, threadId: notice.manager_thread_id, title: noticeTitle(tracker(notice.tracker_id).prefix), markdown });
    } catch (error) {
      if (controller.signal.aborted) throw error;
      const kind = first ? classifyNoticeError(error) : "possible";
      if (kind !== "possible") store.advanceNotice(notice.attempt_id, ["sending"], "outcome=?, error=?", kind, errorMessage(error));
      return { kind, error: errorMessage(error) };
    }
    return { kind: "reply", accepted: acceptNotice(notice, reply, state, tickId, covered) };
  }

  /** A replay that proved nothing is a pass; enough of them over enough time end the row as unknown, with one count and one push. */
  async function recordPass(notice: NoticeRow, error: string, state: State, link: string) {
    const firstErrorAt = notice.first_error_at ?? new Date().toISOString();
    const passes = notice.passes + 1;
    const exhausted = passes >= HISTORY_ERROR_PASSES && Date.now() - Date.parse(firstErrorAt) >= HISTORY_ERROR_SPAN_MS;
    // The terminal diagnostic is saved with the outcome and its count, on a copy published after the commit: a stop in between never leaves Retry with the old message.
    let next: State | undefined;
    const marked = db.transaction(() => {
      if (!store.advanceNotice(notice.attempt_id, ["sending"], "outcome=?, error=?, passes=?, first_error_at=?", exhausted ? "unknown" : "sending", error, passes, firstErrorAt)) return false;
      if (!exhausted) return false;
      history.deliveryUnknown(store.delivery(notice.tracker_id)?.pending_tick ?? notice.tick_id);
      next = structuredClone(state); next.deliveryError = NOTICE_UNKNOWN;
      store.save(notice.tracker_id, next);
      return true;
    })();
    if (!marked) return;
    publish(true, next, state);
    // The late-evidence interval starts at the transition: the row is not replayed again in this pass.
    lateSearchedAt.set(notice.attempt_id, Date.now());
    await push(link, state, new Error(NOTICE_UNKNOWN));
  }

  /** Replays a stored row with its original key; the receiver keeps the first body, so only the staged bytes are needed again. */
  async function replayNotice(notice: NoticeRow, state: State, tickId: string, proof?: Freshness) {
    const row = store.delivery(notice.tracker_id)!;
    const payload = choosePayload(formatNotification(row.pending_exit ?? 0, row.pending_body ?? ""), row.pending_body ?? "");
    return "tooLarge" in payload ? { kind: "possible" as const, error: payload.tooLarge } : tryNotice(notice, payload.markdown, state, tickId, false, proof);
  }

  /** Open notice rows of the report: `sending` ones every pass, `unknown` ones as late evidence. */
  async function settleNotices(trackerId: string, link: string, reportId: string, state: State, tickId: string, proof?: Freshness) {
    const stillPending = () => store.delivery(trackerId)?.report_id === reportId;
    // Read before the replays below, so a row that becomes unknown in this pass is not replayed again in it.
    const late = store.notices(trackerId, reportId, ["unknown"]);
    for (const listed of store.notices(trackerId, reportId, ["sending"])) {
      if (!stillPending()) return;
      const notice = store.notice(listed.attempt_id);
      if (!notice || notice.outcome !== "sending") continue;
      const row = store.delivery(trackerId)!;
      if (!proofValid(proof, row, notice.manager_thread_id)) {
        const diagnostic = "Notice withheld: repository alert freshness could not be verified. Choose Retry or Waive.";
        store.advanceNotice(notice.attempt_id, ["sending"], "outcome='unknown', error=?", diagnostic);
        state.deliveryError = diagnostic;
        store.save(trackerId, state);
        continue;
      }
      const result = await replayNotice(notice, state, tickId, proof);
      if (result.kind === "skipped") {
        store.advanceNotice(notice.attempt_id, ["sending"], "outcome='unknown', error=?", result.error);
        state.deliveryError = `${result.error} Choose Retry or Waive.`;
        store.save(trackerId, state);
      }
      if (result.kind === "possible") await recordPass(notice, result.error, state, link);
    }
    for (const listed of late) {
      if (!stillPending()) return;
      if (state.retryReportId === reportId) continue;
      if (!proofValid(proof, store.delivery(trackerId)!, listed.manager_thread_id)) continue;
      if (Date.now() - (lateSearchedAt.get(listed.attempt_id) ?? 0) < checksTuning.lateSearchMs) continue;
      lateSearchedAt.set(listed.attempt_id, Date.now());
      await replayNotice(listed, state, tickId, proof);
    }
  }

  /**
   * The fresh manager attempt failed for certain: the same staged report goes to Agent Hub as a notice, written before the call. Without
   * Agent Hub, after a refusal, or when the report is too large, it stays pending and is pushed.
   */
  async function fallback(trackerId: string, link: string, state: State, tickId: string, error: unknown, manager: string | null, proof?: Freshness): Promise<Outcome> {
    const row = store.delivery(trackerId)!;
    const stagedTick = row.pending_tick ?? tickId;
    // A refusal suppresses the payload (a same-key replay is refused the same way); `unavailable` rows do not, so an upgraded receiver is tried again.
    if (store.notices(trackerId, row.report_id!).some((notice) => ["sending", "accepted", "refused"].includes(notice.outcome) || (notice.outcome === "unknown" && state.retryReportId !== row.report_id))) return deliveryFailed(link, state, stagedTick, error);
    if (!(await agentHubEnabled(bb, controller.signal))) return deliveryFailed(link, state, stagedTick, error);
    if (!proofValid(proof, row, manager)) return { status: "blocked", error: "Repository alert freshness could not be verified." };
    const payload = choosePayload(formatNotification(row.pending_exit ?? 0, row.pending_body ?? ""), row.pending_body ?? "");
    const attemptId = randomUUID();
    const priorKey = store.notices(trackerId, row.report_id!)[0]?.tick_id;
    const collision = db.prepare<[string, string], { n: number }>("SELECT COUNT(*) AS n FROM checks_notice_attempts WHERE tick_id=? AND report_id<>?").get(stagedTick, row.report_id!)!.n > 0;
    const noticeKey = priorKey ?? (collision ? `${stagedTick}:${row.report_id}` : stagedTick);
    const base = { attempt_id: attemptId, tracker_id: trackerId, report_id: row.report_id!, tick_id: noticeKey, bb_project_id: link, manager_thread_id: manager };
    // The opening state is built on a copy, saved with the row and published after the commit: a failed insert leaves no fallback reason behind.
    const opening = structuredClone(state);
    opening.managerError = String(error); opening.fallbackReason = String(error);
    if ("tooLarge" in payload) {
      db.transaction(() => { store.openNotice(base, "refused", payload.tooLarge); store.save(trackerId, opening); })();
      publish(true, opening, state);
      return deliveryFailed(link, state, stagedTick, error, `notice not sent: ${payload.tooLarge}`);
    }
    db.transaction(() => { store.openNotice(base); store.save(trackerId, opening); })();
    publish(true, opening, state);
    const notice = store.notice(attemptId)!;
    if (!proofValid(proof, row, manager)) {
      store.advanceNotice(attemptId, ["sending"], "outcome='unavailable', error=?", "Freshness guard skipped before transport");
      return { status: "blocked", error: "Repository alert freshness could not be verified." };
    }
    const result = await tryNotice(notice, payload.markdown, state, tickId, true, proof);
    if (result.kind === "reply") return result.accepted ? { status: "cleared" } : { status: "blocked" };
    if (result.kind === "skipped") {
      store.advanceNotice(attemptId, ["sending"], "outcome='unavailable', error=?", result.error);
      return { status: "blocked", error: result.error };
    }
    if (result.kind === "possible") {
      // The first call is not a replay: nothing is counted yet, the next tick's replay starts the bounds.
      store.advanceNotice(notice.attempt_id, ["sending"], "error=?", result.error);
      return { status: "blocked", error: `${NOTICE_WAITING} (${result.error})` };
    }
    return deliveryFailed(link, state, stagedTick, error, `Agent Hub ${result.kind === "refused" ? "refused the notice" : "cannot take notices"}: ${result.error}`);
  }

  /** A fresh attempt to the current manager: persisted before any transport call, then judged by its receipt. */
  async function dispatch(trackerId: string, link: string, state: State, tickId: string, proof?: Freshness): Promise<Outcome> {
    const row = store.delivery(trackerId)!;
    const manager = configuredManager(db, trackerId);
    try {
      if (!manager) throw new Error(MANAGER_UNSET);
      await usableManager(manager);
    } catch (error) {
      if (controller.signal.aborted) throw error;
      return fallback(trackerId, link, state, tickId, error, manager, proof);
    }
    const attemptId = randomUUID();
    store.openAttempt({ attempt_id: attemptId, tracker_id: trackerId, report_id: row.report_id!, tick_id: row.pending_tick ?? tickId, bb_project_id: link, manager_thread_id: manager, marker: checksMarker(row.report_id!, attemptId) });
    const attempt = store.attempt(attemptId)!;
    let retryStarted = false;
    const startRetry = () => {
      if (state.retryReportId !== row.report_id) return;
      delete state.retryReportId;
      store.save(trackerId, state);
      retryStarted = true;
    };
    let receipt: SteerReceipt;
    try {
      receipt = await deliverWithReceipt(bb, manager, formatNotification(row.pending_exit ?? 0, row.pending_body ?? ""), attempt.marker, { verify: () => verifyHost(proof, row), guard: () => proofValid(proof, row, manager), onWrite: startRetry, distinctSkip: true });
    } catch (error) {
      // An exception after a possible write is never a failure: the marker search decides.
      receipt = { outcome: "unknown", error: errorMessage(error) };
    }
    const unwritten = receipt.outcome === "failed" && (receipt.skipped || receipt.prewrite);
    if (unwritten && retryStarted) { state.retryReportId = row.report_id!; store.save(trackerId, state); }
    if (retryStarted && receipt.outcome !== "failed") consumeRetry(trackerId, row.report_id!, state, attemptId, true);
    if (isConfirmed(receipt)) return accept(attempt, receipt, state, tickId) ? { status: "cleared" } : { status: "blocked" };
    if (receipt.outcome === "failed") {
      store.advance(attemptId, ["sending"], "outcome='failed', error=?", receipt.error);
      if (receipt.skipped) return { status: "blocked", error: "Repository alert freshness could not be verified." };
      return fallback(trackerId, link, state, tickId, new Error(receipt.error), manager, proof);
    }
    if (receipt.outcome === "pending") {
      store.advance(attemptId, ["sending"], "pending_since=?", new Date().toISOString());
      return { status: "blocked", error: "Waiting for evidence that the manager received the report" };
    }
    store.advance(attemptId, ["sending"], "error=?", receipt.error);
    return { status: "blocked", error: `Waiting for evidence that the manager received the report (${receipt.error})` };
  }

  /** The staged report comes first, on every tick: recover an open attempt on its stored thread, or dispatch afresh to the current manager. */
  async function processPending(trackerId: string, link: string, state: State, tickId: string, proof?: Freshness): Promise<Outcome> {
    const row = store.delivery(trackerId);
    if (!row?.report_id) return { status: "none" };
    await settle(trackerId, link, row.report_id, state, tickId);
    if (store.delivery(trackerId)?.report_id !== row.report_id) return { status: "cleared" };
    await settleNotices(trackerId, link, row.report_id, state, tickId, proof);
    if (store.delivery(trackerId)?.report_id !== row.report_id) return { status: "cleared" };
    const open = store.attempts(trackerId, row.report_id, ["sending", "unknown"]);
    const retry = state.retryReportId === row.report_id;
    if (!retry && open.some((attempt) => attempt.outcome === "unknown")) return { status: "blocked", error: state.deliveryError ?? "Delivery outcome unknown. Choose Retry in the repository checks settings." };
    // A notice that may exist fences the manager route: no automatic dispatch while its outcome is uncertain.
    const notices = store.notices(trackerId, row.report_id, ["sending", "unknown"]);
    if (!retry && notices.some((notice) => notice.outcome === "unknown")) return { status: "blocked", error: state.deliveryError ?? NOTICE_UNKNOWN };
    if (notices.some((notice) => notice.outcome === "sending")) return { status: "blocked", error: NOTICE_WAITING };
    // An open attempt keeps the report: no second attempt starts while its receipt may still arrive.
    if (open.some((attempt) => attempt.outcome === "sending")) return { status: "blocked", error: "Waiting for evidence that the manager received the report" };
    return dispatch(trackerId, link, state, tickId, proof);
  }

  // ---- running --------------------------------------------------------------------------------------------------

  /** Runs the script; also returns the bb project it read (null when the lookup failed), which the worktree scan reuses. */
  async function runScript(trackerId: string, link: string, config: ChecksConfig, manager: string, committed: Buffer | null) {
    let project: ScanProject | null = null;
    let runtimeContext: string | null = null;
    try {
      project = (await bb.sdk.projects.get({ projectId: link }).catch((cause) => { throw new CheckoutRefreshError("Could not read the bb project repository settings", { cause }); })) ?? null;
      const remote = repositoryUrl.safeParse(config.remote ?? project?.gitRemoteUrl);
      if (!remote.success) throw new CheckoutRefreshError("Set a valid Git remote URL in the bb project settings");
      const { bbCli, runtimePath } = await getChecksEnvironment(bb);
      runtimeContext = JSON.stringify([remote.data, bbCli, runtimePath]);
      const result = await execute(dataDir(), trackerId, {
        remote: remote.data, branch: config.branch, script: config.script, args: config.args, timeoutSeconds: config.timeoutSeconds, snapshots: config.snapshots,
        bbProjectId: link, manager, committed, bbCli, runtimePath, gitTimeoutMs: checksTuning.gitTimeoutMs, killGraceMs: checksTuning.killGraceMs,
      }, controller.signal).catch((error) => {
        if (config.remote && error instanceof CheckoutRefreshError) throw new CheckoutRefreshError("Could not refresh the checkout from checks.remote", { cause: error });
        throw error;
      });
      return { result, refreshFailed: false, project, runtimeContext };
    } catch (error) {
      if (controller.signal.aborted) throw error;
      return { result: { code: 2, output: `ERROR ${String(error)}`, snapshot: null as Buffer | null }, refreshFailed: error instanceof CheckoutRefreshError, project, runtimeContext };
    }
  }

  /** One scheduled pass: reconcile receipts, observe the repository, and dispatch eligible reports. */
  async function scheduledTick(trackerId: string): Promise<void> {
    const { link } = tracker(trackerId);
    if (!link || runs.has(link)) return;
    // A due callback re-checks `enabled` when it starts, so disabling while it waited prevents the run.
    if (!readDraft(db, trackerId).enabled && !isDraining(db, trackerId, link)) return;
    if (owners(db, link).some((id) => id !== trackerId)) return;
    try {
      // The run is reserved in the same synchronous step that admits it.
      admit(trackerId, (current) => {
        if (!current || runs.has(current) || (!readDraft(db, trackerId).enabled && !isDraining(db, trackerId, current)) || owners(db, current).some((id) => id !== trackerId)) throw new Skipped();
        // State recorded for another bb project is refused before the project is claimed.
        const mismatch = stateMismatch(db, trackerId, current);
        if (mismatch) throw new Error(`State belongs to ${mismatch}; reset it`);
      }, (current) => { runs.set(current, trackerId); });
    } catch (error) {
      if (error instanceof Skipped || controller.signal.aborted) return;
      // Not admitted: nothing ran. The refusal is shown as the tracker's error and the next try is a minute away; no push.
      const refused = store.state(trackerId);
      refused.error = errorMessage(error); refused.nextRun = Date.now() + 60_000;
      store.save(trackerId, refused);
      tickChanged(trackerId);
      return;
    }
    const state = store.state(trackerId);
    try {
      const now = Date.now();
      const interval = effectiveConfig(readDraft(db, trackerId)).intervalMinutes * 60_000;
      state.nextRun = now + interval;
      state.bbProjectId ??= link;
      const tickId = `${trackerId}:${Math.max(now, (Number(state.tickId?.split(":")[1]) || 0) + 1)}`;
      state.tickId = tickId; state.lastRun = now;
      db.transaction(() => { history.start(trackerId, link, tickId, now); store.save(trackerId, state); })();

      rebuildUnsent(trackerId, state, tickId);
      let pending = await processPending(trackerId, link, state, tickId);
      controller.signal.throwIfAborted();
      // A busy slot keeps its own recovery and retry; the script still runs on schedule, so a failure or alert that comes and goes meanwhile is recorded and sent once the slot frees.
      let busy = pending.status === "blocked";
      if (busy) state.deliveryError = pending.error ?? state.deliveryError ?? null;
      const draft = readDraft(db, trackerId);
      if (!draft.enabled) { store.save(trackerId, state); return; }
      // A pending delivery was retried above, at the normal cadence; only a new run waits for the refresh backoff.
      if (state.refreshRetryAt && state.refreshRetryAt > Date.now()) { state.nextRun = state.refreshRetryAt; store.save(trackerId, state); return; }
      const manager = configuredManager(db, trackerId);
      if (!manager) { state.error = MANAGER_UNSET; store.save(trackerId, state); return; }
      const full = completeConfig(draft);
      if (!full.ok) { state.error = full.error; store.save(trackerId, state); return; }
      const config = full.config;

      const committed = committedFor(trackerId, link);
      const { result, refreshFailed, project, runtimeContext } = await runScript(trackerId, link, config, manager, committed);
      controller.signal.throwIfAborted();
      // Archived worktrees are scanned after the script, also after a failed one; the project is the one the script run read.
      const worktrees = project ? await scanArchivedWorktrees(bb, project, state.reportedWorktrees ?? [], state.lastMeasuredWorktree, state.worktreeRootFailures ?? [], AbortSignal.any([controller.signal, AbortSignal.timeout(scanTuning.deadlineMs)])).catch((error) => {
        controller.signal.throwIfAborted();
        bb.log.warn(`Archived worktree scan failed for ${trackerId}: ${String(error)}`);
        return null;
      }) : null;
      if (worktrees) { state.lastMeasuredWorktree = worktrees.lastMeasuredPath; state.worktreeRootFailures = worktrees.failures.length ? worktrees.failures : undefined; for (const { level, message } of worktrees.notes) bb.log[level](message); }
      // Only a complete observation of absence clears history.
      if (worktrees?.complete && state.reportedWorktrees) { const present = new Set(worktrees.present); state.reportedWorktrees = state.reportedWorktrees.filter((path) => present.has(path)); }
      const newWorktrees = worktrees?.newPaths.length ? worktrees.newPaths : undefined;
      const raw = worktrees?.lines.length ? [result.output.trimEnd(), ...worktrees.lines].filter(Boolean).join("\n") : result.output;
      let code = newWorktrees && result.code === 0 ? 1 : result.code;
      // Read only now, so a run that crossed a mode switch is judged by the mode in force when its output is. While live, Work Board's
      // attention sends stale-status notices, so the script's own lines are dropped.
      const live = getModeRow(db, trackerId).effective_mode === "live";
      let report = reportContents(code, raw, live ? { drop: staleStatusKind } : {});
      // A dropped finding is no diagnostic: exit 1 with nothing else left is a quiet run.
      if (code === 1 && report.dropped && !report.items.size && !report.diagnostics) { code = 0; report = reportContents(0, report.body); }
      const output = report.body;
      state.exitCode = code;
      state.refreshFailures = refreshFailed ? (state.refreshFailures ?? 0) + 1 : 0;
      state.refreshRetryAt = refreshFailed ? Date.now() + Math.min(interval * 2 ** Math.min(state.refreshFailures - 1, 6), Math.max(interval, MAX_REFRESH_BACKOFF_MS)) : undefined;
      state.failureStage = refreshFailed ? "refresh" : code >= 2 ? "script" : null;
      // The execution diagnostic is part of the state the staging transaction saves, so a restart shows the right one.
      state.error = code >= 2 ? result.output : null;
      history.result(trackerId, link, tickId, now, report.items, refreshFailed ? "refresh" : code >= 2 ? "script" : undefined);

      // The manager hears about a failed run (exit 2 or higher, a timeout or an unreadable root) once per failure episode, which ends with the next run that
      // exits 0 or 1, and about each ALERT episode. Every other finding (exit 1, ACTION, ANSWER, WAIT, STATE, archived worktrees) is written to the status only.
      const parts = splitFindings(output);
      const hasItems = [...report.items.values()].some((kind) => kind === "ANSWER" || kind === "WAIT" || kind.startsWith("ACTION"));
      let staged0 = store.delivery(trackerId);
      // A failed run opens the failure episode if none is open, and the episode is owed to the manager (a different manager starts its own). The episode closes
      // with the next run that exits 0 or 1, but stays owed until a report that holds it is accepted: a later failure is a new episode, never part of a closed one.
      let owedFailures = state.owedFailures ?? [];
      const diagnostics = parts.diagnostics.some((line) => line.trim()) ? `${parts.diagnostics.join("\n")}\n` : "";
      if (code >= 2) {
        // A staged failure report written before episodes existed covers the open one; so does an old baseline.
        const stagedReportId = staged0?.report_id;
        const covered = (stagedReportId && (staged0?.pending_exit ?? 0) >= 2 && !owedFailures.some((episode) => episode.report === stagedReportId)) || (!state.currentFailure && !!state.lastFailure && state.lastFailure.manager === manager);
        const open = state.currentFailure;
        if (!open || (open.manager !== manager && !owedFailures.some((episode) => episode.id === open.id))) {
          const id = randomUUID();
          state.currentFailure = { id, at: open?.at ?? now, body: diagnostics };
          if (!covered) owedFailures.push({ id, at: now, exit: code, body: diagnostics });
          else state.currentFailure.manager = manager;
        } else open.body = diagnostics;
        state.owedFailures = owedFailures;
      }
      // The alert outbox: a key present now and not in the previous run opens an episode, unless an unsent one with that key exists (a reappearance joins it).
      // An episode stays until it is sent, unknown or waived, even when its key disappears: a short-lived failure still reaches the manager.
      const currentConfig = completeConfig(readDraft(db, trackerId));
      const definitive = result.code <= 1 && parts.invalid.length === 0 && currentConfig.ok && readDraft(db, trackerId).enabled &&
        tracker(trackerId).link === link && configuredManager(db, trackerId) === manager && JSON.stringify(currentConfig.config) === JSON.stringify(config);
      const context = JSON.stringify([link, manager, config, runtimeContext]);
      const proof: Freshness | undefined = definitive && runtimeContext ? { trackerId, link, manager, config: JSON.stringify(config), context, runtimeContext, keys: new Set(parts.alerts) } : undefined;
      // Old pending episodes have no context. Bind only those that this definitive observation verifies as current.
      if (definitive) state.alertOutbox = state.alertOutbox?.map((episode) => episode.state === "pending" && episode.context === undefined && parts.alerts.includes(episode.key) ? { ...episode, context } : episode);
      if (definitive) state.alertOutbox = state.alertOutbox?.map((episode) => episode.state === "pending" && episode.context === context && !parts.alerts.includes(episode.key) ? { ...episode, state: "waived" } : episode);
      const previous = state.alertContext === undefined || state.alertContext === context ? state.alertKeys ?? [] : [];
      const existing = state.alertOutbox ?? [];
      const knownEpisodes = new Set(existing);
      let outbox = definitive ? openEpisodes(existing, previous, parts.alerts, now, (episode) => episode.context === context && alertUnsent(episode)).map((episode) => knownEpisodes.has(episode) ? episode : { ...episode, context }) : [...existing];
      if (definitive) { state.alertKeys = parts.alerts; state.alertContext = context; }
      if (busy && proof) {
        state.alertOutbox = outbox;
        rebuildUnsent(trackerId, state, tickId, proof);
        pending = await processPending(trackerId, link, state, tickId, proof);
        busy = pending.status === "blocked";
        staged0 = store.delivery(trackerId);
        outbox = state.alertOutbox ?? outbox;
        owedFailures = state.owedFailures ?? [];
      }
      const annotated = output.trimEnd().split(/\r?\n/).flatMap((line) => { const alert = parseAlert(line); return !alert ? [line] : "invalid" in alert ? [`${alert.invalid}  [unknown alert kind]`] : []; });
      const findingsBody = `${annotated.join("\n")}\n`;
      if (code < 2) {
        state.findings = hasItems || code === 1 || parts.invalid.length ? { at: now, exit: code, body: findingsBody } : undefined;
        // The episode closes; an unreported one stays owed and is sent as recovered.
        for (const episode of owedFailures) if (episode.id === state.currentFailure?.id) episode.closed = true;
        state.currentFailure = undefined;
        state.lastFailure = undefined;
      }
      let delivery: Outcome = busy ? pending : { status: "none" };
      if (code >= 2 && (parts.findings.length || parts.invalid.length)) state.findings = { at: now, exit: code, body: `${[...parts.findings, ...parts.invalid.map((line) => `${line}  [unknown alert kind]`)].join("\n")}\n` };
      // The single staged-report slot: when it is free, what is owed (the failure of the episode and every pending alert) goes out as one report.
      const owed = outbox.filter((episode) => episode.state === "pending" && episode.context === proof?.context && !!proof?.keys.has(episode.key));
      const notify = !busy && !staged0?.report_id && (owedFailures.some((episode) => !episode.report) || owed.length > 0);
      state.lastDecision = code < 2 ? { at: now, decision: notify && owed.length ? "deliver" : hasItems || code === 1 ? "findings" : "quiet", reasons: notify && owed.length ? ["alert"] : [] } : state.lastDecision;
      if (notify) {
        const reportId = randomUUID();
        const failures = owedFailures.filter((episode) => !episode.report);
        const headed = failures.length > 1 || failures.some((episode) => episode.closed);
        const failureText = failures.map((episode, index) => `${headed ? `Failure${failures.length > 1 ? ` ${index + 1}` : ""}${episode.closed ? " (recovered)" : ""}:\n` : ""}${episode.body}`).join("");
        const body = `${failureText}${owed.map((episode) => `ALERT ${episode.key}\n`).join("")}`;
        for (const episode of owed) { episode.state = "staged"; episode.report = reportId; }
        state.alertOutbox = pruneOutbox(outbox);
        for (const episode of failures) episode.report = reportId;
        state.owedFailures = owedFailures;
        const staged: State = { ...state };
        db.transaction(() => {
          store.stage(trackerId, { reportId, project: link, exit: failures.length ? Math.max(...failures.map((episode) => episode.exit)) : 1, tick: tickId, body, snapshot: failures.some((episode) => !episode.closed) && code >= 2 ? result.snapshot : null });
          store.save(trackerId, staged);
        })();
        delivery = await processPending(trackerId, link, state, tickId, proof);
        controller.signal.throwIfAborted();
      } else {
        state.alertOutbox = pruneOutbox(outbox);
        if (code !== 0 || hasItems || result.snapshot !== null) history.suppress(tickId);
      }
      // A report still pending is retried at the normal cadence, whatever the refresh deadline says.
      if (state.refreshRetryAt && !store.delivery(trackerId)?.report_id) state.nextRun = state.refreshRetryAt;
      if (delivery.status === "blocked") state.deliveryError = delivery.error ?? state.deliveryError ?? null;
      store.save(trackerId, state);
    } catch (error) {
      if (!controller.signal.aborted) {
        // An error with a report pending is that report's delivery error, cleared by its acceptance; otherwise it is the run's.
        if (store.delivery(trackerId)?.report_id) state.deliveryError = String(error); else state.error = String(error);
        store.save(trackerId, state);
        // A notice that may exist is Agent Hub's own alert; a second push from here would duplicate it.
        const reportId = store.delivery(trackerId)?.report_id;
        if (!reportId || !store.notices(trackerId, reportId, ["sending", "unknown"]).length) await push(link, state, error);
        store.save(trackerId, state);
      }
      throw error;
    } finally {
      runs.delete(link);
      tickChanged(trackerId);
    }
  }

  /** A manual run refreshes the checkout and runs the script, and nothing else: it never stages, delivers, promotes or counts. */
  async function manualRun(trackerId: string) {
    let plan!: { link: string; config: ChecksConfig; manager: string };
    admit(trackerId, (link) => {
      if (!link) throw new Error("Link a bb project to this tracker before running its checks.");
      assertNoOtherOwner(db, trackerId, link);
      const mismatch = stateMismatch(db, trackerId, link);
      if (mismatch) throw new Error(`State belongs to ${mismatch}; reset it before running.`);
      const full = completeConfig(readDraft(db, trackerId));
      if (!full.ok) throw new Error(full.error);
      const manager = configuredManager(db, trackerId);
      if (!manager) throw new Error(MANAGER_UNSET);
      if (runs.has(link)) throw new Error("Repository checks are already running for this project. Wait for the active check to finish and retry.");
      plan = { link, config: full.config, manager };
    }, (link) => { runs.set(link, trackerId); });
    const { link, config, manager } = plan;
    try {
      const { result } = await runScript(trackerId, link, config, manager, committedFor(trackerId, link));
      return { exitCode: result.code, output: result.output, manual: true as const };
    } finally { runs.delete(link); }
  }

  // ---- owner and settings operations ----------------------------------------------------------------------------

  const running = (trackerId: string) => [...runs.values()].includes(trackerId);
  /** A settings edit makes the next pass due; a branch or remote change forgets the refresh backoff. Skipped while a tick holds the state. */
  function touchState(trackerId: string, sourceChanged = false) {
    if (running(trackerId)) return;
    const state = store.state(trackerId);
    if (sourceChanged) { state.refreshFailures = 0; state.refreshRetryAt = undefined; }
    store.save(trackerId, { ...state, nextRun: Date.now() });
  }

  async function setEnabled(trackerId: string, enabled: boolean) {
    const { prefix } = tracker(trackerId);
    const apply = () => {
      const before = readDraft(db, trackerId);
      writeEnabled(db, trackerId, enabled);
      // The platform cannot tell the app from another caller, so a change is only made visible: a log entry.
      bb.log.info(`repository checks for ${prefix}: ${before.enabled ? "enabled" : "disabled"} → ${enabled ? "enabled" : "disabled"}`);
      if (enabled) touchState(trackerId);
      changed(trackerId);
    };
    // Disabling is always allowed; enabling is an admission.
    if (!enabled) apply();
    else admit(trackerId, (link) => {
      if (!link) throw new Error("Link a bb project to this tracker before enabling repository checks.");
      assertNoOtherOwner(db, trackerId, link);
      const mismatch = stateMismatch(db, trackerId, link);
      if (mismatch) throw new Error(`State belongs to ${mismatch}; reset it before enabling.`);
      const full = completeConfig(readDraft(db, trackerId));
      if (!full.ok) throw new Error(full.error);
    }, apply);
    return { enabled };
  }

  function setField(trackerId: string, field: CheckField, value: unknown) {
    tracker(trackerId);
    const parsed = parseField(field, value);
    const before = readDraft(db, trackerId)[field];
    writeField(db, trackerId, field, parsed);
    touchState(trackerId, (field === "branch" || field === "remote") && before !== parsed);
    changed(trackerId);
    return parsed;
  }

  /** Validates every given field first, so one invalid value writes nothing; then one transaction, one reschedule, one publish. */
  function setFields(trackerId: string, patch: Partial<Record<CheckField, unknown>>) {
    tracker(trackerId);
    const fields = (Object.keys(patch) as CheckField[]).filter((field) => CHECK_FIELDS.includes(field));
    const parsed = fields.map((field) => [field, parseField(field, patch[field])] as const);
    if (!parsed.length) return;
    const before = readDraft(db, trackerId);
    db.transaction(() => { for (const [field, value] of parsed) writeField(db, trackerId, field, value); })();
    touchState(trackerId, parsed.some(([field, value]) => (field === "branch" || field === "remote") && value !== before[field]));
    changed(trackerId);
  }

  /** The owner's Retry records intent; unknown evidence remains until a guarded transport attempt starts. */
  function retry(trackerId: string) {
    const { link } = tracker(trackerId);
    if (running(trackerId)) throw new Error("A check is running for this project; retry in a moment.");
    const row = store.delivery(trackerId);
    if (!row?.report_id || !link || row.pending_project !== link) throw new Error("No report is pending for this project.");
    if (!store.attempts(trackerId, row.report_id, ["unknown"]).length && !store.notices(trackerId, row.report_id, ["unknown"]).length) throw new Error("Retry applies only to a report whose delivery outcome is unknown.");
    db.transaction(() => {
      const state = store.state(trackerId);
      state.retryReportId = row.report_id!; state.nextRun = Date.now();
      store.save(trackerId, state);
    })();
    bb.log.info(`repository checks for ${trackerId}: retry of report ${row.report_id}`);
    changed(trackerId);
    return { ok: true as const };
  }

  /** The owner's Waive: the report whose delivery is unknown is given up, never sent again; its alert episodes become waived and its failure counts as reported. */
  function waive(trackerId: string) {
    const { link } = tracker(trackerId);
    if (running(trackerId)) throw new Error("A check is running for this project; waive in a moment.");
    const row = store.delivery(trackerId);
    if (!row?.report_id || !link || row.pending_project !== link) throw new Error("No report is pending for this project.");
    if (!store.attempts(trackerId, row.report_id, ["unknown"]).length && !store.notices(trackerId, row.report_id, ["unknown"]).length) throw new Error("Waive applies only to a report whose delivery outcome is unknown.");
    const reportId = row.report_id;
    db.transaction(() => {
      store.supersedeOpen(trackerId, reportId);
      store.supersedeOpenNotices(trackerId, reportId);
      const state = store.state(trackerId);
      delete state.retryReportId;
      settleEpisodes(state, reportId, "waived");
      settleFailures(state, reportId, row.pending_exit ?? 0, "", configuredManager(db, trackerId) ?? undefined);
      state.deliveryError = null; state.nextRun = Date.now();
      store.save(trackerId, state);
      db.prepare("UPDATE checks_delivery SET report_id = NULL, pending_project = NULL, pending_exit = NULL, pending_tick = NULL, pending_body = NULL, pending_snapshot = NULL, pending_at = NULL WHERE tracker_id = ? AND report_id = ?").run(trackerId, reportId);
    })();
    bb.log.info(`repository checks for ${trackerId}: report ${reportId} waived`);
    changed(trackerId);
    return { ok: true as const };
  }

  /** The owner's reset of stored state (status, committed snapshot, staged report, attempts); refused while the runner owns it. */
  function reset(trackerId: string) {
    const { link } = tracker(trackerId);
    if (readDraft(db, trackerId).enabled || isDraining(db, trackerId, link)) throw new Error("Disable repository checks and let the pending report drain before resetting their state.");
    store.reset(trackerId);
    bb.log.info(`repository checks for ${trackerId}: state reset`);
    changed(trackerId);
    return { ok: true as const };
  }

  function configValues(trackerId: string): Record<string, unknown> {
    tracker(trackerId);
    const config = effectiveConfig(readDraft(db, trackerId));
    return Object.fromEntries(Object.entries(config).map(([key, value]) => [`${CHECKS_PREFIX}${key}`, value]));
  }

  /** Scheduled-run statistics of the tracker's current bb project; history of a previous link is never mixed in. */
  function stats(trackerId: string, days: number) {
    return history.stats(trackerId, tracker(trackerId).link ?? "", days);
  }

  function status(trackerId: string) {
    const { link, prefix } = tracker(trackerId);
    const draft = readDraft(db, trackerId);
    const state = store.state(trackerId);
    const delivery = store.delivery(trackerId);
    const draining = isDraining(db, trackerId, link);
    const pending = delivery?.report_id ? {
      reportId: delivery.report_id, tickId: delivery.pending_tick, exitCode: delivery.pending_exit, stagedAt: delivery.pending_at, projectId: delivery.pending_project,
      raw: delivery.pending_body, hasCandidate: delivery.pending_snapshot !== null,
      attempts: store.attempts(trackerId, delivery.report_id).map((a) => ({ attemptId: a.attempt_id, manager: a.manager_thread_id, outcome: a.outcome, startedAt: a.started_at, error: a.error })),
      notices: store.notices(trackerId, delivery.report_id).map((n) => ({ attemptId: n.attempt_id, manager: n.manager_thread_id, outcome: n.outcome, startedAt: n.started_at, error: n.error, passes: n.passes })),
    } : null;
    const unknownOutcome = !!pending && (pending.attempts.some((a) => a.outcome === "unknown") || pending.notices.some((n) => n.outcome === "unknown"));
    const mismatch = link ? stateMismatch(db, trackerId, link) : null;
    const other = link ? owners(db, link).find((id) => id !== trackerId) : undefined;
    return {
      trackerId, prefix, bbProjectId: link, config: effectiveConfig(draft), enabledChangedAt: draft.enabledChangedAt, enabledPrevious: draft.enabledPrevious,
      manager: configuredManager(db, trackerId), draining, ownedByOtherTracker: other ?? null,
      lastDecision: state.lastDecision, findings: state.findings ?? null, alerts: (state.alertOutbox ?? []).map((episode) => ({ key: episode.key, at: episode.at, state: episode.state === "staged" && reportUnknown(episode.report) ? "unknown" as const : episode.state })), lastRun: state.lastRun ?? null, nextRun: draft.enabled || draining ? state.nextRun ?? Date.now() : null, tickId: state.tickId ?? null,
      exitCode: state.exitCode ?? null, error: state.error ?? null,
      // A report that cannot be delivered is the current problem, whatever the last run did; an unknown outcome blocks until Retry.
      failureStage: pending && state.deliveryError ? ("delivery" as const) : state.failureStage ?? null,
      deliveryError: pending ? state.deliveryError ?? null : null,
      blocked: unknownOutcome ? "blocked: delivery unknown, Retry needed" : null,
      refreshFailures: state.refreshFailures ?? 0, refreshRetryAt: state.refreshRetryAt ?? null,
      reportedWorktrees: state.reportedWorktrees?.length ?? 0, pendingWorktrees: state.pendingWorktrees?.length ?? 0, worktreeRootFailures: state.worktreeRootFailures?.length ?? 0,
      managerError: state.managerError ?? null, fallbackReason: state.fallbackReason ?? null, pushError: state.pushError ?? null,
      lastDelivery: state.deliveredAt ? { at: state.deliveredAt, to: state.deliveredTo ?? null, receipt: state.receipt ?? null, reportId: state.deliveredReportId ?? null, tickId: state.deliveredTickId ?? null } : null,
      pending, awaitingRetry: unknownOutcome,
      stateMismatch: mismatch ? `State belongs to ${mismatch}; reset it` : null,
      stats: stats(trackerId, 1),
    };
  }

  // ---- scheduling -----------------------------------------------------------------------------------------------

  const dueTrackers = () => db.prepare<[], { id: string }>("SELECT tracker_id AS id FROM checks_config WHERE enabled = 1 UNION SELECT tracker_id FROM checks_delivery WHERE report_id IS NOT NULL").all().map((row) => row.id);
  async function runDue() {
    for (const id of dueTrackers()) {
      let link: string | null;
      try { link = tracker(id).link; } catch { continue; }
      if (!link || runs.has(link) || (store.state(id).nextRun ?? 0) > Date.now()) continue;
      await scheduledTick(id).catch((error) => bb.log.error(String(error)));
    }
  }

  /**
   * The manager hears only about a failed run now. A report an older version staged for a run below exit 2 (findings) and never sent is not sent
   * after the upgrade: its text moves into the status as the findings, and the delivery is cleared. A report with an attempt or a notice that is
   * `sending` or `unknown` may exist already, so it is left to the existing recovery; a failed run's report is left as it is.
   */
  function discardLegacyFindings(): number {
    let count = 0;
    for (const row of db.prepare<[], { tracker_id: string }>("SELECT tracker_id FROM checks_delivery WHERE report_id IS NOT NULL AND COALESCE(pending_exit, 0) < 2").all()) {
      db.transaction(() => {
        const delivery = store.delivery(row.tracker_id);
        if (!delivery?.report_id || (delivery.pending_exit ?? 0) >= 2) return;
        // An alert report is a current report, not a leftover: its body is ALERT lines.
        if ((delivery.pending_body ?? "").split(/\r?\n/).some((line) => { const alert = parseAlert(line); return !!alert && "key" in alert; })) return;
        if (store.attempts(row.tracker_id, delivery.report_id, ["sending", "unknown"]).length || store.notices(row.tracker_id, delivery.report_id, ["sending", "unknown"]).length) return;
        const state = store.state(row.tracker_id);
        state.findings = { at: Date.parse(delivery.pending_at ?? "") || Date.now(), exit: delivery.pending_exit ?? 0, body: delivery.pending_body ?? "" };
        state.deliveryError = null; state.managerError = null; state.fallbackReason = null; state.pushError = null;
        store.save(row.tracker_id, state);
        db.prepare("UPDATE checks_delivery SET report_id = NULL, pending_project = NULL, pending_exit = NULL, pending_tick = NULL, pending_body = NULL, pending_snapshot = NULL, pending_at = NULL WHERE tracker_id = ? AND report_id = ?").run(row.tracker_id, delivery.report_id);
        count++;
      })();
    }
    if (count) bb.log.info(`Checks: ${count} staged report(s) of findings were not sent; they are shown in the checks status`);
    return count;
  }

  function register() {
    discardLegacyFindings();
    bb.background.schedule("checks", "* * * * *", runDue);
    // Recover due ticks if the host cron dispatcher stalls; nextRun and the run lock prevent repeats.
    bb.background.service("checks-due", {
      async start(signal) {
        const abort = () => controller.abort();
        signal.addEventListener("abort", abort, { once: true });
        try {
          if (signal.aborted) return;
          while (!signal.aborted) {
            await runDue();
            try { await delay(30_000, undefined, { signal }); } catch { break; }
          }
        } finally { signal.removeEventListener("abort", abort); }
      },
    });
  }

  return {
    register, discardLegacyFindings, runDue, scheduledTick, manualRun, status, stats,
    setEnabled, setField, setFields, retry, waive, reset, configValues, fieldKeys: CHECK_FIELDS,
  };
}
