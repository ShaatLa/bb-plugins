import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { publishTasksChanged, type TasksApiStore } from "../api";
import { consumeHandoff } from "../active-limit/background-episodes";
import { clearStarts, deferStart, dropRefused, passRefused, recordStart, requestStarts, startsOf, type StartAttempt } from "../active-limit/pending-start";
import { cachedTurnHold, cardWorkLinkSql, claimTurnCards, isOwnerInput, markedCards, TURN_EVENTS, readFactsIfLimited, requestHeldReturns, turnHoldSnapshot, turnHoldText, turnProjects, turnStartCheck, type TurnHold, type TurnHoldSnapshot } from "../active-limit/admission";
import { recordAudit } from "../active-limit/store";
import { errorMessage } from "../shared/errors";
import { endPauses } from "../pause/store";
import { focusRevision, lifecycleRevision } from "../activity/lifecycle-revision";
import { isExpiryBody, noticeLead, supersededExpiry } from "../pause/expiry";
import { resumeNoticeCurrent } from "../pause/resume-notice";
import { standaloneEnvelope } from "../notices/envelope";
import { commitNotice, withdrawCommitNotice } from "../git-sync/commit-watch";
import { prDeliveryTask, prTurn } from "../git-sync/marker";
import { EXECUTOR_MARKER_PREFIX, isCommitNotice, isExecutorReminderText, isResumeNotice, QUEUED_NOTICE_SEPARATOR, serialPerThread, withPluginHeader } from "../steer";
import { isClosedStatus } from "../shared/workflow-policy";
import { boundWaitDecision } from "../shared/wait-reason";
import { capacityCandidates, checkCapacityCandidates } from "./capacity-wait";
import { createTasksStore } from "../db/store";
import { registerRecoveryWait } from "./recovery-wait";
import { checkLeadAttempt, leadAttemptCurrent } from "./lead-idle";
import { isLeadIdleText, isLeadReminderText } from "../notices/lead-idle-text";
import { resolveCardExecutor } from "../notices/card-executor";
import { inspectQueuedDigest, isQueueDigest, markDigestsAdmitted } from "../queue/idle-reminder";
import { inspectQueuedStartReminder, isStartReminder } from "../queue/start-queue";
import { wakeReturns } from "../queue/auto-dispatch";
import { inspectQueuedWorkingNotStarted, isWorkingNotStartedReminder, markWorkingNotStartedAdmitted, markWorkingNotStartedWithdrawn } from "../working-not-started/service";
import { livePauseSql } from "../pause/live";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type QueuedRow = MessageDispatchHookContext["queuedMessages"][number];

/** Waits before the next attempt after a failed deletion: a reminder-only group backs off to 30 minutes; a group carrying real input never waits longer than 30 seconds. */
const REMINDER_BACKOFF_MS = [5_000, 30_000, 300_000, 1_800_000];
const MIXED_BACKOFF_MS = [5_000, 30_000];
/** How long a stopped-lead host verdict holds: enough for the pass its own recheck brings, no longer. */
const LEAD_VERDICT_TTL_MS = 2_000;

const MARKER = new RegExp(`${EXECUTOR_MARKER_PREFIX}(\\S+?) -->`, "g");

const rowText = (row: QueuedRow) => row.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
const textParts = (content: QueuedRow["content"] | MessageDispatchHookContext["input"]["blocks"]) => content.flatMap((part) => (part.type === "text" ? [part.text] : []));
const startMessage = (row: Pick<QueuedRow, "content" | "originPluginId" | "senderThreadId">) => ({ texts: textParts(row.content), originPluginId: row.originPluginId, senderThreadId: row.senderThreadId });

const OWNER_NOTE = "the owner's own input";
const SESSION_NOTE = "input from another session";
const OWN_NOTE = "a Work Board message";

/** What the host will record as this dispatch's input, if it starts a turn. */
const startAttempt = (ctx: MessageDispatchHookContext): StartAttempt => ctx.queuedMessages.length
  ? { threadId: ctx.thread.id, rowIds: new Set(ctx.queuedMessages.map((row) => row.id)), messages: ctx.queuedMessages.map((row) => ({ texts: textParts(row.content), originPluginId: row.originPluginId, senderThreadId: row.senderThreadId })) }
  : { threadId: ctx.thread.id, rowIds: null, messages: [{ texts: ctx.input.blocks.length ? textParts(ctx.input.blocks) : [ctx.input.text], originPluginId: ctx.originPluginId, senderThreadId: ctx.senderThreadId }] };

/** The cards a turn on the thread takes off a pause: in a project with a limit only a current lead or a worker takes its card back, never a manager, an inherited parent link or a retired lead. */
const linkedCards = (db: Database, threadId: string): string[] => db.prepare<[string], { task_id: string }>(
  `SELECT DISTINCT x.task_id FROM task_threads x JOIN tasks t ON t.id=x.task_id LEFT JOIN project_active_card_limits l ON l.project_id=t.project_id
   WHERE x.thread_id=? AND (l.card_limit IS NULL OR ${cardWorkLinkSql("x")})`).all(threadId).map((row) => row.task_id);
const hasPause = (db: Database, taskId: string) => !!db.prepare<[string]>("SELECT 1 FROM task_pauses WHERE task_id=? AND signal IN ('manual','background')").get(taskId);
const expiryFooter = /<!-- work-board-pause-expiry:(\S+?) -->\s*$/;
const batchFooter = /<!-- work-board-attention:(\S+?) -->\s*$/;

/** The occurrence ids a reminder text names. */
const occurrenceIds = (text: string) => [...text.matchAll(MARKER)].map((match) => match[1]!);

/**
 * A reminder is valid while at least one occurrence it names is open and its card is neither paused, closed nor archived.
 * Paused is read as the attention scan reads it: an applied pause that has not run out.
 */
