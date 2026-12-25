import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { assertNoSecrets } from "../shared/secret-guard";
import { isClosedStatus } from "../shared/workflow-policy";
import { resolveRoles } from "../shared/status-roles";
import { criticalHold } from "../triage/store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const PLAN_EXEMPTION_REASON_MAX_BYTES = 512;

/** What a card keeps while it is recorded as using the fast path: why, who recorded it and when. */
export type PlanExemptionRecord = { reason: string; byThreadId: string; at: string };
/** The record as a read shows it; `active` says whether it exempts the card now (see `planExemptionActive`). */
export type PlanExemptionView = PlanExemptionRecord & { active: boolean };

/** The card's one current lead: the exact non-historical lead slot, or null. A former lead and a retired one hold nothing. */
export const activeLeadOf = (db: Database, taskId: string): string | null =>
  db.prepare<[string], { thread_id: string }>("SELECT thread_id FROM task_threads WHERE task_id = ? AND role = 'lead' AND historical_lead = 0").get(taskId)?.thread_id ?? null;

/** The reason a person gave: trimmed, one line, at most 512 UTF-8 bytes, and free of secrets (nothing is echoed back on refusal). */
export function normalizeExemptionReason(value: unknown, subject = "plan exemption"): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`A ${subject} needs a reason`);
  const reason = value.trim();
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(reason)) throw new Error(`The ${subject} reason must be one line of plain text`);
  if (Buffer.byteLength(reason, "utf8") > PLAN_EXEMPTION_REASON_MAX_BYTES) throw new Error(`The ${subject} reason is at most ${PLAN_EXEMPTION_REASON_MAX_BYTES} bytes`);
  assertNoSecrets(reason, `${subject} reason`);
  return reason;
}

export const isSafeExemptionRecord = (value: PlanExemptionRecord): boolean => {
  try { return normalizeExemptionReason(value.reason) === value.reason && /^thr_[A-Za-z0-9_-]+$/.test(value.byThreadId) && !Number.isNaN(Date.parse(value.at)); } catch { return false; }
};

type Row = { task_id: string; reason: string; by_thread_id: string; at: string };
const toRecord = (row: Row): PlanExemptionRecord => ({ reason: row.reason, byThreadId: row.by_thread_id, at: row.at });

export function readExemption(db: Database, taskId: string): PlanExemptionRecord | null {
  const row = db.prepare<[string], Row>("SELECT * FROM task_plan_exemptions WHERE task_id = ?").get(taskId);
  return row ? toRecord(row) : null;
}

export function writeExemption(db: Database, taskId: string, record: PlanExemptionRecord): void {
  db.prepare<[string, string, string, string]>("INSERT INTO task_plan_exemptions (task_id, reason, by_thread_id, at) VALUES (?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET reason=excluded.reason, by_thread_id=excluded.by_thread_id, at=excluded.at")
    .run(taskId, record.reason, record.byThreadId, record.at);
}

/** Delete the record; returns it, or null when the card had none. The caller writes the history entry in the same transaction. */
export function removeExemption(db: Database, taskId: string): PlanExemptionRecord | null {
  const before = readExemption(db, taskId);
  if (before) db.prepare<[string]>("DELETE FROM task_plan_exemptions WHERE task_id = ?").run(taskId);
  return before;
}

type ProjectLike = Parameters<typeof resolveRoles>[0] & { planExemptionPolicy?: string | null };
type TaskLike = { id: string; type: string; status: string; archivedAt?: string | null };

export const hasPlan = (db: Database, taskId: string): boolean => db.prepare<[string]>("SELECT 1 FROM task_plans WHERE task_id = ?").get(taskId) !== undefined;

/**
 * The one test of whether a recorded exemption acts now: the project's policy is not off, and the same card is open (not archived, not closed),
 * not an epic, not triaged as critical and has no saved plan. No other flag is defined.
 */
export function planExemptionActive(db: Database, task: TaskLike, project: ProjectLike): boolean {
  if ((project.planExemptionPolicy ?? "off") === "off" || task.type === "epic" || task.archivedAt || isClosedStatus(project, task.status)) return false;
  return readExemption(db, task.id) !== null && !hasPlan(db, task.id) && !criticalHold(db, task.id);
}

/** The views of the cards that have a record, in one read. */
export function exemptionViews(db: Database, tasks: readonly (TaskLike & { id: string; projectId: string })[], projectOf: (projectId: string) => ProjectLike | undefined): Map<string, PlanExemptionView> {
  const views = new Map<string, PlanExemptionView>();
  for (let from = 0; from < tasks.length; from += 500) {
    const chunk = tasks.slice(from, from + 500);
    const rows = db.prepare<string[], Row>(`SELECT * FROM task_plan_exemptions WHERE task_id IN (${chunk.map(() => "?").join(",")})`).all(...chunk.map((task) => task.id));
    const byId = new Map(chunk.map((task) => [task.id, task]));
    for (const row of rows) {
      const task = byId.get(row.task_id)!;
      const project = projectOf(task.projectId);
      views.set(row.task_id, { ...toRecord(row), active: project ? planExemptionActive(db, task, project) : false });
    }
  }
  return views;
}

/** The records of a project's cards, keyed by card; read once for a snapshot. */
export function exemptionRecordsForProject(db: Database, projectId: string): Map<string, PlanExemptionRecord> {
  const rows = db.prepare<[string], Row>("SELECT e.* FROM task_plan_exemptions e JOIN tasks t ON t.id = e.task_id WHERE t.project_id = ?").all(projectId);
  return new Map(rows.map((row) => [row.task_id, toRecord(row)]));
}
