/**
 * Reminds a card's lead that stopped with nothing to wake it, then tells the manager once.
 *
 * It lives on the attention ledger (occurrences, attempts, receipts, withdrawals and the dispatch gate) under
 * its own kind and project switch. A "stop" is the cards one lead at one completed turn is told about, as its
 * occurrences; a card that becomes eligible after a notice went out starts another. A turn made only by the reminder, or
 * a compaction, leaves a stop as it is; a wait, another turn, a new lead or a card that stops being eligible ends it.
 * Anything unreadable changes nothing.
 *
 * A lead whose session failed and will not continue by itself gets no reminder: the manager is told at once, in one
 * message for all leads that failed together. A closed stop under the failure's key records that it was told.
 */
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { workerAttachmentSql } from "../activity/qualification";
import { UNANSWERED_QUESTION } from "../db/waiting-on-owner";
import { COMMIT_WATCH } from "../git-sync/commit-watch";
import { isClosedIn, isDoneIn } from "../db/status-sql";
import { LEAD_MANAGER_TAIL, LEAD_REMINDER_TAIL } from "../notices/lead-idle-text";
import { resumeWakePending } from "../pause/resume-notice";
import { errorMessage } from "../shared/errors";
import { deliverWithReceipt, type Receipt } from "../steer";
import { DEFAULT_TASK_STATUSES } from "../shared/statuses";
import { BACKLOG_STATUS } from "../shared/status-roles";
import { bumpRev } from "./ledger";
import { configuredManager, getModeRow } from "./modes";
import { epicTasksInWork, queuedWaiting, staleRows } from "./observe";
import { abandoned, busy, pluginWaits, readFailure, readLead, readTurns, readWaits, type LeadFailure, type LeadTurns, type PluginWaits, type Waits } from "./lead-idle-host";
import { closeMember, closeStop, LEAD_IDLE_KIND, LEAD_IDLE_SIGNAL, openMembers, openStops, syncLeadMode, withdrawAttempt, type LeadStop } from "./lead-idle-mode";
import { attentionMarker, attentionService } from "./service";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Audience = "lead" | "manager";

export const LEAD_IDLE_CRON = "* * * * *";
const RETRY_BACKOFF_MS = 60_000;
const RETRY_BACKOFF_CAP_MS = 30 * 60_000;
/** Definite delivery failures of the reminder before the manager is told without it. */
const LEAD_FAILURES = 3;
/** Report kinds under which the lead says it waits; `working`, `resolution` and free progress text are not waits. */
const WAITING_REPORTS = ["blocked", "blocker", "question", "waiting-owner", "ready", "ready-install", "ready-close"];
/** A failure is told only once a retry could have been booked for it: bb's own decision takes under a minute. */
const FAILURE_SETTLE_MS = 60_000;
/** Younger failures hold the message so one names them all, but never past this age of the oldest: it is due within two minutes. */
const FAILURE_BATCH_MS = 110_000;

export interface LeadCard {
  id: string;
  key: string;
  lead: string;
  statusName: string;
}

