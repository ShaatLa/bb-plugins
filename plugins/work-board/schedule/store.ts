import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { queueStartBlocksSchedule, unsettledQueueDelivery, unsettledText } from "../queue/queue-starts";
import { currentStay, leaveQueue, managerOf, notifyQueueChanged, rowOf, START_QUEUE, zoneOf } from "../queue/store";
import type { StartAgent } from "../shared/contract";
import { isDoneIn } from "../db/status-sql";
import { isClosedStatus } from "../shared/workflow-policy";
import { cardComment } from "../notices/once";
import { formatStartTime, withoutFinalPeriod } from "./when";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type StartMode = "spawn_gate" | "preset";
export type StartState = "scheduled" | "launching" | "launched" | "refused" | "unknown" | "canceled";
export type StartEvent = "scheduled" | "changed" | "canceled" | "launching" | "launched" | "refused" | "unknown" | "reconciled" | "resolved";
/** What a card's schedule is for: the launch mode with its parameters. A Work Board launch holds a preset or an agent, never both. */
export type Launch = { mode: "spawn_gate"; args: string[] } | { mode: "preset"; presetId?: string; agent?: StartAgent; brief?: string };
export const AUTO_UNASSIGNED_ORIGIN = "auto_unassigned";
export interface ScheduledStart {
  id: string; taskId: string; projectId: string; startAt: string; mode: StartMode;
  builderArgs: string[] | null; presetId: string | null; agent: StartAgent | null; extraInstructions: string | null;
  setter: string; state: StartState; launchId: string | null; policyError: string | null; attemptedAt: string | null;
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
  createdAt: string; updatedAt: string;
}
interface Row {
  id: string; task_id: string; project_id: string; start_at: string; mode: StartMode; builder_args: string | null; preset_id: string | null; agent: string | null; extra_instructions: string | null;
  setter: string; state: StartState; launch_id: string | null; policy_error: string | null; attempted_at: string | null; thread_id: string | null; parent_thread_id: string | null;
  attached: number; error: string | null; reason_code: string | null; manual: number; queue_stay: string | null;
  origin: string | null; retry_after: string | null; auto_attach_blocked: string | null; created_at: string; updated_at: string;
}
export const ACTIVE_STATES = ["scheduled", "launching", "unknown"] as const;
/** A refusal that leaves the card carrying its reason until the next schedule: these are the states the chips show. */
export const PROBLEM_STATES = ["refused", "unknown"] as const;
export const markerOf = (launchId: string) => `<!-- work-board-scheduled-start:${launchId} -->`;

export const toStart = (row: Row): ScheduledStart => ({
  id: row.id, taskId: row.task_id, projectId: row.project_id, startAt: row.start_at, mode: row.mode,
  builderArgs: row.builder_args ? (JSON.parse(row.builder_args) as string[]) : null, presetId: row.preset_id, agent: row.agent ? (JSON.parse(row.agent) as StartAgent) : null, extraInstructions: row.extra_instructions,
  setter: row.setter, state: row.state, launchId: row.launch_id, policyError: row.policy_error, attemptedAt: row.attempted_at,
  threadId: row.thread_id, parentThreadId: row.parent_thread_id, attached: row.attached === 1, error: row.error, reasonCode: row.reason_code, manual: row.manual === 1, queueStay: row.queue_stay,
  origin: row.origin, retryAfter: row.retry_after, autoAttachBlocked: row.auto_attach_blocked,
  createdAt: row.created_at, updatedAt: row.updated_at,
});

