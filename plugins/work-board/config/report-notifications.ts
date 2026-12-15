import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export const REPORT_KEYS = {
  notifyReadyReports: "ready",
  notifyQuestionReports: "question",
  notifyBlockerReports: "blocker",
} as const;
export type ReportSettingKey = keyof typeof REPORT_KEYS;
export type ActionReportKind = (typeof REPORT_KEYS)[ReportSettingKey];

export function reportEnabled(db: Database, projectId: string, kind: ActionReportKind): boolean {
  return !db.prepare<[string, string], { kind: string }>("SELECT kind FROM report_notification_overrides WHERE project_id=? AND kind=?").get(projectId, kind);
}

export function setReportEnabled(db: Database, projectId: string, key: ReportSettingKey, value: unknown): "on" | "off" {
  if (value !== "on" && value !== "off") throw new Error(`${key} must be on or off`);
  const kind = REPORT_KEYS[key];
  if (value === "off") db.prepare<[string, string]>("INSERT OR IGNORE INTO report_notification_overrides(project_id,kind) VALUES (?,?)").run(projectId, kind);
  else db.prepare<[string, string]>("DELETE FROM report_notification_overrides WHERE project_id=? AND kind=?").run(projectId, kind);
  return value;
}