/** The cards whose lead could be reminded, judged from the database alone: status, lead link and card waits. */
export function leadCards(db: Database, trackerId: string, nowMs = Date.now()): LeadCard[] {
  const waitFloor = new Date(nowMs - COMMIT_WATCH.deadlineMs).toISOString();
  const rows = db.prepare<[string, string, string], { id: string; key: string; lead: string; status: string; type: string; statuses: string | null }>(
    `SELECT t.id, t.type, t.status, p.statuses, p.prefix || '-' || t.number AS key, x.thread_id AS lead
     FROM tasks t JOIN projects p ON p.id=t.project_id JOIN task_threads x ON x.task_id=t.id AND x.role='lead' AND x.historical_lead=0
     WHERE t.project_id=? AND t.archived_at IS NULL AND t.status<>'${BACKLOG_STATUS}' AND NOT ${isClosedIn("t")}
       AND (t.pending_report_id IS NULL OR COALESCE(t.progress_kind,'') NOT IN (${WAITING_REPORTS.map((kind) => `'${kind}'`).join(", ")}))
       AND NOT EXISTS (SELECT 1 FROM task_questions q WHERE q.task_id=t.id AND ${UNANSWERED_QUESTION})
       AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN tasks b ON b.id=d.blocking_task_id WHERE d.task_id=t.id AND NOT ${isDoneIn("b")})
       -- A pause past its deadline that is still there waits for a slot, so it still counts.
       AND NOT EXISTS (SELECT 1 FROM task_pauses w WHERE w.task_id=t.id AND w.applied=1)
       AND NOT EXISTS (SELECT 1 FROM task_plans pl WHERE pl.task_id=t.id AND pl.state='in_review' AND COALESCE(pl.reviewer_kind,'owner')='owner')
       AND NOT EXISTS (SELECT 1 FROM commit_watches c WHERE c.task_id=t.id AND c.stopped IS NULL AND c.reported IS NULL AND c.registered_at > ?)
       -- A running check of a linked open PR wakes the lead when it ends. An old snapshot and a required check that never reported are not one.
       AND NOT EXISTS (SELECT 1 FROM task_pr_links l JOIN git_pr_snapshots s ON s.project_id=t.project_id AND s.identity=l.identity JOIN json_each(s.payload,'$.checks') k
         WHERE l.task_id=t.id AND COALESCE(json_extract(l.payload,'$.excluded'),0)=0 AND json_extract(s.payload,'$.state') IN ('open','draft') AND json_extract(s.payload,'$.observedAt') > ?
           AND json_extract(k.value,'$.state')='pending' AND json_extract(k.value,'$.app')<>'required')
     ORDER BY t.number`,
  ).all(trackerId, waitFloor, waitFloor);
  if (!rows.length) return [];
  const facts = staleRows(db, rows.map((row) => row.id), undefined, nowMs);
  const queued = queuedWaiting(db, facts);
  const ongoing = new Set(facts.filter((fact) => fact.ongoing).map((fact) => fact.id));
  const inWork = epicTasksInWork(db, rows.filter((row) => row.type === "epic").map((row) => row.id));
  return rows.filter((row) => !queued.has(row.id) && !ongoing.has(row.id) && !inWork.has(row.id) && !resumeWakePending(db, row.id)).map((row) => {
    const statuses = row.statuses ? JSON.parse(row.statuses) as { id: string; name: string }[] : [];
    const name = (statuses.length ? statuses : DEFAULT_TASK_STATUSES).find((status) => status.id === row.status)?.name ?? row.status;
    return { id: row.id, key: row.key, lead: row.lead, statusName: name.replace(/\s+/g, " ") };
  });
}

const workerThreads = (db: Database, taskIds: readonly string[]): string[] =>
  db.prepare<[string], { thread_id: string }>(`SELECT DISTINCT x.thread_id FROM task_threads x WHERE x.task_id IN (SELECT value FROM json_each(?)) AND ${workerAttachmentSql("x")}`)
    .all(JSON.stringify(taskIds)).map((row) => row.thread_id);

const isReminderBatch = (db: Database) => (batchId: string) =>
  !!db.prepare<[string]>("SELECT 1 FROM attention_attempts WHERE batch_id=? AND kind='lead-idle' AND audience='lead'").get(batchId);

interface Attempt {
  attempt_id: string;
  tracker_id: string;
  batch_id: string;
  recipient_thread_id: string;
  audience: Audience;
  stop_id: string;
  started_at: string;
  outcome: string;
  withdrawn: number;
  pending: number;
}

const stopAttempts = (db: Database, stopId: string) => db.prepare<[string], Attempt>(
  `SELECT a.attempt_id, a.tracker_id, a.batch_id, a.recipient_thread_id, a.audience, a.stop_id, a.started_at, a.outcome,
     EXISTS(SELECT 1 FROM attention_withdrawals w WHERE w.attempt_id=a.attempt_id) AS withdrawn,
     EXISTS(SELECT 1 FROM attention_withdrawals w WHERE w.attempt_id=a.attempt_id AND w.state='pending') AS pending
   FROM attention_attempts a WHERE a.stop_id=? ORDER BY a.started_at, a.rev`,
).all(stopId);

