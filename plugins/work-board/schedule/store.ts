import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { unsettledQueueDelivery, unsettledText } from "../queue/queue-starts";
import { currentStay, leaveQueue, managerOf, notifyQueueChanged, rowOf, START_QUEUE, zoneOf } from "../queue/store";
import type { StartAgent } from "../shared/contract";
import { isDoneIn } from "../db/status-sql";
import { isClosedStatus } from "../shared/workflow-policy";
import { cardComment } from "../notices/once";
import { currentLeadOf } from "../session-roles/service";
import { formatStartTime, withoutFinalPeriod } from "./when";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type StartMode = "spawn_gate" | "preset";
export type StartState = "launching" | "launched" | "refused" | "unknown" | "canceled";
/** What a start launches. A Work Board launch is an agent; `preset` is the stored mode name of it. */
export type Launch = { mode: "spawn_gate"; args: string[] } | { mode: "preset"; agent: StartAgent; brief?: string };
/** The answer to a call of the removed scheduling surface. */
export const SCHEDULES_REMOVED = "Scheduled card starts were removed from Work Board; schedule `bb work-board start KEY` with bb automations (`bb automation --help`).";
export const resolveCommand = (key: string) => `bb work-board start ${key} --launched <thread> | --not-launched`;
export const AUTO_UNASSIGNED_ORIGIN = "auto_unassigned";
export interface ScheduledStart {
  id: string; taskId: string; projectId: string; startAt: string; mode: StartMode;
  builderArgs: string[] | null; agent: StartAgent | null; extraInstructions: string | null;
  setter: string; state: StartState; launchId: string | null; attemptedAt: string | null;
  threadId: string | null; parentThreadId: string | null; attached: boolean; error: string | null; reasonCode: string | null;
  /** A start now: it never runs again by itself, only a new start by someone who decides to. */
  manual: boolean;
  /** The queue stay the start was chosen for, read in the claim: the stay id, empty for none, null for a start claimed before this was recorded. */
  queueStay: string | null;
  /** Non-null for Work Board automatic unassigned launches (`auto_unassigned`). */
  origin: string | null;
  /** Earliest retry time for a retryable automatic refusal; null when permanent or not applicable. */
  retryAfter: string | null;
  /** Sticky structural attachment refusal reason; later callbacks cannot convert this child to lead. */
  autoAttachBlocked: string | null;
  /** The owner confirmed this start above a full active-card limit. */
  overLimit: boolean;
  /** Start lead: the launched session takes the card's vacant lead slot. */
  takeLead: boolean;
  createdAt: string; updatedAt: string;
}
interface Row {
  id: string; task_id: string; project_id: string; start_at: string; mode: StartMode; builder_args: string | null; agent: string | null; extra_instructions: string | null;
  setter: string; state: StartState; launch_id: string | null; attempted_at: string | null; thread_id: string | null; parent_thread_id: string | null;
  attached: number; error: string | null; reason_code: string | null; manual: number; queue_stay: string | null;
  origin: string | null; retry_after: string | null; auto_attach_blocked: string | null; over_limit: number; take_lead: number; created_at: string; updated_at: string;
}
/** The notice of such a refusal; it goes to the project's manager only. */
export const CARD_REFUSED_NOTICE = "card_refused";
/** A childless, permanent refusal the builder gave for the card's description: only an edit of the description can fix it. */
export const needsCardEdit = (start: { state: string; threadId: string | null; retryAfter: string | null; reasonCode: string | null }): boolean =>
  start.state === "refused" && !start.threadId && start.retryAfter === null && start.reasonCode === "builder:invalid_scope";

export const markerOf = (launchId: string) => `<!-- work-board-scheduled-start:${launchId} -->`;

