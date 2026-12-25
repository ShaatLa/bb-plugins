import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { FREED_SLOT_MODES, FREED_SLOT_MODE_KEY, type FreedSlotMode } from "../shared/active-limit";
import { queueMode } from "./store";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * The per-project queue dispatch mode: `remind` (default when absent) reminds the manager for ready cards,
 * while `auto` dispatches ready cards to their existing lead or launches the first eligible unassigned card
 * in a new lead session. Stored locally to the installed tracker and excluded from archive exports.
 */
export const QUEUE_DISPATCH_MODE_KEY = "queueDispatchMode";
export const QUEUE_DISPATCH_MODES = ["remind", "auto"] as const;
export type QueueDispatchMode = (typeof QUEUE_DISPATCH_MODES)[number];

/** Compatibility alias for `queueDispatchMode` (`true` === `"auto"`, `false` === `"remind"`). */
export const AUTO_DISPATCH_KEY = "queueAutoDispatch";

export const queueDispatchMode = (db: Database, projectId: string): QueueDispatchMode =>
  db.prepare<[string], { mode: string }>("SELECT mode FROM queue_dispatch_modes WHERE project_id=?").get(projectId)?.mode === "auto" ? "auto" : "remind";

export const autoDispatchSetting = (db: Database, projectId: string): boolean => queueDispatchMode(db, projectId) === "auto";

/** Whether automatic dispatch is active now: the dispatch mode is `auto` and the queue itself is `on`. */
export const autoDispatchEnabled = (db: Database, projectId: string): boolean =>
  queueDispatchMode(db, projectId) === "auto" && queueMode(db, projectId) === "on";

/** Writes `queueDispatchMode` after validating against the supported values (`remind` or `auto`). */
export function setQueueDispatchMode(db: Database, projectId: string, value: unknown): QueueDispatchMode {
  if (value !== "remind" && value !== "auto") throw new Error(`${QUEUE_DISPATCH_MODE_KEY} must be remind or auto`);
  db.prepare<[string, string, string]>(
    "INSERT INTO queue_dispatch_modes(project_id, mode, changed_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET mode=excluded.mode, changed_at=excluded.changed_at",
  ).run(projectId, value, new Date().toISOString());
  return value;
}

/** Compatibility write for `queueAutoDispatch`: maps boolean `true`/`false` to `auto`/`remind`. */
export function setAutoDispatch(db: Database, projectId: string, value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error(`${AUTO_DISPATCH_KEY} must be true or false`);
  setQueueDispatchMode(db, projectId, value ? "auto" : "remind");
  return value;
}

/** Which waiting card a freed slot goes to first (no row: `finish_first`). Local to this installed tracker. */
export const freedSlotMode = (db: Database, projectId: string): FreedSlotMode =>
  db.prepare<[string], { mode: string }>("SELECT mode FROM project_slot_order_modes WHERE project_id=?").get(projectId)?.mode === "start_more" ? "start_more" : "finish_first";

export function setFreedSlotMode(db: Database, projectId: string, value: unknown): FreedSlotMode {
  const mode = FREED_SLOT_MODES.find((entry) => entry === value);
  if (!mode) throw new Error(`${FREED_SLOT_MODE_KEY} must be ${FREED_SLOT_MODES.join(" or ")}`);
  db.prepare<[string, string, string]>(
    "INSERT INTO project_slot_order_modes(project_id, mode, changed_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET mode=excluded.mode, changed_at=excluded.changed_at",
  ).run(projectId, mode, new Date().toISOString());
  return mode;
}
