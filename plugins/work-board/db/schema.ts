import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { BASELINE_SQL, BASELINE_VERSION } from "./baseline";
import { resolveRoles } from "../shared/status-roles";
import { randomUUID } from "node:crypto";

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
  // The commit a card waits to be built, pushed without a PR, and the notices about it. A replaced watch gets a new id, so its notices
  // go with it. Local to this machine: never exported.
  `CREATE TABLE commit_watches (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL,
     repository TEXT NOT NULL,
     sha TEXT NOT NULL,
     registered_at TEXT NOT NULL,
     stopped TEXT CHECK(stopped IN ('closed','archived','moved','expired')),
     state TEXT NOT NULL CHECK(state IN ('unchecked','no_runs','pending','passed','failed','indeterminate')),
     detail TEXT NOT NULL,
     error TEXT,
     observed_at TEXT,
     next_poll_at TEXT,
     candidate TEXT,
     candidate_at TEXT,
     reported TEXT
   );
   CREATE TABLE commit_deliveries (
     id TEXT PRIMARY KEY,
     watch_id TEXT NOT NULL REFERENCES commit_watches(id) ON DELETE CASCADE,
     once_key TEXT NOT NULL,
     body TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown','canceled')),
     thread_id TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     attempted_at TEXT,
     accepted_at TEXT,
     next_at TEXT,
     cursor TEXT,
     error TEXT,
     created_at TEXT NOT NULL,
     UNIQUE(watch_id, once_key)
   );`,
  // Triage routes: the project switch (local, not exported) and the route recorded on a card.
  `ALTER TABLE projects ADD COLUMN triage_enabled INTEGER NOT NULL DEFAULT 0 CHECK (triage_enabled IN (0, 1));
   CREATE TABLE task_triage (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     route TEXT NOT NULL CHECK(route IN ('fast_track','planning')),
     critical INTEGER NOT NULL CHECK(critical IN (0, 1)),
     reason TEXT NOT NULL,
     by_thread_id TEXT NOT NULL,
     at TEXT NOT NULL
   );`,
  // The planning pipeline: which step a start launches, the one action it owes after its attach, and the card's current run, its outcome and the step that stopped it.
  `ALTER TABLE scheduled_starts ADD COLUMN step TEXT CHECK(step IN ('discovery','planner','critic'));
   ALTER TABLE scheduled_starts ADD COLUMN after_attach TEXT;
   ALTER TABLE task_triage ADD COLUMN run_at TEXT;
   ALTER TABLE task_triage ADD COLUMN outcome TEXT CHECK(outcome IN ('ready','blocked'));
   ALTER TABLE task_triage ADD COLUMN question_id TEXT;
   ALTER TABLE task_triage ADD COLUMN owes TEXT CHECK(owes IN ('discovery','planner','critic'));`,
  // The automatic active-card limit: the mode, the owner's bounds and the last automatic change (local, not exported).
  `CREATE TABLE project_auto_limits (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     auto INTEGER NOT NULL DEFAULT 0 CHECK (auto IN (0, 1)),
     min INTEGER CHECK (min IS NULL OR min >= 1),
     max INTEGER CHECK (max IS NULL OR max >= 1),
     changed_at TEXT,
     changed_from INTEGER,
     changed_to INTEGER,
     forecast REAL,
     share REAL,
     usual REAL
   );`,
  `ALTER TABLE task_triage ADD COLUMN defect_comment_id TEXT REFERENCES comments(id) ON DELETE SET NULL;`,
  (db) => {
    db.exec(`ALTER TABLE tasks ADD COLUMN pending_report_id TEXT;
      CREATE TABLE report_type_appearance (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, kind TEXT NOT NULL, icon TEXT, color TEXT, PRIMARY KEY(project_id,kind));`);
    const rows = db.prepare<[], {id: string; status: string; statuses: string | null; workflow_policy: string | null}>(`SELECT t.id,t.status,p.statuses,p.workflow_policy FROM tasks t JOIN projects p ON p.id=t.project_id
      WHERE t.archived_at IS NULL AND t.progress_kind IS NOT NULL AND NOT EXISTS (SELECT 1 FROM comments c JOIN decision_deliveries d ON d.comment_id=c.id WHERE c.task_id=t.id AND c.decision=1 AND c.created_at>t.progress_updated_at AND json_extract(d.payload,'$.outcome')='sent')`).all();
    const set = db.prepare("UPDATE tasks SET pending_report_id=? WHERE id=?");
    for (const row of rows) {
      const project = { statuses: row.statuses ? JSON.parse(row.statuses) : null, workflowPolicy: row.workflow_policy ? JSON.parse(row.workflow_policy) : null };
      if (!resolveRoles(project).closed.includes(row.status)) set.run(randomUUID(), row.id);
    }
  },
  // The latest description edit, and the plan approval it followed while the card was in work. Local to this database.
  `
  ALTER TABLE tasks ADD COLUMN description_edited_at TEXT;
  ALTER TABLE tasks ADD COLUMN description_edited_by TEXT;
  ALTER TABLE tasks ADD COLUMN description_edited_after_approval TEXT;
  `,
  `ALTER TABLE projects ADD COLUMN max_agent_comment_kb INTEGER NOT NULL DEFAULT 8 CHECK (max_agent_comment_kb BETWEEN 1 AND 1024);`,
  `CREATE INDEX idx_task_queue_log_stay ON task_queue_log(task_id, thread_id, id DESC) WHERE action='add';
   CREATE TABLE task_queue_revisions (project_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
   CREATE TRIGGER task_queue_revision_insert AFTER INSERT ON task_queue BEGIN
     INSERT INTO task_queue_revisions VALUES (NEW.project_id, 1) ON CONFLICT(project_id) DO UPDATE SET revision=revision+1;
   END;
   CREATE TRIGGER task_queue_revision_delete AFTER DELETE ON task_queue BEGIN
     INSERT INTO task_queue_revisions VALUES (OLD.project_id, 1) ON CONFLICT(project_id) DO UPDATE SET revision=revision+1;
   END;
   CREATE TRIGGER task_queue_revision_update AFTER UPDATE ON task_queue BEGIN
     INSERT INTO task_queue_revisions VALUES (OLD.project_id, 1) ON CONFLICT(project_id) DO UPDATE SET revision=revision+1;
     INSERT INTO task_queue_revisions SELECT NEW.project_id, 1 WHERE NEW.project_id<>OLD.project_id ON CONFLICT(project_id) DO UPDATE SET revision=revision+1;
   END;`,
  `CREATE INDEX idx_active_card_audit_path_dedupe ON active_card_audit(path, dedupe, id);`,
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
