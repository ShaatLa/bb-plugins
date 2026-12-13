import { legacyBoard, scheduleHistory } from "./db/legacy-schedule-fixture";
import { MIGRATIONS } from "./db/schema";
import { getWorkflowPolicy } from "./shared/workflow-policy";
import { createHash } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { DEFAULT_TASK_STATUSES } from "./shared/statuses";
import { describe, expect, it, vi } from "vitest";
import {
  createTasksStore,
  type CreatePresetInput,
  TasksPageCursorError,
} from "./db";

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks-db-test" });
  const db = bb.storage.database();
  return { db, harness, store: createTasksStore(db) };
}

function createProject(
  store: ReturnType<typeof createTasksStore>,
  prefix: string,
) {
  return store.createProject({
    name: `${prefix} project`,
    prefix,
    color: "blue",
  });
}

function cursorForEmptyArrayFilter(
  cursor: string,
  projectId: string,
  filter: "statuses" | "priorities" | "labelIds",
): string {
  const decoded: unknown = JSON.parse(
    Buffer.from(cursor, "base64url").toString("utf8"),
  );
  if (typeof decoded !== "object" || decoded === null) {
    throw new Error("expected an object cursor fixture");
  }
  const normalized = JSON.stringify({
    archive: "all",
    projectId,
    statuses: filter === "statuses" ? [] : null,
    excludeStatuses: null,
    priorities: filter === "priorities" ? [] : null,
    labelIds: filter === "labelIds" ? [] : null,
    activeOnly: false,
    parentTaskId: { specified: false, value: null },
    type: null,
    epicId: { specified: false },
    search: null,
    sort: "manual",
  });
  const query = createHash("sha256").update(normalized).digest("base64url");
  return Buffer.from(JSON.stringify({ ...decoded, query }), "utf8").toString(
    "base64url",
  );
}