export interface CardFacts { id: string; projectId: string; key: string; title: string; archived: boolean; closed: boolean }
export function cardFacts(db: Database, taskId: string): CardFacts | undefined {
  const row = db.prepare<[string], { id: string; project_id: string; status: string; archived_at: string | null; key: string; title: string }>("SELECT t.id, t.project_id, t.status, t.archived_at, p.prefix || '-' || t.number AS key, t.title FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId);
  if (!row) return undefined;
  return { id: row.id, projectId: row.project_id, key: row.key, title: row.title, archived: row.archived_at !== null, closed: isClosedStatus(zoneOf(db, row.project_id), row.status) };
}

export function activeStart(db: Database, taskId: string): ScheduledStart | undefined {
  const row = db.prepare<[string], Row>("SELECT * FROM scheduled_starts WHERE task_id=? AND state IN ('scheduled','launching','unknown')").get(taskId);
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
/** The active non-automatic start, else the latest non-automatic one (a refused or unknown one stays on the card until the next schedule). */
export function currentStart(db: Database, taskId: string): ScheduledStart | undefined {
  const row = db.prepare<[string], Row>("SELECT * FROM scheduled_starts WHERE task_id=? AND COALESCE(origin,'')<>'auto_unassigned' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(taskId);
  return row && toStart(row);
}

const presetName = (db: Database, id: string | null) => (id ? db.prepare<[string], { name: string }>("SELECT name FROM presets WHERE id=?").get(id)?.name ?? id : "");
/** `agent codex/gpt-5, high`: the provider and model, then the reasoning level when there is one. */
export const describeAgent = (agent: StartAgent) => `agent ${agent.providerId}/${agent.model}${agent.reasoningLevel ? `, ${agent.reasoningLevel}` : ""}`;
export function describeLaunch(db: Database, start: Pick<ScheduledStart, "mode" | "builderArgs" | "presetId" | "agent">): string {
  return start.mode === "spawn_gate" ? `Spawn Gate \`${(start.builderArgs ?? []).join(" ")}\`` : start.agent ? describeAgent(start.agent) : `preset ${presetName(db, start.presetId)}`;
}
/** A Work Board launch is a preset or an agent, exactly one; the table cannot say so, so every write checks it. */
function assertTarget(launch: Launch): Launch {
  if (launch.mode === "preset" && Boolean(launch.presetId) === Boolean(launch.agent)) throw new Error("A start launches from a preset or an agent, exactly one");
  return launch;
}
const launchColumns = (launch: Launch) => [
  launch.mode, launch.mode === "spawn_gate" ? JSON.stringify(launch.args) : null, launch.mode === "preset" ? launch.presetId ?? null : null,
  launch.mode === "preset" && launch.agent ? JSON.stringify(launch.agent) : null, launch.mode === "preset" ? launch.brief ?? null : null,
];

/** One log row and one system comment for an event; call inside the transaction of the change itself. */
export function recordEvent(db: Database, start: ScheduledStart, key: string, event: StartEvent, actor: string, detail: Record<string, unknown>, comment: string | null, at = new Date().toISOString()): void {
  db.prepare<(string | null)[]>("INSERT INTO scheduled_start_log(task_id,task_key,project_id,start_id,at,event,actor,detail) VALUES (?,?,?,?,?,?,?,?)")
    .run(start.taskId, key, start.projectId, start.id, at, event, actor, JSON.stringify(detail));
  if (comment) cardComment(db, start.taskId, comment, at);
}
const launchDetail = (start: ScheduledStart) => ({ at: start.startAt, mode: start.mode, ...(start.builderArgs ? { args: start.builderArgs } : {}), ...(start.presetId ? { presetId: start.presetId } : {}), ...(start.agent ? { agent: start.agent } : {}), parentThreadId: start.parentThreadId });

/** Who may change, cancel or resolve a start: the setter, the project's manager, the owner. */
export function assertMayEdit(db: Database, start: ScheduledStart, actor: string): void {
  if (actor === "owner" || actor === start.setter || actor === managerOf(db, start.projectId)) return;
  throw new Error(`Only the setter (${start.setter}), the project's manager or the owner may change this scheduled start`);
}

/** A card waiting in a queue is scheduled by the project's manager or the owner only: the schedule is their deferred start, never an agent's move-on. */
function assertMayScheduleQueued(db: Database, taskId: string, key: string, actor: string): void {
  const place = rowOf(db, taskId);
  if (!place || actor === "owner" || actor === managerOf(db, place.project_id)) return;
  throw new Error(`${key} is queued ${place.thread_id === START_QUEUE ? "in the start queue" : `for ${place.thread_id}`}; only the manager or the owner can schedule it`);
}

export interface NewStart { taskId: string; startAt: string; launch: Launch; setter: string; parentThreadId: string }
export function insertStart(db: Database, input: NewStart): ScheduledStart {
  return db.transaction(() => {
    const card = cardFacts(db, input.taskId);
    if (!card) throw new Error("Task not found");
    if (card.archived || card.closed) throw new Error(`${card.key} is closed or archived; a closed card cannot be scheduled`);
    const previous = db.prepare<[string], { state: StartState }>("SELECT state FROM scheduled_starts WHERE task_id=? AND state IN ('scheduled','launching','unknown')").get(input.taskId);
    if (previous) throw new Error(previous.state === "unknown" ? `${card.key} has a start whose outcome is unknown: resolve the previous start first (schedule resolve)` : `${card.key} already has a scheduled start: use schedule change or schedule cancel`);
    assertMayScheduleQueued(db, input.taskId, card.key, input.setter);
    const blocked = queueStartBlocksSchedule(db, input.taskId, card.key);
    if (blocked) throw new Error(blocked);
    assertTarget(input.launch);
    const at = new Date().toISOString(), id = randomUUID();
    db.prepare<(string | null)[]>("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,preset_id,agent,extra_instructions,setter,state,parent_thread_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'scheduled',?,?,?)")
      .run(id, input.taskId, card.projectId, input.startAt, ...launchColumns(input.launch), input.setter, input.parentThreadId, at, at);
    const start = getStart(db, id)!;
    recordEvent(db, start, card.key, "scheduled", input.setter, launchDetail(start), `Start scheduled for ${formatStartTime(start.startAt)} by ${input.setter}: ${describeLaunch(db, start)}`, at);
    return start;
  })();
}

/** Predecessors of a card that are not Done (a canceled or reopened one still blocks), as keys with their statuses. */
export function unfinishedPredecessors(db: Database, taskId: string): { key: string; status: string }[] {
  return db.prepare<[string], { key: string; status: string }>(
    `SELECT p.prefix || '-' || t.number AS key, t.status FROM task_dependencies d JOIN tasks t ON t.id=d.blocking_task_id JOIN projects p ON p.id=t.project_id
     WHERE d.task_id=? AND NOT ${isDoneIn("t")} ORDER BY p.prefix, t.number`).all(taskId);
}

/**
 * The claim of a Start now, in one transaction: the card is read again and the start row is inserted already `launching` (never
 * `scheduled`, so the sweep cannot take it). The unique slot of an active start makes a second claim fail, whoever it comes from.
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
    const at = new Date().toISOString(), id = randomUUID();
    try {
      db.prepare<(string | null)[]>("INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,preset_id,agent,extra_instructions,setter,state,launch_id,attempted_at,parent_thread_id,manual,queue_stay,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'launching',?,?,?,1,?,?,?)")
        .run(id, input.taskId, card.projectId, at, ...launchColumns(assertTarget(input.launch)), input.setter, randomUUID(), at, input.parentThreadId, currentStay(db, input.taskId)?.stay ?? "", at, at);
    } catch (error) {
      if (/UNIQUE/.test(String(error))) throw new Error(`a start for ${card.key} is already in progress or unresolved`);
      throw error;
    }
    const start = getStart(db, id)!;
    recordEvent(db, start, card.key, "launching", input.setter, { ...launchDetail(start), manual: true, launchId: start.launchId }, `Started now by ${input.setter}: ${describeLaunch(db, start)}`, at);
    return start;
  })();
}

/**
 * Claims an automatic unassigned start in `scheduled_starts` inside the caller's transaction: inserts `state='launching'` with `origin='auto_unassigned'`
 * and a fresh `launchId`, sharing `one_active_start` with manual Start now and scheduled starts.
 */
export function claimAutoUnassignedStart(db: Database, input: {
  taskId: string; args: string[]; setter: string; parentThreadId: string; launchId: string; stay: string; hostId: string;
}): ScheduledStart {
  const card = cardFacts(db, input.taskId);
  if (!card) throw new Error("Task not found");
  const at = new Date().toISOString(), id = randomUUID();
  const launch: Launch = { mode: "spawn_gate", args: input.args };
  db.prepare<(string | null)[]>(
    "INSERT INTO scheduled_starts(id,task_id,project_id,start_at,mode,builder_args,preset_id,agent,extra_instructions,setter,state,launch_id,attempted_at,parent_thread_id,manual,queue_stay,origin,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'launching',?,?,?,0,?,?,?,?)",
  ).run(id, input.taskId, card.projectId, at, ...launchColumns(launch), input.setter, input.launchId, at, input.parentThreadId, input.stay, AUTO_UNASSIGNED_ORIGIN, at, at);
  const start = getStart(db, id)!;
  recordEvent(db, start, card.key, "launching", input.setter, { ...launchDetail(start), origin: AUTO_UNASSIGNED_ORIGIN, launchId: start.launchId, hostId: input.hostId, queueStay: input.stay }, null, at);
  return start;
}

/** Both guard on `state='scheduled'`: a start the sweep has already claimed is refused here, never reported as changed or canceled. */
function refusedBecause(db: Database, id: string, verb: string): never {
  const state = getStart(db, id)?.state ?? "gone";
  throw new Error(state === "launching" ? `The launch is already in progress; ${verb} is no longer possible` : `The start is ${state}; ${verb} is no longer possible`);
}
export function changeStart(db: Database, id: string, actor: string, change: { startAt?: string; launch?: Launch; parentThreadId: string }): ScheduledStart {
  return db.transaction(() => {
    const before = getStart(db, id);
    if (!before) throw new Error("Scheduled start not found");
    assertMayEdit(db, before, actor);
    const card = cardFacts(db, before.taskId)!;
    if (card.archived || card.closed) throw new Error(`${card.key} is closed or archived`);
    assertMayScheduleQueued(db, before.taskId, card.key, actor);
    const blocked = queueStartBlocksSchedule(db, before.taskId, card.key);
    if (blocked) throw new Error(blocked);
    const launch = change.launch;
    if (launch) assertTarget(launch);
    const at = new Date().toISOString();
    const columns = launch ? launchColumns(launch) : [before.mode, before.builderArgs && JSON.stringify(before.builderArgs), before.presetId, before.agent && JSON.stringify(before.agent), before.extraInstructions];
    const result = db.prepare<(string | null)[]>("UPDATE scheduled_starts SET start_at=?, mode=?, builder_args=?, preset_id=?, agent=?, extra_instructions=?, parent_thread_id=?, policy_error=NULL, updated_at=? WHERE id=? AND state='scheduled'")
      .run(change.startAt ?? before.startAt, ...columns, change.parentThreadId, at, id);
    if (!result.changes) refusedBecause(db, id, "change");
    const start = getStart(db, id)!;
    recordEvent(db, start, card.key, "changed", actor, { ...launchDetail(start), previousAt: before.startAt }, `Scheduled start changed by ${actor}: ${formatStartTime(start.startAt)}, ${describeLaunch(db, start)}`, at);
    return start;
  })();
}
export function cancelStart(db: Database, id: string, actor: string, reason?: string): ScheduledStart {
  return db.transaction(() => {
    const before = getStart(db, id);
    if (!before) throw new Error("Scheduled start not found");
    assertMayEdit(db, before, actor);
    const at = new Date().toISOString();
    const result = db.prepare<(string | null)[]>("UPDATE scheduled_starts SET state='canceled', error=?, updated_at=? WHERE id=? AND state='scheduled'").run(reason ?? null, at, id);
    if (!result.changes) refusedBecause(db, id, "cancel");
    const start = getStart(db, id)!;
    recordEvent(db, start, cardFacts(db, start.taskId)!.key, "canceled", actor, { ...(reason ? { reason } : {}) }, `Scheduled start canceled by ${actor}${reason ? `: ${reason}` : ""}`, at);
    // A queued card that no longer has a scheduled start can start: the queue's first card is looked at again.
    notifyQueueChanged(start.projectId);
    return start;
  })();
}

/**
 * The oldest due start becomes `launching`, or undefined; `skip` holds starts already handled in this pass. A cancel or change that committed first leaves nothing to claim.
 * `holds` names a reason a due start must keep waiting (the Recap gate): such a start is not claimed, costs no attempt and logs no event; its reason is only shown on it.
 */
export function claimDue(db: Database, now: string, skip: ReadonlySet<string> = new Set(), holds?: (start: ScheduledStart) => string | null): ScheduledStart | undefined {
  return db.transaction(() => {
    const dueRows = db.prepare<string[], Row>(`SELECT * FROM scheduled_starts WHERE state='scheduled' AND start_at<=? AND NOT EXISTS (SELECT 1 FROM queue_starts q WHERE q.task_id=scheduled_starts.task_id AND (q.state IN ('sending','unknown') OR (q.state='sent' AND q.hold='open'))) ${skip.size ? `AND id NOT IN (${[...skip].map(() => "?").join(",")})` : ""} ORDER BY start_at, created_at, rowid`).all(now, ...skip);
    let due: Row | undefined;
    for (const row of dueRows) {
      const hold = holds?.(toStart(row)) ?? null;
      if (hold === null) { due = row; break; }
      if (row.policy_error !== hold) db.prepare<[string, string]>("UPDATE scheduled_starts SET policy_error=? WHERE id=?").run(hold, row.id);
    }
    if (!due) return undefined;
    const claimed = db.prepare<[string, string, string, string, string]>("UPDATE scheduled_starts SET state='launching', attempted_at=?, launch_id=?, updated_at=?, queue_stay=? WHERE id=? AND state='scheduled'").run(now, randomUUID(), now, currentStay(db, due.task_id)?.stay ?? "", due.id);
    if (!claimed.changes) return undefined;
    const start = getStart(db, due.id)!;
    const card = cardFacts(db, start.taskId);
    recordEvent(db, start, card?.key ?? start.taskId, "launching", "system", { launchId: start.launchId }, null, now);
    return start;
  })();
}

/** The parent the launch is about to use, saved before the call so a crash right after a spawn still knows whose children to search. */
export function setLaunchParent(db: Database, id: string, parentThreadId: string): boolean {
  return db.prepare<[string, string]>("UPDATE scheduled_starts SET parent_thread_id=? WHERE id=? AND state='launching'").run(parentThreadId, id).changes > 0;
}

/** Back to `scheduled` after a policy read failed before anything launched. */
export function releaseClaim(db: Database, id: string, policyError: string): void {
  db.prepare<[string, string, string]>("UPDATE scheduled_starts SET state='scheduled', policy_error=?, updated_at=? WHERE id=? AND state='launching'").run(policyError, new Date().toISOString(), id);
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
  | { state: "launched"; threadId: string; event?: "launched" | "reconciled" }
  | { state: "refused" | "unknown"; error: string; reasonCode?: string | null; retryAfter?: string | null; threadId?: string | null; autoAttachBlocked?: string | null; pendingRefusalRetryable?: boolean }
  | { state: "canceled"; error: string };
const NOTICE_KINDS = new Set(["refused", "unknown"]);
const OUTCOME_COMMENT = (key: string, outcome: Outcome) =>
  outcome.state === "launched" ? (outcome.event === "reconciled" ? `Scheduled start launched ${outcome.threadId} (found by its marker after a restart)` : `Scheduled start launched ${outcome.threadId}`)
  : outcome.state === "refused" ? `Scheduled start refused, nothing was started: ${withoutFinalPeriod(outcome.error)}`
  : outcome.state === "unknown" ? `Scheduled start outcome unknown: ${withoutFinalPeriod(outcome.error)}. A session may exist and nothing is retried. Check the project's threads, then run: bb work-board schedule resolve ${key} --launched <thread> | --not-launched`
  : `Scheduled start canceled: ${outcome.error}`;

/** One transaction: the new state, the log row, the card comment and, for refused and unknown, the notice row. */
export function recordOutcome(db: Database, id: string, from: "launching" | "unknown", outcome: Outcome, actor = "system", options: { quiet?: boolean } = {}): ScheduledStart | undefined {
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
    db.prepare<(string | null)[]>("UPDATE scheduled_starts SET state=?, thread_id=?, error=?, reason_code=?, retry_after=?, auto_attach_blocked=?, policy_error=NULL, updated_at=? WHERE id=?")
      .run(outcome.state, nextThread, outcome.state === "launched" ? null : outcome.error, failed ? outcome.reasonCode ?? null : null, retryAfter, autoAttachBlocked, at, id);
    if (outcome.state === "unknown" && outcome.pendingRefusalRetryable !== undefined) {
      db.prepare<[number, string]>("UPDATE scheduled_starts SET pending_refusal_retryable=? WHERE id=?").run(outcome.pendingRefusalRetryable ? 1 : 0, id);
    }
    const start = getStart(db, id)!;
    const key = cardFacts(db, start.taskId)?.key ?? start.taskId;
    const event: StartEvent = outcome.state === "launched" ? outcome.event ?? "launched" : outcome.state === "canceled" ? "canceled" : outcome.state;
    recordEvent(db, start, key, event, actor, {
      ...launchDetail(start),
      ...(isAuto ? { origin: AUTO_UNASSIGNED_ORIGIN, launchId: start.launchId } : {}),
      ...(outcome.state === "launched" ? { threadId: outcome.threadId } : { error: outcome.error, ...(nextThread ? { threadId: nextThread } : {}) }),
      ...(failed && outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
      ...(retryAfter ? { retryAfter } : {}),
      ...(failed && outcome.autoAttachBlocked ? { autoAttachBlocked: outcome.autoAttachBlocked } : {}),
    }, quiet ? null : OUTCOME_COMMENT(key, outcome), at);
    if (outcome.state === "launched") { if (!isAuto) leaveStartedQueue(db, start); }
    else notifyQueueChanged(start.projectId);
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
export function markAutoAttachBlocked(db: Database, id: string, threadId: string, reason: string, actor = "spawn-gate"): ScheduledStart | undefined {
  return db.transaction(() => {
    const before = getStart(db, id);
    if (!before || (before.state !== "launching" && before.state !== "unknown")) return undefined;
    const at = new Date().toISOString();
    db.prepare<[string, string, string, string, string]>("UPDATE scheduled_starts SET state='unknown', thread_id=?, auto_attach_blocked=?, error=?, retry_after=NULL, policy_error=NULL, updated_at=? WHERE id=?")
      .run(threadId, reason, reason, at, id);
    const start = getStart(db, id)!;
    const key = cardFacts(db, start.taskId)?.key ?? start.taskId;
    recordEvent(db, start, key, "unknown", actor, { ...launchDetail(start), origin: AUTO_UNASSIGNED_ORIGIN, launchId: start.launchId, threadId, error: reason, autoAttachBlocked: reason }, null, at);
    notifyQueueChanged(start.projectId);
    return start;
  })();
}

/** Completes an automatic unassigned start in the same transaction as its gate-confirmed lead attachment. */
export function settleAutoLaunched(db: Database, id: string, threadId: string, actor = "spawn-gate"): ScheduledStart | undefined {
  const before = getStart(db, id);
  if (!before || (before.state !== "launching" && before.state !== "unknown")) return undefined;
  const at = new Date().toISOString();
  db.prepare<[string, string, string]>("UPDATE scheduled_starts SET state='launched', thread_id=?, attached=1, error=NULL, reason_code=NULL, retry_after=NULL, policy_error=NULL, updated_at=? WHERE id=?")
    .run(threadId, at, id);
  const start = getStart(db, id)!;
  const key = cardFacts(db, start.taskId)?.key ?? start.taskId;
  recordEvent(db, start, key, "launched", actor, { ...launchDetail(start), origin: AUTO_UNASSIGNED_ORIGIN, launchId: start.launchId, threadId }, null, at);
  return start;
}

/** Marks an automatic stay permanently refused after its bound child was confirmed stopped on the host. */
export function settleAutoStopped(db: Database, id: string, threadId: string, reason: string, actor = "spawn-gate"): ScheduledStart | undefined {
  const before = getStart(db, id);
  if (!before || (before.state !== "launching" && before.state !== "unknown")) return undefined;
  const at = new Date().toISOString();
  db.prepare<[string, string, string, string]>("UPDATE scheduled_starts SET state='refused', thread_id=?, error=?, reason_code='child_stopped', retry_after=NULL, policy_error=NULL, updated_at=? WHERE id=?")
    .run(threadId, reason, at, id);
  const start = getStart(db, id)!;
  const key = cardFacts(db, start.taskId)?.key ?? start.taskId;
  recordEvent(db, start, key, "refused", actor, { ...launchDetail(start), origin: AUTO_UNASSIGNED_ORIGIN, launchId: start.launchId, threadId, error: reason, reasonCode: "child_stopped", childStopped: true }, null, at);
  notifyQueueChanged(start.projectId);
  return start;
}

/** Closes an `unknown` automatic start as canceled after a confirmed no-child `no_start` or proven-unreserved `--not-launched`. */
export function settleAutoNotLaunched(db: Database, id: string, actor = "system"): ScheduledStart | undefined {
  const before = getStart(db, id);
  if (!before || before.state !== "unknown") return undefined;
  const pending = db.prepare<[string], { pending_refusal_retryable: number | null }>("SELECT pending_refusal_retryable FROM scheduled_starts WHERE id=?").get(id)?.pending_refusal_retryable;
  if (pending !== null && pending !== undefined) {
    return recordOutcome(db, id, "unknown", { state: "refused", error: before.error ?? "Spawn Gate refused the launch", reasonCode: before.reasonCode, retryAfter: pending === 1 ? new Date(Date.now() + 60_000).toISOString() : null }, actor, { quiet: true });
  }
  const at = new Date().toISOString();
  db.prepare<[string, string]>("UPDATE scheduled_starts SET state='canceled', error='Marked as not launched', updated_at=? WHERE id=?").run(at, id);
  const start = getStart(db, id)!;
  const key = cardFacts(db, start.taskId)?.key ?? start.taskId;
  recordEvent(db, start, key, "resolved", actor, { origin: AUTO_UNASSIGNED_ORIGIN, launchId: start.launchId, launched: false }, null, at);
  notifyQueueChanged(start.projectId);
  return start;
}

/** The manual answer to an `unknown` start: the thread it did start, or that it started nothing. */
export function resolveStart(db: Database, id: string, actor: string, result: { launched: string } | { notLaunched: true }): ScheduledStart {
  return db.transaction(() => {
    const before = getStart(db, id);
    if (!before) throw new Error("Scheduled start not found");
    assertMayEdit(db, before, actor);
    if (before.state !== "unknown") throw new Error(`The start is ${before.state}; only a start with an unknown outcome is resolved`);
    const at = new Date().toISOString();
    const launched = "launched" in result;
    db.prepare<(string | null)[]>("UPDATE scheduled_starts SET state=?, thread_id=?, error=?, updated_at=? WHERE id=?").run(launched ? "launched" : "canceled", launched ? result.launched : null, launched ? null : "Marked as not launched", at, id);
    const start = getStart(db, id)!;
    const key = cardFacts(db, start.taskId)?.key ?? start.taskId;
    if (launched) leaveStartedQueue(db, start);
    else notifyQueueChanged(start.projectId);
    recordEvent(db, start, key, "resolved", actor, launched ? { threadId: result.launched } : { launched: false }, launched ? `Scheduled start resolved by ${actor}: launched ${result.launched}` : `Scheduled start resolved by ${actor}: nothing was launched`, at);
    return start;
  })();
}

export function markAttached(db: Database, id: string): void {
  db.prepare<[string]>("UPDATE scheduled_starts SET attached=1 WHERE id=?").run(id);
}

export interface StartLogRow { id: number; taskId: string | null; taskKey: string | null; projectId: string | null; startId: string | null; at: string; event: StartEvent; actor: string | null; detail: Record<string, unknown> }
export function listLog(db: Database, filter: { taskId?: string; projectId?: string; limit?: number }): StartLogRow[] {
  const where = [filter.taskId ? "task_id=?" : "", filter.projectId ? "project_id=?" : ""].filter(Boolean);
  const rows = db.prepare<string[], { id: number; task_id: string | null; task_key: string | null; project_id: string | null; start_id: string | null; at: string; event: StartEvent; actor: string | null; detail: string | null }>(`SELECT * FROM scheduled_start_log ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ${Math.min(Math.max(filter.limit ?? 100, 1), 1000)}`)
    .all(...[filter.taskId, filter.projectId].filter((value): value is string => Boolean(value)));
  return rows.reverse().map((row) => ({ id: row.id, taskId: row.task_id, taskKey: row.task_key, projectId: row.project_id, startId: row.start_id, at: row.at, event: row.event, actor: row.actor, detail: row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : {} }));
}
/** Log rows older than this many days are dropped, as the pause log's are. */
export const LOG_KEEP_DAYS = 90;
export function pruneLog(db: Database, now = Date.now()): void {
  db.prepare<[string]>("DELETE FROM scheduled_start_log WHERE at<?").run(new Date(now - LOG_KEEP_DAYS * 86_400_000).toISOString());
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
