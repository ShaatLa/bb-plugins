import { createUlid } from "../db/store";
import { createOnceNotices, type NoticeRow } from "../notices/once";
import { isClosedStatus } from "../shared/workflow-policy";
import { zoneOf } from "../queue/store";
import { holderChecks } from "./fulfillment";
import { boundPlannerOf, declareVerdict, isEnabled, now, openRound, participantsOf, roleChoice, roleRow, scopeEpoch, type Database } from "./store";

/**
 * One queued message to the session whose step is missing (never steer, never repeated): the row is the dedup record, its key names the round, role, step
 * and assigned session. A reminder waits its delay in `next_at`; one resolved or superseded before it is due is canceled, never sent.
 */
type Row = NoticeRow & { notice_id: string; kind: string; ref: string; text: string; created_at: string };
type Ref = { roundId?: string; role?: string; revision?: number; scopeEpoch?: number; holders?: string };

export const REMINDERS = ["declare", "lead_proposal", "planner_proposal", "setup", "mismatch", "v2_redeclare", "holder_variant"];

/**
 * Whether a reminder no longer applies, read from the card's facts now: staffing is off, the card is closed or archived, the step was taken, the
 * round ended, or the recipient no longer owns the step (a new lead, a new planner, a planner bound after all). A declaration also ends when its approval
 * is no longer the current one after staffing was turned on. Only the reminders go stale; a notice about an outcome that happened (a refusal, an
 * emergency start, an unknown outcome) is a one-time report and stays. The manager is never a fallback owner of a lead step; the old setup notice
 * to the manager is dropped (the Staffing tab shows a missing planner).
 */
export function staleNotice(db: Database, row: Pick<Row, "kind" | "ref" | "task_id" | "recipient">): boolean {
  if (!REMINDERS.includes(row.kind)) return false;
  const task = db.prepare<[string], { project_id: string; status: string; archived_at: string | null }>("SELECT project_id, status, archived_at FROM tasks WHERE id=?").get(row.task_id);
  if (!task || task.archived_at || !isEnabled(db, task.project_id) || isClosedStatus(zoneOf(db, task.project_id), task.status)) return true;
  const ref = JSON.parse(row.ref) as Ref;
  const p = participantsOf(db, row.task_id, task.project_id);
  const round = openRound(db, row.task_id);
  if (row.kind === "declare") return scopeEpoch(db, row.task_id) !== ref.scopeEpoch || Boolean(round && round.scope_epoch === ref.scopeEpoch) || row.recipient !== p.lead || declareVerdict(db, row.task_id, task.project_id) !== "ok";
  if (row.kind === "v2_redeclare") return Boolean(round) || row.recipient !== p.lead;
  if (row.kind === "setup") return true;
  if (!round || round.id !== ref.roundId) return true;
  const role = roleRow(db, round.id, ref.role ?? "");
  if (row.kind === "holder_variant") {
    // Void once the role is no longer agreed at this revision, the holders left or changed, or the recipient is no longer the lead.
    if (!role || role.state !== "agreed" || role.revision !== ref.revision || row.recipient !== p.lead) return true;
    return holderChecks(db, row.task_id, role).filter((check) => check.verdict !== "match").map((check) => check.threadId).join(",") !== ref.holders;
  }
  if (!role || role.state !== "waiting") return true;
  if (row.kind === "lead_proposal") return roleChoice(role, "lead") !== null || row.recipient !== p.lead;
  if (row.kind === "planner_proposal") return roleChoice(role, "planner") !== null || row.recipient !== boundPlannerOf(round, p);
  return role.revision !== ref.revision || row.recipient !== p.lead;
}

export const drainStaffingNotices = createOnceNotices<Row>({
  table: "staffing_notices", key: "notice_id", order: "created_at", label: "Staffing notice", direct: true,
  marker: (row) => `<!-- work-board-staffing-notice:${row.notice_id} -->`,
  text: (_db, row) => row.text,
  stale: (db, row) => staleNotice(db, row),
  // Asking for a guard makes the delivery re-check `stale` right before the send, so a reassignment during the host's preflight withholds the message.
  ready: async () => () => true,
});

const CONSUMED = ["sending", "sent", "unknown", "unknown_on_card", "on_card"];
const UNSENT = ["pending", "failed_on_card"];

/**
 * Where a notice identity stands. The key names the card, scope and step, never the recipient; rows written before that ended with the recipient, so
 * every key that starts with `legacy` is the same identity. `consumed`: a delivery was made, is under way or may have happened, and a change of lead
 * or manager does not send it again. `waiting`: an unsent row already addresses this recipient.
 */
export function noticeStatus(db: Database, key: string, recipient: string, legacy = `${key}:`): "consumed" | "waiting" | "none" {
  const rows = db.prepare<[string, number, string], { state: string; dedup_key: string; recipient: string | null }>("SELECT state, dedup_key, recipient FROM staffing_notices WHERE dedup_key=? OR substr(dedup_key, 1, ?)=?").all(key, legacy.length, legacy);
  if (rows.some((row) => CONSUMED.includes(row.state))) return "consumed";
  return rows.some((row) => UNSENT.includes(row.state) && row.recipient === recipient) ? "waiting" : "none";
}

/**
 * Queues the notice once per identity; returns whether this call queued something. A delivered or uncertain identity is never queued again. An unsent
 * one whose rightful recipient changed is retargeted (a canceled reminder, with a new wait, when the step is owed again).
 */
