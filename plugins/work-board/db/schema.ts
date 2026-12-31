import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { BASELINE_SQL, BASELINE_VERSION } from "./baseline";
import { resolveRoles } from "../shared/status-roles";
import { pauseReason } from "../pause/reason";
import { randomUUID } from "node:crypto";

type PluginDatabase = ReturnType<BbPluginApi["storage"]["database"]>;
type Log = (message: string) => void;
type Migration = string | ((db: PluginDatabase, log: Log) => void);

/**
 * What delivery reports read after the source is gone: the last role of each session on a card, and who managed each tracker.
 * Triggers keep the roles, because not every removal of a link goes through the store (card close, archive import).
 */
export function deliveryHistoryTables(db: PluginDatabase): void {
  db.exec(`
    CREATE TABLE task_session_roles (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      role TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY (task_id, thread_id)
    );
    CREATE TRIGGER task_session_roles_link_deleted AFTER DELETE ON task_threads
    WHEN OLD.role IS NOT NULL AND EXISTS (SELECT 1 FROM tasks WHERE id = OLD.task_id) BEGIN
      INSERT INTO task_session_roles (task_id, thread_id, role, saved_at) VALUES (OLD.task_id, OLD.thread_id, OLD.role, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (task_id, thread_id) DO UPDATE SET role = excluded.role, saved_at = excluded.saved_at;
    END;
    -- A role leaves a link when it is cleared, or when an import gives the link to another card or session.
    CREATE TRIGGER task_session_roles_link_changed AFTER UPDATE OF role, task_id, thread_id ON task_threads
    WHEN OLD.role IS NOT NULL AND (NEW.role IS NULL OR NEW.task_id <> OLD.task_id OR NEW.thread_id <> OLD.thread_id) BEGIN
      INSERT INTO task_session_roles (task_id, thread_id, role, saved_at) VALUES (OLD.task_id, OLD.thread_id, OLD.role, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (task_id, thread_id) DO UPDATE SET role = excluded.role, saved_at = excluded.saved_at;
    END;
    CREATE TRIGGER task_session_roles_retired AFTER INSERT ON task_retired_leads BEGIN
      INSERT INTO task_session_roles (task_id, thread_id, role, saved_at) VALUES (NEW.task_id, NEW.thread_id, 'lead', NEW.retired_at)
      ON CONFLICT (task_id, thread_id) DO UPDATE SET role = excluded.role, saved_at = excluded.saved_at WHERE julianday(excluded.saved_at) > julianday(task_session_roles.saved_at);
    END;
    CREATE TRIGGER task_session_roles_retired_again AFTER UPDATE ON task_retired_leads BEGIN
      INSERT INTO task_session_roles (task_id, thread_id, role, saved_at) VALUES (NEW.task_id, NEW.thread_id, 'lead', NEW.retired_at)
      ON CONFLICT (task_id, thread_id) DO UPDATE SET role = excluded.role, saved_at = excluded.saved_at WHERE julianday(excluded.saved_at) > julianday(task_session_roles.saved_at);
    END;
    INSERT INTO task_session_roles (task_id, thread_id, role, saved_at)
      SELECT task_id, thread_id, 'lead', retired_at FROM task_retired_leads;
    INSERT INTO task_session_roles (task_id, thread_id, role, saved_at)
      SELECT task_id, thread_id, role, captured_at FROM task_role_restorations WHERE true
      ON CONFLICT (task_id, thread_id) DO UPDATE SET role = excluded.role, saved_at = excluded.saved_at WHERE julianday(excluded.saved_at) >= julianday(task_session_roles.saved_at);

    CREATE TABLE manager_history (
      id INTEGER PRIMARY KEY,
      tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      thread_id TEXT,
      candidates TEXT,
      started_at TEXT,
      ended_at TEXT
    );
    CREATE UNIQUE INDEX manager_history_open ON manager_history(tracker_id) WHERE ended_at IS NULL;
  `);
  moveManagerHistory(db);
}

