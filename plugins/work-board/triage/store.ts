/**
 * Triage routes: the manager sends an unstarted card to Fast Track or Planning. The record stays on the card; it acts only while the
 * project's `triage` setting is on. Both the setting and the record are local to this tracker and are not exported.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

export const TRIAGE_KEY = "triage";
export const TRIAGE_ROUTES = ["fast_track", "planning"] as const;
export type TriageRoute = (typeof TRIAGE_ROUTES)[number];
export type TriageRecord = { route: TriageRoute; reason: string; byThreadId: string; at: string };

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
  const row = db.prepare<[string], { route: TriageRoute; reason: string; by_thread_id: string; at: string }>(
    "SELECT tr.* FROM task_triage tr JOIN tasks t ON t.id=tr.task_id JOIN projects p ON p.id=t.project_id WHERE tr.task_id=? AND p.triage_enabled=1",
  ).get(taskId);
  return row ? { route: row.route, reason: row.reason, byThreadId: row.by_thread_id, at: row.at } : null;
}

export function writeTriage(db: Database, taskId: string, record: TriageRecord): void {
  db.prepare<[string, string, string, string, string]>(
    "INSERT INTO task_triage (task_id, route, reason, by_thread_id, at) VALUES (?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET route=excluded.route, reason=excluded.reason, by_thread_id=excluded.by_thread_id, at=excluded.at",
  ).run(taskId, record.route, record.reason, record.byThreadId, record.at);
}

/** The route was chosen by one tracker's manager; a card that leaves the tracker loses it. The triage comment stays. */
export function removeTriage(db: Database, taskId: string): void {
  db.prepare<[string]>("DELETE FROM task_triage WHERE task_id=?").run(taskId);
}

/** The one `Triage:` line `preflight` and `show` print; `exempt` is whether the card's plan exemption acts now. */
export function triageLine(record: TriageRecord, exempt: boolean): string {
  const route = record.route === "planning"
    ? "write the plan and get it approved before development"
    : exempt ? "no plan; launch the executor directly" : "the plan exemption no longer acts; follow the normal planning rules";
  return `${ROUTE_LABELS[record.route]}: ${route} (reason: ${record.reason})`;
}
