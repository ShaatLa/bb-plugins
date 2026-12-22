import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { BASELINE_SQL, BASELINE_VERSION } from "./baseline";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
type Log = (message: string) => void;
type Migration = string | ((db: PluginDatabase, log: Log) => void);

/** Appended migrations start at version 143; the baseline is immutable. */
export const MIGRATIONS: readonly Migration[] = [
  `CREATE TABLE report_type_guidance (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL, sender TEXT, action TEXT, sender_set INTEGER NOT NULL DEFAULT 0, action_set INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id,kind));`,
  // Stopped-lead reminders: their own project switch, on the attention ledger under kind 'lead-idle'.
  `
  ALTER TABLE projects ADD COLUMN lead_idle_notices TEXT NOT NULL DEFAULT 'on' CHECK (lead_idle_notices IN ('on','off'));
  ALTER TABLE projects ADD COLUMN lead_idle_minutes INTEGER NOT NULL DEFAULT 10 CHECK (lead_idle_minutes BETWEEN 1 AND 1440);
  CREATE TABLE lead_idle_stops (
    id TEXT PRIMARY KEY,
    tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    turn_key TEXT NOT NULL,
    manager_due_at TEXT,
    closed_at TEXT,
    closed_reason TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX lead_idle_stops_open ON lead_idle_stops(tracker_id, thread_id, turn_key) WHERE closed_at IS NULL;
  ALTER TABLE manager_attention ADD COLUMN stop_id TEXT;
  ALTER TABLE attention_attempts ADD COLUMN stop_id TEXT;
  ALTER TABLE attention_attempts ADD COLUMN audience TEXT CHECK (audience IS NULL OR audience IN ('lead','manager'));
  -- Counts each card's status changes, so a start never moves a card that was moved while it was in flight or unconfirmed.
  CREATE TABLE task_status_revisions (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, revision INTEGER NOT NULL);
  CREATE TRIGGER task_status_revision AFTER UPDATE OF status ON tasks WHEN NEW.status <> OLD.status BEGIN
    INSERT INTO task_status_revisions(task_id, revision) VALUES (NEW.id, 1) ON CONFLICT(task_id) DO UPDATE SET revision=revision+1;
  END;
  ALTER TABLE queue_starts ADD COLUMN status_revision INTEGER NOT NULL DEFAULT 0;
  `,
  `CREATE TABLE task_pause_resume_requests (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     actor TEXT NOT NULL, requested_at TEXT NOT NULL, diagnostic TEXT
   );
   ALTER TABLE task_pauses ADD COLUMN cleared_at TEXT;
   CREATE TABLE task_pause_returns (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, returned_at TEXT NOT NULL
   );
   CREATE TRIGGER task_pause_returns_leave AFTER UPDATE OF project_id, archived_at ON tasks
   WHEN NEW.project_id <> OLD.project_id OR NEW.archived_at IS NOT NULL BEGIN
     DELETE FROM task_pause_resume_requests WHERE task_id=OLD.id;
     DELETE FROM task_pause_returns WHERE task_id=OLD.id;
   END;`,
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