export function reminderCard(db: Database, text: string): { valid: true; taskId: string; key: string } | { valid: false; key: string } {
  const now = new Date().toISOString();
  let key = "";
  for (const id of occurrenceIds(text)) {
    const row = db.prepare<[string, string], { task_id: string; task_key: string; cleared_at: string | null; status: string | null; archived_at: string | null; workflow_policy: string | null; paused: number }>(
      `SELECT o.task_id, o.task_key, o.cleared_at, t.status, t.archived_at, p.workflow_policy,
        EXISTS(SELECT 1 FROM task_pauses x WHERE x.task_id=o.task_id AND x.applied=1 AND x.signal IN ('manual','background') AND ${livePauseSql("x")}) AS paused
       FROM manager_attention o LEFT JOIN tasks t ON t.id=o.task_id LEFT JOIN projects p ON p.id=t.project_id WHERE o.id=?`).get(now, id);
    if (!row) continue;
    key ||= row.task_key;
    if (row.cleared_at === null && row.status !== null && !row.archived_at && !row.paused
      && !isClosedStatus({ workflowPolicy: row.workflow_policy === null ? null : JSON.parse(row.workflow_policy) }, row.status)) return { valid: true, taskId: row.task_id, key };
  }
  return { valid: false, key };
}

/**
 * Admission of Work Board's own executor reminders, and the end of card pauses.
 *
 * A reminder that went stale while it waited (its card was paused, closed or archived, or its occurrence cleared) is never
 * delivered: inline it is rejected, queued it is deleted. Only real input that starts a turn ends the pauses of the thread's
 * cards, so a reminder, which may arrive long after it was sent, never clears one. The hook only lets the input through:
 * the pauses end when the thread is active and the host has recorded that input as a turn request. The recovery gate runs
 * only after stale notices have been handled and before any pause can end.
 */