/** A recorded change of manager. */
type Handover = { at: string; from: string | null; to: string | null; revision: number };
/** A null `from` is an unknown start; a null `thread` is a stretch whose manager is not known, with the sessions the records name in `candidates`. */
type Stretch = { thread: string | null; candidates: string[] | null; from: string | null; to: string | null };

/** The stretches that the recorded handovers of one tracker prove. Every manager write adds 1 to the revision, so a jump is an unrecorded change. */
function managerStretches(handovers: Handover[]): Stretch[] {
  const stretches: Stretch[] = [];
  let open: Stretch | undefined;
  let previous: Handover | undefined;
  const start = (thread: string, from: string | null) => stretches.push(open = { thread, candidates: null, from, to: null });
  for (const handover of handovers.sort((a, b) => a.revision - b.revision)) {
    if (!previous) {
      if (handover.from !== null) start(handover.from, null);
    } else if (handover.revision - previous.revision > 1 || handover.from !== (open?.thread ?? null)) {
      const candidates = [...new Set([open?.thread, handover.from])].filter((id): id is string => !!id);
      if (open) {
        if (open.from === previous.at) stretches.splice(stretches.indexOf(open), 1);
        else open.to = previous.at;
        open = undefined;
      }
      if (candidates.length) stretches.push({ thread: null, candidates, from: previous.at, to: handover.at });
    }
    if (handover.to !== (open?.thread ?? null)) {
      if (open) open.to = handover.at;
      open = undefined;
      if (handover.to !== null) start(handover.to, handover.at);
    }
    previous = handover;
  }
  return stretches;
}

/** Past managers, from the current assignment and the claims with their reverts. */
function moveManagerHistory(db: PluginDatabase): void {
  const claims = db.prepare<[string], { claimed_at: string; previous_manager: string | null; manager: string; revision: number; reverted_at: string | null; revert_revision: number | null }>(
    "SELECT claimed_at, previous_manager, manager, revision, reverted_at, revert_revision FROM attention_manager_claims WHERE tracker_id = ?",
  );
  const insert = db.prepare("INSERT INTO manager_history (tracker_id, thread_id, candidates, started_at, ended_at) VALUES (?, ?, ?, ?, ?)");
  const rows = db.prepare<[], { tracker_id: string; manager: string | null; previous: string | null; changed_at: string | null; revision: number }>(
    "SELECT tracker_id, manager, previous, changed_at, revision FROM attention_manager",
  ).all();
  for (const row of rows) {
    const handovers = claims.all(row.tracker_id).flatMap((claim): Handover[] => [
      { at: claim.claimed_at, from: claim.previous_manager, to: claim.manager, revision: claim.revision },
      ...(claim.reverted_at === null ? [] : [{ at: claim.reverted_at, from: claim.manager, to: claim.previous_manager, revision: claim.revert_revision! }]),
    ]);
    if (row.changed_at !== null && !handovers.some((handover) => handover.revision === row.revision))
      handovers.push({ at: row.changed_at, from: row.previous, to: row.manager, revision: row.revision });
    const stretches = handovers.length ? managerStretches(handovers)
      : row.manager === null ? [] : [{ thread: row.manager, candidates: null, from: null, to: null }];
    for (const { thread, candidates, from, to } of stretches)
      insert.run(row.tracker_id, thread, candidates && JSON.stringify(candidates), from, to);
  }
}

