/** Generated from the 0.229.1 migration chain. Add future changes as migration 143 or later. */
export const BASELINE_VERSION = 142;
export const BASELINE_SQL = `CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

CREATE TABLE folders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      parent_folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

CREATE TABLE labels (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      color TEXT NOT NULL,
      UNIQUE (project_id, name)
    );

CREATE TABLE task_labels (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
      PRIMARY KEY (task_id, label_id)
    );

CREATE TABLE comments (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('user', 'agent', 'system')),
      author_name TEXT NOT NULL,
      preset_name TEXT,
      thread_id TEXT,
      body TEXT NOT NULL,
      notified_count INTEGER NOT NULL DEFAULT 0 CHECK (notified_count >= 0),
      created_at TEXT NOT NULL, evidence TEXT, dod_order INTEGER, decision INTEGER NOT NULL DEFAULT 0 CHECK(decision IN (0,1)),
      CHECK (thread_id IS NULL OR thread_id GLOB 'thr_*')
    );

CREATE TABLE attachments (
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

CREATE TABLE task_threads (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      preset_name TEXT NOT NULL,
      title TEXT NOT NULL,
      live_status TEXT NOT NULL CHECK (live_status IN ('starting', 'working', 'idle', 'completed', 'failed')),
      attached_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, created_for_task INTEGER NOT NULL DEFAULT 0 CHECK (created_for_task IN (0, 1)), link_origin TEXT CHECK (link_origin IS NULL OR link_origin IN
     ('delegate_spawn', 'delegate_existing', 'scheduled_spawn', 'scheduled_existing', 'discovery', 'parent', 'manual')), last_working_at TEXT, role TEXT CHECK (role IS NULL OR (length(role) BETWEEN 1 AND 32 AND role GLOB '[a-z]*' AND role NOT GLOB '*[^a-z0-9-]*')), historical_lead INTEGER NOT NULL DEFAULT 0 CHECK (historical_lead IN (0, 1) AND (historical_lead = 0 OR role IS 'lead')),
      UNIQUE (task_id, thread_id),
      CHECK (thread_id GLOB 'thr_*')
    );

CREATE TABLE presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      reasoning_level TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      instructions TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      created_at TEXT NOT NULL
    , environment_kind TEXT NOT NULL DEFAULT 'project-default'
      CHECK (environment_kind IN ('project-default', 'new-worktree')), base_branch TEXT, machine_id TEXT, service_tier TEXT);

CREATE INDEX idx_folders_parent ON folders(parent_folder_id);

CREATE INDEX idx_task_labels_label ON task_labels(label_id, task_id);

CREATE INDEX idx_comments_task_order ON comments(task_id, created_at, id);

CREATE INDEX idx_attachments_task ON attachments(task_id);

CREATE INDEX idx_attachments_comment ON attachments(comment_id);

CREATE INDEX idx_task_threads_task_status ON task_threads(task_id, live_status);

CREATE INDEX idx_task_threads_thread ON task_threads(thread_id);

CREATE TABLE task_list_revision (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL CHECK (revision >= 0)
    );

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

CREATE TABLE task_key_aliases (
      prefix TEXT NOT NULL COLLATE NOCASE,
      number INTEGER NOT NULL CHECK (number >= 1),
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      PRIMARY KEY (prefix, number)
    );

CREATE INDEX idx_task_key_aliases_task ON task_key_aliases(task_id);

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

CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      number INTEGER NOT NULL CHECK (number >= 1),
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (length(status) BETWEEN 1 AND 64),
      priority TEXT NOT NULL CHECK (priority IN ('urgent', 'high', 'medium', 'low', 'none')),
      due_date TEXT,
      parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      position REAL NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'task'
      CHECK (type IN ('task', 'epic')), epic_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, archived_at TEXT, progress_note TEXT, progress_updated_at TEXT, progress_updated_by TEXT, progress_kind TEXT, progress_revision INTEGER NOT NULL DEFAULT 0,
      UNIQUE (project_id, number),
      CHECK (parent_task_id IS NULL OR parent_task_id <> id),
      CHECK (due_date IS NULL OR due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
    );

CREATE INDEX idx_tasks_board ON tasks(project_id, status, position);

CREATE INDEX idx_tasks_parent ON tasks(parent_task_id, position);

CREATE INDEX idx_tasks_priority ON tasks(priority);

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

CREATE INDEX idx_tasks_epic ON tasks(epic_id, position);

CREATE INDEX idx_tasks_archive ON tasks(project_id, archived_at, status);

CREATE TABLE git_sync_projects (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, payload TEXT NOT NULL, last_attempt_at INTEGER
  );

CREATE TABLE task_pr_links (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, identity TEXT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(task_id, identity)
  );

CREATE TABLE git_pr_snapshots (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, identity TEXT NOT NULL, payload TEXT, error TEXT, last_attempt_at INTEGER, failure_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, identity));

CREATE TABLE sequences (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, next INTEGER NOT NULL, format TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(project_id, name));

CREATE TABLE sequence_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL, rendered TEXT NOT NULL, task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, task_key TEXT NOT NULL, pr_url TEXT, thread_id TEXT, claimed_at TEXT NOT NULL, state TEXT NOT NULL, released_at TEXT, reason TEXT, FOREIGN KEY(project_id, name) REFERENCES sequences(project_id, name) ON DELETE CASCADE, UNIQUE(project_id, name, value));

CREATE INDEX idx_sequence_claims_task ON sequence_claims(task_id, state);

CREATE TABLE resource_locks (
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

CREATE INDEX idx_resource_lock_events ON resource_lock_events(project_id, name, id);

CREATE TABLE task_activity_history (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE);

CREATE TRIGGER task_activity_agent_comment AFTER INSERT ON comments
   WHEN NEW.kind='agent' AND NEW.thread_id IS NOT NULL
   BEGIN INSERT OR IGNORE INTO task_activity_history(task_id) VALUES (NEW.task_id); END;

CREATE TABLE task_activity_claims (thread_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, turn_id TEXT NOT NULL);

CREATE TABLE task_activity_queue (thread_id TEXT NOT NULL, queue_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, PRIMARY KEY(thread_id, queue_id));

CREATE TABLE task_dependencies (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     blocking_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, created_at TEXT,
     PRIMARY KEY (task_id, blocking_task_id),
     CHECK (task_id <> blocking_task_id)
   );

CREATE INDEX idx_task_dependencies_blocker ON task_dependencies(blocking_task_id, task_id);

CREATE TABLE task_schedules (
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

CREATE TABLE legacy_done_tasks (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE);

CREATE TRIGGER legacy_done_tasks_leave AFTER UPDATE OF status ON tasks
   WHEN OLD.status != NEW.status BEGIN DELETE FROM legacy_done_tasks WHERE task_id=NEW.id; END;

CREATE TABLE task_relations (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     related_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     PRIMARY KEY (task_id, related_task_id),
     CHECK (task_id < related_task_id)
   );

CREATE INDEX idx_task_relations_related ON task_relations(related_task_id, task_id);

CREATE TRIGGER task_parent_fallback_release AFTER UPDATE OF status ON tasks
   WHEN NEW.status IN ('done','canceled') AND OLD.status <> NEW.status
   BEGIN DELETE FROM task_threads WHERE task_id=NEW.id AND preset_name='Parent thread'; END;

CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL UNIQUE COLLATE NOCASE,
      next_task_number INTEGER NOT NULL DEFAULT 1 CHECK (next_task_number >= 1),
      color TEXT NOT NULL,
      folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
      linked_bb_project_id TEXT,
      created_at TEXT NOT NULL, statuses TEXT, auto_archive_after_days TEXT
     CHECK (auto_archive_after_days IN ('off', '3', '7', '14', '30')), stale_idle_minutes TEXT
     CHECK (stale_idle_minutes IN ('off', '30', '45', '60', '120')), status_notifications TEXT CHECK(status_notifications IN ('off','all','done')), workflow_policy TEXT, planning TEXT CHECK (planning IN ('off', 'optional', 'required')), plan_flags_initialized INTEGER NOT NULL DEFAULT 0 CHECK (plan_flags_initialized IN (0, 1)), planning_changed_at TEXT, planning_previous TEXT CHECK (planning_previous IS NULL OR planning_previous IN ('off', 'optional', 'required')), archive_threads_on_close TEXT NOT NULL DEFAULT 'on' CHECK (archive_threads_on_close IN ('on', 'off')), archive_reviewer_on_approval TEXT NOT NULL DEFAULT 'on' CHECK (archive_reviewer_on_approval IN ('on', 'off')), strict_planning TEXT NOT NULL DEFAULT 'off' CHECK (strict_planning IN ('off','on')), spec_labels TEXT NOT NULL DEFAULT '["Confirm","Correct"]', notify_manager_on_plan_scope_change TEXT NOT NULL DEFAULT 'on' CHECK (notify_manager_on_plan_scope_change IN ('on', 'off')), steer_reviewer_verdicts TEXT NOT NULL DEFAULT 'off' CHECK (steer_reviewer_verdicts IN ('on', 'off')), plan_exemption_policy TEXT NOT NULL DEFAULT 'off' CHECK (plan_exemption_policy IN ('off', 'manager', 'lead_or_manager')), require_recap_approval TEXT NOT NULL DEFAULT 'off' CHECK (require_recap_approval IN ('on', 'off')), session_role_instructions TEXT, overview TEXT NOT NULL DEFAULT 'off' CHECK (overview IN ('off','on')), max_plan_iterations INTEGER DEFAULT 3 CHECK (max_plan_iterations IS NULL OR max_plan_iterations BETWEEN 1 AND 100), owner_language TEXT NOT NULL DEFAULT 'en' CHECK (owner_language IN ('en','ru')), dod_enabled INTEGER NOT NULL DEFAULT 0,
      CHECK (prefix = upper(prefix)),
      CHECK (linked_bb_project_id IS NULL OR linked_bb_project_id GLOB 'proj_*')
    );

CREATE INDEX idx_projects_folder ON projects(folder_id);

CREATE TRIGGER task_list_revision_project_prefix
    AFTER UPDATE OF prefix ON projects
    WHEN OLD.prefix <> NEW.prefix BEGIN
      UPDATE task_list_revision SET revision = revision + 1 WHERE id = 1;
    END;

CREATE TABLE task_plans (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     format TEXT NOT NULL DEFAULT 'markdown',
     version INTEGER NOT NULL CHECK (version >= 1),
     body TEXT NOT NULL,
     state TEXT NOT NULL CHECK (state IN ('draft', 'in_review', 'changes_requested', 'approved')),
     updated_at TEXT NOT NULL,
     author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'person')),
     author_thread TEXT CHECK (author_thread IS NULL OR author_thread GLOB 'thr_*'),
     author_name TEXT NOT NULL
   , reviewer_kind TEXT CHECK (reviewer_kind IS NULL OR reviewer_kind IN ('owner', 'thread')), reviewer_thread TEXT, review_version INTEGER, approved_version INTEGER, approved_at TEXT, scope_question TEXT, first_approved_version INTEGER, scope_changed_at TEXT, recap_confirmed_hash TEXT, recap_confirmed_version INTEGER, recap_confirmed_at TEXT, recap_confirmed_by TEXT, recap_first_confirmed_at TEXT, recap_requested_version INTEGER, recap_requested_by TEXT, recap_body TEXT, recap_revision INTEGER NOT NULL DEFAULT 0, recap_updated_at TEXT, recap_updated_by TEXT, recap_ack_revision INTEGER, recap_ack_at TEXT, recap_ack_by TEXT, recap_first_ack_at TEXT, recap_gate_approved_revision INTEGER, recap_gate_approved_at TEXT, recap_gate_approved_by TEXT, recap_refresh_required INTEGER NOT NULL DEFAULT 0 CHECK (recap_refresh_required IN (0, 1)), recap_changes_revision INTEGER, recap_changes_comment TEXT, recap_changes_at TEXT, recap_changes_by TEXT, recap_ack_body TEXT);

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
   );

CREATE TABLE task_plan_notes (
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
     updated_at TEXT NOT NULL, author_kind TEXT NOT NULL DEFAULT 'person' CHECK (author_kind IN ('person', 'thread')), author_thread TEXT,
     UNIQUE (task_id, number)
   );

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
   , dedicated_reviewer INTEGER NOT NULL DEFAULT 0 CHECK (dedicated_reviewer IN (0, 1)), archive_state TEXT CHECK (archive_state IS NULL OR archive_state IN ('pending', 'archiving', 'archived', 'kept')), archive_seen_active INTEGER NOT NULL DEFAULT 0);

CREATE INDEX idx_task_plan_reviews_task ON task_plan_reviews(task_id, id);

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
     parent_attempts INTEGER NOT NULL DEFAULT 0, turn_generation INTEGER NOT NULL DEFAULT 0, turn_baseline TEXT, turn_baseline_at TEXT, work_seen INTEGER NOT NULL DEFAULT 0 CHECK (work_seen IN (0, 1)),
     PRIMARY KEY (closure_id, thread_id)
   );

CREATE INDEX idx_closure_threads_thread ON closure_threads(thread_id);

CREATE TABLE attention_rev (tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, rev INTEGER NOT NULL DEFAULT 0);

CREATE TABLE attention_modes (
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

CREATE TABLE attention_handback (
     tracker_id TEXT NOT NULL, kind TEXT NOT NULL, generation INTEGER NOT NULL, occurrence_id TEXT NOT NULL,
     -- The key the card had when the handback became ready: a published handback never changes under its token.
     task_key TEXT NOT NULL,
     PRIMARY KEY (tracker_id, kind, generation, occurrence_id)
   );

CREATE TABLE attention_acks (
     tracker_id TEXT NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL, generation INTEGER NOT NULL, direction TEXT NOT NULL,
     fence_id TEXT NOT NULL, ids_hash TEXT NOT NULL, result_json TEXT NOT NULL,
     PRIMARY KEY (tracker_id, kind, token)
   );

CREATE TABLE manager_attention (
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
   , executor_state TEXT CHECK(executor_state IS NULL OR executor_state IN ('pending','sending','sent','none','failed','unknown')), executor_at TEXT);

CREATE INDEX idx_manager_attention_rev ON manager_attention(tracker_id, kind, rev);

CREATE INDEX idx_manager_attention_task ON manager_attention(task_id, kind, signal, cleared_at);

CREATE TABLE attention_attempts (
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

CREATE INDEX idx_attention_attempts_rev ON attention_attempts(tracker_id, kind, rev);

CREATE TABLE attention_attempt_items (
     attempt_id TEXT NOT NULL REFERENCES attention_attempts(attempt_id) ON DELETE CASCADE,
     occurrence_id TEXT NOT NULL,
     PRIMARY KEY (attempt_id, occurrence_id)
   );

CREATE INDEX idx_attention_attempt_items_occurrence ON attention_attempt_items(occurrence_id);

CREATE TABLE attention_observations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, at TEXT NOT NULL, task_id TEXT NOT NULL, signal TEXT NOT NULL,
     validity TEXT NOT NULL CHECK (validity IN ('valid', 'unknown')), rev INTEGER NOT NULL
   );

CREATE INDEX idx_attention_observations_rev ON attention_observations(tracker_id, kind, rev);

CREATE TABLE attention_unknown (tracker_id TEXT NOT NULL, kind TEXT NOT NULL, task_id TEXT NOT NULL, signal TEXT NOT NULL, PRIMARY KEY (tracker_id, kind, task_id, signal));

CREATE TABLE attention_manager (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     manager TEXT, changed_at TEXT, previous TEXT
   , revision INTEGER NOT NULL DEFAULT 0);

CREATE TABLE plan_debt_episodes (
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
       expanded INTEGER NOT NULL DEFAULT 0, candidates TEXT,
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
       updated_at TEXT NOT NULL, cursor TEXT,
       PRIMARY KEY (episode_id, trigger, destination)
     );

CREATE INDEX idx_task_pr_links_identity ON task_pr_links(identity, task_id);

CREATE TABLE pr_event_settings (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     events TEXT NOT NULL DEFAULT 'on' CHECK (events IN ('on', 'off')),
     manager TEXT NOT NULL DEFAULT 'off' CHECK (manager IN ('on', 'off'))
   );

CREATE TABLE pr_event_state (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     remote_id TEXT NOT NULL,
     initialized_at TEXT NOT NULL,
     verdict_key TEXT,
     queue_entry TEXT,
     queue_seen_at TEXT,
     merge_sha TEXT,
     merge_seen_at TEXT,
     unlinked_at TEXT, queue_enqueued_at TEXT,
     PRIMARY KEY (project_id, remote_id)
   );

CREATE TABLE pr_events (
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

CREATE TABLE pr_event_deliveries (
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
     updated_at TEXT NOT NULL, held_until TEXT, woken_at TEXT,
     UNIQUE (event_id, task_id, role)
   );

CREATE INDEX idx_pr_event_deliveries_state ON pr_event_deliveries(state, created_at);

CREATE INDEX idx_pr_event_deliveries_task ON pr_event_deliveries(task_id, created_at);

CREATE TABLE pr_deploy_waits (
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
     settled_at TEXT, swept_at TEXT,
     PRIMARY KEY (project_id, remote_id)
   );

CREATE TABLE task_pauses (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     source TEXT NOT NULL CHECK(source IN ('manual','auto')), signal TEXT NOT NULL,
     thread_id TEXT NOT NULL, reason TEXT NOT NULL, started_at TEXT NOT NULL,
     until TEXT, applied INTEGER NOT NULL CHECK(applied IN (0,1)), coverage_started_at TEXT,
     UNIQUE(task_id, signal, thread_id)
   );

CREATE UNIQUE INDEX task_pauses_manual ON task_pauses(task_id) WHERE signal='manual';

CREATE TABLE pause_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, task_id TEXT,
     task_key TEXT, at TEXT NOT NULL, event TEXT NOT NULL, source TEXT, signal TEXT,
     end_reason TEXT, thread_id TEXT, previous_threads TEXT, arm TEXT, applied INTEGER,
     until TEXT, detail TEXT
   , signal_thread_id TEXT, coverage_started_at TEXT, pause_started_at TEXT);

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

CREATE TRIGGER task_pause_status_guard BEFORE UPDATE OF status ON tasks
   WHEN NEW.status <> OLD.status AND EXISTS (
     SELECT 1 FROM task_pauses WHERE task_id=OLD.id AND applied=1 AND signal IN ('manual','background')
   ) BEGIN SELECT RAISE(ABORT, 'end applied pauses before changing status'); END;

CREATE TABLE pause_sample_runs (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     at TEXT NOT NULL, PRIMARY KEY(project_id,at)
   );

CREATE TABLE project_pr_history (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     first_linked_at TEXT NOT NULL
   );

CREATE TRIGGER project_pr_history_insert AFTER INSERT ON task_pr_links BEGIN
     INSERT OR IGNORE INTO project_pr_history(project_id, first_linked_at)
       SELECT project_id, strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM tasks WHERE id=NEW.task_id;
   END;

CREATE TRIGGER project_pr_history_move AFTER UPDATE OF project_id ON tasks
   WHEN NEW.project_id <> OLD.project_id AND EXISTS(SELECT 1 FROM task_pr_links WHERE task_id=NEW.id) BEGIN
     INSERT OR IGNORE INTO project_pr_history(project_id, first_linked_at)
       VALUES (NEW.project_id, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
   END;

CREATE TABLE pr_review_moves (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        identity TEXT NOT NULL, reviewed_head TEXT, state TEXT NOT NULL CHECK (state IN ('open','not_open')),
        PRIMARY KEY(task_id, identity)
      );

CREATE TABLE task_question_holds (
    question_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    held_by TEXT NOT NULL
  );

CREATE INDEX idx_task_question_holds_task ON task_question_holds(task_id);

CREATE TABLE task_queue (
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
   , lane_head_departure INTEGER);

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

CREATE TABLE attention_withdrawals (
    attempt_id TEXT NOT NULL REFERENCES attention_attempts(attempt_id) ON DELETE CASCADE,
    occurrence_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','done')),
    at TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (attempt_id, occurrence_id)
  );

CREATE TABLE task_idempotency (project_id TEXT NOT NULL, key TEXT NOT NULL, task_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (project_id, key));

CREATE TABLE check_answer_claims (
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

CREATE INDEX check_answer_outbox_task ON check_answer_outbox(task_id, thread_id, state);

CREATE TABLE pause_expiry_notices (
     pause_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, setter TEXT NOT NULL,
     reason TEXT NOT NULL, started_at TEXT NOT NULL, until TEXT NOT NULL, expired_at TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown','unknown_on_card','failed_on_card','on_card')),
     attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT
   );

CREATE TABLE scheduled_starts (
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
   , agent TEXT, manual INTEGER NOT NULL DEFAULT 0, queue_stay TEXT, origin TEXT, retry_after TEXT, auto_attach_blocked TEXT, pending_refusal_retryable INTEGER);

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

CREATE TABLE scheduled_start_settings (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, args TEXT NOT NULL);

CREATE TABLE task_start_reminders (
     reminder_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, task_key TEXT NOT NULL,
     stay_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('ready','capacity_unknown')), detail TEXT NOT NULL, setter TEXT NOT NULL, created_at TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','unknown','unknown_on_card','failed_on_card','on_card','canceled')),
     attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT
   );

CREATE UNIQUE INDEX one_start_reminder ON task_start_reminders(task_id, stay_id) WHERE state<>'canceled';

CREATE TABLE queue_starts (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, project_id TEXT NOT NULL, stay TEXT NOT NULL, thread_id TEXT NOT NULL,
     state TEXT NOT NULL CHECK(state IN ('sending','sent','failed','unknown')), marker TEXT NOT NULL, actor TEXT NOT NULL, error TEXT,
     surfaced INTEGER NOT NULL DEFAULT 0, attempted_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   , origin TEXT, hold TEXT CHECK (hold IN ('open','closed')), queued_message_id TEXT, request_id TEXT, turn_id TEXT, acked_at TEXT, checked_at TEXT);

CREATE UNIQUE INDEX one_queue_start_per_stay ON queue_starts(task_id, stay) WHERE state IN ('sending','sent','unknown');

CREATE UNIQUE INDEX one_queue_start_in_flight ON queue_starts(task_id) WHERE state IN ('sending','unknown');

CREATE TABLE pr_read_episodes (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     started_at TEXT NOT NULL,
     flagged_at TEXT
   );

CREATE TABLE recovery_parent_notices (
     thread_id TEXT NOT NULL,
     retry_of_turn_request_id TEXT NOT NULL,
     PRIMARY KEY (thread_id, retry_of_turn_request_id)
   );

CREATE TABLE executor_holder_roles (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     roles TEXT NOT NULL
   );

CREATE TABLE queue_reminder_settings (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     repeat INTEGER NOT NULL DEFAULT 0 CHECK(repeat IN (0,1)),
     interval_minutes INTEGER NOT NULL DEFAULT 120 CHECK(interval_minutes BETWEEN 30 AND 1440)
   );

CREATE TABLE queue_idle_episodes (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     started_at TEXT NOT NULL,
     anchor_at TEXT,
     observed_at TEXT,
     observed_heads TEXT
   , episode_id TEXT);

CREATE TABLE queue_digests (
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
   , queued_message_id TEXT, waiting INTEGER NOT NULL DEFAULT 0, episode_id TEXT, admitted_at TEXT, unreadable_since TEXT);

CREATE UNIQUE INDEX queue_digests_outstanding ON queue_digests(project_id) WHERE state IN ('pending','sending','unknown','failed_on_card','unknown_on_card');

CREATE TABLE queue_idle_days (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     day TEXT NOT NULL,
     idle_ms INTEGER NOT NULL DEFAULT 0,
     reminders INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day)
   );

CREATE TABLE queue_idle_head_days (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     day TEXT NOT NULL,
     queue TEXT NOT NULL,
     head_ms INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day, queue)
   );

CREATE TABLE wns_settings (
     project_id TEXT PRIMARY KEY,
     mode TEXT NOT NULL CHECK (mode IN ('measure','remind'))
   );

CREATE TABLE wns_stays (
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

CREATE TABLE wns_day_cards (
     project_id TEXT NOT NULL,
     day TEXT NOT NULL,
     task_id TEXT NOT NULL,
     kind TEXT NOT NULL CHECK (kind IN ('executor','parent')),
     ms INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day, task_id, kind)
   );

CREATE TABLE wns_day_stats (
     project_id TEXT NOT NULL,
     day TEXT NOT NULL,
     sweeps INTEGER NOT NULL DEFAULT 0,
     unknown INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, day)
   );

CREATE TABLE wns_reminders (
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
   , withdrawn_at TEXT);

CREATE INDEX wns_reminders_task ON wns_reminders(task_id, created_at);

CREATE UNIQUE INDEX wns_reminders_outstanding ON wns_reminders(task_id) WHERE state IN ('pending','sending','unknown','failed_on_card','unknown_on_card');

CREATE TABLE wns_sampled (
     task_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     sampled_at TEXT NOT NULL
   );

CREATE UNIQUE INDEX idx_task_threads_one_lead ON task_threads(task_id) WHERE role = 'lead' AND historical_lead = 0;

CREATE TABLE session_roles (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     roles TEXT NOT NULL,
     revision INTEGER NOT NULL CHECK (revision >= 1),
     updated_at TEXT NOT NULL
   );

CREATE TABLE session_role_grants (
     digest TEXT PRIMARY KEY,
     manager TEXT NOT NULL,
     project_id TEXT NOT NULL,
     request TEXT NOT NULL,
     expires_at TEXT NOT NULL
   );

CREATE TABLE task_retired_leads (
     id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
     preset_name TEXT NOT NULL,
     title TEXT NOT NULL,
     attached_at TEXT NOT NULL,
     retired_at TEXT NOT NULL,
     reason TEXT NOT NULL CHECK (reason IN ('archived', 'deleted', 'missing', 'released')),
     UNIQUE (task_id, thread_id)
   );

CREATE TABLE task_plan_exemptions (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     reason TEXT NOT NULL,
     by_thread_id TEXT NOT NULL CHECK (by_thread_id GLOB 'thr_*'),
     at TEXT NOT NULL
   );

CREATE TABLE task_recap_notes (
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
   );

CREATE TABLE git_manual_syncs (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     started_at INTEGER NOT NULL,
     caller_kind TEXT NOT NULL,
     thread_id TEXT,
     PRIMARY KEY (project_id, started_at)
   );

CREATE TABLE git_card_refreshes (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     started_at INTEGER NOT NULL
   );

CREATE TABLE github_rest_cache (
     key TEXT PRIMARY KEY,
     generation TEXT NOT NULL,
     etag TEXT NOT NULL,
     body TEXT NOT NULL,
     bytes INTEGER NOT NULL,
     validated_at INTEGER NOT NULL,
     accessed_at INTEGER NOT NULL
   );

CREATE INDEX github_rest_cache_expiry ON github_rest_cache(validated_at);

CREATE TABLE project_active_card_limits (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     card_limit INTEGER CHECK (card_limit IS NULL OR card_limit >= 1),
     revision INTEGER NOT NULL CHECK (revision >= 1),
     overage_since TEXT,
     overage_cause TEXT,
     updated_at TEXT NOT NULL
   , holds_read_at TEXT);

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
   );

CREATE TABLE lead_tenure (
     task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
     thread_id TEXT NOT NULL,
     tenure TEXT NOT NULL,
     started_at TEXT NOT NULL
   );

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
   END;

CREATE TABLE active_card_gate_attempts (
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

CREATE INDEX idx_gate_attempt_project ON active_card_gate_attempts(project_id, state);

CREATE TABLE task_role_restorations (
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

CREATE TRIGGER task_role_restorations_role_change AFTER UPDATE OF role ON task_threads
   WHEN OLD.role IS NOT NEW.role BEGIN
     DELETE FROM task_role_restorations WHERE task_id = NEW.task_id AND thread_id = NEW.thread_id;
   END;

CREATE TABLE staffing_projects (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
     updated_at TEXT NOT NULL
   , enabled_since TEXT, protocol INTEGER NOT NULL DEFAULT 1 CHECK(protocol IN (1, 2)), catalog_empty_episode TEXT);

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
     created_at TEXT NOT NULL, protocol INTEGER NOT NULL DEFAULT 1 CHECK(protocol IN (1, 2)),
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
     agreed_profile TEXT, agreed_how TEXT, agreed_by TEXT, agreed_at TEXT, agreed_reason TEXT, lead_pair TEXT, planner_pair TEXT, agreed_pair TEXT,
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
   , dispatch_seq INTEGER NOT NULL DEFAULT 0, protocol INTEGER NOT NULL DEFAULT 1 CHECK(protocol IN (1, 2)), expected_digest TEXT, hold_catalog_revision TEXT);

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
   , outcome_checked_at TEXT, env_kind TEXT, env_base_branch TEXT, task_sha256 TEXT, brief_sha256 TEXT, fence_released_at TEXT, host_id TEXT, environment_id TEXT, family_key TEXT);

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
   );

CREATE TABLE auto_pause_comment_proof (
      comment_id TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      body_sha256 TEXT NOT NULL,
      event TEXT NOT NULL CHECK (event IN ('start', 'end')),
      source TEXT NOT NULL,
      signal TEXT NOT NULL
    );

CREATE TABLE card_type_preparations (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     type_id TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL,
     legacy_limit INTEGER,
     legacy_revision INTEGER NOT NULL,
     revision INTEGER NOT NULL,
     exemptions TEXT NOT NULL CHECK (exemptions = 'none'),
     updated_at TEXT NOT NULL
   );

CREATE TABLE staffing_reminder_decisions (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     role TEXT NOT NULL DEFAULT '',
     project_id TEXT NOT NULL,
     identity TEXT NOT NULL,
     reason TEXT NOT NULL,
     decided_at TEXT NOT NULL,
     PRIMARY KEY (task_id, kind, role)
   );

CREATE TABLE plan_iteration_holds (
     id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     first_approved_version INTEGER NOT NULL, blocked_version INTEGER NOT NULL, plan_limit INTEGER NOT NULL,
     question_id TEXT NOT NULL UNIQUE, cut_option_id TEXT NOT NULL, split_option_id TEXT NOT NULL,
     choice TEXT CHECK (choice IN ('cut','split','grant','withdrawn')),
     allowance INTEGER, created_at TEXT NOT NULL
   , origin_version INTEGER NOT NULL DEFAULT 0, reduce_option_id TEXT, cancel_option_id TEXT, terminal_outcome TEXT, reset_version INTEGER, legacy_dormant INTEGER NOT NULL DEFAULT 0, retired INTEGER NOT NULL DEFAULT 0, blocked_saver TEXT);

CREATE INDEX idx_plan_iteration_holds_task ON plan_iteration_holds(task_id, created_at, id);

CREATE INDEX idx_plan_iteration_holds_project ON plan_iteration_holds(project_id);

CREATE TRIGGER delete_plan_iteration_question AFTER DELETE ON plan_iteration_holds BEGIN
     DELETE FROM task_questions WHERE id=OLD.question_id;
   END;

CREATE TABLE attention_manager_claims (
     id TEXT PRIMARY KEY, tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     bb_project_id TEXT NOT NULL, actor TEXT NOT NULL, previous_manager TEXT, manager TEXT NOT NULL,
     cause TEXT NOT NULL, claimed_at TEXT NOT NULL, revision INTEGER NOT NULL,
     reverted_at TEXT, revert_revision INTEGER,
     notice_delivered INTEGER NOT NULL DEFAULT 0, notice_attempts INTEGER NOT NULL DEFAULT 0,
     UNIQUE (tracker_id, revision)
   );

CREATE TABLE plan_iteration_notices (
     notice_id TEXT PRIMARY KEY,
     hold_id TEXT NOT NULL REFERENCES plan_iteration_holds(id) ON DELETE CASCADE,
     project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, setter TEXT NOT NULL DEFAULT 'owner',
     state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT,
     attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, decision TEXT, created_at TEXT NOT NULL,
     question_revision INTEGER, changed_answer INTEGER NOT NULL DEFAULT 0, additional_versions INTEGER, saver_thread TEXT, decider TEXT NOT NULL DEFAULT 'owner',
     UNIQUE (hold_id, question_revision)
   );

CREATE TABLE staffing_catalog_notices (
     notice_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL DEFAULT '', task_key TEXT NOT NULL DEFAULT '',
     setter TEXT NOT NULL DEFAULT 'Work Board',
     text TEXT NOT NULL, created_at TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, recipient TEXT,
     attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT
   );

CREATE TABLE active_card_holds (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     task_id TEXT NOT NULL,
     since TEXT NOT NULL,
     origin_path TEXT,
     origin_at TEXT,
     origin_cause TEXT,
     PRIMARY KEY (project_id, task_id)
   );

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
   );

CREATE TABLE plan_reduction_notices (
     notice_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL,
     setter TEXT NOT NULL DEFAULT 'owner', state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
     recipient TEXT, attempted_at TEXT, next_at TEXT, cursor TEXT, last_error TEXT, created_at TEXT NOT NULL
   );

CREATE TABLE plan_iteration_retirements (question_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, project_id TEXT NOT NULL);

CREATE TABLE task_dod (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, frozen INTEGER NOT NULL DEFAULT 0);

CREATE TABLE task_dod_items (id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task_dod(task_id) ON DELETE CASCADE, position INTEGER NOT NULL, text TEXT NOT NULL, checked INTEGER NOT NULL DEFAULT 0);

CREATE TABLE queue_head_states (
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
   );

CREATE TABLE report_notification_overrides (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('ready','question','blocker')),
     PRIMARY KEY (project_id, kind)
   );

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

CREATE INDEX idx_plan_iteration_deliveries_hold ON plan_iteration_deliveries(hold_id, revision);

CREATE INDEX idx_task_queue_project_order ON task_queue(project_id, position);

CREATE TABLE queue_auto_dispatch (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
     changed_at TEXT NOT NULL
   );

CREATE INDEX queue_starts_open_hold ON queue_starts(task_id) WHERE hold='open';

CREATE TABLE "oracle_settings" (
     tracker_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     bb_project_id TEXT,
     thread_id TEXT,
     mode TEXT NOT NULL DEFAULT 'test' CHECK (mode IN ('test', 'autonomous')),
     generation INTEGER NOT NULL DEFAULT 1,
     CHECK ((bb_project_id IS NULL) = (thread_id IS NULL))
   );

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

CREATE TRIGGER oracle_route_card_moved AFTER UPDATE OF project_id, archived_at ON tasks
   WHEN OLD.project_id IS NOT NEW.project_id OR (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL)
   BEGIN
     UPDATE oracle_routes SET state = 'released', reason = 'card_changed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE task_id = NEW.id AND state <> 'released';
   END;

CREATE TRIGGER report_progress_revision AFTER UPDATE OF progress_note, progress_kind ON tasks BEGIN
     UPDATE tasks SET progress_revision=OLD.progress_revision+1 WHERE id=NEW.id;
   END;

CREATE TABLE report_delivery_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT, report_id TEXT NOT NULL, created_at TEXT NOT NULL,
     project_id TEXT NOT NULL, task_id TEXT NOT NULL, task_key TEXT NOT NULL, sender TEXT NOT NULL,
     kind TEXT, incident INTEGER NOT NULL, route TEXT NOT NULL, target_role TEXT NOT NULL,
     target_thread TEXT, mode TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL
   );

CREATE INDEX report_delivery_log_task ON report_delivery_log(task_id,id DESC);

CREATE TABLE "report_type_routes" (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, route TEXT NOT NULL CHECK(route IN ('none','lead','manager','both','up','removed')),
     PRIMARY KEY(project_id,kind)
   );

CREATE TABLE report_type_modes (
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     kind TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('queue','steer')),
     PRIMARY KEY(project_id,kind)
   );

CREATE TABLE queue_dispatch_modes (
     project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
     mode TEXT NOT NULL,
     changed_at TEXT NOT NULL
   );

CREATE TABLE auto_reconcile_expectations (
     attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, outcome TEXT NOT NULL,
     observed_thread TEXT, observed_outcome TEXT
   );

CREATE TABLE task_context_pack_versions (
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     version INTEGER NOT NULL CHECK(version > 0),
     created_at TEXT NOT NULL,
     author TEXT NOT NULL,
     payload TEXT NOT NULL,
     PRIMARY KEY(task_id, version)
   );

CREATE TABLE decision_deliveries (comment_id TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE, attempt TEXT NOT NULL, payload TEXT NOT NULL);

INSERT INTO task_list_revision (id, revision) VALUES (1, 0);
`;