export function queueNotice(db: Database, input: { projectId: string; taskId: string; taskKey: string; kind: string; ref: Ref; dedupKey: string; legacyKey?: string; recipient: string; text: string; delayMs?: number }): boolean {
  const status = noticeStatus(db, input.dedupKey, input.recipient, input.legacyKey);
  if (status !== "none") return false;
  const at = now();
  const next = input.delayMs ? new Date(Date.now() + input.delayMs).toISOString() : null;
  const legacy = input.legacyKey ?? `${input.dedupKey}:`;
  // An older unsent row addressed to another recipient is replaced by this identity.
  db.prepare<[string, number, string, string]>("UPDATE staffing_notices SET state='canceled', next_at=NULL WHERE state IN ('pending','failed_on_card') AND dedup_key<>? AND substr(dedup_key, 1, ?)=? AND task_id=?").run(input.dedupKey, legacy.length, legacy, input.taskId);
  const exact = db.prepare<[string], { state: string }>("SELECT state FROM staffing_notices WHERE dedup_key=?").get(input.dedupKey);
  let queued = false;
  if (!exact) queued = db.prepare(`INSERT INTO staffing_notices(notice_id, project_id, task_id, task_key, setter, kind, ref, text, dedup_key, recipient, next_at, created_at)
    VALUES (?, ?, ?, ?, 'Work Board', ?, ?, ?, ?, ?, ?, ?)`).run(createUlid(), input.projectId, input.taskId, input.taskKey, input.kind, JSON.stringify(input.ref), input.text, input.dedupKey, input.recipient, next, at).changes > 0;
  else if (UNSENT.includes(exact.state) || (exact.state === "canceled" && input.delayMs !== undefined))
    queued = db.prepare<[string, string, string | null, string]>("UPDATE staffing_notices SET state='pending', recipient=?, text=?, attempts=0, last_error=NULL, cursor=NULL, next_at=? WHERE dedup_key=?").run(input.recipient, input.text, next, input.dedupKey).changes > 0;
  if (queued) recordDecision(db, { projectId: input.projectId, taskId: input.taskId, kind: input.kind, role: input.ref.role ?? "", identity: input.dedupKey, reason: "queued" });
  return queued;
}

export type Decision = { projectId: string; taskId: string; kind: string; role: string; identity: string; reason: string };
/**
 * The current diagnostic of one card, reminder kind and role: a write only when the identity or the reason changed, so a repeated sweep over an unchanged
 * condition writes nothing. Returns whether it changed.
 */
export function recordDecision(db: Database, d: Decision): boolean {
  const have = db.prepare<[string, string, string], { identity: string; reason: string }>("SELECT identity, reason FROM staffing_reminder_decisions WHERE task_id=? AND kind=? AND role=?").get(d.taskId, d.kind, d.role);
  if (have?.identity === d.identity && have.reason === d.reason) return false;
  db.prepare<[string, string, string, string, string, string, string]>(`INSERT INTO staffing_reminder_decisions(task_id, kind, role, project_id, identity, reason, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, kind, role) DO UPDATE SET project_id=excluded.project_id, identity=excluded.identity, reason=excluded.reason, decided_at=excluded.decided_at`).run(d.taskId, d.kind, d.role, d.projectId, d.identity, d.reason, now());
  return true;
}

const DELIVERY_REASON: Record<string, string> = { sending: "sending", sent: "sent", unknown: "ambiguous", unknown_on_card: "ambiguous", failed_on_card: "failed", on_card: "no_live_thread" };
/**
 * Carries each delivery's progress into the diagnostic of its identity: sent, ambiguous or failed. A pending or canceled row only moves a diagnostic that
 * still reports an earlier delivery step, so it never overwrites a suppression the reminder pass wrote.
 */
export function syncDeliveryDecisions(db: Database): void {
  const rows = db.prepare<[], { state: string; task_id: string; kind: string; dedup_key: string; role: string; reason: string }>(`SELECT n.state, n.task_id, n.kind, n.dedup_key, d.role, d.reason FROM staffing_notices n
    JOIN staffing_reminder_decisions d ON d.task_id=n.task_id AND d.kind=n.kind AND d.identity=n.dedup_key`).all();
  for (const row of rows) {
    const want = DELIVERY_REASON[row.state] ?? (["queued", "sending", "canceled"].includes(row.reason) ? (row.state === "canceled" ? "canceled" : "queued") : undefined);
    if (want && want !== row.reason) db.prepare<[string, string, string, string, string]>("UPDATE staffing_reminder_decisions SET reason=?, decided_at=? WHERE task_id=? AND kind=? AND role=?").run(want, now(), row.task_id, row.kind, row.role);
  }
}

/** Cancels every unsent notice whose step has since been taken, so nothing stale waits for its turn. */
export function cancelStaleNotices(db: Database): number {
  const rows = db.prepare<[], Row>("SELECT * FROM staffing_notices WHERE state IN ('pending','failed_on_card')").all();
  let canceled = 0;
  for (const row of rows) if (staleNotice(db, row)) { db.prepare<[string]>("UPDATE staffing_notices SET state='canceled', next_at=NULL WHERE notice_id=?").run(row.notice_id); canceled++; }
  return canceled;
}
