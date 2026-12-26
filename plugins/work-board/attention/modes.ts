import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** One row per tracker and kind of notice. */
export interface ModeRow {
  tracker_id: string;
  kind: string;
  effective_mode: "off" | "live";
  effective_generation: number;
  changed_at: string | null;
  previous_mode: string | null;
}

/** A pure read: a tracker never switched on has no row and reads as `off` at generation 0. */
export function getModeRow(db: Database, trackerId: string, kind: string): ModeRow {
  return db.prepare<[string, string], ModeRow>("SELECT * FROM attention_modes WHERE tracker_id=? AND kind=?").get(trackerId, kind)
    ?? { tracker_id: trackerId, kind, effective_mode: "off", effective_generation: 0, changed_at: null, previous_mode: null };
}

/** The manager setting of a tracker: a thread id, or null when none is chosen. */
export const configuredManager = (db: Database, trackerId: string): string | null =>
  db.prepare<[string], { manager: string | null }>("SELECT manager FROM attention_manager WHERE tracker_id=?").get(trackerId)?.manager || null;
