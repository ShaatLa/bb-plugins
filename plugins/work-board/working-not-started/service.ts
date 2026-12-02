import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TasksApiStore } from "../api";
import { createOnceNotices, type NoticeRow } from "../notices/once";
import { resolveCardExecutor } from "../notices/card-executor";
import { WORKING_NOT_STARTED_MARKER_PREFIX } from "../steer";
import { errorMessage } from "../shared/errors";
import { isNotStarted, resolveRoles } from "../shared/status-roles";
import { statusLabel } from "../shared/statuses";
import { taskMarkdownLink } from "../shared/task-link";
import { candidatesOf, isParentLink, observeCandidates, type Candidate, type Seen } from "./observe";
import { enabledProjects, wnsMode, type WnsMode } from "./settings";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Kind = "executor" | "parent";

/** How long a card must be worked on in one stay, turn and recipient before a reminder is due; a shorter burst sends nothing. */
export const GRACE_MS = 10 * 60_000;
/** After a confirmed enqueue a card is not reminded again for this long, whoever the recipient is. */
export const COOLDOWN_MS = 60 * 60_000;
/** A move out of not-started this soon after a confirmed reminder is reported as following it. */
export const FOLLOW_MS = 60 * 60_000;
/** Two observations further apart than this (a restart, a long read) are not joined: the gap is charged to nobody and the grace restarts. */
export const MAX_GAP_MS = 150_000;
/** Cards read per sweep. Open stays are read first so each is seen well inside the gap; `DISCOVERY_RESERVE` slots always go to the cards sampled longest ago, so idle cards and new candidates keep rotating. */
export const BATCH = 100;
export const DISCOVERY_RESERVE = 30;
const RETENTION_DAYS = 120;
const DAY_MS = 86_400_000;
const HOLD_MAX_MS = 24 * 3_600_000;
const OUTSTANDING = "('pending','sending','unknown','failed_on_card','unknown_on_card')";
export const CAUSE = "working_not_started";

const marker = (id: string) => `${WORKING_NOT_STARTED_MARKER_PREFIX}${id} -->`;
const markerId = /<!-- work-board-working-not-started:([^\s]+) -->/;
export const isWorkingNotStartedReminder = (text: string) => text.includes(WORKING_NOT_STARTED_MARKER_PREFIX);

const stores = new WeakMap<BbPluginApi, TasksApiStore>();
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

type ReminderRow = NoticeRow & {
  reminder_id: string; kind: Kind; status: string; stay_id: string; link_id: string; created_at: string; confirmed_at: string | null;
  queued_message_id: string | null; waiting: number; admitted_at: string | null; cancel_reason: string | null;
};
interface StayRow { task_id: string; project_id: string; task_key: string; stay_id: string; kind: Kind; status: string; recipient: string; link_id: string; turn_key: string; started_at: string; grace_since: string; observed_at: string }