const stopOf = (db: Database, stopId: string) => db.prepare<[string], LeadStop>("SELECT * FROM lead_idle_stops WHERE id=?").get(stopId);

/**
 * Ends what a judged notice found waiting, once the reminder has ended: the sweep may never see a wait that starts and ends between
 * two passes, and the stop would then send the escalation it still owes. Without a `reason` the database is what waits.
 */
function endWaited(db: Database, stopId: string, reason?: string): void {
  const stop = stopOf(db, stopId);
  if (!stop || stop.closed_at || stop.manager_due_at === null) return;
  if (reason !== undefined) return closeStop(db, stop, `waiting: ${reason}`);
  const eligible = new Set(leadCards(db, stop.tracker_id).filter((card) => card.lead === stop.thread_id).map((card) => card.id));
  for (const member of openMembers(db, stop.id)) if (!eligible.has(member.task_id)) closeMember(db, member, "no longer eligible");
  if (!openMembers(db, stop.id).length) closeStop(db, stop, "no cards left");
}

/**
 * Whether a claimed or queued notice still matches the database: its stop is open, notices are on, an escalation is still
 * addressed to the project's manager, and every card it names is still an eligible card of that lead. Read right before a
 * send and again as the queued row starts.
 */
export function leadAttemptCurrent(db: Database, attemptId: string): boolean {
  // A failed attempt is retried as a new one: its row, should the host still send it, is stale.
  const attempt = db.prepare<[string], { tracker_id: string; stop_id: string; audience: Audience; recipient_thread_id: string }>(
    "SELECT tracker_id, stop_id, audience, recipient_thread_id FROM attention_attempts WHERE attempt_id=? AND kind='lead-idle' AND outcome<>'failed'").get(attemptId);
  const stop = attempt && stopOf(db, attempt.stop_id);
  if (!attempt || !stop || stop.closed_at || getModeRow(db, attempt.tracker_id, LEAD_IDLE_KIND).effective_mode !== "live") return false;
  if (attempt.audience === "manager" && configuredManager(db, attempt.tracker_id) !== attempt.recipient_thread_id) return false;
  if (db.prepare<[string]>("SELECT 1 FROM attention_withdrawals WHERE attempt_id=? AND state='pending'").get(attemptId)) return false;
  const eligible = new Set(leadCards(db, attempt.tracker_id).filter((card) => card.lead === stop.thread_id).map((card) => card.id));
  const items = db.prepare<[string], { task_id: string; cleared_at: string | null }>(
    "SELECT o.task_id, o.cleared_at FROM attention_attempt_items i JOIN manager_attention o ON o.id=i.occurrence_id WHERE i.attempt_id=?").all(attemptId);
  return items.length > 0 && items.every((item) => item.cleared_at === null && eligible.has(item.task_id));
}

/**
 * The whole check again, host facts included. `dispatching` is the gate judging a queued row: a reminder to the lead is then
 * what starts it, so its own run state is not held against it.
 */
export async function checkLeadAttempt(bb: BbPluginApi, attemptId: string, dispatching = false, plugins: PluginWaits = pluginWaits(bb)): Promise<"current" | "stale" | "unknown"> {
  const db = bb.storage.database();
  const attempt = db.prepare<[string], { audience: Audience; stop_id: string; batch_id: string }>("SELECT audience, stop_id, batch_id FROM attention_attempts WHERE attempt_id=?").get(attemptId);
  const stop = attempt && stopOf(db, attempt.stop_id);
  if (!attempt || !stop) return "stale";
  const current = () => {
    if (leadAttemptCurrent(db, attemptId)) return true;
    endWaited(db, stop.id);
    return false;
  };
  if (!current()) return "stale";
  const lead = await readLead(bb, stop.thread_id);
  if (lead.kind !== "live") return lead.kind === "gone" ? "stale" : "unknown";
  // A failed lead is the manager's to hear of, at once and as a failure.
  if (lead.item.status === "error") return "stale";
  if (!(dispatching && attempt.audience === "lead")) {
    const running = busy(lead.item);
    if (running !== false) return running ? "stale" : "unknown";
  }
  const turns = await readTurns(bb, stop.thread_id, isReminderBatch(db));
  if (!turns) return "unknown";
  if (turns.key !== stop.turn_key) return "stale";
  const waits = await readWaits(bb, plugins, lead.item, workerThreads(db, openMembers(db, stop.id).map((row) => row.task_id)), new Set([attempt.batch_id]));
  if (waits.state === "waiting") {
    endWaited(db, stop.id, waits.reason);
    return "stale";
  }
  // Reminders of two projects queued at one lead start together: neither holds the other back at the gate.
  if (waits.state === "unknown" || (waits.state === "deferred" && !(dispatching && attempt.audience === "lead"))) return "unknown";
  return current() ? "current" : "stale";
}

