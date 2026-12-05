import { createUlid } from "../db/store";
import { createOnceNotices, type NoticeRow } from "../notices/once";
import { isClosedStatus } from "../shared/workflow-policy";
import { zoneOf } from "../queue/store";
import { boundPlannerOf, isEnabled, leadOwner, openRound, participantsOf, roleRow, scopeEpoch, type Database } from "./store";

/**
 * One queued message to the session whose step is missing (never steer, never repeated): the row is the dedup record, its key names the round, role, step
 * and assigned session. A reminder waits its delay in `next_at`; one resolved or superseded before it is due is canceled, never sent.
 */
type Row = NoticeRow & { notice_id: string; kind: string; ref: string; text: string; created_at: string };
type Ref = { roundId?: string; role?: string; revision?: number; scopeEpoch?: number };

const REMINDERS = ["declare", "lead_proposal", "planner_proposal", "setup", "mismatch"];

/**
 * Whether a reminder no longer applies, read from the card's facts now: staffing is off, the card is closed or archived, the step was taken, the
 * round ended, or the recipient no longer owns the step (a new lead, a new planner, a planner bound after all). Only the five reminders go stale;
 * a notice about an outcome that happened (a refusal, an emergency start, an unknown outcome) is a one-time report and stays.
 */
export function staleNotice(db: Database, row: Pick<Row, "kind" | "ref" | "task_id" | "recipient">): boolean {
  if (!REMINDERS.includes(row.kind)) return false;
  const task = db.prepare<[string], { project_id: string; status: string; archived_at: string | null }>("SELECT project_id, status, archived_at FROM tasks WHERE id=?").get(row.task_id);
  if (!task || task.archived_at || !isEnabled(db, task.project_id) || isClosedStatus(zoneOf(db, task.project_id), task.status)) return true;
  const ref = JSON.parse(row.ref) as Ref;
  const p = participantsOf(db, row.task_id, task.project_id);
  const round = openRound(db, row.task_id);
  if (row.kind === "declare") return scopeEpoch(db, row.task_id) !== ref.scopeEpoch || Boolean(round && round.scope_epoch === ref.scopeEpoch) || row.recipient !== leadOwner(p);
  if (!round || round.id !== ref.roundId) return true;
  const role = roleRow(db, round.id, ref.role ?? "");
  if (!role || role.state !== "waiting") return true;
  if (row.kind === "lead_proposal") return role.lead_profile !== null || row.recipient !== leadOwner(p);
  if (row.kind === "planner_proposal") return role.planner_profile !== null || row.recipient !== boundPlannerOf(round, p);
  // The manager's setup notice means "no planner can be bound": it ends when one can, or when the manager is someone else.
  if (row.kind === "setup") return role.planner_profile !== null || boundPlannerOf(round, p) !== null || row.recipient !== p.manager;
  return role.revision !== ref.revision || row.recipient !== leadOwner(p);
}

export const drainStaffingNotices = createOnceNotices<Row>({
  table: "staffing_notices", key: "notice_id", order: "created_at", label: "Staffing notice", direct: true,
  marker: (row) => `<!-- work-board-staffing-notice:${row.notice_id} -->`,
  text: (_db, row) => row.text,
  stale: (db, row) => staleNotice(db, row),
  // Asking for a guard makes the delivery re-check `stale` right before the send, so a reassignment during the host's preflight withholds the message.
  ready: async () => () => true,
});

/** Inserts the notice once per dedup key; returns whether this call created it. */
export function queueNotice(db: Database, input: { projectId: string; taskId: string; taskKey: string; kind: string; ref: Ref; dedupKey: string; recipient: string; text: string; delayMs?: number }): boolean {
  const at = new Date().toISOString();
  const created = db.prepare(`INSERT OR IGNORE INTO staffing_notices(notice_id, project_id, task_id, task_key, setter, kind, ref, text, dedup_key, recipient, next_at, created_at)
    VALUES (?, ?, ?, ?, 'Work Board', ?, ?, ?, ?, ?, ?, ?)`).run(createUlid(), input.projectId, input.taskId, input.taskKey, input.kind, JSON.stringify(input.ref), input.text, input.dedupKey, input.recipient,
    input.delayMs ? new Date(Date.now() + input.delayMs).toISOString() : null, at).changes > 0;
  if (created) return true;
  // A reminder canceled because its recipient stopped owning the step comes back, with a new wait, if the same session owns it again.
  return input.delayMs !== undefined && db.prepare<[string, string]>("UPDATE staffing_notices SET state='pending', attempts=0, last_error=NULL, cursor=NULL, next_at=? WHERE dedup_key=? AND state='canceled'")
    .run(new Date(Date.now() + input.delayMs).toISOString(), input.dedupKey).changes > 0;
}

/** Cancels every unsent notice whose step has since been taken, so nothing stale waits for its turn. */
export function cancelStaleNotices(db: Database): number {
  const rows = db.prepare<[], Row>("SELECT * FROM staffing_notices WHERE state IN ('pending','failed_on_card')").all();
  let canceled = 0;
  for (const row of rows) if (staleNotice(db, row)) { db.prepare<[string]>("UPDATE staffing_notices SET state='canceled', next_at=NULL WHERE notice_id=?").run(row.notice_id); canceled++; }
  return canceled;
}
