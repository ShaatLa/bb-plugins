import type { BbPluginApi } from "@get-bb/plugin-sdk";
type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** This local setting is deliberately absent from project records and snapshots. */
export function dodEnabled(db: Database, projectId: string): boolean {
  const row = db.prepare<[string], { dod_enabled: number }>("SELECT dod_enabled FROM projects WHERE id=?").get(projectId);
  if (!row) throw new Error(`Project not found: ${projectId}`);
  return row.dod_enabled === 1;
}