const cardLines = (cards: readonly LeadCard[]) => cards.map((card) => `- [${card.key}](/plugins/work-board/work-board/task/${card.key}): ${card.statusName}`).join("\n");
const counted = (cards: readonly LeadCard[]) => cards.length === 1 ? "1 card" : `${cards.length} cards`;

function messageText(audience: Audience, cards: readonly LeadCard[], leadId: string, reminded: boolean): string {
  return audience === "lead"
    ? `\`Stale status\`: you stopped with nothing that would wake you on ${counted(cards)}\n${cardLines(cards)}\n\n${LEAD_REMINDER_TAIL}`
    : `\`Stale status\`: the lead @thread:${leadId} stopped on ${counted(cards)} and ${reminded ? "did not continue after a reminder" : "could not be confirmed as reminded"}\n${cardLines(cards)}\n\n${LEAD_MANAGER_TAIL}`;
}

type FailedLead = LeadFailure & { lead: string };

function failureText(failed: readonly (FailedLead & { cards: readonly LeadCard[] })[]): string {
  const lines = failed.map((one) => `- lead @thread:${one.lead}: ${one.cards.map((card) => `[${card.key}](/plugins/work-board/work-board/task/${card.key}): ${card.statusName}`).join(", ")}\n  Error: ${one.error}`);
  const who = failed.length === 1 ? "1 lead ended its turn" : `${failed.length} leads ended their turns`;
  return `\`Lead failed\`: ${who} with an error and will not continue by itself\n${lines.join("\n")}\n\nRetry the failed turn with \`bb thread retry <thread id>\` (add \`--send-at 1h\` to run it later), or start a new lead.`;
}

const instances = new WeakMap<BbPluginApi, ReturnType<typeof createLeadIdle>>();
export function leadIdleService(bb: BbPluginApi): ReturnType<typeof createLeadIdle> {
  let found = instances.get(bb);
  if (!found) instances.set(bb, found = createLeadIdle(bb));
  return found;
}

