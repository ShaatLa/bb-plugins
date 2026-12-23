/**
 * Triage routes: the manager sends an unstarted card to Fast Track or Planning. The record stays on the card; it acts only while the
 * project's `triage` setting is on. Both the setting and the record are local to this tracker and are not exported.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const TRIAGE_KEY = "triage";
export const TRIAGE_ROUTES = ["fast_track", "planning"] as const;
export type TriageRoute = (typeof TRIAGE_ROUTES)[number];
export type TriageRecord = { route: TriageRoute; critical: boolean; reason: string; byThreadId: string; at: string };

export const ROUTE_LABELS: Record<TriageRoute, string> = { fast_track: "Fast Track", planning: "Planning" };

export const triageEnabled = (db: Database, projectId: string): boolean =>
  db.prepare<[string], { triage_enabled: number }>("SELECT triage_enabled FROM projects WHERE id=?").get(projectId)?.triage_enabled === 1;

/** `authorize` spends the manager's authorization inside the write's own transaction. */
export function setTriageEnabled(db: Database, projectId: string, enabled: boolean, authorize?: () => string): void {
  db.transaction(() => {
    authorize?.();
    db.prepare<[number, string]>("UPDATE projects SET triage_enabled=? WHERE id=?").run(enabled ? 1 : 0, projectId);
  })();
}

/** The card's record while its project has triage on, or null. */
export function activeTriage(db: Database, taskId: string): TriageRecord | null {
  const row = db.prepare<[string], { route: TriageRoute; critical: number; reason: string; by_thread_id: string; at: string }>(
    "SELECT tr.* FROM task_triage tr JOIN tasks t ON t.id=tr.task_id JOIN projects p ON p.id=t.project_id WHERE tr.task_id=? AND p.triage_enabled=1",
  ).get(taskId);
  return row ? { route: row.route, critical: row.critical === 1, reason: row.reason, byThreadId: row.by_thread_id, at: row.at } : null;
}

/** Every triage starts a new planning run: the pipeline's earlier sessions and outcome no longer count. */
export function writeTriage(db: Database, taskId: string, record: TriageRecord): void {
  db.prepare<[string, string, number, string, string, string]>(
    "INSERT INTO task_triage (task_id, route, critical, reason, by_thread_id, at) VALUES (?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET route=excluded.route, critical=excluded.critical, reason=excluded.reason, by_thread_id=excluded.by_thread_id, at=excluded.at, run_at=NULL, outcome=NULL, question_id=NULL",
  ).run(taskId, record.route, record.critical ? 1 : 0, record.reason, record.byThreadId, record.at);
}

/** The route was chosen by one tracker's manager; a card that leaves the tracker loses it. The triage comment stays. */
export function removeTriage(db: Database, taskId: string): void {
  db.prepare<[string]>("DELETE FROM task_triage WHERE task_id=?").run(taskId);
}

/** A critical card's plan needs the owner's approval, and the card does not enter work before it. */
export const criticalHold = (db: Database, taskId: string): boolean => activeTriage(db, taskId)?.critical === true;

/** The owner is waited on: a critical card's plan passed its reviewer and now sits in owner review, with planning on (the owner cannot approve otherwise). `t` is the tasks row of the outer query. */
export const CRITICAL_WAITING = `EXISTS (SELECT 1 FROM task_triage tr JOIN projects trp ON trp.id = t.project_id JOIN task_plans trn ON trn.task_id = tr.task_id WHERE tr.task_id = t.id AND tr.critical = 1 AND trp.triage_enabled = 1 AND trp.planning IN ('optional', 'required') AND trn.state = 'in_review' AND trn.reviewer_kind = 'owner')`;

/** The one `Triage:` line `preflight` and `show` print; `exempt` is whether the card's plan exemption acts now. */
export function triageLine(record: TriageRecord, exempt: boolean): string {
  const route = record.route === "planning"
    ? `write the plan and get it approved before development${record.critical ? "; critical: the owner approves the plan after the reviewer" : ""}`
    : exempt ? "no plan; launch the executor directly" : "the plan exemption no longer acts; follow the normal planning rules";
  return `${ROUTE_LABELS[record.route]}: ${route} (reason: ${record.reason})`;
}