describe("tasks storage", () => {
  it("migrates existing tasks to nullable current state columns", async () => {
    const { db, store, harness } = setup();
    try {
      const project = createProject(store, "OLD");
      const task = store.createTask({ projectId: project.id, title: "Existing", description: "Preserved" });
      db.exec("ALTER TABLE tasks DROP COLUMN progress_note; ALTER TABLE tasks DROP COLUMN progress_updated_at; ALTER TABLE tasks DROP COLUMN progress_updated_by; DELETE FROM schema_version WHERE version=28;");
      const migrated = createTasksStore(db);
      expect(migrated.getTask(task.id)).toMatchObject({ description: "Preserved", progressNote: null, progressUpdatedAt: null, progressUpdatedBy: null });
    } finally { await harness.dispose(); }
  });

  it("preserves existing checks settings with a null repository on upgrade", async () => {
    const { db, store, harness } = setup();
    try {
      const project = createProject(store, "EXA");
      db.exec("ALTER TABLE checks_config DROP COLUMN remote; DELETE FROM schema_version WHERE version=57;");
      db.prepare("INSERT INTO checks_config(tracker_id, branch) VALUES (?, 'main')").run(project.id);
      createTasksStore(db);
      expect(db.prepare("SELECT branch, remote FROM checks_config WHERE tracker_id=?").get(project.id)).toEqual({ branch: "main", remote: null });
    } finally { await harness.dispose(); }
  });

  it("backfills approvedVersion and firstApprovedVersion from the state and the approved review attempts", async () => {
    const { db, store, harness } = setup();
    try {
      const project = createProject(store, "EXA");
      const cases = [
        { state: "approved", version: 3, approved: [1, 2], expected: [3, 1, "2026-01-01T00:00:00.000Z"] },
        { state: "draft", version: 4, approved: [1, 2], expected: [2, 1, "2026-02-02T00:00:00.000Z"] },
        { state: "approved", version: 2, approved: [], expected: [2, 2, "2026-01-01T00:00:00.000Z"] },
        { state: "draft", version: 1, approved: [], expected: [null, null, null] },
      ];
      db.exec("ALTER TABLE task_plans DROP COLUMN approved_version; ALTER TABLE task_plans DROP COLUMN approved_at; ALTER TABLE task_plans DROP COLUMN scope_question; ALTER TABLE task_plans DROP COLUMN first_approved_version;");
      db.prepare("DELETE FROM schema_version WHERE version = ?").run(MIGRATIONS.length - 47);
      const tasks = cases.map((entry, index) => {
        const task = store.createTask({ projectId: project.id, title: `Plan ${index}` });
        db.prepare("INSERT INTO task_plans(task_id, format, version, body, state, updated_at, author_kind, author_name) VALUES (?, 'markdown', ?, '# Plan', ?, '2026-01-01T00:00:00.000Z', 'agent', 'author')").run(task.id, entry.version, entry.state);
        for (const version of entry.approved)
          db.prepare("INSERT INTO task_plan_reviews(task_id, version, reviewer_kind, submitted_at, decided_at, outcome) VALUES (?, ?, 'owner', '2026-01-01T00:00:00.000Z', ?, 'approved')").run(task.id, version, `2026-02-0${version}T00:00:00.000Z`);
        db.prepare("INSERT INTO task_plan_reviews(task_id, version, reviewer_kind, submitted_at, outcome) VALUES (?, 1, 'owner', '2026-01-01T00:00:00.000Z', 'changes_requested')").run(task.id);
        return task;
      });
      createTasksStore(db);
      tasks.forEach((task, index) =>
        expect(db.prepare<[string], { approved_version: number | null; first_approved_version: number | null; approved_at: string | null }>("SELECT approved_version, first_approved_version, approved_at FROM task_plans WHERE task_id = ?").get(task.id)).toEqual({ approved_version: cases[index]!.expected[0], first_approved_version: cases[index]!.expected[1], approved_at: cases[index]!.expected[2] }));
    } finally { await harness.dispose(); }
  });

  it("leaves enabled_since null for a project that already had staffing on, and keeps the rows of the new table empty", async () => {
    const { db, store, harness } = setup();
    try {
      const project = createProject(store, "EXA");
      // The database as the release before the appended migration left it: staffing on, neither the column nor the table.
      db.exec("DROP TABLE staffing_reminder_decisions; ALTER TABLE staffing_projects DROP COLUMN enabled_since;");
      db.prepare("DELETE FROM schema_version WHERE version = ?").run(MIGRATIONS.length - 11);
      db.prepare("INSERT INTO staffing_projects(project_id, enabled, updated_at) VALUES (?, 1, '2026-01-01T00:00:00.000Z')").run(project.id);
      createTasksStore(db);
      expect(db.prepare("SELECT enabled, enabled_since, updated_at FROM staffing_projects").all()).toEqual([{ enabled: 1, enabled_since: null, updated_at: "2026-01-01T00:00:00.000Z" }]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM staffing_reminder_decisions").get()).toEqual({ n: 0 });
    } finally { await harness.dispose(); }
  });

  it("seeds a stable tenure only for each existing current lead and grants no created-card record to old cards", async () => {
    const { db, store, harness } = setup();
    try {
      const project = createProject(store, "EXA");
      // The state before the appended migration: its tables and triggers do not exist yet.
      db.exec(`DROP TRIGGER task_threads_lead_tenure_insert; DROP TRIGGER task_threads_lead_tenure_end; DROP TRIGGER task_threads_lead_tenure_start; DROP TRIGGER task_threads_lead_tenure_delete;
        DROP TRIGGER tasks_tracker_change_voids_provenance; DROP TABLE card_create_requests; DROP TABLE card_provenance; DROP TABLE lead_tenure;`);
      db.prepare("DELETE FROM schema_version WHERE version = ?").run(MIGRATIONS.length - 19);
      const led = store.createTask({ projectId: project.id, title: "Has a current lead" });
      const onlyFormer = store.createTask({ projectId: project.id, title: "Only a former lead" });
      const bare = store.createTask({ projectId: project.id, title: "No sessions" });
      const link = (taskId: string, threadId: string, role: string | null, historical = 0) => {
        store.upsertTaskThread({ taskId, threadId, presetName: "Attached", title: threadId, liveStatus: "idle", linkOrigin: "manual" });
        db.prepare("UPDATE task_threads SET role = ?, historical_lead = ? WHERE task_id = ? AND thread_id = ?").run(role, historical, taskId, threadId);
      };
      link(led.id, "thr_former", "lead", 1);
      link(led.id, "thr_current", "lead");
      link(led.id, "thr_worker", "executor");
      link(led.id, "thr_plain", null);
      link(onlyFormer.id, "thr_gone", "lead", 1);
      createTasksStore(db);
      const tenures = () => db.prepare("SELECT task_id, thread_id, tenure FROM lead_tenure").all() as { task_id: string; thread_id: string; tenure: string }[];
      expect(tenures()).toEqual([{ task_id: led.id, thread_id: "thr_current", tenure: expect.stringMatching(/^[0-9a-f]{32}$/) }]);
      const seeded = tenures()[0]!.tenure;
      // Ordinary reads, reopening and edits that leave the slot alone keep the term; a change of the slot starts a new one.
      createTasksStore(db);
      db.prepare("UPDATE task_threads SET live_status = 'working' WHERE task_id = ?").run(led.id);
      expect(tenures()[0]!.tenure).toBe(seeded);
      db.prepare("UPDATE task_threads SET role = NULL WHERE task_id = ? AND thread_id = 'thr_current'").run(led.id);
      db.prepare("UPDATE task_threads SET role = 'lead' WHERE task_id = ? AND thread_id = 'thr_current'").run(led.id);
      expect(tenures()[0]!.tenure).not.toBe(seeded);
      // No old card gains a relationship, a request record or a first-lead stamp.
      expect(db.prepare("SELECT (SELECT COUNT(*) FROM card_provenance) AS provenance, (SELECT COUNT(*) FROM card_create_requests) AS requests").get()).toEqual({ provenance: 0, requests: 0 });
      expect([led.id, onlyFormer.id, bare.id].map((id) => db.prepare("SELECT COUNT(*) AS n FROM lead_tenure WHERE task_id = ?").get(id))).toEqual([{ n: 1 }, { n: 0 }, { n: 0 }]);
    } finally { await harness.dispose(); }
  });

  it("starts the re-confirmation of a plan that a release left with an accepted scope change", async () => {
    const { db, store, harness } = setup();
    try {
      const project = createProject(store, "EXA");
      db.exec("ALTER TABLE task_plans DROP COLUMN scope_changed_at; ALTER TABLE task_plans DROP COLUMN recap_confirmed_hash; ALTER TABLE task_plans DROP COLUMN recap_confirmed_version; ALTER TABLE task_plans DROP COLUMN recap_confirmed_at; ALTER TABLE task_plans DROP COLUMN recap_confirmed_by; ALTER TABLE task_plans DROP COLUMN recap_first_confirmed_at; ALTER TABLE task_plans DROP COLUMN recap_requested_version; ALTER TABLE task_plans DROP COLUMN recap_requested_by;");
      db.prepare("DELETE FROM schema_version WHERE version = ?").run(MIGRATIONS.length - 46);
      const pending = store.createTask({ projectId: project.id, title: "Pending scope" });
      const plain = store.createTask({ projectId: project.id, title: "Plain" });
      const insert = db.prepare("INSERT INTO task_plans(task_id, format, version, body, state, updated_at, author_kind, author_name, approved_version, approved_at, scope_question) VALUES (?, 'markdown', 2, '# Plan', 'draft', '2026-01-02T00:00:00.000Z', 'agent', 'author', 1, '2026-01-01T00:00:00.000Z', ?)");
      insert.run(pending.id, "01EXAMPLEQUESTION");
      insert.run(plain.id, null);
      // An approval time that could not be recovered falls back to the time of the upgrade.
      const unknown = store.createTask({ projectId: project.id, title: "Unknown approval time" });
      db.prepare("INSERT INTO task_plans(task_id, format, version, body, state, updated_at, author_kind, author_name, approved_version, scope_question) VALUES (?, 'markdown', 2, '# Plan', 'draft', '2026-01-02T00:00:00.000Z', 'agent', 'author', 1, ?)").run(unknown.id, "01EXAMPLEQUESTION");
      createTasksStore(db);
      const row = (id: string) => db.prepare("SELECT scope_changed_at, recap_confirmed_hash, recap_requested_version FROM task_plans WHERE task_id = ?").get(id);
      expect(row(pending.id)).toEqual({ scope_changed_at: "2026-01-01T00:00:00.000Z", recap_confirmed_hash: null, recap_requested_version: null });
      expect((row(unknown.id) as { scope_changed_at: string }).scope_changed_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(row(plain.id)).toEqual({ scope_changed_at: null, recap_confirmed_hash: null, recap_requested_version: null });
    } finally { await harness.dispose(); }
  });

  it("carries the 0.127.0 Recap section over into the Overview field, with its acknowledgement and the first confirmation time", async () => {
    const { db, store, harness } = setup();
    try {
      const project = createProject(store, "EXA");
      db.exec("ALTER TABLE task_plans DROP COLUMN recap_body; ALTER TABLE task_plans DROP COLUMN recap_revision; ALTER TABLE task_plans DROP COLUMN recap_updated_at; ALTER TABLE task_plans DROP COLUMN recap_updated_by; ALTER TABLE task_plans DROP COLUMN recap_ack_revision; ALTER TABLE task_plans DROP COLUMN recap_ack_at; ALTER TABLE task_plans DROP COLUMN recap_ack_by; ALTER TABLE task_plans DROP COLUMN recap_first_ack_at;");
      db.prepare("DELETE FROM schema_version WHERE version = ?").run(MIGRATIONS.length - 45);
      const text = "You get one table.\nOut of scope: the UI.";
      const hash = (value: string) => createHash("sha256").update(value).digest("hex");
      const plan = (title: string, body: string, confirmation: { hash: string | null; first: string | null }) => {
        const task = store.createTask({ projectId: project.id, title });
        db.prepare("INSERT INTO task_plans(task_id, format, version, body, state, updated_at, author_kind, author_name, recap_confirmed_hash, recap_confirmed_version, recap_confirmed_at, recap_confirmed_by, recap_first_confirmed_at) VALUES (?, 'markdown', 2, ?, 'draft', '2026-01-03T00:00:00.000Z', 'agent', 'author', ?, 1, '2026-01-02T00:00:00.000Z', 'Owner', ?)")
          .run(task.id, body, confirmation.hash, confirmation.first);
        return task;
      };
      const withSection = `# Plan\n\n## Recap\n\n${text}\n\n## Steps\n- one\n`;
      const matched = plan("Matched", withSection, { hash: hash(text), first: "2026-01-02T00:00:00.000Z" });
      const unconfirmed = plan("Unconfirmed", withSection, { hash: null, first: null });
      const edited = plan("Edited after the confirmation", withSection, { hash: hash("An older text."), first: "2026-01-02T00:00:00.000Z" });
      const deleted = plan("Section deleted", "# Plan\n\n## Steps\n- one\n", { hash: hash(text), first: "2026-01-02T00:00:00.000Z" });
      const none = plan("No section", "# Plan\n\n## Steps\n- one\n", { hash: null, first: null });
      const russian = plan("Russian heading", "# Plan\n\n## Рекап\nВы получаете одну таблицу.\n", { hash: null, first: null });
      const nested = plan("Subheading stays in it", `# Plan\n\n## Recap\nShort.\n\n### Detail\nMore.\n\n## Steps\n- one\n`, { hash: null, first: null });
      createTasksStore(db);
      const row = (id: string) => db.prepare("SELECT recap_body, recap_revision, recap_updated_at, recap_updated_by, recap_ack_revision, recap_ack_at, recap_ack_by, recap_first_ack_at FROM task_plans WHERE task_id = ?").get(id);
      const empty = { recap_body: null, recap_revision: 0, recap_updated_at: null, recap_updated_by: null, recap_ack_revision: null, recap_ack_at: null, recap_ack_by: null };
      const copied = { recap_body: text, recap_revision: 1, recap_updated_at: "2026-01-03T00:00:00.000Z", recap_updated_by: "author" };
      // A matching confirmation becomes the acknowledgement of revision 1.
      expect(row(matched.id)).toEqual({ ...copied, recap_ack_revision: 1, recap_ack_at: "2026-01-02T00:00:00.000Z", recap_ack_by: "Owner", recap_first_ack_at: "2026-01-02T00:00:00.000Z" });
      // Without a matching confirmation it is unacknowledged; the first confirmation time survives whether or not the text matches.
      expect(row(unconfirmed.id)).toEqual({ ...copied, recap_ack_revision: null, recap_ack_at: null, recap_ack_by: null, recap_first_ack_at: null });
      expect(row(edited.id)).toEqual({ ...copied, recap_ack_revision: null, recap_ack_at: null, recap_ack_by: null, recap_first_ack_at: "2026-01-02T00:00:00.000Z" });
      expect(row(deleted.id)).toEqual({ ...empty, recap_first_ack_at: "2026-01-02T00:00:00.000Z" });
      // A plan without the section stays empty; the Russian heading is no Recap; a deeper heading stays inside the section, the next `##` ends it.
      expect(row(none.id)).toEqual({ ...empty, recap_first_ack_at: null });
      expect(row(russian.id)).toEqual({ ...empty, recap_first_ack_at: null });
      expect(row(nested.id)).toMatchObject({ recap_body: "Short.\n\n### Detail\nMore.", recap_revision: 1 });
      // The section stays in the body, and the old columns stay.
      expect((db.prepare("SELECT body FROM task_plans WHERE task_id = ?").get(matched.id) as { body: string }).body).toBe(withSection);
      expect((db.prepare("SELECT recap_confirmed_hash FROM task_plans WHERE task_id = ?").get(matched.id) as { recap_confirmed_hash: string }).recap_confirmed_hash).toBe(hash(text));
    } finally { await harness.dispose(); }
  });

  it("initializes its versioned schema idempotently", async () => {
    const { db, harness } = setup();
    try {
      createTasksStore(db);
      expect(
        db
          .prepare<[], { count: number }>(
            "SELECT COUNT(*) AS count FROM schema_version",
          )
          .get()?.count,
      ).toBe(MIGRATIONS.length);
      expect(db.prepare<[], { name: string }>("PRAGMA index_info(idx_task_pr_links_identity)").all().map((column) => column.name)).toEqual(["identity", "task_id"]);
      const columns = db.prepare<[], { name: string }>("PRAGMA table_info(tasks)").all().map(column => column.name);
      expect(columns).toEqual(expect.arrayContaining(["progress_note", "progress_updated_at", "progress_updated_by"]));
      const planColumns = (table: string) => db.prepare<[], { name: string }>(`PRAGMA table_info(${table})`).all().map(column => column.name);
      expect(planColumns("task_plans")).toEqual(expect.arrayContaining(["task_id", "format", "version", "body", "state", "updated_at", "author_kind", "author_thread", "author_name"]));
      expect(planColumns("task_plans")).toEqual(expect.arrayContaining(["reviewer_kind", "reviewer_thread", "review_version"]));
      expect(planColumns("task_plan_notes")).toEqual(expect.arrayContaining(["author_kind", "author_thread"]));
      expect(planColumns("task_plan_reviews")).toEqual(expect.arrayContaining(["task_id", "version", "reviewer_kind", "reviewer_thread", "submitted_by_thread", "submitted_at", "outcome", "decided_at", "decided_by"]));
      expect(planColumns("projects")).toEqual(expect.arrayContaining(["planning", "planning_changed_at", "planning_previous", "check_readiness", "check_receipt"]));
      expect(planColumns("task_plan_versions")).toEqual(expect.arrayContaining(["task_id", "version", "body", "base_version", "op", "target", "summary", "author_kind", "author_thread", "author_name", "created_at"]));
    } finally {
      await harness.dispose();
    }
  });

  it("rebuilds projects to allow a 3-day auto-archive without losing rows that reference them", async () => {
    const { db, harness } = setup();
    try {
      const store = createTasksStore(db);
      const project = store.createProject({ name: "Keep", prefix: "KEEP", color: "blue" });
      const task = store.createTask({ projectId: project.id, title: "Still here" });
      store.createComment({ taskId: task.id, kind: "user", authorName: "You", body: "Kept" });
      const objects = db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_master WHERE tbl_name='projects' AND type IN ('index','trigger') AND sql IS NOT NULL").all();
      const sql = db.prepare<[], { sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='projects'").get()!.sql;
      db.pragma("foreign_keys = OFF");
      db.exec("CREATE TEMP TABLE p AS SELECT * FROM projects; DROP TABLE projects;");
      db.exec(sql.replace("IN ('off', '3', '7', '14', '30')", "IN ('off', '7', '14', '30')"));
      db.exec("INSERT INTO projects SELECT * FROM p; DROP TABLE p; DELETE FROM schema_version WHERE version=29;");
      for (const object of objects) db.exec(object.sql);
      db.pragma("foreign_keys = ON");
      expect(() => db.prepare("UPDATE projects SET auto_archive_after_days='3' WHERE id=?").run(project.id)).toThrow();

      const upgraded = createTasksStore(db);
      expect(upgraded.updateProject(project.id, { autoArchiveAfterDays: "3" }).autoArchiveAfterDays).toBe("3");
      expect(upgraded.getTask(task.id)?.title).toBe("Still here");
      expect(upgraded.listComments(task.id)).toHaveLength(1);
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name='task_list_revision_project_prefix'").get()).toBeTruthy();
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    } finally {
      await harness.dispose();
    }
  });

  it("retires the status trigger while preserving former templates, results and history", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const db = bb.storage.database();
    try {
      const f = legacyBoard(db);
      const trigger = () => db.prepare("SELECT name FROM sqlite_master WHERE name='task_scheduled_status'").get();
      const related = () => ["tasks", "task_threads", "comments"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      const before = related();
      const history = scheduleHistory(db);
      expect(trigger()).toBeTruthy();
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      createTasksStore(db);
      const store = createTasksStore(db);
      expect(trigger()).toBeUndefined();
      const after = related();
      expect(after[0]).toEqual(before[0]);
      expect(after[1].every(value => (value as Record<string, unknown>).last_working_at === null)).toBe(true);
      expect(after[1].map((value) => { const { last_working_at: _added, role: _role, historical_lead: _marker, ...row } = value as Record<string, unknown>; return row; })).toEqual(before[1]);
      expect(after[2].map(value => { const { dod_order: _order, ...row } = value as Record<string, unknown>; return row; })).toEqual(before[2]);
      expect(scheduleHistory(db)).toEqual(history);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(store.listTasks({ projectId: f.projectId }).map(t => t.id).sort()).toEqual([f.template, f.pending, f.completed, f.parent, f.once, f.expired].sort());
      expect(store.getTaskByKey("EXA-1")).toMatchObject({ id: f.template, status: "backlog", archivedAt: null, description: "Original body" });
      expect(() => store.deleteTask(f.template)).toThrow("This card was a schedule template and keeps its schedule history. Archive it instead; a card that is not finished needs Done or Canceled first.");
      const target = createProject(store, "DST");
      const moveError = "This card was a schedule template and keeps its schedule history in its project. Archive it instead, or create a new card in the target project.";
      expect(() => store.moveTaskToProject(f.template, target.id)).toThrow(moveError);
      store.updateTask(f.template, { parentTaskId: f.parent });
      expect(() => store.moveTaskToProject(f.parent, target.id)).toThrow(moveError);
      expect(store.getTask(f.parent)?.projectId).toBe(f.projectId);
      store.updateTask(f.template, { parentTaskId: null, status: "done" });
      store.setTaskArchived(f.template, true);
      expect(store.getTask(f.template)?.archivedAt).toBeTruthy();

      expect(store.moveTaskToProject(f.pending, target.id).task.projectId).toBe(target.id);
      store.moveTaskToProject(f.parent, target.id);
      expect(store.getTask(f.completed)?.projectId).toBe(target.id);
      store.updateTask(f.completed, { title: "Reviewed", status: "todo" });
      store.updateTask(f.completed, { status: "done" });
      store.setTaskArchived(f.completed, true);
      expect(store.getTask(f.completed)?.archivedAt).toBeTruthy();
      expect(scheduleHistory(db)).toEqual(history);
      expect(store.deleteTask(f.pending)).toBe(true);
      expect(store.getTask(f.pending)).toBeUndefined();
    } finally { await harness.dispose(); }
  });

  it("keeps the former owner-decision label for projects that existed before its default changed", async () => {
    const { db, harness } = setup();
    try {
      const store = createTasksStore(db);
      const before = store.createProject({ name: "Before", prefix: "BEF", color: "blue" });
      const custom = store.createProject({ name: "Custom", prefix: "CUS", color: "blue" });
      db.prepare("UPDATE projects SET workflow_policy = NULL WHERE id = ?").run(before.id);
      db.prepare(`UPDATE projects SET workflow_policy = '{"ownerDecisionLabel":"needs owner"}' WHERE id = ?`).run(custom.id);
      db.exec("DELETE FROM schema_version WHERE version=33;");
      const migrated = createTasksStore(db);
      expect(getWorkflowPolicy(migrated.getProject(before.id)!).ownerDecisionLabel).toBe("решение владельца");
      expect(getWorkflowPolicy(migrated.getProject(custom.id)!).ownerDecisionLabel).toBe("needs owner");
      expect(getWorkflowPolicy(migrated.createProject({ name: "After", prefix: "AFT", color: "blue" })).ownerDecisionLabel).toBe("owner decision");
    } finally {
      await harness.dispose();
    }
  });

  it("migrates existing presets to the project-default environment", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version IN (3, 6);
        DROP TABLE presets;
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
        );
        INSERT INTO presets (
          id, name, provider_id, model_id, reasoning_level, permission_mode,
          instructions, builtin, created_at
        ) VALUES (
          '01J00000000000000000000000', 'Legacy', 'codex', 'gpt-5', 'high',
          'full', '', 0, '2026-07-15T00:00:00.000Z'
        );
      `);

      const migrated = createTasksStore(db).getPreset(
        "01J00000000000000000000000",
      );

      expect(migrated).toMatchObject({
        environmentKind: "project-default",
        baseBranch: null,
        machineId: null,
        serviceTier: null,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("keeps a preset's fast tier and accepts other provider tiers after opening the tier column", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version = 8;
        ALTER TABLE presets DROP COLUMN service_tier;
        ALTER TABLE presets ADD COLUMN service_tier TEXT
          CHECK (service_tier IN ('default', 'fast'));
        INSERT INTO presets (
          id, name, provider_id, model_id, reasoning_level, service_tier,
          permission_mode, instructions, builtin, created_at
        ) VALUES (
          '01J00000000000000000000003', 'Legacy fast', 'codex', 'gpt-5',
          'high', 'fast', 'auto', '', 0, '2026-07-15T00:00:00.000Z'
        );
      `);

      const store = createTasksStore(db);

      expect(store.getPreset("01J00000000000000000000003")).toMatchObject({
        serviceTier: "fast",
      });
      expect(
        store.updatePreset("01J00000000000000000000003", {
          serviceTier: "ultrafast",
        }),
      ).toMatchObject({ serviceTier: "ultrafast" });
    } finally {
      await harness.dispose();
    }
  });

  it("migrates retired preset permission modes to Accept Edits", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version = 5;
        INSERT INTO presets (
          id, name, provider_id, model_id, reasoning_level, permission_mode,
          instructions, builtin, created_at
        ) VALUES
          (
            '01J00000000000000000000001', 'Legacy readonly', 'codex',
            'gpt-5', 'high', 'readonly', '', 0,
            '2026-07-15T00:00:00.000Z'
          ),
          (
            '01J00000000000000000000002', 'Legacy workspace', 'codex',
            'gpt-5', 'high', 'workspace-write', '', 0,
            '2026-07-15T00:00:00.000Z'
          );
      `);

      const modes = createTasksStore(db)
        .listPresets()
        .filter((preset) => preset.name.startsWith("Legacy "))
        .map((preset) => preset.permissionMode);

      expect(modes).toEqual(["accept-edits", "accept-edits"]);
    } finally {
      await harness.dispose();
    }
  });

  it("reports what a folder delete unfiled and nothing for a missing folder", async () => {
    const { harness, store } = setup();
    try {
      const parent = store.createFolder({ name: "Parent" });
      const child = store.createFolder({
        name: "Child",
        parentFolderId: parent.id,
      });
      const other = store.createFolder({ name: "Other" });
      const filed = store.createProject({
        name: "Filed",
        prefix: "FIL",
        color: "blue",
        folderId: parent.id,
      });
      const elsewhere = store.createProject({
        name: "Elsewhere",
        prefix: "ELS",
        color: "blue",
        folderId: other.id,
      });
      const task = store.createTask({
        projectId: filed.id,
        title: "Survives",
      });

      expect(store.deleteFolder(parent.id)).toEqual({
        deleted: true,
        movedProjectIds: [filed.id],
        movedFolderIds: [child.id],
      });
      expect(store.getFolder(child.id)?.parentFolderId).toBeNull();
      expect(store.getProject(filed.id)?.folderId).toBeNull();
      expect(store.getProject(elsewhere.id)?.folderId).toBe(other.id);
      expect(store.getTask(task.id)?.projectId).toBe(filed.id);

      expect(store.deleteFolder(parent.id)).toEqual({
        deleted: false,
        movedProjectIds: [],
        movedFolderIds: [],
      });
    } finally {
      await harness.dispose();
    }
  });

  it("allocates sequential per-project task keys transactionally", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "TSK");
      const first = store.createTask({ projectId: project.id, title: "First" });
      const second = store.createTask({
        projectId: project.id,
        title: "Second",
      });

      expect([first.key, second.key]).toEqual(["TSK-1", "TSK-2"]);
      expect(store.getProject(project.id)?.nextTaskNumber).toBe(3);
    } finally {
      await harness.dispose();
    }
  });

  it("enforces one level of sub-tasks in both directions", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "SUB");
      const root = store.createTask({ projectId: project.id, title: "Root" });
      const child = store.createTask({
        projectId: project.id,
        title: "Child",
        parentTaskId: root.id,
      });

      expect(() =>
        store.createTask({
          projectId: project.id,
          title: "Grandchild",
          parentTaskId: child.id,
        }),
      ).toThrow("Tasks support at most one level of sub-tasks");

      const secondRoot = store.createTask({
        projectId: project.id,
        title: "Second root",
      });
      store.createTask({
        projectId: project.id,
        title: "Second child",
        parentTaskId: secondRoot.id,
      });
      expect(() =>
        store.updateTask(secondRoot.id, { parentTaskId: root.id }),
      ).toThrow("A task with sub-tasks cannot itself become a sub-task");
    } finally {
      await harness.dispose();
    }
  });

  it("combines status, label, and active-thread filters in SQL", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "FLT");
      const label = store.createLabel({
        projectId: project.id,
        name: "Bug",
        color: "red",
      });
      const active = store.createTask({
        projectId: project.id,
        title: "Active match",
        status: "todo",
        priority: "high",
      });
      const inactive = store.createTask({
        projectId: project.id,
        title: "Inactive",
        status: "todo",
        priority: "high",
      });
      const wrongStatus = store.createTask({
        projectId: project.id,
        title: "Done active",
        status: "done",
        priority: "high",
      });
      for (const task of [active, inactive, wrongStatus]) {
        store.addTaskLabel(task.id, label.id);
      }
      for (const task of [active, wrongStatus]) {
        store.upsertTaskThread({
          taskId: task.id,
          threadId: `thr_${task.number}`,
          presetName: "Default",
          title: task.title,
          liveStatus: "working",
        });
      }

      expect(
        store.listTasks({
          projectId: project.id,
          statuses: ["todo"],
          priorities: ["high"],
          labelIds: [label.id],
          activeOnly: true,
        }),
      ).toEqual([active]);
    } finally {
      await harness.dispose();
    }
  });

  it("finds all search terms without requiring their input order", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "SRC");
      const matching = store.createTask({
        projectId: project.id,
        title: "Deployment readiness review",
      });
      store.createTask({
        projectId: project.id,
        title: "Deployment schedule",
      });
      store.createTask({
        projectId: project.id,
        title: "Readiness checklist",
      });

      const matchingKeys = (search: string) =>
        store
          .listTasks({ projectId: project.id, search })
          .map((task) => task.key);

      expect(matchingKeys("deployment readiness")).toEqual([matching.key]);
      expect(matchingKeys("readiness deployment")).toEqual([matching.key]);
    } finally {
      await harness.dispose();
    }
  });

  it("traverses deterministic filtered and sorted keyset pages without gaps", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "PAG");
      const bug = store.createLabel({
        projectId: project.id,
        name: "Bug",
        color: "red",
      });
      const fixtures = [
        { title: "Low later", priority: "low" as const, dueDate: "2026-08-03" },
        { title: "Urgent undated", priority: "urgent" as const, dueDate: null },
        {
          title: "High soon",
          priority: "high" as const,
          dueDate: "2026-08-01",
        },
        {
          title: "High later",
          priority: "high" as const,
          dueDate: "2026-08-02",
        },
        {
          title: "Ignored",
          priority: "urgent" as const,
          dueDate: "2026-07-01",
        },
      ].map((fixture, index) =>
        store.createTask({
          projectId: project.id,
          title: fixture.title,
          status: index === 4 ? "done" : "todo",
          priority: fixture.priority,
          dueDate: fixture.dueDate,
        }),
      );
      for (const task of fixtures.slice(0, 4)) {
        store.addTaskLabel(task.id, bug.id);
      }

      const collect = (sort: "manual" | "priority" | "due") => {
        const keys: string[] = [];
        let cursor: string | undefined;
        do {
          const page = store.listTasksPage({
            projectId: project.id,
            statuses: ["todo"],
            priorities: ["urgent", "high", "low"],
            labelIds: [bug.id],
            search: "later",
            sort,
            limit: 1,
            ...(cursor === undefined ? {} : { cursor }),
          });
          keys.push(...page.tasks.map((task) => task.key));
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        return keys;
      };

      expect(collect("manual")).toEqual([fixtures[0]!.key, fixtures[3]!.key]);
      expect(collect("priority")).toEqual([fixtures[3]!.key, fixtures[0]!.key]);
      expect(collect("due")).toEqual([fixtures[3]!.key, fixtures[0]!.key]);
    } finally {
      await harness.dispose();
    }
  });

  it("invalidates cursors after tasks are added, removed, reordered, or updated", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "MUT");
      const tasks = Array.from({ length: 5 }, (_, index) =>
        store.createTask({
          projectId: project.id,
          title: `Task ${index + 1}`,
          status: "todo",
        }),
      );
      const firstCursor = () => {
        const cursor = store.listTasksPage({
          projectId: project.id,
          limit: 2,
        }).nextCursor;
        expect(cursor).not.toBeNull();
        if (cursor === null) throw new Error("expected another task page");
        return cursor;
      };
      const expectStale = (cursor: string) => {
        try {
          store.listTasksPage({ projectId: project.id, limit: 2, cursor });
          throw new Error("expected stale cursor failure");
        } catch (error) {
          if (!(error instanceof TasksPageCursorError)) throw error;
          expect(error.code).toBe("stale_cursor");
        }
      };

      let cursor = firstCursor();
      store.createTask({
        projectId: project.id,
        title: "Added",
        status: "todo",
      });
      expectStale(cursor);

      cursor = firstCursor();
      store.deleteTask(tasks[4]!.id);
      expectStale(cursor);

      cursor = firstCursor();
      store.updatePosition(tasks[3]!.id, {
        status: "in_progress",
        beforeTaskId: null,
        afterTaskId: null,
      });
      expectStale(cursor);

      cursor = firstCursor();
      store.updateTask(tasks[2]!.id, { title: "Updated" });
      expectStale(cursor);
    } finally {
      await harness.dispose();
    }
  });

  it("rejects cursors reused with different filters or sorting", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "CUR");
      for (let index = 0; index < 3; index += 1) {
        store.createTask({
          projectId: project.id,
          title: `Task ${index + 1}`,
          status: "todo",
        });
      }
      const cursor = store.listTasksPage({
        projectId: project.id,
        statuses: ["todo"],
        limit: 1,
      }).nextCursor;
      if (cursor === null) throw new Error("expected another task page");

      expect(() =>
        store.listTasksPage({
          projectId: project.id,
          statuses: ["done"],
          limit: 1,
          cursor,
        }),
      ).toThrow("does not match the current filters");
      expect(() =>
        store.listTasksPage({
          projectId: project.id,
          statuses: ["todo"],
          sort: "due",
          limit: 1,
          cursor,
        }),
      ).toThrow("does not match --sort");
    } finally {
      await harness.dispose();
    }
  });

  it("validates invalid, mismatched, and stale cursors for empty array filters", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "EMP");
      for (let index = 0; index < 3; index += 1) {
        store.createTask({
          projectId: project.id,
          title: `Task ${index + 1}`,
          status: "todo",
        });
      }
      const cursor = store.listTasksPage({
        projectId: project.id,
        statuses: ["todo"],
        limit: 1,
      }).nextCursor;
      if (cursor === null) throw new Error("expected another task page");

      const filters = ["statuses", "priorities", "labelIds"] as const;
      const matchingCursors = new Map(
        filters.map((filter) => [
          filter,
          cursorForEmptyArrayFilter(cursor, project.id, filter),
        ]),
      );
      for (const filter of filters) {
        const emptyFilter = { [filter]: [] };
        expect(
          store.listTasksPage({
            projectId: project.id,
            ...emptyFilter,
            cursor: matchingCursors.get(filter),
          }),
        ).toEqual({ tasks: [], nextCursor: null });
        expect(() =>
          store.listTasksPage({
            projectId: project.id,
            ...emptyFilter,
            cursor: "not-a-cursor",
          }),
        ).toThrow("invalid task-list cursor");
        expect(() =>
          store.listTasksPage({
            projectId: project.id,
            ...emptyFilter,
            cursor,
          }),
        ).toThrow("does not match the current filters");
      }
      expect(() =>
        store.listTasksPage({
          projectId: project.id,
          statuses: [],
          limit: 0,
        }),
      ).toThrow("Task page limit must be an integer");

      store.createTask({
        projectId: project.id,
        title: "Mutation",
        status: "todo",
      });
      for (const filter of filters) {
        expect(() =>
          store.listTasksPage({
            projectId: project.id,
            [filter]: [],
            cursor: matchingCursors.get(filter),
          }),
        ).toThrow("task-list data changed after this cursor was issued");
      }
    } finally {
      await harness.dispose();
    }
  });

  it("uses fractional midpoints and renormalizes exhausted gaps", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "ORD");
      const first = store.createTask({
        projectId: project.id,
        title: "First",
        status: "todo",
      });
      const second = store.createTask({
        projectId: project.id,
        title: "Second",
        status: "todo",
      });
      const moved = store.createTask({
        projectId: project.id,
        title: "Moved",
        status: "todo",
      });
      const setPosition = db.prepare<[number, string]>(
        "UPDATE tasks SET position = ? WHERE id = ?",
      );
      setPosition.run(1, first.id);
      setPosition.run(1 + 1e-12, second.id);

      const reordered = store.updatePosition(moved.id, {
        status: "todo",
        beforeTaskId: first.id,
        afterTaskId: second.id,
      });
      const tasks = store.listTasks({
        projectId: project.id,
        statuses: ["todo"],
      });

      expect(tasks.map((task) => task.id)).toEqual([
        first.id,
        moved.id,
        second.id,
      ]);
      expect(tasks.map((task) => task.position)).toEqual([1024, 1536, 2048]);
      expect(reordered.position).toBe(1536);
    } finally {
      await harness.dispose();
    }
  });

  it("lists every comment attachment of one task and nothing from its own files or other tasks", async () => {
    const { harness, store } = setup();
    try {
      const project = createProject(store, "ATT");
      const task = store.createTask({ projectId: project.id, title: "Task" });
      const otherTask = store.createTask({
        projectId: project.id,
        title: "Other",
      });
      const attach = (
        owner: { taskId: string } | { commentId: string },
        fileName: string,
      ) =>
        store.createAttachment({
          ...owner,
          fileName,
          mime: "text/plain",
          sizeBytes: 1,
          blobPath: `blobs/${fileName}`,
          isImage: false,
        });
      const comment = (taskId: string, body: string) =>
        store.createComment({
          taskId,
          kind: "user",
          authorName: "Sawyer",
          body,
        });
      const first = comment(task.id, "First");
      const second = comment(task.id, "Second");
      const elsewhere = comment(otherTask.id, "Elsewhere");
      attach({ taskId: task.id }, "task-file.txt");
      const onFirst = attach({ commentId: first.id }, "first.txt");
      const onSecond = attach({ commentId: second.id }, "second.txt");
      attach({ commentId: elsewhere.id }, "elsewhere.txt");

      expect(
        store
          .listAttachmentsForTaskComments(task.id)
          .map((attachment) => attachment.id)
          .sort(),
      ).toEqual([onFirst.id, onSecond.id].sort());
    } finally {
      await harness.dispose();
    }
  });

  it("lists task comments in chronological order", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "CMT");
      const task = store.createTask({ projectId: project.id, title: "Task" });
      const later = store.createComment({
        taskId: task.id,
        kind: "agent",
        authorName: "Agent",
        body: "Later",
      });
      const earlier = store.createComment({
        taskId: task.id,
        kind: "user",
        authorName: "Sawyer",
        body: "Earlier",
      });
      const setCreatedAt = db.prepare<[string, string]>(
        "UPDATE comments SET created_at = ? WHERE id = ?",
      );
      setCreatedAt.run("2026-07-15T10:00:00.000Z", later.id);
      setCreatedAt.run("2026-07-15T09:00:00.000Z", earlier.id);

      expect(
        store.listComments(task.id).map((comment) => comment.body),
      ).toEqual(["Earlier", "Later"]);
    } finally {
      await harness.dispose();
    }
  });

  it("lists live task threads before terminal ones, newest first", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "THR");
      const task = store.createTask({ projectId: project.id, title: "Work" });
      const setAttachedAt = db.prepare<[string, string]>(
        "UPDATE task_threads SET attached_at = ? WHERE id = ?",
      );
      const attach = (
        threadId: string,
        liveStatus: "idle" | "working" | "failed" | "completed",
        attachedAt: string,
      ) => {
        const row = store.upsertTaskThread({
          taskId: task.id,
          threadId,
          presetName: "Attached",
          title: threadId,
          liveStatus,
        });
        setAttachedAt.run(attachedAt, row.id);
      };
      attach("thr_dead_first", "failed", "2026-07-15T09:00:00.000Z");
      attach("thr_live_old", "idle", "2026-07-15T10:00:00.000Z");
      attach("thr_dead_later", "completed", "2026-07-15T11:00:00.000Z");
      attach("thr_live_new", "working", "2026-07-15T12:00:00.000Z");

      expect(
        store.listTaskThreads(task.id).map((thread) => thread.threadId),
      ).toEqual([
        "thr_live_new",
        "thr_live_old",
        "thr_dead_later",
        "thr_dead_first",
      ]);

      const detached = store.getTaskThreadByThreadId(task.id, "thr_dead_first");
      expect(store.deleteTaskThread(detached!.id)).toBe(true);
      expect(
        store.listTaskThreads(task.id).map((thread) => thread.threadId),
      ).toEqual(["thr_live_new", "thr_live_old", "thr_dead_later"]);
    } finally {
      await harness.dispose();
    }
  });

  it("finds the latest agent comment by reply time and ignores other activity", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "LAR");
      const task = store.createTask({ projectId: project.id, title: "Task" });
      const latest = store.createComment({
        taskId: task.id,
        kind: "agent",
        authorName: "Latest responder",
        threadId: "thr_latest",
        body: "Latest agent reply",
      });
      const older = store.createComment({
        taskId: task.id,
        kind: "agent",
        authorName: "Older responder",
        threadId: "thr_older",
        body: "Older agent reply",
      });
      const userComment = store.createComment({
        taskId: task.id,
        kind: "user",
        authorName: "Sawyer",
        body: "Newer user activity",
      });
      const setCreatedAt = db.prepare<[string, string]>(
        "UPDATE comments SET created_at = ? WHERE id = ?",
      );
      setCreatedAt.run("2026-07-15T10:00:00.000Z", older.id);
      setCreatedAt.run("2026-07-15T11:00:00.000Z", latest.id);

      expect(
        store.getLatestAgentComment(task.id, userComment.id),
      ).toMatchObject({
        id: latest.id,
        threadId: "thr_latest",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("uses insertion order when agent replies share a timestamp", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "TIE");
      const task = store.createTask({ projectId: project.id, title: "Task" });
      const earlier = store.createComment({
        taskId: task.id,
        kind: "agent",
        authorName: "Earlier responder",
        threadId: "thr_earlier",
        body: "Earlier reply",
      });
      const later = store.createComment({
        taskId: task.id,
        kind: "agent",
        authorName: "Later responder",
        threadId: "thr_later",
        body: "Later reply",
      });
      const earlierId = "01H00000000000000000000002";
      const laterId = "01H00000000000000000000001";
      const setId = db.prepare<[string, string]>(
        "UPDATE comments SET id = ? WHERE id = ?",
      );
      setId.run(earlierId, earlier.id);
      setId.run(laterId, later.id);
      const setCreatedAt = db.prepare<[string, string]>(
        "UPDATE comments SET created_at = ? WHERE id = ?",
      );
      const sharedTime = "2026-07-15T10:00:00.000Z";
      setCreatedAt.run(sharedTime, earlierId);
      setCreatedAt.run(sharedTime, laterId);

      expect(store.listComments(task.id).map((comment) => comment.id)).toEqual([
        earlierId,
        laterId,
      ]);
      expect(
        store.getLatestAgentComment(task.id, "01H00000000000000000000003"),
      ).toMatchObject({
        id: laterId,
        threadId: "thr_later",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("rejects duplicate preset names", async () => {
    const { harness, store } = setup();
    try {
      const preset: CreatePresetInput = {
        name: "Default",
        providerId: "openai",
        modelId: "gpt-5",
        reasoningLevel: "high",
        serviceTier: null,
        permissionMode: "accept-edits",
        environmentKind: "project-default",
        baseBranch: null,
        machineId: null,
        instructions: "Work the task.",
      };
      store.createPreset(preset);
      expect(() => store.createPreset(preset)).toThrow(
        /UNIQUE constraint failed: presets.name/,
      );
    } finally {
      await harness.dispose();
    }
  });
});

describe("review history", () => {
  it("backfills approvals before current statuses and records only status changes and new approvals", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    try {
      const db = bb.storage.database();
      const f = legacyBoard(db);
      db.prepare("UPDATE tasks SET status='in_progress' WHERE id=?").run(f.pending);
      db.prepare("UPDATE tasks SET status='in_review' WHERE id=?").run(f.parent);
      const approve = db.prepare("INSERT INTO comments(id,task_id,kind,author_name,body,created_at,evidence) VALUES (?,?,'agent','Reviewer','Review',CURRENT_TIMESTAMP,?)");
      const evidence = (verdict: string) => JSON.stringify({ kind: "review", head: "a".repeat(40), verdict, thread: "thr_example", recordedByThread: "thr_example" });
      approve.run("older", f.parent, evidence("approve"));
      approve.run("newer", f.pending, evidence("approve"));
      const store = createTasksStore(db);
      expect(store.getProject(f.projectId)?.doneRequiresReview).toBe("off");
      const rows = () => db.prepare<[], {task_id: string; kind: string; status: string | null}>("SELECT task_id,kind,status FROM task_review_log ORDER BY id").all();
      expect(rows().slice(0, 2)).toEqual([f.parent, f.pending].map(task_id => ({ task_id, kind: "approval", status: null })));
      expect(rows().slice(2)).toHaveLength(6);
      expect(new Set(rows().slice(2).map(row => row.task_id)).size).toBe(6);
      store.updateProject(f.projectId, { doneRequiresReview: "on" });
      expect(store.reviewGateRefusal(store.getTask(f.pending)!, "done")).toBeTruthy();
      expect(store.reviewGateRefusal(store.getTask(f.parent)!, "done")).toBeNull();
      const task = store.createTask({ projectId: f.projectId, title: "Task" });
      store.updateTask(task.id, { title: "Renamed", status: task.status });
      approve.run("changes", task.id, evidence("changes"));
      store.updateTask(task.id, { status: "in_progress" });
      approve.run("approval", task.id, evidence("approve"));
      expect(rows().filter(row => row.task_id === task.id).map(row => [row.kind, row.status])).toEqual([
        ["status", "backlog"], ["status", "in_progress"], ["approval", null],
      ]);
    } finally { await harness.dispose(); }
  });

  it("uses durable write order and the current project's eligible roles", async () => {
    const { store, harness } = setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    try {
      const project = createProject(store, "EXA");
      const task = store.createTask({ projectId: project.id, title: "Task", status: "in_progress" });
      const gate = (target = "done") => store.reviewGateRefusal(store.getTask(task.id)!, target);
      const move = (status: string) => store.updateTask(task.id, { status });
      const review = (verdict: "approve" | "changes") => store.createComment({ taskId: task.id, authorName: "Reviewer", kind: "agent", body: "Reviewed", evidence: { kind: "review", verdict, head: "a".repeat(40), thread: "thr_example", recordedByThread: "thr_example" } });
      expect(gate()).toBeNull();
      store.updateProject(project.id, { doneRequiresReview: "on", statuses: [...DEFAULT_TASK_STATUSES, { id: "in_testing", name: "QA" }, { id: "shipped", name: "Shipped" }], workflowPolicy: { ...getWorkflowPolicy(project), doneStatus: "shipped" } });
      expect(gate("shipped")).toContain("cannot move to Shipped");
      expect(gate("canceled")).toBeNull();
      move("canceled");
      expect(gate()).toContain("no approving review from a thread other than you since the card last entered In Progress");
      expect(gate()).not.toContain("--status");
      move("in_progress");
      move("in_review");
      move("in_testing");
      // Passing through a review status is not a review.
      expect(gate()).toContain("no approving review");
      review("approve");
      expect(gate()).toBeNull();
      move("in_progress");
      review("changes");
      expect(gate()).toBeTruthy();
      const another = store.createTask({ projectId: project.id, title: "Other card", status: "in_review" });
      expect(store.reviewGateRefusal(another, "done")).toBeTruthy();
      store.deleteTask(another.id);
      review("approve");
      expect(gate()).toBeNull();
      move("todo");
      move("in_progress");
      expect(gate()).toContain("--verdict approve");
      move("done");
      expect(gate()).toBeNull();
    } finally { vi.useRealTimers(); await harness.dispose(); }
  });
});

describe("doneFromStatuses", () => {
  it("is validated against the open statuses and pruned when a status goes away or closes", async () => {
    const { store, harness } = setup();
    try {
      const project = createProject(store, "EXA");
      expect(project.doneFromStatuses).toEqual([]);
      expect(() => store.updateProject(project.id, { doneFromStatuses: ["nope"] })).toThrow(/not an open status/);
      expect(() => store.updateProject(project.id, { doneFromStatuses: ["done"] })).toThrow(/not an open status/);
      expect(() => store.updateProject(project.id, { doneFromStatuses: ["canceled"] })).toThrow(/not an open status/);
      const statuses = [...DEFAULT_TASK_STATUSES, { id: "qa_pass", name: "QA" }];
      store.updateProject(project.id, { statuses, doneFromStatuses: ["in_review", "qa_pass"] });
      expect(store.getProject(project.id)!.doneFromStatuses).toEqual(["in_review", "qa_pass"]);
      store.updateProject(project.id, { name: "Renamed" });
      expect(store.getProject(project.id)!.doneFromStatuses).toEqual(["in_review", "qa_pass"]);
      // Deleting a chosen status drops it.
      store.updateProject(project.id, { statuses: statuses.filter((status) => status.id !== "qa_pass") });
      expect(store.getProject(project.id)!.doneFromStatuses).toEqual(["in_review"]);
      // Making it a closed role drops it too.
      store.updateProject(project.id, { workflowPolicy: { ...getWorkflowPolicy(project), doneStatus: "in_review", canceledStatus: "canceled" } });
      expect(store.getProject(project.id)!.doneFromStatuses).toEqual([]);
    } finally { await harness.dispose(); }
  });
});
