import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Working on a card that is still not started: `off` leaves the project out, `measure` records the metrics only, `remind` also queues the reminders. */
export const WNS_MODE_KEY = "workingNotStartedMode";
export const WNS_MODES = ["off", "measure", "remind"] as const;
export type WnsMode = (typeof WNS_MODES)[number];

/** A project with no row is off: the code default. */
export function wnsMode(db: Database, projectId: string): WnsMode {
  return db.prepare<[string], { mode: WnsMode }>("SELECT mode FROM wns_settings WHERE project_id=?").get(projectId)?.mode ?? "off";
}

export const enabledProjects = (db: Database) =>
  db.prepare<[], { project_id: string; mode: Exclude<WnsMode, "off"> }>("SELECT project_id, mode FROM wns_settings ORDER BY project_id").all();

/**
 * Writes one project's mode, this column only. Turning it off drops the open stays, so a later start counts its grace afresh; the reminders and
 * their cooldown stay as recorded, so toggling never lets a card be reminded earlier.
 */
export function setWnsMode(db: Database, projectId: string, value: unknown): WnsMode {
  const mode = value === null || value === undefined || value === "" ? "off" : value;
  if (typeof mode !== "string" || !(WNS_MODES as readonly string[]).includes(mode)) throw new Error(`${WNS_MODE_KEY} is one of ${WNS_MODES.join(", ")}`);
  return db.transaction(() => {
    if (mode === "off") {
      db.prepare<[string]>("DELETE FROM wns_settings WHERE project_id=?").run(projectId);
      db.prepare<[string]>("DELETE FROM wns_stays WHERE project_id=?").run(projectId);
      db.prepare<[string]>("DELETE FROM wns_sampled WHERE project_id=?").run(projectId);
    } else db.prepare<[string, string]>("INSERT INTO wns_settings(project_id, mode) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET mode=excluded.mode").run(projectId, mode);
    return mode as WnsMode;
  })();
}