export const toStart = (row: Row): ScheduledStart => ({
  id: row.id, taskId: row.task_id, projectId: row.project_id, startAt: row.start_at, mode: row.mode,
  builderArgs: row.builder_args ? (JSON.parse(row.builder_args) as string[]) : null, agent: row.agent ? (JSON.parse(row.agent) as StartAgent) : null, extraInstructions: row.extra_instructions,
  setter: row.setter, state: row.state, launchId: row.launch_id, attemptedAt: row.attempted_at,
  threadId: row.thread_id, parentThreadId: row.parent_thread_id, attached: row.attached === 1, error: row.error, reasonCode: row.reason_code, manual: row.manual === 1, queueStay: row.queue_stay,
  origin: row.origin, retryAfter: row.retry_after, autoAttachBlocked: row.auto_attach_blocked, overLimit: row.over_limit === 1, takeLead: row.take_lead === 1,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

export interface CardFacts { id: string; projectId: string; key: string; title: string; archived: boolean; closed: boolean }
export function cardFacts(db: Database, taskId: string): CardFacts | undefined {
  const row = db.prepare<[string], { id: string; project_id: string; status: string; archived_at: string | null; key: string; title: string }>("SELECT t.id, t.project_id, t.status, t.archived_at, p.prefix || '-' || t.number AS key, t.title FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId);
  if (!row) return undefined;
  return { id: row.id, projectId: row.project_id, key: row.key, title: row.title, archived: row.archived_at !== null, closed: isClosedStatus(zoneOf(db, row.project_id), row.status) };
}

export function activeStart(db: Database, taskId: string): ScheduledStart | undefined {
  const row = db.prepare<[string], Row>("SELECT * FROM scheduled_starts WHERE task_id=? AND state IN ('launching','unknown')").get(taskId);
  return row && toStart(row);
}
export function getStart(db: Database, id: string): ScheduledStart | undefined {
  const row = db.prepare<[string], Row>("SELECT * FROM scheduled_starts WHERE id=?").get(id);
  return row && toStart(row);
}
export function getStartByLaunchId(db: Database, launchId: string): ScheduledStart | undefined {
  const row = db.prepare<[string], Row>("SELECT * FROM scheduled_starts WHERE launch_id=?").get(launchId);
  return row && toStart(row);
}
/** Latest terminal refusal/cancelation of an automatic unassigned launch for this card's stay (null if none). */
export function latestAutoUnassignedForStay(db: Database, taskId: string, stay: string): ScheduledStart | undefined {
  const row = db.prepare<[string, string, string], Row>(
    "SELECT * FROM scheduled_starts WHERE task_id=? AND origin=? AND queue_stay=? AND state IN ('refused','canceled') ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(taskId, AUTO_UNASSIGNED_ORIGIN, stay);
  return row && toStart(row);
}
/** The active non-automatic start, else the latest non-automatic one (a refused or unknown one stays on the card until the next start). */
export function currentStart(db: Database, taskId: string): ScheduledStart | undefined {
  const row = db.prepare<[string], Row>("SELECT * FROM scheduled_starts WHERE task_id=? AND COALESCE(origin,'')<>'auto_unassigned' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(taskId);
  return row && toStart(row);
}

/** `agent codex/gpt-5, high`: the provider and model, then the reasoning level when there is one. */
export const describeAgent = (agent: StartAgent) => `agent ${agent.providerId}/${agent.model}${agent.reasoningLevel ? `, ${agent.reasoningLevel}` : ""}`;
const describeLaunch = (launch: Launch) => (launch.mode === "spawn_gate" ? `Spawn Gate \`${launch.args.join(" ")}\`` : describeAgent(launch.agent));
const launchColumns = (launch: Launch) => [
  launch.mode, launch.mode === "spawn_gate" ? JSON.stringify(launch.args) : null,
  launch.mode === "preset" ? JSON.stringify(launch.agent) : null, launch.mode === "preset" ? launch.brief ?? null : null,
];

/** Who may resolve a start: the setter, the project's manager, the owner. */
export function assertMayEdit(db: Database, start: ScheduledStart, actor: string): void {
  if (actor === "owner" || actor === start.setter || actor === managerOf(db, start.projectId)) return;
  throw new Error(`Only the setter (${start.setter}), the project's manager or the owner may resolve this start`);
}

export interface NewStart { taskId: string; launch: Launch; setter: string; parentThreadId: string; overLimit?: boolean; takeLead?: boolean }

/** A start for the card's vacant lead slot that may still attach its session: one in progress or unresolved, or the one that launched `threadId`. */
export function takesLeadSlot(db: Database, taskId: string, threadId: string): boolean {
  return Boolean(db.prepare<[string, string], { one: number }>(
    "SELECT 1 AS one FROM scheduled_starts WHERE task_id=? AND take_lead=1 AND (state IN ('launching','unknown') OR thread_id=?)").get(taskId, threadId));
}

/** Predecessors of a card that are not Done (a canceled or reopened one still blocks), as keys with their statuses. */
export function unfinishedPredecessors(db: Database, taskId: string): { key: string; status: string }[] {
  return db.prepare<[string], { key: string; status: string }>(
    `SELECT p.prefix || '-' || t.number AS key, t.status FROM task_dependencies d JOIN tasks t ON t.id=d.blocking_task_id JOIN projects p ON p.id=t.project_id
     WHERE d.task_id=? AND NOT ${isDoneIn("t")} ORDER BY p.prefix, t.number`).all(taskId);
}

/**
 * The claim of a Start now, in one transaction: the card is read again and the start row is inserted already `launching`.
 * The unique slot of an active start makes a second claim fail, whoever it comes from.
 */
export function claimManualStart(db: Database, input: NewStart): ScheduledStart {
  return db.transaction(() => {
    const card = cardFacts(db, input.taskId);
    if (!card) throw new Error("Task not found");
    if (card.archived || card.closed) throw new Error(`${card.key} is closed or archived; a closed card cannot be started`);
    const blockers = unfinishedPredecessors(db, input.taskId);
    if (blockers.length) throw new Error(`${card.key} is blocked by ${blockers.map((blocker) => `${blocker.key} (${blocker.status})`).join(", ")}; only Done predecessors let it start`);
    const sending = unsettledQueueDelivery(db, input.taskId);
    if (sending) throw new Error(`${unsettledText(sending, card.key)}; wait for it or resolve it first (bb work-board start ${card.key} --resolve sent|not-sent)`);
    const lead = input.takeLead ? currentLeadOf(db, input.taskId) : undefined;
    if (lead) throw new Error(`${card.key} already has a lead (${lead}); nothing was started`);
    const at = new Date().toISOString(), id = randomUUID();
    try {
      db.prepare<(string | number | null)[]>("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,agent,extra_instructions,setter,state,launch_id,attempted_at,parent_thread_id,manual,queue_stay,over_limit,take_lead,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'launching',?,?,?,1,?,?,?,?,?)")
        .run(id, input.taskId, card.projectId, at, ...launchColumns(input.launch), input.setter, randomUUID(), at, input.parentThreadId, currentStay(db, input.taskId)?.stay ?? "", input.overLimit ? 1 : 0, input.takeLead ? 1 : 0, at, at);
    } catch (error) {
      if (/UNIQUE/.test(String(error))) throw new Error(`a start for ${card.key} is already in progress or unresolved`);
      throw error;
    }
    cardComment(db, input.taskId, `Started now by ${input.setter}: ${describeLaunch(input.launch)}`, at);
    return getStart(db, id)!;
  })();
}

/**
 * Claims an automatic unassigned start in `scheduled_starts` inside the caller's transaction: inserts `state='launching'` with `origin='auto_unassigned'`
 * and a fresh `launchId`, sharing `one_active_start` with manual Start now.
 */
export function claimAutoUnassignedStart(db: Database, input: {
  taskId: string; args: string[]; setter: string; parentThreadId: string; launchId: string; stay: string;
}): ScheduledStart {
  const card = cardFacts(db, input.taskId);
  if (!card) throw new Error("Task not found");
  const at = new Date().toISOString(), id = randomUUID();
  db.prepare<(string | null)[]>(
    "INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,agent,extra_instructions,setter,state,launch_id,attempted_at,parent_thread_id,manual,queue_stay,origin,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'launching',?,?,?,0,?,?,?,?)",
  ).run(id, input.taskId, card.projectId, at, ...launchColumns({ mode: "spawn_gate", args: input.args }), input.setter, input.launchId, at, input.parentThreadId, input.stay, AUTO_UNASSIGNED_ORIGIN, at, at);
  return getStart(db, id)!;
}

/** The parent the launch is about to use, saved before the call so a crash right after a spawn still knows whose children to search. */
export function setLaunchParent(db: Database, id: string, parentThreadId: string): boolean {
  return db.prepare<[string, string]>("UPDATE scheduled_starts SET parent_thread_id=? WHERE id=? AND state='launching'").run(parentThreadId, id).changes > 0;
}

/**
 * Whether the card's queue stay is no longer the one the start was claimed in: it was queued, or removed and added again, while the start was prepared.
 * A start claimed before the stay was recorded, and a card that left the queue meanwhile, are not "moved".
 */
export function queueStayMoved(db: Database, start: Pick<ScheduledStart, "taskId" | "queueStay">): boolean {
  if (start.queueStay === null) return false;
  const now = currentStay(db, start.taskId)?.stay;
  return now !== undefined && now !== start.queueStay;
}

/** A launch ends an executor-queue stay. The project start queue waits for verified attachment. Only the stay the start was claimed in is affected: a replacement row stays. */
function leaveStartedQueue(db: Database, start: Pick<ScheduledStart, "taskId" | "queueStay">): void {
  const taskId = start.taskId;
  const place = rowOf(db, taskId);
  if (!place || queueStayMoved(db, start)) return;
  if (place.thread_id === START_QUEUE) notifyQueueChanged(place.project_id);
  else leaveQueue(db, taskId, { cause: "scheduled", actor: "Work Board" });
}

export type Outcome =
  | { state: "launched"; threadId: string; reconciled?: boolean }
  | { state: "refused" | "unknown"; error: string; reasonCode?: string | null; retryAfter?: string | null; threadId?: string | null; autoAttachBlocked?: string | null; pendingRefusalRetryable?: boolean }
  | { state: "canceled"; error: string };
const NOTICE_KINDS = new Set(["refused", "unknown"]);
const OUTCOME_COMMENT = (key: string, outcome: Outcome) =>
  outcome.state === "launched" ? `Start launched ${outcome.threadId}${outcome.reconciled ? " (found by its marker after a restart)" : ""}`
  : outcome.state === "refused" ? `Start refused, nothing was started: ${withoutFinalPeriod(outcome.error)}`
  : outcome.state === "unknown" ? `Start outcome unknown: ${withoutFinalPeriod(outcome.error)}. A session may exist and nothing is retried. Check the project's threads, then run: ${resolveCommand(key)}`
  : `Start canceled: ${outcome.error}`;

/** One transaction: the new state, the card comment and, for refused and unknown, the notice row. */
export function recordOutcome(db: Database, id: string, from: "launching" | "unknown", outcome: Outcome, options: { quiet?: boolean } = {}): ScheduledStart | undefined {
  return db.transaction(() => {
    const before = getStart(db, id);
    if (!before || before.state !== from) return undefined;
    const at = new Date().toISOString();
    const failed = outcome.state === "refused" || outcome.state === "unknown";
    const isAuto = before.origin === AUTO_UNASSIGNED_ORIGIN;
    const quiet = options.quiet || isAuto;
    const nextThread = outcome.state === "launched" ? outcome.threadId : (failed && outcome.threadId ? outcome.threadId : before.threadId);
    const retryAfter = outcome.state === "refused" ? (outcome.retryAfter ?? null) : null;
    const autoAttachBlocked = failed && outcome.autoAttachBlocked ? outcome.autoAttachBlocked : before.autoAttachBlocked;
    db.prepare<(string | null)[]>("UPDATE scheduled_starts SET state=?, thread_id=?, error=?, reason_code=?, retry_after=?, auto_attach_blocked=?, updated_at=? WHERE id=?")
      .run(outcome.state, nextThread, outcome.state === "launched" ? null : outcome.error, failed ? outcome.reasonCode ?? null : null, retryAfter, autoAttachBlocked, at, id);
    if (outcome.state === "unknown" && outcome.pendingRefusalRetryable !== undefined) {
      db.prepare<[number, string]>("UPDATE scheduled_starts SET pending_refusal_retryable=? WHERE id=?").run(outcome.pendingRefusalRetryable ? 1 : 0, id);
    }
    const start = getStart(db, id)!;
    const key = cardFacts(db, start.taskId)?.key ?? start.taskId;
    if (!quiet) cardComment(db, start.taskId, OUTCOME_COMMENT(key, outcome), at);
    if (outcome.state === "launched") { if (!isAuto) leaveStartedQueue(db, start); }
    else notifyQueueChanged(start.projectId);
    if (isAuto && needsCardEdit(start)) {
      // Keyed by the launch: one refused launch is told once.
      db.prepare<string[]>("INSERT OR IGNORE INTO scheduled_start_notices(notice_id,start_id,project_id,task_id,task_key,setter,kind,detail,created_at,state) VALUES (?,?,?,?,?,?,?,?,?,'pending')")
        .run(start.launchId ?? id, id, start.projectId, start.taskId, key, start.setter, CARD_REFUSED_NOTICE, start.error || start.reasonCode!, at);
    }
    if (NOTICE_KINDS.has(outcome.state) && !quiet) {
      db.prepare<string[]>("INSERT INTO scheduled_start_notices(notice_id,start_id,project_id,task_id,task_key,setter,kind,detail,created_at,state) VALUES (?,?,?,?,?,?,?,?,?,'pending')")
        .run(randomUUID(), id, start.projectId, start.taskId, key, start.setter, outcome.state, (outcome as { error: string }).error, at);
    }
    return start;
  })();
}

/** Retains the verified child ID on an unknown automatic attempt without clearing `unknown` or setting `auto_attach_blocked`. */
export function bindAutoChild(db: Database, id: string, threadId: string): void {
  db.prepare<[string, string, string]>("UPDATE scheduled_starts SET thread_id=COALESCE(thread_id, ?), updated_at=? WHERE id=? AND state IN ('launching','unknown')").run(threadId, new Date().toISOString(), id);
}

/** Records a confirmed structural attachment refusal on an automatic attempt (sticky `auto_attach_blocked`, open `unknown` claim). */
export function markAutoAttachBlocked(db: Database, id: string, threadId: string, reason: string): ScheduledStart | undefined {
  return db.transaction(() => {
    const before = getStart(db, id);
    if (!before || (before.state !== "launching" && before.state !== "unknown")) return undefined;
    db.prepare<[string, string, string, string, string]>("UPDATE scheduled_starts SET state='unknown', thread_id=?, auto_attach_blocked=?, error=?, retry_after=NULL, updated_at=? WHERE id=?")
      .run(threadId, reason, reason, new Date().toISOString(), id);
    const start = getStart(db, id)!;
    notifyQueueChanged(start.projectId);
    return start;
  })();
}

/** Completes an automatic unassigned start in the same transaction as its gate-confirmed lead attachment. */
export function settleAutoLaunched(db: Database, id: string, threadId: string): ScheduledStart | undefined {
  const before = getStart(db, id);
  if (!before || (before.state !== "launching" && before.state !== "unknown")) return undefined;
  db.prepare<[string, string, string]>("UPDATE scheduled_starts SET state='launched', thread_id=?, attached=1, error=NULL, reason_code=NULL, retry_after=NULL, updated_at=? WHERE id=?")
    .run(threadId, new Date().toISOString(), id);
  return getStart(db, id)!;
}

/** Marks an automatic stay permanently refused after its bound child was confirmed stopped on the host. */
export function settleAutoStopped(db: Database, id: string, threadId: string, reason: string): ScheduledStart | undefined {
  const before = getStart(db, id);
  if (!before || (before.state !== "launching" && before.state !== "unknown")) return undefined;
  db.prepare<[string, string, string, string]>("UPDATE scheduled_starts SET state='refused', thread_id=?, error=?, reason_code='child_stopped', retry_after=NULL, updated_at=? WHERE id=?")
    .run(threadId, reason, new Date().toISOString(), id);
  const start = getStart(db, id)!;
  notifyQueueChanged(start.projectId);
  return start;
}

/** Closes an `unknown` automatic start as canceled after a confirmed no-child `no_start` or proven-unreserved `--not-launched`. */
export function settleAutoNotLaunched(db: Database, id: string): ScheduledStart | undefined {
  const before = getStart(db, id);
  if (!before || before.state !== "unknown") return undefined;
  const pending = db.prepare<[string], { pending_refusal_retryable: number | null }>("SELECT pending_refusal_retryable FROM scheduled_starts WHERE id=?").get(id)?.pending_refusal_retryable;
  if (pending !== null && pending !== undefined) {
    return recordOutcome(db, id, "unknown", { state: "refused", error: before.error ?? "Spawn Gate refused the launch", reasonCode: before.reasonCode, retryAfter: pending === 1 ? new Date(Date.now() + 60_000).toISOString() : null }, { quiet: true });
  }
  db.prepare<[string, string]>("UPDATE scheduled_starts SET state='canceled', error='Marked as not launched', updated_at=? WHERE id=?").run(new Date().toISOString(), id);
  const start = getStart(db, id)!;
  notifyQueueChanged(start.projectId);
  return start;
}

/** The manual answer to an `unknown` start: the thread it did start, or that it started nothing. */
export function resolveStart(db: Database, id: string, actor: string, result: { launched: string } | { notLaunched: true }): ScheduledStart {
  return db.transaction(() => {
    const before = getStart(db, id);
    if (!before) throw new Error("Start not found");
    assertMayEdit(db, before, actor);
    if (before.state !== "unknown") throw new Error(`The start is ${before.state}; only a start with an unknown outcome is resolved`);
    const at = new Date().toISOString();
    const launched = "launched" in result;
    db.prepare<(string | null)[]>("UPDATE scheduled_starts SET state=?, thread_id=?, error=?, updated_at=? WHERE id=?").run(launched ? "launched" : "canceled", launched ? result.launched : null, launched ? null : "Marked as not launched", at, id);
    const start = getStart(db, id)!;
    if (launched) leaveStartedQueue(db, start);
    else notifyQueueChanged(start.projectId);
    cardComment(db, start.taskId, launched ? `Start resolved by ${actor}: launched ${result.launched}` : `Start resolved by ${actor}: nothing was launched`, at);
    return start;
  })();
}

export function markAttached(db: Database, id: string): void {
  db.prepare<[string]>("UPDATE scheduled_starts SET attached=1 WHERE id=?").run(id);
}

/**
 * Work Board no longer starts cards on a schedule: a pending start is cancelled with a card note and never launches. A queued card also leaves
 * its queue, because the pending row was what kept it from starting before its time. Runs at startup; a second run finds nothing.
 */
export function cancelPendingSchedules(db: Database): number {
  return db.transaction(() => {
    const rows = db.prepare<[], { id: string; task_id: string; start_at: string }>("SELECT id, task_id, start_at FROM scheduled_starts WHERE state='scheduled'").all();
    const at = new Date().toISOString();
    for (const row of rows) {
      db.prepare<[string, string]>("UPDATE scheduled_starts SET state='canceled', error='Scheduled card starts were removed', updated_at=? WHERE id=?").run(at, row.id);
      const queued = Boolean(rowOf(db, row.task_id));
      if (queued) leaveQueue(db, row.task_id, { cause: "schedule_removed", actor: "Work Board" });
      cardComment(db, row.task_id, `Scheduled start of ${formatStartTime(row.start_at)} cancelled: Work Board no longer starts cards on a schedule; use bb automations. Nothing was launched.${queued ? " Removed from the queue; add it again when it should start." : ""}`, at);
    }
    return rows.length;
  })();
}

/** The start each card shows: its active one, else a refused or unknown one, else a launch of the last 24 hours (automatic unassigned records are excluded so they never produce chips). */
export function startsForCards(db: Database, taskIds: readonly string[], now = Date.now()): Map<string, ScheduledStart> {
  const result = new Map<string, ScheduledStart>();
  if (!taskIds.length) return result;
  const rows = db.prepare<string[], Row>(`SELECT * FROM scheduled_starts WHERE task_id IN (${taskIds.map(() => "?").join(",")}) AND COALESCE(origin,'')<>'auto_unassigned' ORDER BY created_at, rowid`).all(...taskIds);
  const recent = new Date(now - 24 * 3_600_000).toISOString();
  for (const row of rows) {
    const start = toStart(row);
    // Rows run oldest to newest, so the latest start of a card wins.
    if (start.state === "canceled" || (start.state === "launched" && start.updatedAt < recent)) result.delete(start.taskId);
    else result.set(start.taskId, start);
  }
  return result;
}