function createLeadIdle(bb: BbPluginApi) {
  const db: Database = bb.storage.database();
  let sweeping: Promise<void> | undefined;
  let closed = false;
  let wake: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  const warn = (error: unknown) => { if (!closed) bb.log.warn(`Stopped-lead check: ${errorMessage(error)}`); };

  /** A pass between two scheduled ones, at the moment a failure falls due. */
  function wakeAt(at: number): void {
    if (closed || (wake && wake.at <= at)) return;
    clearTimeout(wake?.timer);
    wake = { at, timer: setTimeout(() => { wake = undefined; void sweep().catch(warn); }, at - Date.now()) };
  }

  /** One message to the manager for the failures not yet told. */
  async function reportFailures(trackerId: string, failures: readonly FailedLead[]): Promise<void> {
    const untoldFailures = () => {
      const cards = leadCards(db, trackerId);
      return failures
        .filter((one) => !db.prepare<[string, string, string]>("SELECT 1 FROM lead_idle_stops WHERE tracker_id=? AND thread_id=? AND turn_key=?").get(trackerId, one.lead, `failed:${one.key}`))
        .map((one) => ({ ...one, cards: cards.filter((card) => card.lead === one.lead) }))
        .filter((one) => one.cards.length);
    };
    const times = untoldFailures().map((one) => one.at);
    if (!times.length) return;
    const due = Math.min(Math.max(...times) + FAILURE_SETTLE_MS, Math.min(...times) + FAILURE_BATCH_MS);
    if (Date.now() < due) return wakeAt(due);
    const manager = await attentionService(bb).lookupManager(configuredManager(db, trackerId));
    if (manager.status !== "usable") return;
    // Recorded before the send, so a restart or a lost response never tells a failure twice.
    const claimed = db.transaction(() => {
      if (configuredManager(db, trackerId) !== manager.threadId) return [];
      const at = new Date().toISOString();
      return untoldFailures().filter((one) => one.lead !== manager.threadId && Date.now() - one.at >= FAILURE_SETTLE_MS).map((one) => {
        const id = randomUUID();
        db.prepare("INSERT INTO lead_idle_stops(id, tracker_id, thread_id, turn_key, closed_at, closed_reason, created_at) VALUES (?, ?, ?, ?, ?, 'failure told', ?)")
          .run(id, trackerId, one.lead, `failed:${one.key}`, at, at);
        return { ...one, id };
      });
    })();
    if (!claimed.length) return;
    let receipt: Receipt;
    let writing = false;
    try {
      receipt = await deliverWithReceipt(bb, manager.threadId, failureText(claimed), `<!-- work-board-lead-failed:${claimed[0]!.id} -->`, { fresh: true, onWrite: () => { writing = true; } });
    } catch (error) {
      receipt = { outcome: writing ? "unknown" : "failed", error: errorMessage(error) };
    }
    if (receipt.outcome !== "failed") return;
    for (const one of claimed) db.prepare<[string]>("DELETE FROM lead_idle_stops WHERE id=?").run(one.id);
    warn(receipt.error);
  }

  /** Whether nobody has been told of the stop's cards yet, so another card can still be named with them. */
  function untold(stop: LeadStop): boolean {
    const attempts = stopAttempts(db, stop.id).filter((row) => !row.withdrawn);
    return stop.manager_due_at === null && attempts.every((row) => row.outcome === "failed") && attempts.length < LEAD_FAILURES;
  }

  /**
   * Adds the cards that are still eligible to the untold stop of this lead and turn, made when there is none. One
   * transaction, so a card is in one open stop.
   */
  function joinStop(trackerId: string, leadId: string, turnKey: string, cards: readonly LeadCard[]): void {
    db.transaction(() => {
      if (getModeRow(db, trackerId, LEAD_IDLE_KIND).effective_mode !== "live") return;
      const eligible = new Set(leadCards(db, trackerId).filter((card) => card.lead === leadId).map((card) => card.id));
      const taken = new Set(openStops(db, trackerId).flatMap((stop) => openMembers(db, stop.id)).map((row) => row.task_id));
      const members = cards.filter((card) => eligible.has(card.id) && !taken.has(card.id));
      if (!members.length) return;
      const open = openStops(db, trackerId).find((stop) => stop.thread_id === leadId && stop.turn_key === turnKey && untold(stop));
      const id = open?.id ?? randomUUID();
      const at = new Date().toISOString();
      if (!open) db.prepare<[string, string, string, string, string]>("INSERT INTO lead_idle_stops(id, tracker_id, thread_id, turn_key, created_at) VALUES (?, ?, ?, ?, ?)").run(id, trackerId, leadId, turnKey, at);
      for (const card of members) {
        const rev = bumpRev(db, trackerId);
        db.prepare("INSERT INTO manager_attention(id, tracker_id, task_id, task_key, kind, signal, first_seen_at, eligible_at, created_rev, rev, stop_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(randomUUID(), trackerId, card.id, card.key, LEAD_IDLE_KIND, LEAD_IDLE_SIGNAL, at, at, rev, rev, id);
      }
    })();
  }

  /**
   * Claim one notice of a stop. The cards are rechecked, and a stop gets one notice per audience: only one that definitely
   * failed, or was taken back unread, leaves the place open.
   */
  function claim(stopId: string, audience: Audience, recipient: string): { attempt: string; batch: string; cards: LeadCard[]; stop: LeadStop } | null {
    return db.transaction(() => {
      const stop = stopOf(db, stopId);
      if (!stop || stop.closed_at) return null;
      const mode = getModeRow(db, stop.tracker_id, LEAD_IDLE_KIND);
      if (mode.effective_mode !== "live") return null;
      if (audience === "manager" && configuredManager(db, stop.tracker_id) !== recipient) return null;
      if (stopAttempts(db, stopId).some((row) => row.pending || (row.audience === audience && !row.withdrawn && row.outcome !== "failed"))) return null;
      const eligible = new Map(leadCards(db, stop.tracker_id).filter((card) => card.lead === stop.thread_id).map((card) => [card.id, card]));
      for (const member of openMembers(db, stopId)) if (!eligible.has(member.task_id)) closeMember(db, member, "no longer eligible");
      const members = openMembers(db, stopId);
      if (!members.length) return null;
      const attempt = randomUUID();
      const batch = randomUUID();
      // `recipient_source` is constrained to the older values; a lead is recorded as the parent session it is for its work.
      db.prepare("INSERT INTO attention_attempts(attempt_id, tracker_id, kind, generation, batch_id, recipient_thread_id, recipient_source, started_at, outcome, rev, audience, stop_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)")
        .run(attempt, stop.tracker_id, LEAD_IDLE_KIND, mode.effective_generation, batch, recipient, audience === "lead" ? "parent" : "manager", new Date().toISOString(), bumpRev(db, stop.tracker_id), audience, stopId);
      for (const member of members) db.prepare<[string, string]>("INSERT INTO attention_attempt_items(attempt_id, occurrence_id) VALUES (?, ?)").run(attempt, member.id);
      return { attempt, batch, cards: members.map((member) => eligible.get(member.task_id)!), stop };
    })();
  }

  async function send(stopId: string, audience: Audience, recipient: string, reminded: boolean): Promise<void> {
    const claimed = claim(stopId, audience, recipient);
    if (!claimed) return;
    const attention = attentionService(bb);
    const ref = { attempt_id: claimed.attempt, tracker_id: claimed.stop.tracker_id };
    await attention.track(claimed.attempt, async () => {
      if (!db.prepare<[string, number, string]>("UPDATE attention_attempts SET outcome='sending', transport_started_at=?, rev=? WHERE attempt_id=? AND outcome='claimed'")
        .run(new Date().toISOString(), bumpRev(db, ref.tracker_id), ref.attempt_id).changes) return;
      let receipt: Receipt;
      let writing = false;
      try {
        receipt = await deliverWithReceipt(bb, recipient, messageText(audience, claimed.cards, claimed.stop.thread_id, reminded), attentionMarker(claimed.batch), {
          fresh: true, queued: true, distinctSkip: true,
          onWrite: () => { writing = true; },
          guard: () => leadAttemptCurrent(db, claimed.attempt),
          // Its own reads, never the sweep's: a run or a question may have started since those were made.
          verify: async () => await checkLeadAttempt(bb, claimed.attempt) === "current",
        });
      } catch (error) {
        // Only an error after the write began can have left a message behind; before it nothing was sent, so it is tried again.
        receipt = { outcome: writing ? "unknown" : "failed", error: errorMessage(error) };
      }
      // Nothing was written: the attempt never existed as far as retries and escalation are concerned.
      if (receipt.outcome === "failed" && receipt.skipped) db.prepare<[string]>("DELETE FROM attention_attempts WHERE attempt_id=?").run(claimed.attempt);
      else attention.recordReceipt(ref, receipt);
    });
  }

  /** The next notice a stop owes, if it is due: the reminder first, then, one threshold later, the manager once. */
  async function advance(stopId: string, turns: LeadTurns, waits: Waits, threshold: number): Promise<void> {
    const stop = stopOf(db, stopId);
    if (!stop || stop.closed_at || !openMembers(db, stopId).length) return;
    const attempts = stopAttempts(db, stopId);
    if (attempts.some((row) => row.pending)) return;
    const reminders = attempts.filter((row) => row.audience === "lead");
    const ended = reminders.map((row) => turns.reminderEnds.get(row.batch_id)).filter((at): at is number => at !== undefined).at(-1);
    let due = stop.manager_due_at === null ? null : Date.parse(stop.manager_due_at);
    const schedule = (at: number) => {
      due = at;
      db.prepare<[string, string]>("UPDATE lead_idle_stops SET manager_due_at=? WHERE id=?").run(new Date(at).toISOString(), stopId);
    };
    if (ended !== undefined) schedule(ended + threshold);
    else if (due === null) {
      const live = reminders.filter((row) => !row.withdrawn);
      const last = live.at(-1);
      // One reminder at a time: a newer stop waits until the lead has read what is queued.
      if (!last) return waits.queuedReminders.size ? undefined : send(stopId, "lead", stop.thread_id, false);
      if (last.outcome === "claimed" || last.outcome === "sending") return;
      if (last.outcome === "failed") {
        const failures = live.filter((row) => row.outcome === "failed").length;
        if (failures >= LEAD_FAILURES) schedule(Date.now());
        else if (Date.now() - Date.parse(last.started_at) >= Math.min(RETRY_BACKOFF_MS * 2 ** (failures - 1), RETRY_BACKOFF_CAP_MS))
          return send(stopId, "lead", stop.thread_id, false);
        else return;
      } else {
        // A reminder still waiting in the lead's queue has not been read, so it cannot escalate.
        if (last.outcome !== "unknown" && waits.queuedReminders.size) return;
        // Unconfirmed, or gone from the queue with no turn: never sent again, and the manager hears one threshold later.
        schedule(Date.now() + threshold);
      }
    }
    if (due === null || Date.now() < due || waits.queuedReminders.size) return;
    const told = stopAttempts(db, stopId).filter((row) => row.audience === "manager" && !row.withdrawn);
    const last = told.at(-1);
    if (last) {
      if (last.outcome !== "failed") return;
      if (Date.now() - Date.parse(last.started_at) < Math.min(RETRY_BACKOFF_MS * 2 ** (told.filter((row) => row.outcome === "failed").length - 1), RETRY_BACKOFF_CAP_MS)) return;
    }
    const manager = await attentionService(bb).lookupManager(configuredManager(db, stop.tracker_id));
    // With no usable manager the notice stays owed; the lead is not reminded again.
    if (manager.status !== "usable" || manager.threadId === stop.thread_id) return;
    await send(stopId, "manager", manager.threadId, ended !== undefined);
  }

  async function sweepLead(trackerId: string, leadId: string, since: number, threshold: number, plugins: PluginWaits): Promise<FailedLead | undefined> {
    const stopsOf = () => openStops(db, trackerId).filter((stop) => stop.thread_id === leadId);
    const lead = await readLead(bb, leadId);
    if (lead.kind === "unknown") return;
    if (lead.kind === "gone") {
      for (const stop of stopsOf()) closeStop(db, stop, "lead gone");
      return;
    }
    if (busy(lead.item) !== false) return;
    if (lead.item.status === "error") {
      // A reminder would go to the failed session itself.
      for (const stop of stopsOf()) closeStop(db, stop, "lead failed");
      const failure = await readFailure(bb, leadId);
      return failure ? { ...failure, lead: leadId } : undefined;
    }
    const turns = await readTurns(bb, leadId, isReminderBatch(db));
    if (!turns) return;
    for (const stop of stopsOf()) if (stop.turn_key !== turns.key) closeStop(db, stop, "new turn");
    const idle = Date.now() - Math.max(turns.endedAt ?? lead.item.createdAt, since) >= threshold;
    const cards = leadCards(db, trackerId).filter((card) => card.lead === leadId);
    const members = new Set(stopsOf().flatMap((stop) => openMembers(db, stop.id)).map((row) => row.task_id));
    const fresh = cards.filter((card) => !members.has(card.id));
    if (!stopsOf().length && (!idle || !fresh.length)) return;
    const judged = new Set(stopsOf().flatMap((stop) => stopAttempts(db, stop.id)).map((row) => row.batch_id));
    const waits = await readWaits(bb, plugins, lead.item, workerThreads(db, cards.map((card) => card.id)), judged);
    if (waits.state === "waiting") {
      for (const stop of stopsOf()) closeStop(db, stop, `waiting: ${waits.reason}`);
      return;
    }
    if (waits.state !== "clear") return;
    if (idle && fresh.length) joinStop(trackerId, leadId, turns.key, fresh);
    for (const stop of stopsOf()) await advance(stop.id, turns, waits, threshold);
  }

  /**
   * Settles escalations still in a queue. One at a session that is no longer the manager is taken back, so the new manager is
   * told; one the host gave up on was never delivered and is retried. One that has left its queue may have been read.
   */
  async function reconcileManagerQueues(trackerId: string): Promise<void> {
    const manager = configuredManager(db, trackerId);
    const told = openStops(db, trackerId).flatMap((stop) => stopAttempts(db, stop.id))
      .filter((row) => row.audience === "manager" && !row.withdrawn && row.outcome !== "failed");
    for (const row of told) {
      const former = row.recipient_thread_id !== manager;
      if (!former && row.outcome !== "queued" && row.outcome !== "appended") continue;
      try {
        const queue = await bb.sdk.threads.queuedMessages.list({ threadId: row.recipient_thread_id, signal: AbortSignal.timeout(10_000) });
        const queued = queue.find((item) => item.content.some((part) => part.type === "text" && part.text.includes(attentionMarker(row.batch_id))));
        if (!queued) continue;
        if (former) withdrawAttempt(db, row.attempt_id, "the project has another manager");
        else if (abandoned(queued)) await attentionService(bb).abandon(row.attempt_id, queued.id);
      } catch (error) { warn(error); }
    }
  }

  async function sweepTracker(trackerId: string, plugins: PluginWaits): Promise<void> {
    const mode = syncLeadMode(db, trackerId);
    await reconcileManagerQueues(trackerId);
    // Settles half-made sends and deletes queued rows of withdrawn notices.
    await attentionService(bb).recover(trackerId, true);
    if (!mode.live) return;
    const threshold = db.prepare<[string], { minutes: number }>("SELECT lead_idle_minutes AS minutes FROM projects WHERE id=?").get(trackerId)!.minutes * 60_000;
    const cards = leadCards(db, trackerId);
    const byId = new Map(cards.map((card) => [card.id, card]));
    for (const stop of openStops(db, trackerId)) {
      for (const member of openMembers(db, stop.id))
        if (byId.get(member.task_id)?.lead !== stop.thread_id) closeMember(db, member, "no longer eligible");
      if (!openMembers(db, stop.id).length) closeStop(db, stop, "no cards left");
    }
    const failures: FailedLead[] = [];
    for (const leadId of new Set([...cards.map((card) => card.lead), ...openStops(db, trackerId).map((stop) => stop.thread_id)])) {
      const failed = await sweepLead(trackerId, leadId, mode.since, threshold, plugins).catch(warn);
      if (failed) failures.push(failed);
    }
    await reportFailures(trackerId, failures);
  }

  /** One pass over every project with a lead; passes never overlap. */
  function sweep(): Promise<void> {
    sweeping ??= (async () => {
      const trackers = db.prepare<[], { id: string }>(
        `SELECT p.id FROM projects p WHERE EXISTS(SELECT 1 FROM tasks t JOIN task_threads x ON x.task_id=t.id WHERE t.project_id=p.id AND x.role='lead' AND x.historical_lead=0)
         UNION SELECT tracker_id FROM attention_modes WHERE kind='lead-idle' AND effective_mode='live'
         UNION SELECT a.tracker_id FROM attention_attempts a JOIN attention_withdrawals w ON w.attempt_id=a.attempt_id WHERE a.kind='lead-idle' AND w.state='pending'`,
      ).all();
      const plugins = pluginWaits(bb);
      for (const { id } of trackers) {
        if (closed) return;
        await sweepTracker(id, plugins).catch(warn);
      }
    })().finally(() => { sweeping = undefined; });
    return sweeping;
  }

  function register(): void {
    bb.background.schedule("lead-idle", LEAD_IDLE_CRON, () => sweep());
    bb.onDispose(() => { closed = true; clearTimeout(wake?.timer); instances.delete(bb); });
  }

  return { register, sweep };
}