/** Lasting pause spans. `pause_log` is cleaned after 90 days, so the ended pauses it still holds are copied once. */
export function pauseSpansTable(db: PluginDatabase): void {
  db.exec(`CREATE TABLE task_pause_spans (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      reason TEXT NOT NULL CHECK (reason IN ('owner_question','manual','other')),
      started_at TEXT NOT NULL,
      ended_at TEXT NOT NULL
    );
    CREATE INDEX idx_task_pause_spans_task ON task_pause_spans(task_id, started_at);`);
  const rows = db.prepare<[], { task_id: string; at: string; event: string; signal: string; signal_thread_id: string | null; detail: string | null; pause_started_at: string | null }>(
    "SELECT task_id,at,event,signal,signal_thread_id,detail,pause_started_at FROM pause_log WHERE event IN ('start','end') AND applied IS NOT 0 AND task_id IN (SELECT id FROM tasks) ORDER BY id").all();
  const add = db.prepare<[string, string, string, string]>("INSERT INTO task_pause_spans(task_id,reason,started_at,ended_at) VALUES (?,?,?,?)");
  const started = new Map<string, string>();
  for (const row of rows) {
    // A manual start row names no signal thread.
    const key = JSON.stringify([row.task_id, row.signal, row.signal === "manual" ? null : row.signal_thread_id]);
    if (row.event === "start") { started.set(key, row.at); continue; }
    const start = row.pause_started_at ?? started.get(key);
    started.delete(key);
    if (start !== undefined) add.run(row.task_id, pauseReason(row.signal, row.detail), start, row.at);
  }
}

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
  deliveryHistoryTables,
  // A second Oracle type, a session per card: its settings, the sessions Work Board started, and a release trigger that
  // looks only at the values of the type in use. Local to this database: never exported.
  `ALTER TABLE oracle_settings ADD COLUMN session_type TEXT NOT NULL DEFAULT 'permanent' CHECK (session_type IN ('permanent','card'));
   ALTER TABLE oracle_settings ADD COLUMN card_project_id TEXT;
   ALTER TABLE oracle_settings ADD COLUMN card_tier TEXT NOT NULL DEFAULT 'top';
   ALTER TABLE oracle_settings ADD COLUMN card_reasoning TEXT NOT NULL DEFAULT 'high' CHECK (card_reasoning IN ('medium','high','xhigh'));
   CREATE TABLE oracle_sessions (
     thread_id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     tracker_id TEXT NOT NULL,
     bb_project_id TEXT NOT NULL,
     UNIQUE(task_id, tracker_id, bb_project_id)
   );
   DROP TRIGGER oracle_settings_changed;
   CREATE TRIGGER oracle_settings_changed AFTER UPDATE OF bb_project_id, thread_id, mode, session_type, card_project_id ON oracle_settings
   WHEN OLD.mode IS NOT NEW.mode OR OLD.session_type IS NOT NEW.session_type
     OR (NEW.session_type = 'permanent' AND (OLD.bb_project_id IS NOT NEW.bb_project_id OR OLD.thread_id IS NOT NEW.thread_id))
     OR (NEW.session_type = 'card' AND OLD.card_project_id IS NOT NEW.card_project_id)
   BEGIN
     UPDATE oracle_settings SET generation = OLD.generation + 1 WHERE tracker_id = NEW.tracker_id;
     UPDATE oracle_routes SET state = 'released', reason = 'settings_changed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tracker_id = NEW.tracker_id AND state <> 'released';
   END;`,
  pauseSpansTable,
  `CREATE TABLE manager_rotations (
    id TEXT PRIMARY KEY, tracker_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    manager TEXT NOT NULL, successor TEXT, state TEXT NOT NULL CHECK(state IN ('active','done','failed')),
    reason TEXT, started_at TEXT NOT NULL, expires_at TEXT NOT NULL, ended_at TEXT, ended_revision INTEGER
  );
  CREATE UNIQUE INDEX manager_rotations_active ON manager_rotations(tracker_id) WHERE state='active';`,
  // What a manual pause waits for: a PR (its identity) or a card to be Done. No foreign key: a deleted card leaves an event pause that runs to its limit.
  `ALTER TABLE task_pauses ADD COLUMN wait_pr TEXT;
   ALTER TABLE task_pauses ADD COLUMN wait_task_id TEXT;`,
  // A lead message the active-card limit holds asked for this return: that message brings the lead the news, so no resume notice does.
  `ALTER TABLE task_pause_resume_requests ADD COLUMN held_message INTEGER NOT NULL DEFAULT 0;`,
  // Every card's own Oracle session, for its cost, time and listing: the binding in oracle_sessions ends before the session does.
  // A session bound at the update starts at its card's creation until the host says when. Local to this database: never exported.
  `CREATE TABLE card_oracle_history (
     thread_id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     started_at TEXT NOT NULL,
     ended_at TEXT
   );
   CREATE INDEX idx_card_oracle_history_task ON card_oracle_history(task_id);
   INSERT INTO card_oracle_history (thread_id, task_id, started_at)
     SELECT s.thread_id, s.task_id, t.created_at FROM oracle_sessions s JOIN tasks t ON t.id = s.task_id;
   -- A bound session attached by hand stops being a worker; the delete triggers keep its saved role.
   DELETE FROM task_threads WHERE thread_id IN (SELECT thread_id FROM card_oracle_history);`,
  // The Slots queue's part of the automatic limit: the cards it takes off, its hourly steps, the last check for the screen and an hour of queue readings.
  `ALTER TABLE project_auto_limits ADD COLUMN slots_cut INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE project_auto_limits ADD COLUMN slots_down_at TEXT;
   ALTER TABLE project_auto_limits ADD COLUMN slots_up_at TEXT;
   ALTER TABLE project_auto_limits ADD COLUMN last_check TEXT;
   CREATE TABLE slots_queue_samples (at TEXT PRIMARY KEY, waiting INTEGER NOT NULL);`,
  `CREATE TABLE project_slot_order_modes (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, mode TEXT NOT NULL, changed_at TEXT NOT NULL);`,
  // The UI Oracle: the same routes and sessions with an audience, its own settings, and the marker of the questions meant for it.
  // Each Oracle's settings release only its own routes. Local to this database: never exported.
  `ALTER TABLE oracle_settings ADD COLUMN ui_enabled INTEGER NOT NULL DEFAULT 0 CHECK (ui_enabled IN (0,1));
   ALTER TABLE oracle_settings ADD COLUMN ui_bb_project_id TEXT;
   ALTER TABLE oracle_settings ADD COLUMN ui_thread_id TEXT;
   ALTER TABLE oracle_settings ADD COLUMN ui_mode TEXT NOT NULL DEFAULT 'test' CHECK (ui_mode IN ('test','autonomous'));
   ALTER TABLE oracle_settings ADD COLUMN ui_generation INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE oracle_settings ADD COLUMN ui_session_type TEXT NOT NULL DEFAULT 'permanent' CHECK (ui_session_type IN ('permanent','card'));
   ALTER TABLE oracle_settings ADD COLUMN ui_card_project_id TEXT;
   ALTER TABLE oracle_settings ADD COLUMN ui_card_tier TEXT NOT NULL DEFAULT 'top';
   ALTER TABLE oracle_settings ADD COLUMN ui_card_reasoning TEXT NOT NULL DEFAULT 'high' CHECK (ui_card_reasoning IN ('medium','high','xhigh'));
   ALTER TABLE oracle_routes ADD COLUMN audience TEXT NOT NULL DEFAULT 'decision' CHECK (audience IN ('decision','ui'));
   ALTER TABLE card_oracle_history ADD COLUMN audience TEXT NOT NULL DEFAULT 'decision' CHECK (audience IN ('decision','ui'));
   CREATE TABLE oracle_sessions_by_audience (
     thread_id TEXT PRIMARY KEY,
     task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
     tracker_id TEXT NOT NULL,
     bb_project_id TEXT NOT NULL,
     audience TEXT NOT NULL DEFAULT 'decision' CHECK (audience IN ('decision','ui')),
     UNIQUE(task_id, tracker_id, bb_project_id, audience)
   );
   INSERT INTO oracle_sessions_by_audience (thread_id, task_id, tracker_id, bb_project_id)
     SELECT thread_id, task_id, tracker_id, bb_project_id FROM oracle_sessions;
   DROP TABLE oracle_sessions;
   ALTER TABLE oracle_sessions_by_audience RENAME TO oracle_sessions;
   DROP TRIGGER oracle_settings_changed;
   CREATE TRIGGER oracle_settings_changed AFTER UPDATE OF bb_project_id, thread_id, mode, session_type, card_project_id ON oracle_settings
   WHEN OLD.mode IS NOT NEW.mode OR OLD.session_type IS NOT NEW.session_type
     OR (NEW.session_type = 'permanent' AND (OLD.bb_project_id IS NOT NEW.bb_project_id OR OLD.thread_id IS NOT NEW.thread_id))
     OR (NEW.session_type = 'card' AND OLD.card_project_id IS NOT NEW.card_project_id)
   BEGIN
     UPDATE oracle_settings SET generation = OLD.generation + 1 WHERE tracker_id = NEW.tracker_id;
     UPDATE oracle_routes SET state = 'released', reason = 'settings_changed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tracker_id = NEW.tracker_id AND state <> 'released' AND audience = 'decision';
   END;
   CREATE TRIGGER ui_oracle_settings_changed AFTER UPDATE OF ui_enabled, ui_bb_project_id, ui_thread_id, ui_mode, ui_session_type, ui_card_project_id ON oracle_settings
   WHEN OLD.ui_enabled IS NOT NEW.ui_enabled OR OLD.ui_mode IS NOT NEW.ui_mode OR OLD.ui_session_type IS NOT NEW.ui_session_type
     OR (NEW.ui_session_type = 'permanent' AND (OLD.ui_bb_project_id IS NOT NEW.ui_bb_project_id OR OLD.ui_thread_id IS NOT NEW.ui_thread_id))
     OR (NEW.ui_session_type = 'card' AND OLD.ui_card_project_id IS NOT NEW.ui_card_project_id)
   BEGIN
     UPDATE oracle_settings SET ui_generation = OLD.ui_generation + 1 WHERE tracker_id = NEW.tracker_id;
     UPDATE oracle_routes SET state = 'released', reason = 'settings_changed', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE tracker_id = NEW.tracker_id AND state <> 'released' AND audience = 'ui';
   END;
   CREATE TABLE ui_questions (
     question_id TEXT NOT NULL,
     revision INTEGER NOT NULL,
     attachment_id TEXT,
     PRIMARY KEY (question_id, revision)
   );
   CREATE TRIGGER ui_question_deleted AFTER DELETE ON task_questions BEGIN
     DELETE FROM ui_questions WHERE question_id = OLD.id;
   END;`,
  // Context Pack is removed with the three-session planning pipeline; its versions are not kept.
  `DROP TABLE task_context_pack_versions;`,
  // The PR event messages are removed with their setting and their deployment waits. The session named to receive them is dropped
  // from the stored links, whose schema no longer has it.
  `DROP TABLE pr_event_deliveries;
   DROP TABLE pr_events;
   DROP TABLE pr_event_state;
   DROP TABLE pr_event_settings;
   DROP TABLE pr_deploy_waits;
   UPDATE task_pr_links SET payload=json_remove(payload, '$.ownerThreadId') WHERE json_extract(payload, '$.ownerThreadId') IS NOT NULL;`,
  // Settings that were off or empty in every project are removed with their data. The attention ledger stays for the stopped-lead reminders;
  // only its stale-status rows go. The Git sync payload is read by a strict schema, so its removed keys are taken out of it.
  `DELETE FROM attention_attempts WHERE kind='stale-status';
   DELETE FROM manager_attention WHERE kind='stale-status';
   DELETE FROM attention_modes WHERE kind='stale-status';
   DROP TABLE attention_handback;
   DROP TABLE attention_acks;
   DROP TABLE attention_observations;
   DROP TABLE attention_unknown;
   DROP TABLE pr_read_episodes;
   ALTER TABLE manager_attention DROP COLUMN executor_state;
   ALTER TABLE manager_attention DROP COLUMN executor_at;
   ALTER TABLE manager_attention DROP COLUMN sweep_baselined_generation;
   ALTER TABLE attention_attempts DROP COLUMN disposition;
   ALTER TABLE attention_attempts DROP COLUMN disposition_at;
   ALTER TABLE attention_modes DROP COLUMN bound_tracker_id;
   ALTER TABLE attention_modes DROP COLUMN bound_bb_project_id;
   ALTER TABLE attention_modes DROP COLUMN requested_mode;
   ALTER TABLE attention_modes DROP COLUMN requested_generation;
   ALTER TABLE attention_modes DROP COLUMN transition_token;
   ALTER TABLE attention_modes DROP COLUMN transition_direction;
   ALTER TABLE attention_modes DROP COLUMN transition_state;
   ALTER TABLE attention_modes DROP COLUMN ready_at;
   ALTER TABLE attention_modes DROP COLUMN ready_rev;
   ALTER TABLE attention_modes DROP COLUMN parity_reviewed;
   ALTER TABLE attention_modes DROP COLUMN shadow_started_at;
   ALTER TABLE projects DROP COLUMN steer_reviewer_verdicts;
   ALTER TABLE projects DROP COLUMN session_role_instructions;
   ALTER TABLE projects DROP COLUMN stale_idle_minutes;
   ALTER TABLE projects DROP COLUMN status_notifications;
   ALTER TABLE projects DROP COLUMN overview;
   ALTER TABLE projects DROP COLUMN require_recap_approval;
   ALTER TABLE projects DROP COLUMN notify_manager_on_plan_scope_change;
   DROP TABLE report_type_modes;
   DROP TABLE project_slot_order_modes;
   ALTER TABLE task_triage DROP COLUMN critical;
   UPDATE git_sync_projects SET payload=json_remove(payload, '$.overlapRules', '$.overlapEnabled', '$.prWaitIgnoredChecks');`,
  // Title discovery is always on. The other switches removed with it keep their columns and tables, which nothing reads any more.
  "UPDATE git_sync_projects SET payload=json_remove(payload, '$.titleDiscovery');",
  // A Start now the owner confirmed above a full active-card limit: Spawn Gate's reserve for exactly this launch admits it.
  "ALTER TABLE scheduled_starts ADD COLUMN over_limit INTEGER NOT NULL DEFAULT 0;",
  // Start lead: the launched session takes the card's vacant lead slot, whenever it gets attached.
  "ALTER TABLE scheduled_starts ADD COLUMN take_lead INTEGER NOT NULL DEFAULT 0;",
  // Agent presets are removed; the labels they gave sessions and comments are stored on those rows and stay.
  "DROP TABLE presets;",
  // Where a card came from, as its creating plugin gave it. A card a plugin made earlier is known by its Definition of done note.
  `CREATE TABLE task_sources (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    label TEXT,
    url TEXT,
    creator_plugin_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((label IS NULL) = (url IS NULL))
  );
  INSERT INTO task_sources (task_id, label, url, creator_plugin_id, created_at, updated_at)
    SELECT task_id, NULL, NULL, substr(author_name, 8), created_at, created_at FROM (
      SELECT task_id, author_name, created_at, row_number() OVER (PARTITION BY task_id ORDER BY created_at, rowid) AS position
      FROM comments WHERE kind = 'system' AND author_name LIKE 'plugin:%' AND body LIKE 'Definition of done created by plugin:%'
    ) WHERE position = 1;`,
  // A dismissed rotation failure stays hidden across windows and reloads until a newer rotation fails.
  "ALTER TABLE manager_rotations ADD COLUMN dismissed_at TEXT;",
  `CREATE TABLE oracle_opinions (
    question_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (question_id, revision)
  );
  CREATE TRIGGER oracle_opinions_question_deleted AFTER DELETE ON task_questions BEGIN
    DELETE FROM oracle_opinions WHERE question_id=OLD.id;
  END;`,
  `ALTER TABLE projects ADD COLUMN source_required INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE task_sources_new (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    label TEXT, url TEXT, creator_plugin_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    kind TEXT, card_id TEXT, card_key TEXT
  );
  INSERT INTO task_sources_new (task_id,label,url,creator_plugin_id,created_at,updated_at)
    SELECT task_id,label,url,creator_plugin_id,created_at,updated_at FROM task_sources;
  DROP TABLE task_sources;
  ALTER TABLE task_sources_new RENAME TO task_sources;`,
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
