import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { notifyAttentionChanged, touchAttention } from "../attention/ledger";
import { isClosedStatus } from "../shared/workflow-policy";
import { createUlid } from "../db/store";
import { managerOf } from "../queue/store";
import { transitionExecutors } from "./executor";
import { MAX_PAUSE_MS } from "../shared/pause";
import { noteResume, noteReturned, resumeHold, type ReturnVerdict } from "../active-limit/admission";
import { resumedBody } from "./auto-comments";
import { getLimit, recordAudit } from "../active-limit/store";
import { computeOccupancy, type OccupancyOptions, type WorkFacts } from "../active-limit/occupancy";
import { slotRuling } from "../active-limit/started";
import { forgetReturn, recordReturn, returnReason, type ReturnKind } from "./returners";
import { pauseReason } from "./reason";
import { createGitSyncStore } from "../git-sync/store";
import { parsePrUrl, prIdentity } from "../shared/git-sync";
import { isDoneIn } from "../db/status-sql";
import { taskMarkdownLink } from "../shared/task-link";
import { livePauseSql } from "./live";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type PauseEndReason = "resume" | "status_change" | "turn_started" | "takeover" | "signal_cleared" | "expired" | "replaced" | "mode_change";
export interface PauseRow {
  id: string; task_id: string; source: string; signal: string; thread_id: string;
  reason: string; started_at: string; until: string | null; applied: number; coverage_started_at?: string | null; cleared_at?: string | null; wait_pr?: string | null; wait_task_id?: string | null;
}
/** Automatic pause in a project: On or Off. The A/B trial was ended, so a stored `ab` reads as `on`. */
export function pauseMode(db: Database, projectId: string): "off" | "on" {
  const mode = db.prepare<[string], { mode: string }>("SELECT mode FROM pause_modes WHERE project_id=?").get(projectId)?.mode;
  return mode === "on" || mode === "ab" ? "on" : "off";
}
function context(db: Database, taskId: string) {
  const task = db.prepare<[string], { project_id: string; key: string }>("SELECT t.project_id, p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId);
  if (!task) throw new Error("Task not found");
  return task;
}
function comment(db: Database, taskId: string, body: string, at: string) {
  db.prepare<[string, string, string, string]>("INSERT INTO comments(id, task_id, kind, author_name, body, created_at) VALUES (?, ?, 'system', 'Work Board', ?, ?)").run(createUlid(), taskId, body, at);
}
/**
 * No manual or background pause is left: nothing waits for this card to come back. A resume that had to wait is recorded once it goes through; a close or a replacement only drops it.
 * A held message's request is recorded only when the card `returned` from the line into a new slot: it is also made for a card that needs none.
 */
function endReturnWaits(db: Database, taskId: string, task: { project_id: string; key: string }, reason: PauseEndReason, actor: string, returned: boolean): void {
  const request = db.prepare<[string], { diagnostic: string | null; held_message: number }>("SELECT diagnostic, held_message FROM task_pause_resume_requests WHERE task_id=?").get(taskId);
  db.prepare<[string]>("DELETE FROM task_pause_resume_requests WHERE task_id=?").run(taskId);
  if (!(request?.diagnostic || (request?.held_message && returned)) || reason === "status_change" || reason === "replaced") return;
  const last = db.prepare<[string], { outcome: string }>("SELECT outcome FROM active_card_audit WHERE task_id=? ORDER BY id DESC LIMIT 1").get(taskId);
  if (last?.outcome !== "resumed") recordAudit(db, { projectId: task.project_id, taskId, taskKey: task.key, path: "resume", actor, outcome: "resumed", occupancy: null, limit: getLimit(db, task.project_id).limit, cause: slotRuling(db, task.project_id, taskId)("a slot freed: the requested resume went through") });
}
/** Whether ending `rows` gives the card a slot it lacks under `before`: no other pause keeps it, and the project has a limit. */
function slotAfter(db: Database, taskId: string, projectId: string, rows: readonly PauseRow[], before: OccupancyOptions, host?: { facts?: WorkFacts; verified?: boolean }): boolean {
  const ending = new Set(rows.map(row => row.id));
  if (db.prepare<[string, string], { id: string }>(`SELECT id FROM task_pauses x WHERE x.task_id=? AND x.applied=1 AND ${livePauseSql("x")} AND x.signal<>'held'`).all(taskId, new Date().toISOString()).some(row => !ending.has(row.id))) return false;
  if (getLimit(db, projectId).limit === null) return false;
  const holds = (options: OccupancyOptions) => computeOccupancy(db, projectId, host?.facts, host?.verified, Date.now(), options).holders.some(holder => holder.taskId === taskId);
  return !holds(before) && holds({ resumed: new Set([taskId]) });
}
/** Why a card that ends `rows` comes back from the return line into a new slot, or null: it did not wait in that line, stays paused, or holds its slot already. */
function returnedFrom(db: Database, taskId: string, projectId: string, rows: readonly PauseRow[], host?: { facts?: WorkFacts; verified?: boolean }): ReturnKind | null {
  const request = db.prepare<[string], { requested_at: string }>("SELECT requested_at FROM task_pause_resume_requests WHERE task_id=?").get(taskId);
  const reason = returnReason(request?.requested_at, rows.filter(row => row.applied && row.signal !== "held").map(row => ({ ...row, cleared_at: row.cleared_at ?? null })), new Date().toISOString(), () => true);
  return reason && slotAfter(db, taskId, projectId, rows, { paused: new Set([taskId]) }, host) ? reason.kind : null;
}
/**
 * The pause sweeps end one row at a time, while a card's place in line is the earliest of its ready rows. With another row that is past its deadline or cleared, ending these alone could
 * move the card behind a later return, so it is left to the return pass, which ends them together. A sweep (`toPass`) runs that pass right after and leaves it every such row, so the
 * slots are counted once for all the cards and not once for each.
 */
function returnsWhole(db: Database, projectId: string, all: readonly PauseRow[], rows: readonly PauseRow[], toPass = false): boolean {
  if (getLimit(db, projectId).limit === null) return false;
  const now = new Date().toISOString();
  const ending = new Set(rows.map(row => row.id));
  const ordinary = (row: PauseRow) => row.applied && (row.signal === "manual" || row.signal === "background");
  return rows.some(ordinary) && (toPass || all.some(row => !ending.has(row.id) && ordinary(row) && (row.cleared_at != null || (row.until !== null && row.until <= now))));
}
/** The host facts read before the write. `judged` is what a return pass already decided for the cards in line: they are not counted again. */
export interface PauseHost { facts?: WorkFacts; verified?: boolean; judged?: ReadonlyMap<string, ReturnVerdict> }
/**
 * The pause log otherwise shows a background pause's start and deadline only: one row per clear says the card now waits for a slot, and since when. A clear that did not come from the
 * command ending (the session was detached, the automatic pause switched off) is worded as such: the command may still run.
 */
function logSlotWait(db: Database, taskId: string, cause: PauseEndReason): void {
  const task = context(db, taskId);
  for (const row of db.prepare<[string], PauseRow & { cleared_at: string }>("SELECT * FROM task_pauses WHERE task_id=? AND signal='background' AND applied=1 AND cleared_at IS NOT NULL").all(taskId)) {
    // A mode change ends its pauses before it stores the new mode; a later return pass reads the stored one.
    const ended = cause !== "mode_change" && pauseMode(db, task.project_id) !== "off" && db.prepare<[string, string]>("SELECT 1 FROM task_threads WHERE task_id=? AND thread_id=? AND live_status NOT IN ('completed','failed')").get(taskId, row.thread_id);
    db.prepare<(string | null)[]>(`INSERT INTO pause_log(project_id,task_id,task_key,at,event,source,signal,thread_id,arm,applied,until,detail,signal_thread_id)
      SELECT ?,?,?,?,'wait','auto','background',?,'auto',1,?,?,? WHERE NOT EXISTS (SELECT 1 FROM pause_log WHERE project_id=? AND at=? AND event='wait' AND task_id=? AND thread_id=?)`)
      .run(task.project_id, taskId, task.key, row.cleared_at, row.thread_id, row.until, `${ended ? "background work ended" : "background pause cleared"}; waiting for a slot`, row.thread_id, task.project_id, row.cleared_at, taskId, row.thread_id);
  }
}
/** How one row of a combined end is recorded. */
export interface PauseEnd { reason: PauseEndReason; actor: string }
/**
 * Call inside the transaction of the action ending the pause. `each` names the rows of one combined end and how each is recorded; `alone` ends the rows now, whatever else the card
 * has that is ready.
 */
export function endPauses(db: Database, taskId: string, reason: PauseEndReason, actor: string, filter?: { signal?: string; threadId?: string; autoOnly?: boolean; each?: ReadonlyMap<string, PauseEnd>; alone?: boolean; toPass?: boolean; /** A manual pause that waits for an event stays. */ keepEventWait?: boolean }, note?: string, host?: PauseHost): number {
  const all = db.prepare<[string], PauseRow>("SELECT * FROM task_pauses WHERE task_id=?").all(taskId);
  const rows = filter?.each ? all.filter(row => filter.each!.has(row.id)) : all
    .filter(row => (filter?.signal ? row.signal === filter.signal : filter?.autoOnly ? row.source === "auto" : row.signal === "manual" || row.signal === "background") && (!filter?.threadId || row.thread_id === filter.threadId) && !(filter?.keepEventWait && waitsForEvent(row)));
  if (!rows.length) return 0;
  // A clear is marked here, and by the hold below, so the return pass reads it.
  const markCleared = () => { for (const row of rows) db.prepare<[string, string]>("UPDATE task_pauses SET cleared_at=COALESCE(cleared_at, ?) WHERE id=?").run(new Date().toISOString(), row.id); };
  if ((reason === "expired" || reason === "signal_cleared") && !filter?.each && !filter?.alone && returnsWhole(db, context(db, taskId).project_id, all, rows, filter?.toPass)) {
    if (reason === "signal_cleared") markCleared();
    return 0;
  }
  // A card that would resume without a free project slot stays paused until ordinary admission (a manual resume is remembered by its caller).
  const judged = host?.judged?.get(taskId);
  const hold = !rows.some(row => row.applied && row.signal !== "held") ? null : judged ? judged.hold : resumeHold(db, taskId, rows.map(row => row.id), reason, host);
  if (hold) {
    // The signal is gone but the card waits for a slot: it is in line for one from now.
    if (reason === "signal_cleared" || reason === "mode_change") markCleared();
    if (!hold.unproven) logSlotWait(db, taskId, reason);
    if (reason !== "resume") noteResume(db, taskId, hold);
    return 0;
  }
  // One trail entry for one return: a takeover that was held and now goes through is written once, by the return, not again as a resume.
  const returned = rows.some(row => row.applied && row.signal !== "held") && noteReturned(db, taskId, rows.map(row => row.id), reason, actor, note);
  const task = context(db, taskId);
  const at = new Date().toISOString();
  const leaves = reason === "status_change" || reason === "replaced";
  // Read while the pause rows and the request still say why the card waited.
  const back = leaves ? null : judged ? judged.back : returnedFrom(db, taskId, task.project_id, rows, host);
  // A resume into a free slot has no line to come from and takes a new slot all the same; a background pause may have kept it. The count is read only where the line does not
  // already say so. `noteReturned` has written the ends that bypass admission.
  if (!returned && !leaves && rows.some(row => row.applied && row.signal !== "held")) {
    const kept = rows.some(row => row.signal === "background");
    noteResume(db, taskId, null, (!kept && back !== null) || ((kept || !judged) && slotAfter(db, taskId, task.project_id, rows, {}, host)));
  }
  const threads = db.prepare<[string, string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id=? AND thread_id<>? AND live_status NOT IN ('completed','failed')").all(taskId, actor).map(row => row.thread_id);
  for (const row of rows) {
    const { reason: why, actor: by } = filter?.each?.get(row.id) ?? { reason, actor };
    db.prepare<[string]>("DELETE FROM task_pauses WHERE id=?").run(row.id);
    // Kept for good: `pause_log` is cleaned after 90 days. A pause that was only logged held nothing.
    if (row.applied) db.prepare<[string, string, string, string]>("INSERT INTO task_pause_spans(task_id,reason,started_at,ended_at) VALUES (?,?,?,?)").run(taskId, pauseReason(row.signal, row.reason), row.started_at, at);
    if (row.signal === "background" && why !== "signal_cleared" && why !== "mode_change") {
      const release = why === "turn_started" || why === "status_change" ? "idle" : "cleared";
      db.prepare<[string, string, string]>("INSERT INTO pause_latches(task_id, thread_id, release_on) VALUES (?, ?, ?) ON CONFLICT(task_id, thread_id) DO UPDATE SET release_on=excluded.release_on").run(taskId, row.thread_id, release);
    }
    const previous = why === "takeover" ? JSON.stringify([...new Set([...threads, row.thread_id])].filter(id => id !== by)) : null;
    db.prepare<(string | number | null)[]>("INSERT INTO pause_log(project_id,task_id,task_key,at,event,source,signal,end_reason,thread_id,previous_threads,arm,applied,until,detail,signal_thread_id,pause_started_at,coverage_started_at) VALUES (?,?,?,?,'end',?,?,?,?,?,?,?,?,?,?,?,?)")
      // A manual end row describes its whole pause, so the report never needs the (prunable) start row.
      .run(task.project_id, taskId, task.key, at, row.source, row.signal, why, by, previous, "auto", row.applied, row.until, row.reason, row.thread_id, row.signal === "manual" ? row.started_at : null, row.signal === "manual" ? coverageOf(db, row) : null);
    // An automatic end is traced by its pause_log row only: a comment per turn grew a card past the export size limit.
    // A recorded event is the cause, also when a turn ended the pause before the return pass did.
    const happened = row.signal === "manual" && row.cleared_at != null && (why === "signal_cleared" || why === "turn_started");
    if (row.applied && row.source !== "auto") comment(db, taskId, happened ? `Resumed: the awaited event happened (pause: ${row.reason})` : resumedBody(why, by, row.reason), at);
  }
  if (!db.prepare<[string]>("SELECT 1 FROM task_pauses WHERE task_id=? AND signal IN ('manual','background') LIMIT 1").get(taskId)) endReturnWaits(db, taskId, task, reason, actor, back !== null);
  if (back) recordReturn(db, task.project_id, taskId, back, at);
  touchAttention(db, [taskId]);
  return rows.length;
}
/** A manual pause that names an event: the card holds no slot while it waits, and a PR message does not end it. */
export const waitsForEvent = (row: Pick<PauseRow, "signal" | "wait_pr" | "wait_task_id">): boolean => row.signal === "manual" && Boolean(row.wait_pr || row.wait_task_id);
export function startSignalPause(db: Database, taskId: string, signal: "background" | "held" | "owner_question", threadId: string, reason: string, applied: boolean): string {
  const task = context(db, taskId);
  const at = new Date().toISOString();
  if (applied && signal === "owner_question") forgetReturn(db, taskId);
  const until = signal === "background" ? new Date(Date.parse(at) + MAX_PAUSE_MS).toISOString() : null;
  const id = randomUUID();
  db.prepare<(string | number | null)[]>("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied) VALUES (?,?,'auto',?,?,?,?,?,?)")
    .run(id, taskId, signal, threadId, reason, at, until, applied ? 1 : 0);
  db.prepare<(string | number | null)[]>("INSERT INTO pause_log(project_id,task_id,task_key,at,event,source,signal,thread_id,arm,applied,until,detail,signal_thread_id) VALUES (?,?,?,?,'start','auto',?,?,?,?,?,?,?)")
    .run(task.project_id, taskId, task.key, at, signal, threadId, "auto", applied ? 1 : 0, until, reason, threadId);
  touchAttention(db, [taskId]);
  return id;
}
/** `authorize` runs first inside the write transaction and names who the change is recorded as (the owner without it). */
export function setPauseMode(db: Database, projectId: string, mode: "off" | "on", authorize?: () => string): void {
  db.transaction(() => {
    const actor = authorize?.() ?? "owner";
    const previous = db.prepare<[string], { mode: string }>("SELECT mode FROM pause_modes WHERE project_id=?").get(projectId)?.mode ?? "off";
    if (previous === mode) return;
    const ids = db.prepare<[string], { task_id: string }>("SELECT DISTINCT x.task_id FROM task_pauses x JOIN tasks t ON t.id=x.task_id WHERE t.project_id=? AND x.source='auto'").all(projectId);
    for (const { task_id } of ids) endPauses(db, task_id, "mode_change", actor, { autoOnly: true });
    db.prepare<[string]>("DELETE FROM pause_latches WHERE task_id IN (SELECT id FROM tasks WHERE project_id=?)").run(projectId);
    const at = new Date().toISOString();
    db.prepare<[string, string, string]>("INSERT INTO pause_modes(project_id,mode,changed_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET mode=excluded.mode,changed_at=excluded.changed_at").run(projectId, mode, at);
    transitionExecutors(db, projectId);
    db.prepare<[string, string, string]>("INSERT INTO pause_log(project_id,at,event,detail) VALUES (?,?,'mode',?)").run(projectId, at, JSON.stringify({ previous, mode, ...(actor === "owner" ? {} : { actor }) }));
  })();
  notifyAttentionChanged(projectId);
}
/** Inside the transaction that ends a manual pause by expiry: the one durable row that says a notice is owed. A second expiry pass changes nothing. */
export function recordExpiredManualPause(db: Database, pause: PauseRow, expiredAt: string): void {
  const task = db.prepare<[string], { project_id: string; key: string }>("SELECT t.project_id, p.prefix || '-' || t.number AS key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(pause.task_id);
  if (!task || pause.signal !== "manual" || !pause.until) return;
  db.prepare<string[]>("INSERT OR IGNORE INTO pause_expiry_notices(pause_id,project_id,task_id,task_key,setter,reason,started_at,until,expired_at,state) VALUES (?,?,?,?,?,?,?,?,?,'pending')")
    .run(pause.id, task.project_id, pause.task_id, task.key, pause.thread_id, pause.reason, pause.started_at, pause.until, expiredAt);
}
/** A `resume`, asked now or remembered. A manual pause already past its deadline ends by expiry too, so the notice it owes is written with it. Call inside a transaction and drain the notices after the commit. */
export function resumePauses(db: Database, taskId: string, actor: string, now: string, host?: { facts?: WorkFacts; verified?: boolean }): number {
  const overdue = db.prepare<[string, string], PauseRow>("SELECT * FROM task_pauses WHERE task_id=? AND signal='manual' AND until<=? AND cleared_at IS NULL").all(taskId, now);
  const ended = endPauses(db, taskId, "resume", actor, undefined, undefined, host);
  if (ended) for (const row of overdue) recordExpiredManualPause(db, row, now);
  return ended;
}
/** Ends the pauses whose deadline has passed (the sweep's rule), recording the notice a manual one owes. Call inside a transaction; `only` limits it to one card and some signals. */
export function expireDuePauses(db: Database, now: string, only?: { taskId: string; signals: readonly string[] }, host?: (projectId: string) => { facts?: WorkFacts; verified?: boolean } | undefined, toPass?: boolean): void {
  // A manual pause with a recorded event is not expired: the event came first, and the return pass ends it.
  for (const row of db.prepare<[string], PauseRow>("SELECT * FROM task_pauses WHERE signal IN ('manual','background') AND until<=? AND NOT (signal='manual' AND cleared_at IS NOT NULL)").all(now)) {
    if (only && (row.task_id !== only.taskId || !only.signals.includes(row.signal))) continue;
    // A caller that expires only the manual pause leaves the background one to run on, so there is nothing to wait for.
    const alone = only !== undefined && !only.signals.includes("background");
    if (endPauses(db, row.task_id, "expired", "system", { signal: row.signal, threadId: row.thread_id, alone, ...(toPass ? { toPass } : {}) }, undefined, host?.(context(db, row.task_id).project_id)) && row.signal === "manual") recordExpiredManualPause(db, row, now);
  }
}

/** The first instant a pause cannot end at: ISO strings of later dates stop sorting as text (`+010000-…`). */
const END_BOUND_MS = Date.UTC(10000, 0, 1);
/** Manual pauses within this gap of each other count as one continuous coverage. */
export const COVERAGE_GAP_MS = 5 * 60_000;
/** A manual pause as the coverage rules see it; `coverage` is null where it was never stored. */
export type PauseSpan = { start: number; end: number; coverage: number | null };
const time = (value: string | null | undefined) => (value ? Date.parse(value) : undefined);
/**
 * The ended manual pauses of a card (or of every card of a project) from the pause log, by card and in order of their start. An end row of
 * the current format describes its whole pause; an older one is paired with its start row (a pause whose start row was pruned cannot be
 * placed). A pause counts until its deadline at the latest, however late it was ended.
 */
export function endedManualSpans(db: Database, filter: { taskId: string } | { projectId: string }): Map<string, PauseSpan[]> {
  const rows = db.prepare<[string], { task_id: string; event: string; at: string; until: string | null; coverage_started_at: string | null; pause_started_at: string | null }>(`SELECT task_id,event,at,until,coverage_started_at,pause_started_at FROM pause_log WHERE ${"taskId" in filter ? "task_id" : "project_id"}=? AND signal='manual' AND event IN ('start','end') AND task_id IS NOT NULL ORDER BY id`).all("taskId" in filter ? filter.taskId : filter.projectId);
  const open = new Map<string, { at: number; coverage: number | null }>();
  const spans = new Map<string, PauseSpan[]>();
  for (const row of rows) {
    if (row.event === "start") { open.set(row.task_id, { at: Date.parse(row.at), coverage: time(row.coverage_started_at) ?? null }); continue; }
    const started = open.get(row.task_id);
    open.delete(row.task_id);
    const start = time(row.pause_started_at) ?? started?.at;
    if (start === undefined || !Number.isFinite(start)) continue;
    (spans.get(row.task_id) ?? spans.set(row.task_id, []).get(row.task_id)!).push({ start, end: Math.min(Date.parse(row.at), time(row.until) ?? Infinity), coverage: time(row.coverage_started_at) ?? started?.coverage ?? null });
  }
  for (const list of spans.values()) list.sort((a, b) => a.start - b.start);
  return spans;
}
/** Fills the missing coverage the v1 way, in place: a pause starting at most five minutes after the previous one ended continues its coverage. `spans` is sorted by start. */
export function fillCoverage(spans: PauseSpan[]): void {
  let previous: { end: number; coverage: number } | undefined;
  for (const span of spans) {
    span.coverage ??= previous && span.start - previous.end <= COVERAGE_GAP_MS ? previous.coverage : span.start;
    previous = { end: span.end, coverage: span.coverage };
  }
}
/** The coverage start of a manual pause: its stored value, or, for one that was already running when the column was added, the chain rebuilt from the older log rows. */
export function coverageOf(db: Database, pause: Pick<PauseRow, "task_id" | "started_at" | "coverage_started_at">): string {
  if (pause.coverage_started_at) return pause.coverage_started_at;
  const start = Date.parse(pause.started_at);
  const spans = (endedManualSpans(db, { taskId: pause.task_id }).get(pause.task_id) ?? []).filter(span => span.start < start);
  const own: PauseSpan = { start, end: start, coverage: null };
  spans.push(own);
  fillCoverage(spans);
  return new Date(own.coverage!).toISOString();
}
/** Where a new manual pause's coverage starts if it continues an earlier one: the pause it replaces, or the last one if it ended at most five minutes ago. */
function inheritedCoverage(db: Database, taskId: string, nowMs: number): string | null {
  // Only a pause still running here: one past its deadline was expired first, and a gap is counted from that deadline.
  const current = db.prepare<[string], PauseRow>("SELECT * FROM task_pauses WHERE task_id=? AND signal='manual'").get(taskId);
  if (current) return coverageOf(db, current);
  const spans = endedManualSpans(db, { taskId }).get(taskId) ?? [];
  const last = spans.at(-1);
  if (!last || nowMs - last.end > COVERAGE_GAP_MS) return null;
  fillCoverage(spans);
  return new Date(last.coverage!).toISOString();
}
/** What a new manual pause waits for, at most one of the two; `keep` takes over the event of the pause it replaces (Extend). */
export interface PauseWait { untilMerged?: string; untilDone?: string; keep?: boolean }
type EventColumns = Pick<PauseRow, "wait_pr" | "wait_task_id" | "cleared_at">;
/** The event of a new pause, checked against what is stored now, and the line its reason gets. */
function eventOf(db: Database, projectId: string, wait: PauseWait): EventColumns & { line: string } {
  if (wait.untilMerged && wait.untilDone) throw new Error("Name one event: a PR to merge or a card to be Done");
  if (wait.untilDone) {
    const awaited = context(db, wait.untilDone);
    if (db.prepare<[string]>(`SELECT 1 FROM tasks w WHERE w.id=? AND ${isDoneIn("w")}`).get(wait.untilDone)) throw new Error(`${awaited.key} is already Done: the awaited event has happened`);
    return { wait_task_id: wait.untilDone, line: `waits for ${taskMarkdownLink(awaited.key)} to be Done` };
  }
  const address = parsePrUrl(wait.untilMerged!);
  const name = `${address.repository}#${address.number}`;
  const data = createGitSyncStore(db), config = data.config(projectId);
  // Nothing would ever read the PR.
  if (!config.enabled) throw new Error("Git/PR sync is disabled for this project, so a merge would never be seen");
  if (!config.repositories.includes(address.repository)) throw new Error(`Add ${address.repository} to the project's Git/PR sync settings first: a merge would never be seen`);
  if (data.snapshot(projectId, address).snapshot?.state === "merged") throw new Error(`${name} is already merged: the awaited event has happened`);
  return { wait_pr: prIdentity(address), line: `waits for [${name}](https://github.com/${address.repository}/pull/${address.number}) to merge` };
}
export function startManualPause(db: Database, taskId: string, reason: string, durationMs: number, actor: string, verifiedThread?: string, wait: PauseWait = {}): PauseRow {
  const clean = reason.trim();
  if (!clean || clean.length > 300) throw new Error("Pause reason must contain 1–300 characters");
  if (!Number.isInteger(durationMs) || durationMs < 60_000) throw new Error("Pause duration must be at least 1 minute");
  // The one remaining upper bound is technical: the end must be a date with a four-digit year.
  if (!(Date.now() + durationMs < END_BOUND_MS)) throw new Error("Pause duration is too long: it must end before the year 10000");
  return db.transaction(() => {
    const task = context(db, taskId);
    const state = db.prepare<[string], { status: string; archived_at: string | null; statuses: string | null; workflow_policy: string | null }>("SELECT t.status,t.archived_at,p.statuses,p.workflow_policy FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?").get(taskId)!;
    if (state.archived_at || isClosedStatus({ workflowPolicy: state.workflow_policy ? JSON.parse(state.workflow_policy) : null }, state.status)) throw new Error("Cannot pause a closed or archived card");
    db.prepare<[string]>("DELETE FROM task_pause_resume_requests WHERE task_id=?").run(taskId);
    const at = new Date().toISOString();
    if (!(Date.parse(at) + durationMs < END_BOUND_MS)) throw new Error("Pause duration is too long: it must end before the year 10000");
    let event: EventColumns = {};
    let stated = clean;
    if (wait.untilMerged || wait.untilDone) {
      const { line, ...columns } = eventOf(db, task.project_id, wait);
      event = columns;
      stated = `${clean}; ${line}`;
      if (stated.length > 300) throw new Error("Pause reason with its awaited event must fit in 300 characters: shorten the reason");
    } else if (wait.keep) {
      // Read before the replaced row goes; its reason names the event already.
      event = db.prepare<[string], EventColumns>("SELECT wait_pr,wait_task_id,cleared_at FROM task_pauses WHERE task_id=? AND signal='manual'").get(taskId) ?? {};
    }
    // A pause already past its deadline expired (and owes its notice) before this one is set, not when the sweep gets to it.
    expireDuePauses(db, at, { taskId, signals: ["manual"] });
    const inherited = inheritedCoverage(db, taskId, Date.parse(at));
    endPauses(db, taskId, "replaced", actor);
    forgetReturn(db, taskId);
    const until = new Date(Date.parse(at) + durationMs).toISOString();
    const row: PauseRow = { id: randomUUID(), task_id: taskId, source: "manual", signal: "manual", thread_id: actor, reason: stated, started_at: at, until, applied: 1, coverage_started_at: inherited ?? at, wait_pr: event.wait_pr ?? null, wait_task_id: event.wait_task_id ?? null, cleared_at: event.cleared_at ?? null };
    db.prepare<(string | number | null)[]>("INSERT INTO task_pauses(id,task_id,source,signal,thread_id,reason,started_at,until,applied,coverage_started_at,wait_pr,wait_task_id,cleared_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(row.id, taskId, row.source, row.signal, row.thread_id, row.reason, row.started_at, row.until, row.applied, row.coverage_started_at!, row.wait_pr!, row.wait_task_id!, row.cleared_at!);
    db.prepare<(string | number | null)[]>("INSERT INTO pause_log(project_id,task_id,task_key,at,event,source,signal,thread_id,arm,applied,until,detail,coverage_started_at) VALUES (?,?,?,?,'start','manual','manual',?,?,1,?,?,?)").run(task.project_id, taskId, task.key, at, actor, "auto", until, stated, row.coverage_started_at!);
    comment(db, taskId, `Paused by ${actor}: ${stated}, until ${until}`, at);
    // The manager's pause answers a report as its decision does: the report leaves the card, the Current state stays.
    // `actor` is what the caller says and only attributes the pause; the report is dropped on the server's own caller.
    if (verifiedThread && verifiedThread === managerOf(db, task.project_id)) db.prepare<[string]>("UPDATE tasks SET pending_report_id=NULL WHERE id=?").run(taskId);
    touchAttention(db, [taskId]);
    return row;
  })();
}
