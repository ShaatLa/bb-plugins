import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { statusIconSchema, statusColorSchema, reportDefaultIcon, type StatusIconName, type StatusColor } from "../shared/statuses";
import { assertNoSecrets } from "../shared/secret-guard";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export const REPORT_KEYS = { notifyReadyReports: "ready", notifyQuestionReports: "question", notifyBlockerReports: "blocker" } as const;
export type ReportSettingKey = keyof typeof REPORT_KEYS;
export type ActionReportKind = (typeof REPORT_KEYS)[ReportSettingKey];
export type ReportRoute = "none" | "lead" | "manager" | "both" | "up";
const defaults = ["ready", "question", "blocker"];
const guidanceDefaults: Record<string, {when: string; action: string}> = {
  ready: {when: "Send when your assigned work is ready for the next step.", action: "Review the result and continue the next step."},
  question: {when: "Send when you need a decision or answer to proceed.", action: "Answer the question or route it to the person who can."},
  blocker: {when: "Send when a concrete blocker prevents progress.", action: "Help resolve the blocker or route it to the person who can."},
};
export function reportGuidance(db: Database, projectId: string, kind: string, field: "when" | "action"): string | null {
  kind = normalizeReportKind(kind);
  const row = db.prepare<[string, string], {sender: string | null; action: string | null; sender_set: number; action_set: number}>("SELECT * FROM report_type_guidance WHERE project_id=? AND kind=?").get(projectId, kind);
  if (field === "when" && row?.sender_set) return row.sender || null;
  if (field === "action" && row?.action_set) return row.action || null;
  return reportRoute(db, projectId, kind) === null ? null : guidanceDefaults[kind]?.[field] ?? null;
}
export function setReportGuidance(db: Database, projectId: string, kind: string, field: "when" | "action", value: unknown): string | null {
  kind = normalizeReportKind(kind);
  if (value !== null && typeof value !== "string") throw new Error("Guidance must be a string or null");
  const normalized = typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() || null : null;
  if (normalized && normalized.length > 500) throw new Error("Guidance is at most 500 characters");
  if (normalized) assertNoSecrets(normalized, "report guidance");
  const active = reportRoute(db, projectId, kind) !== null;
  if (field === "when" && active && !normalized && reportGuidance(db, projectId, kind, field)) throw new Error("Active report types require sender guidance");
  const col = field === "when" ? "sender" : "action", flag = field === "when" ? "sender_set" : "action_set";
  db.prepare(`INSERT INTO report_type_guidance(project_id,kind,${col},${flag}) VALUES (?,?,?,?) ON CONFLICT(project_id,kind) DO UPDATE SET ${col}=excluded.${col},${flag}=excluded.${flag}`).run(projectId, kind, normalized, active || normalized ? 1 : 0);
  db.prepare("DELETE FROM report_type_guidance WHERE project_id=? AND kind=? AND sender_set=0 AND action_set=0").run(projectId, kind);
  return normalized;
}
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
export function reportAppearance(db: Database, projectId: string, kind: string) {
  const route = reportRoute(db, projectId, kind);
  if (route === null) return null;
  const row = db.prepare<[string, string], {icon: StatusIconName | "hidden" | null; color: StatusColor | null}>("SELECT icon,color FROM report_type_appearance WHERE project_id=? AND kind=?").get(projectId, kind);
  const icon = row?.icon ?? null, color = row?.color ?? null;
  const visible = icon === "hidden" ? false : icon !== null || route === "manager" || route === "both" || route === "up";
  const defaultColors: Record<string, StatusColor> = { blocker: "indianred", question: "goldenrod", ready: "mediumseagreen" };
  return { icon, color, effectiveIcon: icon && icon !== "hidden" ? icon : reportDefaultIcon(kind), effectiveColor: color ?? defaultColors[kind] ?? "slategray", visible };
}
export function setReportAppearance(db: Database, projectId: string, kind: string, field: "icon" | "color", value: unknown) {
  kind = normalizeReportKind(kind);
  if (reportRoute(db, projectId, kind) === null) throw new Error(`Unknown or removed report type ${kind}`);
  const parsed = value === null ? null : field === "icon" && value === "hidden" ? "hidden" : field === "icon" ? statusIconSchema.parse(value) : statusColorSchema.parse(value);
  db.prepare(`INSERT INTO report_type_appearance(project_id,kind,${field}) VALUES (?,?,?) ON CONFLICT(project_id,kind) DO UPDATE SET ${field}=excluded.${field}`).run(projectId, kind, parsed);
  db.prepare("DELETE FROM report_type_appearance WHERE project_id=? AND kind=? AND icon IS NULL AND color IS NULL").run(projectId, kind);
  return parsed;
}
export function listReportTypes(db: Database, projectId: string) {
  return {projectId, types: reportTypes(db, projectId).map(kind => ({kind, when: reportGuidance(db, projectId, kind, "when"), action: reportGuidance(db, projectId, kind, "action"), recipient: reportRoute(db, projectId, kind)!, deliveryMode: reportDeliveryMode(db, projectId, kind)!, ...reportAppearance(db, projectId, kind)!}))};
}
export function setReportRoute(db: Database, projectId: string, kind: string, value: unknown): ReportRoute | null {
  kind = normalizeReportKind(kind);
  if (value !== null && value !== "none" && value !== "lead" && value !== "manager" && value !== "both" && value !== "up") throw new Error("Route must be none, lead, manager, both, up or null");
  db.transaction(() => {
    if (value !== null && reportRoute(db, projectId, kind) === null && !defaults.includes(kind) && !reportGuidance(db, projectId, kind, "when")) throw new Error(`New report types require sender guidance; set reportWhen.${kind} first`);
    db.prepare("INSERT INTO report_type_routes(project_id,kind,route) VALUES (?,?,?) ON CONFLICT(project_id,kind) DO UPDATE SET route=excluded.route").run(projectId, kind, value ?? "removed");
    if (value === null) { db.prepare("DELETE FROM report_type_modes WHERE project_id=? AND kind=?").run(projectId, kind); db.prepare("DELETE FROM report_type_guidance WHERE project_id=? AND kind=?").run(projectId, kind); db.prepare("DELETE FROM report_type_appearance WHERE project_id=? AND kind=?").run(projectId, kind); }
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