/** The card and the recipient's attachment as they are now: what both the send and the pre-turn gate check without any session read. */
function staleReason(db: Database, row: Pick<ReminderRow, "task_id" | "project_id" | "kind" | "status" | "recipient" | "link_id" | "cancel_reason">, mode: WnsMode): string | null {
  if (row.cancel_reason) return row.cancel_reason;
  if (mode !== "remind") return "the setting is not on Remind";
  const card = db.prepare<[string], { status: string; archived_at: string | null; project_id: string; statuses: string | null; workflow_policy: string | null }>(
    "SELECT t.status, t.archived_at, t.project_id, p.statuses, p.workflow_policy FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(row.task_id);
  if (!card || card.archived_at) return "the card was archived";
  if (card.status !== row.status || !isNotStarted(projectOf(card), card.status)) return "the card moved";
  const link = db.prepare<[string, string], { id: string; preset_name: string; link_origin: string | null; thread_id: string }>(
    "SELECT id, preset_name, link_origin, thread_id FROM task_threads WHERE task_id=? AND id=?").get(row.task_id, row.link_id);
  if (!link || link.thread_id !== row.recipient) return "the recipient's attachment changed";
  if (row.kind === "parent" && !isParentLink(link)) return "the link is no longer a parent link";
  return null;
}
const projectOf = (card: { statuses: string | null; workflow_policy: string | null }) => ({ statuses: card.statuses ? JSON.parse(card.statuses) : null, workflowPolicy: card.workflow_policy ? JSON.parse(card.workflow_policy) : null });

function reminderText(db: Database, row: ReminderRow): string {
  const card = db.prepare<[string], { statuses: string | null }>("SELECT statuses FROM projects WHERE id=?").get(row.project_id);
  const label = statusLabel(row.status, card?.statuses ? JSON.parse(card.statuses) : undefined);
  const link = taskMarkdownLink(row.task_key);
  if (row.kind === "executor")
    return `${link} is in ${label}, but your session is working on it. Set the status that fits where the work really is, for example In Progress, or In Review once it waits for review: \`bb work-board update ${row.task_key} --status <status>\`. The status is yours to choose; Work Board changed nothing.`;
  return `${link} is in ${label}, and your session is linked to it as its parent thread, which makes the card show Working. If you are working on this card, set the status that fits: \`bb work-board update ${row.task_key} --status <status>\`. If you are not, detach this link: \`bb work-board detach ${row.task_key}\`. Work Board changed nothing.`;
}

const logLine = (bb: BbPluginApi, row: Pick<ReminderRow, "reminder_id" | "task_key" | "kind" | "status" | "recipient">, outcome: string) =>
  bb.log.info(`working-not-started reminder ${row.reminder_id}: cause=${CAUSE} card=${row.task_key} kind=${row.kind} status=${row.status} recipient=${row.recipient ?? "-"} outcome=${outcome}`);

/** Observation of one card, for the send and the gate: the same classification the sweep made. */
async function seenNow(bb: BbPluginApi, taskId: string): Promise<{ candidate: Candidate; seen: Seen } | "gone" | "unknown"> {
  const store = stores.get(bb);
  if (!store) return "unknown";
  const db = bb.storage.database();
  const card = db.prepare<[string], { project_id: string }>("SELECT project_id FROM tasks WHERE id=?").get(taskId);
  const candidate = card && candidatesOf(db, card.project_id, taskId)[0];
  if (!candidate) return "gone";
  const seen = (await observeCandidates(bb, store, [candidate])).get(taskId);
  return seen ? { candidate, seen } : "unknown";
}

const deliver = createOnceNotices<ReminderRow>({
  table: "wns_reminders", key: "reminder_id", order: "created_at", label: "Working-not-started reminder",
  marker: (row) => marker(row.reminder_id), text: reminderText, direct: true, cardless: true,
  stale: (db, row) => staleReason(db, row, wnsMode(db, row.project_id)) !== null,
  async ready(bb, row) {
    const db = bb.storage.database();
    const found = await seenNow(bb, row.task_id);
    if (found === "unknown") return undefined;
    const cancel = (reason: string) => { db.prepare<[string, string]>("UPDATE wns_reminders SET cancel_reason=COALESCE(cancel_reason, ?) WHERE reminder_id=?").run(reason, row.reminder_id); row.cancel_reason ??= reason; return undefined; };
    if (found === "gone") return cancel("the card is no longer a not-started card with a session");
    const { seen } = found;
    if (seen.kind === "unknown") return undefined;
    // Working is required right before the enqueue; an executor that now stands in for the link supersedes a parent reminder.
    if (seen.kind === "none") return cancel("the session is no longer working on the card");
    if (seen.kind !== row.kind || seen.threadId !== row.recipient || seen.linkId !== row.link_id) return cancel("the recipient or its role changed");
    return () => staleReason(db, row, wnsMode(db, row.project_id)) === null;
  },
  settled(bb, db, row, outcome, receipt) {
    if (outcome === "sent") {
      const at = row.attempted_at ?? new Date().toISOString();
      const queued = receipt?.outcome === "queued" || receipt?.outcome === "appended" ? receipt.queuedMessageId : null;
      // A row still queued holds the card's next reminder back until it is seen gone or the turn admits it; one dispatched at once was taken.
      db.prepare<[string, string | null, number, string | null, string]>("UPDATE wns_reminders SET confirmed_at=?, queued_message_id=?, waiting=?, admitted_at=? WHERE reminder_id=?")
        .run(at, queued, queued ? 1 : 0, receipt?.outcome === "inline" ? at : null, row.reminder_id);
      logLine(bb, row, queued ? "queued in the recipient's session" : "delivered to the recipient's session");
      return;
    }
    const reason = outcome === "unconfirmed" ? "unconfirmed" : row.cancel_reason ?? staleReason(db, row, wnsMode(db, row.project_id)) ?? "stale";
    db.prepare<[string, string]>("UPDATE wns_reminders SET cancel_reason=COALESCE(cancel_reason, ?) WHERE reminder_id=?").run(reason, row.reminder_id);
    logLine(bb, row, outcome === "unconfirmed" ? "not confirmed after an hour" : `withdrawn before it was sent: ${reason}`);
  },
});

/** The pre-turn gate's view of a queued reminder: still true while the card, the recipient and the link stand, and no executor now supersedes a parent reminder. */
export async function inspectQueuedWorkingNotStarted(bb: BbPluginApi, text: string, threadId: string) {
  const db = bb.storage.database(), id = markerId.exec(text)?.[1];
  if (!id) return null;
  const row = db.prepare<[string], ReminderRow>("SELECT * FROM wns_reminders WHERE reminder_id=?").get(id);
  if (!row) return { state: "stale", key: "" } as const;
  const mine = () => row.recipient === threadId && staleReason(db, row, wnsMode(db, row.project_id)) === null;
  if (!mine()) return { state: "stale", key: row.task_key } as const;
  try {
    if (row.kind === "parent") {
      const found = await seenNow(bb, row.task_id);
      if (found === "unknown") return { state: "unknown", key: row.task_key } as const;
      if (found !== "gone" && found.seen.kind === "unknown") return { state: "unknown", key: row.task_key } as const;
      // Another session confirmed as executing this very card supersedes the link reminder; the recipient itself proving it does not.
      if (found !== "gone" && found.seen.kind === "executor" && found.seen.threadId !== threadId) return { state: "stale", key: row.task_key } as const;
    } else {
      // The executor must still be this thread: a parent fallback is never the resolver's pick, so it only has to stand alone.
      const link = db.prepare<[string], { preset_name: string; link_origin: string | null }>("SELECT preset_name, link_origin FROM task_threads WHERE id=?").get(row.link_id);
      // The sweep's rules: a live executor that can be reminded. The original turn having ended is not a change: an idle live thread still qualifies.
      const executor = await resolveCardExecutor(bb, row.task_id, { liveOnly: true });
      if (executor.kind === "unknown" || !executor.current()) return { state: "unknown", key: row.task_key } as const;
      const same = link && isParentLink(link) ? executor.kind === "none" : executor.kind === "executor" && executor.canRemind && executor.thread.id === threadId;
      if (!same) return { state: "stale", key: row.task_key } as const;
    }
  } catch { return { state: "unknown", key: row.task_key } as const; }
  return { state: "valid", key: row.task_key, current: mine, workingNotStartedId: row.reminder_id } as const;
}

/** The recipient's turn admitted these reminders: they were read, so they no longer hold the card's next one. */
export function markWorkingNotStartedAdmitted(bb: BbPluginApi, ids: readonly string[]): void {
  const db = bb.storage.database(), at = new Date().toISOString();
  db.transaction(() => { for (const id of ids) db.prepare<[string, string]>("UPDATE wns_reminders SET admitted_at=COALESCE(admitted_at, ?), waiting=0 WHERE reminder_id=?").run(at, id); })();
}

/**
 * A queued reminder that was removed or found gone before the recipient's turn admitted it was never delivered: it is marked withdrawn (the
 * cooldown, which runs from the confirmed enqueue, is untouched) and earns no credit. An admitted one, or one whose recipient it reached inline, is not.
 */
export function markWorkingNotStartedWithdrawn(bb: BbPluginApi, by: { queuedMessageId?: string; text?: string }, reason: string): void {
  const db = bb.storage.database(), id = by.text ? markerId.exec(by.text)?.[1] : undefined;
  db.prepare<(string | null)[]>("UPDATE wns_reminders SET withdrawn_at=?, waiting=0, followed_kind=COALESCE(followed_kind,'none'), cancel_reason=COALESCE(cancel_reason, ?) WHERE admitted_at IS NULL AND withdrawn_at IS NULL AND (queued_message_id=? OR reminder_id=?)")
    .run(new Date().toISOString(), reason, by.queuedMessageId ?? null, id ?? null);
}

/** A reminder still in its recipient's queue holds the card's next one; one seen gone releases it (withdrawn if no turn admitted it), an unreadable queue never does before a day. */
async function releaseSeenGone(bb: BbPluginApi, projectId: string, nowMs: number): Promise<void> {
  const db = bb.storage.database();
  for (const row of db.prepare<[string], { reminder_id: string; recipient: string | null; queued_message_id: string | null; confirmed_at: string | null }>(
    "SELECT reminder_id, recipient, queued_message_id, confirmed_at FROM wns_reminders WHERE project_id=? AND waiting=1").all(projectId)) {
    const release = () => db.prepare<[string]>("UPDATE wns_reminders SET waiting=0 WHERE reminder_id=?").run(row.reminder_id);
    // Gone is judged after the read, from what the gate has written by then: a row admitted before it left the queue is delivered.
    const gone = (reason: string) => { release(); markWorkingNotStartedWithdrawn(bb, { text: marker(row.reminder_id) }, reason); };
    if (!row.recipient || !row.queued_message_id) { release(); continue; }
    if (nowMs - Date.parse(row.confirmed_at ?? new Date(nowMs).toISOString()) > HOLD_MAX_MS) { release(); continue; }
    try {
      const queued = await bb.sdk.threads.queuedMessages.list({ threadId: row.recipient, signal: AbortSignal.timeout(5000) });
      if (!queued.some((message) => message.id === row.queued_message_id)) gone("found gone from the queue without admission");
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "thread_not_found") gone("the recipient's thread is gone");
    }
  }
}

