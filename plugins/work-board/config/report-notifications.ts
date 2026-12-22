import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export const REPORT_KEYS = { notifyReadyReports: "ready", notifyQuestionReports: "question", notifyBlockerReports: "blocker" } as const;
export type ReportSettingKey = keyof typeof REPORT_KEYS;
export type ActionReportKind = (typeof REPORT_KEYS)[ReportSettingKey];
export type ReportRoute = "none" | "lead" | "manager" | "both" | "up";
const defaults = ["ready", "question", "blocker"];
export function normalizeReportKind(kind: string): string {
  if (!/^[a-z][a-z0-9-]{0,39}$/i.test(kind)) throw new Error("Report type must start with a letter and contain at most 40 ASCII letters, digits or hyphens");
  const normalized = kind.toLowerCase();
  if (normalized === "incident") throw new Error("incident is reserved for --incident");
  return normalized;
}
export function reportRoute(db: Database, projectId: string, kind: string): ReportRoute | null {
  kind = normalizeReportKind(kind);
  const row = db.prepare<[string, string], {route: ReportRoute | "removed"}>("SELECT route FROM report_type_routes WHERE project_id=? AND kind=?").get(projectId, kind);
  return row ? row.route === "removed" ? null : row.route : defaults.includes(kind) ? "lead" : null;
}
export function reportTypes(db: Database, projectId: string): string[] {
  const rows = db.prepare<[string], {kind: string; route: ReportRoute | "removed"}>("SELECT kind,route FROM report_type_routes WHERE project_id=?").all(projectId);
  const result = new Set(defaults);
  for (const row of rows) { if (row.route === "removed") result.delete(row.kind); else result.add(row.kind); }
  return [...result].sort();
}
export function setReportRoute(db: Database, projectId: string, kind: string, value: unknown): ReportRoute | null {
  kind = normalizeReportKind(kind);
  if (value !== null && value !== "none" && value !== "lead" && value !== "manager" && value !== "both" && value !== "up") throw new Error("Route must be none, lead, manager, both, up or null");
  db.transaction(() => {
    db.prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?,?,?) ON CONFLICT(project_id,kind) DO UPDATE SET route=excluded.route").run(projectId, kind, value ?? "removed");
    if (value === null) db.prepare("DELETE FROM report_type_modes WHERE project_id=? AND kind=?").run(projectId, kind);
  })();
  return value;
}
export function reportEnabled(db: Database, projectId: string, kind: ActionReportKind): boolean {
  const route = reportRoute(db, projectId, kind); return route === "lead" || route === "both" || route === "up";
}
export function setReportEnabled(db: Database, projectId: string, key: ReportSettingKey, value: unknown): "on" | "off" {
  if (value !== "on" && value !== "off") throw new Error(`${key} must be on or off`);
  const kind = REPORT_KEYS[key], route = reportRoute(db, projectId, kind);
  if (route === null) return "off";
  // `up` already delivers; a switch left on keeps it, and a switch turned off silences it.
  if (route === "up") { if (value === "off") setReportRoute(db, projectId, kind, "none"); return value; }
  {
    const manager = route === "manager" || route === "both";
    setReportRoute(db, projectId, kind, value === "on" ? manager ? "both" : "lead" : manager ? "manager" : "none");
  }
  return value;
}
export function reportDeliveryMode(db: Database, projectId: string, kind: string): "queue" | "steer" | null {
  kind = normalizeReportKind(kind);
  if (reportRoute(db, projectId, kind) === null) return null;
  return db.prepare<[string, string], {mode: "queue" | "steer"}>("SELECT mode FROM report_type_modes WHERE project_id=? AND kind=?").get(projectId, kind)?.mode ?? "queue";
}
export function setReportDeliveryMode(db: Database, projectId: string, kind: string, value: unknown): "queue" | "steer" {
  kind = normalizeReportKind(kind);
  if (value !== "queue" && value !== "steer") throw new Error("reportDeliveryModes.<kind> must be queue or steer");
  if (reportRoute(db, projectId, kind) === null) throw new Error(`Unknown or removed report type ${kind}`);
  db.prepare("INSERT INTO report_type_modes(project_id,kind,mode) VALUES (?,?,?) ON CONFLICT(project_id,kind) DO UPDATE SET mode=excluded.mode").run(projectId, kind, value);
  return value;
}
