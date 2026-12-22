import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { BASELINE_SQL, BASELINE_VERSION } from "./baseline";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
type Log = (message: string) => void;
type Migration = string | ((db: PluginDatabase, log: Log) => void);

/** Appended migrations start at version 143; the baseline is immutable. */
export const MIGRATIONS: readonly Migration[] = [
  `CREATE TABLE report_type_guidance (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL, sender TEXT, action TEXT, sender_set INTEGER NOT NULL DEFAULT 0, action_set INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id,kind));`,
];

/** Initialize a fresh database or open one already upgraded through 0.229.1. */
export function initializeTasksSchema(db: PluginDatabase, log: Log = () => {}): void {
  db.pragma("foreign_keys = ON");
  db.pragma("journal_size_limit = 4194304");
  const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_' LIMIT 1").get();
  if (fresh) db.pragma("auto_vacuum = INCREMENTAL");
  if (!fresh) {
    try {
      const versions = db.prepare<[number], { version: number }>("SELECT version FROM schema_version WHERE version <= ? ORDER BY version").all(BASELINE_VERSION);
      if (versions.length !== BASELINE_VERSION || versions.some((row, i) => row.version !== i + 1)) throw new Error("incomplete migration history");
    } catch (error) {
      throw new Error("Work Board database must first be upgraded to release 0.229.1 before opening this version.", { cause: error });
    }
  }
  const migrate = db.transaction(() => {
    if (fresh) {
      db.exec(BASELINE_SQL);
      const record = db.prepare<[number, string]>("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)");
      const now = new Date().toISOString();
      for (let version = 1; version <= BASELINE_VERSION; version++) record.run(version, now);
    }
    const has = db.prepare<[number]>("SELECT 1 FROM schema_version WHERE version = ?");
    const record = db.prepare<[number, string]>("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)");
    for (const [index, migration] of MIGRATIONS.entries()) {
      const version = BASELINE_VERSION + index + 1;
      if (has.get(version)) continue;
      if (typeof migration === "string") db.exec(migration);
      else migration(db, log);
      record.run(version, new Date().toISOString());
    }
  });
  migrate();
  db.prepare("UPDATE report_delivery_log SET outcome='unknown', reason='restart' WHERE outcome='pending'").run();
}
