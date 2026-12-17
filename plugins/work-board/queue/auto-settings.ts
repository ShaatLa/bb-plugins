import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { queueMode } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * The per-project opt-in for automatic start of the first eligible card of the project queue. It is a boolean in its own table (no row is off, the default for every
 * project), local to the installed tracker and not part of an archive export. `queueMode` still decides whether the manual queues exist; automatic dispatch needs both.
 */
export const AUTO_DISPATCH_KEY = "queueAutoDispatch";

export const autoDispatchSetting = (db: Database, projectId: string): boolean =>
  db.prepare<[string], { enabled: number }>("SELECT enabled FROM queue_auto_dispatch WHERE project_id=?").get(projectId)?.enabled === 1;

/** Whether the dispatcher may send or launch for the project now: the switch is on and the queue itself is on. */
export const autoDispatchEnabled = (db: Database, projectId: string): boolean => autoDispatchSetting(db, projectId) && queueMode(db, projectId) === "on";

/** Writes this one field. Only a boolean is accepted; the stored value is returned. */
export function setAutoDispatch(db: Database, projectId: string, value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error(`${AUTO_DISPATCH_KEY} must be true or false`);
  db.prepare<[string, number, string]>("INSERT INTO queue_auto_dispatch(project_id, enabled, changed_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET enabled=excluded.enabled, changed_at=excluded.changed_at")
    .run(projectId, value ? 1 : 0, new Date().toISOString());
  return value;
}
