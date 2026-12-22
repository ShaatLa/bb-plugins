import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { DEFAULT_TASK_STATUSES, taskStatusesSchema } from "../shared/statuses.js";
import { ensurePlanningStatus, withPlanningStatus, workflowPolicySchema } from "../shared/workflow-policy.js";
import { questionSchema } from "../shared/contract";
import { isQuestionOpen, questionSnapshot } from "../shared/questions";
import type { PlanState } from "../shared/plan";
import { hasPlanDebt } from "../shared/plan-debt";
import { refreshIterationQuestionCopy } from "../plans/iteration-question-copy";
import { legacyRecap } from "../plans/recap";
import { CREATE_HOLDS_TABLE, rebuildCheckFlow } from "./check-flow";
import { seedAutoPauseProof } from "../pause/auto-comments";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
type Log = (message: string) => void;

/** 0.62.0: a project that already plans gets its planning status settled; one bad board is logged and skipped. */
function settlePlanningStatuses(db: PluginDatabase, log: Log): void {
  const rows = db.prepare<[], { id: string; prefix: string; statuses: string | null; workflow_policy: string | null }>("SELECT id, prefix, statuses, workflow_policy FROM projects WHERE planning IN ('optional', 'required')").all();
  for (const row of rows) {
    try {
      const statuses = row.statuses == null ? null : taskStatusesSchema.parse(JSON.parse(row.statuses));
      const policy = row.workflow_policy == null ? null : workflowPolicySchema.parse(JSON.parse(row.workflow_policy));
      const ensured = ensurePlanningStatus({ statuses, workflowPolicy: policy });
      if (ensured.planningStatus === null) {
        log(`planning status not set for ${row.prefix}: ${ensured.reason}`);
        continue;
      }
      const next = withPlanningStatus(policy, ensured.planningStatus);
      const inserted = ensured.statuses.length !== (statuses ?? DEFAULT_TASK_STATUSES).length;
      db.prepare("UPDATE projects SET statuses = CASE WHEN ? THEN ? ELSE statuses END, workflow_policy = ? WHERE id = ?").run(inserted ? 1 : 0, JSON.stringify(ensured.statuses), next ? JSON.stringify(next) : null, row.id);
    } catch (error) {
      log(`planning status not set for ${row.prefix}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export const MIGRATIONS = [
  `
    CREATE TABLE IF NOT EXISTS folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL UNIQUE COLLATE NOCASE,
      next_task_number INTEGER NOT NULL DEFAULT 1 CHECK (next_task_number >= 1),
      color TEXT NOT NULL,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      linked_bb_project_id TEXT,
      created_at TEXT NOT NULL,
      CHECK (prefix = upper(prefix)),
      CHECK (linked_bb_project_id IS NULL OR linked_bb_project_id GLOB 'proj_*')
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK (number >= 1),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
      priority TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'medium', 'low', 'none')),
      due_date TEXT,
      parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      position REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, number),
      CHECK (parent_task_id IS NULL OR parent_task_id <> id),
      CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    );

    CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      color TEXT NOT NULL,
      UNIQUE (project_id, name)
    );

    CREATE TABLE IF NOT EXISTS task_labels (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, label_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('user', 'agent', 'system')),
      author_name TEXT NOT NULL,
      preset_name TEXT,
      thread_id TEXT,
      body TEXT NOT NULL,
      notified_count INTEGER NOT NULL DEFAULT 0 CHECK (notified_count >= 0),
      created_at TEXT NOT NULL,
      CHECK (thread_id IS NULL OR thread_id GLOB 'thr_*')
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      comment_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
      file_name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      blob_path TEXT NOT NULL,
      is_image INTEGER NOT NULL CHECK (is_image IN (0, 1)),
      created_at TEXT NOT NULL,
      CHECK ((task_id IS NOT NULL AND comment_id IS NULL) OR (task_id IS NULL AND comment_id IS NOT NULL))
    );

    CREATE TABLE IF NOT EXISTS task_threads (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      preset_name TEXT NOT NULL,
      title TEXT NOT NULL,
      live_status TEXT NOT NULL CHECK (live_status IN ('starting', 'working', 'idle', 'completed', 'failed')),
      attached_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (task_id, thread_id),
      CHECK (thread_id GLOB 'thr_*')
    );

    CREATE TABLE IF NOT EXISTS presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      reasoning_level TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      instructions TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_folder_id);
    CREATE INDEX IF NOT EXISTS idx_projects_folder ON projects(folder_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_board ON tasks(project_id, status, position);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id, position);
    CREATE INDEX IF NOT EXISTS idx_tasks_priority ON tasks(priority);
    CREATE INDEX IF NOT EXISTS idx_task_labels_label ON task_labels(label_id, task_id);
    CREATE INDEX IF NOT EXISTS idx_comments_task_order ON comments(task_id, created_at, id);
    CREATE INDEX IF NOT EXISTS idx_attachments_task ON attachments(task_id);
    CREATE INDEX IF NOT EXISTS idx_attachments_comment ON attachments(comment_id);
    CREATE INDEX IF NOT EXISTS idx_task_threads_task_status ON task_threads(task_id, live_status);
    CREATE INDEX IF NOT EXISTS idx_task_threads_thread ON task_threads(thread_id);
  `,
  "",
  `
    ALTER TABLE presets
      ADD COLUMN environment_kind TEXT NOT NULL DEFAULT 'project-default'
      CHECK (environment_kind IN ('project-default', 'new-worktree'));
    ALTER TABLE presets ADD COLUMN base_branch TEXT;
    ALTER TABLE presets ADD COLUMN machine_id TEXT;
  `,
  `
    CREATE TABLE task_list_revision (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL CHECK (revision >= 0)
    );
    INSERT INTO task_list_revision (id, revision) VALUES (1, 0);

    CREATE TRIGGER task_list_revision_tasks_insert
    AFTER INSERT ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_tasks_update
    AFTER UPDATE ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_tasks_delete
    AFTER DELETE ON tasks BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_labels_insert
    AFTER INSERT ON task_labels BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_labels_delete
    AFTER DELETE ON task_labels BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_label_names
    AFTER UPDATE OF name ON labels
    WHEN OLD.name <> NEW.name BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_threads_insert
    AFTER INSERT ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_threads_update
    AFTER UPDATE ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;
    CREATE TRIGGER task_list_revision_threads_delete
    AFTER DELETE ON task_threads BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE TRIGGER task_list_revision_project_prefix
    AFTER UPDATE OF prefix ON projects
    WHEN OLD.prefix <> NEW.prefix BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

    CREATE INDEX idx_tasks_manual_page
      ON tasks(project_id, status, position, id);
    CREATE INDEX idx_tasks_priority_page ON tasks(
      CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'low' THEN 3
        WHEN 'none' THEN 4
        ELSE 5
      END,
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
      due_date,
      project_id,
      status,
      position,
      id
    );
    CREATE INDEX idx_tasks_due_page ON tasks(
      CASE WHEN due_date IS NULL THEN 1 ELSE 0 END,
      due_date,
      CASE priority
        WHEN 'urgent' THEN 0
        WHEN 'high' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'low' THEN 3
        WHEN 'none' THEN 4
        ELSE 5
      END,
      project_id,
      status,
      position,
      id
    );
  `,
  `
    UPDATE presets
    SET permission_mode = CASE permission_mode
      WHEN 'workspace-write' THEN 'accept-edits'
      WHEN 'readonly' THEN 'accept-edits'
    END
    WHERE permission_mode IN ('workspace-write', 'readonly');
  `,
  `
    ALTER TABLE presets ADD COLUMN service_tier TEXT
      CHECK (service_tier IN ('default', 'fast'));
  `,
  `
    CREATE TABLE task_key_aliases (
      prefix TEXT NOT NULL COLLATE NOCASE,
      number INTEGER NOT NULL CHECK (number >= 1),
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      PRIMARY KEY (prefix, number)
    );
    CREATE INDEX idx_task_key_aliases_task ON task_key_aliases(task_id);
  `,
  `
    ALTER TABLE presets ADD COLUMN service_tier_open TEXT;
    UPDATE presets SET service_tier_open = service_tier;
    ALTER TABLE presets DROP COLUMN service_tier;
    ALTER TABLE presets RENAME COLUMN service_tier_open TO service_tier;
  `,
  `
    ALTER TABLE tasks ADD COLUMN type TEXT NOT NULL DEFAULT 'task'
      CHECK (type IN ('task', 'epic'));
    ALTER TABLE tasks ADD COLUMN epic_id TEXT REFERENCES tasks(id) ON DELETE SET NULL;
    CREATE INDEX idx_tasks_epic ON tasks(epic_id, position);
  `,
  `
    ALTER TABLE comments ADD COLUMN evidence TEXT;
    CREATE TABLE task_questions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      payload TEXT NOT NULL
    );
    CREATE INDEX idx_task_questions_task ON task_questions(task_id, id);
    CREATE TABLE description_templates (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      body TEXT NOT NULL,
      label_id TEXT REFERENCES labels(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(project_id, name),
      UNIQUE(label_id)
    );
  `,
  `
    ALTER TABLE tasks ADD COLUMN execution_target TEXT NOT NULL DEFAULT 'agent'
      CHECK (execution_target IN ('agent', 'owner'));
    ALTER TABLE tasks ADD COLUMN requester_thread_id TEXT
      CHECK (requester_thread_id IS NULL OR requester_thread_id GLOB 'thr_*');
  `,
  (db: PluginDatabase) => {
    db.exec("ALTER TABLE projects ADD COLUMN statuses TEXT");
    const table = db
      .prepare<
        [],
        { sql: string }
      >("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
      .get()!;
    const objects = db
      .prepare<
        [],
        { sql: string }
      >("SELECT sql FROM sqlite_master WHERE tbl_name = 'tasks' AND type IN ('index', 'trigger') AND sql IS NOT NULL")
      .all();
    const sql = table.sql.replace(
      "CHECK (status IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'))",
      "CHECK (length(status) BETWEEN 1 AND 64)",
    );
    if (sql === table.sql)
      throw new Error("Could not migrate the task status constraint");
    db.exec("CREATE TEMP TABLE tasks_status_backup AS SELECT * FROM tasks");
    db.exec("DROP TABLE tasks");
    db.exec(sql);
    db.exec("INSERT INTO tasks SELECT * FROM tasks_status_backup");
    db.exec("DROP TABLE tasks_status_backup");
    for (const object of objects) db.exec(object.sql);
    if (db.prepare("PRAGMA foreign_key_check").all().length)
      throw new Error("Foreign key check failed during status migration");
  },
  `ALTER TABLE tasks ADD COLUMN archived_at TEXT;
   CREATE INDEX idx_tasks_archive ON tasks(project_id, archived_at, status);`,
  `CREATE TABLE git_sync_projects (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, payload TEXT NOT NULL, last_attempt_at INTEGER
  );
  CREATE TABLE task_pr_links (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, identity TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(task_id, identity)
  );
  CREATE TABLE git_pr_snapshots (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, identity TEXT NOT NULL, payload TEXT, error TEXT, PRIMARY KEY(project_id, identity));`,
  `CREATE TABLE sequences (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, next INTEGER NOT NULL, format TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, name));
  CREATE TABLE sequence_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL, rendered TEXT NOT NULL, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, task_key TEXT NOT NULL, pr_url TEXT, thread_id TEXT, claimed_at TEXT NOT NULL, state TEXT NOT NULL, released_at TEXT, reason TEXT, FOREIGN KEY(project_id, name) REFERENCES sequences(project_id, name) ON DELETE CASCADE, UNIQUE(project_id, name, value));
  CREATE INDEX idx_sequence_claims_task ON sequence_claims(task_id, state);`,

  `CREATE TABLE resource_locks (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    holder_thread_id TEXT,
    task_key TEXT,
    reason TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at TEXT,
    PRIMARY KEY (project_id, name)
  );
  CREATE TABLE resource_lock_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('acquired', 'released', 'taken_over', 'expired')),
    thread_id TEXT,
    previous_thread_id TEXT,
    task_key TEXT,
    reason TEXT NOT NULL,
    forced INTEGER NOT NULL DEFAULT 0,
    at TEXT NOT NULL
  );
  CREATE INDEX idx_resource_lock_events ON resource_lock_events(project_id, name, id);`,
  `CREATE TABLE task_activity_history (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE);
   INSERT INTO task_activity_history(task_id) SELECT DISTINCT task_id FROM comments WHERE kind='agent' AND thread_id IS NOT NULL;
   CREATE TRIGGER task_activity_agent_comment AFTER INSERT ON comments
   WHEN NEW.kind='agent' AND NEW.thread_id IS NOT NULL
   BEGIN INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (NEW.task_id); END;
   CREATE TABLE task_activity_claims (thread_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, turn_id TEXT NOT NULL);
   CREATE TABLE task_activity_queue (thread_id TEXT NOT NULL, queue_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, PRIMARY KEY(thread_id, queue_id));`,
  `ALTER TABLE projects ADD COLUMN auto_archive_after_days TEXT
     CHECK (auto_archive_after_days IN ('off', '7', '14', '30'));
   ALTER TABLE projects ADD COLUMN stale_idle_minutes TEXT
     CHECK (stale_idle_minutes IN ('off', '30', '45', '60', '120'));`,
  `CREATE TABLE task_dependencies (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     blocking_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     PRIMARY KEY (task_id, blocking_task_id),
     CHECK (task_id <> blocking_task_id)
   );
   CREATE INDEX idx_task_dependencies_blocker ON task_dependencies(blocking_task_id, task_id);`,
  `CREATE TABLE task_schedules (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    template_task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id), rule TEXT NOT NULL, target TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1)), next_due_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_task_schedules_due ON task_schedules(enabled,next_due_at);
  CREATE TABLE task_scheduled_sources (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    schedule_id TEXT NOT NULL, schedule_title TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('template','recurring_run','one_time_run')),
    scheduled_for TEXT, started_at TEXT, run_id TEXT, occurrence_key TEXT
  );
  CREATE UNIQUE INDEX idx_task_scheduled_source_occurrence ON task_scheduled_sources(schedule_id,occurrence_key) WHERE occurrence_key IS NOT NULL;
  CREATE INDEX idx_task_scheduled_sources_schedule ON task_scheduled_sources(schedule_id,role,task_id);
  CREATE TABLE task_schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    occurrence_key TEXT NOT NULL, state TEXT NOT NULL, resolved_at TEXT, finished_at TEXT,
    thread_id TEXT, payload TEXT NOT NULL,
    UNIQUE(schedule_id,occurrence_key)
  );
  CREATE INDEX idx_task_schedule_runs_pending ON task_schedule_runs(state,thread_id);
  CREATE INDEX idx_task_schedule_runs_history ON task_schedule_runs(project_id,schedule_id,id);
  CREATE INDEX idx_task_schedule_runs_retention ON task_schedule_runs(state,resolved_at,finished_at);
  CREATE INDEX idx_task_schedule_runs_queue ON task_schedule_runs(json_extract(payload,'$.queueId'));
  CREATE INDEX idx_task_schedule_runs_request ON task_schedule_runs(thread_id,json_extract(payload,'$.requestId'));
  CREATE TRIGGER task_scheduled_status AFTER UPDATE OF status ON tasks
  WHEN NEW.status<>OLD.status AND EXISTS(SELECT 1 FROM task_scheduled_sources WHERE task_id=NEW.id AND started_at IS NOT NULL)
  BEGIN
    UPDATE task_schedule_runs SET
      state=CASE NEW.status WHEN 'done' THEN 'completed' WHEN 'canceled' THEN 'canceled' ELSE 'running' END,
      resolved_at=CASE WHEN NEW.status='canceled' THEN NEW.updated_at WHEN NEW.status='done' THEN resolved_at ELSE NULL END,
      finished_at=CASE WHEN NEW.status IN ('done','canceled') THEN NEW.updated_at ELSE NULL END,
      payload=json_set(payload,'$.state',CASE NEW.status WHEN 'done' THEN 'completed' WHEN 'canceled' THEN 'canceled' ELSE 'running' END,
        '$.finishedAt',CASE WHEN NEW.status IN ('done','canceled') THEN NEW.updated_at ELSE NULL END,'$.resolvedAt',CASE WHEN NEW.status='canceled' THEN NEW.updated_at WHEN NEW.status='done' THEN resolved_at ELSE NULL END,'$.updatedAt',NEW.updated_at)
    WHERE id=(SELECT run_id FROM task_scheduled_sources WHERE task_id=NEW.id) AND COALESCE(json_extract(payload,'$.historical'),0)=0;
  END;`,
  `ALTER TABLE projects ADD COLUMN status_notifications TEXT CHECK(status_notifications IN ('off','all','done'));`,
  `DROP TRIGGER task_scheduled_status;
  CREATE TRIGGER task_scheduled_status AFTER UPDATE OF status ON tasks
  WHEN NEW.status<>OLD.status AND EXISTS(SELECT 1 FROM task_scheduled_sources WHERE task_id=NEW.id AND started_at IS NOT NULL)
  BEGIN
    UPDATE task_schedule_runs SET
      state=CASE NEW.status WHEN 'done' THEN 'completed' WHEN 'canceled' THEN 'canceled' ELSE 'running' END,
      resolved_at=CASE WHEN NEW.status='canceled' THEN NEW.updated_at WHEN NEW.status='done' THEN resolved_at ELSE NULL END,
      finished_at=CASE WHEN NEW.status IN ('done','canceled') THEN NEW.updated_at ELSE NULL END,
      payload=json_set(payload,'$.state',CASE NEW.status WHEN 'done' THEN 'completed' WHEN 'canceled' THEN 'canceled' ELSE 'running' END,
        '$.finishedAt',CASE WHEN NEW.status IN ('done','canceled') THEN NEW.updated_at ELSE NULL END,'$.resolvedAt',CASE WHEN NEW.status='canceled' THEN NEW.updated_at WHEN NEW.status='done' THEN resolved_at ELSE NULL END,'$.updatedAt',NEW.updated_at)
    WHERE project_id=NEW.project_id AND json_extract(payload,'$.taskId')=NEW.id AND id=(SELECT run_id FROM task_scheduled_sources WHERE task_id=NEW.id) AND COALESCE(json_extract(payload,'$.historical'),0)=0;
  END;`,
  `ALTER TABLE projects ADD COLUMN workflow_policy TEXT`,
  `CREATE TABLE legacy_done_tasks (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE);
   INSERT INTO legacy_done_tasks SELECT t.id FROM tasks t JOIN projects p ON p.id=t.project_id
   WHERE t.status = CASE WHEN json_type(p.workflow_policy, '$.doneStatus') IS NULL THEN 'done' ELSE json_extract(p.workflow_policy, '$.doneStatus') END;
   CREATE TRIGGER legacy_done_tasks_leave AFTER UPDATE OF status ON tasks
   WHEN OLD.status != NEW.status BEGIN DELETE FROM legacy_done_tasks WHERE task_id=NEW.id; END;`,
  `CREATE TABLE task_relations (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     related_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     PRIMARY KEY (task_id, related_task_id),
     CHECK (task_id < related_task_id)
   );
   CREATE INDEX idx_task_relations_related ON task_relations(related_task_id, task_id);`,
  `ALTER TABLE git_pr_snapshots ADD COLUMN last_attempt_at INTEGER;
   ALTER TABLE git_pr_snapshots ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0;`,
  // Parent-fallback links only keep unfinished work accountable; finishing a task releases them on every path.
  `DELETE FROM task_threads WHERE preset_name='Parent thread'
     AND task_id IN (SELECT id FROM tasks WHERE status IN ('done','canceled'));
   CREATE TRIGGER task_parent_fallback_release AFTER UPDATE OF status ON tasks
   WHEN NEW.status IN ('done','canceled') AND OLD.status <> NEW.status
   BEGIN DELETE FROM task_threads WHERE task_id=NEW.id AND preset_name='Parent thread'; END;`,
  `ALTER TABLE tasks ADD COLUMN progress_note TEXT;
   ALTER TABLE tasks ADD COLUMN progress_updated_at TEXT;
   ALTER TABLE tasks ADD COLUMN progress_updated_by TEXT;`,
  // Adds the 3-day auto-archive interval; SQLite can only change a CHECK by rebuilding the table (as in version 12).
  (db: PluginDatabase) => {
    const table = db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get()!;
    const objects = db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_master WHERE tbl_name = 'projects' AND type IN ('index', 'trigger') AND sql IS NOT NULL").all();
    const sql = table.sql.replace("CHECK (auto_archive_after_days IN ('off', '7', '14', '30'))", "CHECK (auto_archive_after_days IN ('off', '3', '7', '14', '30'))");
    if (sql === table.sql) throw new Error("Could not migrate the auto-archive constraint");
    db.exec("CREATE TEMP TABLE projects_archive_backup AS SELECT * FROM projects");
    db.exec("DROP TABLE projects");
    db.exec(sql);
    db.exec("INSERT INTO projects SELECT * FROM projects_archive_backup");
    db.exec("DROP TABLE projects_archive_backup");
    for (const object of objects) db.exec(object.sql);
    if (db.prepare("PRAGMA foreign_key_check").all().length)
      throw new Error("Foreign key check failed during auto-archive migration");
  },
  (db: PluginDatabase) => {
    db.exec("ALTER TABLE tasks DROP COLUMN execution_target; ALTER TABLE tasks DROP COLUMN requester_thread_id;");
    if (db.prepare("PRAGMA foreign_key_check").all().length)
      throw new Error("Foreign key check failed during executor removal");
  },
  `ALTER TABLE projects ADD COLUMN question_link_hosts TEXT;`,
  // 0.43.0 shipped question link hosts and 0.43.1 withdrew them; the column goes with the setting.
  `ALTER TABLE projects DROP COLUMN question_link_hosts;`,
  // 0.47.0 changed the default owner-decision label to "owner decision"; existing projects keep the label they had.
  `UPDATE projects SET workflow_policy = json_set(COALESCE(workflow_policy, '{}'), '$.ownerDecisionLabel', 'решение владельца')
   WHERE workflow_policy IS NULL OR json_type(workflow_policy, '$.ownerDecisionLabel') IS NULL;`,
  // 0.56.0: one numbered, versioned plan per task. Every version keeps its full body; format stays open for later kinds.
  `CREATE TABLE task_plans (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     format TEXT NOT NULL DEFAULT 'markdown',
     version INTEGER NOT NULL CHECK (version >= 1),
     body TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('draft', 'in_review', 'changes_requested', 'approved')),
     updated_at TEXT NOT NULL,
     author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'person')),
     author_thread TEXT CHECK (author_thread IS NULL OR author_thread GLOB 'thr_*'),
     author_name TEXT NOT NULL
   );
   CREATE TABLE task_plan_versions (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     version INTEGER NOT NULL CHECK (version >= 1),
     body TEXT NOT NULL,
     base_version INTEGER NOT NULL CHECK (base_version >= 0),
     op TEXT NOT NULL CHECK (op IN ('create', 'replace', 'section', 'fragment', 'restore')),
     target TEXT,
     summary TEXT NOT NULL,
     author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'person')),
     author_thread TEXT CHECK (author_thread IS NULL OR author_thread GLOB 'thr_*'),
     author_name TEXT NOT NULL,
     added INTEGER NOT NULL DEFAULT 0 CHECK (added >= 0),
     removed INTEGER NOT NULL DEFAULT 0 CHECK (removed >= 0),
     created_at TEXT NOT NULL,
     PRIMARY KEY (task_id, version)
   );`,
  // 0.58.0: the owner's notes on a plan, anchored by quote and context; they outlive plan versions and re-anchor at render time.
  `CREATE TABLE task_plan_notes (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     number INTEGER NOT NULL CHECK (number >= 1),
     kind TEXT NOT NULL CHECK (kind IN ('comment', 'remove', 'general')),
     exact TEXT,
     prefix TEXT,
     suffix TEXT,
     heading_path TEXT,
     made_on_version INTEGER NOT NULL CHECK (made_on_version >= 1),
     body TEXT NOT NULL DEFAULT '',
     state TEXT NOT NULL CHECK (state IN ('draft', 'sent', 'addressed', 'resolved')),
     sent_in_version INTEGER,
     sent_at TEXT,
     reply TEXT,
     reply_by TEXT,
     replied_at TEXT,
     addressed_in_version INTEGER,
     author_name TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (task_id, number)
   );`,
  // 0.59.0: planning is a project setting (optional only where plans already exist); a plan names its approver (null = the owner, so existing plans stay reviewable by the owner), and every
  // review attempt is kept. Notes remember whether the owner or a reviewer thread wrote them.
  `ALTER TABLE task_plans ADD COLUMN reviewer_kind TEXT CHECK (reviewer_kind IS NULL OR reviewer_kind IN ('owner', 'thread'));
   ALTER TABLE task_plans ADD COLUMN reviewer_thread TEXT;
   ALTER TABLE task_plans ADD COLUMN review_version INTEGER;
   ALTER TABLE task_plan_notes ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'person' CHECK (author_kind IN ('person', 'thread'));
   ALTER TABLE task_plan_notes ADD COLUMN author_thread TEXT;
   CREATE TABLE task_plan_reviews (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     version INTEGER NOT NULL CHECK (version >= 1),
     reviewer_kind TEXT NOT NULL CHECK (reviewer_kind IN ('owner', 'thread')),
     reviewer_thread TEXT,
     submitted_by_thread TEXT,
     submitted_at TEXT NOT NULL,
     outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'changes_requested', 'approved', 'superseded', 'reassigned')),
     decided_at TEXT,
     decided_by TEXT
   );
   CREATE INDEX idx_task_plan_reviews_task ON task_plan_reviews(task_id, id);
   ALTER TABLE projects ADD COLUMN planning TEXT CHECK (planning IN ('off', 'optional', 'required'));
   ALTER TABLE projects ADD COLUMN plan_flags_initialized INTEGER NOT NULL DEFAULT 0 CHECK (plan_flags_initialized IN (0, 1));
   ALTER TABLE projects ADD COLUMN planning_changed_at TEXT;
   ALTER TABLE projects ADD COLUMN planning_previous TEXT CHECK (planning_previous IS NULL OR planning_previous IN ('off', 'optional', 'required'));
   UPDATE projects SET planning = 'optional' WHERE id IN (SELECT t.project_id FROM tasks t JOIN task_plans p ON p.task_id = t.id);`,
  // 0.60.0: threads of closed cards. A link records whether Work Board spawned its session and who wrote it; a closure
  // records each open -> closed change with a snapshot of the card's links, the archive action and the notice state of each.
  `ALTER TABLE task_threads ADD COLUMN created_for_task INTEGER NOT NULL DEFAULT 0 CHECK (created_for_task IN (0, 1));
   ALTER TABLE task_threads ADD COLUMN link_origin TEXT CHECK (link_origin IS NULL OR link_origin IN
     ('delegate_spawn', 'delegate_existing', 'scheduled_spawn', 'scheduled_existing', 'discovery', 'parent', 'manual'));
   CREATE TABLE task_closures (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     closed_at TEXT NOT NULL,
     closed_by_thread TEXT,
     reopened_at TEXT
   );
   CREATE INDEX idx_task_closures_task ON task_closures(task_id);
   CREATE TABLE closure_threads (
     closure_id TEXT NOT NULL REFERENCES task_closures(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL,
     link_id TEXT,
     live_status TEXT NOT NULL,
     link_origin TEXT,
     link_created INTEGER NOT NULL DEFAULT 0,
     action TEXT NOT NULL CHECK (action IN ('candidate', 'on_idle', 'evaluating', 'archiving', 'archived', 'kept')),
     reason TEXT,
     attempt_id TEXT,
     seen_active INTEGER NOT NULL DEFAULT 0 CHECK (seen_active IN (0, 1)),
     self_notice TEXT NOT NULL DEFAULT 'none' CHECK (self_notice IN ('none', 'sending', 'sent', 'failed', 'unknown')),
     parent_notice TEXT NOT NULL DEFAULT 'none' CHECK (parent_notice IN ('none', 'sending', 'sent', 'failed', 'unknown')),
     self_attempts INTEGER NOT NULL DEFAULT 0,
     parent_attempts INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (closure_id, thread_id)
   );
   CREATE INDEX idx_closure_threads_thread ON closure_threads(thread_id);
   ALTER TABLE projects ADD COLUMN archive_threads_on_close TEXT NOT NULL DEFAULT 'on' CHECK (archive_threads_on_close IN ('on', 'off'));
   ALTER TABLE projects ADD COLUMN archive_reviewer_on_approval TEXT NOT NULL DEFAULT 'on' CHECK (archive_reviewer_on_approval IN ('on', 'off'));
   ALTER TABLE task_plan_reviews ADD COLUMN dedicated_reviewer INTEGER NOT NULL DEFAULT 0 CHECK (dedicated_reviewer IN (0, 1));
   ALTER TABLE task_plan_reviews ADD COLUMN archive_state TEXT CHECK (archive_state IS NULL OR archive_state IN ('pending', 'archiving', 'archived', 'kept'));
   ALTER TABLE task_plan_reviews ADD COLUMN archive_seen_active INTEGER NOT NULL DEFAULT 0;`,
  // 0.61.0: the attention ledger for manager notices. Local state only (never exported): per-tracker revision counter, the
  // off/shadow/live selector with its transition, handback and ack records, occurrences, delivery attempts and observations.
  `CREATE TABLE IF NOT EXISTS attention_rev (tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, rev INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS attention_modes (
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     bound_tracker_id TEXT,
     bound_bb_project_id TEXT,
     effective_mode TEXT NOT NULL DEFAULT 'off' CHECK (effective_mode IN ('off', 'shadow', 'live')),
     effective_generation INTEGER NOT NULL DEFAULT 0,
     requested_mode TEXT CHECK (requested_mode IS NULL OR requested_mode IN ('shadow', 'live')),
     requested_generation INTEGER,
     transition_token TEXT,
     transition_direction TEXT CHECK (transition_direction IS NULL OR transition_direction IN ('to_live', 'to_shadow')),
     transition_state TEXT CHECK (transition_state IS NULL OR transition_state IN ('preparing', 'ready')),
     ready_at TEXT,
     ready_rev INTEGER,
     parity_reviewed INTEGER NOT NULL DEFAULT 0 CHECK (parity_reviewed IN (0, 1)),
     shadow_started_at TEXT,
     changed_at TEXT,
     previous_mode TEXT,
     PRIMARY KEY (tracker_id, kind)
   );
   CREATE TABLE IF NOT EXISTS attention_handback (
     tracker_id TEXT NOT NULL, kind TEXT NOT NULL, generation INTEGER NOT NULL, occurrence_id TEXT NOT NULL,
     -- The key the card had when the handback became ready: a published handback never changes under its token.
     task_key TEXT NOT NULL,
     PRIMARY KEY (tracker_id, kind, generation, occurrence_id)
   );
   CREATE TABLE IF NOT EXISTS attention_acks (
     tracker_id TEXT NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL, generation INTEGER NOT NULL, direction TEXT NOT NULL,
     fence_id TEXT NOT NULL, ids_hash TEXT NOT NULL, result_json TEXT NOT NULL,
     PRIMARY KEY (tracker_id, kind, token)
   );
   CREATE TABLE IF NOT EXISTS manager_attention (
     id TEXT PRIMARY KEY,
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL,
     task_key TEXT NOT NULL,
     kind TEXT NOT NULL,
     signal TEXT NOT NULL,
     first_seen_at TEXT NOT NULL,
     eligible_at TEXT NOT NULL,
     cleared_at TEXT,
     retired_reason TEXT,
     sweep_baselined_generation INTEGER,
     created_rev INTEGER NOT NULL,
     rev INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_manager_attention_rev ON manager_attention(tracker_id, kind, rev);
   CREATE INDEX IF NOT EXISTS idx_manager_attention_task ON manager_attention(task_id, kind, signal, cleared_at);
   CREATE TABLE IF NOT EXISTS attention_attempts (
     attempt_id TEXT PRIMARY KEY,
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     generation INTEGER NOT NULL,
     batch_id TEXT NOT NULL UNIQUE,
     recipient_thread_id TEXT NOT NULL,
     recipient_source TEXT NOT NULL CHECK (recipient_source IN ('manager', 'sweep_fallback', 'parent')),
     started_at TEXT NOT NULL,
     transport_started_at TEXT,
     outcome TEXT NOT NULL CHECK (outcome IN ('claimed', 'sending', 'appended', 'queued', 'inline', 'failed', 'unknown')),
     queued_message_id TEXT,
     inline_event_ref TEXT,
     accepted_at TEXT,
     disposition TEXT CHECK (disposition IS NULL OR disposition IN ('waived_loss', 'retry')),
     disposition_at TEXT,
     error TEXT,
     -- Where the history search for this attempt's marker got to, so passes continue instead of restarting.
     recovery_cursor TEXT,
     rev INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_attention_attempts_rev ON attention_attempts(tracker_id, kind, rev);
   CREATE TABLE IF NOT EXISTS attention_attempt_items (
     attempt_id TEXT NOT NULL REFERENCES attention_attempts(attempt_id) ON DELETE CASCADE,
     occurrence_id TEXT NOT NULL,
     PRIMARY KEY (attempt_id, occurrence_id)
   );
   CREATE INDEX IF NOT EXISTS idx_attention_attempt_items_occurrence ON attention_attempt_items(occurrence_id);
   CREATE TABLE IF NOT EXISTS attention_observations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, at TEXT NOT NULL, task_id TEXT NOT NULL, signal TEXT NOT NULL,
     validity TEXT NOT NULL CHECK (validity IN ('valid', 'unknown')), rev INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_attention_observations_rev ON attention_observations(tracker_id, kind, rev);
   CREATE TABLE IF NOT EXISTS attention_unknown (tracker_id TEXT NOT NULL, kind TEXT NOT NULL, task_id TEXT NOT NULL, signal TEXT NOT NULL, PRIMARY KEY (tracker_id, kind, task_id, signal));
   CREATE TABLE IF NOT EXISTS attention_manager (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     manager TEXT, changed_at TEXT, previous TEXT
   );`,
  // 0.62.0: a project that already plans gets a Planning status (see settlePlanningStatuses). The log is bound per run.
  (db: PluginDatabase, log: Log) => settlePlanningStatuses(db, log),
  // 0.64.0: the repository-check runner (checks/). Local state only (never exported), keyed by tracker. Every staged report and
  // committed snapshot records the bb project it belongs to, so a relink never applies state recorded for another project; history rows are keyed by it too.
  `CREATE TABLE IF NOT EXISTS checks_config (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
     enabled_changed_at TEXT,
     enabled_previous INTEGER,
     branch TEXT, script TEXT, args TEXT, interval_minutes INTEGER, timeout_seconds INTEGER, snapshots INTEGER
   );
   CREATE TABLE IF NOT EXISTS checks_state (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     value TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS checks_delivery (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     committed BLOB,
     committed_project TEXT,
     report_id TEXT,
     pending_project TEXT,
     pending_exit INTEGER,
     pending_tick TEXT,
     pending_body TEXT,
     pending_snapshot BLOB,
     pending_at TEXT
   );
   CREATE TABLE IF NOT EXISTS checks_attempts (
     attempt_id TEXT PRIMARY KEY,
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     report_id TEXT NOT NULL,
     tick_id TEXT NOT NULL,
     bb_project_id TEXT NOT NULL,
     manager_thread_id TEXT NOT NULL,
     marker TEXT NOT NULL UNIQUE,
     started_at TEXT NOT NULL,
     transport_started_at TEXT,
     pending_since TEXT,
     outcome TEXT NOT NULL CHECK (outcome IN ('sending', 'appended', 'queued', 'inline', 'failed', 'unknown', 'superseded')),
     queued_message_id TEXT,
     inline_event_ref TEXT,
     accepted_at TEXT,
     error TEXT,
     recovery_cursor TEXT
   );
   CREATE INDEX IF NOT EXISTS idx_checks_attempts_report ON checks_attempts(tracker_id, report_id, started_at);
   CREATE TABLE IF NOT EXISTS checks_ticks (
     tick TEXT PRIMARY KEY, tracker_id TEXT NOT NULL, project TEXT NOT NULL, at INTEGER NOT NULL,
     executed INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0, repeated INTEGER NOT NULL DEFAULT 0,
     suppressed INTEGER NOT NULL DEFAULT 0, refresh_failed INTEGER NOT NULL DEFAULT 0, script_failed INTEGER NOT NULL DEFAULT 0,
     delivery_failed INTEGER NOT NULL DEFAULT 0, delivery_unknown INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX IF NOT EXISTS idx_checks_ticks_tracker_at ON checks_ticks(tracker_id, project, at);
   CREATE TABLE IF NOT EXISTS checks_items (
     tracker_id TEXT NOT NULL, project TEXT NOT NULL, fingerprint TEXT NOT NULL, kind TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
     PRIMARY KEY (tracker_id, project, fingerprint)
   );
   CREATE INDEX IF NOT EXISTS idx_checks_items_tracker_first ON checks_items(tracker_id, project, first_at);`,
  // 0.70.0: plan debt. An episode is one stretch of a card working without an approved plan; its events and notices form the reminder outbox.
  // The backfill opens an episode for each card already in debt, dated at install: history cannot prove when it entered the zone.
  (db: PluginDatabase) => {
    db.exec(`CREATE TABLE plan_debt_episodes (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
       since TEXT NOT NULL,
       ended_at TEXT
     );
     CREATE UNIQUE INDEX idx_plan_debt_open ON plan_debt_episodes(task_id) WHERE ended_at IS NULL;
     CREATE TABLE plan_debt_events (
       episode_id INTEGER NOT NULL REFERENCES plan_debt_episodes(id) ON DELETE CASCADE,
       trigger TEXT NOT NULL,
       created_at TEXT NOT NULL,
       expanded INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (episode_id, trigger)
     );
     CREATE TABLE plan_debt_notices (
       episode_id INTEGER NOT NULL REFERENCES plan_debt_episodes(id) ON DELETE CASCADE,
       trigger TEXT NOT NULL,
       destination TEXT NOT NULL,
       marker TEXT NOT NULL UNIQUE,
       state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'unknown')),
       attempts INTEGER NOT NULL DEFAULT 0,
       last_error TEXT,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (episode_id, trigger, destination)
     );`);
    const now = new Date().toISOString();
    const open = db.prepare("INSERT INTO plan_debt_episodes (task_id, since) VALUES (?, ?)");
    const cards = db.prepare<[], { id: string; type: string; status: string; archived_at: string | null; planning: string | null; statuses: string | null; workflow_policy: string | null; plan_state: PlanState | null }>(
      `SELECT t.id, t.type, t.status, t.archived_at, p.planning, p.statuses, p.workflow_policy, pl.state AS plan_state FROM tasks t JOIN projects p ON p.id = t.project_id
       LEFT JOIN task_plans pl ON pl.task_id = t.id WHERE p.planning = 'required'`,
    ).all();
    for (const card of cards)
      if (hasPlanDebt({ planning: card.planning, workflowPolicy: card.workflow_policy ? JSON.parse(card.workflow_policy) : null, statuses: card.statuses ? JSON.parse(card.statuses) : null }, { type: card.type, status: card.status, archivedAt: card.archived_at }, card.plan_state)) open.run(card.id, now);
  },
  // 0.70.0: the marker search of an unresolved plan-debt notice resumes from its cursor on the next drain.
  `ALTER TABLE plan_debt_notices ADD COLUMN cursor TEXT;`,
  // 0.70.0: the recipients of an event are fixed when it is first expanded; `candidates` holds the executor threads whose state is still unread.
  `ALTER TABLE plan_debt_events ADD COLUMN candidates TEXT;`,
  // 0.71.0: the runner-ownership row of a bb project and the handoff ids of a transfer with Sweep. No longer read or written since Sweep was retired; rows stay as history.
  `CREATE TABLE IF NOT EXISTS checks_runner_owner (
     bb_project_id TEXT PRIMARY KEY,
     owner TEXT NOT NULL CHECK (owner IN ('sweep', 'work-board')),
     tracker_id TEXT,
     sent_id TEXT,
     sent_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (sent_confirmed IN (0, 1)),
     received_id TEXT,
     updated_at TEXT NOT NULL
   );`,
  // Repository checks: a notice is a second delivery route for the staged report, recorded like a manager attempt (checks/notice.ts).
  // `tick_id` is the original staged tick and the idempotency key at the receiver; `ticks.notices` counts reports delivered as a notice.
  (db: PluginDatabase) => {
    db.exec(`CREATE TABLE IF NOT EXISTS checks_notice_attempts (
     attempt_id TEXT PRIMARY KEY,
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     report_id TEXT NOT NULL,
     tick_id TEXT NOT NULL,
     bb_project_id TEXT NOT NULL,
     manager_thread_id TEXT,
     started_at TEXT NOT NULL,
     outcome TEXT NOT NULL CHECK (outcome IN ('sending', 'accepted', 'refused', 'unavailable', 'unknown', 'superseded')),
     notice_id TEXT,
     accepted_at TEXT,
     error TEXT,
     passes INTEGER NOT NULL DEFAULT 0,
     first_error_at TEXT
   );
   CREATE INDEX IF NOT EXISTS idx_checks_notice_attempts_report ON checks_notice_attempts(tracker_id, report_id, started_at);
   `);
    // Guarded so a re-run of the migrations (a partly reset version table) stays harmless.
    if (!db.prepare<[], { name: string }>("PRAGMA table_info(checks_ticks)").all().some((column) => column.name === "notices")) db.exec("ALTER TABLE checks_ticks ADD COLUMN notices INTEGER NOT NULL DEFAULT 0");
  },
  // Reverse PR-link lookups (snapshot writes, orphan cleanup) start from the identity; the primary key starts with task_id.
  `CREATE INDEX IF NOT EXISTS idx_task_pr_links_identity ON task_pr_links(identity, task_id);`,
  // 0.74.0: the latest return from live to shadow (a `to_shadow` acknowledgement) whose stale-status lines the checks runner has resent
  // (checks/service.ts). Local only, never exported. Seeded with every existing return, so the upgrade alone resends nothing. Acknowledgements
  // that no current mode row has reached go first: a deleted tracker (restored or not) starts its generations over and must not inherit them.
  `CREATE TABLE IF NOT EXISTS checks_stale_rollback (tracker_id TEXT PRIMARY KEY, consumed_generation INTEGER NOT NULL);
   DELETE FROM attention_acks WHERE NOT EXISTS (SELECT 1 FROM attention_modes m WHERE m.tracker_id=attention_acks.tracker_id AND m.kind=attention_acks.kind AND m.effective_generation >= attention_acks.generation);
   INSERT OR IGNORE INTO checks_stale_rollback (tracker_id, consumed_generation)
   SELECT tracker_id, MAX(generation) FROM attention_acks WHERE kind='stale-status' AND direction='to_shadow' GROUP BY tracker_id;`,
  // A closed card's notice goes out only when a turn changed the session's files (closure/service.ts): each turn start
  // reserves a generation and stores the environment's Git fingerprint; its idle compares and records the work fact.
  `ALTER TABLE closure_threads ADD COLUMN turn_generation INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE closure_threads ADD COLUMN turn_baseline TEXT;
   ALTER TABLE closure_threads ADD COLUMN turn_baseline_at TEXT;
   ALTER TABLE closure_threads ADD COLUMN work_seen INTEGER NOT NULL DEFAULT 0 CHECK (work_seen IN (0, 1));`,
  // Linked-PR lifecycle events (git-sync/events.ts). State, once-keys and waits are keyed by the PR's immutable remote id, so a
  // repository rename keeps them; a state row exists only after the first successful observation, which baselines without sending.
  `CREATE TABLE IF NOT EXISTS pr_event_settings (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     events TEXT NOT NULL DEFAULT 'on' CHECK (events IN ('on', 'off')),
     manager TEXT NOT NULL DEFAULT 'off' CHECK (manager IN ('on', 'off'))
   );
   CREATE TABLE IF NOT EXISTS pr_event_state (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     remote_id TEXT NOT NULL,
     initialized_at TEXT NOT NULL,
     verdict_key TEXT,
     queue_entry TEXT,
     queue_seen_at TEXT,
     merge_sha TEXT,
     merge_seen_at TEXT,
     unlinked_at TEXT,
     PRIMARY KEY (project_id, remote_id)
   );
   CREATE TABLE IF NOT EXISTS pr_events (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     remote_id TEXT NOT NULL,
     identity TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('ci', 'queue_removed', 'merged', 'deployed', 'deploy_wait_ended')),
     once_key TEXT NOT NULL,
     payload TEXT NOT NULL,
     created_at TEXT NOT NULL,
     UNIQUE (project_id, remote_id, kind, once_key)
   );
   CREATE TABLE IF NOT EXISTS pr_event_deliveries (
     id TEXT PRIMARY KEY,
     event_id TEXT NOT NULL REFERENCES pr_events(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     role TEXT NOT NULL CHECK (role IN ('session', 'manager')),
     state TEXT NOT NULL,
     thread_id TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     claimed_at TEXT,
     claim_owner TEXT,
     transport_started_at TEXT,
     marker TEXT,
     cursor TEXT,
     searched_at TEXT,
     lookup_failures INTEGER NOT NULL DEFAULT 0,
     next_attempt_at TEXT,
     error TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (event_id, task_id, role)
   );
   CREATE INDEX IF NOT EXISTS idx_pr_event_deliveries_state ON pr_event_deliveries(state, created_at);
   CREATE INDEX IF NOT EXISTS idx_pr_event_deliveries_task ON pr_event_deliveries(task_id, created_at);
   CREATE TABLE IF NOT EXISTS pr_deploy_waits (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     remote_id TEXT NOT NULL,
     identity TEXT NOT NULL,
     repository TEXT NOT NULL,
     number INTEGER NOT NULL,
     base_branch TEXT NOT NULL,
     merge_sha TEXT NOT NULL,
     merged_at TEXT NOT NULL,
     deadline TEXT NOT NULL,
     workflows TEXT NOT NULL,
     days INTEGER NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('waiting', 'satisfied', 'deployed', 'expired', 'unverifiable')),
     baseline_at TEXT,
     walk TEXT,
     kept TEXT NOT NULL DEFAULT '[]',
     found TEXT,
     final_passes INTEGER NOT NULL DEFAULT 0,
     next_sweep_at TEXT,
     settled_at TEXT,
     PRIMARY KEY (project_id, remote_id)
   );`,
  // Orders deployment waits least recently swept first, so a capped sweep gives every wait a turn.
  `ALTER TABLE pr_deploy_waits ADD COLUMN swept_at TEXT;`,
  // A PR message held for an owner keeps its deadline through retries and recovery; an owner designation marks it woken.
  `ALTER TABLE pr_event_deliveries ADD COLUMN held_until TEXT;
   ALTER TABLE pr_event_deliveries ADD COLUMN woken_at TEXT;`,
  // The known queue entry's enqueue time pairs its departure with its own add and removal on the timeline.
  `ALTER TABLE pr_event_state ADD COLUMN queue_enqueued_at TEXT;`,
  `ALTER TABLE projects ADD COLUMN check_readiness TEXT NOT NULL DEFAULT 'off' CHECK (check_readiness IN ('off', 'on'));`,
  `DROP TRIGGER IF EXISTS task_scheduled_status;`,
  `ALTER TABLE projects ADD COLUMN done_requires_review TEXT NOT NULL DEFAULT 'off' CHECK (done_requires_review IN ('off','on'));
   CREATE TABLE task_review_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('status','approval')),
     status TEXT
   );
   CREATE INDEX task_review_log_order ON task_review_log(task_id, id);
   INSERT INTO task_review_log(task_id, kind)
     SELECT task_id, 'approval' FROM comments
     WHERE json_extract(evidence,'$.kind')='review' AND json_extract(evidence,'$.verdict')='approve' ORDER BY rowid;
   INSERT INTO task_review_log(task_id, kind, status) SELECT id, 'status', status FROM tasks;
   CREATE TRIGGER task_review_initial AFTER INSERT ON tasks BEGIN
     INSERT INTO task_review_log(task_id, kind, status) VALUES (NEW.id, 'status', NEW.status);
   END;
   CREATE TRIGGER task_review_status AFTER UPDATE OF status ON tasks WHEN NEW.status <> OLD.status BEGIN
     INSERT INTO task_review_log(task_id, kind, status) VALUES (NEW.id, 'status', NEW.status);
   END;
   CREATE TRIGGER task_review_approval AFTER INSERT ON comments
   WHEN json_extract(NEW.evidence,'$.kind')='review' AND json_extract(NEW.evidence,'$.verdict')='approve' BEGIN
     INSERT INTO task_review_log(task_id, kind) VALUES (NEW.task_id, 'approval');
   END;`,
  `ALTER TABLE projects ADD COLUMN check_receipt TEXT;
   CREATE TABLE check_receipt_verdicts (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     verdict TEXT NOT NULL, task_id TEXT NOT NULL, question_id TEXT NOT NULL,
     revision INTEGER NOT NULL, comment_id TEXT NOT NULL,
     PRIMARY KEY(project_id, verdict)
   );
   CREATE INDEX receipt_verdicts_card ON check_receipt_verdicts(task_id, comment_id);`,
  `ALTER TABLE checks_config ADD COLUMN remote TEXT;`,
  // Pause state and experiment data are local and deliberately excluded from archives.
  `CREATE TABLE task_pauses (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     source TEXT NOT NULL CHECK(source IN ('manual','auto')), signal TEXT NOT NULL,
     thread_id TEXT NOT NULL, reason TEXT NOT NULL, started_at TEXT NOT NULL,
     until TEXT, applied INTEGER NOT NULL CHECK(applied IN (0,1)),
     UNIQUE(task_id, signal, thread_id)
   );
   CREATE UNIQUE INDEX task_pauses_manual ON task_pauses(task_id) WHERE signal='manual';
   CREATE TABLE pause_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, task_id TEXT,
     task_key TEXT, at TEXT NOT NULL, event TEXT NOT NULL, source TEXT, signal TEXT,
     end_reason TEXT, thread_id TEXT, previous_threads TEXT, arm TEXT, applied INTEGER,
     until TEXT, detail TEXT
   );
   CREATE INDEX pause_log_project_at ON pause_log(project_id, at);
   CREATE TABLE pause_latches (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, thread_id TEXT NOT NULL,
     release_on TEXT NOT NULL CHECK(release_on IN ('idle','cleared')),
     PRIMARY KEY(task_id, thread_id)
   );
   CREATE TABLE pause_modes (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     mode TEXT NOT NULL CHECK(mode IN ('off','ab','on')), changed_at TEXT NOT NULL
   );
   CREATE TABLE pause_samples (
     at TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, arm TEXT NOT NULL,
     status TEXT NOT NULL, in_scope INTEGER NOT NULL, held INTEGER NOT NULL,
     waiting_owner INTEGER NOT NULL, paused INTEGER NOT NULL, worked INTEGER NOT NULL,
     PRIMARY KEY(project_id, task_id, at)
   );
   CREATE INDEX pause_samples_project_at ON pause_samples(project_id, at);
   ALTER TABLE task_threads ADD COLUMN last_working_at TEXT;
   ALTER TABLE manager_attention ADD COLUMN executor_state TEXT CHECK(executor_state IS NULL OR executor_state IN ('pending','sending','sent','none','failed','unknown'));
   ALTER TABLE manager_attention ADD COLUMN executor_at TEXT;
   CREATE TRIGGER task_pause_status_guard BEFORE UPDATE OF status ON tasks
   WHEN NEW.status <> OLD.status AND EXISTS (
     SELECT 1 FROM task_pauses WHERE task_id=OLD.id AND applied=1 AND signal IN ('manual','background')
   ) BEGIN SELECT RAISE(ABORT, 'end applied pauses before changing status'); END;`,
  `CREATE TABLE pause_sample_runs (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     at TEXT NOT NULL, PRIMARY KEY(project_id,at)
   );`,
  `ALTER TABLE pause_log ADD COLUMN signal_thread_id TEXT;`,
  `CREATE TABLE project_pr_history (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     first_linked_at TEXT NOT NULL
   );
   INSERT OR IGNORE INTO project_pr_history(project_id, first_linked_at)
     SELECT t.project_id, COALESCE(MIN(json_extract(l.payload,'$.createdAt')), strftime('%Y-%m-%dT%H:%M:%fZ','now'))
     FROM task_pr_links l JOIN tasks t ON t.id=l.task_id GROUP BY t.project_id;
   CREATE TRIGGER project_pr_history_insert AFTER INSERT ON task_pr_links BEGIN
     INSERT OR IGNORE INTO project_pr_history(project_id, first_linked_at)
       SELECT project_id, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM tasks WHERE id=NEW.task_id;
   END;
   CREATE TRIGGER project_pr_history_move AFTER UPDATE OF project_id ON tasks
   WHEN NEW.project_id <> OLD.project_id AND EXISTS(SELECT 1 FROM task_pr_links WHERE task_id=NEW.id) BEGIN
     INSERT OR IGNORE INTO project_pr_history(project_id, first_linked_at)
       VALUES (NEW.project_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
   END;`,
  // Review evidence for Done (local, never exported like task_review_log): author threads, the automatic-review marker,
  // the gate's decision record and an append-only history of PR link roles. The review log learns which comment an approval is.
  (db: PluginDatabase) => {
    db.exec(`
      ALTER TABLE task_review_log ADD COLUMN comment_id TEXT;
      ALTER TABLE task_review_log ADD COLUMN at TEXT;
      DROP TRIGGER task_review_initial;
      DROP TRIGGER task_review_status;
      DROP TRIGGER task_review_approval;
      CREATE TRIGGER task_review_initial AFTER INSERT ON tasks BEGIN
        INSERT INTO task_review_log(task_id, kind, status, at) VALUES (NEW.id, 'status', NEW.status, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      END;
      CREATE TRIGGER task_review_status AFTER UPDATE OF status ON tasks WHEN NEW.status <> OLD.status BEGIN
        INSERT INTO task_review_log(task_id, kind, status, at) VALUES (NEW.id, 'status', NEW.status, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      END;
      CREATE TRIGGER task_review_approval AFTER INSERT ON comments
      WHEN (json_extract(NEW.evidence,'$.kind')='review' AND json_extract(NEW.evidence,'$.verdict')='approve')
        OR (json_extract(NEW.evidence,'$.kind')='qa' AND json_extract(NEW.evidence,'$.verdict')='pass') BEGIN
        INSERT INTO task_review_log(task_id, kind, comment_id, at) VALUES (NEW.task_id, 'approval', NEW.id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      END;
      CREATE TABLE pr_author_threads (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        identity TEXT NOT NULL, thread_id TEXT NOT NULL, first_seen_at TEXT NOT NULL,
        PRIMARY KEY(project_id, identity, thread_id)
      );
      CREATE TABLE pr_review_moves (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        identity TEXT NOT NULL, reviewed_head TEXT, state TEXT NOT NULL CHECK (state IN ('open','not_open')),
        PRIMARY KEY(task_id, identity)
      );
      CREATE TABLE review_gate_decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, task_id TEXT NOT NULL, mover TEXT NOT NULL,
        path TEXT NOT NULL CHECK (path IN ('A','B')), result TEXT NOT NULL CHECK (result IN ('passed','refused')), detail TEXT NOT NULL
      );
      CREATE INDEX review_gate_decisions_task ON review_gate_decisions(task_id, id);
      CREATE TABLE pr_link_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, identity TEXT NOT NULL, at TEXT NOT NULL,
        role TEXT, confirmed INTEGER NOT NULL, excluded INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX pr_link_history_link ON pr_link_history(task_id, identity, id);
      INSERT INTO pr_link_history(task_id, identity, at, role, confirmed, excluded)
        SELECT task_id, identity, strftime('%Y-%m-%dT%H:%M:%fZ','now'), json_extract(payload,'$.role'),
          COALESCE(json_extract(payload,'$.confirmed'),0), COALESCE(json_extract(payload,'$.excluded'),0) FROM task_pr_links;
      CREATE TRIGGER pr_link_history_insert AFTER INSERT ON task_pr_links BEGIN
        INSERT INTO pr_link_history(task_id, identity, at, role, confirmed, excluded)
        VALUES (NEW.task_id, NEW.identity, strftime('%Y-%m-%dT%H:%M:%fZ','now'), json_extract(NEW.payload,'$.role'),
          COALESCE(json_extract(NEW.payload,'$.confirmed'),0), COALESCE(json_extract(NEW.payload,'$.excluded'),0));
      END;
      CREATE TRIGGER pr_link_history_update AFTER UPDATE ON task_pr_links
      WHEN json_extract(NEW.payload,'$.role') IS NOT json_extract(OLD.payload,'$.role')
        OR COALESCE(json_extract(NEW.payload,'$.confirmed'),0) <> COALESCE(json_extract(OLD.payload,'$.confirmed'),0)
        OR COALESCE(json_extract(NEW.payload,'$.excluded'),0) <> COALESCE(json_extract(OLD.payload,'$.excluded'),0) BEGIN
        INSERT INTO pr_link_history(task_id, identity, at, role, confirmed, excluded)
        VALUES (NEW.task_id, NEW.identity, strftime('%Y-%m-%dT%H:%M:%fZ','now'), json_extract(NEW.payload,'$.role'),
          COALESCE(json_extract(NEW.payload,'$.confirmed'),0), COALESCE(json_extract(NEW.payload,'$.excluded'),0));
      END;
      CREATE TRIGGER pr_link_history_delete AFTER DELETE ON task_pr_links BEGIN
        INSERT INTO pr_link_history(task_id, identity, at, role, confirmed, excluded, deleted)
        VALUES (OLD.task_id, OLD.identity, strftime('%Y-%m-%dT%H:%M:%fZ','now'), json_extract(OLD.payload,'$.role'),
          COALESCE(json_extract(OLD.payload,'$.confirmed'),0), COALESCE(json_extract(OLD.payload,'$.excluded'),0), 1);
      END;
    `);
    backfillApprovalComments(db);
  },
  // Derived: the open checks held back by an earlier failed check of their card (shared/check-flow.ts), so SQL readers can skip them.
  (db: PluginDatabase) => {
    db.exec(CREATE_HOLDS_TABLE);
    rebuildCheckFlow(db);
  },
  // The manual work queue of an executor thread, its change log, the next-card notices, and the queue trial's coverage and samples.
  `CREATE TABLE task_queue (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL,
     position INTEGER NOT NULL CHECK(position >= 1),
     added_by TEXT NOT NULL,
     added_at TEXT NOT NULL
   );
   CREATE INDEX idx_task_queue_thread ON task_queue(project_id, thread_id, position);
   CREATE TABLE task_queue_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     change_id TEXT NOT NULL,
     at TEXT NOT NULL,
     project_id TEXT NOT NULL,
     thread_id TEXT,
     task_id TEXT,
     action TEXT NOT NULL CHECK(action IN ('add','move','remove','advance','mode')),
     actor TEXT NOT NULL,
     cause TEXT,
     old_position INTEGER,
     new_position INTEGER
   );
   CREATE INDEX idx_task_queue_log_project ON task_queue_log(project_id, at);
   CREATE TABLE task_queue_notices (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     from_task TEXT NOT NULL,
     to_task TEXT NOT NULL,
     created_at TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','failed','unknown')),
     attempts INTEGER NOT NULL DEFAULT 0,
     from_key TEXT NOT NULL,
     reason TEXT NOT NULL
   );
   CREATE TABLE queue_modes (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     mode TEXT NOT NULL CHECK(mode IN ('off','trial','on')),
     changed_at TEXT NOT NULL
   );
   CREATE TABLE queue_trial_coverage (
     at TEXT NOT NULL,
     project_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     mode TEXT NOT NULL,
     arm TEXT NOT NULL,
     interval_ms INTEGER NOT NULL,
     PRIMARY KEY(project_id, thread_id, at)
   );
   CREATE TABLE queue_trial_samples (
     at TEXT NOT NULL,
     project_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     task_id TEXT NOT NULL,
     status TEXT NOT NULL,
     linked INTEGER NOT NULL,
     queue_position INTEGER,
     PRIMARY KEY(project_id, thread_id, task_id, at)
   );
   CREATE INDEX idx_queue_trial_samples_task ON queue_trial_samples(task_id, at);
   ALTER TABLE task_dependencies ADD COLUMN created_at TEXT;
   -- When the queue shipped: the trial window and its pre-release baseline are anchored here (a later project starts at its creation).
   CREATE TABLE queue_rollout (id INTEGER PRIMARY KEY CHECK(id=1), at TEXT NOT NULL);
   INSERT INTO queue_rollout(id, at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
   CREATE TABLE queue_trial_scans (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, at TEXT NOT NULL);`,
  `CREATE TABLE attention_withdrawals (
    attempt_id TEXT NOT NULL REFERENCES attention_attempts(attempt_id) ON DELETE CASCADE,
    occurrence_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','done')),
    at TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (attempt_id, occurrence_id)
  );`,
  `CREATE TABLE task_idempotency (project_id TEXT NOT NULL, key TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (project_id, key));`,
  `ALTER TABLE checks_config ADD COLUMN reminder_hours INTEGER;`,
  // Owner check answers waiting to be sent to an agent: this machine's delivery state, not card content, so it is not exported.
  `CREATE TABLE check_answer_claims (
    claim_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    body TEXT NOT NULL,
    task_key TEXT NOT NULL,
    claimed_at TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    attempted_at TEXT
  );
  CREATE TABLE check_answer_outbox (
    question_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    comment_id TEXT,
    state TEXT NOT NULL CHECK(state IN ('held','due','sending')),
    claim_id TEXT REFERENCES check_answer_claims(claim_id),
    payload TEXT NOT NULL,
    held_at TEXT,
    PRIMARY KEY (question_id, revision)
  );
  CREATE INDEX check_answer_outbox_task ON check_answer_outbox(task_id, thread_id, state);`,
  // One expiry notice per manual pause (local, never exported). The row is the proof that a notice was owed and the record of what was tried.
  `CREATE TABLE pause_expiry_notices (
     pause_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, setter TEXT NOT NULL,
     reason TEXT NOT NULL, started_at TEXT NOT NULL, until TEXT NOT NULL, expired_at TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown','unknown_on_card','failed_on_card','on_card')),
     attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT
   );`,
  // The start of a manual pause's continuous coverage (Extends and quick re-pauses chain), so the report needs no old log rows.
  `ALTER TABLE task_pauses ADD COLUMN coverage_started_at TEXT;
   ALTER TABLE pause_log ADD COLUMN coverage_started_at TEXT;
   ALTER TABLE pause_log ADD COLUMN pause_started_at TEXT;`,
  // A card's scheduled start (schedule/): this machine's runtime state like held answers, never exported. At most one active start per card.
  `CREATE TABLE scheduled_starts (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL,
     start_at TEXT NOT NULL,
     mode TEXT NOT NULL CHECK(mode IN ('spawn_gate','preset')),
     builder_args TEXT, preset_id TEXT, extra_instructions TEXT,
     setter TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('scheduled','launching','launched','refused','unknown','canceled')),
     launch_id TEXT, policy_error TEXT, attempted_at TEXT, thread_id TEXT, parent_thread_id TEXT,
     attached INTEGER NOT NULL DEFAULT 0, error TEXT, reason_code TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX one_active_start ON scheduled_starts(task_id) WHERE state IN ('scheduled','launching','unknown');
   CREATE INDEX scheduled_starts_due ON scheduled_starts(state, start_at);
   CREATE INDEX scheduled_starts_task ON scheduled_starts(task_id, created_at);
   CREATE TABLE scheduled_start_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, task_key TEXT, project_id TEXT, start_id TEXT,
     at TEXT NOT NULL, event TEXT NOT NULL, actor TEXT, detail TEXT
   );
   CREATE INDEX scheduled_start_log_task ON scheduled_start_log(task_id, id);
   CREATE INDEX scheduled_start_log_project ON scheduled_start_log(project_id, id);
   CREATE TABLE scheduled_start_notices (
     notice_id TEXT PRIMARY KEY, start_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, setter TEXT NOT NULL,
     kind TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown','unknown_on_card','failed_on_card','on_card')),
     attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT
   );
   CREATE TABLE scheduled_start_settings (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, args TEXT NOT NULL);`,
  // A scheduled start can name an agent (provider, model, options as JSON) instead of a preset; its mode stays 'preset', so the CHECK is unchanged.
  `ALTER TABLE scheduled_starts ADD COLUMN agent TEXT;`,
  // The queue trial is gone: a stored 'trial' mode reads as on, and the trial's own tables have no reader or writer. The CHECK on queue_modes still accepts 'trial'; nothing writes it.
  `UPDATE queue_modes SET mode='on' WHERE mode='trial';
   DROP TABLE queue_trial_coverage;
   DROP TABLE queue_trial_samples;
   DROP TABLE queue_trial_scans;
   DROP TABLE queue_rollout;`,
  // The statuses an agent may move a card to Done from (a JSON array of status ids; empty means any); the gate also records a refusal by that rule, path 'S'.
  `ALTER TABLE projects ADD COLUMN done_from_statuses TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE review_gate_decisions RENAME TO review_gate_decisions_old;
   DROP INDEX review_gate_decisions_task;
   CREATE TABLE review_gate_decisions (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, task_id TEXT NOT NULL, mover TEXT NOT NULL,
     path TEXT NOT NULL CHECK (path IN ('A','B','S')), result TEXT NOT NULL CHECK (result IN ('passed','refused')), detail TEXT NOT NULL
   );
   INSERT INTO review_gate_decisions(id, at, task_id, mover, path, result, detail) SELECT id, at, task_id, mover, path, result, detail FROM review_gate_decisions_old;
   DROP TABLE review_gate_decisions_old;
   CREATE INDEX review_gate_decisions_task ON review_gate_decisions(task_id, id);`,
  // The project start queue (queue/start-queue.ts): a manual start (Start now) is marked so no sweep ever launches it again, and the one-time reminder
  // to the manager has a row per card and stay in the queue (the add's change id); canceled rows do not count as a reminder.
  `ALTER TABLE scheduled_starts ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE task_start_reminders (
     reminder_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, task_key TEXT NOT NULL,
     stay_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('ready','capacity_unknown')), detail TEXT NOT NULL, setter TEXT NOT NULL, created_at TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown','unknown_on_card','failed_on_card','on_card','canceled')),
     attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT
   );
   CREATE UNIQUE INDEX one_start_reminder ON task_start_reminders(task_id, stay_id) WHERE state<>'canceled';`,
  // The manual start of a card to the session whose queue it is first in (queue/executor-start.ts): one row per start, claimed before the send.
  // One live start per card and stay, and at most one in flight (sending or unknown) per card in any stay.
  `CREATE TABLE queue_starts (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, project_id TEXT NOT NULL, stay TEXT NOT NULL, thread_id TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('sending','sent','failed','unknown')), marker TEXT NOT NULL, actor TEXT NOT NULL, error TEXT,
     surfaced INTEGER NOT NULL DEFAULT 0, attempted_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX one_queue_start_per_stay ON queue_starts(task_id, stay) WHERE state IN ('sending','sent','unknown');
   CREATE UNIQUE INDEX one_queue_start_in_flight ON queue_starts(task_id) WHERE state IN ('sending','unknown');`,
  // Strict planning: the spec-confirmation gate and the approved-plan freeze, per project.
  `ALTER TABLE projects ADD COLUMN strict_planning TEXT NOT NULL DEFAULT 'off' CHECK (strict_planning IN ('off','on'));
   ALTER TABLE projects ADD COLUMN spec_labels TEXT NOT NULL DEFAULT '["Confirm","Correct"]';`,
  // The version a plan was last approved at, when, and the first version it was approved at. A plan that is approved now has its current
  // version and `updated_at` (the first is its earliest approved attempt when it has one); any other plan has the highest (the lowest)
  // version of an approved attempt and that attempt's decision time, or NULL.
  `ALTER TABLE task_plans ADD COLUMN approved_version INTEGER;
   ALTER TABLE task_plans ADD COLUMN approved_at TEXT;
   ALTER TABLE task_plans ADD COLUMN scope_question TEXT;
   ALTER TABLE task_plans ADD COLUMN first_approved_version INTEGER;
   UPDATE task_plans SET
     approved_version = CASE WHEN state = 'approved' THEN version
       ELSE (SELECT MAX(r.version) FROM task_plan_reviews r WHERE r.task_id = task_plans.task_id AND r.outcome = 'approved') END,
     approved_at = CASE WHEN state = 'approved' THEN updated_at
       ELSE (SELECT r.decided_at FROM task_plan_reviews r WHERE r.task_id = task_plans.task_id AND r.outcome = 'approved' ORDER BY r.version DESC, r.id DESC LIMIT 1) END,
     first_approved_version = CASE WHEN state = 'approved'
       THEN COALESCE((SELECT MIN(r.version) FROM task_plan_reviews r WHERE r.task_id = task_plans.task_id AND r.outcome = 'approved'), version)
       ELSE (SELECT MIN(r.version) FROM task_plan_reviews r WHERE r.task_id = task_plans.task_id AND r.outcome = 'approved') END;`,
  // The Recap in the plan (replaces the understanding question): the owner's confirmation of its text, the lead's open request for it,
  // and the first scope change since the approval. A plan that was left with an accepted scope change in 0.126.0 starts its re-confirmation here.
  `ALTER TABLE task_plans ADD COLUMN scope_changed_at TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_confirmed_hash TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_confirmed_version INTEGER;
   ALTER TABLE task_plans ADD COLUMN recap_confirmed_at TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_confirmed_by TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_first_confirmed_at TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_requested_version INTEGER;
   ALTER TABLE task_plans ADD COLUMN recap_requested_by TEXT;
   UPDATE task_plans SET scope_changed_at = COALESCE(approved_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) WHERE scope_question IS NOT NULL;`,
  // The Recap is a field of the plan, for the owner's information: its text and revision, and the owner's acknowledgement of a revision.
  // A plan written under 0.127.0 carries its `## Recap` section over as revision 1 (acknowledged when the confirmation matched that text),
  // and every confirmed plan keeps its durable first-confirmation time as the first acknowledgement. The 0.126/0.127 columns stay, unused.
  (db: PluginDatabase) => {
    db.exec(`ALTER TABLE task_plans ADD COLUMN recap_body TEXT;
      ALTER TABLE task_plans ADD COLUMN recap_revision INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE task_plans ADD COLUMN recap_updated_at TEXT;
      ALTER TABLE task_plans ADD COLUMN recap_updated_by TEXT;
      ALTER TABLE task_plans ADD COLUMN recap_ack_revision INTEGER;
      ALTER TABLE task_plans ADD COLUMN recap_ack_at TEXT;
      ALTER TABLE task_plans ADD COLUMN recap_ack_by TEXT;
      ALTER TABLE task_plans ADD COLUMN recap_first_ack_at TEXT;`);
    const carry = db.prepare("UPDATE task_plans SET recap_body = ?, recap_revision = 1, recap_updated_at = ?, recap_updated_by = ?, recap_ack_revision = ?, recap_ack_at = ?, recap_ack_by = ? WHERE task_id = ?");
    for (const row of db.prepare<[], { task_id: string; body: string; updated_at: string; author_name: string; recap_confirmed_hash: string | null; recap_confirmed_at: string | null; recap_confirmed_by: string | null }>(
      "SELECT task_id, body, updated_at, author_name, recap_confirmed_hash, recap_confirmed_at, recap_confirmed_by FROM task_plans WHERE COALESCE(recap_body, '') = ''",
    ).all()) {
      const section = legacyRecap(row.body);
      if (!section?.text) continue;
      const matched = section.hash === row.recap_confirmed_hash;
      carry.run(section.text, row.updated_at, row.author_name, matched ? 1 : null, matched ? row.recap_confirmed_at : null, matched ? row.recap_confirmed_by : null, row.task_id);
    }
    db.exec("UPDATE task_plans SET recap_first_ack_at = recap_first_confirmed_at WHERE recap_first_confirmed_at IS NOT NULL");
  },
  // A failed PR read is flagged once per failure episode, not on every recompute (attention/ledger.ts): one row per card while a
  // linked PR has a recorded read error; `flagged_at` is set when the executor flag for the episode was raised.
  `CREATE TABLE IF NOT EXISTS pr_read_episodes (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     started_at TEXT NOT NULL,
     flagged_at TEXT
   );`,
  // Claim the failure episode before sending. A restarted plugin must not resend a line the parent may have received.
  `CREATE TABLE IF NOT EXISTS recovery_parent_notices (
     thread_id TEXT NOT NULL,
     retry_of_turn_request_id TEXT NOT NULL,
     PRIMARY KEY (thread_id, retry_of_turn_request_id)
   );`,
  `CREATE TABLE IF NOT EXISTS executor_holder_roles (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     roles TEXT NOT NULL
   );`,
  // Repeating queue reminders: the per-project settings, the idle episode with its measuring state, the one outstanding digest and the daily evidence.
  `CREATE TABLE IF NOT EXISTS queue_reminder_settings (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     repeat INTEGER NOT NULL DEFAULT 0 CHECK(repeat IN (0,1)),
     interval_minutes INTEGER NOT NULL DEFAULT 120 CHECK(interval_minutes BETWEEN 30 AND 1440)
   );
   CREATE TABLE IF NOT EXISTS queue_idle_episodes (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     started_at TEXT NOT NULL,
     anchor_at TEXT,
     observed_at TEXT,
     observed_heads TEXT
   );
   CREATE TABLE IF NOT EXISTS queue_digests (
     digest_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL,
     task_key TEXT NOT NULL,
     setter TEXT NOT NULL DEFAULT 'owner',
     cause TEXT NOT NULL,
     detail TEXT NOT NULL,
     state TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     recipient TEXT,
     attempted_at TEXT,
     next_at TEXT,
     cursor TEXT,
     last_error TEXT,
     created_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX IF NOT EXISTS queue_digests_outstanding ON queue_digests(project_id) WHERE state IN ('pending','sending','unknown','failed_on_card','unknown_on_card');
   CREATE TABLE IF NOT EXISTS queue_idle_days (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     day TEXT NOT NULL,
     idle_ms INTEGER NOT NULL DEFAULT 0,
     reminders INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day)
   );
   CREATE TABLE IF NOT EXISTS queue_idle_head_days (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     day TEXT NOT NULL,
     queue TEXT NOT NULL,
     head_ms INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day, queue)
   );`,
  // A digest that was queued behind a running turn is held until its queued row is seen gone: `waiting` is 1 from the confirmed enqueue until then.
  `ALTER TABLE queue_digests ADD COLUMN queued_message_id TEXT;
   ALTER TABLE queue_digests ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0;`,
  // A digest belongs to the idle episode it was written in (`episode_id`) and counts in the per-stay ledger only once the manager's turn admitted it (`admitted_at`).
  `ALTER TABLE queue_idle_episodes ADD COLUMN episode_id TEXT;
   ALTER TABLE queue_digests ADD COLUMN episode_id TEXT;
   ALTER TABLE queue_digests ADD COLUMN admitted_at TEXT;
   ALTER TABLE queue_digests ADD COLUMN unreadable_since TEXT;`,
  // Working on a card that is still not started: a project's mode (absent = off), the open stay of each card, the observed time per UTC day and card,
  // the sampling coverage, and the reminders (one row per reminder; `measured` rows are the Measure only mode's would-be reminders).
  `CREATE TABLE IF NOT EXISTS wns_settings (
     project_id TEXT PRIMARY KEY,
     mode TEXT NOT NULL CHECK (mode IN ('measure','remind'))
   );
   CREATE TABLE IF NOT EXISTS wns_stays (
     task_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     task_key TEXT NOT NULL,
     stay_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('executor','parent')),
     status TEXT NOT NULL,
     recipient TEXT NOT NULL,
     link_id TEXT NOT NULL,
     turn_key TEXT NOT NULL,
     started_at TEXT NOT NULL,
     grace_since TEXT NOT NULL,
     observed_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS wns_day_cards (
     project_id TEXT NOT NULL,
     day TEXT NOT NULL,
     task_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('executor','parent')),
     ms INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day, task_id, kind)
   );
   CREATE TABLE IF NOT EXISTS wns_day_stats (
     project_id TEXT NOT NULL,
     day TEXT NOT NULL,
     sweeps INTEGER NOT NULL DEFAULT 0,
     unknown INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day)
   );
   CREATE TABLE IF NOT EXISTS wns_reminders (
     reminder_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     task_id TEXT NOT NULL,
     task_key TEXT NOT NULL,
     setter TEXT NOT NULL,
     cause TEXT NOT NULL DEFAULT 'working_not_started',
     kind TEXT NOT NULL CHECK (kind IN ('executor','parent')),
     status TEXT NOT NULL,
     stay_id TEXT NOT NULL,
     link_id TEXT NOT NULL,
     state TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     recipient TEXT,
     attempted_at TEXT,
     next_at TEXT,
     cursor TEXT,
     last_error TEXT,
     created_at TEXT NOT NULL,
     confirmed_at TEXT,
     queued_message_id TEXT,
     waiting INTEGER NOT NULL DEFAULT 0,
     admitted_at TEXT,
     cancel_reason TEXT,
     followed_kind TEXT,
     followed_at TEXT,
     followed_comment TEXT,
     stay_ended_at TEXT
   );
   CREATE INDEX IF NOT EXISTS wns_reminders_task ON wns_reminders(task_id, created_at);
   CREATE UNIQUE INDEX IF NOT EXISTS wns_reminders_outstanding ON wns_reminders(task_id) WHERE state IN ('pending','sending','unknown','failed_on_card','unknown_on_card');`,
  // When each candidate card was last sampled, whether or not it qualified, so a project with more candidates than one batch reads every card in turn.
  `CREATE TABLE IF NOT EXISTS wns_sampled (
     task_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     sampled_at TEXT NOT NULL
   );`,
  // A confirmed enqueue is not a delivery: `admitted_at` (the recipient's turn took it) says it was read, `withdrawn_at` that it was removed or found gone unread.
  `ALTER TABLE wns_reminders ADD COLUMN withdrawn_at TEXT;`,
  // Authorship of a PR is positive evidence only (review-gate/authors.ts): the first explicit owner (a durable baseline, claimed once per project and PR),
  // the owner a link has now (read live, never stored) and a thread's own declaration through the native tool.
  // Every `pr_author_threads` row is retired: it recorded that a thread shared a checkout of the PR, which is not authorship. Gate decisions and review receipts keep their text.
  // The baseline is seeded from the valid explicit owners of the links that are not excluded; a malformed owner id is skipped, so it never becomes a known author.
  `CREATE TABLE IF NOT EXISTS pr_author_evidence (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     identity TEXT NOT NULL,
     thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
     source TEXT NOT NULL CHECK (source IN ('baseline','declared')),
     actor TEXT, at TEXT NOT NULL,
     PRIMARY KEY(project_id, identity, thread_id, source)
   );
   DELETE FROM pr_author_threads;
   INSERT OR IGNORE INTO pr_author_evidence(project_id, identity, thread_id, source, actor, at)
   SELECT t.project_id, l.identity, l.owner, 'baseline', NULL, strftime('%Y-%m-%dT%H:%M:%fZ','now')
   FROM (SELECT task_id, identity,
           CASE WHEN json_valid(payload) THEN json_extract(payload,'$.ownerThreadId') END AS owner,
           CASE WHEN json_valid(payload) THEN COALESCE(json_extract(payload,'$.excluded'),0) END AS excluded FROM task_pr_links) l
   JOIN tasks t ON t.id=l.task_id WHERE l.excluded=0 AND typeof(l.owner)='text' AND l.owner GLOB 'thr_*';`,
  // Whether the project's manager is told about a saved scope change of an approved plan (on keeps the earlier behavior).
  `ALTER TABLE projects ADD COLUMN notify_manager_on_plan_scope_change TEXT NOT NULL DEFAULT 'on' CHECK (notify_manager_on_plan_scope_change IN ('on', 'off'));`,
  // Whether a reviewer's verdict is steered into its lead's running turn (off keeps queue delivery).
  `ALTER TABLE projects ADD COLUMN steer_reviewer_verdicts TEXT NOT NULL DEFAULT 'off' CHECK (steer_reviewer_verdicts IN ('on', 'off'));`,
  // The role a session holds on a card (a slug from the project's session role catalog); existing attachments stay without one.
  `ALTER TABLE task_threads ADD COLUMN role TEXT CHECK (role IS NULL OR (length(role) BETWEEN 1 AND 32 AND role GLOB '[a-z]*' AND role NOT GLOB '*[^a-z0-9-]*'));`,
  // A lead replaced by another stays on its card with its role and this marker (only a lead can carry it); a card has at most one current lead.
  `ALTER TABLE task_threads ADD COLUMN historical_lead INTEGER NOT NULL DEFAULT 0 CHECK (historical_lead IN (0, 1) AND (historical_lead = 0 OR role IS 'lead'));
   CREATE UNIQUE INDEX IF NOT EXISTS idx_task_threads_one_lead ON task_threads(task_id) WHERE role = 'lead' AND historical_lead = 0;`,
  // The per-project session role catalog (a missing row means the defaults) and the manager's one-use change authorizations.
  `CREATE TABLE IF NOT EXISTS session_roles (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     roles TEXT NOT NULL,
     revision INTEGER NOT NULL CHECK (revision >= 1),
     updated_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS session_role_grants (
     digest TEXT PRIMARY KEY,
     manager TEXT NOT NULL,
     project_id TEXT NOT NULL,
     request TEXT NOT NULL,
     expires_at TEXT NOT NULL
   );
   CREATE TABLE IF NOT EXISTS task_retired_leads (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
     preset_name TEXT NOT NULL,
     title TEXT NOT NULL,
     attached_at TEXT NOT NULL,
     retired_at TEXT NOT NULL,
     reason TEXT NOT NULL CHECK (reason IN ('archived', 'deleted', 'missing', 'released')),
     UNIQUE (task_id, thread_id)
   );`,
  // Who may record that a card without a plan uses the fast path (owner's project setting; off keeps every refusal as it was).
  `ALTER TABLE projects ADD COLUMN plan_exemption_policy TEXT NOT NULL DEFAULT 'off' CHECK (plan_exemption_policy IN ('off', 'manager', 'lead_or_manager'));`,
  // The optional per-card record of that exemption; the first saved plan of the card deletes it.
  `CREATE TABLE IF NOT EXISTS task_plan_exemptions (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     reason TEXT NOT NULL,
     by_thread_id TEXT NOT NULL CHECK (by_thread_id GLOB 'thr_*'),
     at TEXT NOT NULL
   );`,
  // Owner's project switch: executor, designer and QA starts wait for the owner's Approve on the current Recap (strict planning only; off keeps every project as it was).
  `ALTER TABLE projects ADD COLUMN require_recap_approval TEXT NOT NULL DEFAULT 'off' CHECK (require_recap_approval IN ('on', 'off'));`,
  // The gate's own facts on the plan row, never inferred from the display acknowledgement: the revision the owner explicitly approved while the gate was on,
  // the refresh a scope edit owes the Recap, and the owner's request for changes to one revision (its comment is also a card comment).
  `ALTER TABLE task_plans ADD COLUMN recap_gate_approved_revision INTEGER;
   ALTER TABLE task_plans ADD COLUMN recap_gate_approved_at TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_gate_approved_by TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_refresh_required INTEGER NOT NULL DEFAULT 0 CHECK (recap_refresh_required IN (0, 1));
   ALTER TABLE task_plans ADD COLUMN recap_changes_revision INTEGER;
   ALTER TABLE task_plans ADD COLUMN recap_changes_comment TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_changes_at TEXT;
   ALTER TABLE task_plans ADD COLUMN recap_changes_by TEXT;`,
  `ALTER TABLE projects ADD COLUMN session_role_instructions TEXT;`,
  // The text of the Recap revision the owner last acknowledged (`recap_ack_revision`), kept so a changed Recap can be shown as a diff against it.
  // Only a plan whose current non-empty body is that revision can be backfilled; an older acknowledged text was not stored and stays unavailable.
  `ALTER TABLE task_plans ADD COLUMN recap_ack_body TEXT;
   UPDATE task_plans SET recap_ack_body = recap_body WHERE recap_ack_revision = recap_revision AND TRIM(COALESCE(recap_body, '')) <> '';`,
  // The owner's notes on a Recap (a quoted passage of one revision, with a text), numbered R1, R2 … per card, apart from the plan notes.
  // Only the owner writes them; the session that updates the Recap answers them. A send receipt makes a repeated «Нужны правки» with the
  // same notes return the first outcome; receipts stay on this machine (they are not exported).
  `CREATE TABLE task_recap_notes (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     number INTEGER NOT NULL CHECK (number >= 1),
     kind TEXT NOT NULL CHECK (kind IN ('comment', 'remove')),
     exact TEXT NOT NULL CHECK (TRIM(exact) <> ''),
     prefix TEXT NOT NULL DEFAULT '',
     suffix TEXT NOT NULL DEFAULT '',
     made_on_revision INTEGER NOT NULL CHECK (made_on_revision >= 1),
     body TEXT NOT NULL DEFAULT '',
     state TEXT NOT NULL CHECK (state IN ('draft', 'sent', 'addressed', 'resolved')),
     sent_in_revision INTEGER CHECK (sent_in_revision IS NULL OR sent_in_revision >= made_on_revision),
     sent_at TEXT,
     reply TEXT,
     reply_by TEXT,
     replied_at TEXT,
     addressed_in_revision INTEGER CHECK (addressed_in_revision IS NULL OR addressed_in_revision >= 1),
     author_name TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     UNIQUE (task_id, number),
     CHECK ((sent_in_revision IS NULL) = (sent_at IS NULL)),
     CHECK (state <> 'draft' OR (sent_in_revision IS NULL AND addressed_in_revision IS NULL)),
     CHECK (state <> 'sent' OR (sent_in_revision IS NOT NULL AND addressed_in_revision IS NULL)),
     CHECK (state <> 'addressed' OR (sent_in_revision IS NOT NULL AND addressed_in_revision IS NOT NULL)),
     CHECK (state <> 'resolved' OR sent_in_revision IS NOT NULL)
   );
   CREATE TABLE task_recap_send_receipts (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     key TEXT NOT NULL,
     outcome TEXT NOT NULL,
     delivery TEXT NOT NULL CHECK (delivery IN ('pending', 'sent', 'failed', 'no_thread')),
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (task_id, key)
   );`,
  `CREATE TABLE git_manual_syncs (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     started_at INTEGER NOT NULL,
     caller_kind TEXT NOT NULL,
     thread_id TEXT,
     PRIMARY KEY (project_id, started_at)
   );
   CREATE TABLE git_card_refreshes (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     started_at INTEGER NOT NULL
   );`,
  `CREATE TABLE github_rest_cache (
     key TEXT PRIMARY KEY,
     generation TEXT NOT NULL,
     etag TEXT NOT NULL,
     body TEXT NOT NULL,
     bytes INTEGER NOT NULL,
     validated_at INTEGER NOT NULL,
     accessed_at INTEGER NOT NULL
   );
   CREATE INDEX github_rest_cache_expiry ON github_rest_cache(validated_at);`,
  // The owner's per-project limit on active cards (no row is Off) with the revision a settings write is checked against, and the overage
  // last recorded; the slot a launch in flight holds before its session exists; the audit of every admission decision; and the owner's
  // per-card process designation. All of it is local to this machine: none of it is exported.
  `CREATE TABLE project_active_card_limits (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     card_limit INTEGER CHECK (card_limit IS NULL OR card_limit >= 1),
     revision INTEGER NOT NULL CHECK (revision >= 1),
     overage_since TEXT,
     overage_cause TEXT,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE active_card_reservations (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     path TEXT NOT NULL,
     actor TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('reserved', 'unknown', 'attached', 'released')),
     thread_id TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     expires_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX idx_active_card_reservation_open ON active_card_reservations(task_id, path) WHERE state IN ('reserved', 'unknown');
   CREATE INDEX idx_active_card_reservation_project ON active_card_reservations(project_id, state);
   CREATE TABLE active_card_audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
     task_key TEXT,
     at TEXT NOT NULL,
     path TEXT NOT NULL,
     actor TEXT NOT NULL,
     outcome TEXT NOT NULL CHECK (outcome IN ('admitted', 'refused', 'held', 'resumed', 'limit_changed', 'overage', 'overage_cleared', 'reservation_unknown', 'reservation_released')),
     occupancy INTEGER,
     card_limit INTEGER,
     cause TEXT NOT NULL,
     dedupe TEXT
   );
   CREATE INDEX idx_active_card_audit_project ON active_card_audit(project_id, id);
   CREATE TABLE task_process_cards (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     set_at TEXT NOT NULL
   );`,
  // Created-card provenance and lead tenure: local authority records, never exported. A tenure id is born whenever a session enters a card's one
  // active lead slot (insert, role or historical-flag update, or a link that changes owner) and ends when it leaves (update or delete), so the
  // triggers cover every writer. A provenance row is one immutable source-to-target edge written only by the created-card tool; the target's
  // first lead is stamped by the same triggers and never cleared; a move of either card across trackers voids the edge.
  `CREATE TABLE lead_tenure (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL,
     tenure TEXT NOT NULL,
     started_at TEXT NOT NULL
   );
   INSERT INTO lead_tenure(task_id, thread_id, tenure, started_at)
     SELECT task_id, thread_id, lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM task_threads WHERE role = 'lead' AND historical_lead = 0;
   CREATE TABLE card_provenance (
     id TEXT PRIMARY KEY,
     source_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     target_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL,
     creator_thread_id TEXT NOT NULL CHECK (creator_thread_id GLOB 'thr_*'),
     source_tenure TEXT NOT NULL,
     created_at TEXT NOT NULL,
     voided_at TEXT,
     target_lead_used_at TEXT,
     claim_thread_id TEXT,
     claim_tenure TEXT,
     claimed_at TEXT,
     CHECK (source_id <> target_id)
   );
   CREATE INDEX idx_card_provenance_source ON card_provenance(source_id);
   CREATE TABLE card_create_requests (
     creator_thread_id TEXT NOT NULL,
     source_id TEXT NOT NULL,
     request_id TEXT NOT NULL,
     fingerprint TEXT NOT NULL,
     target_id TEXT NOT NULL,
     provenance_id TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (creator_thread_id, source_id, request_id)
   );
   CREATE TRIGGER card_provenance_immutable
   BEFORE UPDATE OF id, source_id, target_id, project_id, creator_thread_id, source_tenure, created_at ON card_provenance BEGIN
     SELECT RAISE(ABORT, 'card_provenance identity is immutable');
   END;
   CREATE TRIGGER card_provenance_lead_used_once
   BEFORE UPDATE OF target_lead_used_at ON card_provenance
   WHEN OLD.target_lead_used_at IS NOT NULL AND NEW.target_lead_used_at IS NOT OLD.target_lead_used_at BEGIN
     SELECT RAISE(ABORT, 'target_lead_used_at is monotonic');
   END;
   CREATE TRIGGER card_create_requests_immutable
   BEFORE UPDATE ON card_create_requests BEGIN
     SELECT RAISE(ABORT, 'card_create_requests rows are immutable');
   END;
   CREATE TRIGGER lead_tenure_started
   AFTER INSERT ON lead_tenure BEGIN
     UPDATE card_provenance SET target_lead_used_at = COALESCE(target_lead_used_at, NEW.started_at) WHERE target_id = NEW.task_id;
   END;
   CREATE TRIGGER task_threads_lead_tenure_insert
   AFTER INSERT ON task_threads
   WHEN NEW.role IS 'lead' AND NEW.historical_lead = 0 BEGIN
     INSERT OR REPLACE INTO lead_tenure(task_id, thread_id, tenure, started_at)
       VALUES (NEW.task_id, NEW.thread_id, lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
   END;
   CREATE TRIGGER task_threads_lead_tenure_end
   AFTER UPDATE ON task_threads
   WHEN OLD.role IS 'lead' AND OLD.historical_lead = 0
     AND NOT (NEW.role IS 'lead' AND NEW.historical_lead = 0 AND NEW.task_id = OLD.task_id AND NEW.thread_id = OLD.thread_id) BEGIN
     DELETE FROM lead_tenure WHERE task_id = OLD.task_id AND thread_id = OLD.thread_id;
   END;
   CREATE TRIGGER task_threads_lead_tenure_start
   AFTER UPDATE ON task_threads
   WHEN NEW.role IS 'lead' AND NEW.historical_lead = 0
     AND NOT (OLD.role IS 'lead' AND OLD.historical_lead = 0 AND OLD.task_id = NEW.task_id AND OLD.thread_id = NEW.thread_id) BEGIN
     INSERT OR REPLACE INTO lead_tenure(task_id, thread_id, tenure, started_at)
       VALUES (NEW.task_id, NEW.thread_id, lower(hex(randomblob(16))), strftime('%Y-%m-%dT%H:%M:%fZ','now'));
   END;
   CREATE TRIGGER task_threads_lead_tenure_delete
   AFTER DELETE ON task_threads
   WHEN OLD.role IS 'lead' AND OLD.historical_lead = 0 BEGIN
     DELETE FROM lead_tenure WHERE task_id = OLD.task_id AND thread_id = OLD.thread_id;
   END;
   CREATE TRIGGER tasks_tracker_change_voids_provenance
   AFTER UPDATE OF project_id ON tasks
   WHEN OLD.project_id IS NOT NEW.project_id BEGIN
     UPDATE card_provenance SET voided_at = COALESCE(voided_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE source_id = NEW.id OR target_id = NEW.id;
   END;`,
  // One compact row per card start that Spawn Gate admitted (an attempt of its own durable ledger): the immutable binding it was admitted under, its state, and the
  // exact session it settled with. Local to this machine and never exported. Card, tracker and project ids are snapshots with no foreign keys, so deleting or moving
  // a card or tracker neither cascades nor frees the hold; there is no time-based deletion, a row stays for the life of the ledger.
  `CREATE TABLE active_card_gate_attempts (
     attempt_id TEXT PRIMARY KEY CHECK (length(attempt_id) BETWEEN 1 AND 128),
     reservation_id TEXT NOT NULL UNIQUE,
     task_id TEXT NOT NULL,
     task_key TEXT NOT NULL,
     project_id TEXT NOT NULL,
     bb_project_id TEXT NOT NULL,
     parent_thread_id TEXT NOT NULL,
     role TEXT NOT NULL,
     launch_id TEXT,
     slot TEXT NOT NULL CHECK (slot IN ('new', 'existing', 'exempt')),
     state TEXT NOT NULL CHECK (state IN ('reserved', 'unknown', 'attachment_pending', 'attached', 'released')),
     thread_id TEXT,
     pending_reason TEXT,
     outcome_cause TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX idx_gate_attempt_open_card ON active_card_gate_attempts(task_id) WHERE state IN ('reserved', 'unknown', 'attachment_pending');
   CREATE UNIQUE INDEX idx_gate_attempt_launch ON active_card_gate_attempts(launch_id) WHERE launch_id IS NOT NULL;
   CREATE INDEX idx_gate_attempt_project ON active_card_gate_attempts(project_id, state);`,
  // The role a session held when its attachment was retired by a verified archive: one local record per card and session, used once if the same unarchived session attaches again. `link_id` and `link_attached_at` name the first attachment made after the archive, so a restart can resume exactly that reattachment. Never exported.
  `CREATE TABLE task_role_restorations (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
     role TEXT NOT NULL,
     captured_at TEXT NOT NULL,
     episode TEXT NOT NULL,
     project_id TEXT NOT NULL,
     link_id TEXT,
     link_attached_at TEXT,
     PRIMARY KEY (task_id, thread_id)
   );
   -- Any change of a session's role on the card decides the matter: a saved role never outlives a set-and-clear on the same attachment.
   CREATE TRIGGER task_role_restorations_role_change AFTER UPDATE OF role ON task_threads
   WHEN OLD.role IS NOT NEW.role BEGIN
     DELETE FROM task_role_restorations WHERE task_id = NEW.task_id AND thread_id = NEW.thread_id;
   END;`,
  // Staffing: each launch role of a card is staffed in a round (lead and planner each propose a catalog profile, the lead settles a mismatch), then Spawn Gate starts the session.
  // `staffing_events` is the append-only log; attempts, notices and the opt-in are local, and only rounds, roles, events and launches are exported.
  `CREATE TABLE staffing_projects (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
     updated_at TEXT NOT NULL
   );
   CREATE TABLE staffing_scope (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     epoch INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE staffing_rounds (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     number INTEGER NOT NULL CHECK (number >= 1),
     state TEXT NOT NULL CHECK (state IN ('open', 'superseded', 'closed')),
     revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
     scope_epoch INTEGER NOT NULL DEFAULT 0,
     plan_version INTEGER,
     declared_by TEXT NOT NULL,
     acting INTEGER NOT NULL DEFAULT 0 CHECK (acting IN (0, 1)),
     planner_thread TEXT,
     imported INTEGER NOT NULL DEFAULT 0 CHECK (imported IN (0, 1)),
     created_at TEXT NOT NULL,
     UNIQUE (task_id, number)
   );
   CREATE UNIQUE INDEX idx_staffing_one_open_round ON staffing_rounds(task_id) WHERE state = 'open';
   CREATE TABLE staffing_roles (
     round_id TEXT NOT NULL REFERENCES staffing_rounds(id) ON DELETE CASCADE,
     role TEXT NOT NULL CHECK (role IN ('executor', 'designer', 'qa')),
     revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
     state TEXT NOT NULL CHECK (state IN ('waiting', 'agreed', 'started', 'fulfilled', 'withdrawn')),
     reason TEXT NOT NULL,
     lead_profile TEXT, lead_reason TEXT, lead_by TEXT, lead_at TEXT, lead_quota TEXT, lead_catalog TEXT,
     planner_profile TEXT, planner_reason TEXT, planner_by TEXT, planner_at TEXT, planner_quota TEXT, planner_catalog TEXT,
     inputs TEXT,
     above_default_reason TEXT,
     agreed_profile TEXT, agreed_how TEXT, agreed_by TEXT, agreed_at TEXT, agreed_reason TEXT,
     PRIMARY KEY (round_id, role)
   );
   CREATE TABLE staffing_events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     round_id TEXT,
     role TEXT,
     kind TEXT NOT NULL,
     actor TEXT NOT NULL,
     data TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX idx_staffing_events_task ON staffing_events(task_id, seq);
   CREATE TABLE staffing_attempts (
     attempt_id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     round_id TEXT NOT NULL,
     role TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('automatic', 'emergency')),
     role_revision INTEGER NOT NULL,
     scope_epoch INTEGER NOT NULL,
     binding TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('claimed', 'in_progress', 'cap_held', 'reason_held', 'refused', 'started', 'unknown', 'superseded', 'offline_held')),
     reason_code TEXT,
     message TEXT,
     receipt TEXT,
     thread_id TEXT,
     attachment TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE UNIQUE INDEX idx_staffing_open_attempt ON staffing_attempts(task_id, role) WHERE state IN ('claimed', 'in_progress', 'cap_held', 'unknown');
   CREATE TABLE staffing_launches (
     attempt_id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     round_id TEXT NOT NULL,
     role TEXT NOT NULL,
     kind TEXT NOT NULL,
     profile_key TEXT,
     thread_id TEXT NOT NULL,
     tier TEXT, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, effort TEXT NOT NULL,
     catalog_revision TEXT, fallback_reason TEXT,
     attachment TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE TABLE staffing_outcomes (
     attempt_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     version INTEGER NOT NULL CHECK (version >= 1),
     data TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (attempt_id, version)
   );
   CREATE TABLE staffing_notices (
     notice_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     task_key TEXT NOT NULL,
     setter TEXT NOT NULL,
     kind TEXT NOT NULL,
     ref TEXT NOT NULL,
     text TEXT NOT NULL,
     dedup_key TEXT NOT NULL UNIQUE,
     state TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     recipient TEXT,
     attempted_at TEXT,
     next_at TEXT,
     cursor TEXT,
     last_error TEXT,
     created_at TEXT NOT NULL
   );`,
  // Staffing outcome sweep: when a launch's outcome was last looked at, so unchanged partial readings take turns instead of crowding out new ones.
  `ALTER TABLE staffing_launches ADD COLUMN outcome_checked_at TEXT;`,
  // Staffing launch identity (digests of the task and brief, the environment's kind and base branch, written when the child is confirmed or imported; never inputs),
  // the release of the fence an unattached child puts on its role, and the exact dispatch sequence that makes one dispatch the single winner.
  `ALTER TABLE staffing_launches ADD COLUMN env_kind TEXT;
   ALTER TABLE staffing_launches ADD COLUMN env_base_branch TEXT;
   ALTER TABLE staffing_launches ADD COLUMN task_sha256 TEXT;
   ALTER TABLE staffing_launches ADD COLUMN brief_sha256 TEXT;
   ALTER TABLE staffing_launches ADD COLUMN fence_released_at TEXT;
   ALTER TABLE staffing_attempts ADD COLUMN dispatch_seq INTEGER NOT NULL DEFAULT 0;`,
  // Which comments an applied automatic pause event wrote (local, never exported), proven while pause_log still shows the event; the compact
  // export leaves out exactly these. It lives as long as its comment, not as long as the log rows.
  (db: PluginDatabase) => {
    db.exec(`CREATE TABLE auto_pause_comment_proof (
      comment_id TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      body_sha256 TEXT NOT NULL,
      event TEXT NOT NULL CHECK (event IN ('start', 'end')),
      source TEXT NOT NULL,
      signal TEXT NOT NULL
    )`);
    seedAutoPauseProof(db);
  },
  // Local preparation only. Admission continues to read the legacy limit until a later cutover.
  `CREATE TABLE card_type_preparations (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     type_id TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL,
     legacy_limit INTEGER,
     legacy_revision INTEGER NOT NULL,
     revision INTEGER NOT NULL,
     exemptions TEXT NOT NULL CHECK (exemptions = 'none'),
     updated_at TEXT NOT NULL
   );`,
  // Staffing reminders only follow approvals made after the project turned staffing on: `enabled_since` is that moment (null until a real off-to-on change),
  // and `staffing_reminder_decisions` keeps one current diagnostic per card, reminder kind and role (local, never exported).
  `ALTER TABLE staffing_projects ADD COLUMN enabled_since TEXT;
   CREATE TABLE staffing_reminder_decisions (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     role TEXT NOT NULL DEFAULT '',
     project_id TEXT NOT NULL,
     identity TEXT NOT NULL,
     reason TEXT NOT NULL,
     decided_at TEXT NOT NULL,
     PRIMARY KEY (task_id, kind, role)
   );`,
  `ALTER TABLE projects ADD COLUMN overview TEXT NOT NULL DEFAULT 'off' CHECK (overview IN ('off','on'));
   ALTER TABLE projects ADD COLUMN max_plan_iterations INTEGER DEFAULT 3 CHECK (max_plan_iterations IS NULL OR max_plan_iterations BETWEEN 1 AND 100);
   UPDATE projects SET overview = strict_planning, max_plan_iterations = CASE strict_planning WHEN 'on' THEN NULL ELSE 3 END;
   CREATE TABLE plan_iteration_holds (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     first_approved_version INTEGER NOT NULL, blocked_version INTEGER NOT NULL, plan_limit INTEGER NOT NULL,
     question_id TEXT NOT NULL UNIQUE, cut_option_id TEXT NOT NULL, split_option_id TEXT NOT NULL,
     choice TEXT CHECK (choice IN ('cut','split','grant','withdrawn')),
     allowance INTEGER, created_at TEXT NOT NULL
   );
   CREATE INDEX idx_plan_iteration_holds_task ON plan_iteration_holds(task_id, created_at, id);
   CREATE INDEX idx_plan_iteration_holds_project ON plan_iteration_holds(project_id);
   CREATE TRIGGER delete_plan_iteration_question AFTER DELETE ON plan_iteration_holds BEGIN
     DELETE FROM task_questions WHERE id=OLD.question_id;
   END;
   CREATE TABLE plan_iteration_notices (
     notice_id TEXT PRIMARY KEY REFERENCES plan_iteration_holds(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, setter TEXT NOT NULL DEFAULT 'owner',
     state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT,
     attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, decision TEXT, created_at TEXT NOT NULL
   );`,
  `ALTER TABLE attention_manager ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE attention_manager_claims (
     id TEXT PRIMARY KEY, tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     bb_project_id TEXT NOT NULL, actor TEXT NOT NULL, previous_manager TEXT, manager TEXT NOT NULL,
     cause TEXT NOT NULL, claimed_at TEXT NOT NULL, revision INTEGER NOT NULL,
     reverted_at TEXT, revert_revision INTEGER,
     notice_delivered INTEGER NOT NULL DEFAULT 0, notice_attempts INTEGER NOT NULL DEFAULT 0,
     UNIQUE (tracker_id, revision)
   );`,
  (db: PluginDatabase) => {
    db.exec("ALTER TABLE projects ADD COLUMN owner_language TEXT NOT NULL DEFAULT 'en' CHECK (owner_language IN ('en','ru'))");
    refreshIterationQuestionCopy(db);
  },
  `ALTER TABLE plan_iteration_notices RENAME TO plan_iteration_notices_legacy;
   CREATE TABLE plan_iteration_notices (
     notice_id TEXT PRIMARY KEY,
     hold_id TEXT NOT NULL REFERENCES plan_iteration_holds(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, setter TEXT NOT NULL DEFAULT 'owner',
     state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT,
     attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, decision TEXT, created_at TEXT NOT NULL,
     question_revision INTEGER, changed_answer INTEGER NOT NULL DEFAULT 0, additional_versions INTEGER,
     UNIQUE (hold_id, question_revision)
   );
   INSERT INTO plan_iteration_notices
     (notice_id, hold_id, project_id, task_id, task_key, setter, state, attempts, recipient, attempted_at, next_at, cursor, last_error, decision, created_at)
   SELECT notice_id, notice_id, project_id, task_id, task_key, setter, state, attempts, recipient, attempted_at, next_at, cursor, last_error, decision, created_at
   FROM plan_iteration_notices_legacy;
   DROP TABLE plan_iteration_notices_legacy;`,
  `ALTER TABLE staffing_projects ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1 CHECK(protocol IN (1, 2));
   ALTER TABLE staffing_rounds ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1 CHECK(protocol IN (1, 2));
   ALTER TABLE staffing_attempts ADD COLUMN protocol INTEGER NOT NULL DEFAULT 1 CHECK(protocol IN (1, 2));
   ALTER TABLE staffing_attempts ADD COLUMN expected_digest TEXT;
   ALTER TABLE staffing_attempts ADD COLUMN hold_catalog_revision TEXT;
   ALTER TABLE staffing_roles ADD COLUMN lead_pair TEXT;
   ALTER TABLE staffing_roles ADD COLUMN planner_pair TEXT;
   ALTER TABLE staffing_roles ADD COLUMN agreed_pair TEXT;
   ALTER TABLE staffing_launches ADD COLUMN host_id TEXT;
   ALTER TABLE staffing_launches ADD COLUMN environment_id TEXT;
   ALTER TABLE staffing_launches ADD COLUMN family_key TEXT;
   ALTER TABLE staffing_projects ADD COLUMN catalog_empty_episode TEXT;
   CREATE TABLE staffing_catalog_notices (
     notice_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL DEFAULT '', task_key TEXT NOT NULL DEFAULT '',
     setter TEXT NOT NULL DEFAULT 'Work Board',
     text TEXT NOT NULL, created_at TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT,
     attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT
   );`,
  // Where each card's current slot came from, observed by the sweep and the limit read (local, never exported). `origin_*` stay empty when no recorded event explains the slot.
  `CREATE TABLE active_card_holds (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL,
     since TEXT NOT NULL,
     origin_path TEXT,
     origin_at TEXT,
     origin_cause TEXT,
     PRIMARY KEY (project_id, task_id)
   );
   ALTER TABLE project_active_card_limits ADD COLUMN holds_read_at TEXT;
   CREATE TABLE active_card_turn_claims (
     task_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL,
     dispatch_key TEXT NOT NULL,
     baseline_seq INTEGER NOT NULL,
     claimed_at TEXT NOT NULL,
     quiet_since TEXT
   );
   CREATE TABLE active_card_turn_marks (
     task_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL,
     dispatch_key TEXT NOT NULL,
     claimed_at TEXT NOT NULL,
     settled_at TEXT NOT NULL
   );`,
  (db: PluginDatabase) => {
    db.exec(`ALTER TABLE plan_iteration_holds ADD COLUMN origin_version INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE plan_iteration_holds ADD COLUMN reduce_option_id TEXT;
   ALTER TABLE plan_iteration_holds ADD COLUMN cancel_option_id TEXT;
   ALTER TABLE plan_iteration_holds ADD COLUMN terminal_outcome TEXT;
   ALTER TABLE plan_iteration_holds ADD COLUMN reset_version INTEGER;
   UPDATE plan_iteration_holds SET allowance=first_approved_version+allowance WHERE allowance IS NOT NULL;
   CREATE TABLE plan_reduction_notices (
     notice_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL,
     setter TEXT NOT NULL DEFAULT 'owner', state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
     recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, created_at TEXT NOT NULL
   );`);
    refreshIterationQuestionCopy(db);
  },
  `ALTER TABLE plan_iteration_holds ADD COLUMN legacy_dormant INTEGER NOT NULL DEFAULT 0;
   UPDATE plan_iteration_holds SET legacy_dormant=1
   WHERE choice IS NULL AND terminal_outcome IS NULL AND reduce_option_id IS NULL AND cancel_option_id IS NULL
     AND EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id JOIN task_plans plan ON plan.task_id=t.id
       WHERE t.id=plan_iteration_holds.task_id AND t.project_id=plan_iteration_holds.project_id
         AND p.max_plan_iterations IS NOT NULL AND plan.version >= plan_iteration_holds.blocked_version
         AND plan.version < MAX(plan_iteration_holds.first_approved_version + p.max_plan_iterations,
           COALESCE((SELECT MAX(a.allowance) FROM plan_iteration_holds a WHERE a.task_id=t.id AND a.project_id=t.project_id
             AND a.first_approved_version=plan_iteration_holds.first_approved_version AND a.blocked_version<=plan.version),0)));`,
  (db: PluginDatabase) => {
    db.exec(`ALTER TABLE plan_iteration_holds ADD COLUMN retired INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE plan_iteration_retirements (question_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT NOT NULL);`);
    const rows = db.prepare<[], { id: string; task_id: string; project_id: string; question_id: string; payload: string; language: string }>(
      `SELECT h.id,h.task_id,h.project_id,h.question_id,q.payload,p.owner_language AS language
       FROM plan_iteration_holds h JOIN task_questions q ON q.id=h.question_id JOIN projects p ON p.id=h.project_id
       WHERE h.reduce_option_id IS NULL AND h.cancel_option_id IS NULL AND h.reset_version IS NULL AND h.origin_version=0`).all();
    const mark = db.prepare("UPDATE plan_iteration_holds SET retired=1 WHERE id=?");
    for (const row of rows) {
      mark.run(row.id);
      db.prepare("UPDATE plan_iteration_notices SET state='canceled',next_at=NULL WHERE hold_id=? AND state IN ('pending','failed_on_card','unknown','sending')").run(row.id);
      const current = questionSchema.parse(JSON.parse(row.payload));
      if (!isQuestionOpen(current)) continue;
      const now = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString();
      const next = questionSchema.parse({ ...current, withdrawnAt: now, withdrawnBy: "Work Board",
        withdrawReason: row.language === "ru" ? "Правило подсчёта версий плана изменилось." : "The plan version counting rule changed.",
        revision: current.revision + 1, updatedAt: now, history: [...current.history, questionSnapshot(current)] });
      db.prepare("UPDATE task_questions SET payload=? WHERE id=?").run(JSON.stringify(next), row.question_id);
      db.prepare("INSERT OR IGNORE INTO plan_iteration_retirements(question_id,task_id,project_id) VALUES (?,?,?)").run(row.question_id,row.task_id,row.project_id);
    }
  },
  `ALTER TABLE projects ADD COLUMN dod_enabled INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE task_dod (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, frozen INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE task_dod_items (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task_dod(task_id) ON DELETE CASCADE, position INTEGER NOT NULL, text TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0);`,
  `ALTER TABLE comments ADD COLUMN dod_order INTEGER;`,
  // Repeating queue reminders: the last verified eligibility of each queue head for the manager that is told (project, recipient, queue, card, stay). `generation`
  // counts verified capacity-blocked -> eligible transitions of that identity; `notified_generation` is the generation the last admitted reminder carried
  // (null: never admitted to this recipient). Separate from the idle episode, so ending an episode, stopping work or a restart cannot reset it.
  `CREATE TABLE queue_head_states (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     recipient TEXT NOT NULL,
     queue TEXT NOT NULL,
     task_id TEXT NOT NULL,
     stay_id TEXT NOT NULL,
     eligibility TEXT NOT NULL CHECK (eligibility IN ('blocked','eligible')),
     generation INTEGER NOT NULL DEFAULT 0,
     notified_generation INTEGER,
     observed_at TEXT NOT NULL,
     PRIMARY KEY (project_id, recipient, queue, task_id, stay_id)
   );`,
  `CREATE TABLE report_notification_overrides (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('ready','question','blocker')),
     PRIMARY KEY (project_id, kind)
   );`,
  // Plan iteration decisions go to the sessions that act on them. `blocked_saver` is the latest identified session whose plan save the hold
  // refused; an Allow decision row snapshots it in `saver_thread`. One delivery row per destination (a thread or the card) keeps its own receipt;
  // the notice row stays the ordered decision event (`routed`/`planned` once it uses this route, so the legacy drain never sees it). Local only.
  `ALTER TABLE plan_iteration_holds ADD COLUMN blocked_saver TEXT;
   ALTER TABLE plan_iteration_notices ADD COLUMN saver_thread TEXT;
   CREATE TABLE plan_iteration_deliveries (
     delivery_id TEXT PRIMARY KEY,
     notice_id TEXT NOT NULL REFERENCES plan_iteration_notices(notice_id) ON DELETE CASCADE,
     hold_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL,
     revision INTEGER NOT NULL, destination TEXT NOT NULL, payload TEXT NOT NULL,
     setter TEXT NOT NULL DEFAULT 'owner', state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT,
     attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, created_at TEXT NOT NULL,
     variant INTEGER NOT NULL DEFAULT 0,
     card_published INTEGER NOT NULL DEFAULT 0,
     UNIQUE (notice_id, destination, variant)
   );
   CREATE INDEX idx_plan_iteration_deliveries_hold ON plan_iteration_deliveries(hold_id, revision);`,
  // One ordered queue per project: `task_queue.position` becomes the project-wide rank and `thread_id` stays the queued lead (or the leadless sentinel). Every
  // existing row is renumbered by its old position first, so each former queue keeps its internal order (the old heads come before the old tails); ties break by
  // added time, destination and task id. Nothing else is rewritten: stays, logs, receipts and starts keep their identities. New log rows say whether a removal left
  // the first place of its destination (`lane_head_departure`); old rows stay null and keep their per-queue ranks. A start claimed from now on remembers the
  // queue stay it was chosen for (`scheduled_starts.queue_stay`: the stay id, or empty for none; null for a start claimed earlier), so a late outcome never ends another stay.
  (db: PluginDatabase) => {
    db.exec(`ALTER TABLE task_queue_log ADD COLUMN lane_head_departure INTEGER;
      ALTER TABLE scheduled_starts ADD COLUMN queue_stay TEXT;
      CREATE INDEX idx_task_queue_project_order ON task_queue(project_id, position);`);
    const rows = db.prepare<[], { task_id: string; project_id: string; position: number }>(
      "SELECT task_id, project_id, position FROM task_queue ORDER BY project_id, position, added_at, thread_id, task_id").all();
    const set = db.prepare<[number, string]>("UPDATE task_queue SET position=? WHERE task_id=?");
    let project = "", rank = 0;
    for (const row of rows) {
      if (row.project_id !== project) { project = row.project_id; rank = 0; }
      rank += 1;
      if (row.position !== rank) set.run(rank, row.task_id);
    }
  },
  // Automatic start of the first eligible card of the project queue: a separate per-project opt-in (absent row = off, local to this tracker and never exported). A send to a lead gets a
  // durable delivery hold (`hold` open/closed, null on rows written before) with the host's own identity of the exact input once it is bound, so no card is started twice and a slot is not
  // released before the exact turn is terminal; `origin` marks a send the dispatcher made.
  `CREATE TABLE queue_auto_dispatch (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
     changed_at TEXT NOT NULL
   );
   ALTER TABLE queue_starts ADD COLUMN origin TEXT;
   ALTER TABLE queue_starts ADD COLUMN hold TEXT CHECK (hold IN ('open','closed'));
   ALTER TABLE queue_starts ADD COLUMN queued_message_id TEXT;
   ALTER TABLE queue_starts ADD COLUMN request_id TEXT;
   ALTER TABLE queue_starts ADD COLUMN turn_id TEXT;
   ALTER TABLE queue_starts ADD COLUMN acked_at TEXT;
   ALTER TABLE queue_starts ADD COLUMN checked_at TEXT;
   CREATE INDEX queue_starts_open_hold ON queue_starts(task_id) WHERE hold='open';`,
  `CREATE TABLE oracle_settings (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     bb_project_id TEXT,
     thread_id TEXT,
     mode TEXT NOT NULL DEFAULT 'test' CHECK (mode = 'test'),
     CHECK ((bb_project_id IS NULL) = (thread_id IS NULL))
   );`,
  // Autonomous Oracle: the settings table gains the second mode and a generation that grows with every committed binding or mode
  // change; each routed decision revision keeps one local row (current routing and authorization state only, never exported).
  `CREATE TABLE oracle_settings_next (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     bb_project_id TEXT,
     thread_id TEXT,
     mode TEXT NOT NULL DEFAULT 'test' CHECK (mode IN ('test', 'autonomous')),
     generation INTEGER NOT NULL DEFAULT 1,
     CHECK ((bb_project_id IS NULL) = (thread_id IS NULL))
   );
   INSERT INTO oracle_settings_next (tracker_id, bb_project_id, thread_id, mode) SELECT tracker_id, bb_project_id, thread_id, mode FROM oracle_settings;
   DROP TABLE oracle_settings;
   ALTER TABLE oracle_settings_next RENAME TO oracle_settings;
   CREATE TABLE oracle_routes (
     question_id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     bb_project_id TEXT NOT NULL,
     thread_id TEXT NOT NULL,
     generation INTEGER NOT NULL,
     revision INTEGER NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('pending', 'assigned', 'answered', 'released')),
     delivery TEXT NOT NULL DEFAULT 'queued' CHECK (delivery IN ('queued', 'in_flight', 'accepted')),
     answered_revision INTEGER,
     reason TEXT,
     updated_at TEXT NOT NULL
   );
   CREATE INDEX idx_oracle_routes_task ON oracle_routes(task_id);
   CREATE INDEX idx_oracle_routes_live ON oracle_routes(thread_id) WHERE state IN ('pending', 'assigned');
   CREATE TRIGGER oracle_settings_changed AFTER UPDATE OF bb_project_id, thread_id, mode ON oracle_settings
   WHEN OLD.bb_project_id IS NOT NEW.bb_project_id OR OLD.thread_id IS NOT NEW.thread_id OR OLD.mode IS NOT NEW.mode
   BEGIN
     UPDATE oracle_settings SET generation = OLD.generation + 1 WHERE tracker_id = NEW.tracker_id;
     UPDATE oracle_routes SET state = 'released', reason = 'settings_changed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tracker_id = NEW.tracker_id AND state <> 'released';
   END;
   CREATE TRIGGER oracle_route_question_deleted AFTER DELETE ON task_questions BEGIN
     DELETE FROM oracle_routes WHERE question_id = OLD.id;
   END;
   ALTER TABLE plan_iteration_notices ADD COLUMN decider TEXT NOT NULL DEFAULT 'owner';
   CREATE TRIGGER oracle_route_card_moved AFTER UPDATE OF project_id, archived_at ON tasks
   WHEN OLD.project_id IS NOT NEW.project_id OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
   BEGIN
     UPDATE oracle_routes SET state = 'released', reason = 'card_changed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE task_id = NEW.id AND state <> 'released';
   END;`,
  // Retire repository checks and the local receipt/review gates; shared PR and answer state stays.
  `DROP TRIGGER IF EXISTS task_review_initial;
   DROP TRIGGER IF EXISTS task_review_status;
   DROP TRIGGER IF EXISTS task_review_approval;
   DROP TRIGGER IF EXISTS pr_link_history_insert;
   DROP TRIGGER IF EXISTS pr_link_history_update;
   DROP TRIGGER IF EXISTS pr_link_history_delete;
   DROP TABLE IF EXISTS checks_notice_attempts;
   DROP TABLE IF EXISTS checks_runner_owner;
   DROP TABLE IF EXISTS checks_config;
   DROP TABLE IF EXISTS checks_state;
   DROP TABLE IF EXISTS checks_delivery;
   DROP TABLE IF EXISTS checks_attempts;
   DROP TABLE IF EXISTS checks_ticks;
   DROP TABLE IF EXISTS checks_items;
   DROP TABLE IF EXISTS checks_stale_rollback;
   DROP TABLE IF EXISTS check_receipt_verdicts;
   DROP TABLE IF EXISTS task_review_log;
   DROP TABLE IF EXISTS pr_author_threads;
   DROP TABLE IF EXISTS pr_author_evidence;
   DROP TABLE IF EXISTS review_gate_decisions;
   DROP TABLE IF EXISTS pr_link_history;
   ALTER TABLE projects DROP COLUMN check_receipt;
   ALTER TABLE projects DROP COLUMN check_readiness;
   ALTER TABLE projects DROP COLUMN done_requires_review;
   ALTER TABLE projects DROP COLUMN done_from_statuses;`,
  `ALTER TABLE tasks ADD COLUMN progress_kind TEXT;
   ALTER TABLE tasks ADD COLUMN progress_revision INTEGER NOT NULL DEFAULT 0;
   CREATE TRIGGER report_progress_revision AFTER UPDATE OF progress_note, progress_kind ON tasks BEGIN
     UPDATE tasks SET progress_revision=OLD.progress_revision+1 WHERE id=NEW.id;
   END;
   CREATE TABLE report_type_routes (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, route TEXT NOT NULL CHECK(route IN ('none','lead','manager','both','removed')),
     PRIMARY KEY(project_id,kind)
   );
   INSERT INTO report_type_routes(project_id,kind,route)
     SELECT project_id,kind,'none' FROM report_notification_overrides;
   CREATE TABLE report_delivery_modes (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     mode TEXT NOT NULL CHECK(mode IN ('queue','steer'))
   );
   CREATE TABLE report_delivery_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT, report_id TEXT NOT NULL, created_at TEXT NOT NULL,
     project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, sender TEXT NOT NULL,
     kind TEXT, incident INTEGER NOT NULL, route TEXT NOT NULL, target_role TEXT NOT NULL,
     target_thread TEXT, mode TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL
   );
   CREATE INDEX report_delivery_log_task ON report_delivery_log(task_id,id DESC);`,
  // Report routes gain `up` (the card's lead reports to the manager, every other sender to the lead). SQLite cannot alter a CHECK, so the table is rebuilt with every stored route copied unchanged.
  `CREATE TABLE report_type_routes_next (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, route TEXT NOT NULL CHECK(route IN ('none','lead','manager','both','up','removed')),
     PRIMARY KEY(project_id,kind)
   );
   INSERT INTO report_type_routes_next(project_id,kind,route) SELECT project_id,kind,route FROM report_type_routes;
   DROP TABLE report_type_routes;
   ALTER TABLE report_type_routes_next RENAME TO report_type_routes;`,
  `CREATE TABLE report_type_modes (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('queue','steer')),
     PRIMARY KEY(project_id,kind)
   );
   INSERT INTO report_type_modes(project_id,kind,mode)
     SELECT m.project_id, d.kind, 'steer' FROM report_delivery_modes m
     CROSS JOIN (SELECT 'ready' AS kind UNION ALL SELECT 'question' UNION ALL SELECT 'blocker') d
     WHERE m.mode='steer' AND NOT EXISTS (SELECT 1 FROM report_type_routes r WHERE r.project_id=m.project_id AND r.kind=d.kind AND r.route='removed');
   INSERT OR IGNORE INTO report_type_modes(project_id,kind,mode)
     SELECT m.project_id,r.kind,'steer' FROM report_delivery_modes m JOIN report_type_routes r ON r.project_id=m.project_id
     WHERE m.mode='steer' AND r.route!='removed';
   DROP TABLE report_delivery_modes;`,
  // Queue dispatch mode (`remind` | `auto`, extensible for future modes): single source of truth migrated from `queue_auto_dispatch`.
  // Automatic unassigned launches also record `origin`, `retry_after` and sticky `auto_attach_blocked` on `scheduled_starts`.
  `CREATE TABLE queue_dispatch_modes (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     mode TEXT NOT NULL,
     changed_at TEXT NOT NULL
   );
   INSERT INTO queue_dispatch_modes(project_id, mode, changed_at)
     SELECT project_id, CASE WHEN enabled=1 THEN 'auto' ELSE 'remind' END, changed_at FROM queue_auto_dispatch;
   ALTER TABLE scheduled_starts ADD COLUMN origin TEXT;
   ALTER TABLE scheduled_starts ADD COLUMN retry_after TEXT;
   ALTER TABLE scheduled_starts ADD COLUMN auto_attach_blocked TEXT;`,
  `ALTER TABLE scheduled_starts ADD COLUMN pending_refusal_retryable INTEGER;`,
  `CREATE TABLE auto_reconcile_expectations (
     attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, outcome TEXT NOT NULL,
     observed_thread TEXT, observed_outcome TEXT
   );`,
  `CREATE TABLE task_context_pack_versions (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     version INTEGER NOT NULL CHECK(version > 0),
     created_at TEXT NOT NULL,
     author TEXT NOT NULL,
     payload TEXT NOT NULL,
     PRIMARY KEY(task_id, version)
   );`,
  `ALTER TABLE comments ADD COLUMN decision INTEGER NOT NULL DEFAULT 0 CHECK(decision IN (0,1));`,
  `CREATE TABLE decision_deliveries (comment_id TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE, attempt TEXT NOT NULL, payload TEXT NOT NULL);`,
] as const;