/** Charges the span between two consecutive qualifying observations to the UTC day(s) it fell on, split at midnight. */
function charge(db: Database, stay: StayRow, toMs: number): void {
  const fromMs = Date.parse(stay.observed_at);
  if (!(toMs > fromMs) || toMs - fromMs > MAX_GAP_MS) return;
  for (let start = fromMs; start < toMs;) {
    const day = dayOf(start), end = Math.min(toMs, Date.parse(`${day}T00:00:00Z`) + DAY_MS);
    db.prepare<[string, string, string, string, number]>("INSERT INTO wns_day_cards(project_id, day, task_id, kind, ms) VALUES (?,?,?,?,?) ON CONFLICT(project_id, day, task_id, kind) DO UPDATE SET ms=ms+excluded.ms")
      .run(stay.project_id, day, stay.task_id, stay.kind, end - start);
    start = end;
  }
}

function recordReminder(bb: BbPluginApi, db: Database, mode: WnsMode, stay: StayRow, nowMs: number): void {
  const now = new Date(nowMs).toISOString();
  const taskRows = (sql: string, ...params: (string | number)[]) => db.prepare<(string | number)[], { found: number }>(`SELECT 1 AS found FROM wns_reminders WHERE task_id=? AND ${sql} LIMIT 1`).get(stay.task_id, ...params);
  const insert = (state: string) => {
    const id = randomUUID();
    db.prepare<(string | null)[]>("INSERT INTO wns_reminders(reminder_id, project_id, task_id, task_key, setter, cause, kind, status, stay_id, link_id, state, recipient, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, stay.project_id, stay.task_id, stay.task_key, stay.recipient, CAUSE, stay.kind, stay.status, stay.stay_id, stay.link_id, state, stay.recipient, now);
    logLine(bb, { reminder_id: id, task_key: stay.task_key, kind: stay.kind, status: stay.status, recipient: stay.recipient }, state === "measured" ? "measured only" : "created");
  };
  if (mode === "measure") { if (!taskRows("stay_id=? AND kind=?", stay.stay_id, stay.kind)) insert("measured"); return; }
  if (taskRows(`state IN ${OUTSTANDING}`) || taskRows("waiting=1")) return;
  // From the confirmed enqueue, or from the attempt of one that could not be told apart from a delivery.
  if (taskRows("COALESCE(confirmed_at, CASE WHEN cancel_reason='unconfirmed' THEN attempted_at END) > ?", new Date(nowMs - COOLDOWN_MS).toISOString())) return;
  // One reminder per attachment and status stay for a link that may not be working on the card at all.
  if (stay.kind === "parent" && taskRows("kind='parent' AND link_id=? AND status=? AND confirmed_at IS NOT NULL AND stay_ended_at IS NULL", stay.link_id, stay.status)) return;
  insert("pending");
}

function applyObservations(bb: BbPluginApi, projectId: string, candidates: readonly Candidate[], seen: ReadonlyMap<string, Seen>, nowMs: number): void {
  const db = bb.storage.database(), now = new Date(nowMs).toISOString();
  db.transaction(() => {
    // The mode may have changed while the sessions were read; a disabled project is never counted.
    const mode = wnsMode(db, projectId);
    if (mode === "off") return;
    const day = dayOf(nowMs);
    db.prepare<[string, string]>("INSERT INTO wns_day_stats(project_id, day, sweeps, unknown) VALUES (?,?,1,0) ON CONFLICT(project_id, day) DO UPDATE SET sweeps=sweeps+1").run(projectId, day);
    let unknownCount = 0;
    for (const candidate of candidates) {
      db.prepare<[string, string, string]>("INSERT INTO wns_sampled(task_id, project_id, sampled_at) VALUES (?,?,?) ON CONFLICT(task_id) DO UPDATE SET sampled_at=excluded.sampled_at").run(candidate.id, projectId, now);
      const stay = db.prepare<[string], StayRow>("SELECT * FROM wns_stays WHERE task_id=?").get(candidate.id);
      const result = seen.get(candidate.id);
      const drop = () => { if (stay) db.prepare<[string]>("DELETE FROM wns_stays WHERE task_id=?").run(candidate.id); };
      if (result?.kind === "unknown") unknownCount++;
      const current = db.prepare<[string], { status: string; archived_at: string | null }>("SELECT status, archived_at FROM tasks WHERE id=?").get(candidate.id);
      // Anything but a confirmed qualifying observation of the card as it still is breaks the run.
      if (!result || (result.kind !== "executor" && result.kind !== "parent") || !current || current.archived_at || current.status !== candidate.status) { drop(); continue; }
      const same = stay && stay.kind === result.kind && stay.status === candidate.status && stay.recipient === result.threadId && stay.link_id === result.linkId
        && nowMs >= Date.parse(stay.observed_at) && nowMs - Date.parse(stay.observed_at) <= MAX_GAP_MS;
      let open: StayRow;
      if (!same) {
        drop();
        open = { task_id: candidate.id, project_id: projectId, task_key: candidate.key, stay_id: randomUUID(), kind: result.kind, status: candidate.status, recipient: result.threadId, link_id: result.linkId, turn_key: result.turnKey, started_at: now, grace_since: now, observed_at: now };
        db.prepare<string[]>("INSERT INTO wns_stays(task_id, project_id, task_key, stay_id, kind, status, recipient, link_id, turn_key, started_at, grace_since, observed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
          .run(open.task_id, open.project_id, open.task_key, open.stay_id, open.kind, open.status, open.recipient, open.link_id, open.turn_key, open.started_at, open.grace_since, open.observed_at);
      } else {
        charge(db, stay, nowMs);
        // A new turn restarts the grace; the stay itself (and the parent cap) goes on.
        open = { ...stay, observed_at: now, ...(stay.turn_key === result.turnKey ? {} : { turn_key: result.turnKey, grace_since: now }) };
        db.prepare<[string, string, string, string]>("UPDATE wns_stays SET observed_at=?, turn_key=?, grace_since=? WHERE task_id=?").run(open.observed_at, open.turn_key, open.grace_since, open.task_id);
      }
      if (nowMs - Date.parse(open.grace_since) >= GRACE_MS) recordReminder(bb, db, mode, open, nowMs);
    }
    if (unknownCount) db.prepare<[number, string, string]>("UPDATE wns_day_stats SET unknown=unknown+? WHERE project_id=? AND day=?").run(unknownCount, projectId, day);
    // A card that is no longer a candidate (moved, archived, detached, or a project that turned off) has no stay.
    const ids = JSON.stringify(candidatesOf(db, projectId).map((candidate) => candidate.id));
    db.prepare<[string, string]>("DELETE FROM wns_stays WHERE project_id=? AND task_id NOT IN (SELECT value FROM json_each(?))").run(projectId, ids);
    db.prepare<[string, string]>("DELETE FROM wns_sampled WHERE project_id=? AND task_id NOT IN (SELECT value FROM json_each(?))").run(projectId, ids);
  })();
}

/** The status entry a change writes: the new status by name, and for a status deletion the old one as well. */
const STATUS_MOVE = /^Status: .+? → (.+?)(?: \(.*\))?$/;
const STATUS_CHANGED = /^Status changed to (.+?) by [\s\S]*$/;
const movedTo = (body: string) => STATUS_MOVE.exec(body)?.[1] ?? STATUS_CHANGED.exec(body)?.[1];

/**
 * Settles what followed each confirmed reminder, reading only the card's recorded status changes and detachments: a move out of not-started within
 * 60 minutes is credited to the latest eligible reminder (each reminder and each transition at most once; an association, not a cause), a parent
 * link detached in that time as a detach. Also ends the status stay of a parent reminder once the card or its link changed.
 */
function settleOutcomes(db: Database, projectId: string, nowMs: number): void {
  const project = db.prepare<[string], { statuses: string | null; workflow_policy: string | null }>("SELECT statuses, workflow_policy FROM projects WHERE id=?").get(projectId);
  if (!project) return;
  const zone = projectOf(project), notStarted = new Set(resolveRoles(zone).notStarted.map((id) => statusLabel(id, zone.statuses ?? undefined)));
  const now = new Date(nowMs).toISOString();
  type Row = ReminderRow & { followed_kind: string | null; stay_ended_at: string | null; withdrawn_at: string | null };
  // Only a reminder the recipient's turn admitted (or that was delivered inline) and that was not withdrawn can be followed by anything.
  const deliveredRow = (row: Row) => row.admitted_at !== null && row.withdrawn_at === null;
  for (const task of db.prepare<[string], { task_id: string }>(
    `SELECT DISTINCT task_id FROM wns_reminders WHERE project_id=? AND state='sent' AND confirmed_at IS NOT NULL
       AND ((followed_kind IS NULL AND admitted_at IS NOT NULL AND withdrawn_at IS NULL) OR (kind='parent' AND stay_ended_at IS NULL))`).all(projectId)) {
    const rows = db.prepare<[string], Row>("SELECT * FROM wns_reminders WHERE task_id=? AND state='sent' AND confirmed_at IS NOT NULL ORDER BY confirmed_at").all(task.task_id);
    const open = rows.filter((row) => deliveredRow(row) && !row.followed_kind).sort((a, b) => (a.admitted_at! < b.admitted_at! ? -1 : 1));
    const taken = new Set(rows.flatMap((row) => (row.followed_comment ? [row.followed_comment as string] : [])));
    // The window starts when the reminder reached its recipient, not when it was queued behind a running turn.
    const eligible = (at: string) => open.filter((row) => !row.followed_kind && row.admitted_at! <= at && Date.parse(at) <= Date.parse(row.admitted_at!) + FOLLOW_MS).at(-1);
    const credit = (row: Row, kind: string, comment: { id: string; created_at: string }) => {
      db.prepare<[string, string, string, string]>("UPDATE wns_reminders SET followed_kind=?, followed_at=?, followed_comment=? WHERE reminder_id=?").run(kind, comment.created_at, comment.id, row.reminder_id);
      row.followed_kind = kind; taken.add(comment.id);
    };
    const first = open[0];
    if (first) {
      // The card stood in the earliest open reminder's status; each recorded change after it moves that on, and only a change from a
      // not-started status to another kind is a move out.
      let current = statusLabel(first.status, zone.statuses ?? undefined);
      for (const comment of db.prepare<[string, string], { id: string; created_at: string; body: string }>("SELECT id, created_at, body FROM comments WHERE task_id=? AND kind='system' AND created_at>=? AND (body LIKE 'Status: %' OR body LIKE 'Status changed to %') ORDER BY created_at, rowid").all(task.task_id, first.admitted_at!)) {
        const to = movedTo(comment.body);
        if (!to) continue;
        const target = notStarted.has(current) && !notStarted.has(to) ? eligible(comment.created_at) : undefined;
        if (target && !taken.has(comment.id)) credit(target, "status", comment);
        current = to;
      }
      for (const row of open.filter((item) => item.kind === "parent" && !item.followed_kind)) {
        const present = db.prepare<[string], { found: number }>("SELECT 1 AS found FROM task_threads WHERE id=?").get(row.link_id);
        if (present) continue;
        const detach = db.prepare<[string, string, string], { id: string; created_at: string }>("SELECT id, created_at FROM comments WHERE task_id=? AND kind='system' AND body LIKE 'Thread detached%' AND body LIKE ? AND created_at>=? ORDER BY created_at LIMIT 1")
          .get(task.task_id, `%${row.recipient}%`, row.admitted_at!);
        if (detach && !taken.has(detach.id) && Date.parse(detach.created_at) <= Date.parse(row.admitted_at!) + FOLLOW_MS) credit(row, "detached", detach);
      }
    }
    for (const row of rows) {
      // The window is over, with some slack for a late sweep: nothing followed.
      if (deliveredRow(row) && !row.followed_kind && nowMs > Date.parse(row.admitted_at!) + FOLLOW_MS + 10 * 60_000) db.prepare<[string]>("UPDATE wns_reminders SET followed_kind='none' WHERE reminder_id=?").run(row.reminder_id);
      if (row.kind === "parent" && !row.stay_ended_at && staleReason(db, { ...row, cancel_reason: null }, "remind") !== null)
        db.prepare<[string, string]>("UPDATE wns_reminders SET stay_ended_at=? WHERE reminder_id=?").run(now, row.reminder_id);
    }
  }
}

function retain(db: Database, nowMs: number): void {
  const oldest = new Date(nowMs - RETENTION_DAYS * DAY_MS);
  db.prepare<[string]>("DELETE FROM wns_day_cards WHERE day<?").run(dayOf(oldest.getTime()));
  db.prepare<[string]>("DELETE FROM wns_day_stats WHERE day<?").run(dayOf(oldest.getTime()));
  db.prepare<[string]>(`DELETE FROM wns_reminders WHERE created_at<? AND state NOT IN ${OUTSTANDING} AND waiting=0`).run(oldest.toISOString());
}

async function advance(bb: BbPluginApi, store: TasksApiStore, projectId: string, nowMs: number): Promise<void> {
  const db = bb.storage.database();
  await releaseSeenGone(bb, projectId, nowMs);
  const batch = selectBatch(db, projectId, candidatesOf(db, projectId));
  const seen = await observeCandidates(bb, store, batch);
  applyObservations(bb, projectId, batch, seen, Date.now());
  settleOutcomes(db, projectId, nowMs);
}

/**
 * The cards one sweep reads. Open stays come first, oldest observation first, up to `BATCH - DISCOVERY_RESERVE`, so each is read every
 * sweep and stays inside the 150 second gap; the rest of the batch is the cards sampled longest ago (never-sampled first), qualifying or not,
 * so idle cards and new candidates rotate whatever the stays. With more open stays than that, the ones not reached restart their
 * grace (the gap rule is not loosened); stays beyond the reserve also use whatever discovery leaves free.
 */
export function selectBatch(db: Database, projectId: string, candidates: readonly Candidate[]): Candidate[] {
  const observed = new Map(db.prepare<[string], { task_id: string; observed_at: string }>("SELECT task_id, observed_at FROM wns_stays WHERE project_id=?").all(projectId).map((row) => [row.task_id, row.observed_at]));
  const sampled = new Map(db.prepare<[string], { task_id: string; sampled_at: string }>("SELECT task_id, sampled_at FROM wns_sampled WHERE project_id=?").all(projectId).map((row) => [row.task_id, row.sampled_at]));
  const byAge = (map: ReadonlyMap<string, string>) => (a: Candidate, b: Candidate) => (map.get(a.id) ?? "").localeCompare(map.get(b.id) ?? "");
  const stays = candidates.filter((candidate) => observed.has(candidate.id)).sort(byAge(observed));
  const others = candidates.filter((candidate) => !observed.has(candidate.id)).sort(byAge(sampled));
  const reserved = stays.slice(0, BATCH - DISCOVERY_RESERVE);
  const discovery = others.slice(0, BATCH - reserved.length);
  return [...reserved, ...discovery, ...stays.slice(reserved.length).slice(0, BATCH - reserved.length - discovery.length)];
}

const chains = new WeakMap<BbPluginApi, Promise<unknown>>();

/** One pass over the projects that turned this on, then the delivery of what is owed. One pass at a time; failures are logged, never thrown. */
export function sweepWorkingNotStarted(bb: BbPluginApi, store: TasksApiStore, nowMs: () => number = Date.now): Promise<void> {
  stores.set(bb, store);
  const db = bb.storage.database();
  const run = (chains.get(bb) ?? Promise.resolve()).then(async () => {
    const enabled = enabledProjects(db);
    // Stays of a project that is no longer enabled (a row removed some other way) are dropped, never counted.
    db.prepare<[]>("DELETE FROM wns_stays WHERE project_id NOT IN (SELECT project_id FROM wns_settings)").run();
    db.prepare<[]>("DELETE FROM wns_sampled WHERE project_id NOT IN (SELECT project_id FROM wns_settings)").run();
    for (const { project_id: projectId } of enabled) {
      try { await advance(bb, store, projectId, nowMs()); } catch (error) { bb.log.warn(`Working-not-started check of ${projectId} failed: ${errorMessage(error)}`); }
    }
    await deliver(bb);
    retain(db, nowMs());
  }).catch((error: unknown) => bb.log.warn(`Working-not-started sweep failed: ${errorMessage(error)}`));
  chains.set(bb, run);
  return run as Promise<void>;
}

export function registerWorkingNotStarted(bb: BbPluginApi, store: TasksApiStore): void {
  stores.set(bb, store);
  // A reminder interrupted by a restart is `sending`: the delivery looks for it by its marker and never resends it.
  bb.background.schedule("working-not-started", "* * * * *", () => sweepWorkingNotStarted(bb, store));
  void sweepWorkingNotStarted(bb, store);
}

const hours = (ms: number) => Math.round(ms / 36_000) / 100;

/** The daily evidence of a project, per UTC day: distinct cards and observed card-hours (executor work and inherited parent links apart), confirmed reminders and what followed them, and the sampling coverage. */
export function workingNotStartedReport(db: Database, projectId: string, days: number) {
  const since = dayOf(Date.now() - (days - 1) * DAY_MS);
  type Part = { cards: number; cardHours: number };
  const empty = () => ({ executor: { cards: 0, cardHours: 0 } as Part, parent: { cards: 0, cardHours: 0 } as Part, reminders: { executor: { enqueued: 0, delivered: 0, withdrawn: 0, followedByMove: 0 }, parent: { enqueued: 0, delivered: 0, withdrawn: 0, followedByMove: 0, followedByDetach: 0 } }, measured: 0, coverage: { sweeps: 0, unknownObservations: 0 } });
  const perDay = new Map<string, ReturnType<typeof empty> & { day: string }>();
  const entry = (day: string) => perDay.get(day) ?? perDay.set(day, { day, ...empty() }).get(day)!;
  for (const row of db.prepare<[string, string], { day: string; kind: Kind; cards: number; ms: number }>("SELECT day, kind, COUNT(*) AS cards, SUM(ms) AS ms FROM wns_day_cards WHERE project_id=? AND day>=? GROUP BY day, kind").all(projectId, since))
    entry(row.day)[row.kind] = { cards: row.cards, cardHours: hours(row.ms) };
  for (const row of db.prepare<[string, string], { day: string; sweeps: number; unknown: number }>("SELECT day, sweeps, unknown FROM wns_day_stats WHERE project_id=? AND day>=?").all(projectId, since))
    entry(row.day).coverage = { sweeps: row.sweeps, unknownObservations: row.unknown };
  for (const row of db.prepare<[string, string], { day: string; kind: Kind; enqueued: number; delivered: number; withdrawn: number; moved: number; detached: number }>(
    `SELECT substr(confirmed_at,1,10) AS day, kind, COUNT(*) AS enqueued, SUM(admitted_at IS NOT NULL AND withdrawn_at IS NULL) AS delivered, SUM(withdrawn_at IS NOT NULL) AS withdrawn,
       SUM(followed_kind='status') AS moved, SUM(followed_kind='detached') AS detached
     FROM wns_reminders WHERE project_id=? AND confirmed_at IS NOT NULL AND substr(confirmed_at,1,10)>=? GROUP BY day, kind`).all(projectId, since)) {
    const target = entry(row.day).reminders;
    if (row.kind === "executor") target.executor = { enqueued: row.enqueued, delivered: row.delivered ?? 0, withdrawn: row.withdrawn ?? 0, followedByMove: row.moved ?? 0 };
    else target.parent = { enqueued: row.enqueued, delivered: row.delivered ?? 0, withdrawn: row.withdrawn ?? 0, followedByMove: row.moved ?? 0, followedByDetach: row.detached ?? 0 };
  }
  for (const row of db.prepare<[string, string], { day: string; n: number }>("SELECT substr(created_at,1,10) AS day, COUNT(*) AS n FROM wns_reminders WHERE project_id=? AND state='measured' AND substr(created_at,1,10)>=? GROUP BY day").all(projectId, since))
    entry(row.day).measured = row.n;
  const recent = db.prepare<[string], { created_at: string; cause: string; kind: Kind; task_key: string; status: string; recipient: string | null; state: string; confirmed_at: string | null; admitted_at: string | null; withdrawn_at: string | null; followed_kind: string | null; cancel_reason: string | null }>(
    "SELECT created_at, cause, kind, task_key, status, recipient, state, confirmed_at, admitted_at, withdrawn_at, followed_kind, cancel_reason FROM wns_reminders WHERE project_id=? ORDER BY created_at DESC LIMIT 20").all(projectId)
    .map((row) => ({ createdAt: row.created_at, cause: row.cause, kind: row.kind, key: row.task_key, status: row.status, recipient: row.recipient, state: row.state, confirmedAt: row.confirmed_at, admittedAt: row.admitted_at, withdrawnAt: row.withdrawn_at, followed: row.followed_kind === "status" ? "status" as const : row.followed_kind === "detached" ? "detached" as const : null, withdrawnBecause: row.cancel_reason }));
  return { mode: wnsMode(db, projectId), days: [...perDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1)), recent };
}
