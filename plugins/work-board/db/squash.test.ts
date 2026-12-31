import { createHash } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { BASELINE_SQL, BASELINE_VERSION } from "./baseline";
import { createStore } from "../api";
import { ownedSpans } from "../costs";
import { settleOracleHistory } from "./oracle-routes";
import { deliveryHistoryTables, initializeTasksSchema, MIGRATIONS, pauseSpansTable } from "./schema";

const open = (db: Database.Database) => initializeTasksSchema(db as never);
const versions = (db: Database.Database) => db.prepare("SELECT * FROM schema_version ORDER BY version").all();

describe("squashed schema", () => {
  it("pins the generated baseline; add changes as migration 143 or later", () => {
    expect(BASELINE_VERSION).toBe(142);
    expect(createHash("sha256").update(BASELINE_SQL).digest("hex")).toBe("b432a66639cfd13952abd05858e3b1a4aaf7c69ee2659567c142a08b66a82f92");
  });

  it("creates all historical version rows and seed data, and reopens without rewriting them", () => {
    const db = new Database(":memory:");
    open(db);
    const before = versions(db);
    expect(before).toHaveLength(BASELINE_VERSION + MIGRATIONS.length);
    expect(db.prepare("SELECT * FROM task_list_revision").all()).toEqual([{ id: 1, revision: 0 }]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(db.pragma("auto_vacuum", { simple: true })).toBe(2);
    expect(db.pragma("journal_size_limit", { simple: true })).toBe(4194304);
    db.prepare("UPDATE task_list_revision SET revision=17 WHERE id=1").run();
    open(db);
    expect(versions(db)).toEqual(before);
    expect(db.prepare("SELECT revision FROM task_list_revision WHERE id=1").get()).toEqual({ revision: 17 });
    db.close();
  });

  it.each([1, 70, 142])("rejects a missing historical version %i without changing data", version => {
    const db = new Database(":memory:"); open(db);
    db.prepare("DELETE FROM schema_version WHERE version=?").run(version);
    db.prepare("UPDATE task_list_revision SET revision=42").run();
    const before = versions(db);
    expect(() => open(db)).toThrow("0.229.1");
    expect(versions(db)).toEqual(before);
    expect(db.prepare("SELECT revision FROM task_list_revision").get()).toEqual({revision: 42});
    db.close();
  });

  it("rejects an existing unversioned database", () => {
    const db = new Database(":memory:"); db.exec("CREATE TABLE original (value TEXT); INSERT INTO original VALUES ('keep')");
    expect(() => open(db)).toThrow("0.229.1");
    expect(db.prepare("SELECT * FROM original").all()).toEqual([{ value: "keep" }]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='schema_version'").get()).toBeUndefined();
    db.close();
  });

  it("rejects an existing database containing only a view", () => {
    const db = new Database(":memory:"); db.exec("CREATE VIEW original AS SELECT 1 AS value");
    expect(() => open(db)).toThrow("0.229.1");
    expect(db.prepare("SELECT * FROM original").all()).toEqual([{ value: 1 }]);
    db.close();
  });

  it("does not mistake a similarly named user table for an internal SQLite table", () => {
    const db = new Database(":memory:"); db.exec("CREATE TABLE sqlitex (value TEXT)");
    expect(() => open(db)).toThrow("0.229.1");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='schema_version'").get()).toBeUndefined();
    db.close();
  });

  it("rejects an inconsistent nonpositive historical version", () => {
    const db = new Database(":memory:"); open(db);
    db.prepare("INSERT INTO schema_version VALUES (0, 'invalid')").run();
    const before = versions(db);
    expect(() => open(db)).toThrow("0.229.1");
    expect(versions(db)).toEqual(before);
    db.close();
  });

  it("ignores versions newer than it knows and preserves their rows and data", () => {
    const db = new Database(":memory:"); open(db);
    db.prepare("INSERT INTO schema_version VALUES (?, 'future')").run(BASELINE_VERSION + MIGRATIONS.length + 1);
    db.exec("CREATE TABLE future_data(value TEXT); INSERT INTO future_data VALUES ('keep')");
    const before = versions(db); open(db);
    expect(versions(db)).toEqual(before);
    expect(db.prepare("SELECT * FROM future_data").all()).toEqual([{ value: "keep" }]);
    db.close();
  });

  it("applies a subsequent migration once to fresh and existing databases", () => {
    const existing = new Database(":memory:"); open(existing);
    const migrations = MIGRATIONS as Array<string | ((...args: never[]) => void)>;
    migrations.push("CREATE TABLE test_next (id INTEGER PRIMARY KEY); INSERT INTO test_next VALUES (1)");
    try {
      const fresh = new Database(":memory:");
      for (const db of [existing, fresh]) {
        open(db); open(db);
        expect(db.prepare("SELECT * FROM test_next").all()).toEqual([{id: 1}]);
        expect(versions(db)).toHaveLength(BASELINE_VERSION + MIGRATIONS.length);
      }
      fresh.close();
    } finally { migrations.pop(); existing.close(); }
  });

  it("copies the ended pauses of the journal into lasting spans, once", () => {
    const db = new Database(":memory:");
    const migrations = MIGRATIONS as Array<(typeof MIGRATIONS)[number]>;
    const later = migrations.splice(migrations.indexOf(pauseSpansTable));
    try { open(db); } finally { migrations.push(...later); }
    db.pragma("foreign_keys = OFF");
    db.prepare("INSERT INTO projects(id,name,prefix,color,created_at) VALUES ('p','Example','EXA','blue','t')").run();
    db.prepare("INSERT INTO tasks(id,project_id,number,title,status,priority,position,created_at,updated_at) VALUES ('card','p',1,'Work','todo','none',1,'t','t')").run();
    db.pragma("foreign_keys = ON");
    const log = (event: "start" | "end", at: string, signal: string, more: { thread?: string; detail?: string; applied?: number; started?: string; task?: string } = {}) =>
      db.prepare("INSERT INTO pause_log(project_id,task_id,at,event,signal,signal_thread_id,detail,applied,pause_started_at) VALUES ('p',?,?,?,?,?,?,?,?)")
        .run(more.task ?? "card", at, event, signal, more.thread ?? null, more.detail ?? null, more.applied ?? 1, more.started ?? null);
    log("start", "01", "manual");
    log("end", "02", "manual", { thread: "owner", started: "01" });
    log("start", "03", "manual");
    log("end", "04", "manual", { thread: "owner" });
    log("start", "05", "background", { thread: "thr_a" });
    log("start", "06", "background", { thread: "thr_b" });
    log("end", "07", "background", { thread: "thr_a" });
    log("end", "08", "background", { thread: "thr_b" });
    log("start", "09", "owner_question", { thread: "system", detail: "waiting on owner question q_example" });
    log("end", "10", "owner_question", { thread: "system", detail: "waiting on owner question q_example" });
    log("start", "11", "owner_question", { thread: "system", detail: "waiting on Oracle question q_other" });
    log("end", "12", "owner_question", { thread: "system", detail: "waiting on Oracle question q_other" });
    log("start", "13", "held", { thread: "system", applied: 0 });
    log("end", "14", "held", { thread: "system", applied: 0 });
    log("end", "15", "held", { thread: "system" });
    log("start", "16", "held", { thread: "system", task: "gone" });
    log("end", "17", "held", { thread: "system", task: "gone" });
    log("start", "18", "background", { thread: "thr_a" });

    open(db); open(db);
    expect(db.prepare("SELECT task_id, reason, started_at, ended_at FROM task_pause_spans ORDER BY started_at").all()).toEqual(
      [["manual", "01", "02"], ["manual", "03", "04"], ["other", "05", "07"], ["other", "06", "08"], ["owner_question", "09", "10"], ["other", "11", "12"]]
        .map(([reason, started_at, ended_at]) => ({ task_id: "card", reason, started_at, ended_at })));
    db.close();
  });

  it("drops the PR message tables and the recipient saved on PR links, keeping the links", () => {
    const db = new Database(":memory:");
    const migrations = MIGRATIONS as Array<(typeof MIGRATIONS)[number]>;
    const later = migrations.splice(migrations.findIndex((migration) => typeof migration === "string" && migration.includes("DROP TABLE pr_event_deliveries")));
    try { open(db); } finally { migrations.push(...later); }
    db.prepare("INSERT INTO projects(id,name,prefix,color,created_at) VALUES ('p','Example','EXA','blue','t')").run();
    db.prepare("INSERT INTO tasks(id,project_id,number,title,status,priority,position,created_at,updated_at) VALUES ('card','p',1,'Work','todo','none',1,'t','t')").run();
    const link = db.prepare("INSERT INTO task_pr_links(task_id, identity, payload) VALUES ('card', ?, ?)");
    link.run("github:github.com:owner/repo#7", JSON.stringify({ number: 7, ownerThreadId: "thr_author" }));
    link.run("github:github.com:owner/repo#8", JSON.stringify({ number: 8 }));
    db.prepare("INSERT INTO pr_event_settings(project_id, events) VALUES ('p','off')").run();
    db.prepare("INSERT INTO pr_event_state(project_id, remote_id, initialized_at) VALUES ('p','PR_7','t')").run();
    db.prepare("INSERT INTO pr_events(id, project_id, remote_id, identity, kind, once_key, payload, created_at) VALUES ('e','p','PR_7','i','merged','k','{}','t')").run();
    db.prepare("INSERT INTO pr_event_deliveries(id, event_id, task_id, role, state, created_at, updated_at) VALUES ('d','e','card','session','sent','t','t')").run();
    db.prepare("INSERT INTO pr_deploy_waits(project_id, remote_id, identity, repository, number, base_branch, merge_sha, merged_at, deadline, workflows, days, state) VALUES ('p','PR_7','i','owner/repo',7,'main','a','t','t','[]',7,'waiting')").run();

    open(db); open(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'pr_event*' OR name='pr_deploy_waits'").all()).toEqual([]);
    expect(db.prepare("SELECT payload FROM task_pr_links ORDER BY identity").all()).toEqual([{ payload: '{"number":7}' }, { payload: '{"number":8}' }]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    db.close();
  });

  it("records the Oracle sessions bound at the update, from their card's creation", () => {
    const db = new Database(":memory:");
    const migrations = MIGRATIONS as Array<(typeof MIGRATIONS)[number]>;
    const later = migrations.splice(migrations.findIndex((migration) => typeof migration === "string" && migration.includes("CREATE TABLE card_oracle_history")));
    try { open(db); } finally { migrations.push(...later); }
    db.prepare("INSERT INTO projects(id,name,prefix,color,created_at) VALUES ('p','Example','EXA','blue','t')").run();
    db.prepare("INSERT INTO tasks(id,project_id,number,title,status,priority,position,created_at,updated_at) VALUES ('card','p',1,'Work','todo','none',1,'2026-01-01T00:00:00.000Z','t')").run();
    db.prepare("INSERT INTO oracle_sessions (thread_id, task_id, tracker_id, bb_project_id) VALUES ('thr_oracle', 'card', 'p', 'proj_oracle')").run();
    // The Oracle attached by hand before the update, next to an ordinary session.
    const attach = db.prepare("INSERT INTO task_threads (id, task_id, thread_id, preset_name, title, live_status, attached_at, updated_at, role) VALUES (?, 'card', ?, 'Attached', 'Session', 'idle', 't', 't', ?)");
    attach.run("link_oracle", "thr_oracle", "lead");
    attach.run("link_worker", "thr_worker", "executor");
    // And by the attach command to a second card, which leaves an entry there.
    db.prepare("INSERT INTO tasks(id,project_id,number,title,status,priority,position,created_at,updated_at) VALUES ('other','p',2,'Other','todo','none',2,'2026-01-01T00:00:00.000Z','t')").run();
    db.prepare("INSERT INTO task_threads (id, task_id, thread_id, preset_name, title, live_status, attached_at, updated_at) VALUES ('link_other', 'other', 'thr_oracle', 'Attached', 'Session', 'idle', '2026-01-01T00:30:00.000Z', 't')").run();
    db.prepare("INSERT INTO comments (id, task_id, kind, author_name, thread_id, body, created_at) VALUES ('attached', 'other', 'system', 'Work Board', 'thr_oracle', 'Thread attached: @thread:thr_oracle', '2026-01-01T00:30:00.000Z')").run();

    open(db); open(db);
    expect(db.prepare("SELECT thread_id FROM task_threads").all()).toEqual([{ thread_id: "thr_worker" }]);
    expect(db.prepare("SELECT thread_id, role FROM task_session_roles").all()).toEqual([{ thread_id: "thr_oracle", role: "lead" }]);
    expect(db.prepare("SELECT * FROM card_oracle_history").all()).toEqual([{ thread_id: "thr_oracle", task_id: "card", started_at: "2026-01-01T00:00:00.000Z", ended_at: null, audience: "decision" }]);
    const spans = () => ["card", "other"].map((id) => ownedSpans(db as never, [id]));
    const own = { taskId: "card", threadId: "thr_oracle", from: Date.parse("2026-01-01T00:00:00.000Z"), to: null };
    expect(spans()).toEqual([{ spans: [own], unsure: [] }, { spans: [], unsure: [] }]);
    const archivedAt = Date.parse("2026-01-01T01:00:00.000Z");
    settleOracleHistory(db as never, "thr_oracle", { archivedAt }, true, "2026-01-01T02:00:00.000Z");
    expect(spans()).toEqual([{ spans: [{ ...own, to: archivedAt }], unsure: [] }, { spans: [], unsure: [] }]);
    db.close();
  });

  it("adds the UI Oracle off and keeps the saved Oracle settings, routes and card sessions as the decision Oracle's", () => {
    const db = new Database(":memory:");
    const migrations = MIGRATIONS as Array<(typeof MIGRATIONS)[number]>;
    const later = migrations.splice(migrations.findIndex((migration) => typeof migration === "string" && migration.includes("CREATE TABLE ui_questions")));
    try { open(db); } finally { migrations.push(...later); }
    db.prepare("INSERT INTO projects(id,name,prefix,color,created_at) VALUES ('p','Example','EXA','blue','t')").run();
    db.prepare("INSERT INTO tasks(id,project_id,number,title,status,priority,position,created_at,updated_at) VALUES ('card','p',1,'Work','todo','none',1,'t','t')").run();
    db.prepare("INSERT INTO oracle_settings (tracker_id, bb_project_id, thread_id, mode, session_type, card_project_id) VALUES ('p','proj_oracle','thr_oracle','autonomous','card','proj_oracle')").run();
    db.prepare("INSERT INTO oracle_sessions (thread_id, task_id, tracker_id, bb_project_id) VALUES ('thr_card', 'card', 'p', 'proj_oracle')").run();
    const settings = db.prepare("SELECT * FROM oracle_settings").get() as Record<string, unknown>;
    const columns = (db.prepare("PRAGMA table_info(oracle_routes)").all() as Array<{ name: string; notnull: number; dflt_value: unknown; type: string }>);
    const route: Record<string, unknown> = Object.fromEntries(columns.filter((column) => column.notnull && column.dflt_value === null).map((column) => [column.name, column.type === "INTEGER" ? 1 : "x"]));
    Object.assign(route, { question_id: "q", task_id: "card", tracker_id: "p", state: "assigned", delivery: "accepted" });
    db.prepare(`INSERT INTO oracle_routes (${Object.keys(route).join(",")}) VALUES (${Object.keys(route).map(() => "?").join(",")})`).run(...Object.values(route));

    open(db); open(db);
    expect(db.prepare("SELECT * FROM oracle_settings").get()).toEqual({ ...settings, ui_enabled: 0, ui_bb_project_id: null, ui_thread_id: null, ui_mode: "test", ui_generation: 1, ui_session_type: "permanent", ui_card_project_id: null, ui_card_tier: "top", ui_card_reasoning: "high" });
    expect(db.prepare("SELECT question_id, state, audience FROM oracle_routes").all()).toEqual([{ question_id: "q", state: "assigned", audience: "decision" }]);
    expect(db.prepare("SELECT thread_id, task_id, audience FROM oracle_sessions").all()).toEqual([{ thread_id: "thr_card", task_id: "card", audience: "decision" }]);
    db.close();
  });

  it("rolls back the baseline when initialization fails", () => {
    const db = new Database(":memory:");
    const wrapper = new Proxy(db, { get(target, property) {
      if (property === "exec") return (sql: string) => { target.exec(sql); throw new Error("injected failure"); };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    expect(() => initializeTasksSchema(wrapper as never)).toThrow("injected failure");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()).toEqual([]);
    db.close();
  });
});

describe("delivery history migration", () => {
  /** A database as the release before this migration left it, filled by `seed`, then upgraded. */
  async function upgraded(seed: (store: ReturnType<typeof createStore>, db: Database.Database) => void) {
    const { bb, harness } = createFakePluginHost({ pluginId: "work-board" });
    const db = bb.storage.database();
    const migrations = MIGRATIONS as Array<(typeof MIGRATIONS)[number]>;
    const later = migrations.splice(migrations.indexOf(deliveryHistoryTables));
    let store: ReturnType<typeof createStore>;
    try {
      store = createStore(bb);
      // The current task writer reads this setting, but this fixture models a schema from before it existed.
      db.exec("ALTER TABLE projects ADD COLUMN source_required INTEGER NOT NULL DEFAULT 0");
      seed(store, db as never);
      db.exec("ALTER TABLE projects DROP COLUMN source_required");
    } finally { migrations.push(...later); }
    open(db as never);
    return { db, store, harness };
  }

  it("fills the saved roles from retired leads and archived sessions", async () => {
    let taskId = "";
    const link = (store: ReturnType<typeof createStore>, threadId: string) => store.tasks.upsertTaskThread({ taskId, threadId, presetName: "Attached", title: threadId, liveStatus: "idle" });
    const f = await upgraded((store, db) => {
      const project = store.tasks.createProject({ name: "Example", prefix: "EXA", color: "blue" });
      taskId = store.tasks.createTask({ projectId: project.id, title: "Work" }).id;
      for (const [threadId, role, reason] of [["thr_lead", "lead", "released"], ["thr_reviewer", "review", "archived"]] as const) {
        // Plain SQL: today's link write reads tables this old schema does not have.
        const id = `link_${threadId}`, at = new Date().toISOString();
        db.prepare("INSERT INTO task_threads (id, task_id, thread_id, preset_name, title, live_status, attached_at, updated_at, role) VALUES (?, ?, ?, 'Attached', ?, 'idle', ?, ?, ?)").run(id, taskId, threadId, threadId, at, at, role);
        store.tasks.retireTaskThread(id, reason);
      }
      // Both records name one session; the archived role is half a second later, written with another precision.
      db.prepare("INSERT INTO task_retired_leads (id, task_id, thread_id, preset_name, title, attached_at, retired_at, reason) VALUES ('retired', ?, 'thr_both', 'Attached', 'Both', ?, '2026-10-11T12:00:00Z', 'released')").run(taskId, "2026-10-11T11:00:00Z");
      db.prepare("INSERT INTO task_role_restorations (task_id, thread_id, role, captured_at, episode, project_id) VALUES (?, 'thr_both', 'executor', '2026-10-11T12:00:00.500Z', 'episode', 'project')").run(taskId);
    });
    f.store.tasks.deleteTaskThread(link(f.store, "thr_lead").id);
    expect(f.db.prepare("SELECT thread_id, role FROM task_session_roles ORDER BY thread_id").all()).toEqual([
      { thread_id: "thr_both", role: "executor" }, { thread_id: "thr_lead", role: "lead" }, { thread_id: "thr_reviewer", role: "review" },
    ]);
    await f.harness.dispose();
  });

  it("moves the past managers that the records prove", async () => {
    const at = (hour: number) => `2026-10-11T${hour}:00:00.000Z`;
    const trackers: Record<string, string> = {};
    type Row = [manager: string | null, previous: string | null, changedAt: string | null, revision: number];
    type Claim = [previous: string | null, manager: string, claimedAt: string, revision: number, revertedAt?: string, revertRevision?: number];
    const cases: Record<string, { row: Row; claims: Claim[] }> = {
      CLM: { row: ["thr_a", null, at(10), 1], claims: [[null, "thr_a", at(10), 1]] },
      REV: { row: ["thr_old", "thr_b", at(11), 2], claims: [["thr_old", "thr_b", at(10), 1, at(11), 2]] },
      SET: { row: ["thr_c", "thr_a", at(11), 2], claims: [[null, "thr_a", at(10), 1]] },
      RPT: { row: ["thr_a", "thr_a", at(11), 2], claims: [[null, "thr_a", at(10), 1]] },
      OLD: { row: ["thr_x", null, null, 0], claims: [] },
      OFF: { row: [null, "thr_x", at(10), 1], claims: [] },
      GAP: { row: ["thr_c", "thr_b", at(12), 3], claims: [[null, "thr_a", at(10), 1]] },
    };
    const f = await upgraded((store, db) => {
      for (const [prefix, { row, claims }] of Object.entries(cases)) {
        const id = trackers[prefix] = store.tasks.createProject({ name: prefix, prefix, color: "blue" }).id;
        db.prepare("INSERT INTO attention_manager (tracker_id, manager, previous, changed_at, revision) VALUES (?, ?, ?, ?, ?)").run(id, ...row);
        for (const [previous, manager, claimedAt, revision, revertedAt, revertRevision] of claims)
          db.prepare(`INSERT INTO attention_manager_claims (id, tracker_id, bb_project_id, actor, previous_manager, manager, cause, claimed_at, revision, reverted_at, revert_revision)
            VALUES (?, ?, 'proj_example', ?, ?, ?, 'none', ?, ?, ?, ?)`).run(`${prefix}-${revision}`, id, manager, previous, manager, claimedAt, revision, revertedAt ?? null, revertRevision ?? null);
      }
    });
    const history = (prefix: string) => f.db.prepare<[string], { thread_id: string | null; candidates: string | null; started_at: string | null; ended_at: string | null }>(
      "SELECT thread_id, candidates, started_at, ended_at FROM manager_history WHERE tracker_id = ? ORDER BY id",
    ).all(trackers[prefix]!).map((row) => [row.thread_id ?? JSON.parse(row.candidates!), row.started_at, row.ended_at]);

    expect(history("CLM")).toEqual([["thr_a", at(10), null]]);
    expect(history("REV")).toEqual([["thr_old", null, at(10)], ["thr_b", at(10), at(11)], ["thr_old", at(11), null]]);
    expect(history("SET")).toEqual([["thr_a", at(10), at(11)], ["thr_c", at(11), null]]);
    expect(history("RPT")).toEqual([["thr_a", at(10), null]]);
    expect(history("OLD")).toEqual([["thr_x", null, null]]);
    expect(history("OFF")).toEqual([["thr_x", null, at(10)]]);
    expect(history("GAP")).toEqual([[["thr_a", "thr_b"], at(10), at(12)], ["thr_c", at(12), null]]);
    await f.harness.dispose();
  });
});