/** Approval rows written before the comment id existed: the N-th row is the N-th approving review comment, only where the counts agree. */
export function backfillApprovalComments(db: PluginDatabase): void {
  const cards = db.prepare<[], { task_id: string }>("SELECT DISTINCT task_id FROM task_review_log WHERE kind='approval' AND comment_id IS NULL").all();
  const rows = db.prepare<[string], { id: number }>("SELECT id FROM task_review_log WHERE task_id=? AND kind='approval' ORDER BY id");
  const comments = db.prepare<[string], { id: string }>(
    "SELECT id FROM comments WHERE task_id=? AND json_extract(evidence,'$.kind')='review' AND json_extract(evidence,'$.verdict')='approve' ORDER BY rowid");
  const set = db.prepare<[string, number]>("UPDATE task_review_log SET comment_id=? WHERE id=?");
  for (const { task_id } of cards) {
    const log = rows.all(task_id), found = comments.all(task_id);
    if (log.length === found.length) log.forEach((row, index) => set.run(found[index]!.id, row.id));
  }
}

export function initializeTasksSchema(db: PluginDatabase, log: Log = () => {}): void {
  db.pragma("foreign_keys = ON");
  // A large transaction must not retain its peak WAL allocation after checkpoints can reset it.
  db.pragma("journal_size_limit = 4194304");
  // Fresh databases can reclaim pages incrementally without a blocking rebuild during startup.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get()) db.pragma("auto_vacuum = INCREMENTAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    )
  `);

  const hasVersion = db.prepare<[number], { found: number }>(
    "SELECT 1 AS found FROM schema_version WHERE version = ?",
  );
  const recordVersion = db.prepare<[number, string]>(
    "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)",
  );

  const migrate = db.transaction(() => {
    for (const [index, sql] of MIGRATIONS.entries()) {
      const version = index + 1;
      if (hasVersion.get(version)) continue;
      if (typeof sql === "string") db.exec(sql);
      else sql(db, log);
      recordVersion.run(version, new Date().toISOString());
    }
  });

  // Rebuilding tasks (12) or projects (29) must preserve the rows that reference them.
  const rebuilding = !hasVersion.get(12) || !hasVersion.get(29);
  if (rebuilding) db.pragma("foreign_keys = OFF");
  try {
    migrate();
    db.prepare("UPDATE report_delivery_log SET outcome='unknown', reason='restart' WHERE outcome='pending'").run();
  } finally {
    db.pragma("foreign_keys = ON");
  }
}