export function registerDispatchGate(bb: BbPluginApi, hostStore?: TasksApiStore): void {
  const db = bb.storage.database();
  const passes = new Map<string, number>();
  const deleting = new Set<string>();
  type Round = { key: string; ready: boolean; readyAt: number; leads?: Map<string, "current" | "stale" | "unknown"> };
  const rounds = new Map<string, Round>();
  const store = createTasksStore(db);
  const recoveryWait = registerRecoveryWait(bb);
  // A short project-wide what-if serves a burst of held turns. It is never used to admit a turn.
  const heldProjects = new Map<string, { generation: string; threads: string[]; at: number; until: number; snapshot: TurnHoldSnapshot }>();
  const heldFlights = new Map<string, Promise<void>>();
  /** After the commit of a hold's return requests: the cards are shown, and a project that may have room looks at its return line at once. */
  const announceReturns = (held: TurnHold, asked: ReturnType<typeof requestHeldReturns>) => {
    for (const card of asked) publishTasksChanged(bb, card.taskId, card.projectId);
    if (!hostStore) return;
    for (const projectId of new Set(asked.map((card) => card.projectId))) if (projectId !== held.projectId || held.occupied < held.limit) wakeReturns(bb, hostStore, projectId);
  };
  const projectThreads = (projectId: string) => db.prepare<[string], { thread_id: string }>("SELECT DISTINCT x.thread_id FROM task_threads x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? ORDER BY x.thread_id").all(projectId).map(row => row.thread_id);
  const generation = (threads: readonly string[]) => JSON.stringify([db.prepare<[], { n: number }>("SELECT total_changes() AS n").get()!.n, db.pragma("data_version", { simple: true }), threads.map(id => [lifecycleRevision(bb, id), focusRevision(bb, id)])]);
  const cacheDeadline = (): number => {
    const now = new Date().toISOString();
    const next = db.prepare<[string], { until: string | null }>("SELECT MIN(until) AS until FROM task_pauses WHERE applied=1 AND until>?").get(now)?.until;
    return next ? Date.parse(next) : Number.POSITIVE_INFINITY;
  };
  const batchId = (text: string, origin: string | null) => origin === bb.pluginId ? /<!-- work-board-attention:(\S+?) -->/.exec(text)?.[1] : undefined;
  const attemptFor = (batch: string) => db.prepare<[string], { attempt_id: string }>("SELECT attempt_id FROM attention_attempts WHERE batch_id=?").get(batch)?.attempt_id;
  const batchItems = (attempt: string) => db.prepare<[string, string], { id: string; task_id: string; signal: string; cleared_at: string | null; status: string | null; archived_at: string | null; workflow_policy: string | null; paused: number }>(`SELECT o.id,o.task_id,o.signal,o.cleared_at,t.status,t.archived_at,p.workflow_policy,
    EXISTS(SELECT 1 FROM task_pauses x WHERE x.task_id=o.task_id AND x.applied=1 AND x.signal IN ('manual','background') AND ${livePauseSql("x")}) AS paused
    FROM attention_attempt_items i JOIN manager_attention o ON o.id=i.occurrence_id LEFT JOIN tasks t ON t.id=o.task_id LEFT JOIN projects p ON p.id=t.project_id WHERE i.attempt_id=?`).all(new Date().toISOString(), attempt);
  const staleItem = (row: ReturnType<typeof batchItems>[number]) => row.cleared_at !== null || row.status === null || !!row.archived_at || !!row.paused || isClosedStatus({ workflowPolicy: row.workflow_policy ? JSON.parse(row.workflow_policy) : null }, row.status);
  const isLeadAttempt = (attempt: string) => !!db.prepare<[string]>("SELECT 1 FROM attention_attempts WHERE attempt_id=? AND kind='lead-idle'").get(attempt);
  const batchCurrent = (attempt: string) => !db.prepare<[string], { found: number }>("SELECT 1 AS found FROM attention_withdrawals WHERE attempt_id=? AND state='pending' LIMIT 1").get(attempt) && !batchItems(attempt).some(staleItem)
    && (!isLeadAttempt(attempt) || leadAttemptCurrent(db, attempt));
  async function checkRound(threadId: string, attempts: string[], round: Round) {
    try {
      const tasks = new Set(attempts.flatMap(attempt => batchItems(attempt)).filter(row => row.signal === "no_active_thread").map(row => row.task_id));
      const candidates = capacityCandidates(bb).filter(row => {
        const link = db.prepare<[string], { task_id: string }>("SELECT task_id FROM task_threads WHERE id=?").get(row.id);
        return !!link && tasks.has(link.task_id);
      });
      await checkCapacityCandidates(bb, store, candidates);
      // A stopped-lead notice is judged on host facts again, outside the hook's read budget.
      round.leads = new Map(await Promise.all(attempts.filter(isLeadAttempt).map(async attempt => [attempt, await checkLeadAttempt(bb, attempt, true)] as const)));
    } catch (error) { bb.log.warn(`Attention freshness check failed: ${errorMessage(error)}`); }
    finally {
      if (rounds.get(threadId) === round) { round.ready = true; round.readyAt = Date.now(); }
      await bb.experimental_hooks.recheck("message.dispatch");
    }
  }
  async function withdraw(threadId: string, rowId: string, attempt: string) {
    try {
      db.transaction(() => {
        for (const item of batchItems(attempt)) db.prepare("INSERT OR IGNORE INTO attention_withdrawals(attempt_id,occurrence_id,state,at,reason) VALUES (?,?,'pending',?,'stale batch')").run(attempt, item.id, new Date().toISOString());
      })();
      // The queue read and deletion share the append writers' lock: a successful answer cannot land between them.
      await serialPerThread(threadId, async () => {
        const current = (await bb.sdk.threads.queuedMessages.list({ threadId })).find(row => row.id === rowId);
        if (!current) return;
        if (current.originPluginId !== bb.pluginId || !standaloneEnvelope(rowText(current), bb.pluginId, "batch", current.content.length) || batchId(rowText(current), current.originPluginId) !== db.prepare<[string], { batch_id: string }>("SELECT batch_id FROM attention_attempts WHERE attempt_id=?").get(attempt)?.batch_id) {
          db.prepare("DELETE FROM attention_withdrawals WHERE attempt_id=? AND state='pending'").run(attempt);
          return;
        }
        await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: rowId });
        db.prepare("UPDATE attention_withdrawals SET state='done' WHERE attempt_id=? AND state='pending'").run(attempt);
        passes.delete(rowId);
      });
      await bb.experimental_hooks.recheck("message.dispatch");
    } catch (error) { bb.log.warn(`stale_attention_delete_failed thread=${threadId}: ${errorMessage(error)}`); }
    finally { deleting.delete(rowId); }
  }

  const isReminder = (text: string, origin: string | null) => origin === bb.pluginId && isExecutorReminderText(text);
  const expiryOf = (text: string, origin: string | null, parts = 1, known?: Parameters<typeof isExpiryBody>[0]) => {
    if (origin !== bb.pluginId || !standaloneEnvelope(text, bb.pluginId, "expiry", parts)) return undefined;
    const id = expiryFooter.exec(text)?.[1];
    const expiry = known?.pause_id === id ? known : db.prepare<[string], Parameters<typeof isExpiryBody>[0]>("SELECT * FROM pause_expiry_notices WHERE pause_id=?").get(id!);
    const header = withPluginHeader(bb.pluginId, "");
    const content = (text.startsWith(header) ? text.slice(header.length) : text).replace(/\n\n<!-- work-board-pause-expiry:\S+ -->\s*$/, "");
    return expiry && isExpiryBody(expiry, content) ? expiry : undefined;
  };

  // Only a complete, verified expiry can span separators in its saved reason.
  const parseNoticeSegments = (text: string, origin: string | null): string[] => {
    if (origin !== bb.pluginId) return [text];
    const pieces = text.split(QUEUED_NOTICE_SEPARATOR);
    const segments: string[] = [];
    const header = withPluginHeader(bb.pluginId, "");
    const starts = new Map<number, number>();
    const offsets: number[] = [];
    let offset = 0;
    for (const [index, piece] of pieces.entries()) {
      offsets.push(offset);
      const bodyOffset = offset + (piece.startsWith(header) ? header.length : 0);
      if (text.startsWith("The manual pause on [", bodyOffset)) starts.set(bodyOffset, index);
      offset += piece.length + QUEUED_NOTICE_SEPARATOR.length;
    }
    const records = new Map<string, Parameters<typeof isExpiryBody>[0] | undefined>();
    const ends = new Map<number, number>();
    const matchingStarts = new Map<string, { expected: string; offsets: number[] }>();
    for (const [index, piece] of pieces.entries()) {
      const footer = expiryFooter.exec(piece);
      if (!footer) continue;
      const id = footer[1]!;
      if (!records.has(id)) records.set(id, db.prepare<[string], Parameters<typeof isExpiryBody>[0]>("SELECT * FROM pause_expiry_notices WHERE pause_id=?").get(id));
      const expiry = records.get(id);
      if (!expiry) continue;
      const footerOffset = offsets[index]! + footer.index;
      let match = matchingStarts.get(id);
      if (!match) {
        const expected = noticeLead(expiry);
        const found: number[] = [];
        let at = text.indexOf(expected);
        while (at !== -1) {
          if (starts.has(at)) found.push(at);
          at = text.indexOf(expected, at + 1);
        }
        match = { expected, offsets: found };
        matchingStarts.set(id, match);
      }
      const { expected, offsets: matches } = match;
      let low = 0, high = matches.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (matches[middle]! + expected.length <= footerOffset) low = middle + 1;
        else high = middle;
      }
      const bodyOffset = matches[low - 1];
      const start = bodyOffset === undefined ? undefined : starts.get(bodyOffset);
      if (start === undefined || ends.has(start)) continue;
      const span = text.slice(offsets[start]!, offsets[index]! + piece.length);
      if (expiryOf(span, origin, 1, expiry)) ends.set(start, index);
    }
    for (let start = 0; start < pieces.length;) {
      const end = ends.get(start) ?? start;
      segments.push(end === start ? pieces[start]! : text.slice(offsets[start]!, offsets[end]! + pieces[end]!.length));
      start = end + 1;
    }
    return segments;
  };

  async function purge(threadId: string, rows: { id: string; key: string; state: string; expiryId?: string }[]): Promise<void> {
    let removed = false;
    for (const row of rows) {
      try {
        const current = (await bb.sdk.threads.queuedMessages.list({ threadId })).find(item => item.id === row.id);
        if (!current) continue;
        if (row.expiryId || rowText(current).includes("<!-- work-board-pause-expiry:")) {
          const expiry = expiryOf(rowText(current), current.originPluginId, current.content.length);
          if (!expiry || (row.expiryId && expiry.pause_id !== row.expiryId) || !supersededExpiry(db, expiry)) continue;
        }
        await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: row.id });
        removed = true;
        passes.delete(row.id);
        if (current.originPluginId === bb.pluginId && isCommitNotice(rowText(current))) withdrawCommitNotice(db, rowText(current));
        // Only after the removal is confirmed: a reminder of ours taken out of the queue unread was never delivered.
        markWorkingNotStartedWithdrawn(bb, { queuedMessageId: row.id }, "removed from the queue by the pre-turn gate");
        if (row.state === "unknown") bb.log.info(`Withdrew an unverifiable executor reminder for ${row.key} to release queued input for ${threadId}`);
      } catch (error) {
        bb.log.warn(`stale_reminder_delete_failed card=${row.key} thread=${threadId}: ${errorMessage(error)}`);
      } finally { deleting.delete(row.id); }
    }
    if (removed) await bb.experimental_hooks.recheck("message.dispatch");
  }

  async function decide(ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> {
    let leadVerdicts: Round["leads"];
    const segmentCache = new Map<string, string[]>();
    const noticeSegments = (text: string, origin: string | null) => {
      const key = JSON.stringify([origin, text]);
      let segments = segmentCache.get(key);
      if (!segments) { segments = parseNoticeSegments(text, origin); segmentCache.set(key, segments); }
      return segments;
    };
    const batchSegments = (text: string, origin: string | null, parts: number, id: string) => {
      if (origin !== bb.pluginId || parts !== 1) return [];
      const segments = noticeSegments(text, origin);
      if (segments.length > 1 && !segments.every(segment => !!expiryOf(segment, origin) || (standaloneEnvelope(segment, bb.pluginId, "batch") && !!attemptFor(batchId(segment, origin)!)))) return [];
      return segments.flatMap(segment => standaloneEnvelope(segment, bb.pluginId, "batch")
        ? [{ id, batch: batchId(segment, origin), standalone: segments.length === 1, lead: isLeadIdleText(segment) }] : []);
    };
    const batches = ctx.queuedMessages.length
      ? ctx.queuedMessages.flatMap(row => batchSegments(rowText(row), row.originPluginId, row.content.length, row.id)).filter(row => row.batch)
      : batchSegments(ctx.input.text, ctx.originPluginId, 1, "").filter(row => row.batch);
    const found = batches.map(row => ({ ...row, attempt: attemptFor(row.batch!) }));
    // A stopped-lead notice whose ledger went with its deleted project is taken out of the way below, not waited for.
    if (found.some(row => !row.attempt && !row.lead)) return { action: "wait", reason: "Work Board cannot check a notice", sendAt: Date.now() + 30_000 };
    const attempts = found.filter(row => row.attempt);
    if (attempts.length) {
      const ids = attempts.map(row => row.attempt!);
      const key = JSON.stringify([...ids].sort());
      const checking = { action: "wait", reason: "checking linked sessions", sendAt: Date.now() + 30_000 } as const;
      const start = () => {
        const next: Round = { key, ready: false, readyAt: 0 };
        rounds.set(ctx.thread.id, next);
        void checkRound(ctx.thread.id, ids, next).catch(error => bb.log.warn(`Attention recheck failed: ${errorMessage(error)}`));
      };
      const round = rounds.get(ctx.thread.id);
      if (!round || round.key !== key) { start(); return checking; }
      if (!round.ready) return checking;
      leadVerdicts = round.leads;
      rounds.delete(ctx.thread.id);
      if (leadVerdicts?.size && Date.now() - round.readyAt > LEAD_VERDICT_TTL_MS) {
        // Alone, the notice is judged again. With anything else claimed it is only unverified, so it cannot hold the rest.
        if (ctx.queuedMessages.length <= leadVerdicts.size) { start(); return checking; }
        leadVerdicts = undefined;
      }
    } else {
      rounds.delete(ctx.thread.id);
    }
    for (const row of attempts) {
      const attempt = row.attempt!;
      const lead = isLeadAttempt(attempt);
      // A queued stopped-lead row is judged with its claimed group below, so one that cannot be checked never holds real input.
      if (lead && ctx.queuedMessages.length) continue;
      const verdict = lead ? leadVerdicts?.get(attempt) ?? "unknown" : "current";
      if (verdict === "unknown" && batchCurrent(attempt)) return { action: "wait", reason: "Work Board cannot check a notice", sendAt: Date.now() + 30_000 };
      if (verdict === "stale" || !batchCurrent(attempt)) {
        if (!row.standalone) continue;
        if (!row.id) return { action: "reject", message: "Work Board withdrew a stale notice" };
        const pass = (passes.get(row.id) ?? 0) + 1;
        passes.set(row.id, pass);
        if (!deleting.has(row.id)) { deleting.add(row.id); void withdraw(ctx.thread.id, row.id, attempt); }
        return { action: "wait", reason: "removing a stale Work Board notice", sendAt: Date.now() + REMINDER_BACKOFF_MS[Math.min(pass, REMINDER_BACKOFF_MS.length) - 1]! };
      }
    }
    const executors = new Map<string, ReturnType<typeof resolveCardExecutor>>();
    const reminder = async (text: string) => {
      const card = reminderCard(db, text);
      if (!card.valid) return { state: "stale", key: card.key } as const;
      let pending = executors.get(card.taskId);
      if (!pending) {
        pending = resolveCardExecutor(bb, card.taskId);
        executors.set(card.taskId, pending);
      }
      const executor = await pending;
      if (executor.kind === "unknown" || !executor.current())
        return { state: "unknown", key: card.key } as const;
      const state = executor.kind === "executor" && executor.thread.id === ctx.thread.id ? "valid" : "stale";
      return { state, key: card.key } as const;
    };
    const classify = async (text: string, originPluginId: string | null): Promise<{
      state: "real" | "stale" | "unknown" | "valid" | "deferred" | "trimmed"; key: string; current?: () => boolean; digestId?: string; workingNotStartedId?: string; expiryId?: string; leadAttempt?: string; leadReminder?: boolean;
    }> => {
      if (originPluginId === bb.pluginId && text.includes(QUEUED_NOTICE_SEPARATOR)) {
        const segments = noticeSegments(text, originPluginId);
        if (segments.length > 1 && segments.every(segment => !!expiryOf(segment, originPluginId) || (standaloneEnvelope(segment, bb.pluginId, "batch") && !!attemptFor(batchId(segment, originPluginId)!)))) {
          const current = () => segments.some(segment => {
            const expiry = expiryOf(segment, originPluginId);
            if (expiry) return !supersededExpiry(db, expiry);
            const attempt = attemptFor(batchId(segment, originPluginId)!);
            return !!attempt && batchCurrent(attempt);
          });
          return current() ? { state: "valid", key: "", current } : { state: "deferred", key: "" };
        }
      }
      const expiry = expiryOf(text, originPluginId);
      if (expiry) return { state: supersededExpiry(db, expiry) ? "stale" : "valid", key: expiry.task_key, expiryId: expiry.pause_id, current: () => !supersededExpiry(db, expiry) };
      if (originPluginId === bb.pluginId && standaloneEnvelope(text, bb.pluginId, "batch")) {
        const attempt = attemptFor(batchId(text, originPluginId)!);
        if (attempt && isLeadAttempt(attempt)) {
          const verdict = leadVerdicts?.get(attempt);
          const notice = { key: "", leadAttempt: attempt, leadReminder: isLeadReminderText(text) };
          if (verdict === "stale" || !batchCurrent(attempt)) return { ...notice, state: "stale" };
          return verdict === "current" ? { ...notice, state: "valid", current: () => batchCurrent(attempt) } : { ...notice, state: "unknown" };
        }
        if (attempt) return { state: "valid", key: "", current: () => batchCurrent(attempt) };
        if (isLeadIdleText(text)) return { state: "stale", key: "" };
      }
      if (originPluginId === bb.pluginId && standaloneEnvelope(text, bb.pluginId, "commit")) {
        // A build notice is never real input, so a paused card stays paused; one whose watch or card moved on, or a replaced attempt, is withdrawn.
        const notice = commitNotice(db, text, ctx.thread.id);
        return { state: notice.current() ? "valid" : "stale", key: notice.key, current: notice.current };
      }
      if (originPluginId === bb.pluginId) {
        // A resume notice is never real input either: its turn ends no pause of the lead's other cards.
        const resumed = resumeNoticeCurrent(db, text, ctx.thread.id);
        if (resumed !== undefined) return { state: resumed ? "valid" : "stale", key: "", current: () => resumeNoticeCurrent(db, text, ctx.thread.id) === true };
      }
      if (isReminder(text, originPluginId)) return reminder(text);
      if (originPluginId === bb.pluginId && isStartReminder(text)) {
        const start = await inspectQueuedStartReminder(bb, text);
        if (start) return start;
      }
      if (originPluginId === bb.pluginId && isWorkingNotStartedReminder(text)) {
        const reminder = await inspectQueuedWorkingNotStarted(bb, text, ctx.thread.id);
        if (reminder) return reminder;
      }
      if (originPluginId === bb.pluginId && isQueueDigest(text)) {
        const digest = await inspectQueuedDigest(bb, text, ctx.thread.id);
        if (digest) return digest;
      }
      return { state: "real", key: "" } as const;
    };
    const cannotCheck = { action: "wait", reason: "Work Board cannot check the reminder recipient", sendAt: Date.now() + 30_000 } as const;
    if (ctx.queuedMessages.length === 0) {
      if (ctx.originPluginId !== bb.pluginId || (!isExecutorReminderText(ctx.input.text) && !isStartReminder(ctx.input.text) && !isQueueDigest(ctx.input.text) && !isWorkingNotStartedReminder(ctx.input.text) && !isCommitNotice(ctx.input.text) && !isResumeNotice(ctx.input.text) && !expiryFooter.test(ctx.input.text) && !batchFooter.test(ctx.input.text)))
        return admitFresh(ctx, true);
      const { state, key, current, digestId, workingNotStartedId } = await classify(ctx.input.text, ctx.originPluginId);
      if (state === "real") return admitFresh(ctx, true);
      if (state === "deferred") return { action: "wait", reason: "Work Board is holding stale notices for the next input", sendAt: Date.now() + 30_000 };
      if (state === "trimmed") return { action: "reject", message: `Work Board trimmed a stale unassigned entry from a reminder for ${key || "a card"}` };
      if (state === "unknown" || (state === "valid" && current && !current())) return cannotCheck;
      // An inline attempt rejected as stale was refused before any turn: the reminder never reached its recipient.
      if (state !== "valid" && isCommitNotice(ctx.input.text)) withdrawCommitNotice(db, ctx.input.text);
      if (state !== "valid" && isWorkingNotStartedReminder(ctx.input.text)) markWorkingNotStartedWithdrawn(bb, { text: ctx.input.text }, "rejected by the pre-turn gate");
      return state === "valid" ? admitFresh(ctx, false, digestId ? [{ id: digestId, ...(current ? { current } : {}) }] : workingNotStartedId ? [{ id: workingNotStartedId, reminder: true, ...(current ? { current } : {}) }] : current ? [{ id: "", reminder: true, current }] : []) : { action: "reject", message: `Work Board withdrew a stale reminder for ${key || "a card"}` };
    }
    // Resolve the cards together so a mixed queue still fits inside the dispatch hook's read budget.
    const checked = await Promise.all(ctx.queuedMessages.map(async row => ({ ...(row.content.length !== 1 ? { state: "real" as const, key: "" } : await classify(rowText(row), row.originPluginId)), id: row.id })));
    const judged = checked.map(row => row.state === "valid" && row.current && !row.current() ? { ...row, state: "unknown" as const } : row);
    // The host hides claimed rows from the queue the recipient check reads, so the group is its own evidence: anything else
    // about to start a turn makes a lead's reminder needless. Reminders of two projects to one lead go together.
    const wakes = judged.some(row => !row.leadReminder && (row.state === "real" || row.state === "valid"));
    const decisions = wakes ? judged.map(row => row.leadReminder ? { ...row, state: "stale" as const } : row) : judged;
    if (decisions.some(row => row.state === "trimmed")) {
      void bb.experimental_hooks.recheck("message.dispatch");
      return { action: "wait", reason: "updating a Work Board queue reminder", sendAt: Date.now() + 5_000 };
    }
    const real = decisions.some(row => row.state === "real");
    // Core asks for one decision for the claimed group. An unverifiable reminder on
    // its own can wait. In a mixed group, withdraw only our advisory row so the real
    // input can proceed on the next pass.
    const withdrawals = decisions.filter(row => row.state === "stale" || (real && row.state === "unknown"));
    if (!withdrawals.length) {
      if (decisions.some(row => row.state === "unknown")) return cannotCheck;
      if (!real && !decisions.some(row => row.state === "valid") && decisions.some(row => row.state === "deferred")) return { action: "wait", reason: "Work Board is holding stale notices for the next input", sendAt: Date.now() + 30_000 };
      return admitFresh(ctx, real, decisions.flatMap(row => row.state === "valid" && (row.digestId || row.workingNotStartedId || row.current) ? [{ id: (row.digestId ?? row.workingNotStartedId ?? ""), ...(row.digestId ? {} : { reminder: true }), ...(row.current ? { current: row.current } : {}) }] : []));
    }
    const schedule = real ? MIXED_BACKOFF_MS : REMINDER_BACKOFF_MS;
    let pass = 0;
    for (const row of withdrawals) {
      const count = (passes.get(row.id) ?? 0) + 1;
      passes.set(row.id, count);
      pass = Math.max(pass, count);
    }
    const fresh = withdrawals.filter((row) => !deleting.has(row.id));
    for (const row of fresh) deleting.add(row.id);
    // A stopped-lead row is also taken back in its ledger, so the stop still owes what nobody read.
    for (const row of fresh) if (row.leadAttempt) void withdraw(ctx.thread.id, row.id, row.leadAttempt);
    const purged = fresh.filter((row) => !row.leadAttempt);
    if (purged.length) void purge(ctx.thread.id, purged).catch((error) => bb.log.warn(`stale_reminder_purge_failed thread=${ctx.thread.id}: ${errorMessage(error)}`));
    const reason = withdrawals.some(row => row.state === "unknown")
      ? "removing an unverifiable Work Board reminder"
      : "removing a stale Work Board reminder";
    return { action: "wait", reason, sendAt: Date.now() + schedule[Math.min(pass, schedule.length) - 1]! };
  }

  /** The host started a turn on the thread: the manual and background pauses of its cards end if it carries an input the gate let through. */
  async function turnStarted(threadId: string): Promise<void> {
    const waiting = startsOf(db, threadId);
    if (!waiting.length) return;
    try {
      const requests = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "50", afterSeq: String(Math.min(...waiting.map((start) => start.after))) });
      // A pass that ran during the read may have replaced an attempt.
      const started = startsOf(db, threadId).filter((start) => waiting.includes(start) && requests.some((request) => requestStarts(start, request)));
      if (!started.length) return;
      const note = [OWNER_NOTE, SESSION_NOTE].find((candidate) => started.some((start) => start.note === candidate)) ?? OWN_NOTE;
      db.transaction(() => {
        const cards = linkedCards(db, threadId);
        // Before the pauses end: the trail of the returned slot is written by comparing the count without this hold.
        clearStarts(db, threadId, cards);
        const keepEventWait = prTurn(started.flatMap((start) => start.messages), bb.pluginId) !== null;
        for (const taskId of cards) endPauses(db, taskId, "turn_started", threadId, { keepEventWait }, note);
      })();
      // The claims count from here on: the handoffs of the background pauses that just ended are spent.
      const reporters = started.flatMap((start) => start.messages.flatMap((message) => message.senderThreadId ?? []));
      for (const taskId of started.flatMap((start) => start.taskIds)) consumeHandoff(db, taskId, reporters);
    } catch (error) { bb.log.warn(`The pauses of ${threadId} could not be ended at its turn start: ${errorMessage(error)}`); }
  }

  /** The cards a turn of only PR messages is about, null for any other turn: the one classification for its admission and claim, as its start reads it. */
  const prCardsOf = (start: StartAttempt): ReadonlySet<string> | null => {
    const deliveries = prTurn(start.messages, bb.pluginId);
    return deliveries && new Set(deliveries.flatMap((id) => prDeliveryTask(db, id) ?? []));
  };

  /** Real input that starts a turn is admitted here; the pauses of the thread's cards end only once the turn has started. */
  async function admitFresh(ctx: MessageDispatchHookContext, real: boolean, digests: readonly { id: string; current?: () => boolean; reminder?: boolean }[] = []): Promise<MessageDispatchHookDecision> {
    const start = real && ctx.attempt === "start-turn" ? startAttempt(ctx) : null;
    const paused = () => linkedCards(db, ctx.thread.id).some((taskId) => hasPause(db, taskId));
    const refuse = (decision: MessageDispatchHookDecision) => {
      if (start) recordStart(db, start, paused() ? { ...start, proceed: false, deferred: false, taskIds: [], after: 0, note: SESSION_NOTE } : null);
      return decision;
    };
    const wait = await recoveryWait(ctx);
    if (wait) return refuse(wait);
    // The digest was judged before the recovery wait above; it must still hold when the turn is let through.
    if (digests.some((digest) => digest.current && !digest.current())) return refuse({ action: "wait", reason: "Work Board is checking a reminder again", sendAt: Date.now() + 30_000 });
    if (start) {
      // A turn takes a paused card back into the project's count with no admission. Only the owner's own input is let through at a full limit: every row must be judged by its host
      // metadata, and one confirmed owner row lets the whole group through in its order. Anything else waits, with its message and the pause kept, until a slot is free.
      const owner = ctx.queuedMessages.length ? ctx.queuedMessages.some((row) => isOwnerInput(row, bb.pluginId)) : isOwnerInput(ctx, bb.pluginId);
      const hosts = new Map<string, Awaited<ReturnType<typeof readFactsIfLimited>>>();
      // Cards whose settled claim these very rows carried (the host hid the rows during a pass and restored them on wait): judged again like a return from a pause.
      const marked = markedCards(db, ctx.thread.id, ctx.queuedMessages.map((row) => ({ id: row.id, createdAt: row.createdAt })));
      // The sessions the dispatch actually comes from: only a report from the session that ran a finished background command can take that command's handoff.
      const reporters = [...new Set((ctx.queuedMessages.length ? ctx.queuedMessages.map((row) => row.senderThreadId) : [ctx.senderThreadId]).filter((id): id is string => typeof id === "string"))];
      const prCards = prCardsOf(start);
      const projects = turnProjects(db, ctx.thread.id, marked, reporters, prCards);
      const cachedRefusal = (): MessageDispatchHookDecision | null => {
        const reusable = new Map<string, TurnHoldSnapshot>();
        if (!owner) for (const projectId of projects) {
          const cached = heldProjects.get(projectId);
          if (cached && Date.now() < cached.until && cached.generation === generation(cached.threads)) reusable.set(projectId, cached.snapshot);
        }
        if (!reusable.size) return null;
        const judged = db.transaction(() => {
          const held = cachedTurnHold(db, ctx.thread.id, reusable, markedCards(db, ctx.thread.id, ctx.queuedMessages.map((row) => ({ id: row.id, createdAt: row.createdAt }))), reporters, prCards);
          return held && { held, asked: requestHeldReturns(db, ctx.thread.id, prCards) };
        })();
        if (!judged) return null;
        const { held, asked } = judged;
        const entry = heldProjects.get(held.projectId)!;
        // A request made at a full count joins the back of the line and claims nothing, so the snapshot still holds. With room left it may claim: the stale generation drops the snapshot.
        if (asked.length && held.occupied >= held.limit) entry.generation = generation(entry.threads);
        announceReturns(held, asked);
        return refuse({ action: "wait", reason: turnHoldText(held), sendAt: entry.at + 30_000 });
      };
      let cached = cachedRefusal();
      if (cached) return cached;
      let releaseFlight = () => {};
      // One project read supplies a concurrent burst. Multi-project turns use the ordinary path, avoiding locks across projects.
      if (!owner && hostStore && projects.length === 1) {
        const projectId = projects[0]!;
        for (;;) {
          const running = heldFlights.get(projectId);
          if (!running) {
            let resolve!: () => void;
            const flight = new Promise<void>(done => { resolve = done; });
            heldFlights.set(projectId, flight);
            releaseFlight = () => { if (heldFlights.get(projectId) === flight) heldFlights.delete(projectId); resolve(); };
            break;
          }
          await running;
          cached = cachedRefusal();
          if (cached) return cached;
        }
      }
      try {
      const readAt = Date.now();
      const initial = new Map(projects.map(projectId => { const threads = projectThreads(projectId); return [projectId, { threads, generation: generation(threads) }] as const; }));
      if (!owner && hostStore) for (const projectId of projects) hosts.set(projectId, await readFactsIfLimited(bb, hostStore, projectId));
      // A claim of this thread whose own dispatch is still being held (another hook keeps its rows queued) is refreshed by identity on every pass: the newest turn event is read before the
      // hook answers, so an unrelated turn that ran while the rows waited can never settle the claim. A queued claim matches its row ids; an inline claim that was deferred became a row created
      // after the claim was written.
      const rowsKey = ctx.queuedMessages.length ? `queued:${ctx.queuedMessages.map((row) => row.id).sort().join(",")}` : null;
      const claimsSeenAgain = () => db.prepare<[string], { task_id: string; dispatch_key: string; claimed_at: string }>("SELECT task_id, dispatch_key, claimed_at FROM active_card_turn_claims WHERE thread_id=?").all(ctx.thread.id)
        .filter((claim) => claim.dispatch_key === rowsKey || (claim.dispatch_key.startsWith("inline:") && ctx.queuedMessages.some((row) => row.createdAt >= Date.parse(claim.claimed_at) - 5_000)));
      const pendingClaims = claimsSeenAgain();
      // The newest turn event of the thread before this dispatch: the claim settles only on a turn accepted after it, and a paused card resumes only on a turn request recorded after it.
      // Unreadable events mean neither could be judged, so the turn waits.
      let baseline = 0;
      let after = 0;
      const resumes = paused();
      try {
        const newest = { threadId: ctx.thread.id, order: "desc", limit: "1" } as const;
        if (projects.length || pendingClaims.length || marked.length) baseline = (await bb.sdk.threads.events.list({ ...newest, types: [...TURN_EVENTS] }))[0]?.seq ?? 0;
        if (resumes) after = (await bb.sdk.threads.events.list({ ...newest, types: ["client/turn/requested"] }))[0]?.seq ?? 0;
      } catch (error) { bb.log.warn(`Turn claim baseline unreadable for ${ctx.thread.id}: ${errorMessage(error)}`); return refuse({ action: "wait", reason: "Work Board cannot read the thread's turn history", sendAt: Date.now() + 30_000 }); }
      if (digests.some((digest) => digest.current && !digest.current())) return refuse({ action: "wait", reason: "Work Board is checking a reminder again", sendAt: Date.now() + 30_000 });
      // The dispatch's trusted identity: the queued rows' ids (a retry or replay carries the same ones); an inline dispatch has none and is identified by its thread.
      // An inline dispatch has no id and is never replayed by the core, so each one is its own dispatch: it replaces an older claim of the card and brings its own baseline.
      const dispatchKey = ctx.queuedMessages.length ? `queued:${ctx.queuedMessages.map((row) => row.id).sort().join(",")}` : `inline:${ctx.thread.id}:${randomUUID()}`;
      let hold: TurnHold | null = null;
      type Prepared = { projectId: string; snapshot: TurnHoldSnapshot; threads: string[]; generation: string; until: number };
      let prepared: Prepared | null = null;
      let claimedCards: string[] = [];
      let asked: ReturnType<typeof requestHeldReturns> = [];
      db.transaction(() => {
        // Marks and claims are read again here: a sweep may have released a claim while the events were being read, and a replay must not pass unchecked.
        const markedNow = markedCards(db, ctx.thread.id, ctx.queuedMessages.map((row) => ({ id: row.id, createdAt: row.createdAt })));
        if (!owner) {
          // A fresh project what-if can prove a refusal for this turn and the rest of the burst with one occupancy read.
          if (hostStore && projects.length === 1) {
            const projectId = projects[0]!;
            const first = initial.get(projectId);
            if (first && first.generation === generation(first.threads)) {
              const snapshot = turnHoldSnapshot(db, projectId, hosts.get(projectId) ?? {}, Date.now());
              if (first.generation === generation(first.threads)) {
                prepared = { projectId, snapshot, threads: first.threads, generation: first.generation, until: Math.min(readAt + 2_000, cacheDeadline()) };
                hold = cachedTurnHold(db, ctx.thread.id, new Map([[projectId, snapshot]]), markedNow, reporters, prCards);
              }
            }
          }
          hold ??= turnStartCheck(db, ctx.thread.id, (projectId) => hosts.get(projectId) ?? {}, markedNow, reporters, prCards);
          if (hold) {
            // A turn held only for want of proof asks for nothing.
            if (!hold.proof) asked = requestHeldReturns(db, ctx.thread.id, prCards);
            return;
          }
        }
        for (const claim of claimsSeenAgain()) db.prepare<[number, string, string, string]>("UPDATE active_card_turn_claims SET baseline_seq=MAX(baseline_seq, ?), quiet_since=NULL WHERE task_id=? AND dispatch_key=? AND claimed_at=?").run(baseline, claim.task_id, claim.dispatch_key, claim.claimed_at);
        claimedCards = claimTurnCards(db, ctx.thread.id, dispatchKey, baseline, markedNow, Date.now(), reporters, prCards);
      })();
      // The claims are committed: the handoffs of background pauses already gone are spent. A write that failed leaves the handoff intact for the retry.
      for (const taskId of claimedCards) consumeHandoff(db, taskId, reporters);
      const held = hold as TurnHold | null;
      if (held) {
        recordAudit(db, { projectId: held.projectId, taskKey: held.keys.join(", "), path: "turn start", actor: ctx.thread.id, outcome: "held", occupancy: held.occupied, limit: held.limit,
          cause: `a turn on ${ctx.thread.id} would return ${held.keys.join(", ")} to the count; ${held.blocker ? `${held.blocker.key} / ${held.blocker.threadId} [${held.blocker.reasonCode}]: ${held.blocker.reason}. ${held.blocker.recovery}` : "the message waits until a slot frees or the owner writes directly; a card's return in line does not wait for it"}`, dedupe: `${held.keys.join(",")}:${held.occupied}:${held.limit}:${held.blocker?.taskId}:${held.blocker?.threadId}:${held.blocker?.reasonCode}` });
        const ready = prepared as Prepared | null;
        if (ready && ready.until > Date.now() && !(asked.length && held.occupied < held.limit)) {
          if (heldProjects.size >= 4096 && !heldProjects.has(ready.projectId)) heldProjects.delete(heldProjects.keys().next().value!);
          heldProjects.set(ready.projectId, { ...ready, generation: generation(ready.threads), at: readAt });
        }
        announceReturns(held, asked);
        return refuse({ action: "wait", reason: turnHoldText(held), sendAt: readAt + 30_000 });
      }
      // Recorded in the same synchronous step as the claim, so the next dispatch already counts it.
      const own = start.messages.every((message) => message.originPluginId === bb.pluginId);
      recordStart(db, start, resumes ? { ...start, proceed: true, deferred: false, taskIds: claimedCards, after, note: owner ? OWNER_NOTE : own ? OWN_NOTE : SESSION_NOTE } : null);
      } finally { releaseFlight(); }
    }
    if (!start) dropRefused(db, startAttempt(ctx));
    // Last, so that anything above that throws (the gate then answers wait) never leaves a digest marked admitted.
    if (digests.some((digest) => !digest.reminder)) markDigestsAdmitted(bb, digests.filter((digest) => !digest.reminder).map((digest) => digest.id));
    if (digests.some((digest) => digest.reminder)) markWorkingNotStartedAdmitted(bb, digests.filter((digest) => digest.reminder).map((digest) => digest.id));
    return { action: "proceed" };
  }

  /** The gate's answer, and the fallback answer when it throws: a hook must always answer. Every wait it returns, from either path, is bounded by the one caller below. */
  async function answer(ctx: MessageDispatchHookContext): Promise<MessageDispatchHookDecision> {
    try {
      return await decide(ctx);
    } catch (error) {
      // Answering is mandatory (a throw fails the attempt). Without its database the gate cannot tell a stale reminder,
      // so an attempt carrying one waits (never delivered unjudged); anything else goes through.
      bb.log.warn(`Dispatch gate failed for ${ctx.thread.id}: ${errorMessage(error)}`);
      const protectedNotice = (text: string, origin: string | null) =>
        isReminder(text, origin) || !!batchId(text, origin) || (origin === bb.pluginId && (expiryFooter.test(text) || isStartReminder(text) || isQueueDigest(text) || isWorkingNotStartedReminder(text) || isCommitNotice(text) || isResumeNotice(text)));
      const reminder = ctx.queuedMessages.length
        ? ctx.queuedMessages.some((row) => protectedNotice(rowText(row), row.originPluginId))
        : protectedNotice(ctx.input.text, ctx.originPluginId);
      if (reminder) return { action: "wait", reason: "Work Board cannot check a reminder", sendAt: Date.now() + 30_000 };
      // A start-turn that could take a paused card back into a project with a limit is not let through unchecked: the capacity could not be read, so it waits like any other held turn.
      let limited = false;
      try { limited = ctx.attempt === "start-turn" && turnProjects(db, ctx.thread.id, markedCards(db, ctx.thread.id, ctx.queuedMessages.map((row) => ({ id: row.id, createdAt: row.createdAt }))), (ctx.queuedMessages.length ? ctx.queuedMessages.map((row) => row.senderThreadId) : [ctx.senderThreadId]).filter((id): id is string => typeof id === "string"), prCardsOf(startAttempt(ctx))).length > 0; } catch { /* the database is unreadable: nothing says the thread is limited */ }
      return limited ? { action: "wait", reason: "Work Board cannot check the project's active-card capacity", sendAt: Date.now() + 30_000 } : { action: "proceed" };
    }
  }

  // The only place a decision leaves the gate: a wait reason the host would drop (and fail the message with it) never gets out, whichever path produced it.
  bb.experimental_hooks.on("message.dispatch", async (ctx) => boundWaitDecision(await answer(ctx)));
  // Only a hook pass produces a plugin wait; a core wait (thread busy, turn starting, time) says nothing about the attempt.
  bb.events.on("message.queued", ({ entry }) => {
    if (entry.waitingOn?.kind === "plugin") deferStart(db, entry.threadId, entry.id, startMessage(entry));
  });
  // The user's "Send now" skips plugin hooks, so a refused row is dispatched with no `proceed`. The turn starts after this event, and the pause ends there.
  bb.events.on("message.dispatched", ({ entry }) => passRefused(db, entry.threadId, entry.id, startMessage(entry), entry.originPluginId === bb.pluginId ? OWN_NOTE : SESSION_NOTE));
  bb.events.on("thread.active", ({ thread }) => turnStarted(thread.id));
}
